# Matching Algorithm Fine-Tuning Plan

Companion to [Architecture-v2.md](Architecture-v2.md), [Matching-Algorithm-v2](Matching-Algorithm-v2) and [Matching-Values.md](Matching-Values.md). This is the working spec for replacing the hand-picked dimension weights in v2 with empirically learned ones, using a feedback loop driven by user application behavior and (secondarily) scraped bid history. Edit freely.

**Status (2026-12-21).** Part of this plan is built. The sections marked "What is implemented" (§ 3.0, § 4.0) and the first half of § 5.3 describe the code; everything else is the original design, kept for the reasoning behind it.

| Piece | State | Where |
|---|---|---|
| Impression and outcome logging | Built, live | § 3.0. [match-learning-log.ts](../front_end/src/lib/match-learning-log.ts), [impression-tracker.ts](../front_end/src/lib/impression-tracker.ts), `POST /api/match/impressions`, migrations `0012` and `0013` |
| Weight model (Bayesian choice model) | Built | § 4.0. [match-weight-model.ts](../front_end/src/lib/match-weight-model.ts) |
| Training script | Built, run by hand | § 4.0. `npm run weights:train` ([train-match-weights.ts](../front_end/scripts/train-match-weights.ts)) |
| Simulation of how much data is needed | Built | § 4.0. `npm run weights:simulate` ([simulate-match-learning.ts](../front_end/scripts/simulate-match-learning.ts)) |
| Stored posterior | Built | `match_weight_posteriors`, read and written by [match-weight-posterior.ts](../front_end/src/lib/match-weight-posterior.ts) |
| Exploration slot | Built, switched off | § 5.3. [match-exploration.ts](../front_end/src/lib/match-exploration.ts); `matching.exploreEvery` is 0 |
| Learned weights in displayed scores | **Not built.** Scores use the hand-tuned `WEIGHTS` until someone edits them | § 4.0 |
| Scheduled training, canary rollout, promotion gates | Not built | § 7, § 8 |
| NDCG / recall / calibration / per-cohort metrics | Not built. The training report compares held-out log loss and top-pick rate only | § 8 |
| Scraped bid labels | Not built | § 3.3, § 6.2 |
| Personalization, cold-start bootstrap | Not built | § 4.3, § 9 |
| `dismissed` action, `expired` sweep | Not built. `expired` can be derived (§ 3.0) | § 3.2 |

---

## 1. Principles

1. **The score is the policy, the application is the label.** For every match shown to a user, log the dimension sub-scores as features and `applied?` as the label. The dimension weights are then whatever logistic regression coefficients best predict that label.
2. **Bidding, not winning, is the match-quality signal.** Among 100 RFPs a contractor pursues, all 100 were "good fits in their judgment." The 3 they win are dominated by price, relationships, and luck — not match quality. So `applied_rfp_ids` (in-app) and `BidResult` / `ProspectiveBidder` (scraped) are training labels. `Award.winner` is not.
3. **Implicit feedback is logged feedback.** We never replay user actions through the model. Every learning decision is made from append-only event logs with the full context that produced the original decision.
4. **Bias correction is non-optional.** Untreated, exposure / position / feedback-loop biases will drive weights toward whatever we already rank highly. Logging discipline + a small randomized exploration slot are required, not nice-to-have.
5. **Awards are features, not labels.** Award data feeds incumbent detection, agency-relationship strength, sub-on-prime mining, and cold-start seeding — not weight training.
6. **Explainability survives the rewrite.** Learned weights replace guessed weights, but the v2 contract that every match carries per-component citations stays untouched. A learned weight is still a weight; the per-dimension breakdown still renders.
7. **Eval before deploy.** No weight rollout ships without beating the current weights on a held-out time-split eval set. Weight changes are gated on offline metrics + a guarded online A/B.

---

## 2. What we're optimizing

**Objective:** maximize the probability that a match shown to a user is one they choose to pursue.

