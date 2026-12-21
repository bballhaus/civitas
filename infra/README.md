# Civitas Infrastructure

Shared AWS infra-as-code that isn't tied to the scraper Lambda
(see `webscraping/v2/deploy/template.yaml` for that).

- `kpi-tables.yaml` — DynamoDB tables for KPI tracking (below).
- `notifications/` — the Lambda shim that EventBridge uses to call the
  app's cron routes. See [`notifications/README.md`](notifications/README.md).

The full KPI reference (event taxonomy, dashboard, funnel CLI) is in
[`docs/KPIs.md`](../docs/KPIs.md).

## KPI tables (`kpi-tables.yaml`)

Two DynamoDB tables that back the internal KPI tracking system:

- **`civitas-kpi-events`** — raw event log, partitioned per user. TTL-expired after 90 days
  (the `ttl` attribute, set at write time from `kpi.eventTtlDays` in `civitas.config.json`).
  - `pk = USER#{username}`, `sk = EVENT#{ISO_timestamp}#{eventId}` (username is URL-encoded)
  - GSI `byEventType` (`gsi1pk = TYPE#{eventType}`, `gsi1sk = {ISO_timestamp}#{username}#{eventId}`)
    for cross-user queries (e.g. "all rfp_applied this week")
  - Errors with no signed-in user are stored under `USER#__anon__`
- **`civitas-kpi-users`** — per-user aggregated summary (counters + funnel timestamps).
  - `pk = USER#{username}`
  - GSI `byCohort` (`gsi1pk = COHORT#{ISO week}`, `gsi1sk = {username}`), written on signup.
    No code queries it yet; the aggregator scans the table.

Both: encryption at rest (SSE), point-in-time recovery, on-demand billing.

The app reads the table names from `kpi.eventsTable` / `kpi.usersTable`
in `civitas.config.json`, so a stack deployed with `EnvSuffix` needs
matching names there.

### Deploy

```bash
aws cloudformation deploy \
  --template-file infra/kpi-tables.yaml \
  --stack-name civitas-kpi \
  --region us-east-1 \
  --capabilities CAPABILITY_IAM
```

For staging:
```bash
aws cloudformation deploy \
  --template-file infra/kpi-tables.yaml \
  --stack-name civitas-kpi-tables-staging \
  --parameter-overrides EnvSuffix=-staging \
  --region us-east-1 \
  --capabilities CAPABILITY_IAM
```

The production stack is named `civitas-kpi` (confirmed 2026-12-21).
The table names are fixed, so deploying under a different stack name
fails because the tables already exist.

### IAM for Vercel

The Vercel function role needs these actions on both tables (and the GSIs):

- `dynamodb:PutItem`
- `dynamodb:UpdateItem`
- `dynamodb:GetItem` (not called by current code)
- `dynamodb:Query` (event rollups, admin drill-down, funnel CLI)
- `dynamodb:Scan` (used by the daily aggregator and the funnel CLI)
- `dynamodb:BatchWriteItem` (client event batches)

Add to the AWS user/role whose keys are in `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`.
The same identity needs `s3:PutObject`, `s3:GetObject` and
`s3:ListBucket` on `metrics/aggregate/` for the snapshots.

### Daily aggregator (Vercel Cron)

A cron in `front_end/vercel.json` triggers `GET /api/admin/aggregate-kpis`
once per day at 08:00 UTC. The endpoint scans `civitas-kpi-users`, queries
the last 30 days of selected event types through `byEventType`, computes
the rolled-up summary, and writes it to S3:

- `metrics/aggregate/daily/{YYYY-MM-DD}.json` — historical snapshot
- `metrics/aggregate/latest.json` — canonical current view

The endpoint requires `Authorization: Bearer ${CRON_SECRET}` and returns
`401` when the variable is unset. Set the `CRON_SECRET` env var in Vercel
project settings; Vercel Cron sends this header automatically. This is a
different variable from `CIVITAS_CRON_SECRET`, which guards `/api/cron/*`.
It accepts `GET` or `POST`.

An admin can run the same aggregation from the dashboard's refresh
button (`POST /api/admin/kpis`, cookie + allowlist auth). Either path
overwrites `latest.json` and the current UTC day's file.

**Manual run** (one-off backfill or local check):

```bash
curl -H "Authorization: Bearer $CRON_SECRET" \
     https://<deployment>/api/admin/aggregate-kpis
```

### Viewing KPIs

Three ways:

1. The admin dashboard at `/admin/kpis` (allowlisted emails only; see
   `front_end/src/lib/admin-auth.ts`).
2. The funnel CLI: `cd front_end && AWS_REGION=us-east-1 npm run kpi:funnel [username]`.
3. Read the JSON directly:

```bash
# Latest summary
aws s3 cp s3://civitas-ai/metrics/aggregate/latest.json -

# A specific day
aws s3 cp s3://civitas-ai/metrics/aggregate/daily/2026-04-27.json -

# Per-user raw events (last 7 days, by user)
aws dynamodb query \
  --table-name civitas-kpi-events \
  --key-condition-expression "pk = :u AND begins_with(sk, :p)" \
  --expression-attribute-values '{":u":{"S":"USER#alice"},":p":{"S":"EVENT#"}}' \
  --region us-east-1
```

The summary shape is documented in
[`front_end/src/lib/kpi-aggregator.ts`](../front_end/src/lib/kpi-aggregator.ts)
(`KpiSummary` interface).
