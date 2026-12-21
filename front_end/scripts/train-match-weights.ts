// Fit the matcher weights to what users picked and print a report
// (docs/Matching-Finetuning.md § 4). Displayed scores don't change: to promote
// learned weights, edit WEIGHTS in lib/matching-v2.ts and bump WEIGHTS_VERSION.
//
// Usage: npm run weights:train
//   -- --exclude=<user id>,<user id>   leave out team and test accounts
//   -- --save                          store the posterior, which steers the
//                                      exploration slots on /matches
//
// Read-only without --save.

import { resolve } from "path";
import { config } from "dotenv";
import { buildChoices, evaluate, fitWeights, priorPosterior, splitByTime, summarizeWeights } from "../src/lib/match-weight-model";
import { loadTrainingData, savePosterior, seededRandom } from "../src/lib/match-weight-posterior";

// Same database as db:migrate. The client connects on first query, not on import.
config({ path: resolve(process.cwd(), ".env.local") });

const MIN_TEST_CHOICES = 30;
const MAX_WEIGHT_MOVE = 0.1; // § 4.2

async function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--save" && !a.startsWith("--exclude="));
  if (unknown.length > 0) throw new Error(`Unknown argument: ${unknown.join(" ")}`);
  const exclude = args
    .filter((a) => a.startsWith("--exclude="))
    .flatMap((a) => a.slice("--exclude=".length).split(","))
    .filter(Boolean);

  const { impressions, outcomes } = await loadTrainingData(exclude);
  const choices = buildChoices(impressions, outcomes);
  const perUser = new Map<string, number>();
  for (const c of choices) perUser.set(c.userId, (perUser.get(c.userId) ?? 0) + 1);
  console.log(`${choices.length} choices from ${perUser.size} users`);
  const busiest = Math.max(0, ...perUser.values());
  if (perUser.size > 1 && busiest > choices.length / 2) {
    console.log(`Warning: one user made ${busiest} of them, so this is mostly their taste.`);
  }

  const posterior = fitWeights(choices);
  const summary = summarizeWeights(posterior, seededRandom(1));
  console.table(
    summary.map((w) => ({
      category: w.category,
      current: w.current.toFixed(2),
      learned: w.learned.toFixed(2),
      "90% interval": `${w.low.toFixed(2)}-${w.high.toFixed(2)}`,
    })),
  );

  // Fit on the first 80%, test on later visits. The baseline keeps the
  // current weights but still learns scale and attention, so only the weights differ.
  const { train, test } = splitByTime(impressions, outcomes);
  if (test.length < MIN_TEST_CHOICES) {
    console.log(`Not enough data to compare against the current weights (${test.length} test choices, need ${MIN_TEST_CHOICES}).`);
  } else {
    const learned = evaluate(fitWeights(train).mean, test);
    const current = evaluate(fitWeights(train, priorPosterior(1e-4)).mean, test);
    console.log(`Held-out log loss: learned ${learned.logLoss.toFixed(3)}, current ${current.logLoss.toFixed(3)} (lower is better)`);
    console.log(`Held-out top pick: learned ${(learned.topPick * 100).toFixed(0)}%, current ${(current.topPick * 100).toFixed(0)}%`);
    const moved = summary.filter((w) => Math.abs(w.learned - w.current) > MAX_WEIGHT_MOVE);
    if (learned.logLoss >= current.logLoss) console.log("Verdict: keep the current weights.");
    else if (moved.length > 0) console.log(`Verdict: better, but review the big moves first: ${moved.map((w) => w.category).join(", ")}.`);
    else console.log("Verdict: learned weights predict better.");
  }

  if (args.includes("--save")) {
    await savePosterior(posterior, choices);
    console.log("Saved.");
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