Operationally, "pursue" is a 3-tier label, in order of strength:
- **Strong positive** — `rfp_id ∈ applied_rfp_ids` (user committed)
- **Medium positive** — `rfp_id ∈ in_progress_rfp_ids` (user started but hasn't committed)
- **Explicit positive** — `MatchFeedback.rating == "good"` ([user-data.ts:62](../front_end/src/lib/user-data.ts))
- **Explicit negative** — `MatchFeedback.rating == "bad"`
- **Implicit negative** — viewed in dashboard, scrolled past, no action within N days

`MatchFeedback` already carries `match_score` at the moment of feedback ([user-data.ts:62](../front_end/src/lib/user-data.ts)) — this is exactly what we need for label/feature alignment. We extend it to also carry the dimension breakdown.

> **Today:** the `applied_rfp_ids` / `in_progress_rfp_ids` lists above are v1 names. The tracker status now lives in `match_state.status` (`saved`, `in_progress`, `bid_submitted`, `won`, `lost`, `no_bid`), and `bid_submitted` is logged as the outcome `applied`. The dimension breakdown is not added to `MatchFeedback`; it is logged per impression instead (§ 3.0). The label weights the model actually uses are in § 4.0.

**What we are explicitly not optimizing:**
- Win rate (too sparse, too confounded — see § 1.2)
- Click-through on the match card (too noisy; clicking ≠ pursuing)
- Time spent on the match page (proxy at best)

---

## 3. Data model

### 3.0 What is implemented

`match_impressions` and `match_outcomes` exist ([schema.ts](../front_end/src/db/schema.ts)), written by [match-learning-log.ts](../front_end/src/lib/match-learning-log.ts). [impression-tracker.ts](../front_end/src/lib/impression-tracker.ts) decides on the client what counts as shown. Where this differs from the original SQL below, the code wins:

- **"Shown" means seen.** A card is logged once it has been at least half on screen for one second, not when the list is fetched. Once per RFP per page visit, unless a rescore changes its result. Saving or rating from a card counts as having seen it. The client batches cards and posts them to `POST /api/match/impressions` after 3 seconds, at 50 cards, or when the tab is hidden.
- **The server fills in the features.** The client sends only `rfpId`, `resultKey`, `position` and `exploration`. Category scores come from the cached `match_state.match_data`, or from a live `matchV2()` when the cached result has no version stamps. A batch holds at most 50 items (`kpi.maxBatchSize`) and the endpoint is rate-limited per user (`kpi.rateLimit`, 60 requests a minute).
- **Surfaces are `matches`, `matches_sub`, `detail` and `detail_sub`.** On the `_sub` surfaces (list in subcontractor mode, Sub tab) the user saw `sub_score`, not `score_total`; keep them out of prime weight training. Opening the other tab logs another impression. Detail-page views have no position. They cover users arriving from the roundup email. The email itself isn't logged.
- **Category scores are nullable.** null means the matcher treated the category as unknown and left it out of the average. Training must handle this explicitly, not as 0. `score_description` is gone because the matcher no longer has that category.
- **Extra columns:** `soft_bonus` (added after the weighted average), `tier`, `sub_score` and `rfp_deadline`. When `gates_passed` is false, `score_total` is 0 and says nothing about the weights.
- **Stale rows are skipped.** The page sends back a key identifying the exact result it displayed. If a rescore changed any logged feature before the write, the row is dropped.
- **Outcomes:** `saved`, `in_progress`, `applied`, `won`, `lost`, `no_bid`, `status_cleared`, `thumbs_up`, `thumbs_down`, `feedback_removed`. They are written by `PATCH /api/user/rfp-status/` on every status change and rating. The log is append-only, so a changed mind is a later row. Use the latest one.
- **Attribution:** an outcome links to an impression of the track (prime or sub) the user was viewing, preferring list impressions over detail ones, then the latest. Actions from pages that show neither track (the tracker) skip the track preference. Reason edits and undos keep the link of the action they revise, even if the user has switched tracks. Null if there is no impression.
- **No `expired` sweep.** Derive it: an impression with `rfp_deadline < now()` and no outcome for that user and RFP. `dismissed` has no UI yet.
- **`visit_id`** groups the cards seen in one visit to the list page under one set of filters and sort. Changing either starts a new one. Cards sharing it were on offer together. Null on detail views and on rows from before the column existed.
- **Versions** are the `WEIGHTS_VERSION` and `MODEL_VERSION` constants in [matching-v2.ts](../front_end/src/lib/matching-v2.ts), currently `hand-tuned-2` and `matching-v2.2`. Bump them when weights or scorer logic change. Each user is then rescored the next time they open `/matches`, or run `/api/cron/rebuild-match-state/` to do everyone at once. A unit test fails if the weights change alone.
- **Hidden sources are never logged.** Impressions for `planetbids_*` RFPs are dropped on the server, the same as everywhere else users read RFPs.
- **Logging never breaks a request.** Both writers catch their own errors, including the tables not existing yet.

### 3.1 Match impression log

*Original design. The table that shipped is `matchImpressions` in [schema.ts](../front_end/src/db/schema.ts); § 3.0 lists the differences.*

Every time a match is rendered to a user, we write one row. This is the training corpus.

```sql
CREATE TABLE match_impressions (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id             UUID NOT NULL REFERENCES users(id),
    rfp_id              TEXT NOT NULL,
    rfp_source          TEXT NOT NULL,                  -- 'cal_eprocure' | 'planetbids' | ...
    shown_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    position            INT NOT NULL,                   -- rank in the user's match list (1 = top)
    surface             TEXT NOT NULL,                  -- 'dashboard' | 'email' | 'search' | 'exploration'
    score_total         REAL NOT NULL,                  -- the v2 score the user saw
    score_specialty     REAL NOT NULL,
    score_capability    REAL NOT NULL,
    score_scope         REAL NOT NULL,
    score_agency        REAL NOT NULL,
    score_location      REAL NOT NULL,
    score_complexity    REAL NOT NULL,
    score_duration      REAL NOT NULL,
    score_description   REAL NOT NULL,
    gates_passed        BOOLEAN NOT NULL,               -- did all hard gates pass
    weights_version     TEXT NOT NULL,                  -- which weight vector produced this score
    model_version       TEXT NOT NULL,                  -- end-to-end pipeline version (incl. embedding model)
    is_exploration      BOOLEAN NOT NULL DEFAULT false, -- was this in the randomized exploration slot
    data_quality        TEXT NOT NULL                   -- from Architecture-v2.md § 2: 'full' | 'limited' | 'thin'
);

CREATE INDEX idx_match_impressions_user_rfp ON match_impressions (user_id, rfp_id);
CREATE INDEX idx_match_impressions_shown_at ON match_impressions (shown_at);
```

Notes:
- One row per (user, rfp, surface, shown_at). If a user views the dashboard twice, two rows. Position bias correction needs per-impression position.
- `weights_version` and `model_version` are essential. When we retrain, we need to know which rows came from which policy.
- `is_exploration = true` rows are unbiased and disproportionately valuable for training.

### 3.2 Match outcome log

*Original design. The table that shipped is `matchOutcomes` in [schema.ts](../front_end/src/db/schema.ts). `impression_id` is nullable there, and neither `expired` nor `dismissed` is written (§ 3.0).*

A separate table for outcomes. We never UPDATE an impression — we INSERT outcomes. This makes the log append-only and replayable.

```sql
CREATE TABLE match_outcomes (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    impression_id       UUID NOT NULL REFERENCES match_impressions(id),
    user_id             UUID NOT NULL REFERENCES users(id),
    rfp_id              TEXT NOT NULL,
    outcome             TEXT NOT NULL,                  -- 'applied' | 'in_progress' | 'thumbs_up' |
                                                         -- 'thumbs_down' | 'dismissed' | 'expired'
    outcome_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    reason              TEXT                            -- free-text from MatchFeedback.reason if applicable
);

CREATE INDEX idx_match_outcomes_impression ON match_outcomes (impression_id);
CREATE INDEX idx_match_outcomes_user_outcome ON match_outcomes (user_id, outcome);
```

- `expired` is written by a daily job for impressions older than the RFP submission deadline that never received any other outcome. Distinguishes "user saw and skipped" from "user never had a chance."
- `dismissed` is an explicit user action (X-button on a match card). Different signal from `expired` or `thumbs_down`.

### 3.3 Scraped bid label table

*Planned. Not built.*

Parallel structure for training rows derived from PlanetBids `BidResult` / `ProspectiveBidder` data. Each row says: this real-world vendor, with this profile, did or did not bid on this RFP. Lets us train on a much larger corpus than just our user base.

```sql
CREATE TABLE scraped_bid_labels (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    vendor_fingerprint  TEXT NOT NULL,                  -- from webscraping/v2 dedup
    rfp_id              TEXT NOT NULL,
    rfp_source          TEXT NOT NULL,
    label               TEXT NOT NULL,                  -- 'bid' | 'prospective_only' | 'won'
    label_strength      REAL NOT NULL,                  -- see § 6.2
    bid_amount_cents    BIGINT,                         -- nullable
    winning_bid_cents   BIGINT,                         -- nullable
    scraped_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_scraped_bid_labels_vendor ON scraped_bid_labels (vendor_fingerprint);
```

This table is hydrated by the scraping post-process (the same job that produces the vendor index in [Architecture-v2.md § 3](Architecture-v2.md)).

---

## 4. The model

### 4.0 What is implemented

A Bayesian choice model, [match-weight-model.ts](../front_end/src/lib/match-weight-model.ts), replaces the plain logistic regression in § 4.1. Where they differ, the code wins. It is pure functions with no I/O; [match-weight-posterior.ts](../front_end/src/lib/match-weight-posterior.ts) does the database work.

**Likelihood.** A conditional logit over the cards a user saw together. For each card in a choice set:

```
matchScore = Σ(w_k × score_k) / max(Σ(w_k), half of all weight)  over known categories  +  softBonus
utility    = scale × matchScore − attention × ln(position)
P(pick)    = softmax(utility) over the choice set
```

`matchScore` is the matcher's own weighted average, so unknown (null) categories drop out the same way (down to the matcher's `MIN_KNOWN_WEIGHT` floor) and learned weights fit straight into `WEIGHTS`. How picky a user is cancels out, because the model only compares cards within one set. `attention` soaks up position bias (§ 5.2), so it is learned alongside the weights instead of being blamed on them. A bad-match rating uses the same model with the sign of `scale` flipped: the card is the worst of the visit.

