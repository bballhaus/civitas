// Append-only log of what we showed users and what they did about it, used to
// learn matcher weights later (docs/Matching-Finetuning.md § 3).
//
// Never throws: a logging failure (including the tables not being migrated
// yet) must not affect the user's request.

import { createHash } from "crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { matchImpressions, matchOutcomes, matchState, rfpCache } from "@/db/schema";
import type { PipelineStatus } from "@/db/queries/match-state";
import { getFullProfile } from "@/db/queries/profile";
import { matchV2, type MatchResult } from "@/lib/matching-v2";
import { visibleRfpSourceClause } from "@/lib/rfp-source-visibility";

const SURFACES = ["matches", "matches_sub", "detail", "detail_sub"] as const;
// "_sub" surfaces show the subcontractor score and breakdown, so what the user
// saw is sub_score, not score_total.
export type ImpressionSurface = (typeof SURFACES)[number];

export interface ShownItem {
  rfpId: string;
  /** matchResultKey() of the result the user was looking at. */
  resultKey: string;
  position: number | null;
  /** Placed by the exploration policy rather than by its score. */
  exploration: boolean;
}

/** Which score and breakdown the user was looking at. */
export type MatchTrack = "prime" | "sub";

export function parseTrack(v: unknown): MatchTrack | undefined {
  return v === "prime" || v === "sub" ? v : undefined;
}

export type MatchOutcome =
  | "saved"
  | "in_progress"
  | "applied"
  | "won"
  | "lost"
  | "no_bid"
  | "status_cleared"
  | "thumbs_up"
  | "thumbs_down"
  | "feedback_removed";

const FEEDBACK_OUTCOMES: MatchOutcome[] = ["thumbs_up", "thumbs_down", "feedback_removed"];
const STATUS_OUTCOMES: MatchOutcome[] = [
  "saved",
  "in_progress",
  "applied",
  "won",
  "lost",
  "no_bid",
  "status_cleared",
];

/**
 * Whether an action only edits or undoes the previous one of its kind: a
 * repeated rating is a reason edit, since the UI has no other way to send one.
 */
export function isRevision(previous: string, outcome: MatchOutcome): boolean {
  return outcome === previous || outcome === "feedback_removed" || outcome === "status_cleared";
}

export function outcomeForStatus(status: PipelineStatus | null): MatchOutcome {
  if (status === null) return "status_cleared";
  return status === "bid_submitted" ? "applied" : status;
}

const MAX_RFP_ID_LEN = 200;
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Validate the client payload. Returns null if the envelope is malformed. */
export function parseImpressionBody(
  body: unknown,
  maxItems: number,
): { surface: ImpressionSurface; visitId: string | null; items: ShownItem[] } | null {
  if (!body || typeof body !== "object") return null;
  const { surface, items, visitId } = body as { surface?: unknown; items?: unknown; visitId?: unknown };
  if (!SURFACES.includes(surface as ImpressionSurface)) return null;
  if (!Array.isArray(items) || items.length > maxItems) return null;

  const out = new Map<string, ShownItem>();
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const { rfpId, resultKey, position, exploration } = raw as Record<string, unknown>;
    if (typeof rfpId !== "string" || !rfpId || rfpId.length > MAX_RFP_ID_LEN) continue;
    if (typeof resultKey !== "string" || !resultKey) continue;
    if (surface === "matches" || surface === "matches_sub") {
      if (!Number.isInteger(position) || (position as number) < 1 || (position as number) > 100_000) continue;
      out.set(rfpId, { rfpId, resultKey, position: position as number, exploration: exploration === true });
    } else {
      out.set(rfpId, { rfpId, resultKey, position: null, exploration: false });
    }
  }
  return {
    surface: surface as ImpressionSurface,
    visitId: typeof visitId === "string" && UUID_RE.test(visitId) ? visitId : null,
    items: [...out.values()],
  };
}

/** Flatten a MatchResult into the feature columns of match_impressions. */
export function impressionFeatures(m: MatchResult) {
  const score = (category: string) =>
    m.breakdown.find((b) => b.category.toLowerCase() === category)?.score ?? null;
  return {
    scoreTotal: m.score,
    tier: m.tier,
    scoreCapability: score("capability"),
    scoreSpecialty: score("specialty"),
    scoreScope: score("scope"),
    scoreComplexity: score("complexity"),
    scoreAgency: score("agency"),
    scoreLocation: score("location"),
    scoreDuration: score("duration"),
    softBonus: m.softBonus ?? 0,
    gatesPassed: m.primeEligible,
    subScore: m.subTrack.score,
    dataQuality: m.dataQuality.coverage,
  };
}

/**
 * Identifies the features of a result, so the server can tell whether what it
 * is about to log is what the user saw. The total alone isn't enough: features
 * can change under the same total, and it is 0 for every prime-ineligible RFP.
 */
