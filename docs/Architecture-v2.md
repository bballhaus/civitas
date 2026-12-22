# Civitas Architecture v2 — Detailed Spec

Companion to [Matching-Values.md](Matching-Values.md) and [webscraping/v2/COVERAGE.md](../webscraping/v2/COVERAGE.md).

> **Status (2026-12-21): built, with several departures from this design.**
> This document is the v2 design spec. The design rationale is kept as
> written; wherever the code went a different way, an **As built** note
> next to the passage says what exists instead and where. When the spec
> and the code disagree, the code wins.
>
> Built as designed: the Postgres schema (§ 4), the onboarding wizard
> (§ 5), the claims-based evidence pipeline (§ 6), PII redaction (§ 7),
> the prime and sub tracks, and the v2 pages (`/onboarding`,
> `/profile/v2`, `/contracts`, `/matches`, `/matches/[rfpId]`,
> `/tracker`). The old `/dashboard` list redirects to `/matches` (see
> [Retired Features](Retired-Features.md)).
>
> Built differently:
>
> - **Matching (§ 9).** Capability is scored from NAICS codes and a curated
>   substitutes matrix. Specialty is scored from the Voyage embeddings
>   (§ 8), without the per-source confidence. The production matcher is described in
>   [Matching-Algorithm-v2.md](Matching-Algorithm-v2.md).
> - **Incumbent state machine (§ 10).** Only the text-extraction path
>   is implemented. The award-history paths are stubbed.
> - **Vendor index.** The webscraping post-process that would produce
>   `vendors/index.json` was never built, so the `vendors` table is
>   empty and `vendor_fingerprint` columns are never populated.
> - **API (§ 11).** No per-step onboarding route and no
>   `PATCH /api/match/{rfp_id}`; status and feedback go through
>   `PATCH /api/user/rfp-status`.
>
> Added since the spec was written (all reflected in § 4): the
> `pending_users` table, the `rfp_tasks` table for the bidding
> tracker, the `cached_*` live-match cache on `match_state`, key-date
> columns and `scope_summary` / `naics_critiqued_at` on `rfp_cache`,
> NAICS codes and daily-roundup settings on `profiles`, and the match
> learning log (`match_impressions`, `match_outcomes`,
> `match_weight_posteriors`; see
> [Matching-Finetuning.md](Matching-Finetuning.md)). New sources since
> then: OpenGov, Bonfire, SAM.gov and LA RAMP (§ 2).
>
> Still open: the vendor fingerprint post-process, the award-history
> incumbent paths, PlanetBids documents (PlanetBids RFPs are scraped
> but hidden from users for now), and BidSync detail pages. See
> [TODO.md](TODO.md).

---

## 1. Principles

1. **Profile is the source of truth.** Documents are evidence supporting profile claims, not the source of profile data. User edits never get overwritten by re-extraction.
2. **Onboarding-first, evidence-second.** Every user fills the matching-critical fields directly via a guided interview. Documents backfill provenance and add detail.
3. **Every claim has provenance.** Every extracted fact stores a snippet, a confidence score, and a doc reference. The profile UI can show "Cloud Services — only evidenced by contract X. Remove?"
4. **Hard signals are typed, soft signals are scored.** License class is binary, not partial credit. Set-aside lockouts disqualify. Specialty matching is semantic.
5. **Match results carry citations.** Each scoring category cites the source phrase from the RFP and the source profile claim. Addresses the "why is this a fit" gap from the discovery interviews.
6. **Two output tracks per RFP**: `prime_match` and `sub_match`. Prime gate failure routes to sub track instead of disqualifying.
7. **Empty fields are unknown, not zero.** A missing requirement on an RFP means the source doesn't expose that data — not that the requirement is absent. The matcher must distinguish "we know this is open" from "we don't know."

---

## 2. Source heterogeneity (read this first)

The authoritative coverage spec is [webscraping/v2/COVERAGE.md](../webscraping/v2/COVERAGE.md). This section summarizes the implications for matching.

RFPs from different sources have radically different completeness, and matching must account for that.

| Source | Sites | PDF requirements | Description | Market intel | Incumbent signal |
|---|---|:-:|:-:|:-:|:-:|
| **Cal eProcure** | 1 (state) | ✓ rich (LLM-extracted) | ✓ full + PDF rollup | ✗ source has no tabs | ✓ `incumbent_vendor` LLM-extracted (live) |
| **PlanetBids** | 41 portals | ✗ gated behind per-bid Prospective Bidder registration (some requirements inferred from the description) | ✓ from detail page | ✓ rich (`prospective_bidders`, `bid_results`, `award`) | ◐ only if the description names one; award-history path not built (§ 10) |
| **BidSync / Periscope** | 15 agencies | ✗ login required | ✗ login required | ✗ none | ✗ none |
| **OpenGov** | 9 code seeds + S3 dynamic registry | ✓ attachments from the detail API | ✓ | ✗ none | ✓ when the text names one |
| **Bonfire** | 16 portals + S3 dynamic registry | ✗ description-only LLM enrichment | ✓ | ✗ none | ◐ only if the description names one |
| **SAM.gov** (federal, CA place of performance) | 1 | ✓ `resourceLinks` attachments | ✓ | award object with `--include-awarded` | ✓ when the text names one |
| **LA RAMP** (City of LA open dataset) | 1 | ✗ not scraped | ✗ title, agency, category and dates only | ✗ none | ✗ none |
| **Agentic** (SF City) | 1, disabled | n/a | n/a | n/a | n/a |

> **As built (2026-12-21).** The original table listed only Cal
> eProcure, PlanetBids, BidSync and two agentic sites. OpenGov,
> Bonfire, SAM.gov and LA RAMP were added later. LA City moved to RAMP
> and is covered by `la_ramp`; the SF City agentic entry is disabled
> in the registry because its URL returns 404. Counts and per-field
> detail come from [COVERAGE.md](../webscraping/v2/COVERAGE.md) and
> `SITE_REGISTRY` in
> [runner.py](../webscraping/v2/orchestrator/runner.py); check there
> for current numbers.
>
> PlanetBids RFPs are still scraped and written to `rfp_cache`, but
> every user-facing read path filters them out
> ([rfp-source-visibility.ts](../front_end/src/lib/rfp-source-visibility.ts))
> until the document-access question is settled. See
> [PLANETBIDS_VENDOR_PLAN.md](../webscraping/v2/PLANETBIDS_VENDOR_PLAN.md).

### Consequences for the matcher

1. **Hard gates fire only on non-empty data.** A PlanetBids RFP with `licenses_required: []` does not mean the RFP has no license requirement — the PDFs are gated. Empty must be treated as unknown.
2. **Incumbent signal is source-routed, not unified.** Different sources surface incumbency through different fields. See § 10 for the state machine.
3. **Embedding quality varies by source.** BidSync gives us only the title; Cal eProcure gives title + description + attachment text. Semantic-only matches on thin sources should carry lower confidence. *As built: the Specialty scorer uses embeddings without a per-source confidence (§ 9.4). The same concern shows up as NAICS tag quality: thin sources get their NAICS codes from an LLM reading the title and description.*
4. **Match output must include `data_quality`.** UI surfaces "limited data" vs. "full requirements available" so users know how to weight the score.
5. **License-class hard gate is currently a Cal-eProcure-only mechanism.** Until PlanetBids documents are unblocked, license requirements on PlanetBids events are unknown — bonus signals at best, never disqualifiers. *As built: the gate fires for any source whose RFP carries `licenses_required` (Cal eProcure, OpenGov, SAM.gov, and description-derived requirements elsewhere). It is not tied to a source id.*

### Active blockers tracked in COVERAGE.md

- PlanetBids document gating. Per-agency vendor registration turned out not to be enough: each bid needs its own Prospective Bidder registration, which is a public disclosure. Product decision, not engineering.
- BidSync detail-page login (vendor account or skip in favor of agency-direct sources)
- SF City agentic scraper (disabled; listing URL is 404). The LA half of this blocker is resolved by the `la_ramp` scraper.
- Vendor fingerprint dedup post-process (not built)

---

## 3. Storage architecture

**Postgres on RDS with `pgvector` extension.** Replaces the current S3-as-database pattern.

- Profile, contracts, claims, match state → Postgres
- Raw uploaded files → S3 (unchanged: `uploads/{user_id}/{contract_id}/...`)
- Scraped RFPs → still S3 manifests (no change to webscraping pipeline); new `rfp_cache` table is a denormalized read cache for matching, refreshed from manifests
- Vendor index (cross-event dedup) → S3 manifest at `scrapes/v2/vendors/index.json` (produced by webscraping post-process), mirrored into `vendors` table for join queries

> **As built.** The first three bullets hold. Two additions and one gap:
>
> - `rfp_cache` is refreshed at scrape time, not on read. The scrape
>   runner POSTs to `/api/cron/sync-rfp-cache` after each batch, which
>   upserts rows, rebuilds `rfp_bidders`, tags NAICS codes, embeds new
>   rows and rescores them for every user
>   ([rfp-cache-populator.ts](../front_end/src/lib/rfp-cache-populator.ts)).
> - Generated proposals and plans of execution are stored in the
>   `generated_documents` table. Documents written before that change
>   are still read from the old S3 user-data JSON as a fallback.
> - The vendor index post-process does not exist. Nothing writes
>   `scrapes/v2/vendors/index.json`, nothing writes the `vendors`
>   table, and `vendor_fingerprint` is null everywhere.
> - KPI events live in DynamoDB, outside this schema. See
>   [KPIs.md](KPIs.md).

**Why Postgres over DynamoDB**: relational shape (profile → contracts → claims, RFP → bidders), pgvector for embeddings in the same DB, full-text search for RFP descriptions, ACID for atomic claim acceptance, cleaner schema migrations, ~$15/mo on `db.t4g.micro`.

---

## 4. Postgres schema

This section mirrors
[front_end/src/db/schema.ts](../front_end/src/db/schema.ts) and the
generated migrations in `front_end/src/db/migrations/` (`0000` through
`0015`), checked on 2026-12-21. The SQL below is a readable rendering,
not the literal migration text. To change the schema, edit `schema.ts`
and run `npm run db:generate`; then update this section.