**Parameters.** Nine: `ln(weight)` for each of the seven categories (capability, specialty, scope, complexity, agency, location, duration), `ln(scale)`, and `attention`. Working in logs keeps weights positive without clipping.

**Prior.** Independent Gaussians centred on the current system:

| Parameter | Prior mean | Prior sd |
|---|---|:-:|
| `ln(weight_k)` | `ln` of the hand-tuned weight | 0.5 |
| `ln(scale)` | `ln(4)` | 1 |
| `attention` | 0.5 | 0.5 |

An sd of 0.5 on a log weight says each weight is probably within about 2.5x of its hand-tuned value until the data says otherwise. The attention prior corresponds to slot 1 getting roughly 2-3x the picks of slot 5.

**Fit.** `fitWeights` climbs to the posterior mode with Newton steps on the Fisher information (step-halving line search, at most 200 iterations), then takes the inverse information at the mode as the covariance (a Laplace approximation). The result is a `Posterior`: a 9-element mean and a 9×9 covariance. With no choices it returns the prior unchanged.

**What counts as a choice set** (`buildChoices`):

- Only impressions on the prime list (`surface = 'matches'`) with `gates_passed`, a `visit_id`, a position, and the current `MODEL_VERSION` are loaded. A visit is one trip to the list under one set of filters and sort.
- A user's history on an RFP is reduced to their final word. `saved`, `in_progress`, `applied`, `won` and `lost` are picks (a lost bid was still a bid). `status_cleared` or `no_bid` erases an earlier pick. A thumbs-up is a pick; a thumbs-down is a dislike; `feedback_removed` erases either.
- Conflicting signals (a bad rating on an RFP the user also saved) give no choice. Neither does an action with no linked impression.
- The pick's visit is the one where the user first acted. A later stage (saved, then applied) raises the weight but does not move the pick.
- The alternatives are the other cards seen in that visit **up to the moment of the pick**, in the version showing at the time, that the user never acted on in that visit or earlier. Cards scrolled to afterwards don't count. If no alternatives remain, there is no choice.
- Label weight: `applied`, `won`, `lost` 1.0; `saved`, `in_progress` 0.5; either rating 0.5. When a pick has both a status and a thumbs-up, the larger weight is used.

