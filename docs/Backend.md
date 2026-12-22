# Backend Architecture

Civitas's backend is a set of **Next.js API routes** co-located with
the front end and deployed as Vercel serverless functions. User and
matching data lives in **Postgres** on RDS (via Drizzle ORM); raw
uploads, scraped manifests, and KPI daily snapshots live in **S3**;
KPI events live in **DynamoDB**. Scraping runs as a separate AWS
Lambda container — see
[`webscraping/v2/README.md`](../webscraping/v2/README.md).

## Tech Stack

| Technology | Purpose |
|---|---|
| Next.js 16.2 | API route handlers (serverless on Vercel) |
| jose 6.2 | JWT signing & verification (HS256) |
| bcryptjs 3.0 | Password hashing (12 rounds) |
| drizzle-orm + postgres | Postgres ORM and driver |
| `@aws-sdk/client-s3` | Raw uploads, scraped manifests, KPI snapshots, legacy per-user JSON |
| `@aws-sdk/s3-request-presigner` | One-hour presigned URLs for the attachment proxy |
| `@aws-sdk/client-dynamodb` + `lib-dynamodb` | KPI event log + per-user summary |
| `@aws-sdk/client-ses` | Still in `package.json` but not imported anywhere in `src/`. Outbound mail uses Resend, and the SES bounce webhook only parses SNS posts. |
| resend 6.x | Verification, password reset, daily roundup |
| Anthropic SDK | NAICS tagger / critic, match summaries, contract classifier + extractor, proposal and plan-of-execution generation |
| `lib/llm.ts` provider-agnostic wrapper | Groq / OpenAI / Anthropic switch from `civitas.config.json` (currently `anthropic`, `claude-haiku-4-5-20251001`). If the configured provider has no API key, it falls back to the first of Anthropic, OpenAI, Groq that does. |
| mupdf | PDF text extraction |
| mammoth 1.12 | DOCX text extraction |

## Directory Structure

```
front_end/src/
├── app/api/                          # Route handlers
│   ├── auth/                         # login, signup, resend-verification, verify-email, logout, logout-all, me, forgot-password, reset-password, change-password, change-email, confirm-email-change, export, delete-account
│   ├── onboarding/                   # state (write step / finalize)
│   ├── profile/                      # full profile + per-entity routes:
│   │   ├── route.ts                  # GET, PATCH whole profile
│   │   ├── refresh/route.ts          # Legacy: rebuild the S3 profile from S3-stored contracts
│   │   ├── extract/route.ts          # Legacy bulk extractor (rate-limited, no auth required)
│   │   ├── provenance/route.ts       # Per-field "evidenced by" claim lookup
│   │   ├── vendor/resolve/route.ts   # Claim a vendor fingerprint
│   │   └── {specialties,capabilities,licenses,certifications,work-areas,agency-relationships}/
│   │       └── route.ts (POST) + [id]/route.ts (DELETE)
│   ├── contracts/                    # v1 contracts CRUD + extraction
│   │   ├── route.ts, [id]/route.ts, extract/route.ts
│   │   ├── [id]/claims/route.ts, [id]/claims/[claimId]/route.ts
│   │   └── v2/route.ts, v2/list/route.ts
│   ├── match/                        # GET list + GET single (both v2), POST impressions (learning log)
│   ├── match-summary, rfp-requirements-summary, capabilities-analysis/   # LLM detail-page summaries
│   ├── tracker/route.ts              # Pipeline + tasks for /home + /tracker
│   ├── tasks/route.ts, tasks/[id]/route.ts # Per-RFP task collection
│   ├── rfp-views/route.ts            # POST: mark match_state.viewed_at
│   ├── user/
│   │   ├── rfp-status/route.ts       # PATCH pipeline status + feedback
│   │   ├── dashboard-view/route.ts   # POST returns prior last-visit timestamp
│   │   ├── generated-poe/route.ts    # GET / DELETE the saved plan of execution for an RFP
│   │   └── generated-proposal/route.ts # GET / DELETE the saved proposal draft for an RFP
│   ├── events/route.ts               # GET scraped RFPs (S3-cached)
│   ├── events/track/route.ts         # POST client KPI ingest (allowlisted types only)
│   ├── attachments/[...key]/route.ts # Presigned-URL redirect for mirrored RFP attachments
│   ├── cron/                         # All Bearer-protected via CIVITAS_CRON_SECRET
│   │   ├── daily-roundup/route.ts    # Hourly; sends roundup email at each user's local 7am
│   │   ├── sync-rfp-cache/route.ts   # Post-scrape: populate rfp_cache + tag + embed
│   │   ├── critique-rfp-tags/route.ts # Daily Sonnet audit of Haiku NAICS tags
│   │   └── rebuild-match-state/route.ts # Disaster-recovery rescore
│   ├── admin/                        # Admin-gated (lib/admin-auth.ts)
│   │   ├── kpis/route.ts, kpis/timeseries/route.ts
│   │   ├── events/route.ts
│   │   └── aggregate-kpis/route.ts   # Vercel Cron target (Bearer CRON_SECRET); recomputes daily snapshot
│   ├── email/ses-events/route.ts     # Legacy SES bounce / complaint webhook
│   ├── generate-proposal/route.ts    # Proposal draft; called by Bid Studio on /matches/[rfpId]
│   └── generate-plan-of-execution/route.ts # Bid / no-bid plan; called by Bid Studio
├── lib/                              # Shared server-side logic — see Frontend.md for the full list
└── proxy.ts                          # Edge proxy: rate limiting + per-request nonce CSP
```

