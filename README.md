# Civitas

Civitas reduces the time it takes small and medium government
contractors to find compatible RFPs. It aggregates procurement
opportunities from 180+ government procurement sources (California
state and local agencies, plus federal work in California from SAM.gov)
and uses source-aware semantic matching plus a per-RFP citation
breakdown to surface the highest-fit opportunities. See
[Key Features](docs/Key-Features.md) for the live product.

## Documentation

Start with [Home](docs/Home.md).

- [Frontend Architecture](docs/Frontend.md)
- [Backend Architecture](docs/Backend.md)
- [Architecture v2](docs/Architecture-v2.md) — largely shipped; remaining items inline
- [Key Features](docs/Key-Features.md)
- [Matching Algorithm v2](docs/Matching-Algorithm-v2.md) — the production matcher
- [Matching Values](docs/Matching-Values.md)
- [Matching Fine-Tuning](docs/Matching-Finetuning.md) — learning the matcher weights from user behavior (logging, Bayesian model, exploration slots)
- [Security & Optimization](docs/Security.md)
- [KPIs](docs/KPIs.md)
- [Retired Features](docs/Retired-Features.md)
- [TODO](docs/TODO.md)
- [Matching Algorithm v1 (historical)](docs/Matching-Algorithm.md) — retired
- [Example Test Profiles](docs/Example-Test-Profiles.md)

## Architecture

| Component | Technology | Deployment |
|-----------|-----------|------------|
| Frontend + API | Next.js 16 (App Router) | Vercel |
| Auth | bcrypt + JWT (HttpOnly cookies) | Vercel serverless |
| Database | Postgres + Drizzle (RDS, with `pgvector` + `pg_trgm`) | AWS us-east-1 |
| Object storage | S3 (`civitas-ai` bucket, SSE-S3 encrypted, versioned) | AWS us-east-1 |
| Email | Resend (transactional) | API |
| LLM | Provider-agnostic (Groq / OpenAI / Anthropic) via `civitas.config.json`; currently Anthropic Claude Haiku 4.5 | API |
| Embeddings | Voyage `voyage-3-large` (1024 dimensions), stored in `pgvector` | API |
| PDF enrichment (scraping) | Claude Haiku 4.5 (default) with prompt caching; Groq / OpenAI fallback via `LLM_PROVIDER` | API |
| KPI events | DynamoDB (`civitas-kpi-events`, `civitas-kpi-users`) | AWS us-east-1 |
| Scraping | Python: Playwright for portal UIs, `requests` for JSON APIs | AWS Lambda (container, non-root) |
| Scheduling | EventBridge | Nightly all-sites scrape (`civitas-scrape-all`); daily roundup Lambda `rate(1 hour)`. Live rules are managed in AWS and can differ from the checked-in template |
| CI | GitHub Actions (`.github/workflows/tests.yml`) | Python and frontend unit tests plus typecheck on every push and pull request |

## Project Structure

```
civitas/
├── front_end/              # Next.js app (frontend + API routes)
│   ├── src/app/            # Pages and API routes
│   ├── src/lib/            # Shared libraries (auth, matching, S3, extraction, email)
│   ├── src/db/             # Drizzle schema, migrations, queries
│   ├── src/proxy.ts        # Edge proxy: nonce-based CSP + rate limiting
│   ├── scripts/            # One-off tsx scripts (embedding, NAICS tagging, weight training, KPI funnel)
│   └── package.json
├── webscraping/            # RFP scraping system (files outside v2/ are retired v1)
│   └── v2/                 # Multi-source scraping pipeline
│       ├── scrapers/       # Cal eProcure, PlanetBids, BidSync, OpenGov, Bonfire, LA RAMP, SAM.gov, spec-driven, agentic
│       ├── pipeline/       # Normalize + enrich pipeline (SSRF-protected)
│       ├── orchestrator/   # CLI runner + site registry
│       ├── agents/         # Claude-driven portal discovery, investigation, onboarding
│       ├── deploy/         # Lambda, Dockerfile, EventBridge, CodeBuild
│       └── tests/          # Unit tests (no network)
├── infra/                  # DynamoDB KPI tables, daily-roundup Lambda
├── outreach/               # User-discovery scripts (contact scraping, cold email)
├── tests/                  # PDF parsing benchmark
├── docs/                   # Project documentation
├── civitas.config.json     # Operational settings (LLM, auth, rate limits, cache, upload, KPI, matching)
├── docker-compose.yml      # Local Postgres 16 with pgvector
└── .github/workflows/      # tests.yml (CI); scrape.yml and investigate.yml (manual only)
```

## Security

| Control | Implementation |
|---------|---------------|
| Authentication | JWT in HttpOnly/Secure/SameSite=Strict cookies (7-day expiry). Each token carries the user's `session_version`, so a password change, reset or "sign out everywhere" ends every other session |
| Account self-service | Change email (confirmed by link), download my data, delete account (files purged from S3, then rows removed) |
| Password hashing | bcrypt (12 rounds) |
| CSP | Nonce-based script-src (no `unsafe-inline` or `unsafe-eval`) |
| Rate limiting | Per-route sliding window: 5 req/15min on login and signup, 3/15min on password reset, 5/15min per IP and 3/15min per address on verification resend. The edge proxy also caps `/api/auth/*` at 10/min and `/api/profile/extract` at 5/min per IP |
| File uploads | Extension + magic byte validation (PDF, DOCX, DOC, TXT) |
| Input validation | Regex-validated RFP IDs, sanitized S3 keys |
| LLM safety | System/user message separation (prompt injection mitigation) |
| SSRF protection | URL validation blocks private IPs, metadata endpoints |
| S3 security | Encryption at rest (SSE-S3), versioning, public access blocked, ETag optimistic locking |
| Credentials | Default AWS credential provider chain (no hardcoded keys) |
| Container | Non-root user in Lambda Docker image |
| Email verification | Token-based via Resend; the account is created only after the link is clicked (24h expiry, resend supported). `SKIP_EMAIL_VERIFICATION=true` bypasses it. In dev without `RESEND_API_KEY` the email is logged to the console |
| Security logging | Structured JSON for all auth events |
| Security headers | HSTS, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, Permissions-Policy, X-Permitted-Cross-Domain-Policies |

