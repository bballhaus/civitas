import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CATEGORIES,
  buildChoices,
  choiceProbabilities,
  fitWeights,
  priorPosterior,
  sampleParams,
  scoreUnder,
  splitByTime,
  weightsFrom,
  type Choice,
  type ImpressionRow,
  type OutcomeRow,
} from "../match-weight-model";
import { placeExploration } from "../match-exploration";
import { seededRandom, thompsonScorer } from "../match-weight-posterior";
import { WEIGHTS, type MatchResult } from "../matching-v2";

const prior = priorPosterior();
const near = (a: number, b: number, tolerance: number, message?: string) =>
  assert.ok(Math.abs(a - b) <= tolerance, message ?? `${a} is not within ${tolerance} of ${b}`);

function simulate(truth: number[], n: number, random: () => number, liked = true, unknown = 0.15): Choice[] {
  return Array.from({ length: n }, () => {
    const alternatives = Array.from({ length: 8 }, (_, i) => ({
      scores: CATEGORIES.map(() => (random() < unknown ? null : random())),
      softBonus: 0,
      position: i + 1,
    }));
    const c = { userId: "u", at: new Date(0), alternatives, chosen: 0, liked, weight: 1 };
    let r = random();
    const p = choiceProbabilities(truth, c);
    const chosen = p.findIndex((q) => (r -= q) <= 0);
    return { ...c, chosen: Math.max(chosen, 0) };
  });
}

test("weight categories line up with the matcher's", () => {
  assert.deepEqual([...CATEGORIES].sort(), Object.keys(WEIGHTS).sort());
});

test("with no choices the weights stay at the hand-tuned ones", () => {
  const w = weightsFrom(fitWeights([]).mean);
  for (const c of CATEGORIES) near(w[c], WEIGHTS[c], 1e-6);
});

test("unknown categories drop out of the average", () => {
  const scores = CATEGORIES.map((c) => (c === "capability" ? 1 : c === "scope" ? 0 : null));
  near(scoreUnder(prior.mean, { scores, softBonus: 0.05 }), 0.35 / 0.5 + 0.05, 1e-9);
});

test("below the known-weight floor, the rest counts as zero", () => {
  const scores = CATEGORIES.map((c) => (c === "complexity" ? 1 : null));
  near(scoreUnder(prior.mean, { scores, softBonus: 0 }), 0.1, 1e-9);
  // The floor is a share of the total, so scaling every weight changes nothing.
  const scaled = prior.mean.map((v, i) => (i < CATEGORIES.length ? v + 1 : v));
  near(scoreUnder(scaled, { scores, softBonus: 0 }), 0.1, 1e-9);
});

test("the fit is a peak of the posterior", () => {
  const choices = simulate(prior.mean, 60, seededRandom(1));
  const { mean, covariance } = fitWeights(choices);
  const logPosterior = (p: number[]) =>
    choices.reduce((s, c) => s + Math.log(choiceProbabilities(p, c)[c.chosen]), 0) -
    p.reduce((s, v, i) => s + (v - prior.mean[i]) ** 2 / prior.covariance[i][i], 0) / 2;
  mean.forEach((_, i) => {
    const h = 1e-4;
    const at = (d: number) => logPosterior(mean.map((v, j) => (i === j ? v + d : v)));
    near((at(h) - at(-h)) / (2 * h), 0, 1e-3, `parameter ${i} is not at a peak`);
    assert.ok(covariance[i][i] < prior.covariance[i][i] + 1e-9);
  });
});

test("the fit holds up when most categories are unknown", () => {
  // The known-weight floor puts a corner in the score, so the slope at the peak
  // needn't be zero. Check that nowhere nearby is meaningfully better instead.
  const random = seededRandom(1);
  const choices = simulate(prior.mean, 60, random, true, 0.7);
  const logPosterior = (p: number[]) =>
    choices.reduce((s, c) => s + Math.log(choiceProbabilities(p, c)[c.chosen]), 0) -
    p.reduce((s, v, i) => s + (v - prior.mean[i]) ** 2 / prior.covariance[i][i], 0) / 2;
  const { mean } = fitWeights(choices);
  const peak = logPosterior(mean);
  for (let k = 0; k < 500; k++) {
    const nearby = mean.map((v) => v + (random() - 0.5) * (k % 2 ? 0.2 : 0.02));
    assert.ok(logPosterior(nearby) <= peak + 0.01);
  }
});