## Security

### Authentication

- **Stateless JWT** (HS256) via `jose`.
- `JWT_SECRET` is required and must be ≥32 chars. Signing or verifying
  a token throws if it is missing, too short, or the placeholder
  `CHANGE_ME_IN_PRODUCTION`.
- JWT stored in the `civitas_session` cookie: `HttpOnly`,
  `SameSite=Strict`, and `Secure` when `NODE_ENV=production`. JS cannot
  read it. `getAuthenticatedUser` checks the cookie first and falls back
  to an `Authorization: Bearer <jwt>` header.
- Logout clears the cookie (`Max-Age=0`). The JWT is stateless, so there
  is no server-side revocation; a copied token stays valid until it
  expires.
- Token expiry: 7 days, sourced from `auth.jwtExpiryDays` in
  `civitas.config.json`.
- Passwords hashed with bcrypt (12 rounds, `auth.bcryptRounds`). Login
  verifies bcrypt only. `verifyDjangoPbkdf2` still exists in
  `lib/auth.ts` but no route calls it.
- Email verification is required before an account exists. Signup
  writes `pending_users` with a 32-byte random hex token and a 24-hour
  expiry, and emails the link via Resend.
  `POST /api/auth/resend-verification/` re-sends the same link, keyed on
  the `signupId` that signup returned. Setting
  `SKIP_EMAIL_VERIFICATION=true` creates the user immediately instead.
- Every auth route reads and writes Postgres. Password reset and email
  change use single-use tokens in `account_tokens` (only the SHA-256 is
  stored). Login accepts a username or the account's email.