## Scraping Coverage

About 190 registered sources (`python -m webscraping.v2.orchestrator.runner --list`, December 2026). The OpenGov, Bonfire and spec-driven registries also read from S3 at startup, so the count changes without a code deploy.

- **Cal eProcure** (1) — California state-level procurement; full pipeline including inline PDF download and LLM-extracted requirements
- **PlanetBids** (41 agencies) — cities and counties including San Diego, Sacramento, Fresno, Anaheim, Riverside; market intel (prospective bidders / bid results / awards) via shared cross-portal vendor login; public documents only (the Documents-tab download runs only for agencies flagged `vendor_registered`, and none are today)
- **BidSync / Periscope** (15 agencies) — counties and special districts, scraped through one statewide search (`bidsync_all_ca`); search-result metadata only (detail pages require login)
- **OpenGov Procurement** (9 agencies in code, 111 registered in S3 as of 2026-12-21 by the onboarding pipeline) — direct JSON API at `api.procurement.opengov.com`, including public PDF attachments
- **Bonfire** (16 agencies in code) — airports, transit, water districts, counties, cities and school districts; unauthenticated JSON API on each `bonfirehub.com` portal
- **LA RAMP** (1) — City of Los Angeles open-data feed of RAMP bids, which also carries LA County, LADWP and LAUSD postings; no descriptions or documents
- **SAM.gov** (1) — federal opportunities with place of performance in California, via the Opportunities Public API v2 (needs `SAM_GOV_API_KEY`)
- **Spec-driven** — portals onboarded by the investigation agent and stored as JSON specs in S3 (`scrapes/v2/spec_sites/`)
- **Agentic** (SF City) — disabled in the registry; LA City is now covered by LA RAMP

See [webscraping/v2/README.md](webscraping/v2/README.md) for the scraping system and [webscraping/v2/COVERAGE.md](webscraping/v2/COVERAGE.md) for the per-source field matrix.

## Local Development

### Frontend

```bash
docker compose up -d postgres   # from the repo root
cd front_end
cp .env.example .env.local      # then fill in values
npm install
npm run db:migrate
npm run dev                     # http://localhost:3000
npm test                        # unit tests; npm run typecheck for tsc
```

Environment variables needed in `front_end/.env.local`:
- `DATABASE_URL` (Postgres connection string; matches the docker-compose service for local dev)
- `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, `AWS_S3_BUCKET`
- `GROQ_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` (whichever providers are enabled in `civitas.config.json`)
- `VOYAGE_API_KEY` (embeddings for semantic matching)
- `JWT_SECRET` (min 32 chars)
- `RESEND_API_KEY`, `CIVITAS_FROM_EMAIL` (e.g. `Civitas <register@civitas-ai.net>`) for transactional email

The database runs locally via `docker compose up -d postgres`; see [front_end/src/db/README.md](front_end/src/db/README.md) for migration commands.

In development (`NODE_ENV=development`):
- Email helpers log to console when `RESEND_API_KEY` or `CIVITAS_FROM_EMAIL` is unset
- Password reset URLs are logged to console
- Cookies use `Secure=false` for localhost

### Email Setup (Resend)

```bash
# 1. Add your domain (e.g. civitas-ai.net) to the Resend dashboard and verify DNS.
# 2. Set env vars
RESEND_API_KEY=re_...
CIVITAS_FROM_EMAIL="Civitas <register@civitas-ai.net>"
```

### Scraping

```bash
pip install -r webscraping/v2/requirements.txt
playwright install chromium

# Run a specific site
python -m webscraping.v2.orchestrator.runner --site planetbids_san_diego --skip-upload

# List all sites
python -m webscraping.v2.orchestrator.runner --list

# Unit tests (no network); install webscraping/v2/requirements-dev.txt first
python -m pytest webscraping/v2/tests/test_unit.py -v
```

## Deployment

- **Frontend**: Push to `main` triggers Vercel deployment
- **Scraping**: `aws codebuild start-build --project-name civitas-scraper-build --source-version main` rebuilds the Lambda container
- **Schedule**: EventBridge rule `civitas-scrape-all` triggers the Lambda with `{"mode":"all"}` nightly at 06:00 UTC (`cron(0 6 * * ? *)`: 11 PM PDT, 10 PM PST); `civitas-scrape-la-ramp` refreshes LA RAMP at 14:00 UTC. Both were confirmed enabled on 2026-12-21. These rules are managed in AWS, not in the repo: the checked-in SAM template (`webscraping/v2/deploy/template.yaml`) only declares a Cal eProcure rule (default `rate(48 hours)`) and a daily exploration / onboarding rule at `cron(0 13 * * ? *)`, so check EventBridge for what is live. The daily-roundup Lambda runs on `rate(1 hour)` so it can fire at each user's local 7am. See [infra/notifications/](infra/notifications/).
