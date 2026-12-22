// Learns matcher weights from what users pick (docs/Matching-Finetuning.md § 4).
//
// A Bayesian conditional logit. Each visit to the list is a choice set: given
// the cards the user saw together, how likely were they to pick this one?
//
//   utility = scale * matchScore(weights) - attention * ln(position)
//
// matchScore is the matcher's own formula, so learned weights drop straight
// into WEIGHTS. The prior is centred on the hand-tuned weights, and the
// posterior is a Gaussian around its peak (Laplace approximation): with little
// data the weights barely move and stay visibly uncertain.
//
// Pure functions, no I/O.

import { MIN_KNOWN_WEIGHT, WEIGHTS } from "@/lib/matching-v2";

export const CATEGORIES = [
  "capability",
  "specialty",
  "scope",
  "complexity",
  "agency",
  "location",
  "duration",
] as const;

// Parameters: ln(weight) per category, then ln(scale), then attention.
const K = CATEGORIES.length;
const SCALE = K;
const ATTENTION = K + 1;
const DIM = K + 2;

/** Gaussian over the model parameters. */
export interface Posterior {
  mean: number[];
  covariance: number[][];
}

export interface Alternative {
  /** Category scores in CATEGORIES order. null = unknown, left out of the average. */
  scores: (number | null)[];
  softBonus: number;
  position: number;
}

export interface Choice {
  userId: string;
  at: Date;
  alternatives: Alternative[];
  chosen: number;
  /** false when the user singled this one out as the bad match. */
  liked: boolean;
  weight: number;
}

const diagonal = (d: number[]) => d.map((v, i) => d.map((_, j) => (i === j ? v : 0)));

/**
 * Belief before any data. A sd of 0.5 on ln(weight) says each weight is
 * probably within about 2.5x of its hand-tuned value. The attention prior
 * matches slot 1 getting 2-3x the picks of slot 5 (§ 5.2).
 */
export function priorPosterior(weightSd = 0.5): Posterior {
  return {
    mean: [...CATEGORIES.map((c) => Math.log(WEIGHTS[c])), Math.log(4), 0.5],
    covariance: diagonal([...CATEGORIES.map(() => weightSd ** 2), 1, 0.25]),
  };
}

/**
 * The matcher's weighted average (0..1), what it divides by, and whether that is
 * the MIN_KNOWN_WEIGHT floor. Weights here needn't sum to 1, so the floor is a
 * share of their total.
 */
function weightedAverage(params: number[], scores: Alternative["scores"]) {
  let sum = 0;
  let known = 0;
  let all = 0;
  for (let k = 0; k < K; k++) {
    const w = Math.exp(params[k]);
    all += w;
    const x = scores[k];
    if (x === null) continue;
    sum += w * x;
    known += w;
  }
  const floor = MIN_KNOWN_WEIGHT * all;
  const divisor = Math.max(known, floor);
  return { average: sum / divisor, divisor, floored: known < floor };
}

/** The matcher's score (0..1, plus bonus) under the given parameters. */
export function scoreUnder(params: number[], a: Pick<Alternative, "scores" | "softBonus">): number {
  return weightedAverage(params, a.scores).average + a.softBonus;
}

/** Weights summing to 1, in the shape of WEIGHTS. */
export function weightsFrom(params: number[]): Record<string, number> {
  const w = params.slice(0, K).map(Math.exp);
  const total = w.reduce((a, b) => a + b, 0);
  return Object.fromEntries(CATEGORIES.map((c, k) => [c, w[k] / total]));
}

/** Utilities and their gradients for one choice. A dislike flips the score term. */
function utilities(params: number[], c: Choice): { u: number[]; du: number[][] } {
  const scale = Math.exp(params[SCALE]) * (c.liked ? 1 : -1);
  const u: number[] = [];
  const du: number[][] = [];
  for (const a of c.alternatives) {
    const { average, divisor, floored } = weightedAverage(params, a.scores);
    const score = average + a.softBonus;
    const lnPos = Math.log(a.position);
    const g = new Array<number>(DIM).fill(0);
    for (let k = 0; k < K; k++) {
      const x = a.scores[k];
      // At the floor, every weight moves the divisor, known or not.
      const inDivisor = floored ? MIN_KNOWN_WEIGHT : x === null ? 0 : 1;
      g[k] = (scale * Math.exp(params[k]) * ((x ?? 0) - average * inDivisor)) / divisor;
    }
    g[SCALE] = scale * score;
    g[ATTENTION] = -lnPos;
    u.push(scale * score - params[ATTENTION] * lnPos);
    du.push(g);
  }
  return { u, du };
}

/** Probability of each alternative being picked. */
export function choiceProbabilities(params: number[], c: Choice): number[] {
  return softmax(utilities(params, c).u);
}

function softmax(u: number[]): number[] {
  const max = Math.max(...u);
  const e = u.map((v) => Math.exp(v - max));
  const z = e.reduce((a, b) => a + b, 0);
  return e.map((v) => v / z);
}

const logLikelihood = (params: number[], choices: Choice[]) =>
  choices.reduce(
    (sum, c) => sum + c.weight * Math.log(Math.max(choiceProbabilities(params, c)[c.chosen], 1e-300)),
    0,
  );

