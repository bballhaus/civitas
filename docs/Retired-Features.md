# Retired Features

Civitas has gone through several rewrites on the road to market readiness.
This page catalogs the components that have been replaced or hidden, so
historical context isn't lost and so a future contributor can tell at a
glance whether a file they're reading is live code or vestigial.

A few of these still ship as source files because their replacements
borrow types or helpers from them; a few still exist as routes. None of
them are reachable from the live navigation.

Status legend:

- **Removed from UI, code present**: file exists, no entry point in the
  active navigation. Safe to delete only after auditing imports.
- **Redirected**: the route is intercepted by a redirect in
  `front_end/next.config.ts`, so the page file no longer renders.
- **Replaced, source deleted**: only mentioned here for historical
  searchability.
- **Revived**: was retired, now live again. Kept here so old references
  to its retirement make sense.

---

## Matching algorithm v1 (`rfp-matching.ts`)

**Status:** Removed from UI; code present. Still imported by the retired
dashboard pages, and for types only by two live files.

**Replaced by:** [`matching-v2.ts`](../front_end/src/lib/matching-v2.ts).
See [Matching-Algorithm-v2](Matching-Algorithm-v2).

The original 1,300-line client-side scorer ran in the browser, used
synonym-Jaccard similarity across 10 hand-weighted categories, and
treated empty RFP fields as zero. It powered the legacy `/dashboard`
view.

v2 is server-side, source-aware (an empty `licenses_required` is
"unknown" not "missing"), scores capability with a curated NAICS
substitutes matrix and specialty by exact NAICS overlap, runs a prime +
sub-on-prime track in parallel, computes win probability separately
from score via an incumbent state machine, and emits a per-category
citation (RFP phrase + profile claim) with every result.

The v1 file is still imported in these places:

- `app/dashboard/page.tsx` and `app/dashboard/rfp/[id]/page.tsx` (the
  retired dashboard, see below), which call its matching functions.
- `app/matches/[rfpId]/page.tsx` (the `CompanyProfile` type) and
  `lib/events-cache.ts` (the `RFP` type). These import types only; the
  matching functions are not called.

`components/PrefetchEvents.tsx`, which used to import the `RFP` type,
has been deleted. No v2 matching module imports from `rfp-matching.ts`.

Historical detail of the algorithm: [Matching-Algorithm](Matching-Algorithm).

---

## Legacy `/dashboard` view (`app/dashboard/page.tsx`)

**Status:** Redirected. `next.config.ts` sends `/dashboard` to `/matches`
(a temporary redirect, so it is reversible). The legacy detail page
`/dashboard/rfp/[id]` is deliberately not redirected and still
resolves, though nothing links to it.

**Replaced by:** [`/matches`](../front_end/src/app/matches/page.tsx) plus
[`/home`](../front_end/src/app/home/page.tsx) for the overview surface.

The original dashboard was a 2,700-line single-page React app with 12
filter chip groups, client-side scoring against every RFP in the
catalog, and proposal / Plan-of-Execution generation panels inline on
the detail view. The new flow splits this into:

- `/home` — pipeline counters (saved / in_progress / bid_submitted /
  won / lost / no_bid), upcoming deadlines, mini calendar.
- `/matches` — pre-scored list backed by `match_state.cached_*` columns,
  read from Postgres instead of S3 manifests, with filters and sort in
  `FilterPanel.tsx`.
- `/matches/[rfpId]` — v2 detail with an Eligibility section, Prime + Sub
  track tabs, per-category citations, and Bid Studio.
- `/tracker` — bidding-pipeline tracker with full FullCalendar view and
  per-RFP task lists.

Both legacy dashboard files set `const SHOW_AI_GENERATION = false` near
the top, hiding their own proposal / POE buttons.