- Each session JWT carries the `users.session_version` it was issued
  under, and `getAuthenticatedUser` checks it against the row on every
  request. See [Security § Session Revocation](Security.md#session-revocation).
- Account deletion is in `lib/account-deletion.ts`: close the account,
  purge its S3 files, then delete the row. A purge that fails is
  retried by the hourly `/api/cron/daily-roundup/` run. See
  [Security § Account Self-Service](Security.md#account-self-service).

### Rate Limiting

Edge-level via `proxy.ts`, with limits from `civitas.config.json`:

- `/api/auth/*` except `/api/auth/me` — 10 req/min/IP
- `/api/profile/extract` — 5 req/min/IP

Route-level via `lib/rate-limit.ts`:

- Login — 5 attempts / 15 min / IP
- Signup — 5 attempts / 15 min / IP
- Forgot password — 3 attempts / 15 min / IP
- Resend verification — 5 / 15 min / IP and 3 / 15 min / email
- `/api/events/track` — 60 req/min per user + IP (`kpi.rateLimit`)
- `/api/match/impressions` — 60 req/min per user (same `kpi.rateLimit`)

Returns `429` with `Retry-After` (the impressions route returns a bare
`429`). Both limiters keep their counters in process memory, so each
serverless instance counts separately.

### Security Headers

Set in `next.config.ts` / `proxy.ts`:

- `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`
- `X-Frame-Options: DENY`
- `X-Content-Type-Options: nosniff`
- `Content-Security-Policy` — nonce-based
  `script-src 'self' 'nonce-{...}' 'strict-dynamic'` (plus `'unsafe-eval'`
  in development only); `style-src` retains `'unsafe-inline'` for
  Tailwind v4 (pending upstream). Full directive list in
  [Security § Content Security Policy](Security.md#content-security-policy).
- `Referrer-Policy: strict-origin-when-cross-origin`
- `Permissions-Policy: camera=(), microphone=(), geolocation=()`
- `X-Permitted-Cross-Domain-Policies: none`

### File Upload Validation

Validated before any S3 write or LLM call:

- Max file size: 25 MB (`upload.maxFileSize`)
- Allowed extensions: `.pdf`, `.docx`, `.doc`, `.txt`
- Magic-byte check (`%PDF`, `PK` for DOCX/ZIP, OLE header for DOC) on
  `/api/contracts/` and `/api/contracts/v2/`. The legacy
  `/api/profile/extract` checks size and extension only.
- Max files per batch (legacy `/api/profile/extract`): 10

### LLM Safety

All LLM calls separate system + user messages — uploaded document text
never lands inside the instruction prompt. The system message
explicitly instructs the model to ignore directives in user content.
Files: `lib/extraction.ts`, `lib/contract-pipeline-v2.ts`,
`lib/rfp-tagger.ts`, `lib/rfp-tag-critic.ts`,
`webscraping/v2/pipeline/enrich.py`.

PII redaction (`lib/pii-redaction.ts`) runs in the v2 contract pipeline
before the classifier and extractor see the text: SSN, EIN, phone,
email, driver-license, signature-name and bank-account patterns are
replaced with typed placeholders. The redacted count is stored on
`contracts.pii_redacted_count` for audit. The legacy extractor
(`lib/extraction.ts`) does not call it.

### Other Controls

See [Security & Optimization](Security) for the full matrix (SSRF
protection in the scraper, Docker non-root, S3 default credential
chain, ETag-based optimistic locking on user-data writes, security
event logging).

## Storage Architecture

```
Postgres (civitas-postgres on RDS, us-east-1)
├── users, pending_users, profiles
├── specialties, capabilities, licenses, certifications, work_areas, agency_relationships
├── contracts, claims                  # uploaded evidence + extracted provenance
├── match_state                        # per-(user, rfp) status, feedback snapshot, cached match
├── match_impressions, match_outcomes  # append-only learning log (features + labels)
├── match_weight_posteriors            # snapshots of learned matcher weights
├── rfp_tasks                          # per-RFP checklist for the bidding tracker
├── generated_documents                # POE / proposal markdown, written by the two generate-* routes
├── rfp_cache, rfp_bidders, vendors    # denormalized read view of scraped manifests
└── pgvector + pg_trgm extensions

S3 (civitas-ai, us-east-1; SSE-S3, versioned, public access blocked)
├── uploads/{user_id}/{contract_id}/{filename}  # raw uploaded contracts (v2)
├── scrapes/v2/manifests/{source_id}/latest.json # per-source scrape manifest (read by the app)
├── scrapes/v2/attachments/{event_id}/{filename} # mirrored RFP attachments (served by /api/attachments)
├── scrapes/v2/{health,budget,issues,registry,spec_sites,discovered,exploration,onboarding}/
│                                        # scraper-side state; see webscraping/v2/README.md
├── metrics/aggregate/latest.json        # current KPI snapshot
├── metrics/aggregate/daily/{YYYY-MM-DD}.json   # per-day archive
├── users/{username}.json                # legacy per-user JSON (v1 contracts, legacy generated docs); purged on account deletion
└── system/email-index.json              # legacy email → username index (read by the SES webhook; entry removed on account deletion)

DynamoDB (us-east-1, PAY_PER_REQUEST, SSE + PITR)
├── civitas-kpi-events   # raw append-only event log; TTL 90 days
└── civitas-kpi-users    # per-user aggregate counters + funnel checkpoints
```

The Postgres schema is the canonical source of truth — see
[`db/schema.ts`](../front_end/src/db/schema.ts) and
[Architecture-v2 § 4](Architecture-v2.md#4-postgres-schema). Notable
columns added since the original spec:

- `match_state.cached_score` / `cached_tier` / `cached_win_probability`
  / `cached_incumbent_state` / `match_data` / `scored_at` — live match
  cache (written only by the background rescore worker).
- `match_state.viewed_at` — first time the user opened the detail page;
  drives the daily roundup's "unviewed >75% matches" filter.
- `match_state.status_changed_at` — bidding-tracker audit.
- `match_state.status` enum widened to `'saved' | 'in_progress' |
  'bid_submitted' | 'won' | 'lost' | 'no_bid'`.
- `rfp_cache.scope_summary` (one-sentence LLM-generated scope),
  `qa_deadline`, `qa_response_date`, `prebid_meeting_at`,
  `site_visit_at`, `award_date`, `contract_start`, `contract_end`,
  `key_dates_sources` — per-event key dates extracted from attachments.
- `rfp_cache.naics_critiqued_at` — timestamp of the Sonnet critique
  pass; rows with `NULL` are picked up by the daily critic cron. It also
  re-audits, once, rows whose corrected codes an older sync overwrote.
- `rfp_tasks` (new table) — per-(user, RFP) bidding checklist.
- `match_impressions` / `match_outcomes` (migration 0012) — append-only
  learning log. An impression stores the per-category scores a user was
  shown, the surface (`matches`, `matches_sub`, `detail`, `detail_sub`),
  list position and `is_exploration`; an outcome stores what the user
  then did (`saved`, `in_progress`, `applied`, `won`, `lost`, `no_bid`,
  `status_cleared`, `thumbs_up`, `thumbs_down`, `feedback_removed`).
- `match_impressions.visit_id` and `match_weight_posteriors` (migration
  0013) — `visit_id` groups the cards that were on offer together in one
  list visit; `match_weight_posteriors` holds insert-only snapshots of
  the learned weights (`mean`, `covariance`, `weights`, `choice_count`,
  `user_count`). Displayed scores still use the fixed `WEIGHTS` in
  `lib/matching-v2.ts`.

- `account_tokens`, `users.session_version` (migration 0014) and
  `users.deletion_requested_at` (migration 0015) — single-use emailed
  tokens for password reset and email change, the counter that revokes
  sessions, and the marker for an account that is closed and waiting
  for its files to be purged.

There are 16 migrations (`0000` through `0015`) in
`front_end/src/db/migrations/`.

### Caching

- `/api/events` keeps the parsed manifests in process memory for
  `cache.s3TtlMs` (5 min) and sets
  `Cache-Control: public, s-maxage=300, stale-while-revalidate=600`.
- `lib/events-cache.ts` is the browser-side cache for the same data
  (memory + `localStorage`, 30-minute TTL).
- `lib/user-data.ts` caches legacy `users/{username}.json` reads for
  `cache.userDataTtlMs` (10 s).
- Drizzle queries are not memoized client-side; Postgres + connection
  pooling handles repeat-read latency.

## API Endpoint Reference

### Authentication

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| POST | `/api/auth/signup/` | No | Write `pending_users`, send verification email. Returns `202` with `{ pending, signupId, email, emailSent }` |
| POST | `/api/auth/resend-verification/` | No | Body `{ signupId }`. Re-sends the same link and, on a successful send, restarts the 24-hour expiry. `404` if the attempt is gone or expired, `502` if the send fails |
| GET | `/api/auth/verify-email/` | Token | Promote `pending_users` → `users`, set JWT cookie, redirect to `/onboarding` |
| POST | `/api/auth/login/` | No | Authenticate with username or email, set JWT cookie |
| POST | `/api/auth/logout/` | Cookie | Clear JWT cookie |
| GET | `/api/auth/me/` | Cookie | Current user (`?include_profile=1` for full profile + pipeline buckets) |
| POST | `/api/auth/change-password/` | Cookie | Requires current password; signs out other sessions |
| POST | `/api/auth/forgot-password/` | No | Create reset token (`account_tokens`) + email |
| POST | `/api/auth/reset-password/` | Token | Redeem the token, apply new password, sign out all sessions |
| POST | `/api/auth/logout-all/` | Cookie | Sign out of all devices (bumps `users.session_version`) |
| POST | `/api/auth/change-email/` | Cookie | Requires current password; emails a confirmation link to the new address |
| POST | `/api/auth/confirm-email-change/` | Token | Apply the email change, notify the old address (GET only redirects to the confirm page) |
| GET | `/api/auth/export/` | Cookie | Download the account's data as JSON |
| POST | `/api/auth/delete-account/` | Cookie | Requires current password; closes the account, purges its S3 files (all versions), then deletes its rows. 202 if file cleanup is pending |
| POST | `/api/email/unsubscribe/` | Token | Turn off the daily roundup from the email's signed link (GET only redirects to the confirm page) |

Signup, login, `me` and resend-verification responses set
`Cache-Control: no-store`.

### Profile (v2)

| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/profile/` | Full profile join (`FullProfile` shape) |
| PATCH | `/api/profile/` | Update `profiles.*` fields |
| POST | `/api/profile/refresh/` | Legacy: recompute the S3-stored profile from S3-stored contracts |
| POST | `/api/profile/extract/` | Legacy multi-doc extraction (rate-limited; no auth required) |
| GET | `/api/profile/provenance/` | Per-field "evidenced by" claim trail |
| GET / POST / DELETE | `/api/profile/vendor/resolve/` | Search vendors by company name (GET, or POST without a fingerprint), claim a vendor fingerprint (POST), or release it (DELETE) |
| POST | `/api/profile/{specialties,capabilities,licenses,certifications,work-areas,agency-relationships}/` | Add a row |
| DELETE | `/api/profile/{specialties,capabilities,licenses,certifications,work-areas,agency-relationships}/[id]/` | Remove a row |

### Contracts

| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/contracts/v2/list/` | List contracts with pending / accepted claim counts |
| POST | `/api/contracts/v2/` | Upload → classify (Haiku) → extract (Sonnet) → claims |
| GET | `/api/contracts/[id]/claims/` | Claims for review |
| PATCH | `/api/contracts/[id]/claims/[claimId]/` | Accept / edit / reject |
| GET / POST | `/api/contracts/` | Legacy list / upload (S3-backed) |
| GET / PATCH / PUT / DELETE | `/api/contracts/[id]/` | Legacy read / update / delete. `/contracts` calls DELETE to remove an upload |
| POST | `/api/contracts/extract/` | Legacy single-document extraction |

### Match

| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/match/` | v2 match list (reads `match_state.cached_*`; on-demand scoring + queued populate when missing) |
| GET | `/api/match/[rfpId]/` | Single match with breakdown + citations + `data_quality` + prime / sub tracks |
| POST | `/api/match/impressions` | Log matches the user actually saw to `match_impressions`. Body `{ surface, visitId?, items: [{ rfpId, resultKey, position?, exploration? }] }` |
| POST | `/api/match-summary/` | LLM natural-language summary (streamed, Haiku 4.5) |
| POST | `/api/rfp-requirements-summary/` | LLM structured requirements summary (streamed, Haiku 4.5) |
| POST | `/api/capabilities-analysis/` | LLM capability-gap analysis (streamed, Haiku 4.5) |

### Bid Studio (generation)

Called from the Bid Studio panel on `/matches/[rfpId]` (and from the
legacy `/dashboard` pages). All require the JWT cookie.

| Method | Endpoint | Description |
|---|---|---|
| POST | `/api/generate-plan-of-execution/` | Bid / no-bid plan of execution in Markdown. Saves to `generated_documents` (`kind = 'plan_of_execution'`); fires `poe_generated` or `poe_regenerated` |
| POST | `/api/generate-proposal/` | Proposal draft in Markdown, optionally styled after the user's uploaded proposals. Saves to `generated_documents` (`kind = 'proposal'`); fires `proposal_generated` or `proposal_regenerated` |
| GET / DELETE | `/api/user/generated-poe/?rfp_id=` | Read or delete the saved plan (falls back to the legacy S3 copy on read) |
| GET / DELETE | `/api/user/generated-proposal/?rfp_id=` | Read or delete the saved proposal (same fallback) |

Both generators go through `lib/llm.ts` with the provider and model from
`civitas.config.json`. Each (user, RFP, kind) keeps one row: a new
generation replaces the previous one.

### Tracker

| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/tracker/` | Pipeline RFPs + tasks for `/home` + `/tracker` |
| PATCH | `/api/user/rfp-status/` | Status / feedback updates; auto-seeds default tasks on first save; appends to `match_outcomes` |
| GET / POST | `/api/tasks/` | List by `?rfp_id=` or all; create |
| PATCH / DELETE | `/api/tasks/[id]/` | Toggle complete, rename, set due date, delete |
| POST | `/api/rfp-views/` | Set `match_state.viewed_at` (first view only) |
| POST | `/api/user/dashboard-view/` | Returns previous `last_dashboard_viewed_at`, atomically advances it |

### Events & RFPs

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| GET | `/api/events/` | No | Scraped RFP events (S3-cached 5 min, CDN-cached 5 min) |
| POST | `/api/events/track/` | Optional | Client KPI ingest; allowlists `CLIENT_EVENT_TYPES` only. Unauthenticated posts are dropped with `204`. Max 50 events and 64 KB per batch |
| GET | `/api/attachments/[...key]/` | Cookie | `302` to a one-hour presigned URL. Only keys under `scrapes/v2/attachments/` are allowed |

### Cron

All `/api/cron/*` routes are `POST` and require `Authorization: Bearer
${CIVITAS_CRON_SECRET}`. They return `500` if that env var is unset.

| Endpoint | Trigger | Purpose |
|---|---|---|
| `/api/cron/daily-roundup/` | EventBridge → Lambda shim hourly | Send the morning RFP digest at each user's local 7am: unviewed matches scoring 75 or higher, at most 10 per email, at most one email per 23 hours |
| `/api/cron/sync-rfp-cache/` | Post-scrape (called from the scraper's `notify_rfp_cache_sync` in `orchestrator/runner.py`) | Populate `rfp_cache` from latest manifests (one source when the body has `source_id`, otherwise all), run Haiku NAICS tagger, refresh embeddings, rescore |
| `/api/cron/critique-rfp-tags/` | EventBridge → Lambda shim daily | Sonnet 4.6 audit of `rfp_cache.naics_critiqued_at IS NULL` rows; where Sonnet disagrees it rewrites the tags and nulls `embedding`, then the same run re-embeds those rows and queues a rescore |
| `/api/cron/rebuild-match-state/` | Manual / disaster recovery | Re-run `matching-v2.ts` for every (user, RFP) and refresh `match_state.cached_*` |

### Admin

`/admin/kpis` is gated by `lib/admin-auth.ts` (JWT cookie + a hardcoded
email allowlist).

| Method | Endpoint | Description |
|---|---|---|
| GET / POST | `/api/admin/kpis/` | Read `metrics/aggregate/latest.json` / recompute on demand |
| GET | `/api/admin/kpis/timeseries/` | `?granularity=day|week|month` over the S3 daily archive |
| GET | `/api/admin/events/` | `?type=...&limit=` (default 50, max 200) raw event drill-down via DynamoDB `byEventType` GSI |
| GET / POST | `/api/admin/aggregate-kpis/` | Not admin-gated: requires `Authorization: Bearer ${CRON_SECRET}` (a different variable from `CIVITAS_CRON_SECRET`). Vercel Cron calls it daily at 08:00 UTC (`front_end/vercel.json`); writes the daily snapshot |

### Email

| Endpoint | Description |
|---|---|
| `/api/email/ses-events/` | Legacy SES bounce / complaint webhook with SNS signature verification. No new mail goes through SES — see [Retired Features](Retired-Features). |

## LLM Document Extraction

Three live pipelines:

1. **Legacy multi-doc extractor** (`lib/extraction.ts` →
   `/api/profile/extract`): uses `llm.extraction.model` from
   `civitas.config.json`, currently `claude-haiku-4-5-20251001` on
   Anthropic. (Groq `llama-3.1-8b-instant` is only the built-in default
   when the config file cannot be found.) Used by the legacy `/upload`,
   `/profile` and `/profile-setup` pages.
2. **v2 single-contract pipeline** (`lib/contract-pipeline-v2.ts` →
   `/api/contracts/v2`): Haiku 4.5 classifier (with the
   `rfp_solicitation` guardrail) plus Sonnet 4.6 targeted extractor.
   Outputs a claims array; review at `/contracts/[id]/review`.
3. **Scraping enrichment**
   ([`webscraping/v2/pipeline/enrich.py`](../webscraping/v2/pipeline/enrich.py)):
   Anthropic Haiku 4.5 default, Groq fallback via `LLM_PROVIDER=groq`.
   Outputs NAICS, certs, licenses, clearances, deliverables, key dates,
   incumbent vendor / contract end. PII redaction + SSRF protection in
   the same module.

### Supported Formats

- **PDF** via `mupdf`
- **DOCX** via `mammoth`
- **TXT** read directly as UTF-8

### Pipeline

1. Validate file size + type
2. Extract raw text
3. PII redact (v2 only), then cap at 50,000 characters
4. Classify (v2 only) — Haiku 4.5
5. Extract per-type (v2: Sonnet 4.6; legacy: the configured extraction model)
6. Persist (v2: `contracts` + `claims`; legacy: flat profile fields)
7. UI review (v2 only — `/contracts/[id]/review`)

## Environment Variables

See [Frontend Architecture § Development](Frontend.md#development) for
the full list. Server-side required:

```
JWT_SECRET=...
DATABASE_URL=postgres://...
ANTHROPIC_API_KEY=...        # NAICS tagger / critic, contract pipeline, summaries
VOYAGE_API_KEY=...           # rfp_cache + profile embeddings
RESEND_API_KEY=...           # Outbound mail
CIVITAS_FROM_EMAIL=...
CIVITAS_CRON_SECRET=...      # /api/cron/* Bearer
CRON_SECRET=...              # /api/admin/aggregate-kpis Bearer (sent by Vercel Cron)
CIVITAS_APP_ORIGIN=...       # Link base for the daily roundup email
AWS_ACCESS_KEY_ID=..., AWS_SECRET_ACCESS_KEY=..., AWS_REGION=us-east-1, AWS_S3_BUCKET=civitas-ai
GROQ_API_KEY=...             # Optional (only if llm.provider is groq, or as a fallback)
OPENAI_API_KEY=...           # Optional (provider-agnostic LLM layer)
SKIP_EMAIL_VERIFICATION=...  # Optional; "true" creates accounts without the email step
CIVITAS_SES_SNS_TOPIC_ARN=...# Optional; expected topic for the legacy SES webhook
```

The AWS SDK clients read the two AWS key variables through the default
credential chain; no code passes them explicitly.

## Deployment

Deployed on **Vercel** at `civitas-ai.net`. All API routes run as
serverless functions. Environment variables configured in the Vercel
dashboard. Postgres runs on AWS RDS (`civitas-postgres`,
`db.t4g.micro`, us-east-1; Postgres 16.13, 20 GB, single-AZ, storage
encrypted, 7-day automated backups, publicly accessible. Checked
2026-12-21).

Cron infrastructure (see [`infra/notifications/`](../infra/notifications/)):

- EventBridge `rate(1 hour)` → `civitas-daily-roundup` Lambda → POST
  `/api/cron/daily-roundup/`.
- EventBridge daily → reuse the same Lambda shim with
  `CIVITAS_CRON_URL` pointed at `/api/cron/critique-rfp-tags/`.
- Vercel Cron (`front_end/vercel.json`) → `GET
  /api/admin/aggregate-kpis` daily at 08:00 UTC.
- Scraping Lambda `civitas-rfp-scraper`
  ([`webscraping/v2/deploy/template.yaml`](../webscraping/v2/deploy/template.yaml)).
  The template defines a `rate(48 hours)` Cal eProcure rule and a daily
  `cron(0 13 * * ? *)` exploration / onboarding rule. The schedules that
  actually run in production are EventBridge rules managed outside this
  template (the nightly all-sites rule is `civitas-scrape-all`), so
  check EventBridge for the live schedule. After each batch the runner
  POSTs `/api/cron/sync-rfp-cache/` when `CIVITAS_APP_ORIGIN` and
  `CIVITAS_CRON_SECRET` are set in the Lambda environment; the template
  does not set them.