/** Update the prior with observed choices. */
export function fitWeights(choices: Choice[], prior: Posterior = priorPosterior()): Posterior {
  const precision = inverse(prior.covariance);
  const logPosterior = (p: number[]) => {
    const d = p.map((v, i) => v - prior.mean[i]);
    return logLikelihood(p, choices) - 0.5 * dot(d, multiply(precision, d));
  };
  // Gradient and Fisher information, which unlike the Hessian is always
  // positive definite here.
  const curvature = (p: number[]) => {
    const gradient = multiply(precision, p.map((v, i) => prior.mean[i] - v));
    const information = precision.map((row) => [...row]);
    for (const c of choices) {
      const { u, du } = utilities(p, c);
      const prob = softmax(u);
      const mean = gradient.map((_, i) => prob.reduce((s, q, a) => s + q * du[a][i], 0));
      for (let i = 0; i < DIM; i++) {
        gradient[i] += c.weight * (du[c.chosen][i] - mean[i]);
        for (let j = 0; j < DIM; j++) {
          let cov = 0;
          for (let a = 0; a < prob.length; a++) cov += prob[a] * (du[a][i] - mean[i]) * (du[a][j] - mean[j]);
          information[i][j] += c.weight * cov;
        }
      }
    }
    return { gradient, information };
  };

  let params = [...prior.mean];
  let value = logPosterior(params);
  for (let iter = 0; iter < 200; iter++) {
    const { gradient, information } = curvature(params);
    const step = multiply(inverse(information), gradient);
    let size = 1;
    let next = params;
    let nextValue = -Infinity;
    for (; size > 1e-6; size /= 2) {
      next = params.map((v, i) => v + size * step[i]);
      nextValue = logPosterior(next);
      if (nextValue >= value) break;
    }
    if (!(nextValue >= value)) break;
    const gain = nextValue - value;
    params = next;
    value = nextValue;
    if (gain < 1e-10) break;
  }
  return { mean: params, covariance: inverse(curvature(params).information) };
}

/** Draw parameters from the posterior. `random` returns uniforms in [0, 1). */
export function sampleParams(p: Posterior, random: () => number): number[] {
  const l = cholesky(p.covariance);
  const z = p.mean.map(
    () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random()),
  );
  return p.mean.map((m, i) => m + l[i].slice(0, i + 1).reduce((s, v, j) => s + v * z[j], 0));
}

/** Learned weights with 90% intervals, from posterior draws. */
export function summarizeWeights(p: Posterior, random: () => number, draws = 4000) {
  const samples = Array.from({ length: draws }, () => weightsFrom(sampleParams(p, random)));
  const mean = weightsFrom(p.mean);
  return CATEGORIES.map((category) => {
    const sorted = samples.map((s) => s[category]).sort((a, b) => a - b);
    return {
      category,
      current: WEIGHTS[category],
      learned: mean[category],
      low: sorted[Math.floor(draws * 0.05)],
      high: sorted[Math.floor(draws * 0.95)],
    };
  });
}

/** How well parameters predict choices they weren't fitted to. */
export function evaluate(params: number[], choices: Choice[]) {
  const total = choices.reduce((s, c) => s + c.weight, 0);
  const hits = choices.filter((c) => {
    const p = choiceProbabilities(params, c);
    return p[c.chosen] === Math.max(...p);
  }).length;
  return { logLoss: -logLikelihood(params, choices) / total, topPick: hits / choices.length };
}

// ---------------------------------------------------------------------------
// Turning the log into choices
// ---------------------------------------------------------------------------

/** Prime list impressions with gates passed, for one model version. */
export interface ImpressionRow extends Alternative {
  id: string;
  userId: string;
  rfpId: string;
  visitId: string;
  shownAt: Date;
}

export interface OutcomeRow {
  userId: string;
  rfpId: string;
  impressionId: string | null;
  outcome: string;
  outcomeAt: Date;
}

// Label strength (§ 6.1). `saved` counts like the other light signals.
const POSITIVE_STATUS: Record<string, number> = {
  saved: 0.5,
  in_progress: 0.5,
  applied: 1,
  won: 1,
  lost: 1, // they still bid on it
};
const RATING_WEIGHT = 0.5;

type Label = { impressionId: string | null; at: Date; weight: number };

/**
 * Build choice sets. The alternatives to a pick are the cards seen in the same
 * visit up to that moment that the user never acted on, there or earlier. A user's final word on
 * an RFP counts; one they withdrew, or that conflicts (saved but rated bad),
 * gives no choice.
 */