for (const liked of [true, false]) {
  test(`recovers different weights from ${liked ? "picks" : "bad-match ratings"}`, () => {
    // Users who care about location far more than capability.
    const truth = [...prior.mean];
    truth[CATEGORIES.indexOf("location")] = Math.log(0.4);
    truth[CATEGORIES.indexOf("capability")] = Math.log(0.1);
    truth[CATEGORIES.length] = Math.log(6);
    const learned = weightsFrom(fitWeights(simulate(truth, 1500, seededRandom(2), liked)).mean);
    const target = weightsFrom(truth);
    for (const c of CATEGORIES) near(learned[c], target[c], 0.07, `${c}: ${learned[c]} vs ${target[c]}`);
  });
}

test("position alone doesn't move the weights", () => {
  // Users who click by position and ignore the score.
  const truth = [...prior.mean];
  truth[CATEGORIES.length] = -10;
  truth[CATEGORIES.length + 1] = 1.5;
  const fit = fitWeights(simulate(truth, 600, seededRandom(3)));
  near(fit.mean[CATEGORIES.length + 1], 1.5, 0.2);
  const w = weightsFrom(fit.mean);
  for (const c of CATEGORIES) near(w[c], WEIGHTS[c], 0.12);
});

// ---------------------------------------------------------------------------
// Log → choices
// ---------------------------------------------------------------------------

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
const shown = (visitId: string, rfpId: string, minute: number, position = 1): ImpressionRow => ({
  id: `${visitId}-${rfpId}`,
  userId: "u",
  rfpId,
  visitId,
  shownAt: at(minute),
  scores: CATEGORIES.map(() => position / 10), // lets tests tell cards apart
  softBonus: 0,
  position,
});
const did = (rfpId: string, outcome: string, minute: number, impressionId: string | null): OutcomeRow => ({
  userId: "u",
  rfpId,
  outcome,
  outcomeAt: at(minute),
  impressionId,
});
const visit = [shown("v1", "a", 0, 1), shown("v1", "b", 0, 2), shown("v1", "c", 0, 3)];
const positions = (c: Choice) => c.alternatives.map((a) => a.position);

test("a save is a choice over the untouched cards from the same visit", () => {
  const other = shown("v2", "d", 0, 9);
  const [c, ...more] = buildChoices([...visit, other], [did("b", "saved", 1, "v1-b")]);
  assert.equal(more.length, 0);
  assert.deepEqual(positions(c), [2, 1, 3]);
  assert.equal(c.chosen, 0);
  assert.equal(c.liked, true);
  assert.equal(c.weight, 0.5);
});

test("cards first seen after the pick aren't alternatives", () => {
  const rows = [...visit, shown("v1", "d", 5, 4)];
  const cs = buildChoices(rows, [did("a", "saved", 1, "v1-a")]);
  assert.deepEqual(cs.map(positions), [[1, 2, 3]]);
});

test("a card rescored after the pick counts as it was at the time", () => {
  const rescored = { ...shown("v1", "b", 5, 7), id: "v1-b-later" };
  const cs = buildChoices([...visit, rescored], [did("a", "saved", 1, "v1-a")]);
  assert.deepEqual(cs.map(positions), [[1, 2, 3]]);
});

test("the time split hides later actions and keeps visits whole", () => {
  const rows = [0, 10, 20, 30, 40].flatMap((minute, v) =>
    ["a", "b", "c"].map((r, i) => shown(`w${v}`, `${r}${v}`, minute, i + 1)),
  );
  const saves = [0, 1, 2, 3, 4].map((v) => did(`a${v}`, "saved", v * 10 + 1, `w${v}-a${v}`));
  const later = [
    did("a0", "applied", 50, "w0-a0"), // after the cutoff: must not strengthen the save
    did("a1", "status_cleared", 51, "w1-a1"), // must not remove it
    did("b3", "saved", 52, "w3-b3"), // same visit as an earlier pick
  ];
  const { train, test: held } = splitByTime(rows, [...saves, ...later], 0.6);
  const cutoff = at(41); // 4th of the 5 remaining choices
  assert.deepEqual(train.map((c) => +c.at), [1, 11, 21, 31].map((m) => +at(m)));
  assert.ok(train.every((c) => c.at < cutoff && c.weight === 0.5));
  // The visit under way at the cutoff started earlier, so it isn't tested on.
  assert.deepEqual(held, []);
  const next = [shown("w5", "x", 60, 1), shown("w5", "y", 60, 2)];
  const more = splitByTime([...rows, ...next], [...saves, ...later, did("x", "saved", 61, "w5-x")], 0.6);
  assert.deepEqual(more.test.map((c) => +c.at), [+at(61)]);
});

test("two saves in a visit don't count against each other", () => {
  const cs = buildChoices(visit, [did("a", "saved", 1, "v1-a"), did("b", "saved", 2, "v1-b")]);
  assert.deepEqual(cs.map(positions), [[1, 3], [2, 3]]);
});

