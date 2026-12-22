# Civitas RFP Scraping System v2

_Last checked against the code on 2026-12-21._

## Overview

The v2 scraping system collects RFPs (Requests for Proposals) from California
state, county, and municipal procurement portals, plus federal opportunities
performed in California. It runs on AWS Lambda (container image) and is
triggered by an EventBridge rule (see [AWS Deployment](#aws-deployment) for
the schedule). The same code runs locally through the CLI in
`orchestrator/runner.py`.

The in-code registry holds 86 site IDs (85 enabled). Agencies onboarded
through S3 registries are added on top of that at import time.

Sources fall into seven families:

- **Cal eProcure** — 1 state-level portal (site `caleprocure`; 4,013 events in
  the manifest on 2026-12-21, 42 of them with a deadline still ahead). Full pipeline: inline PDF download →
  text extraction → LLM enrichment.
- **PlanetBids** — 41 city/agency portals in `PLANETBIDS_AGENCIES`, plus any in
  the S3 registry (`registry/planetbids.json`). A shared vendor login provides
  market intel (prospective bidders / bid results / awards). Private documents
  are gated per bid, so PDFs are not collected (see Known limitations).
  PlanetBids RFPs are currently hidden from the app's user-facing pages
  (`front_end/src/lib/rfp-source-visibility.ts`); they are still scraped.
- **BidSync / Periscope** — 15 CA agencies via one Advanced Search
  (site `bidsync_all_ca`). Search-result metadata only.
- **OpenGov Procurement** — Multi-tenant SaaS. Scraped via the unauthenticated
  direct JSON API (`https://api.procurement.opengov.com/api/v1`) with direct
  PDF attachment download and S3 mirroring. 9 code-level CA seeds plus the
  agencies in the S3 registry (`registry/opengov.json`; 111 as of 2026-12-21).
- **Bonfire Procurement** — Multi-tenant SaaS (`*.bonfirehub.com`). Direct
  unauthenticated JSON API covering 16 California airports, transit
  agencies, water districts, counties, cities, and school/college districts
  (LAWA/LAX, MTC, EMWD, ACWD, EGUSD, MST, AC Transit, Alameda County, Oakland,
  Irvine, Solano County, Yolo County, OUSD, LACCD, Omnitrans, CalWater) plus
  the S3 registry (`registry/bonfire.json`). The smart router registers new
  Bonfire portals without an LLM call.
- **LA RAMP** — City of Los Angeles open dataset of RAMP bids (site `la_ramp`),
  including cross-posted LA County, LADWP and LAUSD bids. One public JSON
  request; no documents or descriptions.
- **SAM.gov (Federal — California)** — Official GSA Opportunities Public API v2
  (`https://api.sam.gov/opportunities/v2/search`, site `sam_gov_ca`), scoped to
  active federal solicitations with Place of Performance in California
  (`state=CA`). Provides native 6-digit NAICS codes, federal set-aside types,
  primary contacts, attachment links, and optional award notices. Requires a
  free `SAM_GOV_API_KEY` (env var or Secrets Manager `civitas/scraping/sam_gov`).

Two more scraper types sit outside those families:

- **Spec-driven sites** — portals onboarded by the investigation agent. Each is
  a JSON spec in `s3://.../scrapes/v2/spec_sites/{site_id}.json`, executed by
  `scrapers/spec_driven.py` (JSON APIs) or `scrapers/spec_html.py` (rendered
  HTML). None are defined in code.
- **Agentic** — `scrapers/agentic.py`, a Claude + Playwright recipe scraper.
  Its only registry entry (`sf_city`) is disabled.

Claude-driven agents (`agents/`) find and onboard new portals, and
`mode=monitor` reports per-source health. See [Lambda modes](#lambda-modes).

## Architecture

```
EventBridge (civitas-scrape-all)
    │
    ▼
Lambda (civitas-rfp-scraper)  ──▶  {"mode": "all"}
    │      builds a queue of every enabled site, then hands it to
    │      mode=dispatch_queue, which fires 4 portals per wave, 90s apart
    │
    ├─▶ Cal eProcure   (single-site chained batches of 15 events)
    │     └─ inline PDF download + S3 mirror + LLM enrichment
    │
    ├─▶ BidSync all_ca (one invocation covers all CA agencies)
    │
    ├─▶ PlanetBids     (per-portal chained batches of 5 events;
    │                  vendor login, market-intel tabs)
    │
    ├─▶ OpenGov        (per-portal chained batches of 6 via direct JSON API;
    │                  PDF download, S3 mirror, LLM enrichment)
    │
    ├─▶ Spec-driven    (per-portal chained batches of 8)
    │
    ├─▶ SAM.gov        (chained batches of 25)
    │
    └─▶ Bonfire, LA RAMP
                       (one full scrape per site, one site per invocation,
                        chained 6 minutes apart)

           Pipeline: scrape → enrich (PDF text or description → LLM,
                     skipped when nothing changed) → normalize →
                     merge into the S3 manifest (ETag compare-and-swap)
                                          │
                          ┌───────────────┴────────────────┐
                          ▼                                ▼
          POST /api/cron/sync-rfp-cache          /api/events reads manifests
          (Postgres rfp_cache + embeddings)
```

### Pipeline stages

1. **Scrape** — the site's scraper yields `RawScrapedEvent` objects.
2. **Enrich** (`pipeline/enrich.py`, skipped with `--skip-enrich`) — LLM
   extraction from PDF text or, when there are no PDFs, from the description.
   See [LLM enrichment](#llm-enrichment).
3. **Normalize** (`pipeline/normalize.py`) — builds the `EnrichedEvent`:
   industry, location, estimated value, official vs. extracted NAICS codes
   and set-asides, mirrored attachment records.
4. **Merge and upload** (`upload_manifest_cas` in `orchestrator/runner.py`) —
   a get-modify-put on `scrapes/v2/manifests/{source_id}/latest.json` with
   `If-Match` on the ETag, retried up to 6 times, so concurrent batches do not
   overwrite each other. `first_seen_at`, bid results, awards and mirrored
   attachments carry forward from the prior record. A full (unbatched) scrape
   marks events missing from the run as closed; batched runs never close
   anything. A scraper can list IDs it could not read this run
   (`unreadable_event_ids`, used by LA RAMP) so those are left as they were.
5. **Sync** (`notify_rfp_cache_sync`) — a POST to
   `{CIVITAS_APP_ORIGIN}/api/cron/sync-rfp-cache` with a bearer
   `CIVITAS_CRON_SECRET`, telling the Next.js app to pull the manifest into
   Postgres and refresh embeddings. Skipped when either variable is unset.
6. **Health** (`pipeline/health.py`) — heartbeat and CloudWatch metrics.

Cal eProcure runs also write the legacy `scrapes/caleprocure/all_events.json`
and `attachment_extractions.json` for backward compatibility.

### S3 layout

All keys are under `s3://{AWS_STORAGE_BUCKET_NAME}/scrapes/v2/` (bucket
defaults to `civitas-ai`).

| Key | Written by | Contents |
|---|---|---|
| `manifests/{source_id}/latest.json` | runner | `SourceManifest` with every `EnrichedEvent` for the source |
| `attachments/{event_id}/{filename}` | `pipeline/attachments_mirror.py` | Mirrored PDFs, served by the app at `/api/attachments/` |
| `health/{source_id}.json`, `health/_summary.json` | `pipeline/health.py` | Heartbeats and the monitor roll-up |
| `registry/{opengov,planetbids,bonfire}.json` | onboarding agents | Agencies added without a code deploy |
| `spec_sites/{site_id}.json`, `spec_sites/_failures.json` | `agents/spec_onboarding.py` | Spec-driven portal definitions and rejected probes |
| `discovered/{platform}.json` | `agents/discovery.py` | Candidate portals for a known platform |
| `exploration/{category}.json` | `agents/exploration.py` | Candidate portal URLs by agency category |
| `onboarding/failures.json` | `agents/onboarding.py` | Rejected onboarding probes |
| `budget/YYYY-MM-DD.json` | `budget.py` | Daily Anthropic spend meter for the agents |
| `issues/YYYY-MM-DD.json` | `issues.py` | Daily issue log for the onboarding pipeline |

### Lambda modes

| Mode | Payload example | Purpose |
|------|-----------------|---------|
| all | `{"mode":"all"}` | Queue a scrape for every enabled portal and hand the queue to `dispatch_queue`. Accepts `skip_enrich` and `include_awarded`. |
| dispatch_queue | (internal) | Fire queued portals in waves of 4, 90 seconds apart, then re-invoke itself for the next wave. Sized for the Lambda's reserved concurrency of 10. |
| single site | `{"site_id":"caleprocure","batch_offset":0,"batch_size":15}` | One portal, chained batching: each batch starts the next only if events remain (see Per-portal pagination). `la_ramp` is always run as one full scrape. |
| sites batch | `{"sites":[...], "remaining_sites":[...]}` | Full scrape of each listed site. The next batch is dispatched first, with a 6-minute delayed start. |
| enrich_backfill | `{"mode":"enrich_backfill","site_id":"caleprocure"}` | Re-run one site (or all, without `site_id`) with `skip_enrich` forced to false. |
| discover | `{"mode":"discover","platform":"opengov"}` | Use Claude to enumerate candidate CA agencies on a platform; verify each (OpenGov: listing API probe); save candidates to `discovered/{platform}.json`. |
| onboard | `{"mode":"onboard","platform":"opengov","max_per_run":5}` | Probe verified candidates with the platform's scraper; if they yield ≥1 event with a real title, write them into `registry/{platform}.json` so the registry picks them up next run. |
| investigate_and_onboard | `{"mode":"investigate_and_onboard","url":"https://...","name":"Agency"}` | Onboard one URL. OpenGov, PlanetBids, Bonfire and BidSync URLs take a cheap path with no investigation; anything else runs the investigation agent and saves a spec to `spec_sites/`. |
| explore | `{"mode":"explore","category":"ca_counties"}` | Run the exploration agent (Claude + web search) for one agency category; save candidates to `exploration/{category}.json`. |
| onboard_explored | `{"mode":"onboard_explored","max_candidates":10}` | Drain exploration candidates through the same smart routing. |
| daily_pipeline | `{"mode":"daily_pipeline"}` | One exploration pass (category rotates by day of year across 9 categories) followed by `onboard_explored`. Capped by `budget.py`. |
| monitor | `{"mode":"monitor","stale_hours":72}` | Roll up per-source health into `health/_summary.json`; return stale or repeatedly failing sources, today's agent spend, and a summary of today's issue log. |

### Source coverage matrix

See [COVERAGE.md](COVERAGE.md) for the full field-by-field matrix. Quick read:

| Source | Sites | Auth | PDFs | Market intel | Status |
|---|---|---|---|---|---|
| Cal eProcure | 1 | — | inline, mirrored to S3 | — | active |
| PlanetBids | 41 in code + S3 registry | shared cross-portal vendor login | gated per bid; not collected | ✓ bidders / results / awards | active (hidden in the app UI) |
| BidSync | 15 agencies via `bidsync_all_ca` | none | n/a | — | active (metadata only) |
| OpenGov | 9 code seeds + S3 registry | — | ✓ direct API + S3 mirror | — | active (direct JSON API) |
| Bonfire | 16 in code + S3 registry | — | — (portal links) | — | active (direct JSON API) |
| LA RAMP | 1 | none | — (portal links) | — | active (open dataset, metadata only) |
| SAM.gov | 1 (`sam_gov_ca`) | free API key | ✓ `resourceLinks` URLs | award notices with `--include-awarded` | active when `SAM_GOV_API_KEY` is set |
| Spec-driven | S3 `spec_sites/` only | per spec | per spec | — | depends on what has been onboarded |
| Agentic (SF) | 1 | — | n/a | — | disabled in registry |

### LLM enrichment

PDF text (or a substantive RFP description of ≥120 chars when no PDFs are
available, such as PlanetBids) → structured metadata: NAICS codes,
certifications, licenses, clearances, set-asides, deliverables, evaluation
criteria, contract value and duration, work location, incumbent vendor and
contract end, and `key_dates` (Q&A deadline, pre-bid meeting, site visit,
award date, contract start and end, each with a verbatim snippet). A scraper
can opt out of description enrichment by setting
`raw_metadata["skip_description_enrichment"]`; LA RAMP does, because its
description only repeats listing fields.

Provider chosen by the `LLM_PROVIDER` env var with automatic key-aware
fallback (`anthropic` → `openai` → `groq`):

- `anthropic` (default) — Claude Haiku 4.5 (`claude-haiku-4-5-20251001`,
  override with `ANTHROPIC_MODEL`) with prompt caching on the extraction
  system prompt at a 1-hour TTL, so chained invocations in one scrape burst
  share the cache.
- `openai` — `gpt-4o-mini` (configurable via `OPENAI_MODEL`) with JSON mode.
- `groq` — `llama-3.1-8b-instant`. Fast and free tier, but produces
  noisier extractions (e.g., spurious license requirements). Kept as a
  fallback escape hatch.

**Re-enrichment is skipped when nothing changed.** Before calling the LLM,
the runner loads the prior manifest and carries the old extraction forward
when all of these hold (`_enrich_or_carry_forward` in `orchestrator/runner.py`):

- the prior extraction is healthy: a real summary, plus at least one of an
  LLM-extracted NAICS code (official codes do not count), a deliverable, a
  license, or a key date;
- the set of `attachment_urls` is identical;
- the agency's official set-asides are unchanged;
- for events without PDFs, the description is unchanged.

Failed or "Unknown" extractions are retried, and a new addendum forces a
fresh extraction. Official NAICS codes, set-asides and work location always
come from the current scrape, never from the carried-forward record.

Per-PDF handling: filenames are classified high / medium / skip (drawings,
job-walk sheets, photos and maps are skipped), high priority first; text is
truncated to 15,000 characters per document; multiple PDFs are merged (lists
unioned, first non-null scalar wins).

Security & hygiene controls in `pipeline/enrich.py` and `orchestrator/runner.py`:
- SSRF guard blocks private/loopback/link-local hosts on PDF downloads.
- Streaming 25 MB safety cap (`MAX_PDF_BYTES`) prevents OOM on huge plan sets.
- The system prompt tells the model to treat document text as data, not
  instructions.
- `attachment_rollup.pdfsProcessed` stores filenames only (and `sanitize_event_rollup`
  auto-cleans legacy bloated entries when manifests are loaded/merged).
- `--skip-upload` sets `CIVITAS_SKIP_S3_MIRROR=1` and skips the manifest write,
  the cache sync and S3 health writes, so local test runs
  (`--site <id> --batch-size 3 --skip-upload --json-out out.json`) never write
  to S3. They still read the prior manifest when enrichment is on.

`certifications_required` and `licenses_required` stay separate — certs
cover status / preference programs (DBE, MBE, DIR registration,
ISO 27001), licenses cover trade or professional licenses (CSLB Class A,
C-10 Electrical, PE License). Class designations are licenses, not
certifications.

**Official vs. extracted facts.** When the source itself publishes NAICS
codes, set-asides or a place of performance (SAM.gov does), normalize keeps
them in `official_naics_codes`, `official_set_asides` and `official_location`.
Official set-asides replace anything the LLM read from the PDFs
(`None` = not stated, `[]` = unrestricted). `extracted_location` keeps the
PDF-derived location even when an official one is used, and extracted text is
only accepted as a location when it names a city, county or state.

**Attachment mirroring.** Source portals hand out download links that expire
(Cal eProcure's are session-bound), so PDFs are copied to
`scrapes/v2/attachments/{event_id}/{filename}` at scrape time and recorded in
`mirrored_attachments`. The record is written as each PDF uploads, so a later
failure in the same event cannot orphan it, and the merge step keeps prior
mirrors when a run captures none.

### Per-portal pagination

Each large source paginates internally so individual Lambda invocations
fit inside the 15-minute budget. Batch sizes used by `mode=all`:

- **Cal eProcure**: 15 events per invocation (~7 min each, measured
  2026-04-16).
- **PlanetBids**: 5 events per invocation. Each detail page is ~70-80s
  once login + tabs + market intel are accounted for (measured 2026-05-07),
  so 5 leaves ~10 min of headroom.
- **OpenGov**: 6 events per invocation.
- **Spec-driven**: 8 events per invocation.
- **SAM.gov**: 25 events per invocation. Most notices carry several
  documents, and enrichment averaged about 18 seconds per bid (2026-12-21):
  both one full scrape of 223 bids and a batch of 50 ran past the 15-minute
  limit and saved nothing. A basic SAM.gov key allows 10 requests a day, so
  the first batch of a run saves every 100-bid listing page to S3 at once
  (`scrapes/v2/cache/sam_gov/<source>/<query hash>/page_<n>.json`, reused for
  6 hours) and later batches read that snapshot: a full run of 223 bids
  makes 3 requests instead of 9, and a notice withdrawn mid-run can't shift
  another out of every batch. Full scrapes don't use the cache. Batches
  never close missing bids, so a withdrawn SAM.gov notice stays open until
  its deadline passes.
- **Bonfire, LA RAMP**: not batched in `mode=all`. Each runs as one full
  scrape. Invoked directly as a single site, SAM.gov defaults to 25 per
  batch and everything else to 40.

Batches run one at a time per portal (`_handle_single_site` in
`deploy/lambda_handler.py`). The first batch that reads the listing learns how
many events the portal has and passes it down the chain as `expected_total`;
each batch starts the next only if events remain. A batch that errors or
returns nothing doesn't end the chain, but two in a row do
(`MAX_FAILED_BATCHES`), so a blocked portal or a bad login isn't retried for
its whole listing. A total of zero counts as unknown, since the page may not
have loaded, so an empty portal takes two runs. If a batch is about to hit the
Lambda timeout, it hands over to the next one 30 seconds before
(`CHAIN_HANDOVER_SECONDS`), and that counts as a failed batch. Whatever a
source reports, a chain never goes past a per-source limit (OpenGov 60,
PlanetBids 600, Cal eProcure 2000, SAM.gov 1000, others 300), because OpenGov
counts closed projects too.

Keep the Lambda's reserved concurrency at 10. Without it, `mode=all` can use
the whole account limit (1,000). Runs over the cap wait in Lambda's queue.

A full (unbatched) OpenGov scrape pages through the listing 50 rows at a
time, up to 40 pages, and stops at the first page with no open rows. The
API's `count` covers every status, so it is not used as the stopping point.

### Health monitoring

Every `run_site` / `run_site_batch` writes a heartbeat to
`s3://.../scrapes/v2/health/{source_id}.json`:

```json
{
  "source_id": "...",
  "source_name": "...",
  "last_success_at": "...",
  "last_attempt_at": "...",
  "consecutive_failures": 0,
  "last_events_scraped": 27,
  "last_pdfs_observed": 12,
  "last_error": ""
}
```

Plus CloudWatch metrics `Civitas/Scraping/EventsScraped` and `RunSuccess`
keyed by `SourceId`.

`mode=monitor` rolls these up to `s3://.../scrapes/v2/health/_summary.json`
with the list of sources that have had no success in `stale_hours` (default
72) or have 3 or more consecutive failures.

### Agent budget and issue log

The exploration and investigation agents share a daily Anthropic spend cap
(`budget.py`), stored in `scrapes/v2/budget/YYYY-MM-DD.json`. The cap is $5 a
day (it was $25 a day for the first week, until 2026-05-21) unless
`DAILY_BUDGET_USD` is set. An agent that would exceed the cap raises
`BudgetExceeded` and stops. Failures in the onboarding loop (agent timeouts,
rejected specs, empty probes, budget stops) are appended to
`scrapes/v2/issues/YYYY-MM-DD.json` by `issues.py`. PDF enrichment is not
metered by this cap.

## Project Structure

```
webscraping/v2/
├── config.py                 # AWS/LLM config, get_s3_client(), get_secret(), SAM.gov and ScrapingBee keys
├── models.py                 # Pydantic schemas (RawScrapedEvent, EnrichedEvent, SiteConfig, ...)
├── utils.py                  # Hashing, ID generation
├── budget.py                 # Daily Anthropic spend cap for the agents
├── issues.py                 # Daily issue log for the onboarding pipeline
├── requirements.txt          # Runtime dependencies
├── requirements-dev.txt      # requirements.txt + pytest
├── tests/
│   └── test_unit.py          # 209 unit tests, no portal traffic
├── scrapers/
│   ├── base.py               # BaseScraper ABC (throttling, S3 helpers)
│   ├── caleprocure.py        # Cal eProcure (Playwright; inline PDF fetch via context.request)
│   ├── caleprocure_dept_codes.py  # Agency name → business unit lookup for event URLs
│   ├── bidsync.py            # BidSync/Periscope (Playwright, JSF Advanced Search)
│   ├── planetbids.py         # PlanetBids (Playwright, vendor login, market intel)
│   ├── planetbids_parsers.py # Vendor / currency / certification cell parsers
│   ├── opengov.py            # OpenGov Procurement (direct JSON API, no browser)
│   ├── bonfire.py            # Bonfire Procurement (direct JSON API)
│   ├── la_ramp.py            # LA RAMP (City of LA open dataset)
│   ├── sam_gov.py            # SAM.gov Opportunities Public API v2
│   ├── spec_driven.py        # Runs an InvestigationSpec against a JSON API
│   ├── spec_html.py          # Runs an HTML InvestigationSpec with Playwright
│   └── agentic.py            # Generic Claude+Playwright recipe scraper
├── pipeline/
│   ├── normalize.py          # Industry / location / value inference, official vs. extracted facts
│   ├── enrich.py             # PDF text extraction + Anthropic/OpenAI/Groq enrichment
│   ├── attachments_mirror.py # Copies PDFs to scrapes/v2/attachments/
│   └── health.py             # Per-source heartbeat + CloudWatch metric + summary
├── agents/
│   ├── discovery.py          # Enumerate + probe candidates on a known platform
│   ├── onboarding.py         # Probe and register discovery candidates via S3
│   ├── exploration.py        # Web-search agent that finds portal URLs by category
│   ├── site_investigation.py # Browser agent that writes an InvestigationSpec
│   └── spec_onboarding.py    # Smart routing, spec probing, spec_sites/ registry
├── orchestrator/
│   └── runner.py             # CLI entry point, site registry, run_site, run_site_batch
└── deploy/
    ├── Dockerfile            # Lambda container image (Playwright + Chromium)
    ├── lambda_handler.py     # Lambda entry point (all modes)
    ├── template.yaml         # SAM template (Lambda + EventBridge)
    ├── deploy.sh             # Local Docker build + SAM deploy
    ├── buildspec.yml         # CodeBuild spec
    └── aws-setup.sh          # One-command AWS infra setup
```

## Usage

### Local Setup

Run everything from the repo root so `webscraping.v2` imports resolve. CI uses
Python 3.11.

```bash
pip install -r webscraping/v2/requirements.txt       # or requirements-dev.txt for pytest
playwright install chromium
```

`config.py` loads a `.env` from the current directory (and from a legacy
`back_end/.env` if one exists). AWS clients use boto3's default credential
chain; keys are never passed in code.

### Environment variables

| Variable | Used for |
|---|---|
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Picked up by boto3's default chain for local runs. Lambda uses its IAM role. |
| `AWS_STORAGE_BUCKET_NAME` | S3 bucket (default `civitas-ai`). |
| `AWS_S3_REGION_NAME` (or `AWS_REGION`) | Region (default `us-east-1`). |
| `LLM_PROVIDER` | `anthropic` (default), `openai` or `groq`. |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | Enrichment and the agents. Model defaults to `claude-haiku-4-5-20251001` for enrichment. |
| `OPENAI_API_KEY`, `OPENAI_MODEL` | Optional enrichment fallback (default model `gpt-4o-mini`). |
| `GROQ_API_KEY` | Optional enrichment fallback. |
| `SAM_GOV_API_KEY` | SAM.gov scraper. Falls back to Secrets Manager `civitas/scraping/sam_gov`. |
| `PLANETBIDS_USERNAME`, `PLANETBIDS_PASSWORD` | Local stand-in for the Secrets Manager login. |
| `SCRAPINGBEE_API_KEY` | Unused today; see ScrapingBee below. |
| `DAILY_BUDGET_USD` | Overrides the agents' daily spend cap. |
| `CIVITAS_APP_ORIGIN`, `CIVITAS_CRON_SECRET` | Post-scrape sync to the Next.js app. Both unset = skipped. |
| `CIVITAS_SKIP_S3_MIRROR` | Set to `1` by `--skip-upload` to stop PDF mirroring. |
| `SITE_ID` | Lambda only: default site when the event has no `site_id`. |

### Running locally

Everything below except `--list` and the tests contacts a live portal. Use
`--skip-upload` to keep a test run from writing to S3.

```bash
# List all registered sites. Also reads the S3 registries when AWS
# credentials are available; without them it lists the in-code sites.
python -m webscraping.v2.orchestrator.runner --list

# Run a specific site (scrape + enrich + upload)
python -m webscraping.v2.orchestrator.runner --site planetbids_san_diego

# Skip PDF enrichment (faster)
python -m webscraping.v2.orchestrator.runner --site caleprocure --skip-enrich

# Skip S3 upload (purely local testing)
python -m webscraping.v2.orchestrator.runner --site planetbids_san_diego --skip-upload

# Scrape a few events and write the normalized result to a local file
python -m webscraping.v2.orchestrator.runner --site bonfire_mtc \
    --batch-size 3 --skip-upload --json-out out.json

# Also scrape Awarded-status events (PlanetBids) or award notices (SAM.gov)
python -m webscraping.v2.orchestrator.runner --site planetbids_san_diego --include-awarded
```

Runner flags: `--site`, `--list`, `--skip-enrich`, `--skip-upload`,
`--include-awarded`, `--batch-offset`, `--batch-size`, `--json-out`,
`--verbose` / `-v`. With no `--site`, the runner scrapes every enabled site
in sequence.

Agents. All but `onboarding` call the Anthropic API, and all but
`site_investigation` write their results to S3:

```bash
# Enumerate and verify candidates on a known platform (opengov)
python -m webscraping.v2.agents.discovery opengov

# Probe and register up to 5 verified candidates
python -m webscraping.v2.agents.onboarding opengov 5

# Find portal URLs for one agency category
python -m webscraping.v2.agents.exploration ca_counties

# Investigate one unknown portal and print (or save) a spec
python -m webscraping.v2.agents.site_investigation https://example.gov/bids --out spec.json

# Investigate, probe and register one portal as a spec-driven site
python -m webscraping.v2.agents.spec_onboarding https://example.gov/bids \
    --slug example --name "City of Example"
```

Exploration categories: `ca_counties`, `ca_cities`, `uc_system`,
`csu_system`, `community_colleges`, `judicial`, `state_agencies`,
`transit_utility`, `emerging_platforms`.

### PlanetBids credentials

Market-intel scraping requires a logged-in vendor session. Credentials are
stored in AWS Secrets Manager at `civitas/scraping/planetbids` as JSON
`{"username": "...", "password": "..."}`.

The shared account is domain-scoped to `vendors.planetbids.com`, so one
login covers every portal. **Per-agency vendor registration** is tracked
separately via an optional `vendor_registered: True` flag in
`PLANETBIDS_AGENCIES`. No entry sets it today, and it would not unlock
private documents anyway — see "Known limitations" and
[PLANETBIDS_VENDOR_PLAN.md](PLANETBIDS_VENDOR_PLAN.md).

For local dev without AWS access, set `PLANETBIDS_USERNAME` /
`PLANETBIDS_PASSWORD` env vars; `get_secret()` falls back to env vars.

### SAM.gov API key

Get a free public API key from sam.gov (Account Details → Public API Key) and
set `SAM_GOV_API_KEY`, or store `{"api_key": "..."}` in Secrets Manager at
`civitas/scraping/sam_gov`. Without a key the scraper raises and the run is
recorded as a failure. The scraper looks back 364 days (the API's maximum
window), requests only notices whose response deadline has not passed, reads
at most 1,000 notices per full run, and strips the key from any error text
before logging it.

### LLM provider config

`ANTHROPIC_API_KEY` enables Claude Haiku 4.5 enrichment (default).
`LLM_PROVIDER=groq` falls back to Groq llama-3.1-8b. The SAM template and
`aws-setup.sh` pass both keys as Lambda env vars; moving them to Secrets
Manager is on the TODO list.

### OpenGov: direct JSON API (no Cloudflare in path)

The customer-facing portal at `procurement.opengov.com` is fronted by
Cloudflare bot detection, but OpenGov's JSON API host
`api.procurement.opengov.com` needs no challenge and no auth, only a
browser-like `User-Agent`. `scrapers/opengov.py` and the
OpenGov path of `agents/discovery.py` hit the API directly with
`requests` and skip ScrapingBee entirely.

**Endpoints used:**

- `POST /api/v1/government/{slug}/project/public`
  - body: `{"status":"open","page":N,"limit":L}`.
  - response: `{"count": int, "rows": [Project, ...]}` — each row has
    `id`, `financialId`, `title`, `summary` (full HTML description),
    `status`, `proposalDeadline`, `releaseProjectDate`, `department`,
    `government`, `addendums`. **No attachments at this level.**
  - `status=open` is a category filter. Rows whose own `status` is not
    `open` (for example `review`) are dropped, because their detail
    endpoint returns 404.

- `GET /api/v1/project/{id}`
  - response: full Project (≈ 149 keys). Adds `attachments[]` (each
    with a public download `url`, `filename`, `fileExtension`, `type`)
    and the flat contact field set (`contactEmail`, `contactPhone`,
    `contactDisplayName`, etc.).

PDF attachments are public URLs that don't require any cookie or
token — `requests.get` each one (up to 12 per event, 25 MB each), hand the
bytes to PyMuPDF, mirror them to S3, then run the enrichment pipeline.

### ScrapingBee (legacy backstop)

The `config.fetch_via_scrapingbee` helper is still available for
platforms whose customer-facing site is behind Cloudflare *and* doesn't
expose a clean JSON API host. No platform currently uses it (OpenGov
moved off it once the API was discovered). Setup remains:

1. Sign up at scrapingbee.com (Pro plan, ~$99/mo, 250K credits/mo as of
   2026-05-07).
2. Store the key in AWS Secrets Manager:
   ```bash
   aws secretsmanager create-secret \
     --name civitas/scraping/scrapingbee \
     --secret-string '{"api_key":"YOUR_KEY"}' \
     --region us-east-1
   ```
   Or set `SCRAPINGBEE_API_KEY` in the environment.

**Integration mode is API, not proxy.** ScrapingBee's proxy endpoint
at `proxy.scrapingbee.com:8886` does **not** expose `stealth_proxy`,
which is what Cloudflare-protected SPAs require — that path was tried
and abandoned. The API endpoint at `https://app.scrapingbee.com/api/v1/`
with `render_js=true&stealth_proxy=true` returns rendered HTML and is
what the helper hits.

**Which scrapers route through ScrapingBee today:**
- `scrapers/opengov.py` — **no** (uses direct API).
- `agents/discovery.py` — only for platforms with
  `PlatformProfile.verify_strategy="html"` and `requires_proxy=True`
  (none today). OpenGov uses `verify_strategy="api_listing"` which
  probes the listing API directly.
- Every other scraper — never.

### Tests

```bash
pip install -r webscraping/v2/requirements-dev.txt
python -m pytest webscraping/v2/tests/test_unit.py -v
```

209 tests (2026-12-21), no portal traffic, secrets or Playwright browsers needed. Importing the runner reads the site lists from S3 when AWS credentials are present. No Python
linter or formatter is configured.

### GitHub Actions

| Workflow | Trigger | What it does |
|---|---|---|
| `.github/workflows/tests.yml` | every push and pull request | Runs the unit tests above on Python 3.11, plus the frontend typecheck and unit tests. |
| `.github/workflows/scrape.yml` | manual (`workflow_dispatch`, input `site`) | Fallback scrape outside Lambda. Jobs cover Cal eProcure, PlanetBids, BidSync, and `la_ramp` + `sf_city`. It has no job for OpenGov, Bonfire or SAM.gov. |
| `.github/workflows/investigate.yml` | manual (`workflow_dispatch`, inputs `url`, `model`, `max_turns`) | Runs the site investigation agent against one URL and uploads the spec as an artifact. |

## AWS Deployment

### What's deployed

| Resource | Name | Purpose |
|----------|------|---------|
| ECR | `civitas-scraper` | Container image registry |
| Lambda | `civitas-rfp-scraper` | Container, 15-min timeout, 2 GB RAM, 10 GB `/tmp` |
| EventBridge | `civitas-scrape-all` | Enabled. `cron(0 6 * * ? *)` (06:00 UTC: 11 PM PDT, 10 PM PST), input `{"mode":"all","skip_enrich":false}` |
| EventBridge | `civitas-scrape-la-ramp` | Enabled. `cron(0 14 * * ? *)` (14:00 UTC), input `{"site_id":"la_ramp"}` |
| EventBridge | `civitas-scrape-caleprocure` | Disabled. `rate(4 hours)`, input `{"site_id":"caleprocure","batch_offset":0,"batch_size":5,"skip_enrich":false}` |
| CodeBuild | `civitas-scraper-build` | Builds Docker image from GitHub |
| IAM | `civitas-scraper-lambda-role` | Lambda execution role |

The table above was read from AWS on 2026-12-21 (`aws events list-rules`,
`list-targets-by-rule`, `lambda get-function-configuration`); none of it is
defined in this repo, so re-check it before relying on it.

- `civitas-scrape-all` was paused for a while and turned back on 2026-12-21.
  The 4-hour Cal eProcure rule was disabled 2026-05-26; Cal eProcure is
  covered by the nightly run.
- Because of the pause, most manifests in S3 were last written on or before
  2026-09-23 (BidSync, every OpenGov agency, and 36 of the 41 PlanetBids
  portals). Cal eProcure, LA RAMP and five PlanetBids portals were refreshed
  on 2026-12-21, and no Bonfire or SAM.gov manifest has been written yet.
  The first nightly run since the rule was re-enabled is 2026-12-22 06:00 UTC.
- The Lambda has a reserved concurrency of 10 (account limit 1,000). Its code
  was last updated 2026-12-21 19:10 UTC, two minutes after the batch-chaining
  change merged.
- The Lambda's environment has `ANTHROPIC_API_KEY`, `GROQ_API_KEY`,
  `AWS_STORAGE_BUCKET_NAME`, `CIVITAS_APP_ORIGIN`, `CIVITAS_CRON_SECRET`,
  `CALEP_MODAL_DEBUG`, `CALEP_MODAL_DEBUG_CAP` and `PLAYWRIGHT_BROWSERS_PATH`.
  `LLM_PROVIDER` is unset, so enrichment uses the `anthropic` default.
  `SAM_GOV_API_KEY` is not an env var; the key comes from the Secrets Manager
  secret `civitas/scraping/sam_gov`, which exists alongside
  `civitas/scraping/planetbids` and `civitas/scraping/scrapingbee`.
- `civitas-scraper-lambda-role` has `AWSLambdaBasicExecutionRole` plus four
  inline policies: `s3-access`, `lambda-self-invoke`,
  `secrets-manager-scraping` and `cloudwatch-metrics`.

The scripts in `deploy/` lag behind production. They set the timeout and
memory above but not the 10 GB `/tmp`. `template.yaml` and `aws-setup.sh`
create a Cal eProcure rule and a daily `{"mode":"daily_pipeline"}` rule at
13:00 UTC; neither defines `civitas-scrape-all` or `civitas-scrape-la-ramp`,
and no `daily_pipeline` rule exists in AWS. The role they create grants S3
access and basic execution only, and they do not set `CIVITAS_APP_ORIGIN` or
`CIVITAS_CRON_SECRET`. Redeploying from either script as written would not
reproduce production.

### Lambda invocation

```bash
# Run all sites (dispatches batched async invocations)
aws lambda invoke --function-name civitas-rfp-scraper \
    --payload '{"mode":"all"}' \
    --invocation-type Event --cli-binary-format raw-in-base64-out /tmp/out.json

# Run a specific site (chained pagination)
aws lambda invoke --function-name civitas-rfp-scraper \
    --payload '{"site_id":"planetbids_san_diego","batch_offset":0,"batch_size":5}' \
    --invocation-type Event --cli-binary-format raw-in-base64-out /tmp/out.json

# Discover new platform instances
aws lambda invoke --function-name civitas-rfp-scraper \
    --payload '{"mode":"discover","platform":"opengov"}' \
    --invocation-type Event --cli-binary-format raw-in-base64-out /tmp/out.json

# Onboard verified candidates
aws lambda invoke --function-name civitas-rfp-scraper \
    --payload '{"mode":"onboard","platform":"opengov","max_per_run":5}' \
    --invocation-type Event --cli-binary-format raw-in-base64-out /tmp/out.json

# Onboard one portal by URL (cheap path for known platforms)
aws lambda invoke --function-name civitas-rfp-scraper \
    --payload '{"mode":"investigate_and_onboard","url":"https://example.bonfirehub.com/portal","name":"Example Agency"}' \
    --invocation-type Event --cli-binary-format raw-in-base64-out /tmp/out.json

# Roll up per-source health
aws lambda invoke --function-name civitas-rfp-scraper \
    --payload '{"mode":"monitor","stale_hours":72}' \
    --invocation-type RequestResponse --cli-binary-format raw-in-base64-out /tmp/out.json
```

### Deploying code changes

```bash
# Rebuild container via CodeBuild against a branch
aws codebuild start-build --project-name civitas-scraper-build \
    --source-version <branch>

# Force Lambda to pull the new image (invalidates warm instances)
aws lambda update-function-configuration --function-name civitas-rfp-scraper \
    --description "Updated $(date -u +%Y-%m-%dT%H:%M:%SZ)"

# Tail logs
aws logs tail /aws/lambda/civitas-rfp-scraper --follow --region us-east-1
```

`buildspec.yml` builds `deploy/Dockerfile` (Python 3.11-slim, Playwright
Chromium, `awslambdaric`), pushes `civitas-scraper:latest` to ECR and updates
the function code if the function exists.

## Adding a new site

Scrapers subclass `scrapers/base.py` and are wired into `_build_site_registry`
and `get_scraper` in `orchestrator/runner.py`.

### Static (in-code) — PlanetBids agency
Add an entry to `PLANETBIDS_AGENCIES` in `scrapers/planetbids.py`:
```python
"planetbids_cityname": {
    "portal_id": "XXXXX",
    "name": "City of Cityname",
    "url": "https://vendors.planetbids.com/portal/XXXXX/bo/bo-search",
    # Optional. True once Civitas LLC is registered as a vendor with the agency.
    "vendor_registered": False,
},
```

### Static — BidSync agency
Add to `BIDSYNC_AGENCIES` in `scrapers/bidsync.py`. The scraper searches
all CA bids at once and attributes by agency name.

### Static — OpenGov agency
Add to `OPENGOV_AGENCIES` in `scrapers/opengov.py` with the `slug` from
`procurement.opengov.com/portal/{slug}`. The scraper uses that slug against
the JSON API.

### Static — Bonfire agency
Add to `BONFIRE_AGENCIES` in `scrapers/bonfire.py` with the `subdomain` from
`https://{subdomain}.bonfirehub.com`, a `name`, a `location` and the portal
`url`.

### Dynamic (no code deploy) — onboarding pipeline
Two routes, both of which write to S3 and are picked up the next time the
registry is built:

- **By platform (OpenGov):** trigger `mode=discover`, review the candidates
  in `s3://.../scrapes/v2/discovered/opengov.json`, then trigger
  `mode=onboard`. Vetted candidates are appended to
  `s3://.../scrapes/v2/registry/opengov.json`.
- **By URL:** trigger `mode=investigate_and_onboard` with a `url` and `name`.
  OpenGov, PlanetBids and Bonfire URLs are probed with their existing scraper
  and written to `registry/{platform}.json`; BidSync URLs are recorded as
  already covered by `bidsync_all_ca`. Any other URL goes to the investigation
  agent, and an accepted spec is saved to `spec_sites/{site_id}.json`.

In-code entries win over S3 entries with the same site ID.

## Known limitations

- **PlanetBids gated documents require per-bid Prospective Bidder
  registration, NOT per-agency vendor registration.** Even with the
  shared cross-portal vendor login AND a per-agency vendor signup on
  the agency, clicking "Download" on a `*`-prefixed (private) document
  opens a "Become a Prospective Bidder — You must become a Prospective
  Bidder to download private documents" modal. Becoming a PB on each
  bid is one click + likely a ToS issue + listed on the public
  Prospective Bidders tab, so we don't automate it. The
  `_download_documents_tab` code path detects the modal and logs the
  count of gated docs per bid. It only runs for agencies flagged
  `vendor_registered`, and none are flagged today.

  Net implication: PlanetBids events carry market intel
  (`prospective_bidders`, `bid_results`, `award`) and whatever the LLM can
  read from the detail-page description, but nothing from the RFP documents.
  Because of that gap, PlanetBids RFPs are hidden from the app's user-facing
  pages (decided 2026-05-25).

- **BidSync detail pages require login** — only search-result metadata
  is collected. Description and attachments need authentication.

- **Bonfire and LA RAMP are metadata only.** Neither API returns the
  solicitation documents or a real description, so requirement fields stay
  empty or thin. LA RAMP documents need a free RAMP account.

- **SAM.gov needs an API key**, and `fetch_descriptions` is off by default, so
  the description is built from listing fields unless the API returns it inline.

- **The agentic scraper is disabled.** SF's contracting opportunities URL
  is a 404. LA City moved from `labavn.org` to RAMP and is covered by
  `la_ramp`.

- **A full Cal eProcure scrape is slow.** It was documented at about 5 hours
  (2026-04-16), when the portal listed roughly 530 events, 15 per batch,
  chained. The manifest has since grown to 4,013 events (2026-12-21).
  Not re-measured since.

- **LLM API keys are in plaintext Lambda env vars.** Anthropic and Groq.
  Moving to Secrets Manager is on the TODO list.

- **Single shared PlanetBids account = single point of failure.** All
  PlanetBids portals depend on the same domain-scoped login. If any one portal
  blocks the account, all of them fail at once.

- **`deploy/template.yaml` and `deploy/aws-setup.sh` do not match production.**
  See "What's deployed" above.