**Storage.** `--save` inserts a row into `match_weight_posteriors`: `model_version`, `mean`, `covariance`, the normalized `weights`, `choice_count`, `user_count`, `trained_at`. The table is insert-only. `loadPosterior` reads the newest row for the current `MODEL_VERSION` and falls back to the prior.

**How a posterior is used.** Only for exploration (§ 5.3). Displayed scores keep using `WEIGHTS` in `matching-v2.ts`. To promote learned weights, edit `WEIGHTS`, bump `WEIGHTS_VERSION`, update the unit test that pins them, and rebuild the match cache.

**Running training.** From `front_end/`, with `DATABASE_URL` in `.env.local`:

```bash
npm run weights:train                                # report only; read-only
npm run weights:train -- --exclude=<user id>,<user id>   # leave out team and test accounts
npm run weights:train -- --save                      # also store the posterior
```

Any other argument is an error. The report prints:

1. The number of choices and users, with a warning when one user made more than half of them.
2. A table of current weight, learned weight and 90% interval per category (4,000 posterior draws).
3. A held-out comparison: the model is fitted on what had happened by the 80% mark and tested on later visits. It prints log loss and top-pick rate for the learned weights and for a baseline that keeps the current weights but still learns `scale` and `attention`. This needs at least 30 test choices; below that it says so and skips the comparison.
4. A verdict: keep the current weights (learned log loss is no better), better but review (some weight moved more than 0.10, the § 4.2 budget), or learned weights predict better.

Nothing runs on a schedule, and the script never changes scores.

**How much data it needs.** `npm run weights:simulate` tests the model on made-up users with known preferences. It needs no database and takes about 30 seconds.

