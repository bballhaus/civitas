// How many picks does weight learning need? Simulated users with known
// preferences browse simulated lists; we check how well the model recovers
// them, with and without exploration slots. No database.
//
// Usage: npm run weights:simulate [-- --seed=1 --every=10]   (about 30s)
//   --every  one slot in this many explores, as in civitas.config.json
//
// Match features are made up, apart from agency and duration being mostly
// unknown, as in the first rows logged in production. Read the results as
// rough guidance, not a forecast.

import {
  CATEGORIES,
  choiceProbabilities,
  evaluate,
  fitWeights,
  priorPosterior,
  sampleParams,
  scoreUnder,
  summarizeWeights,
  weightsFrom,
  type Alternative,
  type Choice,
} from "../src/lib/match-weight-model";
import { placeExploration } from "../src/lib/match-exploration";
import { seededRandom } from "../src/lib/match-weight-posterior";

const SIZES = [0, 25, 50, 100, 200, 400, 800];
const RUNS = 40;
// Share of RFPs where the category is unknown, in CATEGORIES order.
const UNKNOWN = [0, 0.05, 0.6, 0.1, 0.9, 0.1, 0.9];

const arg = (name: string, fallback: number) =>
  Number(process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback);
const EXPLORE_EVERY = arg("every", 10);

const prior = priorPosterior();
const random = seededRandom(arg("seed", 329));

const pick = (p: number[]) => {
  let r = random();
  for (let i = 0; i < p.length; i++) if ((r -= p[i]) <= 0) return i;
  return p.length - 1;
};

function browse(truth: number[], belief: typeof prior | null): Choice {
  const draw = belief ? sampleParams(belief, random) : null;
  const pool = Array.from({ length: 60 }, (_, i) => {
    const scores = CATEGORIES.map((_, k) => (random() < UNKNOWN[k] ? null : Math.round(random() * 8) / 8));
    const row = { scores, softBonus: 0 };
    return { ...row, rfpId: `r${i}${random()}`, score: scoreUnder(prior.mean, row), exploreScore: draw && scoreUnder(draw, row) };
  }).sort((a, b) => b.score - a.score);
  const { rows } = placeExploration(pool, belief ? EXPLORE_EVERY : 0);
  const seen = 4 + Math.floor(random() * 16);
  const alternatives: Alternative[] = rows
    .slice(0, seen)
    .map(({ scores, softBonus }, i) => ({ scores, softBonus, position: i + 1 }));
  const c = { userId: "u", at: new Date(0), alternatives, chosen: 0, liked: true, weight: 1 };
  return { ...c, chosen: pick(choiceProbabilities(truth, c)) };
}

const error = (a: Record<string, number>, b: Record<string, number>) =>
  CATEGORIES.reduce((s, c) => s + Math.abs(a[c] - b[c]), 0) / 2;

type Cell = { error: number; covered: number; better: number; errors: number[] };
const results = new Map<string, Cell>();
for (let run = 0; run < RUNS; run++) {
  const truth = sampleParams(prior, random);
  const target = weightsFrom(truth);
  const test = Array.from({ length: 400 }, () => browse(truth, null));
  for (const explore of [false, true]) {
    const choices: Choice[] = [];
    let belief = prior;
    for (const size of SIZES) {
      while (choices.length < size) choices.push(browse(truth, explore ? belief : null));
      belief = fitWeights(choices, prior);
      const baseline = fitWeights(choices, priorPosterior(1e-4));
      const covered = summarizeWeights(belief, random, 400).filter(
        (w) => target[w.category] >= w.low && target[w.category] <= w.high,
      ).length;
      const key = `${size}:${explore}`;
      const cell = results.get(key) ?? { error: 0, covered: 0, better: 0, errors: [] };
      const e = error(weightsFrom(belief.mean), target);
      cell.errors.push(e);
      cell.error += e / RUNS;
      cell.covered += covered / CATEGORIES.length / RUNS;
      if (evaluate(belief.mean, test).logLoss < evaluate(baseline.mean, test).logLoss) cell.better += 1 / RUNS;
      results.set(key, cell);
    }
  }
}

console.log(`Averages over ${RUNS} simulated populations. "misplaced" is the share of total weight on the`);
console.log(`wrong category; "beats current" is how often learned weights predict new picks better.\n`);
// Same population with and without exploring, so compare run by run.
const gain = (off: number[], on: number[]) => {
  const d = off.map((e, i) => (e - on[i]) * 100);
  const mean = d.reduce((a, b) => a + b, 0) / d.length;
  const se = Math.sqrt(d.reduce((s, v) => s + (v - mean) ** 2, 0) / (d.length - 1) / d.length);
  return `${mean.toFixed(1)} ± ${(1.96 * se).toFixed(1)}`;
};
const pct = (x: number) => `${(x * 100).toFixed(0)}%`;
console.table(
  SIZES.map((size) => {
    const [off, on] = [results.get(`${size}:false`)!, results.get(`${size}:true`)!];
    return {
      picks: size,
      "misplaced, no exploring": pct(off.error),
      "misplaced, exploring": pct(on.error),
      "points saved by exploring": gain(off.errors, on.errors),
      "beats current, no exploring": size ? pct(off.better) : "-",
      "beats current, exploring": size ? pct(on.better) : "-",
      "true weight inside 90% interval": pct(on.covered),
    };
  }),
);