export function buildChoices(impressions: ImpressionRow[], outcomes: OutcomeRow[]): Choice[] {
  const key = (r: { userId: string; rfpId: string }) => JSON.stringify([r.userId, r.rfpId]);
  const byId = new Map(impressions.map((i) => [i.id, i]));

  const visits = new Map<string, ImpressionRow[]>();
  for (const i of [...impressions].sort((a, b) => +a.shownAt - +b.shownAt)) {
    const visit = visits.get(i.visitId);
    if (visit) visit.push(i);
    else visits.set(i.visitId, [i]);
  }

  const history = new Map<string, OutcomeRow[]>();
  for (const o of [...outcomes].sort((a, b) => +a.outcomeAt - +b.outcomeAt)) {
    history.set(key(o), [...(history.get(key(o)) ?? []), o]);
  }

  const actedOn = (i: ImpressionRow) =>
    (history.get(key(i)) ?? []).some(
      (o) =>
        o.outcomeAt < i.shownAt ||
        (o.impressionId !== null && byId.get(o.impressionId)?.visitId === i.visitId),
    );

  const choices: Choice[] = [];
  for (const events of history.values()) {
    const { status, up, down } = finalLabels(events);
    if (down && (status || up)) continue;
    // The first of the two is the pick; the other only confirms it.
    const likes = [status, up].filter((l): l is Label => l !== null).sort((a, b) => +a.at - +b.at);
    const label = down ?? likes[0];
    const picked = label?.impressionId ? byId.get(label.impressionId) : undefined;
    if (!label || !picked) continue;

    // What was on offer when they picked: not cards they scrolled to later, and
    // for a rescored card, the version showing at the time.
    const seen = new Map(
      visits.get(picked.visitId)!.filter((i) => i.shownAt <= label.at).map((i) => [i.rfpId, i]),
    );
    const others = [...seen.values()].filter((i) => i.rfpId !== picked.rfpId && !actedOn(i));
    if (others.length === 0) continue;
    choices.push({
      userId: picked.userId,
      at: label.at,
      alternatives: [picked, ...others].map(({ scores, softBonus, position }) => ({ scores, softBonus, position })),
      chosen: 0,
      liked: !down,
      weight: down ? down.weight : Math.max(...likes.map((l) => l.weight)),
    });
  }
  return choices.sort((a, b) => +a.at - +b.at);
}

/**
 * Split into an earlier training set and a later test set. Training sees only
 * what had happened by the cutoff, so a later bid or undo can't change it, and
 * a visit is never on both sides.
 */
export function splitByTime(
  impressions: ImpressionRow[],
  outcomes: OutcomeRow[],
  trainShare = 0.8,
): { train: Choice[]; test: Choice[] } {
  const all = buildChoices(impressions, outcomes);
  if (all.length === 0) return { train: [], test: [] };
  const cutoff = all[Math.min(Math.floor(all.length * trainShare), all.length - 1)].at;

  const early = impressions.filter((i) => i.shownAt < cutoff);
  const earlyVisits = new Set(early.map((i) => i.visitId));
  return {
    train: buildChoices(early, outcomes.filter((o) => o.outcomeAt < cutoff)),
    test: buildChoices(impressions.filter((i) => !earlyVisits.has(i.visitId)), outcomes),
  };
}

function finalLabels(events: OutcomeRow[]): Record<"status" | "up" | "down", Label | null> {
  let status = null as Label | null;
  let up = null as Label | null;
  let down = null as Label | null;
  for (const o of events) {
    const label = { impressionId: o.impressionId, at: o.outcomeAt, weight: RATING_WEIGHT };
    if (o.outcome in POSITIVE_STATUS) {
      // Keep the visit where they first picked it; later stages add strength.
      const weight = POSITIVE_STATUS[o.outcome];
      status = status ? { ...status, weight: Math.max(status.weight, weight) } : { ...label, weight };
    } else if (o.outcome === "thumbs_up") {
      up ??= label;
      down = null;
    } else if (o.outcome === "thumbs_down") {
      down ??= label;
      up = null;
    } else if (o.outcome === "feedback_removed") {
      up = down = null;
    } else {
      status = null; // status_cleared, no_bid
    }
  }
  return { status, up, down };
}

// ---------------------------------------------------------------------------
// Small dense linear algebra (9x9, symmetric positive definite)
// ---------------------------------------------------------------------------

const dot = (a: number[], b: number[]) => a.reduce((s, v, i) => s + v * b[i], 0);
const multiply = (m: number[][], v: number[]) => m.map((row) => dot(row, v));

function cholesky(m: number[][]): number[][] {
  const n = m.length;
  const l = m.map(() => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = m[i][j];
      for (let k = 0; k < j; k++) s -= l[i][k] * l[j][k];
      if (i !== j) l[i][j] = s / l[j][j];
      else if (s > 0) l[i][i] = Math.sqrt(s);
      else throw new Error("matrix is not positive definite");
    }
  }
  return l;
}

function inverse(m: number[][]): number[][] {
  const n = m.length;
  const l = cholesky(m);
  const columns = m.map((_, c) => {
    const y = new Array<number>(n).fill(0);
    for (let i = 0; i < n; i++) {
      y[i] = ((i === c ? 1 : 0) - dot(l[i].slice(0, i), y)) / l[i][i];
    }
    for (let i = n - 1; i >= 0; i--) {
      for (let k = i + 1; k < n; k++) y[i] -= l[k][i] * y[k];
      y[i] /= l[i][i];
    }
    return y;
  });
  // Symmetrize away rounding.
  return m.map((_, i) => m.map((__, j) => (columns[j][i] + columns[i][j]) / 2));
}
