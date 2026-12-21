# TODO — Market Readiness

Tracking remaining work against the [priority list](../README.md):
matching quality → correctness → explainability → security → speed →
completeness → documentation.

Cross-references to active retirements / deferrals live in
[Retired Features](Retired-Features).

---

## Matching quality (priority 1)

- [x] **Match impression + outcome logging** —
      [Matching-Finetuning § 3](Matching-Finetuning.md#3-data-model)
      `match_impressions` / `match_outcomes` tables.
- [x] **Exploration slot** —
      [Matching-Finetuning § 5.3](Matching-Finetuning.md#53-feedback-loop-collapse)
      built but switched off (`matching.exploreEvery` is 0): simulations
      showed no gain.
- [ ] **Background match scoring for new RFPs** — `rfp_cache` rows
      added by a scrape are scored on first user demand and a
      fire-and-forget background populate via
      `lib/match-rescore-trigger.ts`. Convert into a scheduled cron
      so users always land on pre-scored results.
- [ ] **Contract duration filter on `/matches`** — needs the
      `contract_duration` column populated by enrichment + a UI
      filter chip. Currently we extract `contract_start` /
      `contract_end` separately; consolidate.
- [ ] **PlanetBids document unblock** — per-agency vendor
      registration would unlock PDF-extracted requirements
      (NAICS, licenses, certs, deliverables) for ~43 portals. Legal /
      ops decision; tracked in
      [COVERAGE.md](../webscraping/v2/COVERAGE.md).
- [ ] **Agentic LA + SF on Lambda** — LA's `labavn.org` DNS-fails;
      SF URL is 404. Re-onboard via `{"mode":"discover"}` +
      `{"mode":"onboard"}` when working endpoints are confirmed.
- [ ] **OpenGov Cloudflare bypass** — Pasadena (and any future
      OpenGov onboards) blocked. Investigate API-only path or a
      bypass service.

## Correctness (priority 2)

- [ ] **`feedback-driven weight tuning`** — the model is built
      ([Matching-Finetuning § 4.0](Matching-Finetuning.md#40-what-is-implemented)).
      Run `npm run weights:train` as picks come in, and promote learned
      weights once there are a few hundred.
- [ ] **NAICS critic ground-truth eval set** — pick ~100 RFPs,
      hand-label primary + secondary NAICS, measure Haiku and Sonnet
      agreement / accuracy. Currently we trust Sonnet over Haiku on
      disagreement without absolute calibration.
- [ ] **Profile aggregation tests** — golden fixtures for
      `lib/claim-acceptance.ts` covering merge / dedup / overwrite
      decisions on each `field_path`.
- [x] **Generated Proposal / POE → Postgres migration** — `/api/generate-proposal`,
      `/api/generate-plan-of-execution`, `/api/user/generated-proposal`, and
      `/api/user/generated-poe` now persist to Postgres `generated_documents`
      (with legacy S3 read fallback) and load past style references exclusively
      from the authenticated user's Postgres `contracts` rows (eliminating SSRF).
- [x] **California geographic hierarchy & radius matching** — `lib/geo-matching.ts`
      resolves CA cities → counties → metro regions + Haversine `radiusMiles`
      in both hard work-area gates and location scoring.

## Explainability (priority 3)

- [x] **Profile completeness indicator** — `/profile/v2` now renders a
      **Profile Completeness & Match Strength** breakdown card explaining
      what's filled, what's missing, and how each field affects match accuracy.
- [x] **Per-field provenance in `/profile/v2`** — wired `/api/profile/provenance`
      into `/profile/v2` so accepted claims show their source document link
      and verbatim snippet.
- [x] **Citation & gap preview on match list** — `/matches` cards surface
      the strongest evidence citation and top blocker/gap inline alongside
      Quick Save and structured good/bad feedback.

## Security (priority 4)

- [ ] **IAM permission scoping** — CodeBuild / CloudWatch policies use
      `Resource: "*"` — scope to specific resources before production
      tightening (kept for dev flexibility).
- [ ] **AWS Secrets Manager** — Move Lambda LLM keys (`ANTHROPIC_API_KEY`,
      `GROQ_API_KEY`, `VOYAGE_API_KEY`) out of env vars.
- [ ] **CSRF tokens** — `SameSite=Strict` cookies mitigate same-origin
      CSRF; explicit tokens still deferred. Low priority.
- [ ] **Style nonce support** — Tailwind v4 still requires
      `'unsafe-inline'` for `style-src`. Track upstream.
- [ ] **S3 backup strategy** — set up cross-region replication or
      scheduled snapshots for `civitas-ai`.

## Speed (priority 5)

- [ ] **Match list initial render** — `/matches` first paint is
      dominated by `/api/match` + profile fetch; investigate streaming
      the cached rows from `match_state` before live scoring backfills.
- [ ] **Tracker calendar virtualization** — FullCalendar renders every
      key date in the user's pipeline; profile and decide on
      virtualization at 100+ saved RFPs.
- [ ] **Vercel function cold starts** — profile the slowest cron and
      `/api/match` paths after the next deploy.

## Completeness (priority 6)

- [ ] **End-to-end tests** — full user flow: signup → verify →
      onboard → upload → claim review → matches → save → tracker.
- [ ] **API route unit tests** — coverage on each `/api/*` route with
      edge cases.
- [ ] **Load testing** — verify Vercel function limits under concurrent
      load.
- [ ] **Error monitoring** — Sentry or Vercel Analytics for production
      error tracking (Vercel logs alone don't cluster).
- [x] **AI Proposal / POE generation (Bid Studio)** — re-surfaced on
      `/matches/[rfpId]` via `BidStudio.tsx` with three tabs: Bid / No-Bid
      Plan of Execution, Style-Matched Proposal Draft (with iterative
      refinement, Markdown + DOCX export, and Postgres persistence), and
      Form Auto-Fill Fact Sheet from verified profile data.

## Documentation (priority 7)

- [ ] **Per-source coverage snapshot in `/admin/kpis`** — surface the
      `webscraping/v2/scrapes/v2/_summary.json` health rollup inside
      the admin dashboard so we notice stale scrapers without manually
      hitting S3.
- [ ] **Operator runbook** — concrete "what to do when X" entries for
      cron failures, Resend bounce volume spikes, RDS connection
      saturation, and Vercel deploy rollback.
