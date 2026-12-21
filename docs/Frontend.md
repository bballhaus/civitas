# Frontend Architecture

Civitas's frontend is a **Next.js 16** application (App Router) with
React 19, TypeScript, and Tailwind CSS 4. The same Next.js deployment
handles both the React UI and the API routes; everything ships to
Vercel.

The header navigation (`components/AppHeader.tsx`) links five surfaces:
`/home`, `/matches`, `/tracker`, `/contracts`, and `/profile/v2`, plus a
light/dark theme toggle and Log out. The older routes `/dashboard`,
`/profile`, and `/profile-setup` are redirected in `next.config.ts` to
`/matches`, `/profile/v2`, and `/onboarding`. See
[Retired Features](Retired-Features).

## Tech Stack

| Technology | Purpose |
|---|---|
| Next.js 16.2 | React framework + server-side API routes |
| React 19.2 | UI rendering |
| TypeScript 5 | Type-safe development (`strict: true`) |
| Tailwind CSS 4 | Utility styling; dark-mode overrides live in `app/globals.css` |
| Provider-agnostic LLM (`lib/llm.ts`) | Server-side LLM calls (Anthropic / OpenAI / Groq). `civitas.config.json` currently selects Anthropic with Claude Haiku 4.5 |
| Anthropic SDK | Direct calls for NAICS tagging + critic (Haiku + Sonnet) and NAICS inference for profiles |
| AWS SDK (S3 + DynamoDB) | KPI events, KPI snapshots, raw uploads, scraped manifests, attachment proxy |
| Drizzle ORM + Postgres | Users, profile, contracts, claims, match state, match learning log, tracker tasks, generated documents, RFP cache |
| Resend | Transactional email (verification, password reset, daily roundup) |
| jose + bcryptjs | JWT signing / verification and password hashing |
| mupdf + mammoth | PDF and DOCX text extraction |
| docx | Word (.docx) export of generated plans and proposals in Bid Studio |
| FullCalendar | Bidding-tracker calendar view |
| react-markdown | Rendering generated summaries, plans, and proposals |

## Directory Structure