Two API routes are now called only from these legacy pages:
`POST /api/user/dashboard-view` (the "new since last visit" threshold)
and `POST /api/rfp-views` (sets `match_state.viewed_at`). The daily
roundup still filters on `viewed_at`, so read
[Key Features § 8](Key-Features) before deleting `/api/rfp-views`.
`GET /api/events` (RFPs straight from S3 manifests) and
`lib/events-cache.ts` likewise serve only the legacy dashboard.

---

## Legacy profile editor (`app/profile/page.tsx`, `app/profile-setup/page.tsx`)

**Status:** Redirected. `next.config.ts` sends `/profile` to
`/profile/v2` and `/profile-setup` to `/onboarding`. The page files are
still in the repo.

**Replaced by:** [`/profile/v2`](../front_end/src/app/profile/v2/page.tsx).
The header navigation links the "Profile" tab directly to `/profile/v2`.

The old `/profile` was a 1,400-line monolithic editor that wrote the
profile shape from the v1 dashboard (flat string arrays for everything,
no provenance, no claim review). `/profile-setup` was its first-time
companion populated from the bulk-upload extractor.

The v2 editor renders one `EditableSection` per profile dimension, and
each section reuses the same widget the onboarding wizard uses
(`StepIdentity`, `StepSpecialties`, …) so there's a single source of
truth for the UI of each field. Each section has Edit / Save / Cancel:
edits are held in a draft and written on Save. Accepted claims from
uploaded documents are listed in the profile-strength card.

---

## AI Proposal and Plan of Execution generation

**Status:** Revived. Live as **Bid Studio** on the v2 detail page
(`/matches/[rfpId]`, component
[`BidStudio.tsx`](../front_end/src/app/matches/%5BrfpId%5D/BidStudio.tsx)).
See [Key Features § 6](Key-Features).

These were hidden behind `SHOW_AI_GENERATION = false` on the legacy
dashboard while launch work focused on discovery and matching. They
came back with the site refresh as the "Bid / No-Bid Plan" and
"Proposal Draft" tabs.

What is live:

- [`/api/generate-proposal`](../front_end/src/app/api/generate-proposal/route.ts)
  and
  [`/api/generate-plan-of-execution`](../front_end/src/app/api/generate-plan-of-execution/route.ts)
  generate and refine.
- [`/api/user/generated-proposal`](../front_end/src/app/api/user/generated-proposal/route.ts)
  and
  [`/api/user/generated-poe`](../front_end/src/app/api/user/generated-poe/route.ts)
  read and delete the saved document.
- Storage is the `generated_documents` Postgres table, through
  [`lib/generated-docs.ts`](../front_end/src/lib/generated-docs.ts).

What is still retired:

- The buttons on the legacy dashboard and legacy detail page. Both
  files keep `SHOW_AI_GENERATION = false`.
- S3 storage of generated documents
  ([`lib/rfp-status.ts`](../front_end/src/lib/rfp-status.ts)). The
  `GET` routes above read it only as a fallback when Postgres has no
  row. The `save_generated_poe` / `save_generated_proposal` branches of
  `PATCH /api/user/rfp-status` still write there, but Bid Studio does
  not use them.

---

## Legacy `/upload` bulk extractor

**Status:** Removed from UI; code present. The route still resolves, but
nothing links to it: onboarding now finishes at
`/contracts?from=onboarding`, and `/profile/v2` links to `/contracts`.

**Replaced by:** [`/contracts`](../front_end/src/app/contracts/page.tsx)
+ per-doc claim review at `/contracts/[id]/review`. The v2 flow
classifies each upload (`proposal` / `executed_contract` /
`capability_statement` / `license_doc` / `rfp_solicitation` / `other`),
extracts targeted claims, and surfaces them for accept / reject before
any profile row is written.

The `/upload` page still accepts multi-file drag-and-drop and runs the
older "extract everything in one LLM call, write to flat profile
arrays" path (`POST /api/profile/extract/`, then the legacy S3-backed
`POST /api/contracts/`). It was kept while the v2 flow was
one-document-at-a-time. `/contracts` now accepts multi-file uploads, so
that reason no longer applies.

