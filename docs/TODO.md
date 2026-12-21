# TODO — Market Readiness

Tracking remaining work against the [priority list](../README.md):
matching quality → correctness → explainability → security → speed →
completeness → documentation.

Cross-references to active retirements / deferrals live in
[Retired Features](Retired-Features).

Last checked against the code on 2026-12-21. `[x]` items are done and
kept for context; `[ ]` items are open.

---

## Matching quality (priority 1)

- [x] **Match impression + outcome logging** —
      [Matching-Finetuning § 3](Matching-Finetuning.md#3-data-model)
      `match_impressions` / `match_outcomes` tables.
- [x] **Exploration slot** —
      [Matching-Finetuning § 5.3](Matching-Finetuning.md#53-feedback-loop-collapse)
      built but switched off (`matching.exploreEvery` is 0): simulations
      showed no gain.
- [x] **Background match scoring for new RFPs** — `/api/match` is now
      a cache reader. `lib/match-rescore.ts` scores into the
      `match_state` cache after every profile change
      (`lib/match-rescore-trigger.ts`) and after every scrape sync
      (`/api/cron/sync-rfp-cache` calls `rescoreRfpsRefreshedSince`).
      Live scoring only happens for a user with no cached rows yet.
- [ ] **Schedule the full match-state rebuild** —
      `/api/cron/rebuild-match-state` exists as a safety net but
      nothing in the repo calls it on a schedule. It also has to be
      run by hand after `WEIGHTS_VERSION` or `MODEL_VERSION` changes.
- [ ] **Contract duration field and filter on `/matches`** —
      `rfp_cache` has no duration column, so the filter panel has no
      duration filter. The scraper's enrichment step extracts a
      free-text `contract_duration` that only reaches `rfp_cache.raw`.
      The matcher's duration scorer reads `raw.duration_months`, which
      nothing writes, and otherwise guesses from the description, so
      it is neutral for most RFPs. Needs: a parsed months column
      (from `contract_duration` or `contract_start` / `contract_end`),
      the scorer reading it, and a filter chip.
- [ ] **Vendor index and award-history incumbent signal** — the
      webscraping post-process that would fingerprint vendors and
      write `vendors/index.json` was never built. As a result the
      `vendors` table is empty, `vendor_fingerprint` is null
      everywhere, vendor identity resolution finds nothing, and the
      incumbent state machine only has its text-extraction path
      (the TODO in `computeIncumbentState`, `lib/matching-v2.ts`).
      `rfp_bidders` rows are written but never read.
- [ ] **Decide what to do with embeddings** — Voyage embeddings are
      generated and stored for RFPs, specialties and capabilities, but
      the matcher scores from NAICS codes and never reads them. Either
      add a semantic signal or stop paying to embed.
- [ ] **Preferred-certification bonus has no data** — `softCertBonus`
      reads `raw.preferred_certs`, which no scraper or enrichment step
      produces, so the bonus is always 0.
- [ ] **PlanetBids document unblock** — documents are gated per bid
      (Prospective Bidder registration, a public disclosure), not per
      agency. Until this is decided, the 41 PlanetBids portals are
      scraped but hidden from users
      (`lib/rfp-source-visibility.ts`). Business / legal decision;
      tracked in [COVERAGE.md](../webscraping/v2/COVERAGE.md) and
      [PLANETBIDS_VENDOR_PLAN.md](../webscraping/v2/PLANETBIDS_VENDOR_PLAN.md).
- [ ] **BidSync detail pages** — login required, so BidSync RFPs have
      a title and little else. Needs a vendor account or a move to
      agency-direct sources.
- [x] **LA City coverage** — LA moved from `labavn.org` to RAMP and is
      now scraped from the city's open dataset (`la_ramp`).
- [ ] **SF City scraper** — the agentic `sf_city` entry is disabled in
      the registry because its listing URL returns 404. Re-onboard via
      `{"mode":"discover"}` + `{"mode":"onboard"}` when a working
      endpoint is confirmed.
- [x] **OpenGov access** — no bypass needed. The scraper uses the
      direct JSON API at `api.procurement.opengov.com`, which is not
      behind Cloudflare.

## Correctness (priority 2)

- [ ] **`feedback-driven weight tuning`** — the model is built
      ([Matching-Finetuning § 4.0](Matching-Finetuning.md#40-what-is-implemented)).
      Run `npm run weights:train` as picks come in, and promote learned
      weights once there are a few hundred.
- [ ] **License and certification expiry** — `licenses.expires_on` and
      `certifications.expires_on` are stored but the hard gates do not
      check them. An expired credential still counts as held.
- [ ] **Low-confidence document classification** — the classifier
      returns a confidence, but extraction always proceeds. The design
      (Architecture-v2 § 6.3) asks the user to confirm the document
      type below 0.7.
- [ ] **Embedding failures are easy to miss** — when
      `VOYAGE_API_KEY` is missing, `/api/cron/sync-rfp-cache` and
      `/api/cron/critique-rfp-tags` log a warning and still return
      success (the sync response carries `embed_error`), and the
      profile routes only log. Nothing alerts.
- [ ] **NAICS critic ground-truth eval set** — pick ~100 RFPs,
      hand-label primary + secondary NAICS, measure Haiku and Sonnet
      agreement / accuracy. Currently we trust Sonnet over Haiku on
      disagreement without absolute calibration.
- [ ] **Profile aggregation tests** — golden fixtures for
      `lib/claim-acceptance.ts` covering merge / dedup / overwrite
      decisions on each `field_path`. There is no test file for it yet.
- [x] **Saved RFP state → Postgres** — pipeline status and match
      feedback live in `match_state` (`db/queries/match-state.ts`,
      via `PATCH /api/user/rfp-status`). The old `/dashboard/rfp/[id]`
      page still keeps its own session-only saves; see the v1 cleanup
      item under Completeness.
- [x] **Generated Proposal / POE → Postgres migration** — `/api/generate-proposal`,
      `/api/generate-plan-of-execution`, `/api/user/generated-proposal`, and
      `/api/user/generated-poe` now persist to Postgres `generated_documents`
      (with legacy S3 read fallback) and load past style references exclusively
      from the authenticated user's Postgres `contracts` rows (eliminating SSRF).
- [x] **California geographic hierarchy & radius matching** — `lib/geo-matching.ts`
      resolves CA cities → counties → metro regions + Haversine `radiusMiles`
      in both hard work-area gates and location scoring.
- [x] **Certification and license-class matching** —
      `lib/certifications.ts` and `lib/license-classes.ts` parse
      requirement text, treat either/or wording correctly, and mark
      anything unreadable as "check this yourself" instead of
      disqualifying.

## Explainability (priority 3)

- [x] **Profile completeness indicator** — `/profile/v2` now renders a
      **Profile Completeness & Match Strength** breakdown card explaining
      what's filled, what's missing, and how each field affects match accuracy.
      Each missing field shows the points it would add and links to its
      section (`lib/profile-completeness.ts`).
- [x] **Per-field provenance in `/profile/v2`** — wired `/api/profile/provenance`
      into `/profile/v2` so accepted claims show their source document link
      and verbatim snippet.
- [x] **Citation & gap preview on match list** — `/matches` cards surface
      the strongest evidence citation and top blocker/gap inline alongside
      Quick Save and structured good/bad feedback.
- [x] **Eligibility section on the RFP page** — licenses,
      certifications, set-asides, clearances, work location,
      experience and industry in one color-coded, collapsible list
      with a note on each unmet row (`hardRequirements()` in
      `lib/matching-v2.ts`). Shipped as "Hard requirements", renamed
      2026-12-21.
- [ ] **Cite the source contract in match breakdowns** —
      `profileClaimSource` is on the breakdown type and the detail
      page renders it, but no scorer fills it in.

## Security (priority 4)

- [ ] **IAM permission scoping** — the CodeBuild role in
      `webscraping/v2/deploy/aws-setup.sh` grants its ECR and
      CloudWatch Logs actions on `Resource: "*"`. Scope to the
      specific repository and log group.
- [ ] **AWS Secrets Manager** — the scrape Lambda still takes
      `ANTHROPIC_API_KEY` and `GROQ_API_KEY` as template parameters
      and exposes them as env vars
      (`webscraping/v2/deploy/template.yaml`). Move them to Secrets
      Manager, as the PlanetBids and SAM.gov credentials already are.
- [ ] **CSRF tokens** — `SameSite=Strict` cookies mitigate same-origin
      CSRF; explicit tokens still deferred. Low priority.
- [ ] **Style nonce support** — Tailwind v4 still requires
      `'unsafe-inline'` for `style-src`. Track upstream.
- [ ] **S3 backup strategy** — set up cross-region replication or
      scheduled snapshots for `civitas-ai`. As of 2026-12-21 the bucket
      has versioning but no replication and no lifecycle rules.

## Speed (priority 5)

- [ ] **`/matches` pagination** — `/api/match` returns up to 1000
      cached rows in one response and all filtering and sorting
      happens in the browser. Move to server-side paging and filters
      before the catalog outgrows that.
- [ ] **Tracker calendar virtualization** — FullCalendar renders every
      key date in the user's pipeline; profile and decide on
      virtualization at 100+ saved RFPs.
- [ ] **Vercel function cold starts** — profile the slowest cron and
      `/api/match` paths after the next deploy.

## Completeness (priority 6)

- [x] **Unit tests in CI** — `.github/workflows/tests.yml` runs the
      Python unit tests, `npm run typecheck` and `npm test` on every
      push and pull request.
- [ ] **Lint in CI** — `npm run lint` now finishes with 0 errors and
      69 warnings, but CI does not run it. Add it to `tests.yml` and
      work the warnings down.
- [ ] **End-to-end tests** — full user flow: signup → verify →
      onboard → upload → claim review → matches → save → tracker.
- [ ] **API route unit tests** — coverage on each `/api/*` route with
      edge cases. Today's tests cover `src/lib` only.
- [ ] **Load testing** — verify Vercel function limits under concurrent
      load.
- [ ] **Error monitoring** — partly done. Server routes and the
      browser record `error_occurred` events, and `/admin/kpis` has an
      Errors section. There is still no alerting or stack-trace
      clustering (Sentry or similar).
- [ ] **Remove the v1 surface** — `/dashboard`, `/dashboard/rfp/[id]`,
      `/profile`, `/profile-setup` and `/upload` are still in the
      repo, along with `lib/rfp-matching.ts`, `lib/extraction.ts`,
      the v1 `/api/contracts` and `/api/profile/extract|refresh`
      routes, and the S3 user-data path for generated documents that
      only the old dashboard writes. Most are redirected in
      `next.config.ts`; `/dashboard/rfp/[id]` and `/upload` are not.
      Read [Retired Features](Retired-Features) first.
- [x] **Verification email resend** — `/api/auth/resend-verification`
      plus send-failure messages on the signup page.
- [x] **AI Proposal / POE generation (Bid Studio)** — re-surfaced on
      `/matches/[rfpId]` via `BidStudio.tsx` with three tabs: Bid / No-Bid
      Plan of Execution, Style-Matched Proposal Draft (with iterative
      refinement, Markdown + DOCX export, and Postgres persistence), and
      Form Auto-Fill Fact Sheet from verified profile data.

## Documentation (priority 7)

- [ ] **Per-source coverage snapshot in `/admin/kpis`** — surface the
      scraper health rollup (`_summary.json`, written by
      `webscraping/v2/pipeline/health.py`) inside the admin dashboard
      so we notice stale scrapers without manually hitting S3.
- [ ] **Operator runbook** — concrete "what to do when X" entries for
      cron failures, email bounce volume spikes, RDS connection
      saturation, and Vercel deploy rollback.