```
front_end/src/
├── app/                              # Next.js App Router
│   ├── page.tsx                      # Public landing page; signed-in visitors are redirected to /home
│   ├── layout.tsx                    # Root layout (fonts, global CSS, KpiInit; reads headers so the CSP nonce applies)
│   ├── globals.css                   # Tailwind import + dark-mode overrides
│   ├── login/page.tsx                # Login form (username or email)
│   ├── signup/page.tsx               # Registration + password rules + "check your inbox" notice
│   ├── forgot-password/, reset-password/  # Password reset flow
│   ├── confirm-email-change/, unsubscribe/ # Confirm pages for emailed links (the change is a POST from a button)
│   ├── terms/, privacy/              # Legal pages (components/LegalPage.tsx, lib/legal.ts)
│   ├── onboarding/                   # Guided wizard: 9 input steps + a review step (page.tsx + Steps.tsx + commit.tsx + types.ts)
│   ├── home/page.tsx                 # Overview (tracker counters + mini calendar + deadlines)
│   ├── matches/page.tsx              # v2 match list (cards, paging, save / feedback, impression logging)
│   ├── matches/FilterPanel.tsx       # Filters + sort for /matches, state kept in URL search params
│   ├── matches/[rfpId]/page.tsx      # v2 detail (eligibility, prime + sub tabs, citations, summaries)
│   ├── matches/[rfpId]/BidStudio.tsx # Bid / no-bid plan, proposal draft, form auto-fill packet
│   ├── tracker/page.tsx              # Bidding pipeline + FullCalendar + tasks
│   ├── profile/v2/page.tsx           # v2 profile editor (section-by-section, reuses onboarding widgets)
│   ├── profile/v2/AccountSection.tsx # Account: email, password, sign out everywhere, data export, delete account
│   ├── contracts/page.tsx            # v2 contracts list + multi-file upload
│   ├── contracts/[id]/review/page.tsx # v2 claim review (accept / edit / reject)
│   ├── admin/kpis/page.tsx           # Admin KPI dashboard (snapshot + timeseries + drill-down)
│   ├── upload/page.tsx               # Legacy bulk-upload; still resolves, no longer linked (see Retired Features)
│   ├── profile/page.tsx              # Legacy profile (retired; /profile redirects to /profile/v2)
│   ├── profile-setup/page.tsx        # Legacy first-time profile (retired; redirects to /onboarding)
│   ├── dashboard/page.tsx            # Legacy v1 dashboard (retired; /dashboard redirects to /matches)
│   ├── dashboard/rfp/[id]/page.tsx   # Legacy v1 detail page; not redirected, still resolves
│   └── api/                          # Server-side API routes (listed below; see also Backend.md)
├── components/                       # AppHeader, MeshBackground, LoadingScreen, MarkdownContent, KpiInit, VerifyEmailNotice
├── lib/
│   ├── api.ts                        # Frontend API client (auth-cookied fetches)
│   ├── auth.ts                       # JWT signing / verification, getAuthenticatedUser, password hashing
│   ├── admin-auth.ts                 # /admin/* allowlist gate
│   ├── llm.ts                        # Provider-agnostic chatCompletion + streaming variant
│   ├── prompt-facts.ts               # Today's date + California contracting acronyms appended to LLM prompts
│   ├── config.ts                     # Typed access to civitas.config.json
│   ├── s3.ts, dynamodb.ts            # AWS clients (lazy singleton)
│   ├── email.ts                      # Resend wrapper + dev console fallback
│   ├── email-index.ts                # Legacy S3 email → username index (read by the SES webhook; entry removed on account deletion)
│   ├── user-data.ts                  # Legacy S3 user JSON (users/{username}.json): legacy contracts, legacy generated docs; read by the data export
│   ├── account-deletion.ts           # Close an account, purge its S3 files, delete its rows; retry queue for failed purges
│   ├── profile-completeness.ts       # Completeness rules: the score and the list of missing fields (pure, shared by server and page)
│   ├── contract-storage.ts           # Legacy S3 contract CRUD (/api/contracts, /api/contracts/[id])
│   ├── contract-pipeline-v2.ts       # v2 classifier → extractor pipeline writing into Postgres claims
│   ├── profile-storage.ts            # Legacy S3 profile aggregation from legacy contracts
│   ├── extraction.ts                 # PDF / DOCX text extraction (used by v2) + the legacy one-shot LLM extractor
│   ├── pii-redaction.ts              # Regex PII redaction before any LLM call
│   ├── claim-acceptance.ts           # Apply accepted claims to profile rows
│   ├── generated-docs.ts             # generated_documents storage (plans, proposals) + style-reference loader
│   ├── rfp-status.ts                 # Legacy S3 generated-doc storage; read as a fallback only
│   ├── rate-limit.ts                 # Sliding-window rate limiter
│   ├── rfp-matching.ts               # Legacy v1 matcher; v2 pages import only its types
│   ├── matching-v2.ts                # PRIMARY matcher: hard gates, weighted categories, prime / sub, citations
│   ├── certifications.ts             # Parse certification / set-aside text and check it against what the vendor holds
│   ├── license-classes.ts            # Parse license requirements ("CSLB A License", "C-10 or B") into class codes
│   ├── geo-matching.ts               # California city / county / region hierarchy + radius matching for work areas
│   ├── match-rescore.ts              # Background rescore worker (writes match_state.cached_*)
│   ├── match-rescore-trigger.ts      # Fire-and-forget enqueue
│   ├── impression-tracker.ts         # Client: reports match cards the user actually saw → /api/match/impressions
│   ├── match-learning-log.ts         # Server: append-only match_impressions + match_outcomes log
│   ├── match-weight-model.ts         # Bayesian choice model that fits matcher weights to user picks (pure functions)
│   ├── match-weight-posterior.ts     # Loads training data, stores the posterior, scores exploration slots
│   ├── match-exploration.ts          # Client: places exploration picks in the /matches list (off by default)
│   ├── embeddings.ts                 # Voyage-3-large 1024-dim embedder + RFP / profile refresh
│   ├── naics-similarity.ts, profile-naics.ts, official-naics.ts # NAICS substitution matrix lookup, profile NAICS inference, source-supplied NAICS codes
│   ├── rfp-cache-populator.ts        # Refresh rfp_cache from scraped manifests
│   ├── rfp-tagger.ts                 # Haiku 4.5 NAICS tagger (primary + secondary + scope_summary)
│   ├── rfp-tag-critic.ts             # Sonnet 4.6 audit of the Haiku tags
│   ├── rfp-source-visibility.ts      # Hide PlanetBids sources and withdrawn LA RAMP bids from user-facing lists
│   ├── attachment-links.ts           # Decide which attachment links still open; fall back to the portal page
│   ├── parse-deadline.ts             # Deadline parsing across portal formats, Pacific time by default
│   ├── kpi-aggregator.ts             # Daily KPI rollup → S3 (metrics/aggregate/)
│   ├── event-log.ts                  # Server-side recordEvent / recordError → DynamoDB
│   ├── event-tracker.ts              # Client-side trackEvent → /api/events/track
│   ├── events.ts                     # KPI event taxonomy (SERVER_EVENT_TYPES, CLIENT_EVENT_TYPES, counters, funnel)
│   ├── events-cache.ts               # Browser cache (memory + localStorage) of /api/events for the legacy dashboard
│   ├── capabilities.ts               # Capability normalization + synonyms
│   ├── rfp-portal.ts                 # Portal-label helpers
│   ├── sns-verify.ts                 # SES bounce SNS signature verification (legacy)
│   ├── security-log.ts               # Structured JSON log for auth events
│   ├── onboarding-data.ts            # Onboarding constants (LICENSE_CLASSES, certifications, DURATION_PREFS, STEP_META, ...)
│   ├── test-users.ts                 # Test-account allowlist (excluded from KPI rollups)
│   └── __tests__/                    # node:test unit tests (`npm test`)
├── db/                               # Drizzle schema, client, migrations, query modules
│   ├── schema.ts                     # All Drizzle table definitions
│   ├── client.ts                     # postgres-js connection pool
│   ├── migrate.ts                    # Migration runner behind `npm run db:migrate`
│   └── queries/                      # profile, match-state, rfp-tasks, pending-users, users
├── proxy.ts                          # Edge proxy: rate limiting + per-request nonce CSP
├── data/                             # filter-options.ts, california-cities.json, california-counties.json, capabilities.json, naics-codes.json, naics-substitutes.json (generated)
└── types/                            # Type declarations (file-saver.d.ts)
```

