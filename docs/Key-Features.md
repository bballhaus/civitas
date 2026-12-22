# Key Features

Walkthrough of each live product feature, from user interaction down
to backend persistence. For retired components (legacy dashboard, v1
profile editor, v1 matcher, legacy bulk upload), see
[Retired Features](Retired-Features).

---

## 1. RFP Discovery & Matching (`/matches`)

### What it does

Users land on a list of open government RFPs collected from California
procurement portals and SAM.gov, each scored 0-100 against their
onboarded profile. Filters, sort, prime / sub eligibility, incumbent
chips, and data-coverage badges keep the long tail readable.

### How it works

**Data pipeline** (full detail in
[`webscraping/v2/README.md`](../webscraping/v2/README.md) and
[`webscraping/v2/COVERAGE.md`](../webscraping/v2/COVERAGE.md)):

1. The scraper Lambda runs on EventBridge schedules. The checked-in
   SAM template
   ([`webscraping/v2/deploy/template.yaml`](../webscraping/v2/deploy/template.yaml))
   declares a Cal eProcure rule (default `rate(48 hours)`) and a daily
   pipeline rule; the rules live in AWS can differ from the template.
   Source scrapers under `webscraping/v2/scrapers/` (Cal eProcure,
   PlanetBids, BidSync, OpenGov, Bonfire, LA RAMP, SAM.gov) write
   per-source manifests to
   `s3://<bucket>/scrapes/v2/manifests/{source_id}/latest.json`.
2. PDF text is extracted via PyMuPDF and enriched by an LLM
   (`webscraping/v2/pipeline/enrich.py`; the default provider is
   Anthropic with Claude Haiku 4.5, Groq as fallback) into structured
   requirements: NAICS, certifications, licenses, clearances,
   deliverables, evaluation criteria, incumbent vendor, key dates
   (Q&A, pre-bid, site visit, award, contract start / end).
3. After each source finishes, the runner calls
   [`/api/cron/sync-rfp-cache`](../front_end/src/app/api/cron/sync-rfp-cache/route.ts),
   which populates `rfp_cache`, runs the Haiku-based NAICS tagger
   (`lib/rfp-tagger.ts`) for `primary_naics` + up to 4
   `secondary_naics` + a short `scope_summary`, refreshes
   Voyage-3-large embeddings on rows that lack one, and rescores the
   refreshed RFPs for every user in the background.
4. A separate cron route
   ([`/api/cron/critique-rfp-tags`](../front_end/src/app/api/cron/critique-rfp-tags/route.ts))
   runs a Sonnet 4.6 audit (`lib/rfp-tag-critic.ts`) over rows where
   `naics_critiqued_at IS NULL`, corrects systematic Haiku failure
   modes (tagging the agency instead of the work, etc.), and re-embeds
   and rescores anything Sonnet changed.

PlanetBids RFPs are still scraped into `rfp_cache` but are hidden from
every user-facing list (`lib/rfp-source-visibility.ts`). LA RAMP bids
the city has closed early are hidden from suggestions as well.

**Match scoring** (`lib/matching-v2.ts`; full spec in
[Matching-Algorithm-v2](Matching-Algorithm-v2)):