Three things live outside the generated migrations, in
[migrate.ts](../front_end/src/db/migrate.ts): the `CREATE EXTENSION`
statements and the two trigram indexes (Drizzle does not generate
`gin_trgm_ops`).

Columns and tables that were not in the original design are marked
`-- added`. Tables that exist but are not yet used are marked in their
header comment.

| Migration | What it added |
|---|---|
| `0000` | The fifteen original tables |
| `0001` | `pending_users` |
| `0002` | `profiles.last_dashboard_viewed_at` |
| `0003` | `work_areas.radius_miles` |
| `0004` | `profiles.daily_roundup_*`, `match_state.viewed_at` |
| `0005` | `rfp_tasks`, `match_state.status_changed_at` |
| `0006` | `profiles.prime_vs_sub` and `gov_experience` become `text[]` |
| `0007` | `profiles.naics_codes` |
| `0008` | `match_state` live cache columns, `profiles.match_scores_pending_since` |
| `0009` | `rfp_cache.scope_summary` |
| `0010` | `rfp_cache` key-date columns |
| `0011` | `rfp_cache.naics_critiqued_at` |
| `0012` | `match_impressions`, `match_outcomes` |
| `0013` | `match_weight_posteriors`, `match_impressions.visit_id` |
| `0014` | `account_tokens`, `users.session_version` |
| `0015` | `users.deletion_requested_at` |