```bash
npm run weights:simulate                        # seed 329, one exploration slot in 10
npm run weights:simulate -- --seed=1 --every=10
```

It simulates 40 populations at 0 to 800 picks each, with and without exploration, and reports the share of total weight on the wrong category, how often learned weights predict new picks better than the current ones, and how often the true weight falls inside the 90% interval. With the default seed on 2026-12-21: 18% of the weight is misplaced before any data, 12% after 200 picks, 10% after 400 and 9% after 800. Learned weights beat the current ones in 55-63% of populations at 25-50 picks, 73-78% at 100-200, and 85-88% at 800. The 90% intervals covered the truth 84-88% of the time, so read them as slightly too narrow. This is one run; other seeds will differ. Below about 100 picks, don't promote learned weights. The features are made up (agency and duration are mostly unknown, as in the first production rows), so this is rough guidance, not a forecast.

### 4.1 Form

*Original design, superseded by the choice model in § 4.0. The reasoning for a simple, interpretable model still applies. The matcher now has seven categories; `score_description` no longer exists.*

A logistic regression on the 8 dimension sub-scores plus a small set of bias-correction features:

```
P(positive | x) = σ(
    w_specialty   · score_specialty
  + w_capability  · score_capability
  + w_scope       · score_scope
  + w_agency      · score_agency
  + w_location    · score_location
  + w_complexity  · score_complexity
  + w_duration    · score_duration
  + w_description · score_description
  + w_position    · f(position)
  + w_quality     · g(data_quality)
  + intercept
)
```

Why logistic regression and not gradient-boosted trees / a small NN:

1. **The 8 dimension scores are already non-linear features.** Each sub-score is a hand-engineered semantic match in [0, 1]. Stacking trees on top mostly adds variance, not signal, until we have 100k+ labeled examples.
2. **Coefficients are the deliverable.** We want the output to *be* the new weights in [Matching-Values.md](Matching-Values.md). LR coefficients map cleanly back; tree feature-importances do not.
3. **Explainability is a v2 contract.** "We weight specialty 1.4× more than capability because applications confirm it" is a sentence we can write. Tree-based contributions are not.
4. **It trains in seconds and is trivial to monitor.** No hyperparameter search, no Optuna, no GPU.

If LR plateaus on the eval set, the next step is gradient-boosted trees on the same features with isotonic calibration on top — not a deeper architecture.

### 4.2 The weight transformation

*Original design. The choice model learns log weights, so they are positive by construction, and `weightsFrom` normalizes them to sum to 1. Step 4 survives: the training report flags any weight that moved more than 0.10. Nothing is auto-deployed.*

Logistic regression returns coefficients on an unbounded scale. The matching pipeline expects weights in [Matching-Values.md](Matching-Values.md) that sum to 1.0 across the soft-score dimensions.

The transformation:
1. Take the 8 learned coefficients (excluding intercept and bias-correction terms).
2. Clip negative coefficients to a floor (e.g. 0.01). A learned negative weight on, say, `score_location` would mean "users prefer worse location matches" — almost certainly a bias artifact, not a real preference.
3. Normalize so the 8 weights sum to 1.0.
4. Compare against the current weights. If any single weight moves more than 0.10 in one training run, do not auto-deploy — flag for human review.

The 0.10 / 1.0 ratio is the budget for "drift in one weekly cycle." Bigger movements mean either a real shift in user behavior (worth investigating) or a labeling bug (must be caught).

### 4.3 Personalization

*Planned. Not built. There is one global model.*

Two-stage:
- **Global model** — one weight vector trained on all users. Default for new accounts and for any user with < 20 outcome events.
- **Per-user residual** — a tiny per-user logistic regression that learns adjustments on top of the global score, trained only on that user's outcomes. Activates once a user has ≥ 20 outcome events and has clicked through enough matches to be statistically meaningful.

Personalization is *additive* on the score, not a replacement of weights. A user who applies disproportionately to small-scope work shifts their personal score-space without us having to maintain N independent weight vectors.

---

## 5. Bias corrections

The three biases that will silently corrupt weight learning if untreated.

### 5.1 Exposure bias

Users only apply to RFPs we showed them. If we hide everything below score 60, we never learn that 55 was the right cutoff.

**Treatment:**
- Distinguish "viewed-not-applied" (true negative — user saw it, chose not to pursue) from "not-viewed" (missing data — user never had a chance to evaluate).
- The `match_impressions` table only contains rows we showed. Outcomes joined to impressions = labeled examples. RFPs with no impression for a user = excluded from training, not labeled negative.
- For users who never view their dashboard in a given week, their absence from the log is also missing data, not all-negatives.

### 5.2 Position bias

