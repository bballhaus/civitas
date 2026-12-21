# KPIs — Event Tracking & Funnel Analytics

How Civitas measures user behavior. Two DynamoDB tables for raw events
and per-user summaries; one daily S3 snapshot for the admin dashboard;
two read surfaces (the in-app `/admin/kpis` page and the
`npm run kpi:funnel` CLI).

## TL;DR

```bash
# Local funnel report — DynamoDB-backed
cd front_end
AWS_REGION=us-east-1 npm run kpi:funnel              # all users
AWS_REGION=us-east-1 npm run kpi:funnel <username>   # one user

# In-app dashboard (admin allowlist only)
https://civitas-ai.net/admin/kpis
```

The CLI returns four sections: signup funnel, time-to-verify, per-stage
onboarding actions, and stages ranked by drop-off. The web dashboard
adds total / DAU / WAU / MAU gauges, time-series charts (day / week /
month), 30-day event rollups (including application errors),
event-type drill-down, and a "refresh now" button that recomputes the
daily snapshot inline.

This system is separate from the match learning log
(`match_impressions` / `match_outcomes` in Postgres, written by
`/api/match/impressions` and `/api/user/rfp-status`), which feeds
matcher weight training. See
[Matching-Finetuning](Matching-Finetuning.md).

---

## Infrastructure

| Component | Identifier | Notes |
|---|---|---|
| Events table | `civitas-kpi-events` | Raw append-only event log. TTL'd. `pk`=`USER#<username>`, `sk`=`EVENT#<ISO timestamp>#<eventId>`. The username is URL-encoded. |
| User summary table | `civitas-kpi-users` | Per-user aggregate (counters + funnel checkpoints). `pk`=`USER#<username>`. |
| Event-type GSI | `byEventType` on events table | `gsi1pk`=`TYPE#<eventType>`, `gsi1sk`=`<timestamp>#<username>#<eventId>`. Used for cross-user per-type queries. |
| Cohort GSI | `byCohort` on users table | `gsi1pk`=`COHORT#<ISO week>`, `gsi1sk`=`<username>`. Written on the first `signup` event. Nothing queries it yet; the aggregator scans the table and reads `cohort_week` instead. |
| Daily aggregate snapshots (S3) | `metrics/aggregate/latest.json` + `metrics/aggregate/daily/{YYYY-MM-DD}.json` | Written by `lib/kpi-aggregator.ts`; read by `/api/admin/kpis/` and `/api/admin/kpis/timeseries/`. |
| CloudFormation stack | `civitas-kpi` | Defined in [infra/kpi-tables.yaml](../infra/kpi-tables.yaml). Deploy via `aws cloudformation deploy --stack-name civitas-kpi --template-file infra/kpi-tables.yaml`. |
| IAM policy | `civitas-ses-and-kpi` (inline on `civitas-app` user) | Grants `dynamodb:PutItem/BatchWriteItem/UpdateItem/GetItem/Query/Scan/DescribeTable` on both tables + their indexes. |

Both DynamoDB tables: PAY_PER_REQUEST billing, SSE enabled, point-in-time
recovery enabled with a 35-day window (confirmed on both tables
2026-12-21). The template does not set a window; 35 days is the DynamoDB
default. Table names come from `kpi.eventsTable` and
`kpi.usersTable` in `civitas.config.json`.

---

## Event taxonomy

Definitions live in [front_end/src/lib/events.ts](../front_end/src/lib/events.ts).
Two surfaces:

- **Server events** — fired from API routes via
  `recordEvent(username, type, payload?)`. Authenticated by virtue of
  being inside a server handler.
- **Client events** — fired from the browser via `trackEvent(type,
  payload?)` in [event-tracker.ts](../front_end/src/lib/event-tracker.ts),
  batched and POSTed to `/api/events/track`. Only the
  `CLIENT_EVENT_TYPES` allowlist is accepted (server events from the
  browser are dropped).

The client tracker flushes every 10 seconds, when 50 events are
buffered, and via `navigator.sendBeacon` when the tab is hidden or
closed. The ingest route drops unauthenticated batches with a `204`,
so nothing is recorded from the signup and login pages. It allows 60
requests a minute per user and IP, 50 events and 64 KB per batch, and
flattens payloads to at most 20 keys of strings (cut to 200
characters), numbers and booleans. The client's timestamp is stored as
the event time when one is sent.