test("applying later strengthens the original save", () => {
  const rows = [...visit, shown("v2", "a", 10, 1), shown("v2", "d", 10, 5)];
  const cs = buildChoices(rows, [did("a", "saved", 1, "v1-a"), did("a", "applied", 20, "v2-a")]);
  assert.equal(cs.length, 1);
  assert.deepEqual(positions(cs[0]), [1, 2, 3]);
  assert.equal(cs[0].weight, 1);
});

test("cards acted on in an earlier visit aren't alternatives", () => {
  const rows = [...visit, shown("v2", "a", 10, 1), shown("v2", "b", 10, 2), shown("v2", "c", 10, 3)];
  const cs = buildChoices(rows, [did("a", "saved", 1, "v1-a"), did("b", "saved", 11, "v2-b")]);
  assert.deepEqual(cs.map(positions), [[1, 2, 3], [2, 3]]);
});

test("withdrawn, conflicting, unlinked and lone actions give no choice", () => {
  const none = (rows: ImpressionRow[], outcomes: OutcomeRow[]) => assert.deepEqual(buildChoices(rows, outcomes), []);
  none(visit, [did("a", "saved", 1, "v1-a"), did("a", "status_cleared", 2, "v1-a")]);
  none(visit, [did("a", "thumbs_up", 1, "v1-a"), did("a", "feedback_removed", 2, "v1-a")]);
  none(visit, [did("a", "saved", 1, "v1-a"), did("a", "thumbs_down", 2, "v1-a")]);
  none(visit, [did("a", "saved", 1, null)]);
  none(visit, [did("a", "saved", 1, "not-a-prime-list-impression")]);
  none([visit[0]], [did("a", "saved", 1, "v1-a")]);
});

test("a changed rating uses the final answer", () => {
  const [c] = buildChoices(visit, [did("a", "thumbs_up", 1, "v1-a"), did("a", "thumbs_down", 2, "v1-a")]);
  assert.equal(c.liked, false);
});

// ---------------------------------------------------------------------------
// Exploration
// ---------------------------------------------------------------------------

const list = (n: number, exploreScore: (i: number) => number | null) =>
  Array.from({ length: n }, (_, i) => ({ rfpId: `r${i}`, exploreScore: exploreScore(i) }));

test("exploration moves one RFP up per block and keeps everything else in order", () => {
  const rows = list(45, (i) => i);
  const placed = placeExploration(rows, 10);
  assert.deepEqual(placed.rows.map((r) => r.rfpId).sort(), rows.map((r) => r.rfpId).sort());
  assert.equal(placed.explored.size, 4);
  const kept = placed.rows.filter((r) => !placed.explored.has(r.rfpId));
  assert.deepEqual(kept, rows.filter((r) => !placed.explored.has(r.rfpId)));
  for (let block = 0; block < 4; block++) {
    const slots = placed.rows.slice(block * 10, block * 10 + 10).map((r) => placed.explored.has(r.rfpId));
    assert.equal(slots.filter(Boolean).length, 1);
    assert.deepEqual(slots.slice(0, 3), [false, false, false]);
  }
  assert.ok(placed.rows.slice(0, 10).some((r) => r.rfpId === "r44"), "best candidate goes first");
});

test("no exploration when it's off, the list is short, or nothing qualifies", () => {
  for (const [rows, every] of [
    [list(45, (i) => i), 0],
    [list(10, (i) => i), 10],
    [list(45, () => null), 10],
  ] as const) {
    const placed = placeExploration(rows, every);
    assert.deepEqual(placed.rows, rows);
    assert.equal(placed.explored.size, 0);
  }
});

test("exploration draws repeat for a seed and vary between seeds", () => {
  const m = {
    breakdown: [
      { category: "Capability", score: 1 },
      { category: "Scope", score: 1 },
      { category: "Location", score: 0 },
      { category: "Agency", score: null },
    ],
    softBonus: 0,
  } as unknown as MatchResult;
  const draw = (seed: number) => thompsonScorer(prior, seededRandom(seed))(m);
  assert.equal(draw(7), draw(7));
  assert.notEqual(draw(7), draw(8));
  const mean = Array.from({ length: 2000 }, (_, i) => draw(i)).reduce((a, b) => a + b) / 2000;
  near(mean, 0.5 / 0.6, 0.04);
});

test("posterior draws have the right spread", () => {
  const random = seededRandom(5);
  const draws = Array.from({ length: 5000 }, () => sampleParams(prior, random)[0] - prior.mean[0]);
  near(Math.sqrt(draws.reduce((s, d) => s + d * d, 0) / draws.length), 0.5, 0.02);
});