A match in slot 1 gets ~2–3× more applications than the same match in slot 5, purely from position. Without correction, weights drift toward whatever we already rank highly = self-fulfilling.

*Implemented as the `attention × ln(position)` term in the choice model (§ 4.0). The PBM below is still only an idea.*

**Treatment:**
- Include position as a feature at training time (not at scoring time). The coefficient soaks up the position-attributable lift; the dimension weights end up cleaner.
- Alternative for v2 of the model: a Position Bias Model (PBM) — assume `P(apply | shown, rel) = P(examine | position) × P(apply | rel, examined)`. Fit examination probabilities from the exploration slot data, then divide. More principled, more code.
- Phase 1: position-as-feature. Phase 2: PBM if needed.

### 5.3 Feedback-loop collapse

**Implemented, but off:** `matching.exploreEvery` in [civitas.config.json](../civitas.config.json) is 0. Set it to 10 and one slot in every ten goes to the RFP ranked best by one random draw from the weight posterior (Thompson sampling), out of those that would rank below that block of ten. Never in the first three slots of a block, only in the default best-match sort on the prime track, and never an RFP that fails a hard gate or that the user already saved or rated. The draw is fixed per user per UTC day so the list holds still. Rows are tagged `is_exploration`. They need no 10x weight, because the choice model conditions on what was shown.

How it is wired: `GET /api/match` draws one set of weights from the newest saved posterior (or the prior, if none is saved) and attaches an `exploreScore` to each candidate row ([match-weight-posterior.ts](../front_end/src/lib/match-weight-posterior.ts)). The list page moves the chosen rows with `placeExploration` ([match-exploration.ts](../front_end/src/lib/match-exploration.ts)). Displayed scores never change. Values of `exploreEvery` of 3 or less do nothing.

**It hasn't been shown to help.** Across 225 simulated populations, exploring changed the weight error by under half a point, within noise, for Thompson sampling, random picks and picks where the draw most disagreed with the current score. Ranked lists already vary enough to learn from. It cost nothing measurable either. It is off because users would see slightly out-of-order lists for no proven gain.

The original plan:

Train the model on its own decisions, deploy, train again on the new decisions, repeat. The model learns to reproduce its own scores, not to predict reality. Especially nasty because it looks fine in offline metrics — by definition, the new model agrees with the data it was trained on.

**Treatment:**
- **Exploration slot.** On every match list, ~5% of slots are filled by RFPs ranked by an alternative policy: random within the gate-passing pool, or score + Gaussian noise. Tagged `is_exploration = true` in the log.
- These rows are uniform-sampled from the exposure distribution (ignoring our score), so they're our cleanest training signal. We weight them ~10× in the loss to compensate for being a small fraction of impressions.
- Exploration slots should not be visually distinguishable from regular matches. The user shouldn't know they're in an experiment.

---

## 6. Combining signal sources

We have multiple label sources of varying quality. They get pooled into one training set with per-source weights.

### 6.1 In-app signals

*Original design. The weights the choice model uses are in § 4.0: `applied` / `won` / `lost` 1.0, `saved` / `in_progress` 0.5, either rating 0.5. `dismissed` and `expired` are not used; a card left untouched is simply an alternative in its visit's choice set.*

| Signal | Source | Weight in loss |
|---|---|:-:|
| `applied` | `match_outcomes` | 1.0 |
| `in_progress` | `match_outcomes` | 0.5 |
| `thumbs_up` | `match_outcomes` | 0.5 |
| `thumbs_down` | `match_outcomes` | 0.5 (negative label) |
| `dismissed` | `match_outcomes` | 0.3 (negative label) |
| `expired` (no action) | daily sweep | 0.2 (negative label) |

Why thumbs is weighted equal to in-progress and not higher: thumbs is a deliberate explicit action but it's also rare and over-represents users who like to give feedback. `applied` is the actual product objective.

### 6.2 Scraped bid signals

*Planned. Not built.*

PlanetBids `BidResult` and `ProspectiveBidder` data gives us label rows for vendors who never signed up for Civitas. We materialize a synthetic profile for each scraped vendor (using the `Vendor` enrichment from the webscraping branch) and treat their bids as positive labels.

| Signal | Source | Weight in loss |
|---|---|:-:|
| Vendor submitted a bid (`BidResult`) | `scraped_bid_labels` | 0.7 |
| Vendor on `ProspectiveBidder` list only | `scraped_bid_labels` | 0.3 |
| Synthetic negative (random RFP same agency, same period) | sampling job | 0.4 |