Some event types below are defined in `events.ts` but have no emitter
in the current code. Each table marks them.

### Signup funnel (server)

Account creation is a two-phase, email-verify-before-create process.
Each stage is keyed on the prospective username so the whole funnel
joins together in the per-user summary.

| Stage | Event | Fires from | Counter | Funnel checkpoint |
|---|---|---|---|---|
| 1 | `signup_form_submitted` | `POST /api/auth/signup` after validation + uniqueness | `counter_signup_form_submits` | `funnel_signup_form_submitted_at` |
| 2 | `signup_verification_sent` | Same route, after `upsertPendingUser` + Resend `send` | `counter_signup_verification_sends` | `funnel_signup_verification_sent_at` |
| 3 | `signup_verification_clicked` | `GET /api/auth/verify-email` as soon as the pending row resolves | `counter_signup_verification_clicks` | `funnel_signup_verification_clicked_at` |
| 4 | `signup` | Same route, after `promotePendingUser` (account row exists) | — | `funnel_signup_at` |
| 5 | `onboarding_completed` | `POST /api/onboarding/state/` when the user clicks Finish | — | — (see note) |

`email_verified` also fires from the verify route alongside `signup`.
The first `signup` event additionally stamps `signup_at`, `cohort_week`
and the `byCohort` keys on the user summary.

**Note on `onboarding_completed`:** the event is logged, but
`EVENT_FUNNEL` has no entry for it, so no `funnel_onboarded_at`
attribute is ever written to the user summary. The funnel CLI still
reads that attribute for its "Onboarding completed" row, which
therefore stays at 0. Until the mapping is added, count completions
from the event log (`TYPE#onboarding_completed` on the `byEventType`
GSI) or from `profiles.onboarded_at` in Postgres.

`signup_verification_sent` payload carries `{ emailSent: boolean }` —
`false` means Resend rejected the send, or `RESEND_API_KEY` /
`CIVITAS_FROM_EMAIL` was unset outside development. Use this to catch
env-var drift between Vercel scopes. Re-sends from
`POST /api/auth/resend-verification` fire the same event with
`resend: true`, so the counter can exceed the number of signups.

**Bypass flag**: when env var `SKIP_EMAIL_VERIFICATION=true` is set
on the signup route, the email step is skipped entirely. The signup
route creates the user immediately, sets the auth cookie, and returns
`{ bypassed: true }`; the signup page redirects straight to
`/onboarding`. Only `signup_form_submitted` and `signup` fire in this
mode (with `signup` carrying `{ verificationBypassed: true,
emailVerified: true }`).

### Onboarding stages (client)