```sql
-- Created by src/db/migrate.ts before migrations run.
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ---------------------------------------------------------------
-- Users & auth
-- ---------------------------------------------------------------

CREATE TABLE users (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    username        TEXT UNIQUE NOT NULL,
    email           TEXT UNIQUE NOT NULL,
    email_verified  BOOLEAN NOT NULL DEFAULT false,
    password_hash   TEXT NOT NULL,
    session_version INTEGER NOT NULL DEFAULT 0,  -- added (0014): bumped to sign the user out everywhere; a JWT with an older version is rejected
    deletion_requested_at TIMESTAMPTZ,           -- added (0015): set when the user deletes the account; the row stays until its S3 files are purged
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- added (0014). Single-use, expiring tokens emailed to an existing user:
-- password reset links and email-change confirmations. Only the SHA-256
-- of the token is stored.
CREATE TABLE account_tokens (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    purpose     TEXT NOT NULL,          -- 'password_reset' | 'email_change'
    token_hash  TEXT UNIQUE NOT NULL,
    new_email   TEXT,                   -- email_change only: the address being confirmed
    expires_at  TIMESTAMPTZ NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_account_tokens_user_purpose ON account_tokens(user_id, purpose);

-- added (0001). Signup attempts that have not clicked the verification
-- link. On verify, the row is promoted into users in a transaction and
-- deleted. A resend sends the same token again and extends expires_at.
CREATE TABLE pending_users (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    username           TEXT UNIQUE NOT NULL,
    email              TEXT UNIQUE NOT NULL,
    password_hash      TEXT NOT NULL,
    verification_token TEXT UNIQUE NOT NULL,
    expires_at         TIMESTAMPTZ NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_pending_users_token ON pending_users(verification_token);

-- ---------------------------------------------------------------
-- Profile (1:1 with users)
-- ---------------------------------------------------------------

CREATE TABLE profiles (
    user_id              UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    company_name         TEXT,
    year_founded         INT,
    employee_band        TEXT,    -- '1' | '2-10' | '11-50' | '51-200' | '201-1000' | '1000+'
    website              TEXT,
    -- preferences
    scope_min_usd        BIGINT,
    scope_max_usd        BIGINT,
    duration_pref        TEXT,    -- 'short' | 'any' | 'retention_ok'
    complexity_pref      TEXT,    -- 'simple_only' | 'any' | 'any_with_subs'
    prime_vs_sub         TEXT[],  -- changed (0006): multi-select of 'prime' | 'sub'
    gov_experience       TEXT[],  -- changed (0006): multi-select of 'none' | 'local' | 'state' | 'federal'; empty = not answered
    naics_codes          TEXT[],  -- added (0007): 6-digit codes; picked, title-matched or LLM-inferred (lib/profile-naics.ts)
    -- vendor identity (never populated; the vendor index does not exist yet)
    vendor_fingerprint   TEXT,
    vendor_resolved_at   TIMESTAMPTZ,
    -- meta
    completeness_score   REAL DEFAULT 0,
    onboarded_at         TIMESTAMPTZ,
    embedding_updated_at TIMESTAMPTZ,
    last_dashboard_viewed_at    TIMESTAMPTZ,              -- added (0002)
    daily_roundup_enabled       BOOLEAN NOT NULL DEFAULT false,  -- added (0004)
    daily_roundup_timezone      TEXT,                     -- added (0004): IANA zone from the browser
    daily_roundup_last_sent_at  TIMESTAMPTZ,              -- added (0004): cron dedupe
    match_scores_pending_since  TIMESTAMPTZ,              -- added (0008): set on any profile change, cleared after rescore
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_profiles_vendor_fingerprint ON profiles(vendor_fingerprint);

-- ---------------------------------------------------------------
-- Specialties (the bread and butter — primary match dimension)
-- ---------------------------------------------------------------

CREATE TABLE specialties (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    value        TEXT NOT NULL,
    canonical_id TEXT,                    -- mapped to capability taxonomy if found
    weight       TEXT NOT NULL DEFAULT 'primary',  -- 'primary' | 'secondary'
    embedding    vector(1024),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_specialties_user_value UNIQUE (user_id, value)
);

CREATE INDEX idx_specialties_user      ON specialties(user_id);
CREATE INDEX idx_specialties_embedding ON specialties USING hnsw (embedding vector_cosine_ops);

-- ---------------------------------------------------------------
-- Capabilities (broader than specialties — what they CAN do)
-- ---------------------------------------------------------------

CREATE TABLE capabilities (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    value        TEXT NOT NULL,
    canonical_id TEXT,
    embedding    vector(1024),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_capabilities_user_value UNIQUE (user_id, value)
);

CREATE INDEX idx_capabilities_user      ON capabilities(user_id);
CREATE INDEX idx_capabilities_embedding ON capabilities USING hnsw (embedding vector_cosine_ops);

-- ---------------------------------------------------------------
-- Licenses (typed, NOT free-text — this is what enables binary matching)
-- ---------------------------------------------------------------

CREATE TABLE licenses (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    license_class  TEXT NOT NULL,    -- 'A', 'B', 'C-12', 'C-36', 'PE', 'DIR', 'PEST_CONTROL', etc.
    license_number TEXT,
    expires_on     DATE,
    verified       BOOLEAN NOT NULL DEFAULT false,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_licenses_user ON licenses(user_id);

-- ---------------------------------------------------------------
-- Certifications (hard vs soft is now a column, not separate maps).
-- As built, kind only controls how the profile page groups them; the
-- matcher treats any held certification the same (lib/certifications.ts).
-- ---------------------------------------------------------------

CREATE TABLE certifications (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    canonical_id TEXT NOT NULL,           -- 'dvbe' | 'fedramp' | 'iso_9001' | ...
    display_name TEXT NOT NULL,
    kind         TEXT NOT NULL,           -- 'hard' | 'soft'
    expires_on   DATE,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_certifications_user_canonical UNIQUE (user_id, canonical_id)
);

CREATE INDEX idx_certifications_user_kind ON certifications(user_id, kind);

-- ---------------------------------------------------------------
-- Work areas (with hard flag)
-- ---------------------------------------------------------------

CREATE TABLE work_areas (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind         TEXT NOT NULL,    -- 'city' | 'county' | 'metro' | 'state'
    name         TEXT NOT NULL,
    is_hard      BOOLEAN NOT NULL DEFAULT false,  -- "won't travel outside this"
    radius_miles INT,              -- added (0003): only meaningful when is_hard; null = no radius asserted
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_work_areas_user_kind_name UNIQUE (user_id, kind, name)
);

CREATE INDEX idx_work_areas_user ON work_areas(user_id);

-- ---------------------------------------------------------------
-- Agency relationships (strength + role + recency)
-- Designed to auto-populate from the vendor fingerprint. As built, rows
-- come only from the user (onboarding, profile page) and accepted claims.
-- ---------------------------------------------------------------

CREATE TABLE agency_relationships (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    agency_canonical  TEXT NOT NULL,    -- normalized: 'caltrans', 'dgs', 'lausd'
    agency_display    TEXT NOT NULL,
    role              TEXT NOT NULL,    -- 'prime' | 'sub'
    contract_count    INT NOT NULL DEFAULT 1,
    last_contract_at  DATE,
    strength          SMALLINT NOT NULL DEFAULT 1,  -- 1-5
    source            TEXT NOT NULL DEFAULT 'user', -- 'user' | 'vendor_fingerprint' | 'extraction'
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_agency_relationships_user_agency_role UNIQUE (user_id, agency_canonical, role)
);

CREATE INDEX idx_agency_relationships_user ON agency_relationships(user_id);

-- ---------------------------------------------------------------
-- Contracts (uploaded documents — evidence, not authority)
-- ---------------------------------------------------------------

CREATE TABLE contracts (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    document_type       TEXT NOT NULL,    -- see § 6.1
    contract_status     TEXT,             -- 'won' | 'lost' | 'in_progress' | 'unknown'; see § 6.1
    s3_key              TEXT NOT NULL,
    original_filename   TEXT NOT NULL,
    title               TEXT,
    -- extracted basics (optional; specific to document_type)
    issuing_agency      TEXT,
    contract_value_usd  BIGINT,
    duration_text       TEXT,
    role                TEXT,             -- 'prime' | 'sub'
    award_date          DATE,
    start_date          DATE,
    end_date            DATE,
    -- diagnostic
    raw_extraction      JSONB,
    extracted_by_model  TEXT,
    extracted_at        TIMESTAMPTZ,
    extracted_text      TEXT,             -- redacted text; also the style reference for proposal generation
    text_truncated      BOOLEAN NOT NULL DEFAULT false,
    -- redaction log
    pii_redacted_count  INT DEFAULT 0,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_contracts_user ON contracts(user_id);

-- ---------------------------------------------------------------
-- Claims (every fact extracted, with provenance and review status)
-- ---------------------------------------------------------------

CREATE TABLE claims (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    contract_id UUID REFERENCES contracts(id) ON DELETE CASCADE,
    field_path  TEXT NOT NULL,     -- 'specialties.value' | 'licenses.class' | ...
    value       TEXT NOT NULL,
    snippet     TEXT,              -- text from the doc that justifies this claim
    confidence  REAL,              -- 0-1, after the source-type multiplier (§ 6.4)
    status      TEXT NOT NULL DEFAULT 'pending',  -- 'pending' | 'accepted' | 'rejected'
    decided_at  TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_claims_user_status ON claims(user_id, status);
CREATE INDEX idx_claims_contract    ON claims(contract_id);

-- ---------------------------------------------------------------
-- Match state per (user, RFP)
-- Holds three things: the bidding-tracker status, a snapshot of the
-- score at the moment the user rated the match, and the live score cache.
-- ---------------------------------------------------------------

CREATE TABLE match_state (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    rfp_id              TEXT NOT NULL,
    -- Bidding-tracker pipeline. null = not in the tracker.
    status              TEXT,             -- 'saved' | 'in_progress' | 'bid_submitted' | 'won' | 'lost' | 'no_bid'
    -- Feedback snapshot: the score the user saw when they rated good/bad.
    -- Written only by setMatchFeedback; the rescore job must not touch these.
    match_score         REAL,
    match_tier          TEXT,
    win_probability     REAL,
    incumbent_state     TEXT,             -- 'likely' | 'open_field' | 'unknown'
    feedback_rating     TEXT,             -- 'good' | 'bad'
    feedback_reason     TEXT,
    feedback_at         TIMESTAMPTZ,
    status_changed_at   TIMESTAMPTZ,      -- added (0005): last status transition
    viewed_at           TIMESTAMPTZ,      -- added (0004): first open of the detail page; set once
    -- added (0008). Live match cache, written only by lib/match-rescore.ts.
    -- null = not yet scored; callers fall back to live matchV2().
    cached_score            REAL,
    cached_tier             TEXT,
    cached_win_probability  REAL,
    cached_incumbent_state  TEXT,
    match_data              JSONB,        -- full MatchResult (lib/matching-v2.ts)
    scored_at               TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_match_state_user_rfp UNIQUE (user_id, rfp_id)
);

CREATE INDEX idx_match_state_user_status       ON match_state(user_id, status);
CREATE INDEX idx_match_state_user_viewed       ON match_state(user_id, viewed_at);
CREATE INDEX idx_match_state_user_cached_score ON match_state(user_id, cached_score);

-- ---------------------------------------------------------------
-- added (0012, 0013). Match learning log. Append-only; written by
-- lib/match-learning-log.ts. Impressions hold the features (the scores
-- the user was shown), outcomes hold the labels (what they then did).
-- Details in Matching-Finetuning.md § 3.0.
-- ---------------------------------------------------------------

CREATE TABLE match_impressions (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    rfp_id           TEXT NOT NULL,
    rfp_source       TEXT NOT NULL,
    rfp_deadline     TIMESTAMPTZ,          -- copied from rfp_cache so "expired" can be derived later
    shown_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    surface          TEXT NOT NULL,        -- 'matches' | 'matches_sub' | 'detail' | 'detail_sub'
    position         INT,                  -- 1 = top of the list; null on detail surfaces
    score_total      REAL NOT NULL,        -- 0-100, as displayed
    tier             TEXT NOT NULL,
    -- Category scores, 0..1. null = unknown (dropped from the average). Never coerce to 0.
    score_capability REAL,
    score_specialty  REAL,
    score_scope      REAL,
    score_complexity REAL,
    score_agency     REAL,
    score_location   REAL,
    score_duration   REAL,
    soft_bonus       REAL NOT NULL,        -- added after the weighted average
    gates_passed     BOOLEAN NOT NULL,     -- false → score_total is 0
    sub_score        REAL NOT NULL,
    weights_version  TEXT NOT NULL,
    model_version    TEXT NOT NULL,
    is_exploration   BOOLEAN NOT NULL DEFAULT false,
    data_quality     TEXT NOT NULL,
    visit_id         UUID                  -- added (0013): one list visit under one filter set; null on detail and older rows
);

CREATE INDEX idx_match_impressions_user_rfp ON match_impressions(user_id, rfp_id, shown_at);
CREATE INDEX idx_match_impressions_shown_at ON match_impressions(shown_at);

CREATE TABLE match_outcomes (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    impression_id UUID REFERENCES match_impressions(id) ON DELETE SET NULL,  -- null when no impression was logged
    user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    rfp_id        TEXT NOT NULL,
    outcome       TEXT NOT NULL,   -- 'saved' | 'in_progress' | 'applied' | 'won' | 'lost' | 'no_bid' |
                                   -- 'status_cleared' | 'thumbs_up' | 'thumbs_down' | 'feedback_removed'
    outcome_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    reason        TEXT
);

CREATE INDEX idx_match_outcomes_impression ON match_outcomes(impression_id);
CREATE INDEX idx_match_outcomes_user_rfp   ON match_outcomes(user_id, rfp_id);

-- Snapshots of what the choice model learned about the matcher weights
-- (lib/match-weight-model.ts). Insert-only. The newest row drives the
-- exploration slot only; displayed scores still use WEIGHTS in matching-v2.ts.
CREATE TABLE match_weight_posteriors (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    trained_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    model_version TEXT NOT NULL,
    mean          JSONB NOT NULL,    -- number[]
    covariance    JSONB NOT NULL,    -- number[][]
    weights       JSONB NOT NULL,    -- { category: weight }
    choice_count  INT NOT NULL,
    user_count    INT NOT NULL
);

-- ---------------------------------------------------------------
-- added (0005). RFP tasks: per (user, RFP) checklist for the bidding
-- tracker. A default template is seeded (is_custom = false) the first
-- time an RFP is saved; users can add, edit and delete items.
-- ---------------------------------------------------------------

CREATE TABLE rfp_tasks (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    rfp_id       TEXT NOT NULL,
    label        TEXT NOT NULL,
    due_date     DATE,
    completed_at TIMESTAMPTZ,
    sort_order   INT NOT NULL DEFAULT 0,
    is_custom    BOOLEAN NOT NULL DEFAULT true,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_rfp_tasks_user_rfp ON rfp_tasks(user_id, rfp_id);

-- ---------------------------------------------------------------
-- Generated documents (POE, proposals). One row per (user, rfp, kind);
-- saving replaces the previous row (lib/generated-docs.ts).
-- ---------------------------------------------------------------

CREATE TABLE generated_documents (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    rfp_id       TEXT NOT NULL,
    kind         TEXT NOT NULL,    -- 'plan_of_execution' | 'proposal'
    content      TEXT NOT NULL,
    generated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_generated_user_rfp ON generated_documents(user_id, rfp_id);

-- ---------------------------------------------------------------
-- RFP cache (denormalized read view of v2 manifests for matching)
-- All fields are nullable / empty-able. Empty = unknown, not zero.
-- Which source fills which field: webscraping/v2/COVERAGE.md.
-- ---------------------------------------------------------------

CREATE TABLE rfp_cache (
    id                       TEXT PRIMARY KEY,      -- scraped event id
    source_id                TEXT NOT NULL,         -- 'caleprocure' | 'planetbids_san_diego' | 'sam_gov_ca' | ...
    title                    TEXT NOT NULL,
    description              TEXT,
    scope_summary            TEXT,     -- added (0009): one-sentence LLM scope from the NAICS tagger
    agency                   TEXT,
    location                 TEXT,
    deadline                 TIMESTAMPTZ,
    estimated_value_usd      BIGINT,

    -- LLM-extracted from attachments, or from the description when it is long enough
    capabilities             TEXT[],
    naics_codes              TEXT[],   -- first entry is treated as the primary code
    certifications_required  TEXT[],   -- programs/status certs (DBE, MBE, DIR)
    licenses_required        TEXT[],   -- trade licenses (CSLB Class A, C-10, PE)
    set_aside_lockout        TEXT[],
    deliverables             TEXT[],
    requires_past_gov_exp    BOOLEAN,
    incumbent_vendor         TEXT,
    incumbent_contract_end   DATE,

    -- added (0010). Key dates from attachments. Distinct from deadline,
    -- which is the listing-level proposal due date.
    qa_deadline              TIMESTAMPTZ,
    qa_response_date         DATE,
    prebid_meeting_at        TIMESTAMPTZ,
    site_visit_at            TIMESTAMPTZ,
    award_date               DATE,
    contract_start           DATE,
    contract_end             DATE,
    key_dates_sources        JSONB,    -- per-date {value, snippet} provenance

    -- Market intel (PlanetBids today; empty for most other sources)
    prospective_bidder_count INT,
    bid_count                INT,
    bid_amounts_cents        BIGINT[], -- distribution; useful for pricing fit
    winning_bid_cents        BIGINT,
    winning_vendor_fingerprint TEXT,   -- never populated; no vendor index yet

    -- Semantic embedding (read by the matcher's Specialty scorer)
    embedding                vector(1024),

    naics_critiqued_at       TIMESTAMPTZ,  -- added (0011): when the Sonnet critic last audited the NAICS tags

    -- Raw payload from manifest. Also the only home for fields with no
    -- column, e.g. clearances_required, contract_duration, attachment_rollup.
    raw                      JSONB,
    refreshed_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_rfp_cache_embedding         ON rfp_cache USING hnsw (embedding vector_cosine_ops);
CREATE INDEX idx_rfp_cache_deadline          ON rfp_cache(deadline);
CREATE INDEX idx_rfp_cache_agency            ON rfp_cache(agency);
CREATE INDEX idx_rfp_cache_source            ON rfp_cache(source_id);
CREATE INDEX idx_rfp_cache_winning_vendor    ON rfp_cache(winning_vendor_fingerprint);

-- ---------------------------------------------------------------
-- RFP bidders (normalized fan-out of prospective_bidders + bid_results)
-- Designed for vendor history queries, agency_relationships
-- auto-populate and "you've competed against" signals. As built, the
-- cache sync writes these rows, but nothing reads them yet and
-- vendor_fingerprint is always null.
-- ---------------------------------------------------------------

CREATE TABLE rfp_bidders (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    rfp_id              TEXT NOT NULL REFERENCES rfp_cache(id) ON DELETE CASCADE,
    vendor_fingerprint  TEXT,           -- nullable until vendor index resolves
    vendor_name         TEXT NOT NULL,  -- always present; fingerprint is post-hoc
    role                TEXT NOT NULL,  -- 'prospective' | 'bidder' | 'winner'
    bid_amount_cents    BIGINT,
    responsive          BOOLEAN,
    classification      TEXT,           -- PlanetBids: 'Bidder' | 'Subcontractor' | 'Plan Room'
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_rfp_bidders_rfp         ON rfp_bidders(rfp_id);
CREATE INDEX idx_rfp_bidders_fingerprint ON rfp_bidders(vendor_fingerprint);
-- Created by src/db/migrate.ts, not by a generated migration:
CREATE INDEX idx_rfp_bidders_vendor_name_trgm ON rfp_bidders USING gin (vendor_name gin_trgm_ops);

-- ---------------------------------------------------------------
-- Vendors (mirrors webscraping vendor index for join queries)
-- The table exists but nothing writes to it: the vendor index
-- post-process was never built. /api/profile/vendor/resolve queries
-- it and returns no candidates.
-- ---------------------------------------------------------------

CREATE TABLE vendors (
    fingerprint    TEXT PRIMARY KEY,
    name           TEXT NOT NULL,
    state          TEXT,
    city           TEXT,
    certifications TEXT[],
    first_seen_at  TIMESTAMPTZ,
    last_seen_at   TIMESTAMPTZ,
    bid_count      INT DEFAULT 0,
    win_count      INT DEFAULT 0,
    refreshed_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Created by src/db/migrate.ts, not by a generated migration:
CREATE INDEX idx_vendors_name_trgm ON vendors USING gin (name gin_trgm_ops);
```