The legacy S3-backed contract routes (`/api/contracts`,
`/api/contracts/[id]`, `/api/contracts/extract`, `/api/profile/refresh`)
and their helpers (`lib/contract-storage.ts`, `lib/profile-storage.ts`,
the one-shot extractor in `lib/extraction.ts`) are used only by
`/upload` and the retired v1 pages, with one exception: the v2
`/contracts` page calls `DELETE /api/contracts/[id]/` when the user
discards a file classified as an agency RFP. Audit that call before
removing the route. `extractTextFromPdf` in `lib/extraction.ts` is
live; the v2 contract pipeline imports it.

---

## Webscraping v1 (top-level `webscraping/*.py`)

**Status:** Source files present; not invoked by the Lambda or by any
production code path.

**Replaced by:** [`webscraping/v2/`](../webscraping/v2/) — see
[`webscraping/v2/README.md`](../webscraping/v2/README.md) and
[`webscraping/v2/COVERAGE.md`](../webscraping/v2/COVERAGE.md).

Files still on disk but retired:

- `webscraping/cal_eprocure.py` — original Cal eProcure scraper. Drives
  the portal directly with Selenium, with no orchestrator and no S3
  manifest pattern. v2 ships the same source under
  `webscraping/v2/scrapers/caleprocure.py` inside the runner /
  orchestrator pipeline.
- `webscraping/extract_attachments.py` — standalone PDF download +
  PyMuPDF extraction script. v2 folds this into
  `webscraping/v2/pipeline/enrich.py`, which adds SSRF protection and
  Claude Haiku enrichment with prompt caching, and writes results back
  to the S3 manifest.
- `webscraping/cal_eprocure_store.py` and `RFP_Parsing.py` (at the repo
  root) — one-shot utility scripts from the early CSV-output era;
  replaced by the manifest writer in v2.
- The committed CSV / JSON artifacts (`all_events_detailed.csv`,
  `all_events_detailed.json`, `attachment_extractions.json`) are
  historical exports of the v1 pipeline. Not regenerated.
- `webscraping/requirements.txt` — the v1 (Selenium) dependency list.
  Use `webscraping/v2/requirements.txt`.
- `webscraping/testing/` and `webscraping/ATTACHMENT_ENRICHMENT.md` —
  v1-era Selenium test scripts and notes.

---

## AWS SES outbound

**Status:** Removed for outbound delivery; bounce / complaint webhook
retained for messages sent during the SES era.

**Replaced by:** Resend, via [`lib/email.ts`](../front_end/src/lib/email.ts).
All signup verification, password reset, and daily-roundup mail goes
through Resend on the `civitas-ai.net` domain.

The SES bounce / complaint webhook at
[`/api/email/ses-events`](../front_end/src/app/api/email/ses-events/route.ts)
is still mounted and still verifies SNS signatures via
[`lib/sns-verify.ts`](../front_end/src/lib/sns-verify.ts), because old
messages we sent through SES can still bounce months later. No code
path sends mail through SES: `lib/email.ts` only calls Resend, and the
`@aws-sdk/client-ses` dependency in `package.json` is not imported
anywhere.

The webhook still looks users up through the legacy S3 email index
(`lib/email-index.ts`) and the legacy user file (`lib/user-data.ts`),
not Postgres.

The SES production-access re-submission item in older notes is moot:
SES is no longer the outbound provider.

---

## Scrape schedules

**Status:** Not retired. This entry used to say the 48-hour schedule
had been replaced by a 12-hour one; the checked-in template does not
say that, so the entry now records only what the code shows.

[`webscraping/v2/deploy/template.yaml`](../webscraping/v2/deploy/template.yaml)
declares two EventBridge schedules on the scraper Lambda:

- `ScheduledScrape`: `ScrapeSchedule` parameter, default
  `rate(48 hours)`, input `{"site_id": "caleprocure"}`.
- `DailyPipeline`: `cron(0 13 * * ? *)`, input
  `{"mode": "daily_pipeline"}` (exploration + portal onboarding).