Three caveats on scraped data:
1. **Synthetic profiles are noisy.** A vendor's profile derived from past `Vendor` blocks is less reliable than a Civitas user's reviewed profile. Hence the discount from 1.0 to 0.7.
2. **Negative sampling is hard.** A vendor who didn't bid might have been busy / not registered with that agency / unaware. Best proxy: vendors who *are* registered on the same portal but didn't bid this specific RFP. Same agency, similar period — controls for some confounders.
3. **Selection bias by source.** PlanetBids vendors skew toward firms that have already invested in the platform. Use scraped data to shape the global model, not to drive thresholds for individual users.

### 6.3 Source weighting summary

*Original design. Today there is one source (in-app), each choice carries its label weight, and exploration rows get no extra weight.*

```
loss = sum over rows of (
    source_weight[row.source]
  · label_weight[row.label]
  · binary_cross_entropy(predicted, label)
)
```

Source weights:
- In-app: 1.0
- Scraped: 0.6 (penalty for synthetic profile noise)
- Exploration-slot in-app: 1.0 × 10 (de-bias correction)

---

## 7. Training pipeline

*Planned. Today training is `npm run weights:train`, run by hand against the database in `.env.local` (§ 4.0). There is no schedule, no canary and no automatic promotion. Snapshots go to `match_weight_posteriors`, not the `matching_weights` table named below.*

### 7.1 Cadence

Weekly, every Monday 02:00 UTC. Cadence is set to:
- Roughly match the rate at which dimension weights might shift (rare).
- Match user attention cycles (most users review matches in batches at week start).
- Be infrequent enough that any deploy is preceded by 5 days of online monitoring.

### 7.2 Pipeline stages

1. **Materialize training set.** Join `match_impressions` ⨝ `match_outcomes` for the past 90 days; union with `scraped_bid_labels` from same window. Time-split: last 14 days = test, prior 76 days = train.
2. **Bias-correct.** Drop impressions older than the corresponding RFP deadline (likely never had a real chance). Apply per-source label weights (§ 6.3).
3. **Fit model.** Logistic regression, L2 regularization, no class balancing (label-weight already handles it). Holdout-tuned regularization.
4. **Transform to weights.** § 4.2.
5. **Offline eval.** § 8. Gated metrics: NDCG@10, recall@20, calibration error, and per-cohort metrics.
6. **Snapshot.** Write `weights_version_YYYYMMDD` to a `matching_weights` table. Never overwrite; always insert.
7. **Promote.** If offline metrics beat current weights and no per-cohort metric drops more than 5%, promote to the canary slot.
8. **Canary.** 10% of users use new weights for 7 days. Compare apply-rate, dismissal-rate, time-to-application against control.
9. **Roll out or roll back.** If canary metrics non-inferior or better, full rollout. If worse on any guarded metric, revert and open an investigation.

### 7.3 Where it runs

Lambda is wrong for this — training takes a few minutes on CPU but needs Postgres connectivity and produces a model artifact. Two options:

- **ECS Fargate task** — scheduled by EventBridge, reads from RDS, writes weights table + S3 model artifact. ~$0.05/run.
- **GitHub Action** — runs the same script, fewer moving parts, but needs an outbound RDS path or a snapshot.

Default to ECS Fargate to keep the data plane in-VPC.

---

## 8. Evaluation

The v2 spec has no evaluation framework. This is the part that closes that gap.

*Partly built. The training report does a time split (first 80% of choices to train, later visits to test) and compares held-out log loss and top-pick rate against the current weights. NDCG, recall, calibration, per-cohort breakouts, the promotion gate and the canary are not built.*

### 8.1 Time-split eval set

Hold out the most recent 14 days of impressions + outcomes. Never train on this. Metrics:

- **NDCG@10 per user** — does the new ranking surface positives higher than negatives in their list. Primary metric.
- **Recall@20 per user** — within the top 20 matches shown, what fraction of all positives were captured. Secondary.
- **Calibration error** — for matches scored in [0.7, 0.8], is the actual apply rate ~75%? Reliability diagrams. Important for thresholding decisions.
- **Per-cohort NDCG@10** — same metric, broken out by:
  - Contractor size band (revenue or employee count from profile)
  - Region (state, county)
  - Primary NAICS bucket
  - Account age (new vs established)

Per-cohort is the priority-list discipline — without it we'd silently optimize for whoever is most active, drifting away from the SMB target audience.

### 8.2 Promotion gate

