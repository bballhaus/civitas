// Server side of weight learning: reads the training data, stores the trained
// posterior, and scores matches for the exploration slots.

import { createHash } from "crypto";
import { and, desc, eq, inArray, isNotNull, notInArray } from "drizzle-orm";
import { db } from "@/db/client";
import { matchImpressions, matchOutcomes, matchWeightPosteriors } from "@/db/schema";
import {
  CATEGORIES,
  priorPosterior,
  sampleParams,
  scoreUnder,
  weightsFrom,
  type Choice,
  type ImpressionRow,
  type OutcomeRow,
  type Posterior,
} from "@/lib/match-weight-model";
import { MODEL_VERSION, type MatchResult } from "@/lib/matching-v2";

/** Prime list impressions for the current scorers, and what those users did. */
export async function loadTrainingData(
  excludeUserIds: string[] = [],
): Promise<{ impressions: ImpressionRow[]; outcomes: OutcomeRow[] }> {
  const t = matchImpressions;
  const rows = await db
    .select()
    .from(t)
    .where(
      and(
        eq(t.surface, "matches"),
        eq(t.gatesPassed, true), // otherwise the score is 0 whatever the weights
        eq(t.modelVersion, MODEL_VERSION),
        isNotNull(t.visitId),
        isNotNull(t.position),
        excludeUserIds.length > 0 ? notInArray(t.userId, excludeUserIds) : undefined,
      ),
    );
  if (rows.length === 0) return { impressions: [], outcomes: [] };
  const outcomes = await db
    .select()
    .from(matchOutcomes)
    .where(inArray(matchOutcomes.userId, [...new Set(rows.map((r) => r.userId))]));
  return {
    impressions: rows.map((r) => ({
      id: r.id,
      userId: r.userId,
      rfpId: r.rfpId,
      visitId: r.visitId!,
      shownAt: r.shownAt,
      position: r.position!,
      softBonus: r.softBonus,
      // Same order as CATEGORIES.
      scores: [
        r.scoreCapability,
        r.scoreSpecialty,
        r.scoreScope,
        r.scoreComplexity,
        r.scoreAgency,
        r.scoreLocation,
        r.scoreDuration,
      ],
    })),
    outcomes,
  };
}

export async function savePosterior(p: Posterior, choices: Choice[]): Promise<void> {
  await db.insert(matchWeightPosteriors).values({
    modelVersion: MODEL_VERSION,
    mean: p.mean,
    covariance: p.covariance,
    weights: weightsFrom(p.mean),
    choiceCount: choices.length,
    userCount: new Set(choices.map((c) => c.userId)).size,
  });
}

/** Newest posterior for the current scorers, or the prior if there is none. */
export async function loadPosterior(): Promise<Posterior> {
  const [row] = await db
    .select({ mean: matchWeightPosteriors.mean, covariance: matchWeightPosteriors.covariance })
    .from(matchWeightPosteriors)
    .where(eq(matchWeightPosteriors.modelVersion, MODEL_VERSION))
    .orderBy(desc(matchWeightPosteriors.trainedAt))
    .limit(1);
  return row ?? priorPosterior();
}

/**
 * Scorer for the user's exploration slots, or null to skip exploring. One draw
 * per user per day, so the list doesn't reshuffle on every refresh. Never
 * throws: the list must load even if the table isn't migrated yet.
 */
export async function explorationScorer(
  userId: string,
  now: Date,
): Promise<((m: MatchResult) => number) | null> {
  try {
    const seed = createHash("sha256")
      .update(`${userId}:${now.toISOString().slice(0, 10)}`)
      .digest()
      .readUInt32BE(0);
    return thompsonScorer(await loadPosterior(), seededRandom(seed));
  } catch (err) {
    console.error("[match-weight-posterior] exploration skipped:", err);
    return null;
  }
}

/** Small seeded generator (mulberry32), so a user's list holds still all day. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Returns a scorer that uses one draw of the weights for every match. */
export function thompsonScorer(posterior: Posterior, random: () => number): (m: MatchResult) => number {
  const params = sampleParams(posterior, random);
  return (m) => {
    const scores = new Map(m.breakdown.map((b) => [b.category.toLowerCase(), b.score]));
    return scoreUnder(params, {
      scores: CATEGORIES.map((c) => scores.get(c) ?? null),
      softBonus: m.softBonus ?? 0,
    });
  };
}
