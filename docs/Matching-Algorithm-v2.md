# Matching Algorithm v2

The current, production matcher. Implemented in
[`front_end/src/lib/matching-v2.ts`](../front_end/src/lib/matching-v2.ts).
Replaces the v1 client-side synonym-Jaccard scorer
([Matching-Algorithm](Matching-Algorithm)).

**Design spec:**
[Architecture-v2 § 9](Architecture-v2.md#9-matching-algorithm-v2).
This page describes what the code does today (last checked against the
code on 2026-12-21). Where the spec and the code differ, this page
follows the code and says so.

---

## What changed from v1

| Concern | v1 | v2 |
|---|---|---|
| Where it runs | Client-side, in the browser | Server-side. Scores are computed in the background and cached in `match_state`; `/api/match` reads the cache |
| Treatment of missing RFP data | Counted as 0 | Treated as **unknown**; the gate is skipped and the category is left out of the average |
| Specialty / capability match | Synonym-Jaccard on tokens | NAICS codes and embeddings. Capability uses a curated NAICS substitutability matrix ([`lib/naics-similarity.ts`](../front_end/src/lib/naics-similarity.ts)); Specialty compares the work itself by embedding |
| Eligibility model | One disqualifier check (clearance, set-aside) | Six hard gates; a failed gate zeroes the prime score and the RFP is shown on the **sub** track if it qualifies there |
| Win signal | Score only | Score + separate `winProbability`, reduced when an incumbent vendor was extracted from the RFP |
| Explanation | "matched tokens" lists | Per-category detail text, plus a citation where the scorer has one |
| Data quality awareness | None | `dataQuality` badge per RFP (`full` / `requirements_only` / `market_intel_only` / `thin`). Display only; it does not change weights or thresholds |
| NAICS tagging input | Regex `infer_capabilities` | Haiku 4.5 tagger ([`lib/rfp-tagger.ts`](../front_end/src/lib/rfp-tagger.ts)) + Sonnet 4.6 critic ([`lib/rfp-tag-critic.ts`](../front_end/src/lib/rfp-tag-critic.ts)) |

The spec's embedding-based semantic match (Architecture-v2 § 9.4) is
**not** part of the scorer. See [Embeddings](#embeddings-computed-not-scored).

---

## Pipeline

`matchV2(profile, rfp)` is a pure function. In order:

```
1. Hard gates                    → gateFailures[]; primeEligible = none failed
2. Data quality summary          → display badge only
3. Incumbent state               → likely | unknown
4. Seven category scorers        → capability, specialty, scope, duration,
                                   complexity, agency, location
5. Soft-certification bonus      → +0.05 per preferred cert held, max +0.15
6. Aggregate                     → weighted average of the known categories
                                   + bonus, clamped to 0..1, ×100, rounded
7. Win probability               → same raw score × incumbent multiplier
8. Sub track (always computed)   → its own breakdown, score and eligibility
9. Tier
```

If any hard gate fails, the returned `score` and `winProbability` are
both 0 and the tier comes from the sub track (or `not_eligible`). The
category breakdown is still returned.

## Hard gates

Each gate fires **only when the RFP exposes the relevant field**. An
empty field means "we don't know," not "no requirement." Any failed
gate makes `primeEligible` false. Only the travel limit also blocks
the sub track, since the vendor won't travel there in any role; the
other five leave sub eligibility to be decided separately (see
[Sub track](#sub-track)).

| Gate | RFP field | Fails when |
|---|---|---|
| License class | `rfp_cache.licenses_required`, or the wording in `raw.licenses_required` for rows synced before that column was filled | The vendor holds none of the classes an entry accepts |
| Certifications | `rfp_cache.certifications_required` | A recognized certification is required and the vendor holds neither it nor one that satisfies it |
| Set-aside | `rfp_cache.set_aside_lockout` | The vendor qualifies for none of the listed set-asides, and every one of them is readable |
| Travel limit | `rfp_cache.location` (falling back to the agency), against profile `work_areas` rows with `is_hard = true` | The location can be placed and is outside the limit |
| Past gov experience | `rfp_cache.requires_past_gov_exp = true` | `profiles.gov_experience` is empty or only `none` |
| Industry (NAICS) | `rfp_cache.naics_codes` | No profile NAICS code reaches 0.5 substitutability against the RFP's primary code |

Security clearances are not gated. Profiles don't record them, so they
appear on the RFP page as a requirement for the vendor to check.

### License class

[`lib/license-classes.ts`](../front_end/src/lib/license-classes.ts)
turns free text into the class codes a user can pick in onboarding
(`A`, `B`, `B-2`, the `C-` classes, `PE`, `DIR`). It is shared by the
`rfp_cache` populator and the gate.

- Each stored entry must be met. An entry like `A or C-12` is met by
  holding either class.
- Mixed wording is split on "and": `(C-10 or C-20) and C-36` becomes
  two entries, `C-10 or C-20` and `C-36`.
- Recognized wordings include `Class A`, `Class A or B`,
  `License Class: A`, `General Engineering Contractor (A)`,
  `CSLB A License`, `C10`, `C 10` and `B-2`. Inside a sentence, a bare
  `A` is read as a class only after a word like `CSLB` or `State`,
  because "a license" is ordinary English: "A valid California
  Contractor License" names no class.
- `Class A` / `Class B` are ignored when the text mentions `CDL` or
  `driver`, since those are commercial driver's licenses.
- Text with no recognizable class never fails the gate. It is listed in
  `requirementsToCheck` instead.

### Certifications

[`lib/certifications.ts`](../front_end/src/lib/certifications.ts)
matches by **what the vendor holds**. The profile's hard/soft label
only controls how the profile page groups a certification; a held
certification counts either way.

- RFP text is parsed to the canonical IDs in
  [`lib/onboarding-data.ts`](../front_end/src/lib/onboarding-data.ts),
  so "DBE", "Disadvantaged Business Enterprise (DBE)" and "ISO/IEC
  27001:2022" all resolve.
- The vendor's held set is every profile certification's canonical ID,
  plus anything parsed from its display name (covers typed-in and
  document-extracted entries), plus `dir` when the profile holds a
  `DIR` license.
- Text naming several certifications ("DBE/MBE") is met by holding any
  one of them.
- A narrower certification satisfies a broader one: `mb` → `sb`;
  `sb` or `mb` → `sb_pw`; `sdvosb` → `vosb`; `edwosb` → `wosb`. Not
  the reverse.
- Forms signed with the bid (lobbying, debarment, non-collusion,
  drug-free workplace, affirmative action, equal employment) are never
  missing.
- Each requirement resolves to `met`, `missing` or `unrecognized`.
  Only `missing` fails the gate. `unrecognized` text is listed in
  `requirementsToCheck` for the user to judge.

### Set-aside

Qualifying for **any one** listed set-aside is enough.

- A label containing "partial" is always met: only part of the work is
  reserved.
- "Total Small Business Set-Aside" and "Small Business Set-Aside" are
  met by any of `sb`, `mb`, `8a`, `hubzone`, `sdvosb`, `vosb`, `wosb`,
  `edwosb`. Narrow programs (8(a), HUBZone, SDVOSB, WOSB, EDWOSB)
  require that specific certification.
- If the vendor meets none and at least one label can't be read, the
  gate does **not** fail. The unreadable one might be the one they
  meet, so the whole list goes to `requirementsToCheck`.

### Travel limit

The travel limit is one setting for the whole work area list: "I won't
travel more than X miles outside these places." It is stored on each
`work_areas` row as `is_hard` and `radius_miles`. `travelLimit` reads
them as one, so on older profiles where only some rows were marked, it
applies to every row with the widest radius. Off by default.

1. Pick the location to match on (`matchableLocation` in
   [`lib/geo-matching.ts`](../front_end/src/lib/geo-matching.ts)): the
   RFP's own location if it names a California city, county or region
   or another state; otherwise the agency, if it is a "City of",
   "Town of" or "County" agency that can be placed.
2. If a location was found, it must be in a listed place or within the
   radius of one (`isWithinTravelLimit`). Distance is measured between
   the centers of the two places. Oakland at 0 miles does not let
   Fremont through, but an RFP that names only Alameda County is kept. An RFP that says only "Bay Area"
   is kept if a listed place is in the Bay Area.
3. If nothing can be placed ("City Hall", a street name, plain
   "California"), the gate does not fail. Unless the text directly
   matches a listed place, the RFP is flagged with
   `Work location: <text>` in `requirementsToCheck`.

An RFP outside the limit is `not_eligible`: prime and sub scores are both
0, and so is Location.

### Industry (NAICS)

The primary code is the first RFP code that exists in our catalog.
[`lib/official-naics.ts`](../front_end/src/lib/official-naics.ts) puts
agency-published codes ahead of LLM-picked ones, and moves published
codes outside the catalog to the end so they can't rule everyone out.
The gate passes when either side has no codes.

### Requirements shown on the RFP page

`hardRequirements(profile, rfp)` returns one row per requirement
(License, Certification, Set-aside, Clearance, Work location,
Experience, Industry) with status `met`, `missing` or `unrecognized`,
in the RFP's own wording. It uses the same checks as the gates, so a
`missing` row appears exactly when prime is blocked. `/api/match/[rfpId]`
computes it on each request; it is not part of the cached result. The
page shows these rows in its Eligibility section, where `unrecognized`
reads "Confirm".

## Scored categories

Weights (`WEIGHTS` in `matching-v2.ts`, sum 1.0):

| Category | Weight | Scorer |
|---|:-:|---|
| Capability | 0.35 | NAICS substitutability. Best match of any profile code against the RFP's first code × 0.75, plus best match against any other RFP code × 0.25, and never less than the first-code match alone. ≥0.85 strong, ≥0.55 partial, ≥0.30 weak; below that the score is fixed at 0.1 |
| Scope | 0.15 | `estimated_value_usd` against the profile's min/max. In band 1.0, and no maximum means no upper limit; below half the minimum or above 1.5× the maximum 0.2; otherwise 0.6 |
| Specialty | 0.20 | How close the RFP's scope is to the vendor's work, by embedding: 0.6 × the nearest specialty (their bread and butter) + 0.4 × the nearest specialty or capability (see below). ≥0.7 strong, ≥0.4 partial, ≥0.15 weak |
| Complexity | 0.05 | Tier inferred from `deliverables` count + 2 × NAICS count (≥8 complex, ≥3 moderate, else simple). `simple_only` scores 1.0 on simple and 0.1 otherwise; `any` and `any_with_subs` are unknown: being open to everything says nothing about the RFP |
| Agency | 0.10 | The RFP's agency against `agency_relationships`, allowing for how portals write names ([`lib/agency-match.ts`](../front_end/src/lib/agency-match.ts)). Prime with strength ≥4 scores 1.0, other prime 0.7, sub 0.5, anything else 0.2. An agency that isn't on the list scores 0; an empty list is unknown |
| Location | 0.10 | `matchWorkAreas` against all work areas (see below). No match, or outside the travel limit, scores 0 |
| Duration | 0.05 | Months parsed from the description ("18 months", "2 years"). With a `short` preference: ≤6 months 1.0, ≤12 months 0.6, longer 0.2. Other preferences are unknown |

A category returns a null score ("neutral") when either side lacks the
data: no NAICS codes, no disclosed value, no scope preference, no
location, and so on. Null categories are dropped from both the
numerator and the denominator:

```
average = Σ(score × weight) / max(Σ(weight), 0.5)      over categories with a score
score   = round(clamp(average + softBonus, 0, 1) × 100)
```

The 0.5 floor is `MIN_KNOWN_WEIGHT`. When the known categories carry
less than half the total weight, the shortfall counts as zero, so an
RFP where only Complexity is known tops out at 10, not 100. Capability
plus Specialty reach the floor on their own. The sub track uses the same
floor, and the RFP page says when it applies (`isThinlyScored`).

An exact match on the RFP's primary NAICS code always scores 1.0 on
Capability. Secondary codes can add credit but never take it away.

**Location scores** (`matchWorkAreas`, best across the vendor's areas):

| Match | Score |
|---|:-:|
| RFP location text contains the work area name | 1.0 |
| Within the area's radius, at half the radius or less | 0.95 |
| Area is a county and the RFP is in it | 0.95 |
| Statewide California area | 0.9 |
| Area is a region (Bay Area, Central Valley, …) containing the RFP's county | 0.9 |
| Within the area's radius | 0.85 |
| Area is a city in the same county as the RFP | 0.85 |
| Outside the radius, but the RFP names only a county and it is the area's county | 0.8 |
| Within 35 miles of an area with no radius set | 0.75 |
| Same metro region, or the RFP names only a region the area is in | 0.65 |

≥0.85 is strong, ≥0.6 partial, below that weak. If the stated location
doesn't match and neither it nor the agency can be placed, Location is
unknown instead of 0.

**Specialty.** `scoreSpecialty` compares the RFP's embedding with each
specialty and capability on the profile
([`lib/scope-similarity.ts`](../front_end/src/lib/scope-similarity.ts)).
The closest specialty makes up 60% of the score, and the closest term of
either kind the other 40%, so work that only matches a capability can't
score above 0.4. A profile with no specialties is scored on its
capabilities alone.
NAICS 237990 covers levees, dredging and marinas alike; Capability
scores the code, Specialty scores the work.

- The 60/40 split comes from one blind test (2026-12-21): 103 local RFPs
  labeled by Claude for a concrete contractor. Anything from 50/50 to 70/30
  ranked about equally well, and better than treating every term alike.
  It's one company, so recheck it against real users' saves and ratings.
- Raw cosine puts related and unrelated pairs all between 0.55 and 0.75.
  Subtracting the average vector of each side first
  (`src/data/embedding-means.json`) removes what they share.
- The centered cosine then maps to a score: 0.10 or less is 0, 0.40 or
  more is 1. Set from 513 RFPs against a quarter of the NAICS titles
  (2026-12-21): 90% of unrelated pairs fall below 0.09, and the closest
  tenth of same-industry pairs are above 0.42.
- After changing the embedding model or `buildRfpEmbeddingText`, rerun
  `scripts/embedding-means.ts`, recheck those two cutoffs and bump
  `MODEL_VERSION`.

**Advantages.** `findAdvantages` adds a bonus for credentials that thin
out the competition, up to 0.15 in total. It raises the prime score and
win probability, and the RFP page lists each one.

| Advantage | Bonus |
|---|:-:|
| The vendor's own certification meets a set-aside or preference the RFP lists (partial ones count) | 0.05 |
| The RFP requires a specialty `C-` license the vendor holds. A, B and DIR don't count, nor does "A or C-12" | 0.03 |
| Each held certification named in `raw.preferred_certs` (nothing writes this field today) | 0.05 |

## Embeddings

[`lib/embeddings.ts`](../front_end/src/lib/embeddings.ts) embeds
specialties, capabilities and RFPs with Voyage-3-large (1024
dimensions) and stores the vectors in pgvector columns. The RFP text is
built from labeled sections: title, scope summary, description,
deliverables, NAICS titles and the attachment summary. Embeddings are
refreshed after each scrape sync, after a critic correction, and when a
specialty or capability is added. The sync clears an RFP's embedding when
the text behind it changes, so only those rows are embedded again. A full rescore of a user also fills in
any of theirs that are missing, then scores again.

The Specialty scorer reads them. Without an embedding on either side,
Specialty is unknown. The per-source confidence multipliers in
Architecture-v2 § 9.4 are not implemented. The same embedding helper is
used offline to propose candidate pairs for the NAICS substitutes matrix
(`scripts/naics-substitutes/`).

## Incumbent

The spec describes a source-routed state machine
([Architecture-v2 § 10](Architecture-v2.md#10-incumbent-state-machine)).
One path is live:

1. **Text extraction** — if `rfp_cache.incumbent_vendor` is set (the
   scraper's PDF enrichment extracts it), the state is `likely` with a
   fixed confidence of 0.85.
2. Everything else returns `unknown`. The PlanetBids award-history,
   thin-bid-response and distinct-winners paths are stubbed until the
   `rfp_bidders` join is wired in, so `open_field` is never produced.

```
win_probability = raw_score × (1.0 − 0.5 × confidence)   if likely   (× 0.575 today)
win_probability = raw_score                              otherwise
```

A 78-score RFP with a named incumbent shows a win probability of 45.

## Sub track

Always computed, with its own breakdown:

| Category | Weight | Difference from prime |
|---|:-:|---|
| Capability | 0.40 | Best match against **any** RFP code, not weighted toward the first. ≥0.50 strong, ≥0.30 partial, ≥0.15 weak, else 0 |
| Specialty | 0.25 | Same scorer |
| Location | 0.25 | Same scorer |
| Agency | 0.10 | Same scorer |

`subEligible` is true when Capability, Location or Agency is strong or
partial. Specialty alone doesn't count. The only hard gate that applies
is the travel limit, which makes the vendor ineligible with a score of
0. There is no soft bonus, and the incumbent multiplier is not applied.

## Output

```json
{
  "score": 78,
  "winProbability": 45,
  "tier": "excellent",
  "primeEligible": true,
  "subEligible": true,
  "incumbent": {
    "state": "likely",
    "confidence": 0.85,
    "source": "text_extraction",
    "namedVendor": "Acme Corp",
    "contractEnd": "2026-06-30"
  },
  "dataQuality": {
    "sourceId": "caleprocure",
    "hasPdfExtraction": true,
    "hasMarketIntel": false,
    "coverage": "requirements_only"
  },
  "breakdown": [
    {
      "category": "Capability",
      "status": "strong",
      "score": 0.9,
      "weight": 0.4,
      "detail": "You work in the RFP's primary industry, Poured Concrete Foundation and Structure Contractors (NAICS 238110).",
      "rfpPhrase": "238110 Poured Concrete Foundation and Structure Contractors",
      "profileClaim": "238110"
    }
  ],
  "subTrack": { "eligible": true, "score": 71, "breakdown": [] },
  "gateFailures": [],
  "requirementsToCheck": [],
  "softBonus": 0,
  "weightsVersion": "hand-tuned-2",
  "modelVersion": "matching-v2.3"
}
```

Tiers: `score ≥ 75 → excellent`, `≥55 → strong`, `≥35 → moderate`,
`≥15 → low`, otherwise `minimal`. When prime is blocked the tier is
computed from the sub-track score if `subEligible`, otherwise it is
`not_eligible`.

`dataQuality.coverage`: `hasPdfExtraction` is true when the RFP has
licenses, certifications or deliverables; `hasMarketIntel` when it has
a prospective-bidder or bid count. Both → `full`, only the first →
`requirements_only`, only the second → `market_intel_only`, neither →
`thin`.

`requirementsToCheck`, `advantages`, `softBonus`, `weightsVersion` and `modelVersion`
are absent on results cached before those fields existed.

## Source visibility

[`lib/rfp-source-visibility.ts`](../front_end/src/lib/rfp-source-visibility.ts)
filters what users can see. Scrapers still write every source to
`rfp_cache`.

- Sources whose ID starts with `planetbids_` are hidden from scoring,
  the match list, the detail route and the impression log. PlanetBids
  is paused pending a conversation with the vendor about gated
  attachments.
- LA RAMP bids marked closed (`raw.status = 'closed'`) are left out of
  the match list. Many are open "continuously" with deadlines years
  away, so the deadline check alone never drops them.

## Live match cache

Scoring every open RFP for a user on each page load is wasteful, so
results are cached in `match_state`:

| Column | Purpose |
|---|---|
| `cached_score`, `cached_tier`, `cached_win_probability`, `cached_incumbent_state` | Headline numbers; the list sorts on `cached_score`, then deadline |
| `match_data` (JSONB) | Full `MatchResult` including the breakdown; hydrates the list and detail page without recomputing |
| `scored_at` | Audit |

The rescore worker
([`lib/match-rescore.ts`](../front_end/src/lib/match-rescore.ts)) is
the **sole module that writes** the cached columns. It scores RFPs with a future
deadline from visible sources.

Read paths:

- `GET /api/match` returns up to 1,000 cached rows. If the user has no
  cached rows at all, it scores live for that request, sets
  `profiles.match_scores_pending_since`, and runs a full rescore after
  the response.
  If any row was scored by an older `MODEL_VERSION` or
  `WEIGHTS_VERSION`, it returns the old scores, sets the same flag and
  rescores that user after the response.
- `GET /api/match/[rfpId]` always scores live, so the score agrees with
  the eligibility rows. If the cached result differs, it is replaced
  after the response.

Rescore triggers:

- Any profile change: the profile, specialties, capabilities, licenses,
  certifications, work areas, agency relationships, or an accepted or
  edited contract claim
  ([`lib/match-rescore-trigger.ts`](../front_end/src/lib/match-rescore-trigger.ts)).
  While the user is still in onboarding the rescore is skipped; Finish
  runs it once.
- The scrape sync (`/api/cron/sync-rfp-cache`), for RFPs refreshed in
  that run plus any older RFPs it tagged, after tagging and embedding.
- A Sonnet critique that changes NAICS tags (which also nulls the
  embedding so it is recomputed first).
- A full rebuild via `POST /api/cron/rebuild-match-state`. Run this
  after changing `WEIGHTS` or scorer logic.
- Two local scripts rescore as their last step:
  `scripts/load-local-events.ts` (loads scraper `--json-out` files
  into `rfp_cache`; refuses a non-local database unless
  `ALLOW_DB_HOST` names that host) and `scripts/seed-demo-profile.ts`.

User-action endpoints (status changes, feedback, saves) **never**
write to the cached columns, only to `feedback_*`, `match_score`,
`match_tier`, `status`, `status_changed_at` and `viewed_at`.

## NAICS tagging pipeline

The matcher reads `rfp_cache.naics_codes`. That column and
`rfp_cache.scope_summary` are produced by the tagging pipeline that
runs after each scrape:

1. [`lib/rfp-tagger.ts`](../front_end/src/lib/rfp-tagger.ts) — Haiku
   4.5 reads each RFP's title, description (first 1,500 characters) and
   attachment summary (first 800) and emits `primary_naics` (one
   6-digit code), `secondary_naics` (0-4 codes) and `scope_summary`
   (1-2 sentences in vendor-facing language). The full 1,012-code
   NAICS catalog is cached in the system prompt so Haiku picks from a
   known list. Codes the agency published are placed first.
2. [`lib/rfp-tag-critic.ts`](../front_end/src/lib/rfp-tag-critic.ts) —
   Sonnet 4.6 audits each Haiku tagging once. When it disagrees, it
   overrides the tags and nulls the row's embedding. It sets
   `naics_critiqued_at` regardless of agreement so the same row isn't
   re-audited.

The 2026-05-25 backfill measured ~32% wrong tags from the old regex
`infer_capabilities` and ~41% Sonnet-vs-Haiku disagreement.

The substitutability matrix behind Capability and the Industry gate is
`src/data/naics-substitutes.json`: 996 source codes and 7,468 directed
entries, generated and audited by `scripts/naics-substitutes/`. It is
directed on purpose. A general contractor (236220) can cover plumbing
(238220); a plumber cannot prime a general building contract.

## Citations

A breakdown row may carry:

- `rfpPhrase` — what the RFP side of the match was. For Capability this
  is the NAICS code and title, and for Specialty the RFP's title.
- `profileClaim` — the profile value that matched: a NAICS code, a
  specialty or capability, an agency relationship, or a work area.
- `profileClaimSource` — reserved for the contract that evidenced the
  claim. No scorer sets it yet.

Every row also has a plain-language `detail` string. The detail page
(`/matches/[rfpId]`) renders all of them; the list shows the first
strong or partial row that has a citation.

## Match feedback

Good / bad thumbs write to:

- `match_state.feedback_rating`, `feedback_reason`, `feedback_at`
- A snapshot of `match_score` and `match_tier` at the moment of
  feedback. (`win_probability` and `incumbent_state` snapshot columns
  exist but are not written.)

The snapshot is essential. When the algorithm changes, raw scores
become meaningless, but the snapshot lets us answer "of all matches
we showed at 75+ that users thumbed down, what categories were
weak?"

## Learned weights and exploration

Every card a user sees and every action they take is logged to
`match_impressions` and `match_outcomes`, stamped with
`WEIGHTS_VERSION` (`hand-tuned-2`) and `MODEL_VERSION`
(`matching-v2.3`). A Bayesian choice model can fit weights to that log
(`npm run weights:train`). See
[Matching Fine-Tuning](Matching-Finetuning) for how it works.

What this means for scoring today:

- **Displayed scores always use the hand-tuned `WEIGHTS`.** Training is
  run by hand and produces a report. Promoting learned weights means
  editing `WEIGHTS`, bumping `WEIGHTS_VERSION` and rebuilding the cache.
  A unit test fails if the weights change without the version.
- **A saved posterior only affects exploration slots**, and exploration
  is off: `matching.exploreEvery` in `civitas.config.json` is 0. When
  it is on, `/api/match` attaches an `exploreScore` to each eligible
  row and the list moves one RFP per block into a lower slot. Scores
  shown to the user do not change.