A new weight vector promotes only if:
1. Global NDCG@10 ≥ current weights.
2. No cohort drops more than 5% on NDCG@10.
3. Calibration error doesn't degrade by more than 0.05 in any score bucket.
4. No single learned weight differs by more than 0.10 from current (else flag for review, don't auto-promote).

Failing any gate = the run produces a snapshot but does not promote.

### 8.3 Online metrics during canary

- **Apply rate** — applied / shown. Primary.
- **Time-to-application** — for applied matches, how soon after first impression. Faster = better surfacing.
- **Dismissal rate** — explicit X-button rate. Increase = users seeing more bad matches.
- **Per-cohort apply rate** — same SMB-protection guard as offline.

Canary lasts 7 days; we need at least one full weekly attention cycle.

---

## 9. Cold-start

*Planned. Not built. Every user is scored with the same global `WEIGHTS`.*

A user with zero impressions, zero outcomes, no application history. Three layers, in order:

1. **Use global weights.** Default for the first ~20 outcomes.
2. **Profile-similarity bootstrap.** From their uploaded contracts, find their nearest neighbors in the scraped vendor universe (cosine on contract-text embeddings). Seed their match queue with RFPs those neighbors bid on / won historically. This is where `Award` data earns its keep — not as a label, but as a feature for cold-start recommendations.
3. **Active learning bias toward exploration.** Cold-start users get a higher exploration-slot fraction (~15% instead of 5%) so we accumulate signal on them faster.

Once they cross the 20-outcome threshold, personalization (§ 4.3) kicks in.

---

## 10. Self-improving extraction (deferred, Phase 3)

The v2 model treats profile claims as fixed inputs to matching. But users correct claims in the profile UI ("we don't actually do underground utilities"). Those corrections are themselves training data for the extraction LLM.

Out of scope for the initial weight-learning system, but the same logging discipline applies:
- Log every (claim, source_snippet, accepted | rejected | edited) tuple.
- Periodically distill into a few-shot example bank for the extraction prompt (DSPy-style), or fine-tune the extraction model directly.

This sits downstream of weight learning, not parallel to it. Don't build it until weight learning is stable.

---

## 11. Phasing

### Phase 1 (MVP, ~2 weeks)

- ~~`match_impressions` + `match_outcomes` tables.~~ Done.
- ~~Logging of impressions and outcomes.~~ Done (§ 3.0).
- ~~`expired` daily sweep job.~~ Not needed; derived from `rfp_deadline` (§ 3.0).
- ~~Logistic regression training script; manual run, manual deploy.~~ Done, as a choice model (§ 4.0).
- Offline eval set + the four promotion-gate metrics (§ 8.2). Partly done: the time-split comparison exists; the four gate metrics do not.
- No exploration slot yet, no canary — we're collecting clean data first.

### Phase 2 (~3 weeks)

- ~~Exploration slot (5% of dashboard impressions).~~ Built, switched off (§ 5.3).
- ECS Fargate scheduled training; weekly cadence.
- Canary promotion infrastructure (10% user split by stable hash of `user_id`).
- Per-cohort eval breakouts.
- ~~`weights_version` plumbed end-to-end so we can reconstruct any past decision.~~ Done: every `MatchResult` and impression row carries `weightsVersion` and `modelVersion` (§ 3.0).

### Phase 3 (~3 weeks)

- Scraped bid labels (§ 6.2). Requires the webscraping post-process to write `scraped_bid_labels` rows.
- Per-user personalization residual (§ 4.3).
- Cold-start vendor-similarity bootstrap (§ 9.2).
- Reason-text clustering for diagnostic dashboards (which dimension is most often blamed in `thumbs_down` reasons).

### Phase 4 (deferred)

- Position Bias Model (§ 5.2) if exploration data shows the position term in the choice model is insufficient.
- Self-improving extraction (§ 10).
- Move from logistic regression to gradient-boosted trees if the LR plateaus on eval.

---

## 12. Open questions

1. **Does `match_impressions` belong in Postgres or a separate analytical store?** Volume estimate: ~10 matches × N users × daily ≈ low thousands per day at current scale, fine for Postgres for the foreseeable future. Revisit at 100k/day.
2. ~~**How to attribute outcomes when a user views the same RFP across multiple surfaces** (dashboard, email, search)? Probably first-touch attribution; needs a decision before logging goes live.~~ Decided: see "Attribution" in § 3.0.
3. **Scraped vendor → synthetic profile mapping is lossy.** Need to validate that synthetic profiles are similar enough in distribution to real Civitas profiles for the model to generalize. Sample-based audit before turning on scraped labels.
4. **Should `dismissed` and `thumbs_down` be one signal or two?** Different actions, but both express "no." Possibly merge after seeing distributions.
5. **Exploration slot for users on email digests** — emails can't easily randomize. Decide if email-sourced impressions are excluded from training or treated as position-bias-corrected only. (Today the email itself isn't logged, and detail-page views are not used for training.)