The Lambda handler also accepts `{"mode": "all"}` and other modes, and
rules can be created or edited in AWS outside the template. Check
EventBridge for the schedules that are actually live; see
[`infra/README.md`](../infra/README.md) and
[`webscraping/v2/README.md`](../webscraping/v2/README.md).

The daily-roundup Lambda is documented as `rate(1 hour)`
([`infra/notifications/README.md`](../infra/notifications/README.md))
so it can fire at each user's local 7am for any timezone.

---

## Django back end (`back_end/`)

**Status:** Source removed. There is no `back_end/` directory in the
repo.

**Replaced by:** Next.js API routes under `front_end/src/app/api/`.

[`lib/auth.ts`](../front_end/src/lib/auth.ts) still exports
`verifyDjangoPbkdf2` for Django-era PBKDF2 hashes, but nothing calls
it. Login verifies bcrypt hashes only, so there is no transparent
re-hash of old Django passwords.

---

## S3-as-database for user profiles

**Status:** Replaced.

**Replaced by:** Postgres on RDS. Profile, contracts, claims, match
state, generated documents, and the RFP cache all live in Drizzle-managed
tables; see [Architecture-v2 § 4](Architecture-v2.md#4-postgres-schema)
and [`db/schema.ts`](../front_end/src/db/schema.ts).

Generated plans and proposals now live in `generated_documents`, and
match feedback lives in `match_state`. What still reads or writes the
per-user S3 JSON blob (`users/{username}.json`, via
[`lib/user-data.ts`](../front_end/src/lib/user-data.ts)):

- Password reset. `/api/auth/forgot-password` and
  `/api/auth/reset-password` look the email up in the S3 email index
  (`system/email-index.json`, via `lib/email-index.ts`) and store the
  reset token and new hash in the blob. Signup no longer writes that
  index and login reads Postgres, so this flow has not been ported.
  See [Key Features § 7](Key-Features).
- The SES bounce webhook (see above).
- Legacy generated documents, read as a fallback
  ([`lib/rfp-status.ts`](../front_end/src/lib/rfp-status.ts)).
- Legacy contracts and the legacy flat profile, used by `/upload` and
  the retired v1 pages (`lib/contract-storage.ts`,
  `lib/profile-storage.ts`).

Remaining migration work is tracked in [TODO](TODO).

---

## Agentic scrapers for LA City + SF City

**Status:** LA City entry removed from the registry; SF City present
but disabled.

The agentic scraper (`webscraping/v2/scrapers/agentic.py`) originally
targeted `labavn.org` (LA City) and an SF City procurement URL.

- **LA City** moved from `labavn.org` to RAMP. The agentic entry is
  gone from `SITE_REGISTRY`; the city's bids are now covered by the
  `la_ramp` scraper (`webscraping/v2/scrapers/la_ramp.py`), which reads
  the city's open dataset.
- **SF City** (`sf_city`) is still registered with `enabled=False`
  because its URL returned a 404. The runner skips it.

---

## Pasadena PlanetBids portal

**Status:** Removed from the PlanetBids registry; the city migrated to
OpenGov. The same agency is registered in the OpenGov scraper as
`opengov_pasadena`. For whether that source is currently returning
data, see [COVERAGE.md](../webscraping/v2/COVERAGE.md).

---

## PlanetBids RFPs in user-facing lists

**Status:** Hidden, not removed. PlanetBids portals are still in the
scraper registry and still written to `rfp_cache`, but
[`lib/rfp-source-visibility.ts`](../front_end/src/lib/rfp-source-visibility.ts)
excludes every `planetbids_*` source from the match list, RFP detail,
tracker, and daily roundup. The file's comment gives the reason: gated
attachments can't be read without per-bid enrollment, so those RFPs
can't be scored reliably. See
[`webscraping/v2/PLANETBIDS_VENDOR_PLAN.md`](../webscraping/v2/PLANETBIDS_VENDOR_PLAN.md).