---

## 5. Onboarding flow

Nine screens, ~7 minutes total. Each step persists immediately; user can leave and return. Skip enabled on every step except identity.

> **As built: ten screens.** A NAICS step was added after Capabilities,
> and the last screen is a Review. The order in
> [onboarding-data.ts](../front_end/src/lib/onboarding-data.ts) is
> Identity, Specialties, Capabilities, NAICS, Licenses, Certifications,
> Geography, Scope, Capacity, Review. The NAICS step is optional and
> writes `profiles.naics_codes`; codes are also derived from specialty
> and capability text ([profile-naics.ts](../front_end/src/lib/profile-naics.ts)).
> There is no per-step endpoint. Each screen saves through the
> ordinary profile routes (`PATCH /api/profile`,
> `POST /api/profile/specialties`, and so on), and
> `/api/onboarding/state` handles resume (GET) and completion (POST).
> The table below is the original nine-screen design.

| # | Screen | Writes to |
|---|---|---|
| 1 | Identity | `profiles.{company_name, year_founded, employee_band, website}` |
| 2 | Specialties (primary) | `specialties` (weight=primary) — 2–3 picks |
| 3 | Capabilities (broader) | `capabilities` — multi-select |
| 4 | Licenses | `licenses` — typed by class |
| 5 | Certifications (hard + soft, two columns) | `certifications` |
| 6 | Geography | `work_areas` with hard flag |
| 7 | Scope & duration | `profiles.{scope_min_usd, scope_max_usd, duration_pref, complexity_pref}` |
| 8 | Capacity & history | `profiles.{prime_vs_sub, gov_experience}` + `agency_relationships` seeds |
| 9 | Done | `profiles.onboarded_at` |

After onboarding, `embedding_updated_at` triggers a background job to embed all specialties + capabilities (Voyage-3-large, 1024 dim).

*As built: there is no job keyed on `embedding_updated_at`. Finishing onboarding (`POST /api/onboarding/state`) embeds any specialty or capability rows that have no embedding yet, stamps `embedding_updated_at`, and runs one rescore of the user's matches. Profile edits made during the wizard set `match_scores_pending_since` but skip the rescore until Finish ([match-rescore-trigger.ts](../front_end/src/lib/match-rescore-trigger.ts)).*

`completeness_score` is recomputed on every profile change: % of weighted fields populated.

**Optional vendor identity resolution**: after onboarding, if the user's company name fuzzy-matches an entry in `vendors`, prompt them to claim that fingerprint. Confirms unlocks auto-population of `agency_relationships` from past bid history.

*As built: the endpoint exists (`/api/profile/vendor/resolve`, with trigram search, claim and unclaim), but the `vendors` table is empty, so it never finds a candidate. Auto-population of `agency_relationships` is not implemented.*

---

## 6. Evidence flow (LLM extraction)

### 6.1 Document types and contract status

Two orthogonal axes — `document_type` describes what the document IS, `contract_status` describes the win-state of the contract it relates to (when applicable).

```
document_type:
  proposal              # contractor's pitch document
  executed_contract     # signed agreement after award
  capability_statement  # marketing brochure / company profile / about-us material
  license_doc           # license certificate, registration, or credential
  rfp_solicitation      # the AGENCY's RFP itself; not contractor evidence (guardrail)
  other                 # fallback; user is asked to confirm

contract_status (relevant only for `proposal` and `executed_contract`):
  won | lost | in_progress | unknown
```

Splitting status from type lets us treat an executed contract as "won implicitly" while letting proposals carry explicit status. This replaces the old `won_contract` / `lost_bid` / `rfp_response_draft` triad.

The `rfp_solicitation` type is a guardrail. It catches the silent-failure mode where a user accidentally uploads an agency's RFP (the document the agency wrote requesting work) instead of the contractor's own proposal. Without this category, the LLM would extract the RFP's requirements *as if they applied to the user* — "RFP requires Class A license" silently becomes a claim that the user holds Class A. The doc isn't extracted; the UI redirects.

> **As built.** This section is implemented in
> [contract-pipeline-v2.ts](../front_end/src/lib/contract-pipeline-v2.ts)
> and reached through `POST /api/contracts/v2`. Review happens on
> `/contracts/[id]/review`. Differences from the design are noted
> inline below. The v1 upload path (`POST /api/contracts`,
> `/api/contracts/extract`, `/api/profile/extract`,
> [extraction.ts](../front_end/src/lib/extraction.ts), and the
> `/upload` page) still exists in the repo and writes to the old S3
> profile; see [Retired Features](Retired-Features.md) before removing it.

### 6.2 Two-stage extraction

```
upload → text extract (mupdf) → PII redact → classify
   ├── rfp_solicitation → redirect to proposal-generation flow (no extraction)
   └── everything else → extract per type → claims → review screen → accept/reject
```

### 6.3 Stage 1: Classifier

**Model**: Claude Haiku 4.5 (`claude-haiku-4-5-20251001`), temperature 0.

**Prompt** (cached system message):

```
You classify procurement documents uploaded by a contractor about their own
company. Given the first ~3000 characters, return document_type, contract_status
(when applicable), and confidence.

document_type values:
- proposal:             a pitch the contractor wrote in response to an RFP
- executed_contract:    a signed/awarded agreement (post-award document)
- capability_statement: marketing material describing what the company does
                        (brochures, "about us" docs, company profiles, capability
                        statements)
- license_doc:          a license certificate, registration, or credential
- rfp_solicitation:     the AGENCY's RFP itself, not the contractor's response
- other:                anything else (resumes, financial statements, etc.)

How to distinguish proposal vs. rfp_solicitation:
  RFP markers (point of view = agency requesting work):
    "vendor shall", "the contractor must", "minimum qualifications",
    "submission requirements", "evaluation criteria", "scope of work"
    written in third person about a hypothetical bidder
  Proposal markers (point of view = contractor pitching):
    "we propose", "our team", "our approach", "we offer",
    written in first person from the contractor's side

contract_status (only for proposal or executed_contract):
- won:          contract was awarded to the contractor (look for award letter,
                signed agreement, references to performance)
- lost:         submitted but not awarded
- in_progress:  draft, not yet submitted, or awaiting decision
- unknown:      can't tell from the document
For executed_contract, contract_status is always "won".

Return JSON only:
{
  "document_type": "<type>",
  "contract_status": "<status or null>",
  "confidence": <0-1>,
  "reasoning": "<one sentence>"
}
```

If `confidence < 0.7`, surface the classification to the user before extraction so they can correct it.

*As built: not implemented. The classifier confidence is returned in the upload response (`classifierConfidence`), but extraction always proceeds and the UI does not ask the user to confirm a low-confidence type. The prompt above matches the code. Text is extracted with mupdf for PDFs and mammoth for DOCX; TXT is read directly.*

### 6.4 Stage 2: Targeted extractors

**Model**: Claude Sonnet 4.6 (`claude-sonnet-4-6`), temperature 0.1, prompt caching on the system message.

*As built: Sonnet 4.6 at temperature 0.1 is used for every extractor, including `license_doc` (the design below says Haiku is enough for that one). The pipeline does not set prompt-cache headers. There is also an extractor for `other`, a best-effort pass limited to the same field paths.*

Each extractor outputs a **claims array**. Every fact gets its own row with snippet + confidence.

#### `rfp_solicitation` — no extraction (guardrail)

Skip extraction. UI shows:

> *"This looks like an RFP solicitation, not a document about your company.*
> - *Use it to generate a proposal draft (proposal-generation flow)*
> - *I uploaded the wrong file (discard)"*

#### `proposal` — single extractor parameterized by `contract_status`

Extract: `contractor_name`, `role` (prime/sub), `agency`, `contract_value`, `duration`, `start_date`, `end_date`, `license_classes`, `certifications_held`, `specialties` (1–3 from the scope), `capabilities` (broader from scope), `naics_codes`, `work_locations`, `scope_summary`.