- **Hard gates** decide prime eligibility: license class, required
  certifications, set-aside restrictions, a hard work-area limit,
  required past government experience, and NAICS fit (the vendor needs
  a code with substitutability ≥ 0.5 against the RFP's primary code).
  Gates fire only on non-empty RFP data: `licenses_required: []` means
  "we don't know," not "no license needed."
- **Licenses** (`lib/license-classes.ts`): free-text requirements such
  as "CSLB A License", "Class C-10 or B", or "B-2" are parsed into the
  class codes users pick in onboarding. When an entry lists
  alternatives, holding any one of them is enough.
- **Certifications and set-asides** (`lib/certifications.ts`):
  requirement text is mapped to known certifications (DBE, DVBE, SB,
  SDVOSB, ISO 9001, DIR registration, and so on) and compared with
  what the vendor holds. Text the parser can't place is never treated
  as missing. It is returned in `requirementsToCheck` instead, which
  match cards show as "To confirm".
- **Location** (`lib/geo-matching.ts`): RFP locations are resolved to
  California cities, counties, and regions, and matched against the
  vendor's work areas, including radius areas. A location that can't
  be placed is not scored and does not trip the hard work-area gate. A
  preferred (non-hard) area does not satisfy a hard travel limit.
- **Weighted categories**: Capability 0.40 (NAICS substitutes matrix,
  `lib/naics-similarity.ts`), Scope 0.15, Specialty 0.10 (exact NAICS
  overlap), Complexity 0.10, Agency 0.10, Location 0.10, Duration
  0.05. A category with no data is dropped from the average instead of
  counting as zero. Preferred certifications add a small bonus (up to
  0.15).
- **Win probability** is separate from score. When the RFP text names
  an incumbent vendor, the state is `likely` and win probability is
  scaled down; otherwise the state is `unknown`. The award-history
  paths that would produce `open_field` are not wired in yet.
- **Sub-on-prime track** runs in parallel with its own weights.
  Failing a prime gate routes the RFP to sub eligibility instead of
  disqualifying it.
- Every category emits a citation: the RFP phrase + the profile claim
  that justified it.

Specialty and capability embeddings (Voyage) are still generated and
stored, but the current matcher does not read them. Capability and
Specialty are both NAICS-based.

**Serving to the frontend:**

- `GET /api/match` (list) and `GET /api/match/[rfpId]` (detail) read
  pre-scored matches from `match_state.cached_*` / `match_data`. A
  user with nothing cached yet is scored inline once, and a background
  populate is scheduled.
- Profile changes, accepted claims, RFP sync, and NAICS critique runs
  trigger a rescore; `lib/match-rescore.ts` is the sole writer. While
  one is pending, `/matches` shows an "Updating your matches…" banner
  and polls.
- The list returns up to 1,000 open RFPs. Filtering, sorting, and
  paging (30 cards at a time) happen in the browser.

**Filters and sort** (`app/matches/FilterPanel.tsx`): text search,
minimum score, due within N days, minimum lead time, hide likely
incumbents, hide limited-data RFPs, saved only, eligibility (any /
prime / sub), agencies to include or exclude, locations, sources,
capabilities, NAICS codes, and value buckets. Sort by match score, win
probability, sub score, soonest deadline, or highest value. Filter
state lives in the URL, so a filtered view can be bookmarked or
shared. There is no contract-duration filter.

**On each card:** Save (adds the RFP to the tracker) and good / bad
feedback. Marking a match bad opens a picker of six reasons (wrong
industry, out of service area, too big / too small, likely incumbent,
missing license or cert, not enough lead time).

---

## 2. Onboarding Wizard (`/onboarding`)

### What it does

A guided interview that captures the matching-critical fields directly
from the user, instead of relying on document extraction. Each change
persists immediately; the user can leave and resume.

### How it works

1. Identity (company, year founded, employee band, website)
2. Specialties: the two or three core lines of work
3. Capabilities: broader picks
4. NAICS codes: searchable, multi-select, optional
5. Licenses: typed by class (CSLB A / B / C-XX, and others), with
   optional number and expiry
6. Certifications: hard vs soft
7. Geography: the cities they work in, with an optional travel
   limit (miles outside those places)
8. Scope & duration: `scope_min_usd`, `scope_max_usd`, duration
   preference, complexity preference
9. Capacity & history: prime-vs-sub posture, government experience
   tiers, agency relationships
10. Review: weighted completeness breakdown and the daily-roundup
    opt-in

Each step's data goes through a `CommitProvider`
(`app/onboarding/commit.tsx`). Scalar fields are sent with
`PATCH /api/profile/`; list rows are added with `POST` and removed
with `DELETE` on the per-entity endpoints under `/api/profile/`.
Specialty and capability picks also feed the profile's NAICS codes
(`lib/profile-naics.ts`), which is what the matcher scores on. The
wizard warns before Finish if the profile has no NAICS codes.

On Finish, `POST /api/onboarding/state/` sets `profiles.onboarded_at`
and the user is sent to `/contracts?from=onboarding` to upload past
documents (or back to `/profile/v2` in edit mode). Step 1 also offers
a shortcut to upload documents first.

Onboarding step UI lives in `app/onboarding/Steps.tsx` and is reused
inside `/profile/v2`'s `EditableSection`s, so the wizard and the
profile editor stay in lock-step. In the profile editor the same
widgets run in deferred mode: edits are held in a draft and written
when the user clicks Save.

---

## 3. Contract Claim Review (`/contracts`, `/contracts/[id]/review`)

### What it does

Users upload past proposals, executed contracts, capability statements,
and license certificates. The system classifies each document, extracts
typed facts ("claims") with snippets and confidence, and surfaces them
for accept / edit / reject before any profile row changes.

### How it works

1. **Upload** to `POST /api/contracts/v2/`. The page accepts several
   files at once (PDF, DOCX, DOC, TXT; 25 MB each) and posts them one
   at a time. Each file is validated (size, extension, magic bytes),
   saved to `s3://<bucket>/uploads/{user_id}/{contract_id}/`, text
   extracted via mupdf / mammoth, PII-redacted, then classified with
   Claude Haiku 4.5 (`lib/contract-pipeline-v2.ts`).
2. **Classifier** outputs `document_type`: `proposal` /
   `executed_contract` / `capability_statement` / `license_doc` /
   `rfp_solicitation` / `other`, plus a `contract_status` for
   proposals / executed contracts. The `rfp_solicitation` category is
   a guardrail. If the user uploads the agency's RFP instead of their
   own work, no claims are extracted, so "RFP requires Class A
   license" is never recorded *as if the user holds Class A*. The page
   asks whether to keep or delete the file.
3. **Targeted extractor** (Sonnet 4.6) runs the per-`document_type`
   prompt; output is an array of claims with `field_path`, `value`,
   `snippet`, and a `confidence` that's multiplied by a source-type
   weight (executed contract = 1.0, license document = 1.0, proposal
   won = 0.9, proposal with unknown status = 0.75, proposal lost or in
   progress = 0.7, capability statement = 0.75, other = 0.5).
4. **Review** at `/contracts/[id]/review`: grouped by `field_path`,
   each claim shows its snippet and confidence. Accept / Edit / Reject
   per claim, plus "Accept all". Accept writes through
   `lib/claim-acceptance.ts` to the corresponding profile table and
   triggers a match rescore.

Accepted claims keep their snippet, so `/api/profile/provenance` can
answer "why does my profile say X." The profile page lists them in its
profile-strength card with a link back to the source document's review
page.

Uploaded proposals, executed contracts, and capability statements are
also the style reference for Bid Studio's proposal drafts (see § 6).

---

## 4. Bidding Tracker (`/tracker`, `/home`)

### What it does

Once a user saves an RFP, it enters their bidding pipeline. They
move it through six states (`saved` → `in_progress` → `bid_submitted`
→ `won` / `lost` / `no_bid`) and work through a default 12-item list:
eight to-dos (review attachments, confirm bid/no-bid, submit
questions, attend pre-bid, site visit, draft, internal review, submit
bid) and four informational dates (Q&A answers posted, award decision,
contract start, contract end). Custom tasks can be added inline.

### How it works

- **Pipeline state** lives in `match_state.status` with a
  `status_changed_at` audit column. Transitions go through
  `PATCH /api/user/rfp-status/`; the same route also writes
  match feedback (`good` / `bad` + reason).
- **Default tasks** are seeded by that `PATCH` whenever a status is
  set and the RFP has no tasks yet. Template items tied to a date
  (Q&A deadline, pre-bid meeting, site visit, bid deadline, award,
  contract start / end) take their due date from the RFP's extracted
  key dates. Further task CRUD goes through `/api/tasks/` and
  `/api/tasks/[id]/`.
- **Tracker page** has a FullCalendar month / week view and six
  pipeline columns; dragging a card between columns changes its
  status.
- **Home dashboard** shows four stat cards (Saved, In progress, Bid
  submitted, Due in 30 days), a hand-rolled mini calendar of deadlines
  and tasks, and the upcoming-deadlines list. All of it comes from
  `GET /api/tracker`.

---

## 5. RFP Detail (`/matches/[rfpId]`)

### What it does

The full match deep-dive: score and win probability, a color-coded
Eligibility section, Prime + Sub track tabs with per-category
citations, LLM-generated summaries, Bid Studio, attachments, contact
details, and the save / feedback actions.

### How it works

The page loads `GET /api/match/[rfpId]` once on mount, which returns
the full v2 `DetailResponse` (RFP metadata, score, win probability,
tier, prime / sub eligibility, gate failures, hard requirements,
incumbent state, `data_quality`, breakdown rows with citations,
sub-track breakdown).

**Eligibility.** One section lists everything that can rule the
vendor out as prime, each row tagged red "Not met", amber "Confirm",
or green "Met": licenses (in the RFP's own wording), certifications,
set-asides, clearances, work location against a hard work-area limit,
past government experience, and industry (NAICS) when it disqualifies.
Rows come from `hardRequirements()` in `lib/matching-v2.ts`, which
uses the same checks as the hard gates, so "Not met" means not
eligible as prime. Requirements the parser can't interpret, and all
clearances (profiles don't record them), show as "Confirm". The
section starts collapsed; its header shows the counts ("2 not met",
"1 to confirm", or "All met"), and opening it fires
`rfp_section_expanded` with `section: "eligibility"`. Inside, not-met
rows sort first, and each row that isn't met carries a one-line note
on why and what to do (`REQUIREMENT_NOTES` in the page). If the vendor
can't bid as prime, a line below says whether the sub track is still
open.

Three LLM summaries are requested on demand and streamed as plain text
(Claude Haiku 4.5):

- **Match summary** (`/api/match-summary/`): natural language "why is
  this a good / bad fit?"
- **RFP requirements summary** (`/api/rfp-requirements-summary/`):
  "what does this RFP ask for?"
- **Capabilities analysis** (`/api/capabilities-analysis/`): gap
  analysis between profile capabilities and RFP requirements.

Save / unsave works inline; once an RFP is past `saved`, the button is
replaced by a link to the tracker. Good / bad match feedback writes to
`match_state.feedback_*` with a snapshot of the score the user saw (so
feedback remains explainable after the live score changes).

**Attachments** (`lib/attachment-links.ts`). Files mirrored to S3 are
served through `/api/attachments/[...key]`, which checks auth and
redirects to a fresh presigned URL. Source links that still open are
linked directly. Links that only worked for the scraper (expired
signed URLs, Cal eProcure session links) are replaced with a link to
the RFP's page on the portal.

The page also fires fine-grained KPI events (`rfp_viewed`,
`rfp_section_expanded`, `rfp_attachment_clicked`,
`rfp_external_link_clicked`, `rfp_dwell`) and logs a detail impression
for the learning log (§ 10).

---

## 6. Bid Studio (on `/matches/[rfpId]`)

### What it does

Three tools on the RFP detail page for deciding on and preparing a
bid: an internal bid / no-bid plan, a proposal first draft, and a
copy-paste packet of company facts for agency forms.

### How it works

- **Bid / No-Bid Plan** (`POST /api/generate-plan-of-execution/`):
  the route loads the RFP from `rfp_cache` and the user's profile,
  runs the matcher, and asks the configured LLM (`lib/llm.ts`) for a
  Markdown plan with a verdict, what the vendor already qualifies for,
  gaps with actions, a compliance checklist, and execution phases and
  risks.
- **Proposal Draft** (`POST /api/generate-proposal/`): a five-section
  Markdown draft grounded in the RFP and the profile. With "use past
  documents" on, up to six of the user's own uploaded proposals,
  executed contracts, and capability statements (from the `contracts`
  table) are passed as a style reference. The prompt forbids inventing
  projects or credentials and asks for bracketed placeholders instead.
- **Refine**: either document can be revised by sending the current
  text plus a one-line instruction to the same route.
- **Storage**: results are saved to the `generated_documents` table
  (`lib/generated-docs.ts`), one current document per user, RFP, and
  kind. `GET /api/user/generated-poe/` and
  `GET /api/user/generated-proposal/` reload them when the page opens;
  `DELETE` removes them. Documents generated before the move to
  Postgres are still read from the legacy S3 user file as a fallback.
- **Export**: copy, `.md` download, or `.docx` download (built in the
  browser with the `docx` package).
- **Form Auto-Fill**: a client-side fact sheet built from
  `GET /api/profile/` (identity, NAICS and capabilities, active and
  expired licenses, certifications, work areas, agency relationships),
  with a copy button per block and for the whole packet.

Generation fires the `poe_generated` / `poe_regenerated` and
`proposal_generated` / `proposal_regenerated` KPI events.

---

## 7. Authentication & Session

### What it does

JWT-based auth with HttpOnly cookies. Signup requires email
verification unless the `SKIP_EMAIL_VERIFICATION` flag is set.

### How it works

- **Login** (`/api/auth/login/`): accepts a username or the account's
  email (username wins if both could match), bcrypt-verify against Postgres, set
  the `civitas_session` JWT cookie (`HttpOnly`, `SameSite=Strict`,
  `Secure` in production, 7-day expiry). Rate-limited to 5 attempts
  per 15 minutes per IP.
- **Signup** (`/api/auth/signup/`): write `pending_users`, send a
  verification email through Resend. The link is valid for 24 hours.
  The response includes a `signupId` and whether the email was sent.
  Click-through (`/api/auth/verify-email`) promotes the row into
  `users`, sets the cookie, and redirects to `/onboarding`.
- **Resend verification** (`/api/auth/resend-verification/`): the
  post-signup notice (`components/VerifyEmailNotice.tsx`) tells the
  user to check spam, shows a failure state if the first send did not
  go out, and offers a Resend button with a 60-second cooldown. The
  route identifies the attempt by `signupId` (not by email address),
  re-sends the same link, extends the expiry by 24 hours on success,
  and is limited to 5 requests per IP and 3 per email per 15 minutes.
  Expired attempts are not revived.
- **Password rules**: 8+ chars, one upper / one lower / one special.
  Bcrypt (12 rounds).
- **Password reset**: `/api/auth/forgot-password/` emails a link with
  a single-use token (1-hour expiry; only its SHA-256 is stored, in
  `account_tokens`). `/api/auth/reset-password/` redeems it, writes the
  new hash to Postgres and signs the account out everywhere.
- **Account section** (`/profile/v2`, `AccountSection.tsx`): shows the
  username and email, and offers:
  - *Change email* (`/api/auth/change-email/`): needs the current
    password. A link goes to the new address (24-hour token); the
    change happens when the button on `/confirm-email-change` is
    pressed, and the old address is told.
  - *Change password* (`/api/auth/change-password/`): needs the
    current password; signs out other sessions.
  - *Sign out everywhere* (`/api/auth/logout-all/`).
  - *Download my data* (`/api/auth/export/`): a JSON file of the
    user's rows, without password hashes, tokens or embeddings.
  - *Delete my account* (`/api/auth/delete-account/`): needs the
    current password. The account is closed at once, its S3 files are
    purged, then its rows are deleted. If the purge fails the request
    returns 202 and the hourly cron retries it.
- **Session revocation**: each JWT carries `users.session_version`.
  A password change or reset, "sign out everywhere" and account
  deletion bump it, which ends every other session.
- **Legal pages**: `/terms` and `/privacy` (shared layout in
  `components/LegalPage.tsx`, contact address and date in
  `lib/legal.ts`), linked from signup and the landing page footer.
- **Data isolation**: user-scoped routes call
  `getAuthenticatedUser(request)` from `lib/auth.ts` before any DB or
  S3 read and scope queries by that user's id.

See [Security & Optimization](Security) for the full security control
matrix.

---

## 8. Daily Roundup Email

### What it does

Once-a-day morning digest of high-fit RFPs the user has not opened,
sent at each user's local 7am to anyone who opts in.

### How it works

1. The opt-in is a toggle on the onboarding review step and in the
   Notifications section of `/profile/v2`. Turning it on stores the
   browser's IANA timezone in `profiles.daily_roundup_timezone`.
2. An hourly EventBridge rule invokes
   [`infra/notifications/lambda.mjs`](../infra/notifications/lambda.mjs),
   which POSTs `/api/cron/daily-roundup/` with the cron Bearer secret.
3. The route reads `profiles WHERE daily_roundup_enabled = true`,
   keeps users whose local hour is 7 and who were not sent a digest in
   the last 23 hours, runs `matching-v2.ts` against the open, visible
   RFP catalog, keeps matches scoring ≥75, drops any with a non-null
   `match_state.viewed_at`, and sends up to 10 via Resend
   ([`lib/email.ts`](../front_end/src/lib/email.ts) →
   `sendDailyRoundupEmail`). Links point at `/matches/[rfpId]`.
   Accounts that are being deleted are skipped.
4. Each email carries a signed unsubscribe link to `/unsubscribe`,
   where a button POSTs `/api/email/unsubscribe/` and turns the roundup
   off, plus `List-Unsubscribe` headers for one-click unsubscribe.
5. After the emails go out, the same cron run retries account
   deletions whose file purge failed (at most 5 per run).

`viewed_at` is set only by `POST /api/rfp-views`, which the current
detail page does not call (only the legacy `/dashboard/rfp/[id]` page
does). In practice an RFP opened on `/matches/[rfpId]` can appear in a
later digest again.

The Lambda is intentionally trivial so business logic stays in
Next.js (DB schema, matcher, Resend wiring) without being duplicated.

---

## 9. Admin KPI Dashboard (`/admin/kpis`)

### What it does

Internal-only dashboard for measuring product usage. Allowlist-gated.
Shows DAU / WAU / MAU, signup and funnel rollups, per-event counters,
click-through, filter and search behavior, onboarding timing, tracker
activity, application errors, time-series charts, and raw event
drill-down.

### How it works

- `lib/event-log.ts` writes every server event to
  `civitas-kpi-events` (DynamoDB), updating per-user counters and
  funnel checkpoints in `civitas-kpi-users`. `recordError` logs
  application errors as `error_occurred` events.
- `lib/event-tracker.ts` plus `/api/events/track/` are the client-side
  equivalent (allowlisted `CLIENT_EVENT_TYPES` only).
- `lib/kpi-aggregator.ts` runs nightly via
  `/api/admin/aggregate-kpis/` (Vercel Cron at 08:00 UTC, protected by
  `CRON_SECRET`) and writes `metrics/aggregate/latest.json` plus
  `metrics/aggregate/daily/{YYYY-MM-DD}.json` to S3.
- `/admin/kpis` reads the snapshot via `/api/admin/kpis/`, time-series
  via `/api/admin/kpis/timeseries/?granularity=day|week|month`, and
  raw events via `/api/admin/events/?type=...` (DynamoDB
  `byEventType` GSI).

A CLI alternative, `npm run kpi:funnel [username]`, runs against
DynamoDB directly. See [KPIs](KPIs) for the event taxonomy and the
report format.

---

## 10. Match Learning Log & Weight Learning

### What it does

Records which matches each user was shown and what they did about
them, and uses those picks to estimate better category weights for the
matcher. It does not change any displayed score on its own. Design
notes are in [Matching-Finetuning](Matching-Finetuning).

### How it works

- **Impressions.** `lib/impression-tracker.ts` reports a match card
  only after at least half of it has been on screen for one second,
  batched to `POST /api/match/impressions`. Opening a detail page logs
  a `detail` impression, and viewing the Sub tab or sub-sorted list
  logs a separate `_sub` surface. The server
  (`lib/match-learning-log.ts`) stores each row in `match_impressions`
  with the per-category scores, position, weights version, and model
  version, and skips an item if the result on screen no longer matches
  the stored one.
- **Outcomes.** `PATCH /api/user/rfp-status` writes a `match_outcomes`
  row for every save, status change, rating, and undo, linked to the
  impression for the track (prime or sub) the user was viewing. Reason
  edits and undos stay linked to the action they revise. Outcomes are
  stored before the route responds so they stay in order.
- **Model.** `lib/match-weight-model.ts` is a Bayesian conditional
  logit: each list visit is a choice set, and the prior is centred on
  the hand-tuned weights, so little data moves the weights very
  little.
- **Training.** `npm run weights:train` fits the model and prints a
  report. With `--save` it stores the posterior in
  `match_weight_posteriors`. Promoting learned weights is a manual
  edit of `WEIGHTS` in `lib/matching-v2.ts` (currently
  `WEIGHTS_VERSION = "hand-tuned-2"`).
- **Exploration.** When `matching.exploreEvery` in
  `civitas.config.json` is above 3, one slot in every that many on the
  default-sorted `/matches` list goes to an RFP that ranks well under
  weights sampled from the posterior (`lib/match-weight-posterior.ts`,
  `lib/match-exploration.ts`). It is set to `0`, so exploration is
  off.