## Pages & User Flows

### Landing (`/`)

Public marketing page (`app/page.tsx`): headline ("Less time
searching. More time building."), an example match card, the four
steps of winning public work with the first marked as Civitas's, a
three-step explanation, quotes from contractors, and a sign-up
banner. It links to `/signup` and `/login`, and the footer links to
`/privacy` and `/terms`. It is a server component. If the request carries a valid
session cookie it redirects to `/home`.

### Authentication

**Login** (`/login`): username-or-email and password form. On success the server
sets a JWT in the `civitas_session` cookie (`HttpOnly`,
`SameSite=Strict`, and `Secure` in production). The page then calls
`GET /api/onboarding/state/` and sends the user to `/onboarding` if
`onboardedAt` is empty, otherwise to `/home`. Failed email
verifications land here with a `verify_error` query parameter.

**Signup** (`/signup`): real-time password rule validation (8+ chars,
upper, lower, special). `POST /api/auth/signup/` writes a
`pending_users` row and sends a verification email via Resend. The
response carries a `signupId` and whether the email went out, and the
page swaps to `components/VerifyEmailNotice.tsx`: where to look for
the email, a "couldn't send" state when the first send failed, a
Resend button with a 60-second cooldown
(`POST /api/auth/resend-verification/`), and a Start over link.
Clicking the emailed link (`GET /api/auth/verify-email`) promotes the
pending row into `users`, sets the cookie, and redirects to
`/onboarding`. With `SKIP_EMAIL_VERIFICATION=true` the account is
created immediately and the page goes straight to `/onboarding`. The
form links to the Terms of Service and Privacy Policy.

**Forgot / reset password** (`/forgot-password`, `/reset-password`):
email form, then a new-password form reached from the emailed link
(`/reset-password?token=...`). A successful reset signs the account
out everywhere. See [Key Features § 7](Key-Features).

**Confirm pages** (`/confirm-email-change`, `/unsubscribe`): reached
from emailed links. Each shows a button, and the change is made by a
POST when it is pressed, because mail scanners fetch links on their
own.

### Onboarding (`/onboarding`)

Guided wizard with nine input steps (identity → specialties →
capabilities → NAICS → licenses → certifications → geography → scope &
duration → capacity) and a tenth review step (`TOTAL_STEPS = 10` in
`lib/onboarding-data.ts`). The review step shows a weighted
completeness breakdown and the daily-roundup opt-in. Each change is
committed through the `CommitProvider` right away, so the user can
leave and resume; `GET /api/onboarding/state/` returns the earliest
unfinished step. Step widgets live in `app/onboarding/Steps.tsx` and
are reused inside `/profile/v2`.

Step 1 offers an "Upload documents first" shortcut to
`/contracts?from=onboarding`. Finish calls
`POST /api/onboarding/state/`, which sets `profiles.onboarded_at`, and
then routes to `/contracts?from=onboarding`. In edit mode
(`/onboarding?edit=true`) Finish returns to `/profile/v2`.

### Core Application

**Home** (`/home`): bidding-tracker overview. Four stat cards (Saved,
In progress, Bid submitted, Due in 30 days), a mini calendar of
upcoming deadlines + tasks, and an "Upcoming deadlines" list (next 30
days, up to seven). Fed by `GET /api/tracker`; the greeting uses the
company name from `GET /api/profile/`.

**Matches** (`/matches`): v2 match list. `GET /api/match/` returns
every open, pre-scored RFP from `match_state.cached_*` (up to 1,000),
and the page filters, sorts, and pages in the browser, 30 cards at a
time with a "Show more matches" button. `FilterPanel.tsx` keeps filter
state in URL search params so a filtered view can be shared or
refreshed. Filters: text search, minimum score, due within N days,
minimum lead time, hide likely incumbents, hide limited-data RFPs,
saved only, eligibility (any / prime / sub), agencies (include and
exclude), locations, sources, capabilities, NAICS codes, and value
buckets. Sorts: match score, win probability, sub score, soonest
deadline, highest value. Each card shows the score, win probability
when it differs, tier, a data-coverage badge (full / requirements only
/ market intel only / limited), incumbent chips, top reasons, the
first prime blocker or gap, any "To confirm" requirements, and inline
Save and good / bad feedback (bad opens a reason picker). While a
background rescore is pending the page shows an "Updating your
matches…" banner and polls every three seconds. Cards the user
actually saw are reported through `lib/impression-tracker.ts`.

**RFP Detail** (`/matches/[rfpId]`): loads `GET /api/match/[rfpId]/`
once. Top to bottom: header card (score, win probability, Save,
good / bad feedback with an optional reason, portal link, data-quality
banner, incumbent notice), streamed match summary, a color-coded
**Eligibility** section (collapsed by default with counts in its
header; rows are red "Not met", amber "Confirm" or green "Met", each
with a note when not met), "About this RFP" (streamed requirements summary plus extracted
fields), Prime / Sub tabs over the per-category breakdown with
citations, streamed capabilities analysis, **Bid Studio**, attachments,
contact, and the full description. Save sets status `saved`; later
pipeline stages are changed on `/tracker` and shown here as a link.
The page logs a detail impression per track through
`POST /api/match/impressions`. It does not call `POST /api/rfp-views`;
only the legacy `/dashboard/rfp/[id]` page does.

**Bid Studio** (`matches/[rfpId]/BidStudio.tsx`): three tabs on the
detail page. "Bid / No-Bid Plan" and "Proposal Draft" generate
Markdown through `/api/generate-plan-of-execution/` and
`/api/generate-proposal/`, reload the last saved version from
`/api/user/generated-poe/` and `/api/user/generated-proposal/`, accept
a one-line refinement instruction, and export as copy, `.md`, or
`.docx`. "Form Auto-Fill" builds copyable blocks of company facts from
`GET /api/profile/`.

**Tracker** (`/tracker`): FullCalendar (month / week) of every saved
RFP's deadline, key dates, and tasks, plus six pipeline columns
(saved, in progress, bid submitted, won, lost, no-bid) with
drag-and-drop between them. Selecting an RFP opens its task list for
check-off, create, edit, and delete. Tasks are stored in `rfp_tasks`;
the first time an RFP gets a status the 12-item default template is
seeded (eight to-dos such as review, bid / no-bid, questions, pre-bid
meeting, site visit, draft, internal review, and submit, plus four
informational dates). Backed by `GET /api/tracker`, `/api/tasks/*`,
and `PATCH /api/user/rfp-status`.

**Profile** (`/profile/v2`): section-by-section editor. Each section
shows a read-only summary; Edit swaps in the same widget the
onboarding wizard uses, in deferred mode, so nothing is written until
Save (`commitDraft` in `app/onboarding/commit.tsx`). Sections:
Identity, Specialties, Capabilities, NAICS codes, Licenses,
Certifications, Work areas, Scope & duration, Capacity & agencies,
Notifications (daily roundup), Account (`AccountSection.tsx`: change
email, change password, sign out everywhere, download my data, delete
account). The completeness card lists each missing field with the
points it would add and a link that jumps to its section
(`missingCompletenessItems` in `lib/profile-completeness.ts`, the same
rules the server scores with). A profile-strength card lists accepted
claims from uploaded documents with links back to their review page
(`GET /api/profile/provenance/`). Header links go to `/contracts` and
`/onboarding?edit=true`. The vendor-fingerprint endpoint
(`/api/profile/vendor/resolve`) exists, but no page calls it.

**Contracts** (`/contracts`): multi-file drag-and-drop upload + list.
Files are posted one at a time to `POST /api/contracts/v2/`, which runs
the classifier (Haiku → `document_type`) and a
`document_type`-specific extractor (Sonnet), writing every fact as a
pending `claims` row with snippet and confidence. A single successful
upload redirects to `/contracts/[id]/review`; a batch refreshes the
list, which shows pending and accepted claim counts per document. If a
file is classified as an agency RFP, no claims are extracted and the
user is asked whether to keep or delete it.

**Claim review** (`/contracts/[id]/review`): Accept / Edit / Reject per
claim plus "Accept all". Only accepted claims touch the profile.

**Admin KPIs** (`/admin/kpis`): internal dashboard. Admin allowlist
enforced server-side by `lib/admin-auth.ts`. Two data sources: a
snapshot (`GET /api/admin/kpis` reads the daily S3 snapshot; `POST`
re-runs the aggregator on demand) and a timeseries
(`/api/admin/kpis/timeseries?granularity=day|week|month`). Drill-down
into raw events via `/api/admin/events?type=...`. Includes an Errors
section fed by `recordError`.

## API Routes

All routes are colocated under `front_end/src/app/api/`. This table
lists every `route.ts` and the HTTP methods it exports. See
[Backend Architecture](Backend) for request and response detail.

| Surface | Route | Methods | Notes |
|---|---|---|---|
| Auth | `/api/auth/login` | POST | Username or email; sets the session cookie |
| Auth | `/api/auth/signup` | POST | Writes `pending_users`, sends verification email; returns `signupId` |
| Auth | `/api/auth/resend-verification` | POST | Re-sends the same link for a `signupId`; rate-limited per IP and per email |
| Auth | `/api/auth/verify-email` | GET | Promotes the pending row, sets the cookie, redirects to `/onboarding` |
| Auth | `/api/auth/logout` | POST | Clears the cookie |
| Auth | `/api/auth/me` | GET | User + pipeline snapshot; `?include_profile=1` adds the full profile |
| Auth | `/api/auth/forgot-password`, `/api/auth/reset-password` | POST | Reset flow with a single-use token in `account_tokens`; a reset signs out all sessions |
| Auth | `/api/auth/change-password` | POST | Needs the current password; signs out other sessions |
| Auth | `/api/auth/logout-all` | POST | Sign out of all devices |
| Auth | `/api/auth/change-email`, `/api/auth/confirm-email-change` | POST | Request an email change (needs the password), then confirm it from the emailed link |
| Auth | `/api/auth/export` | GET | Download the account's data as JSON |
| Auth | `/api/auth/delete-account` | POST | Needs the current password; closes the account, purges files, deletes rows |
| Email | `/api/email/unsubscribe` | POST | Turn off the daily roundup from the email's signed link |
| Onboarding | `/api/onboarding/state` | GET, POST | GET returns resume step + snapshot; POST finalizes |
| Profile (v2) | `/api/profile` | GET, PATCH | Full profile; scalar fields |
| Profile (v2) | `/api/profile/{specialties,capabilities,licenses,certifications,work-areas,agency-relationships}` | POST | Add a row |
| Profile (v2) | `/api/profile/{...}/[id]` | DELETE | Remove a row |
| Profile (v2) | `/api/profile/provenance` | GET | Accepted claims behind profile rows |
| Profile (v2) | `/api/profile/vendor/resolve` | GET, POST, DELETE | Vendor fingerprint search / claim; no UI caller today |
| Profile (legacy) | `/api/profile/extract` | POST | One-shot LLM extraction used by `/upload` and the retired profile pages |
| Profile (legacy) | `/api/profile/refresh` | POST | Rebuild the legacy S3 profile from legacy contracts |
| Contracts (v2) | `/api/contracts/v2` | POST | Upload → classify → extract → pending claims |
| Contracts (v2) | `/api/contracts/v2/list` | GET | Contracts with claim counts |
| Contracts (v2) | `/api/contracts/[id]/claims` | GET | Claims for one contract |
| Contracts (v2) | `/api/contracts/[id]/claims/[claimId]` | PATCH | `accept` / `reject` / `edit` |
| Contracts (legacy) | `/api/contracts` | GET, POST | S3-backed contract list / upload |
| Contracts (legacy) | `/api/contracts/[id]` | GET, PATCH, PUT, DELETE | S3-backed contract CRUD |
| Contracts (legacy) | `/api/contracts/extract` | POST | Legacy metadata extraction |
| Match | `/api/match` | GET | Pre-scored list from `match_state` |
| Match | `/api/match/[rfpId]` | GET | Detail: breakdown, sub track, hard requirements |
| Match | `/api/match/impressions` | POST | Learning log: which matches were shown |
| Match summaries | `/api/match-summary`, `/api/rfp-requirements-summary`, `/api/capabilities-analysis` | POST | Streamed plain text (Claude Haiku 4.5) |
| Bid Studio | `/api/generate-plan-of-execution`, `/api/generate-proposal` | POST | Generate or refine; saved to `generated_documents` |
| Bid Studio | `/api/user/generated-poe`, `/api/user/generated-proposal` | GET, DELETE | Latest saved document for `?rfp_id=` |
| Tracker | `/api/tracker` | GET | Pipeline RFPs + all tasks |
| Tracker | `/api/tasks` | GET, POST | List / create tasks |
| Tracker | `/api/tasks/[id]` | PATCH, DELETE | Update / delete a task |
| User state | `/api/user/rfp-status` | PATCH | Pipeline status, match feedback, outcome logging |
| User state | `/api/user/dashboard-view` | POST | Last-visit threshold; called only by the legacy dashboard |
| User state | `/api/rfp-views` | POST | Sets `match_state.viewed_at`; called only by the legacy detail page |
| Events / RFPs | `/api/events` | GET | Scraped RFPs straight from S3 manifests (legacy dashboard) |
| Events / RFPs | `/api/events/track` | POST | Client KPI ingest |
| Events / RFPs | `/api/attachments/[...key]` | GET | Redirect to a fresh presigned URL for a mirrored attachment |
| Cron | `/api/cron/{daily-roundup,sync-rfp-cache,critique-rfp-tags,rebuild-match-state}` | POST | Bearer-authed (`CIVITAS_CRON_SECRET`) |
| Admin | `/api/admin/kpis` | GET, POST | Admin-gated snapshot read / re-run |
| Admin | `/api/admin/kpis/timeseries`, `/api/admin/events` | GET | Admin-gated |
| Admin | `/api/admin/aggregate-kpis` | GET, POST | Nightly rollup; Bearer-authed with `CRON_SECRET` (Vercel Cron) |
| Email | `/api/email/ses-events` | POST | Legacy SES bounce / complaint webhook |

## API Client (`lib/api.ts`)

Shared module for browser → API communication. Requests are
same-origin, so the auth cookie is sent automatically; the
`get/set/clearAuthToken` helpers are no-ops kept for backward
compatibility with code that hasn't been pruned. Newer pages
(`/matches`, `/contracts`, `/onboarding`, `/profile/v2`, Bid Studio)
mostly call `fetch` directly and use this module for a few helpers.

**Auth / user**: `getCurrentUser()`, `getProfileFromBackend()`,
`changePassword()` (no page calls it today), `logout()`
**RFP status**: `updateUserRfpStatus()`, `setRfpStatus()`
**Tasks**: `listTasks()`, `createTask()`, `updateTask()`, `deleteTask()`
**Cache**: `getCachedUser()`, `setCachedUser()`, `clearCachedUser()`,
`getCachedProfile()`, `setCachedProfile()`
**Legacy (used by `/upload` and the retired v1 pages)**:
`saveProfileToBackend()`, `uploadContractDocument()`,
`deleteContractDocument()`, `listContracts()`, `getGeneratedPoe()`,
`getGeneratedProposal()`, `mapBackendProfileToCompanyProfile()`

`PipelineStatus` is the canonical bidding-pipeline enum:
`"saved" | "in_progress" | "bid_submitted" | "won" | "lost" | "no_bid"`.
The `PIPELINE_STATUSES` constant lists them in pipeline order.

## State Management & Caching

- **Auth cookie**: `civitas_session`, an HttpOnly / SameSite=Strict JWT
  set server-side (`Secure` in production, 7-day expiry). JS never
  sees the token.
- **URL search params**: `/matches` filter and sort state
  (`FilterPanel.tsx`).
- **localStorage**: the cached user (`civitas_current_user`), the
  theme (`civitas-theme`), and legacy keys written by `/upload` and the
  v1 dashboard (`companyProfile`, `uploadedFiles`, the `/api/events`
  cache). Never the auth token. Logout clears the user-specific keys.
- **In-memory cache**: the legacy-shaped company profile, per page
  session, via `getCachedProfile` / `setCachedProfile`.
- **Server-side manifest cache**: `/api/events` caches its S3 manifest
  reads for `cache.s3TtlMs` (5 minutes in `civitas.config.json`).
- **Postgres `rfp_cache`**: denormalized read view of scraped
  manifests, refreshed by the `/api/cron/sync-rfp-cache` route.
- **`match_state.cached_*`**: per-(user, RFP) match cache, written by
  `lib/match-rescore.ts` after profile changes, RFP sync, NAICS
  critique edits, or the manual `rebuild-match-state` cron.
  `GET /api/match` responds with `Cache-Control: private, max-age=30`.
- **`generated_documents`**: the latest Bid Studio plan and proposal
  per (user, RFP).

## Development

```bash
cd front_end
npm install
npm run dev        # Start dev server on localhost:3000
npm run build      # Production build
npm run lint       # ESLint (0 errors, warnings only as of 2026-12-21; not run in CI)
npm test           # Unit tests in src/lib/__tests__/ (node:test via tsx)
npm run typecheck  # tsc --noEmit
npm run kpi:funnel # Funnel report against DynamoDB (or `<username>` for one user)
```

Scripts of note (under `front_end/scripts/`):

- `funnel-report.ts`: signup + onboarding funnel CLI.
- `tag-rfp-naics.ts`: Haiku NAICS tagger backfill (paired with
  `critique-rfp-tags.ts` + `apply-rfp-tag-critique.ts`).
- `embed-rfp-cache.ts` / `embed-rfp-cache-rebuild.ts`: Voyage embedder
  for `rfp_cache.embedding`.
- `train-match-weights.ts` (`npm run weights:train`): fit matcher
  weights to logged user picks and print a report. Read-only unless
  run with `--save`.
- `simulate-match-learning.ts` (`npm run weights:simulate`): simulated
  check of the weight-learning model.
- `backfill-key-dates.ts`, `backfill-profile-naics.ts`,
  `backfill-task-due-dates.ts`, `backfill-task-template-additions.ts`:
  one-shot backfills.
- `seed-demo-profile.ts`, `load-local-events.ts`: local development
  data helpers.
- `inspect-rds-migrations.ts`: diff Drizzle migrations against RDS.
- `naics-substitutes/`: generates `src/data/naics-substitutes.json`.

Per AGENTS.md, do not run migrations or backfill scripts against any
database other than the local docker-compose one without asking.

**Environment Variables** (`front_end/.env.local`, template in
`front_end/.env.example`):

```
JWT_SECRET=...                  # Required. >=32 chars; placeholder values rejected.
DATABASE_URL=postgres://...     # Required. Postgres connection string.
ANTHROPIC_API_KEY=...           # Summaries, Bid Studio, contract pipeline, NAICS tagger + critic
VOYAGE_API_KEY=...              # Embedding generation for rfp_cache and profile
GROQ_API_KEY=...                # Optional; only if civitas.config.json selects Groq
OPENAI_API_KEY=...              # Optional; only if civitas.config.json selects OpenAI
AWS_ACCESS_KEY_ID=...           # S3 + DynamoDB (default credential chain)
AWS_SECRET_ACCESS_KEY=...
AWS_REGION=us-east-1
AWS_S3_BUCKET=civitas-ai
RESEND_API_KEY=...              # Transactional email; unset in dev logs to the console instead
CIVITAS_FROM_EMAIL=...          # Verified sender, "Name <email@domain>" or a bare address
CIVITAS_CRON_SECRET=...         # Bearer secret for /api/cron/* routes
CIVITAS_APP_ORIGIN=...          # Absolute site origin, used in daily-roundup email links
CRON_SECRET=...                 # Optional. Bearer secret for /api/admin/aggregate-kpis (Vercel Cron)
SKIP_EMAIL_VERIFICATION=true    # Optional. Create accounts at signup without the email step
CIVITAS_SES_SNS_TOPIC_ARN=...   # Optional. Expected topic for the legacy SES webhook
```
