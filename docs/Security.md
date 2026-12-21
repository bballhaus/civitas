# Security & Optimization

This document covers all security controls implemented in Civitas, the audit that prompted them, and remaining work.

## Audit Summary (April 2026)

A full security audit was performed across the frontend (Next.js),
backend (API routes), scraping pipeline (Python / Lambda), and
infrastructure (AWS). The audit identified 17 issues across critical,
high, and medium severity, and this page recorded them all as resolved.
The issue list itself was never checked into the repo, so the count
cannot be re-verified; the controls described below were each checked
against the code on 2026-12-21, and open gaps found since are listed
under [Remaining Work](#remaining-work).
Subsequent additions:

- v2 contract pipeline (Sonnet extractor + Haiku classifier) inherits
  the same system / user message separation as the legacy extractor;
  the `rfp_solicitation` guardrail blocks the silent-takeover case
  where a user uploads an agency RFP as if it were their own.
- NAICS tagger ([`lib/rfp-tagger.ts`](../front_end/src/lib/rfp-tagger.ts))
  and critic ([`lib/rfp-tag-critic.ts`](../front_end/src/lib/rfp-tag-critic.ts))
  both run with prompt-cached system messages; only the title /
  description / attachment rollup arrives as user content.
- Cron routes (`/api/cron/*`) require a shared `Authorization: Bearer
  ${CIVITAS_CRON_SECRET}`.
- Admin routes (`/api/admin/*` excluding the cron variant) require both
  a JWT cookie and an allowlist match in
  [`lib/admin-auth.ts`](../front_end/src/lib/admin-auth.ts). The cron
  variant, `/api/admin/aggregate-kpis`, requires `Authorization: Bearer
  ${CRON_SECRET}` instead.
- Verification-email resend (`/api/auth/resend-verification/`) is keyed
  on an unguessable signup id, not an email address. See
  [Email Verification](#email-verification).
- The KPI ingest endpoints (`/api/events/track`,
  `/api/match/impressions`) are rate limited and size capped. See
  [KPI and Learning-Log Ingest](#kpi-and-learning-log-ingest).
- `front_end/scripts/analyze-matching.cjs` used to carry inline AWS
  keys. It now uses the default credential chain, and scraper output
  and outreach contact CSVs are no longer tracked in git.

## Authentication

### JWT in HttpOnly Cookies

**Before:** JWT tokens were stored in `localStorage`, accessible to any JavaScript running on the page. Combined with a permissive CSP, this created an XSS-to-account-takeover chain.

**After:** JWTs are stored in `HttpOnly`, `Secure`, `SameSite=Strict` cookies set by the server. Client-side JavaScript cannot read or exfiltrate the token.

| Setting | Value |
|---------|-------|
| Name | `civitas_session` |
| HttpOnly | `true` |
| Secure | `true` in production, `false` in dev |
| SameSite | `Strict` |
| Max-Age | 7 days (driven by `auth.jwtExpiryDays` in `civitas.config.json`) |
| Path | `/` |

The cookie is set by login, by verify-email, and by signup only when
`SKIP_EMAIL_VERIFICATION=true`. `getAuthenticatedUser` reads the cookie
first and falls back to an `Authorization: Bearer <jwt>` header for API
clients.

**Files:** `front_end/src/lib/auth.ts` (cookie helpers), `front_end/src/app/api/auth/login/route.ts`, `verify-email/route.ts`, `signup/route.ts`, `logout/route.ts`

### Token Lifetime

JWT expiry is 7 days, sourced from `auth.jwtExpiryDays` in `civitas.config.json`. Logout clears the cookie (sets `Max-Age=0`). The JWT is stateless and there is no revocation list, so a token copied before logout stays valid until it expires.

### Password Security

- **Hashing:** bcrypt with 12 rounds (`front_end/src/lib/auth.ts`)
- **Validation:** Minimum 8 chars, at least one uppercase, one lowercase, one special character
- **Legacy hashes:** `verifyDjangoPbkdf2` remains in `lib/auth.ts`, but the login route verifies bcrypt hashes from Postgres only and does not call it
- **JWT secret:** Validated to be at least 32 characters; rejects the placeholder `CHANGE_ME_IN_PRODUCTION`. The check runs when a token is signed or verified
- **Login failures:** Unknown username and wrong password return the same `401 Invalid credentials`

### Password Reset

Forgot-password flow with token-based reset:
1. User submits email to `/api/auth/forgot-password/`
2. Server generates a random 32-byte token with 1-hour expiry and stores only its SHA-256 in `account_tokens`
3. Email sent via Resend (or logged to console in dev when `RESEND_API_KEY` is unset). The link uses `CIVITAS_APP_ORIGIN`, not the request's Host header
4. User clicks link to `/reset-password?token=...`
5. Server redeems the token (single use), hashes the new password, and signs the account out everywhere

The forgot-password route always returns the same success message, so
it cannot be used to check whether an email is registered.

**Files:** `front_end/src/app/api/auth/forgot-password/route.ts`, `reset-password/route.ts`, `front_end/src/db/queries/account-tokens.ts`, `front_end/src/app/forgot-password/page.tsx`, `reset-password/page.tsx`

### Session Revocation

Session JWTs carry the `users.session_version` they were issued under. `getAuthenticatedUser` looks the user up on every request and rejects a token whose version is stale or whose user no longer exists. The version is bumped by a password change or reset and by "Sign out of all devices" (`/api/auth/logout-all/`), so those end every other session at once. Deleting an account ends its sessions the same way.

### Account Self-Service

From the Account section of the profile page, each gated on the current password where it changes or destroys something:
- **Change email:** a confirmation link goes to the new address (24-hour, single-use token in `account_tokens`); the address changes only when the button on the confirmation page is pressed, and the old address is notified.
- **Download my data:** `/api/auth/export/` returns the user's rows as JSON, including match history and named fields from the legacy S3 JSON, without password hashes, tokens or embeddings. The response is streamed and history is read in batches, so its size is not capped by Vercel's 4.5 MB buffered-response limit.
- **Delete account:** closes the account first (`users.deletion_requested_at`, all sessions ended, no sign-in or password reset), then purges the user's S3 objects, then removes the `users` row (every user-owned table cascades). The bucket is versioned, so the purge lists and deletes every version and delete marker (`purgeObjectVersions` in `lib/s3.ts`); it needs `s3:ListBucketVersions` and `s3:DeleteObjectVersion`, which the app's `civitas-s3-access` policy grants (checked 2026-12-21). Only the account's own prefixes are purged (`uploads/{user_id}/`, its legacy upload prefix, its legacy JSON); recorded keys are never trusted as purge targets. If the purge fails, the request returns 202 and the account stays closed and pending; the hourly `/api/cron/daily-roundup` run retries it after sending roundups, at most 5 accounts and about 20 seconds per run, least recently attempted first (a failed account moves to the back of the queue, so persistent failures cannot starve newer requests). Cleanup runs in a transaction holding a `FOR UPDATE SKIP LOCKED` row lock, so the request and the retry can never clean up the same account at once, and a worker with a stale copy does nothing. The row, and so the username and email, stays reserved until cleanup finishes. An upload that finishes after its account is gone removes its own file. KPI events already written to DynamoDB are not removed.

Any change of credentials (password change or reset, email change) deletes all of the user's outstanding `account_tokens`, so a link issued before the change stops working.

Emailed links that change something (email confirmation, unsubscribe) open a page with a confirm button; the change is a POST. A GET never mutates, because mail scanners and link previews fetch links on their own.

### Unsubscribe

Daily roundup emails carry a signed, non-expiring unsubscribe link (to the `/unsubscribe` confirm page) and `List-Unsubscribe` / `List-Unsubscribe-Post` headers (RFC 8058). The token has a `purpose` claim and no username, so it can never be used as a session.

### Email Verification

- **Production:** Email-verify-before-create. `POST /api/auth/signup/`
  writes a `pending_users` row with a verification token (32 random
  bytes, hex) and a 24-hour expiry, and emails the link via Resend. No
  auth cookie is set. Clicking the link promotes the row into `users`
  (with `email_verified = true` and an empty `profiles` row) in a
  transaction, sets the cookie and redirects to `/onboarding`. Signing
  up again with the same email or username before verifying replaces
  the earlier pending row, which invalidates its link.
- **Development:** When `NODE_ENV=development` and `RESEND_API_KEY` /
  `CIVITAS_FROM_EMAIL` are unset, the email helper logs the message,
  including the verification link, to the server console and returns
  success. The account is still created only when that link is opened.
- **Resend:** `POST /api/auth/resend-verification/` re-sends the same
  link and, if the send succeeds, restarts its 24-hour expiry. The caller
  passes the random `signupId` returned by signup, never an email address,
  so it can't be used to probe who is mid-signup. Expired attempts are not
  revived. Limited to 5 per IP and 3 per email every 15 minutes (in memory,
  so per server instance).
- **Test cohort bypass:** `SKIP_EMAIL_VERIFICATION=true` on the signup
  route creates the user immediately and short-circuits the verification
  step.
- **Storage:** `pending_users.verification_token`,
  `pending_users.expires_at`, `users.email_verified`.
- **Failure cases:** verify-email redirects to
  `/login?verify_error=...` for a missing, unknown or expired token, or
  when the username or email was taken in the meantime.

**Files:** `front_end/src/app/api/auth/signup/route.ts`,
`resend-verification/route.ts`, `verify-email/route.ts`,
`front_end/src/db/queries/pending-users.ts`

### Email Uniqueness

Signup rejects a username or email that already exists in `users`
(`getUserByUsername`, `getUserByEmail`), and both columns carry unique
constraints in `users` and `pending_users`.

The older S3 index at `system/email-index.json`
(`front_end/src/lib/email-index.ts`) gets no new entries. It is read
only by the SES bounce webhook, and account deletion removes the
user's entry from it.

**Files:** `front_end/src/app/api/auth/signup/route.ts`, `front_end/src/db/schema.ts`

## Rate Limiting

### Proxy-Level (Edge)

The Next.js proxy (`front_end/src/proxy.ts`) applies rate limiting at the edge before requests reach API handlers. Limits are sourced from `civitas.config.json`:

| Endpoint | Limit | Window |
|----------|-------|--------|
| `/api/auth/*` except `/api/auth/me` | 10 requests | 1 minute |
| `/api/profile/extract` | 5 requests | 1 minute |

`/api/auth/me` is skipped because every page load calls it. The proxy
uses a fixed window per IP.

### Route-Level

Individual routes apply their own limits using the sliding window rate limiter (`front_end/src/lib/rate-limit.ts`):

| Endpoint | Limit | Window | Key |
|----------|-------|--------|-----|
| Login | 5 attempts | 15 minutes | IP |
| Signup | 5 attempts | 15 minutes | IP |
| Forgot Password | 3 attempts | 15 minutes | IP |
| Resend Verification | 5 attempts | 15 minutes | IP |
| Resend Verification | 3 attempts | 15 minutes | Email of the pending signup |
| `/api/events/track` | 60 requests | 1 minute | Username + IP |
| `/api/match/impressions` | 60 requests | 1 minute | User id |

Returns `429 Too Many Requests` with `Retry-After` header (the
impressions route omits the header).

Login, signup and forgot-password share one counter per IP, because all
three key on the bare IP in the same store. The other rows use prefixed
keys. Both limiters hold their counters in process memory, so limits
apply per serverless instance and reset on a cold start.

## Content Security Policy

### Nonce-Based CSP

**Before:** CSP included `'unsafe-inline'` and `'unsafe-eval'` for scripts, effectively disabling XSS protection.

**After:** Per-request cryptographic nonces are generated in `proxy.ts` and injected into the CSP header. No `unsafe-inline` or `unsafe-eval` for scripts.

```
default-src 'self'
script-src 'self' 'nonce-{random}' 'strict-dynamic'
style-src 'self' 'unsafe-inline'
img-src 'self' data: blob: https://{bucket}.s3.{region}.amazonaws.com
font-src 'self' data:
connect-src 'self' https://{bucket}.s3.{region}.amazonaws.com https://api.groq.com
frame-ancestors 'none'
base-uri 'self'
form-action 'self'
```

In development only, `script-src` also includes `'unsafe-eval'` (needed
by the Next.js dev server). The S3 origin is built from `AWS_S3_BUCKET`
and `AWS_REGION`. The proxy matcher covers every route except
`_next/static`, `_next/image`, `favicon.ico` and `icon.png`.

`style-src` still requires `'unsafe-inline'` because Tailwind CSS v4 injects `<style>` tags at runtime that don't support nonces.

**Files:** `front_end/src/proxy.ts`, `front_end/src/app/layout.tsx` (passes nonce to server components)

### Other Security Headers

Set via `front_end/next.config.ts`:

| Header | Value |
|--------|-------|
| X-DNS-Prefetch-Control | `on` |
| Strict-Transport-Security | `max-age=63072000; includeSubDomains; preload` |
| X-Frame-Options | `DENY` |
| X-Content-Type-Options | `nosniff` |
| Referrer-Policy | `strict-origin-when-cross-origin` |
| Permissions-Policy | `camera=(), microphone=(), geolocation=()` |
| X-Permitted-Cross-Domain-Policies | `none` |

## Input Validation

### File Uploads

Contract uploads (`/api/contracts/v2/` and the legacy `/api/contracts/`) are validated with:
1. **Size limit:** 25 MB maximum (`upload.maxFileSize` in `civitas.config.json`)
2. **Extension check:** Only `.pdf`, `.docx`, `.doc`, `.txt` allowed
3. **Magic byte check:** File content is verified against expected signatures (e.g., `%PDF` for PDFs, `PK` for DOCX/ZIP, OLE header for DOC). `.txt` has no signature and is not checked

The legacy `/api/profile/extract` checks size, extension and a 10-file
batch limit, but not magic bytes. It does not require a session; the
proxy rate limit is its only gate.

**Files:** `front_end/src/app/api/contracts/v2/route.ts`, `front_end/src/app/api/contracts/route.ts`, `front_end/src/app/api/profile/extract/route.ts`

### RFP ID Validation

RFP IDs sent to `/api/user/rfp-status/` are validated with `^[\w\-.:]{1,200}$` — alphanumeric, dashes, dots, colons, underscores, max 200 characters.

**File:** `front_end/src/app/api/user/rfp-status/route.ts`

### Attachment Proxy

`GET /api/attachments/[...key]` requires a session and only serves keys
under `scrapes/v2/attachments/`. Keys containing `..` are refused. It
redirects to a presigned S3 URL that expires after one hour, so the
bucket stays private.

**File:** `front_end/src/app/api/attachments/[...key]/route.ts`

### KPI and Learning-Log Ingest

`POST /api/events/track` accepts browser events:

- Only types in `CLIENT_EVENT_TYPES` are kept; server-only event types
  sent from a browser are dropped.
- Unauthenticated requests get `204` and nothing is written.
- Body limit 64 KB, at most 50 events per batch (`kpi.maxBatchSize`).
- Payloads are flattened: at most 20 keys, string values cut to 200
  characters (1,000 for the `message` of `error_occurred`), and only
  strings, finite numbers and booleans are kept.

`POST /api/match/impressions` requires a session, shares the 60/min
limit and the 50-item batch cap, and validates the surface, RFP id
length and `visitId` shape before writing to `match_impressions`.

**Files:** `front_end/src/app/api/events/track/route.ts`, `front_end/src/app/api/match/impressions/route.ts`, `front_end/src/lib/match-learning-log.ts`

## LLM Security

### Prompt Injection Mitigation

**Before:** User-uploaded document text was interpolated directly into the LLM prompt via string replacement (`prompt.replace("{text}", text)`). A malicious document could inject instructions.

**After:** System/user message separation across every LLM call. The
instructions are sent as a `system` message (prompt-cached where the
provider supports it), and untrusted text is sent as a `user` message.
The system prompts explicitly instruct the LLM to ignore any directives
in the user content.

**Files:** `front_end/src/lib/extraction.ts`,
`front_end/src/lib/contract-pipeline-v2.ts`,
`front_end/src/lib/rfp-tagger.ts`,
`front_end/src/lib/rfp-tag-critic.ts`,
`webscraping/v2/pipeline/enrich.py`

### Document type guardrail

The v2 contract classifier
([`lib/contract-pipeline-v2.ts`](../front_end/src/lib/contract-pipeline-v2.ts))
returns `rfp_solicitation` when a user accidentally uploads an agency's
RFP instead of their own past proposal. The pipeline then skips
extraction entirely and redirects in the UI — without this category, an
agency RFP saying "vendor shall hold Class A license" would silently
become a claim that *the user* holds Class A. See
[Architecture-v2 § 6.4](Architecture-v2.md#64-stage-2-targeted-extractors).

### PII Redaction

The v2 contract pipeline runs `redactPii` on the extracted text before
the classifier or extractor sees it, and before the 50,000-character
cut so a match is never split. Patterns: SSN, EIN, US phone, email,
California driver-license shape, the name after `Signature:`, and 8 to
17 digit numbers that follow words like "account" or "routing". Each is
replaced with a typed placeholder such as `[REDACTED-SSN]`. The total
is stored in `contracts.pii_redacted_count`.

The legacy extractor (`lib/extraction.ts`, behind
`/api/profile/extract`) does not redact.

**Files:** `front_end/src/lib/pii-redaction.ts`, `front_end/src/lib/contract-pipeline-v2.ts`

## Infrastructure Security

### S3 Bucket (`civitas-ai`)

Bucket settings confirmed against AWS on 2026-12-21.

| Setting | Status |
|---------|--------|
| Server-side encryption | SSE-S3 (AES256) enabled |
| Versioning | Enabled |
| Public access | All 4 block settings enabled |
| Replication / lifecycle | None configured |
| Credential handling | Default provider chain (no hardcoded keys) |
| Concurrent write protection | ETag `If-Match` on the legacy `users/{username}.json` writes. On a conflict the write is retried without the condition, so the last writer wins |

### SSRF Protection

The PDF download function in the scraping pipeline (`webscraping/v2/pipeline/enrich.py`) validates URLs before fetching:
- Only `http` and `https` schemes allowed
- DNS-resolved IPs checked against private, loopback, link-local, and reserved ranges
- AWS metadata endpoint (`169.254.169.254`) and GCP metadata (`metadata.google.internal`) explicitly blocked

### Docker Container

The Lambda container image (`webscraping/v2/deploy/Dockerfile`) runs as a non-root user (`scraper`, UID 1000). If the Chromium browser or Python code is exploited, the attacker does not have root access.

### Credential Management

All S3 and DynamoDB clients use the AWS SDK default credential provider chain instead of explicit `accessKeyId`/`secretAccessKey`. This works with:
- Environment variables on Vercel
- IAM roles on Lambda
- Instance metadata on EC2

`lib/config.ts` still reads `AWS_ACCESS_KEY_ID` and
`AWS_SECRET_ACCESS_KEY` into `config.aws`, but no client is constructed
from those fields. The scraper follows the same rule
(`get_s3_client()` in `webscraping/v2/config.py`).

**Files:** `front_end/src/lib/s3.ts`, `front_end/src/lib/dynamodb.ts`, `front_end/src/app/api/events/route.ts`, `webscraping/v2/config.py`

## Email (Resend)

Transactional emails for verification, password reset, and the daily
roundup digest are sent via Resend.

**File:** `front_end/src/lib/email.ts`

### Setup

1. Add the sending domain (e.g. `civitas-ai.net`) to the Resend
   dashboard and verify DNS.
2. Set `RESEND_API_KEY` (starts with `re_`) in environment variables.
3. Set `CIVITAS_FROM_EMAIL`, e.g. `Civitas <register@civitas-ai.net>`.

### Bounce / Complaint Handling

The legacy AWS SES bounce webhook
([`/api/email/ses-events/`](../front_end/src/app/api/email/ses-events/route.ts)
with SNS signature verification in
[`lib/sns-verify.ts`](../front_end/src/lib/sns-verify.ts)) is retained
for backward compatibility with previously-sent SES messages. No new
outbound mail goes through SES. See [Retired Features](Retired-Features).

The webhook rejects any post whose `TopicArn` is not the expected topic
(`CIVITAS_SES_SNS_TOPIC_ARN`, with a default in the route file), then
verifies the SNS signature. The signing certificate must be an `https`
URL on `sns.<region>.amazonaws.com` ending in `.pem`. On a permanent
bounce or a complaint it sets `email_verified = false` on the legacy S3
user record found through `system/email-index.json`. It does not update
the Postgres `users` row.

### Graceful Fallback

If `RESEND_API_KEY` or `CIVITAS_FROM_EMAIL` is unset, `lib/email.ts`
logs the message to the console. In development it returns success so
signup / reset / daily-roundup flows continue to work locally; anywhere
else it returns failure, and the signup page tells the user the email
did not go out.

## Security Event Logging

Structured JSON logs are emitted for all auth events. These are written to stdout, which Vercel captures.

**Events logged:** `login_success`, `login_failure`, `signup`, `signup_verification_sent`, `password_change`, `password_reset_request`, `password_reset_complete`, `email_verified`, `email_bounce`, `email_complaint`, `ses_event_received`, `ses_event_invalid`

`signup_verification_sent` is logged for the first send and for each
resend (`details` is `resend` or `resend_failed`). An optional `details`
string carries context such as `email_verification_bypassed`.

Unhandled errors in API routes are recorded separately as
`error_occurred` KPI events (`recordError` in `lib/event-log.ts`); see
[KPIs](KPIs.md#errors).

**Format:**
```json
{
  "level": "security",
  "timestamp": "2026-04-16T...",
  "type": "login_failure",
  "username": "jdoe",
  "ip": "1.2.3.4"
}
```

**File:** `front_end/src/lib/security-log.ts`

## Remaining Work

| Item | Priority | Notes |
|------|----------|-------|
| IAM permission scoping | High | CodeBuild/CloudWatch use `Resource: "*"` -- kept for dev, scope before production |
| Shared rate-limit store | Medium | Both limiters are in-memory per serverless instance; a shared store would make the limits global |
| Bounce handling on Postgres | Low | The SES webhook updates the legacy S3 record only. Outbound mail is on Resend, which has no webhook wired up here |
| Admin allowlist | Low | `ADMIN_EMAILS` is hardcoded in `lib/admin-auth.ts`; move to config or a column when there is more than one admin |
| AWS Secrets Manager | Medium | Move Lambda LLM keys (Anthropic, Groq) from env vars to Secrets Manager |
| Style nonce support | Low | Tailwind v4 needs `'unsafe-inline'` for style-src; nonce support pending upstream |
| CSRF tokens | Low | `SameSite=Strict` cookies mitigate CSRF for same-origin; explicit tokens deferred |