The v2 guided wizard has 10 steps (`TOTAL_STEPS` in
[onboarding-data.ts](../front_end/src/lib/onboarding-data.ts); see
[Architecture-v2 § 5](Architecture-v2.md#5-onboarding-flow)).
Per-stage telemetry comes from the wizard UI:

| Event | When | Payload |
|---|---|---|
| `onboarding_step_viewed` | Step becomes active (incl. resume on mount) | `{ step, stepName }` |
| `onboarding_step_advanced` | User clicks Next | `{ step, stepName }` |
| `onboarding_step_skipped` | User clicks Skip | `{ step, stepName }` |
| `onboarding_step_back` | User clicks Back | `{ step, stepName }` |
| `onboarding_step_dwell` | Step unmounts after at least 250 ms | `{ step, stepName, durationMs }` |
| `onboarding_field_touched` | Defined, not emitted today | `{ field }` |
| `onboarding_validation_error` | Defined, not emitted today | `{ field, code }` |

The first `step_viewed` marks `funnel_onboarding_started_at`. Per-stage
breakdowns come from filtering the event log by `payload.step` via the
`byEventType` GSI.

### Bidding tracker / RFP-status (server + client)

Status transitions land server-side via `PATCH /api/user/rfp-status/`
and emit one of:

| Event | Trigger |
|---|---|
| `rfp_saved` | Status set to `saved` |
| `rfp_in_progress` | Status set to `in_progress` |
| `rfp_applied` | Status set to `bid_submitted` (historical event name kept) |
| `rfp_won` / `rfp_lost` / `rfp_no_bid` | Terminal pipeline states |
| `rfp_status_cleared` | Status cleared back to nothing, including un-saving |
| `match_feedback_submitted` / `match_feedback_removed` | Good / bad thumbs |
| `rfp_unsaved`, `rfp_unapplied`, `rfp_in_progress_removed` | Defined, not emitted today. The route maps every cleared status to `rfp_status_cleared`, so `counter_rfps_unsaved` and `counter_rfps_unapplied` do not move |

Status events carry `{ rfpId }`. The same route also appends each
transition to `match_outcomes` for weight training; that table is not
part of the KPI system.

Client-side tracker telemetry:

| Event | Purpose |
|---|---|
| `tracker_column_viewed` | Which column (`saved`, `in_progress`, ...) is on screen |
| `tracker_status_changed_from_tracker` | Drag-drop status changes (vs. the detail page) |
| `tracker_note_added` / `tracker_note_edited` | Task notes |
| `tracker_filter_applied` | Defined, not emitted today |

### RFP detail engagement (client)

| Event | Purpose |
|---|---|
| `rfp_viewed` | Detail page mount (also writes `match_state.viewed_at` via `/api/rfp-views`) |
| `rfp_impression` | List-view impression with `position` |
| `rfp_section_expanded` | Which collapsible section was opened (`section`), including `eligibility` and `bid_studio_poe` and `bid_studio_proposal` when a Bid Studio generation starts |
| `rfp_attachment_clicked` | Which attachment, with `hasMirror` flag |
| `rfp_external_link_clicked` | Outbound to portal |
| `rfp_dwell` | `durationMs` on the detail page (≥500 ms) |

### Home / nav (client)

`home_cta_clicked`, `home_widget_viewed`, `home_recent_match_clicked`,
`page_viewed`, `session_start`. `session_start` fires once when the
tracker initializes on a page load. `session_heartbeat` is defined but
not emitted today.

### Generation engagement (server)

`proposal_generated` / `proposal_regenerated` fire from
`POST /api/generate-proposal/`, and `poe_generated` / `poe_regenerated`
from `POST /api/generate-plan-of-execution/`. The `_regenerated`
variant is used when the request refines an existing draft. Both routes
are called by the Bid Studio panel on `/matches/[rfpId]` and by the
legacy `/dashboard` pages.

`proposal_copied`, `proposal_downloaded`, `poe_copied` and
`poe_downloaded` are defined as client events but are not emitted
today.

### Profile / contracts

Server: `contract_uploaded`, `contract_deleted`, `contract_updated`,
`profile_extracted`, `profile_updated`. Client: `profile_section_edited`.

### Account (server)

`login`, `login_failure`, `logout`, `password_change`,
`password_reset_request`, `password_reset_complete`, `email_verified`,
`email_change_requested`, `email_changed`, `sessions_revoked`,
`data_exported`, `account_deleted`, `roundup_unsubscribed`.
`login` and `login_failure` have counters; `login` also sets
`funnel_first_login_at`.

### Errors

`error_occurred` is in both the server and the client list.

- **Server:** `recordError(username | null, { source, code?, message?,
  severity?, statusCode?, context? })` in
  [event-log.ts](../front_end/src/lib/event-log.ts), called from the
  catch blocks of API routes and cron handlers. With a username it goes
  through `recordEvent` and increments `counter_errors`. With `null`
  (signup, login, cron) only the raw event is written, under the
  synthetic `__anon__` user, and no summary row is touched.
- **Client:** `trackError(...)` in `event-tracker.ts`. The tracker also
  installs `window` `error` and `unhandledrejection` handlers, which
  report with sources `client/window` and `client/promise`.

Payload: `source` (stable string such as `api/auth/signup`), `code`
(default `UNSPECIFIED`), `message`, `severity` (`warn`, `error` or
`fatal`; default `error`), and optional `statusCode` and `context`.
Server messages are cut to 500 characters, client messages to 1,000.

### Filters / search (client)

`filter_applied`, `filter_cleared`, `sort_changed`, `search_submitted`,
`search_result_count`.

The full event-type union is in
[`SERVER_EVENT_TYPES`](../front_end/src/lib/events.ts) and
[`CLIENT_EVENT_TYPES`](../front_end/src/lib/events.ts).

---

## Counters vs funnel checkpoints

Two columns appear on every user-summary row:

- **`counter_*`** — incremented on every event firing. Always grows.
  Cumulative per-user totals.
- **`funnel_*`** — first-occurrence ISO timestamp. Written with
  `if_not_exists`, so re-firing doesn't overwrite.

Map between events and these column names lives in `EVENT_COUNTER` /
`EVENT_FUNNEL` in [events.ts](../front_end/src/lib/events.ts). Events
without a mapping still hit the events table; they only refresh
`last_active_at` on the summary, which every event does and which
drives DAU / WAU / MAU.

---

## The admin dashboard (`/admin/kpis`)

Live web view of the same data. Allowlist-gated by
[`lib/admin-auth.ts`](../front_end/src/lib/admin-auth.ts): the page
itself loads for anyone, but every API it calls returns `401` unless
the signed-in user's email is on the allowlist. The page reads:

| API | Returns |
|---|---|
| `GET /api/admin/kpis/` | Most recent `metrics/aggregate/latest.json` snapshot. Returns `{ snapshot: null }` if no snapshot exists yet (fresh deploy). |
| `POST /api/admin/kpis/` | Recomputes the snapshot inline and returns the fresh result. |
| `GET /api/admin/kpis/timeseries/?granularity=day\|week\|month` | Reads the daily S3 archive and buckets headline metrics. |
| `GET /api/admin/events/?type=...&limit=` | Cross-user drill-down via the `byEventType` GSI, newest first. Default 50, max 200. |

What the snapshot (`KpiSummary` in
[`lib/kpi-aggregator.ts`](../front_end/src/lib/kpi-aggregator.ts))
holds, and what the page shows:

- Total users / DAU / WAU / MAU
- Signups in the last 24 h, 7 d and 30 d + cumulative
- Funnel totals and conversion rates (signup → profile → view → save →
  apply → proposal)
- Weekly signup cohorts with D1 / D7 / D30 retention (a proxy: the
  span between signup and last activity, not a strict return-on-day
  measure)
- Satisfaction: proposals / POEs generated vs regenerated, total
  logins, views, saves, applies
- Per-user rows and per-counter spread (mean, median, p90, max)
- `event_rollups` over the last 30 days: per-event counts, RFP
  click-through and dwell, section expansions, top filter and sort
  values, search behavior, onboarding dwell / skip rate / validation
  errors, homepage CTAs, tracker transitions and notes, page views per
  user by page, and errors

The **Errors (last 30d)** section shows the total, breakdowns by
source, code, source + code and severity, and the most recent errors.

`/api/admin/aggregate-kpis` is the unattended equivalent of
`POST /api/admin/kpis/` — same compute, different auth. It accepts
`GET` or `POST` with `Authorization: Bearer ${CRON_SECRET}` and is
called by Vercel Cron every day at 08:00 UTC
([`front_end/vercel.json`](../front_end/vercel.json)). `CRON_SECRET` is
a different variable from the `CIVITAS_CRON_SECRET` used by
`/api/cron/*`.

Each run writes `metrics/aggregate/latest.json` and the current UTC
day's `metrics/aggregate/daily/{YYYY-MM-DD}.json`, so a manual refresh
overwrites that day's archive file.

Test users are excluded from rollups. The exclusion list combines two
hard-coded lists in [`lib/test-users.ts`](../front_end/src/lib/test-users.ts)
(exact usernames and exact email addresses, case-insensitive) with a
Postgres lookup: any `users` row whose email is on the test-email list
is also excluded by username. Events for these users are still
recorded; the filter is applied at aggregation time.

---

## The CLI funnel report

[`scripts/funnel-report.ts`](../front_end/scripts/funnel-report.ts),
exposed as `npm run kpi:funnel`. Four sections:

1. **Signup funnel (cumulative)** — for six stages (the five above
   plus "Onboarding started" between account creation and completion),
   the count of users who reached it, with stage-to-stage and overall
   conversion %. The last row, "Onboarding completed", reads
   `funnel_onboarded_at` and currently shows 0 (see the note under
   the signup funnel table).
2. **Time to click verification email** — per-user duration between
   `funnel_signup_verification_sent_at` and
   `funnel_signup_verification_clicked_at`, sorted ascending, with
   median.
3. **Per-stage onboarding actions** — for each step 1..10
   (`TOTAL_STEPS`): views / advances / skips / backs / advance rate.
4. **Stages ranked by drop-off** — same data sorted by advance rate
   ascending; the worst-performing screen surfaces first.

Pass a username to scope to one user. Pre-launch volumes fit in
memory; switch to parallel scan once the user table grows. The CLI
reads DynamoDB directly with your local AWS credentials and does not
apply the test-user exclusion.

### Raw queries

For per-stage attribution beyond what the report gives you:

```bash
# All `step_skipped` events
aws dynamodb query \
  --table-name civitas-kpi-events \
  --index-name byEventType \
  --key-condition-expression "gsi1pk = :pk" \
  --expression-attribute-values '{":pk":{"S":"TYPE#onboarding_step_skipped"}}' \
  --region us-east-1
```

Filter the JSON output by `payload.step` to get per-step breakdowns.
The current report does this in TypeScript; reproduce in SQL once we
have a warehouse.

### What you can compute

| Metric | How |
|---|---|
| Form-to-account conversion | `count(funnel_signup_at) / count(funnel_signup_form_submitted_at)` |
| Email-click rate | `count(funnel_signup_verification_clicked_at) / count(funnel_signup_verification_sent_at)` |
| Median time-to-verify | median of `clicked_at − sent_at` for users with both |
| Per-stage drop-off | `1 − (advanced count / views count)` for that step |
| Skip rate per stage | `skipped count / views count` for that step |
| Backtrack rate per stage | `back count / views count` — high values flag confusing screens |
| Onboarding completion rate | distinct users with an `onboarding_completed` event `/ count(funnel_onboarding_started_at)` (there is no `funnel_onboarded_at` yet) |

---

## Adding a new event

1. Add the string literal to the appropriate array in
   [events.ts](../front_end/src/lib/events.ts):
   - `SERVER_EVENT_TYPES` if firing from an API route
   - `CLIENT_EVENT_TYPES` if firing from the browser
2. (Optional) map it in `EVENT_COUNTER` to a `counter_*` field on the
   user summary
3. (Optional) map it in `EVENT_FUNNEL` to a `funnel_*` first-occurrence
   timestamp
4. Emit it from the right surface:
   - Server: `void recordEvent(username, "event_type", { ...payload })`
   - Client: `trackEvent("event_type", { ...payload })`
5. If the event needs to appear in the funnel report, add it to the
   constants block at the top of
   [funnel-report.ts](../front_end/scripts/funnel-report.ts)
6. If the event should appear in the admin dashboard, extend
   `lib/kpi-aggregator.ts` (rollups under `ROLLUP_EVENT_TYPES`).

`recordEvent` and `trackEvent` are fire-and-forget. Failures log a
warning but never block the request path.

---

## Operational notes

- **Resend delivery failures**: the email helper logs `[Email] Failed
  to send to <addr>` on failure. The `signup_verification_sent` event
  still fires (we're recording intent), so a divergence between the
  event count and Resend's delivery dashboard indicates a delivery
  rejection.
- **Pre-table-existence drop**: KPI events fired before the
  `civitas-kpi` stack was deployed were silently lost
  (`ResourceNotFoundException`). Going forward, missing events mean
  an IAM, network, or code bug — not a missing table.
- **TTL**: events table has a `ttl` attribute with DynamoDB TTL
  enabled. Default retention is `config.kpi.eventTtlDays` (90 days)
  set at write time in [event-log.ts](../front_end/src/lib/event-log.ts).
  User summary rows have no TTL — they persist for the life of the
  account.
- **Per-user PII**: event payloads must never include free-text user
  content (search queries, RFP titles, etc.). Use *counts* and *enum
  values* only. Existing payloads follow this discipline; see the
  `EventPayload` docblock in [events.ts](../front_end/src/lib/events.ts).
  The one exception is the `message` on `error_occurred`, which is
  free text from an exception and is truncated.
- **Snapshot back-pressure**: `lib/kpi-aggregator.ts` reads all of
  `civitas-kpi-users` with a serial, paginated `Scan` (100 items per
  page) and runs one `byEventType` query per entry in
  `ROLLUP_EVENT_TYPES`. The user base is small enough that this is
  fine; the comment in the source flags the switch to GSI queries and
  parallelism when it stops being.
- **Partial writes**: `recordEvent` writes the event item and the
  summary update in parallel and logs a warning if either fails, so the
  event log and the counters can drift slightly.