export function matchResultKey(m: MatchResult): string {
  return createHash("sha256")
    .update(JSON.stringify(impressionFeatures(m)))
    .digest("base64url")
    .slice(0, 16);
}

/**
 * Log the RFPs a user was just shown. Category scores come from the server,
 * not the client. Returns the number of rows written.
 *
 * A row is skipped when the result the user saw differs from the one we'd log
 * (a rescore landed in between): wrong features are worse than a missing row.
 */
export async function logMatchImpressions(
  userId: string,
  surface: ImpressionSurface,
  items: ShownItem[],
  visitId: string | null = null,
): Promise<number> {
  if (items.length === 0) return 0;
  try {
    const rows = await db
      .select({ rfp: rfpCache, matchData: matchState.matchData })
      .from(rfpCache)
      .leftJoin(matchState, and(eq(matchState.rfpId, rfpCache.id), eq(matchState.userId, userId)))
      .where(and(inArray(rfpCache.id, items.map((i) => i.rfpId)), visibleRfpSourceClause()));

    // Results that aren't cached yet, or were cached before versions were
    // stamped, are scored live with the current matcher.
    const cached = (r: (typeof rows)[number]) => {
      const m = r.matchData as MatchResult | null;
      return m?.weightsVersion && m.modelVersion ? m : null;
    };
    const profile = rows.some((r) => !cached(r)) ? await getFullProfile(userId) : null;

    const shown = new Map(items.map((i) => [i.rfpId, i]));
    const values = rows.flatMap((r) => {
      const item = shown.get(r.rfp.id);
      const m = cached(r) ?? (profile ? matchV2(profile, r.rfp) : null);
      if (!item || !m?.weightsVersion || !m.modelVersion || matchResultKey(m) !== item.resultKey) return [];
      return [
        {
          userId,
          rfpId: r.rfp.id,
          rfpSource: r.rfp.sourceId,
          rfpDeadline: r.rfp.deadline,
          surface,
          position: item.position,
          visitId,
          isExploration: item.exploration,
          weightsVersion: m.weightsVersion,
          modelVersion: m.modelVersion,
          ...impressionFeatures(m),
        },
      ];
    });
    if (values.length > 0) await db.insert(matchImpressions).values(values);
    return values.length;
  } catch (err) {
    console.error("[match-learning-log] impression write failed:", err);
    return 0;
  }
}

/**
 * Log a user action, linked to the impression it followed. Prefers the track
 * the user was viewing (if the caller knows it), then list impressions (which
 * have a position), then the latest. Unlinked if there is no impression.
 *
 * Edits and undos keep the link of the action they revise, whatever is on
 * screen by then.
 */
export async function logMatchOutcome(o: {
  userId: string;
  rfpId: string;
  outcome: MatchOutcome;
  outcomeAt: Date;
  reason?: string;
  track?: MatchTrack;
}): Promise<void> {
  try {
    const kind = FEEDBACK_OUTCOMES.includes(o.outcome) ? FEEDBACK_OUTCOMES : STATUS_OUTCOMES;
    const [previous] = await db
      .select({ outcome: matchOutcomes.outcome, impressionId: matchOutcomes.impressionId })
      .from(matchOutcomes)
      .where(
        and(
          eq(matchOutcomes.userId, o.userId),
          eq(matchOutcomes.rfpId, o.rfpId),
          inArray(matchOutcomes.outcome, kind),
        ),
      )
      .orderBy(desc(matchOutcomes.outcomeAt))
      .limit(1);
    const impressionId =
      previous && isRevision(previous.outcome, o.outcome)
        ? previous.impressionId
        : await findImpression(o);
    await db.insert(matchOutcomes).values({
      impressionId,
      userId: o.userId,
      rfpId: o.rfpId,
      outcome: o.outcome,
      outcomeAt: o.outcomeAt,
      reason: o.reason || null,
    });
  } catch (err) {
    console.error("[match-learning-log] outcome write failed:", err);
  }
}

async function findImpression(o: {
  userId: string;
  rfpId: string;
  track?: MatchTrack;
}): Promise<string | null> {
  const { surface } = matchImpressions;
  const viewedTrack = {
    prime: sql`${surface} IN ('matches', 'detail') DESC`,
    sub: sql`${surface} IN ('matches_sub', 'detail_sub') DESC`,
  };
  const [impression] = await db
    .select({ id: matchImpressions.id })
    .from(matchImpressions)
    .where(and(eq(matchImpressions.userId, o.userId), eq(matchImpressions.rfpId, o.rfpId)))
    .orderBy(
      ...(o.track ? [viewedTrack[o.track]] : []),
      sql`${surface} IN ('matches', 'matches_sub') DESC`,
      desc(matchImpressions.shownAt),
    )
    .limit(1);
  return impression?.id ?? null;
}