Status-specific behavior:
- `won`: full extraction; `agency_relationships.role` claim is `'prime'` or `'sub'` from the doc
- `lost`: same fields, but `agency_relationships.role` is tagged `'sub_or_interest'` (pursued but didn't win); skip contract_value claim (the bid amount is aspirational, not delivered)
  - *As built: the contract-value skip is implemented (a status line is prepended to the prompt). The `'sub_or_interest'` role is not; an accepted agency claim is always written with role `'prime'` and source `'extraction'` ([claim-acceptance.ts](../front_end/src/lib/claim-acceptance.ts)).*
- `in_progress`: same as `won` shape; mark `contract_status='in_progress'` in claim metadata
- `unknown`: extract everything; mark `contract_status='unknown'` so downstream can flag

#### `executed_contract` — separate extractor

Same fields as `proposal`, but the document is post-award and the scope is fixed. Higher base confidence (see multipliers below).

#### `capability_statement` — extractor

Extract: `company_name`, `year_founded`, `employee_count`, `primary_specialties`, `capabilities`, `licenses`, `certifications`, `work_areas`, `agency_history` (named past clients).

No contract value, agency, or dates expected.

#### `license_doc` — extractor (Haiku is sufficient)

Extract: `license_class`, `license_number`, `expires_on`, `holder_name`. Single short JSON; no claims wrapping.

*As built: license documents go through the same claims path as every other type, so the user reviews them like any other claim.*

#### Source-type confidence multiplier

Each claim's stored `confidence` is `(LLM confidence) × (source-type weight)`:

| Source | Status | Multiplier | Rationale |
|---|---|:-:|---|
| `executed_contract` | (implicit won) | 1.0 | Agreed scope, factual |
| `proposal` | `won` | 0.9 | Aspirational, but delivered |
| `proposal` | `lost` | 0.7 | Aspirational, never tested |
| `proposal` | `in_progress` | 0.7 | Aspirational, not yet submitted |
| `proposal` | `unknown` | 0.75 | Status unclear |
| `capability_statement` | n/a | 0.75 | Broad marketing claims |
| `license_doc` | n/a | 1.0 | Factual credential |
| `other` | n/a | 0.5 | User-confirmed but low trust |

#### Example claims output

```json
{
  "document_type": "proposal",
  "contract_status": "won",
  "claims": [
    {
      "field_path": "specialties.value",
      "value": "concrete flatwork installation",
      "snippet": "Acme Concrete will perform sidewalk and curb ramp installation including concrete flatwork...",
      "confidence": 0.85    // 0.94 LLM × 0.9 proposal-won multiplier
    },
    {
      "field_path": "licenses.class",
      "value": "A",
      "snippet": "Class A General Engineering Contractor License #1234567",
      "confidence": 0.89    // 0.99 × 0.9
    }
  ]
}
```

### 6.5 Review screen (mandatory before profile changes)

After extraction:

1. Group claims by `field_path`
2. Show snippet next to each claim, plus the source-type label and confidence multiplier ("Proposal · won · ×0.9") so the user understands why a claim is graded the way it is
3. User actions per claim: **Accept**, **Edit**, **Reject**
4. Bulk: "Accept all from this document"
5. On accept: write to the corresponding profile table; flip `claims.status = 'accepted'`
6. On reject: keep the row (`status = 'rejected'`) for extractor tuning later

If `document_type = rfp_solicitation`: no review screen; the redirect UI from §6.4 fires instead.

*As built: steps 1 to 6 are implemented, including the per-document "Accept all". Accepting a claim writes through `applyClaimToProfile` in [claim-acceptance.ts](../front_end/src/lib/claim-acceptance.ts), which handles these field paths: `specialties.value`, `capabilities.value`, `licenses.class`, `certifications.canonical` (always stored as `kind = 'soft'`), `work_areas.name` (stored as a city), `agency_relationships.agency`, and the four `profile.*` identity fields. `/profile/v2` shows the source document and snippet for accepted claims via `/api/profile/provenance`.*

---

## 7. PII redaction

Pre-LLM regex pass on extracted text. Replace matches with typed placeholders to preserve text structure:

```
SSN          \b\d{3}-\d{2}-\d{4}\b                      → [REDACTED-SSN]
EIN          \b\d{2}-\d{7}\b                             → [REDACTED-EIN]
US phone     \b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b → [REDACTED-PHONE]
Email        [\w.+\-]+@[\w-]+\.[\w.-]+                   → [REDACTED-EMAIL]
DL number    \b[A-Z]\d{7,8}\b                            → [REDACTED-DL]
Signature    /Signature:\s*\S+/i                         → Signature: [REDACTED-NAME]
Bank account \b\d{8,17}\b (with context check)           → [REDACTED-ACCT]
```

Count and store `pii_redacted_count` per contract for audit. Surfaces in the UI if a doc had a high redaction count (might indicate the user uploaded the wrong file).

Run BEFORE the 50K-char truncation, so we don't redact only part of a redactable string.

*As built: implemented in [pii-redaction.ts](../front_end/src/lib/pii-redaction.ts) with unit tests, and run before truncation. Three patterns are tighter than the table above. The phone pattern needs parentheses or separators between digit groups, so a bare ten-digit invoice number is left alone. The signature pattern redacts up to four name words after "Signature:". The bank-account pattern only fires when "account", "acct", "routing", "iban" or "aba" appears in the 40 characters before the number. The count is shown on `/contracts` and the review page whenever it is above zero; there is no separate "high count" warning.*

---

## 8. Embeddings

> **As built: generated and stored, not used for scoring.**
> [embeddings.ts](../front_end/src/lib/embeddings.ts) calls Voyage
> (`voyage-3-large`, 1024 dimensions) and fills the three `embedding`
> columns. The matcher scores specialty and capability from NAICS
> codes instead (§ 9), and no code reads the vectors back. The columns, HNSW indexes
> and refresh hooks are kept so a semantic signal can be added later
> without a backfill. If `VOYAGE_API_KEY` is unset, every caller
> catches `EmbeddingConfigError`, logs a warning and carries on.

**Model**: Voyage-3-large (Anthropic-recommended). 1024 dimensions. English-tuned.

**Generated for**:
- Each `specialty.value` (one embedding per specialty)
- Each `capability.value` (one embedding per capability)
- Each RFP — concatenation depends on source data quality (see § 9.4)

**Storage**: pgvector `vector(1024)` columns with HNSW indexes.

**Refresh triggers**:
- Profile embedding: any change to `specialties` or `capabilities` rows
- RFP embedding: when the manifest record changes (refreshed_at bumped)

*As built:*
- *Profile: adding a specialty or capability, or finishing onboarding, embeds rows whose `embedding` is null. Rows are never re-embedded in place.*
- *RFP: `/api/cron/sync-rfp-cache` embeds rows whose `embedding` is null after each scrape batch. The cache sync leaves an existing embedding alone when a row is refreshed. The NAICS critic nulls a row's embedding when it overrides the tags, so the next pass re-embeds it. `npm run rfp-cache:embed-rebuild` re-embeds everything after a change to the embedding text.*
- *The RFP text is built by `buildRfpEmbeddingText`: labeled sections for title, scope summary, description, deliverables, NAICS titles and the attachment summary, capped at 16,000 characters. This differs from the sketch in § 9.4.*

**Cost estimate**: ~$0.18 per 1M tokens. A typical user has ~30 specialty+capability rows, ~150 tokens each = 4.5K tokens = $0.001 to embed a profile. RFPs ~2K tokens each, 1000 RFPs = 2M tokens = ~$0.36 to embed the full catalog. Negligible.

---

## 9. Matching algorithm v2

Replaces [rfp-matching.ts](../front_end/src/lib/rfp-matching.ts) entirely.

> **As built.** The matcher is
> [matching-v2.ts](../front_end/src/lib/matching-v2.ts)
> (`MODEL_VERSION = "matching-v2.2"`, `WEIGHTS_VERSION = "hand-tuned-2"`).
> It keeps the shape designed here: hard gates that only fire on known
> data, range scorers, a parallel sub track, a separate win
> probability, per-category citations and a `data_quality` summary.
> The semantic stage changed. Specialty is scored by embedding
> ([scope-similarity.ts](../front_end/src/lib/scope-similarity.ts)) and
> capability from NAICS codes, using a curated substitutes matrix
> ([naics-similarity.ts](../front_end/src/lib/naics-similarity.ts),
> `src/data/naics-substitutes.json`), and the weights changed to match.
> Each subsection below keeps the original design and then says what
> the code does. [Matching-Algorithm-v2.md](Matching-Algorithm-v2.md)
> is the reference for the production matcher.
>
> `rfp-matching.ts` is still in the repo. The old `/dashboard` pages
> score with it; the v2 pages import only its types.
>
> Scores are not computed on every page load. A background job
> ([match-rescore.ts](../front_end/src/lib/match-rescore.ts)) writes
> each result to the `cached_*` columns on `match_state` after a
> profile change and after each cache sync; `/api/match` reads the
> cache and falls back to live scoring for rows that are not there yet.

### 9.1 Pipeline

```
match(profile, rfp) →
    1. Hard gates (any failure → not eligible as prime, route to sub track)
       — gates fire ONLY on non-empty data
    2. Range matches (scope, duration, complexity)
    3. Semantic matches (specialty embedding, capability embedding)
       — confidence weighted by source data quality
    4. Relationship signals (agency, soft certs, vendor history)
    5. Risk subtraction (incumbent state machine — § 10)
    6. Sub-on-prime parallel track (always computed)
    7. Aggregate → score, win_probability, breakdown, citations, data_quality
```

### 9.2 Stage 1 — Hard gates (empty = no gate fires)

| Gate | Fires only when | Disqualifies if |
|---|---|---|
| License class | `rfp.licenses_required` is non-empty | profile licenses don't satisfy |
| Hard certifications | `rfp.certifications_required` includes hard certs | profile doesn't hold (with expiration check) |
| Set-aside lockout | `rfp.set_aside_lockout` is non-empty | profile doesn't qualify |
| Hard work area | profile has any `is_hard=true` work area | RFP location not in any of them |
| Past gov experience | `rfp.requires_past_gov_exp = true` | `profile.gov_experience = 'none'` |

> **As built** (`checkHardGates`). All five gates exist, plus a sixth.
>
> - **License class.** Requirement text is parsed into CSLB classes by
>   [license-classes.ts](../front_end/src/lib/license-classes.ts). An
>   entry naming several classes ("A or B") is met by holding any one.
>   Text that parses to no known class does not disqualify. License
>   expiry is not checked.
> - **Certifications.** There is no hard/soft split on the RFP side.
>   Every entry in `certifications_required` is checked against what
>   the vendor holds
>   ([certifications.ts](../front_end/src/lib/certifications.ts)) and
>   comes back `met`, `missing` or `unrecognized`. Only `missing`
>   disqualifies. Forms signed at bid time (non-collusion, debarment,
>   lobbying and similar) count as met. Expiry is not checked.
> - **Set-aside lockout.** Qualifying for any one listed set-aside is
>   enough. A partial set-aside does not restrict who can bid. If one
>   of the labels cannot be read, the gate does not fire.
> - **Travel limit (was hard work area).** Uses
>   [geo-matching.ts](../front_end/src/lib/geo-matching.ts): California
>   city → county → metro hierarchy, plus `radius_miles` by Haversine
>   distance. A location that cannot be placed is `unrecognized`, not
>   a failure. The limit covers the whole
>   work area list, not single rows.
> - **Past government experience.** Fails when `gov_experience` is
>   empty or only `none`.
> - **NAICS capability (added).** When both sides have codes, the
>   vendor must hold a code with substitutability of at least 0.5
>   against the RFP's primary NAICS code.
>
> Requirements the matcher could not interpret are returned in
> `requirementsToCheck` so the user can judge them. The RFP page shows
> every gate in one color-coded "Eligibility" section, built by
> `hardRequirements()` from the same checks. Security clearances
> appear there as `unrecognized`, since profiles do not record them.
> When prime gates fail, `score` and `winProbability` are returned as
> 0 and the tier comes from the sub track.

**Critical rule**: if the field is empty/null on the RFP, we treat it as unknown and the gate does not fire. Per [COVERAGE.md](../webscraping/v2/COVERAGE.md): `licenses_required: []` on a PlanetBids RFP means "PDFs are gated, we don't know," not "no license required." Penalizing or disqualifying based on empty data would silently exclude ~40% of the catalog.

When a gate is "unknown" rather than "passed" or "failed," surface this in the breakdown:

```
license_class: { status: 'unknown', reason: 'source does not expose RFP requirements' }
```

Failure (when data is non-empty and doesn't match) routes to the sub track. UI shows: "Not eligible as prime: missing Class A license. Eligible as subcontractor — see sub track."

### 9.3 Stage 2 — Range matches

```python
def score_scope(rfp_value_usd, profile_min, profile_max):
    if not rfp_value_usd:
        return ('neutral', None)
    if profile_min and rfp_value_usd < profile_min * 0.5:
        return ('weak', 0.2)        # too small
    if profile_max and rfp_value_usd > profile_max * 1.5:
        return ('weak', 0.2)        # too big
    if (not profile_min or rfp_value_usd >= profile_min) and \
       (not profile_max or rfp_value_usd <= profile_max):
        return ('strong', 1.0)
    return ('partial', 0.6)         # within 1.5× of band

def score_duration(rfp_duration_months, pref):
    if not rfp_duration_months:
        return ('neutral', None)
    if pref == 'short' and rfp_duration_months <= 6:    return ('strong', 1.0)
    if pref == 'short' and rfp_duration_months <= 12:   return ('partial', 0.6)
    if pref == 'short':                                 return ('weak', 0.2)
    if pref == 'retention_ok':                          return ('strong', 1.0)
    return ('strong', 1.0)  # 'any'

def score_complexity(rfp_complexity_tier, pref):
    # rfp_complexity_tier inferred from sub count, phase count, deliverables length
    # 'simple' | 'moderate' | 'complex'
    if pref == 'simple_only' and rfp_complexity_tier == 'simple':   return ('strong', 1.0)
    if pref == 'simple_only':                                       return ('weak', 0.1)
    if pref == 'any_with_subs':                                     return ('strong', 1.0)
    return ('partial', 0.7)  # 'any' default
```

> **As built.** `scoreScope` matches the sketch exactly, and returns
> neutral when the profile has no scope band. `scoreDuration` has the
> same thresholds, but `rfp_cache` has no duration column. It reads
> `raw.duration_months`, which no scraper writes, and otherwise takes
> the first "N months" or "N years" it finds in the description, so it
> is neutral for most RFPs. The enrichment step does extract a
> free-text `contract_duration`; wiring it in is an open item in
> [TODO.md](TODO.md). `scoreComplexity` infers the tier from
> `deliverables.length + 2 × naics_codes.length` (3 or more is
> moderate, 8 or more is complex), and a preference of `any` scores a
> full 1.0, not 0.7.

### 9.4 Stage 3 — Semantic matches (source-aware)

> **As built: different.** The code below doesn't run. Instead:
>
> - **Capability** (weight 0.35). For the vendor's NAICS codes, take
>   the best substitutability against the RFP's primary code and the
>   best against any secondary code, then combine as
>   `0.75 × primary + 0.25 × secondary`, never less than `primary`. Status is strong at 0.85,
>   partial at 0.55, weak at 0.30, otherwise missing (scored 0.1).
>   Neutral when either side has no codes.
> - **Specialty** (weight 0.20). Mean-centered cosine between the RFP's
>   embedding and the vendor's closest specialty or capability
>   ([scope-similarity.ts](../front_end/src/lib/scope-similarity.ts)).
>   Neutral when either side has no embedding.
>
> RFP codes come from the scraper's enrichment, a Haiku tagger that
> runs in the cache sync
> ([rfp-tagger.ts](../front_end/src/lib/rfp-tagger.ts)) and a Sonnet
> critic that audits the tags
> ([rfp-tag-critic.ts](../front_end/src/lib/rfp-tag-critic.ts)). There
> is no `semantic_confidence` discount; `data_quality` carries that
> message to the user instead.

Embedding text construction depends on what the source actually provides:

```python
def rfp_embedding_text(rfp):
    parts = [rfp.title]                                    # always present
    if rfp.description:        parts.append(rfp.description)
    if rfp.capabilities:       parts.append(' '.join(rfp.capabilities))
    if rfp.deliverables:       parts.append(' '.join(rfp.deliverables))
    if rfp.attachment_rollup:  parts.append(rfp.attachment_rollup.summary)
    return ' '.join(parts)

def semantic_confidence(rfp):
    # How much do we trust the embedding match for this source?
    if rfp.attachment_rollup or rfp.deliverables:  return 1.0    # Cal eProcure
    if rfp.description:                            return 0.85   # PlanetBids
    return 0.6                                                    # BidSync (title only)
```

```python
def score_specialty(profile, rfp):
    if not profile.specialties: return ('neutral', None, [])
    sims = [(s, cosine(s.embedding, rfp.embedding)) for s in profile.specialties]
    best_sim = max(sim for _, sim in sims)
    matched = [(s.value, sim) for s, sim in sims if sim >= 0.5]
    # Adjust threshold by source data quality
    conf = semantic_confidence(rfp)
    adjusted = best_sim * conf
    if adjusted >= 0.75:    return ('strong',  best_sim, matched)
    if adjusted >= 0.55:    return ('partial', best_sim, matched)
    if adjusted >= 0.35:    return ('weak',    best_sim, matched)
    return ('missing', best_sim, [])

def score_capability(profile, rfp):
    # Same shape; thresholds slightly lower (capabilities are broader)
    ...
```

### 9.5 Stage 4 — Relationship signals

```python
def score_agency(profile, rfp):
    rels = [r for r in profile.agency_relationships
            if matches(r.agency_canonical, rfp.agency)]
    if not rels: return ('neutral', None)
    best = max(rels, key=lambda r: r.strength)
    if best.role == 'prime' and best.strength >= 4:  return ('strong',  1.0)
    if best.role == 'prime':                         return ('partial', 0.7)
    if best.role == 'sub':                           return ('partial', 0.5)
    return ('weak', 0.3)

def soft_cert_bonus(profile, rfp):
    # +0.05 raw points per RFP-preferred cert the profile holds (cap 0.15)
    matches = [c for c in profile.soft_certs if c.canonical_id in rfp.preferred_certs]
    return min(0.15, 0.05 * len(matches))

def vendor_history_bonus(profile, rfp):
    # If the user is a known vendor, did they prospect/bid past RFPs from this agency?
    if not profile.vendor_fingerprint: return None
    past = count_past_rfps(profile.vendor_fingerprint, rfp.agency, lookback_years=3)
    if past >= 3: return ('strong', 0.10)
    if past >= 1: return ('partial', 0.05)
    return None
```

> **As built.** `scoreAgency` uses the same role and strength rules,
> but matches by case-insensitive substring between the RFP agency and
> the relationship's display or canonical name. `softCertBonus` has
> the same formula and reads `raw.preferred_certs`; no scraper writes
> that field today, so the bonus is always 0. `vendor_history_bonus`
> is not implemented (no vendor fingerprints). Location is scored here
> too (`scoreLocation`), using the same geography code as the hard
> work-area gate.

### 9.6 Stage 5 — Risk: incumbent (see § 10)

Replaces a continuous confidence multiplier with a ternary state.

### 9.7 Stage 6 — Sub-on-prime track (always)

Run a parallel scoring track even when prime gates pass:

```python
def score_as_sub(profile, rfp, prime_blockers):
    # Looser gates: most prime-only requirements drop
    # License class: need a C-XX matching a deliverable, not the prime class
    # Past gov experience: not required for subs
    # Set-aside: prime needs to qualify, not the sub
    # Specialty match weighted higher (subs are valued for their specialty fit)
    # Lower agency-relationship weight (subs follow primes, not vice versa)
    ...
    return SubMatch(score, eligible, breakdown)
```

> **As built** (`scoreAsSub`). The sub track scores four categories
> with its own weights: capability 0.40, specialty 0.25, location
> 0.25, agency 0.10. Capability compares the vendor's codes against
> every RFP code equally, with looser thresholds (strong at 0.50,
> partial at 0.30, weak at 0.15). No hard gates apply. The vendor is
> sub-eligible when any of the four categories is strong or partial.
> The incumbent multiplier is not applied to the sub score.

### 9.8 Aggregation, weights, and output

```python
weights = {
    'specialty':    0.30,
    'capability':   0.15,
    'scope':        0.15,
    'complexity':   0.10,
    'agency':       0.10,
    'location':     0.10,
    'duration':     0.05,
    'description':  0.05,
}

raw = sum(weights[k] * v for k, v in scores.items() if v is not None)
soft_bonus = soft_cert_bonus(profile, rfp)
score = clamp(round((raw + soft_bonus) * 100), 0, 100)
incumbent_state = compute_incumbent_state(rfp)         # § 10
win_probability = score * incumbent_multiplier(incumbent_state)
```

> **As built.** The weights in `WEIGHTS` are:
>
> | Category | Designed | Built |
> |---|:-:|:-:|
> | capability | 0.15 | 0.40 |
> | specialty | 0.30 | 0.10 |
> | scope | 0.15 | 0.15 |
> | complexity | 0.10 | 0.10 |
> | agency | 0.10 | 0.10 |
> | location | 0.10 | 0.10 |
> | duration | 0.05 | 0.05 |
> | description | 0.05 | removed |
>
> A category with a null score is dropped from both the numerator and
> the denominator, so the sum is re-normalized over the categories
> that are known. The soft-cert bonus is added after that, and the
> result is clamped to 0–100. `win_probability` is the same raw value
> times the incumbent multiplier.
>
> These weights are still hand-tuned. A Bayesian choice model
> ([match-weight-model.ts](../front_end/src/lib/match-weight-model.ts),
> `npm run weights:train`) learns weights from logged impressions and
> outcomes, but its output only feeds an exploration slot that is
> switched off (`matching.exploreEvery` is 0 in `civitas.config.json`).
> Displayed scores change only when someone edits `WEIGHTS`. See
> [Matching-Finetuning.md](Matching-Finetuning.md) § 4.0.

The **match output** carries data quality alongside the score:

```json
{
  "score": 78,
  "win_probability": 31,
  "tier": "strong",
  "incumbent_state": "likely",
  "incumbent_vendor": "Acme Corp",
  "data_quality": {
    "source_id": "planetbids_san_diego",
    "has_pdf_extraction": false,
    "has_market_intel": true,
    "coverage": "market_intel_only"
  },
  "breakdown": [...],
  "citations": [...]
}
```

*As built: the `MatchResult` type uses camelCase and a slightly different shape: `score`, `winProbability`, `tier`, `primeEligible`, `subEligible`, `incumbent` (an object with `state`, `confidence`, `source`, `namedVendor`, `contractEnd`), `dataQuality`, `breakdown`, `subTrack`, `gateFailures`, `requirementsToCheck`, `softBonus`, `weightsVersion`, `modelVersion`. There is no separate `citations` array; each breakdown row carries its own citation (§ 9.10). `coverage` is one of `full`, `requirements_only`, `market_intel_only`, `thin`, derived from which fields are filled, not from the source id.*

`win_probability` surfaced separately. A 78-score / 31-win-probability event reads as: "good fit, but likely renewal — not worth bidding."

UI uses `data_quality` to show "limited data — bid carefully" badges on PlanetBids events with no PDF extraction.

### 9.9 Tiers

```
score >= 75 → 'excellent'
score >= 55 → 'strong'
score >= 35 → 'moderate'
score >= 15 → 'low'
otherwise   → 'minimal'
disqualified (prime gates failed, no sub option) → 'not_eligible'
```

*As built: these thresholds are what `tierFor` uses. When prime gates fail but the sub track is eligible, the tier is computed from the sub score.*

### 9.10 Citations

Every category in the breakdown includes:

```json
{
  "category": "Specialty",
  "status": "strong",
  "score": 0.84,
  "rfp_phrase": "sidewalk and curb ramp installation",
  "profile_claim": "concrete flatwork installation",
  "profile_claim_source": "contract: 2023 Caltrans District 4 sidewalk repair"
}
```

*As built: breakdown rows carry `rfpPhrase`, `profileClaim` and a free-text `detail`. For the NAICS categories the phrase is the NAICS code and title, and the detail names the substitute code and its rationale from the matrix. `profileClaimSource` is declared on the type and rendered by the detail page, but no scorer sets it, so matches do not yet cite the source contract. `/api/match-summary` generates an optional LLM summary on top of the breakdown.*

Surfaced verbatim in the UI: *"Strong specialty match: RFP says 'sidewalk and curb ramp installation'; your specialty 'concrete flatwork installation' from your 2023 Caltrans contract."*

---

## 10. Incumbent state machine

The matcher computes a ternary `incumbent_state ∈ {likely, open_field, unknown}` per RFP. Source-routed because each source surfaces incumbency through different fields.

> **As built: step 1 only.** `computeIncumbentState` returns `likely`
> (confidence 0.85) when `rfp.incumbent_vendor` is set and `unknown`
> otherwise. Steps 2 to 4 are stubbed with a TODO: they need award
> history keyed by vendor, which depends on the vendor index. The
> `open_field` state is therefore never produced. `incumbent_multiplier`
> is implemented as written.

### 10.1 State machine

```python
def compute_incumbent_state(rfp):
    # 1. Cal eProcure: LLM-extracted incumbent_vendor from RFP text (LIVE)
    if rfp.incumbent_vendor:
        return IncumbentState(
            state='likely', confidence=0.85,
            source='text_extraction',
            named_vendor=rfp.incumbent_vendor,
            contract_end=rfp.incumbent_contract_end
        )

    # 2. PlanetBids: structured award history
    history = lookup_award_history(rfp.agency, rfp.category, lookback_years=5)
    if same_vendor_won_n_recent(history, n=2):
        return IncumbentState(
            state='likely', confidence=0.80,
            source='award_history',
            named_vendor=most_recent_winner(history)
        )

    # 3. PlanetBids: thin bid response on closed comparable
    last_comparable = most_recent(history)
    if last_comparable and len(last_comparable.bid_results) <= 2:
        return IncumbentState(
            state='likely', confidence=0.65,
            source='thin_bid_response'
        )

    # 4. Open-field signal: ≥3 prior with distinct winners
    if distinct_winners_in_history(history, n=3):
        return IncumbentState(
            state='open_field', confidence=0.75,
            source='distinct_winners'
        )

    # 5. No signal available
    return IncumbentState(state='unknown', confidence=None)


def incumbent_multiplier(state):
    if state.state == 'likely':
        # 80% conf → 0.6×, 90% conf → 0.55×
        return 1.0 - 0.5 * state.confidence
    return 1.0
```

### 10.2 Source coverage today

| Source | Detection path | Status (2026-12-21) |
|---|---|---|
| Cal eProcure | `rfp.incumbent_vendor` (LLM-extracted) | **Live** (commit `9118ea1`) |
| OpenGov, SAM.gov | `rfp.incumbent_vendor` from attachments or description | Live through the same path, when the text names an incumbent |
| Bonfire | `rfp.incumbent_vendor` from the description | Live through the same path; description only |
| PlanetBids (with history) | `award_history` lookup via `rfp_bidders` join | **Not built.** `rfp_bidders` rows are written, but the lookup is a stub. PlanetBids RFPs are also hidden from users today |
| PlanetBids (no history) | `thin_bid_response` on last comparable, otherwise `unknown` | **Not built** |
| BidSync, LA RAMP | none | `unknown` always |
| Agentic (SF) | none | disabled; no events to score |

### 10.3 Surfacing in the product

- RFP card chip: red "⚠ Incumbent likely: [vendor]" when `state='likely' AND confidence >= 0.6`
- RFP card chip: green "✓ Open field" when `state='open_field'`
- No chip when `state='unknown'` (don't fake precision)
- Match breakdown: "Win probability adjusted: incumbent presence detected (Caltrans, contract ends 2026-06-30)"
- Dashboard filter: "Hide likely incumbents" toggle

*As built: the red chip and the "Hide likely incumbents" filter are on `/matches`. The chip shows whenever the state is `likely`; there is no separate confidence check, since the only live path has a fixed 0.85. The green "Open field" chip is coded but never appears, because `open_field` is never produced.*

### 10.4 Coordination with webscraping

Open items tracked between this spec and [COVERAGE.md](../webscraping/v2/COVERAGE.md):

- Vendor fingerprint algorithm — when does `vendors/index.json` start being produced? *Still open; not built.*
- `rfp_bidders` table population: how often is the join refreshed? *Answered: rows are rebuilt for each RFP on every cache sync. Nothing reads them yet.*
- Backfill depth — how far back does `--include-awarded` reach on PlanetBids? *Still open.*
- PlanetBids document gating — affects whether `incumbent_vendor` text extraction can ever extend to PlanetBids. *Still open; see § 2.*
- Agentic Lambda fix — affects whether LA/SF events ever reach the matcher. *LA is resolved by the `la_ramp` scraper. SF is still disabled.*

---

## 11. API surface

Auth unchanged (JWT). New endpoints:

```
GET    /api/profile/                     - full profile (joins all tables)
PATCH  /api/profile/                     - patch any profile.* field
POST   /api/profile/specialties/         - add specialty
DELETE /api/profile/specialties/{id}/    - remove specialty
... same pattern for capabilities, licenses, certifications, work_areas, agency_relationships

POST   /api/profile/vendor/resolve/      - claim a vendor fingerprint by company-name match

POST   /api/onboarding/step/{n}/         - save a single onboarding step
GET    /api/onboarding/state/            - resume state

POST   /api/contracts/                   - upload + classify + extract; returns claims to review
GET    /api/contracts/{id}/claims/       - claims for review
PATCH  /api/contracts/{id}/claims/{id}/  - accept | reject | edit
DELETE /api/contracts/{id}/              - delete contract; cascade to claims; profile rows already-accepted are NOT removed

GET    /api/match/                       - scored RFPs for current user
GET    /api/match/{rfp_id}/              - single match with breakdown + citations + data_quality
PATCH  /api/match/{rfp_id}/              - status, feedback

GET    /api/events/                      - existing scraped RFPs (still S3-backed; populates rfp_cache on read)
```

Drop:

```
POST   /api/profile/refresh/             - no longer needed (no aggregation step)
POST   /api/profile/extract/             - replaced by per-doc /api/contracts/ flow
```

### 11.1 As built (2026-12-21)

The list above is the design. These are the routes under
`front_end/src/app/api/` today. [Backend.md](Backend.md) documents
them in more detail.

Where the build differs from the design:

- `POST /api/onboarding/step/{n}` was never built. Each wizard screen
  saves through the profile routes; `/api/onboarding/state` has GET
  (resume) and POST (mark onboarded, embed, rescore).
- The v2 upload is `POST /api/contracts/v2`, not `POST /api/contracts`.
  The latter is still the v1 handler.
- There is no `PATCH /api/match/{rfp_id}`. Tracker status and match
  feedback go through `PATCH /api/user/rfp-status`, which writes
  `match_state` and logs an outcome.
- `/api/events` no longer populates `rfp_cache` on read. The scraper
  calls `/api/cron/sync-rfp-cache` after each batch.
- `/api/profile/refresh` and `/api/profile/extract` were not dropped.
  They still serve the v1 `/upload` flow.

```
Auth
POST   /api/auth/signup                  - creates a pending_users row, sends the verification email
POST   /api/auth/resend-verification     - resend for a pending signup, identified by signupId
GET    /api/auth/verify-email            - promotes the pending row into users
POST   /api/auth/login | logout | logout-all | forgot-password | reset-password | change-password
POST   /api/auth/change-email | confirm-email-change | delete-account   - added: account self-service
GET    /api/auth/export                  - added: download the account's data as JSON
POST   /api/email/unsubscribe            - added: turn off the daily roundup from the email's signed link
GET    /api/auth/me

Profile and onboarding
GET    /api/profile                      - full profile
PATCH  /api/profile                      - profile.* fields
POST   /api/profile/{specialties|capabilities|licenses|certifications|work-areas|agency-relationships}
DELETE /api/profile/{...}/{id}
GET    /api/profile/provenance           - accepted claims with source document and snippet
GET | POST | DELETE /api/profile/vendor/resolve   - vendor candidates / claim / unclaim (vendors table is empty)
GET | POST /api/onboarding/state

Contracts and claims
POST   /api/contracts/v2                 - upload, classify, extract; writes pending claims
GET    /api/contracts/v2/list
GET    /api/contracts/{id}/claims
PATCH  /api/contracts/{id}/claims/{claimId}   - accept | reject | edit
GET | PATCH | PUT | DELETE /api/contracts/{id}

Matching
GET    /api/match                        - cached scores for the current user (limit ≤ 1000, no paging)
GET    /api/match/{rfpId}                - one match: breakdown, sub track, hard requirements, data quality
POST   /api/match/impressions            - log what the user was shown (learning log)
POST   /api/match-summary                - streamed LLM summary of a match
POST   /api/rfp-requirements-summary     - LLM summary of an RFP's requirements
POST   /api/rfp-views                    - set match_state.viewed_at on first open
GET    /api/events                       - raw v2 manifests from S3
GET    /api/attachments/{...key}         - RFP attachment download

Tracker
PATCH  /api/user/rfp-status              - status transitions, match feedback
GET    /api/tracker                      - saved RFPs with status and key dates
GET | POST /api/tasks, PATCH | DELETE /api/tasks/{id}

Generated documents
POST   /api/generate-proposal            - draft or refine a proposal; saved to generated_documents
POST   /api/generate-plan-of-execution   - bid / no-bid plan; saved to generated_documents
GET | DELETE /api/user/generated-proposal, /api/user/generated-poe
POST   /api/capabilities-analysis

Cron (bearer CIVITAS_CRON_SECRET)
POST   /api/cron/sync-rfp-cache          - manifests → rfp_cache, NAICS tags, embeddings, rescore
POST   /api/cron/critique-rfp-tags       - Sonnet audit of NAICS tags
POST   /api/cron/rebuild-match-state     - rescore every user against every open RFP
POST   /api/cron/daily-roundup           - daily email digest

KPIs, admin, email
POST   /api/events/track                 - client KPI events
GET    /api/admin/events, /api/admin/kpis, /api/admin/kpis/timeseries
GET | POST /api/admin/aggregate-kpis     - the only Vercel cron (vercel.json)
POST   /api/user/dashboard-view
POST   /api/email/ses-events             - SES bounce and complaint webhook (SNS)

v1, still present
GET | POST /api/contracts, POST /api/contracts/extract, POST /api/profile/extract, POST /api/profile/refresh
```

---

## 12. UI changes

**Onboarding** (`/onboarding`): new, replaces upload-first as the primary signup path. Nine screens above.

**Profile** (`/profile`): show provenance per field (e.g. "Cloud Services — from contract X"). Direct edit allowed. Mark hard work areas with a lock icon. Vendor identity widget when fingerprint resolves.

**Contracts** (`/contracts`, renamed from `/upload`): upload + review flow. Each upload spawns a review modal listing claims to accept/reject.

**Dashboard** (`/dashboard`):
- show `score` and `win_probability` separately
- `data_quality` badge per card ("full data" / "requirements only" / "market intel only" / "thin")
- incumbent chips (red "⚠ Incumbent likely: [vendor]" / green "✓ Open field")
- filter for "hide likely incumbents"

**RFP detail**: prime track + sub track tabs. Each scoring category includes the citation (RFP phrase + profile claim source). `data_quality` summary shown at the top: "This RFP came from PlanetBids — bidder/award data available, but PDF requirements (NAICS, licenses, certifications) are not accessible. Requirements shown are inferred from the title and description only."

### 12.1 As built (2026-12-21)

- **Onboarding** (`/onboarding`): built, ten screens (§ 5). `/profile-setup` redirects here.
- **Profile**: built at `/profile/v2`; `/profile` redirects to it. Shows provenance for accepted claims and a completeness card. The vendor identity widget has nothing to show, since no fingerprints resolve.
- **Contracts** (`/contracts`): built, with the review screen at `/contracts/[id]/review` (a page, not a modal). `/upload` was not renamed; the v1 page is still in the repo.
- **Dashboard**: the designed changes were built on a new page, `/matches`, not on `/dashboard`. `/dashboard` redirects to `/matches`. Cards show the score, a data-quality badge, the incumbent chip, the strongest citation and top gap, quick save and good/bad feedback. Win probability appears next to the score when the two differ. Filters live in the URL and include "hide likely incumbents" and "hide thin data".
- **RFP detail** (`/matches/[rfpId]`): built with Prime and Sub tabs, the per-category breakdown, a data-quality banner and a collapsible Eligibility section. Added beyond the design: key dates, the save-to-tracker control, and Bid Studio (`BidStudio.tsx`) for the plan of execution, proposal draft and form fact sheet. `/dashboard/rfp/[id]` is the v1 detail page and is not redirected.
- **Tracker** (`/tracker`): not in the original design. Saved RFPs with their pipeline status, a task checklist per RFP and a calendar of key dates, over `match_state.status` and `rfp_tasks`.
- **Admin** (`/admin/kpis`): not in the original design. See [KPIs.md](KPIs.md).

---

## 13. Phased rollout

| Phase | Duration | Output | Status (2026-12-21) |
|---|---|---|---|
| 0 | 2–3 days | This spec, agreement on schema and prompts | Done |
| 1 | 1 week | RDS + pgvector provisioned, schema migrations, profile API rewritten | Done |
| 2 | 1 week | Onboarding flow shipped | Done (ten screens) |
| 3 | 1–2 weeks | Claude SDK migration, classifier, targeted extractors, review screen | Done; low-confidence confirmation not built (§ 6.3) |
| 4 | 2 days | PII redaction layer | Done |
| 5 | 2–3 weeks | Embeddings + matching v2 algorithm with source-aware scoring + incumbent state machine | Done differently: NAICS-based scoring, embeddings used for Specialty, incumbent text path only (§ 8–10) |
| 6 | 1 week | Match UI rewrite (citations, prime/sub tracks, data_quality badges, incumbent chips) | Done at `/matches` |
| 7 (parallel, in webscraping) | ongoing | Vendor fingerprint dedup, `incumbent_vendor` extension to other sources, Lambda fixes | Vendor dedup not started. `incumbent_vendor` extraction now runs for any source with attachments or a long enough description. LA is covered by `la_ramp`; SF is disabled |

Total: ~8–10 weeks for one engineer on the matching/profile side, with webscraping parallel.

---

## 14. Open questions

Each question is kept as asked, with where it stands on 2026-12-21.

- **Embedding provider lock-in**: Voyage-3-large is the recommended option but ties us to one vendor. OpenAI `text-embedding-3-large` is a fallback if Voyage availability becomes an issue. Both fit pgvector(1024).
  - *Moot for now. Embeddings are stored but not used for scoring (§ 8).*
- **Specialty taxonomy seed list**: do we ship a hand-curated list of ~200 specialty terms for the onboarding picker, or let users free-text from day one and curate later? Recommend hand-curated for v1.
  - *Resolved differently. Onboarding offers a short suggestion list plus free text, and matching runs on NAICS codes derived from those entries (`SPECIALTY_SUGGESTIONS` in onboarding-data.ts, profile-naics.ts).*
- **License-class taxonomy completeness**: California CSLB has ~60 license classes. Need to enumerate all of them in the onboarding picker. Out-of-CA expansion is later.
  - *Built: `LICENSE_CLASSES` in onboarding-data.ts and the parser in license-classes.ts. Not audited here against the full CSLB list.*
- **Sub-eligibility heuristics**: the sub track needs different gates than the prime track. The full set is sketched in § 9.7 but should be validated against discovery interviews before implementation.
  - *Built in a simpler form (§ 9.7): no gates, eligible on any strong or partial category. Still not validated against interviews.*
- **Match feedback loop**: the existing `feedback_rating` field is preserved; we should plan a regression test that takes a sample of bad matches, runs them through v2, and confirms they don't recur.
  - *Partly addressed. Impressions and outcomes are logged and a choice model can learn weights from them ([Matching-Finetuning.md](Matching-Finetuning.md)). The bad-match regression test was not written.*
- **RFP "category" definition**: incumbent state machine joins by `(agency, category)`. Today we have `naics_codes` and `capabilities` arrays. Picking one as the join key, vs. fuzzy matching on capability sets, is a calibration decision.
  - *Still open. It only matters once the award-history paths in § 10 are built. NAICS codes are now the better-maintained of the two fields.*
- **PlanetBids document unblock**: vendor-registration-per-agency would dramatically improve coverage. Legal/ops decision; not engineering. Worth tracking as a product-strategy item.
  - *Still open, and harder than assumed: access is per bid, not per agency (§ 2). PlanetBids RFPs are hidden from users until this is decided.*
