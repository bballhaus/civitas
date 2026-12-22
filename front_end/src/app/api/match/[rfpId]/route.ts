// GET /api/match/{rfpId}/ — single match with full breakdown + citations
// + data_quality + sub track (Architecture-v2 § 11).
//
// The detail panel calls this. Heavier payload than the list view —
// includes every CategoryBreakdown row, the sub-track parallel scoring,
// and the incumbent state machine output so the UI can render the chips
// and the explanation copy.
//
// Scored live, so the score always agrees with the eligibility rows, which are
// computed from the current profile and RFP too. If the cached result the list
// shows has gone stale, it is replaced after the response.

import { NextResponse, after } from "next/server";
import { and, eq } from "drizzle-orm";
import { getAuthenticatedUser } from "@/lib/auth";
import { db } from "@/db/client";
import { matchState, rfpCache } from "@/db/schema";
import { getFullProfile } from "@/db/queries/profile";
import { rawLicenseRequirements } from "@/lib/license-classes";
import { matchResultKey } from "@/lib/match-learning-log";
import { hardRequirements, isThinlyScored, matchV2, type MatchResult } from "@/lib/matching-v2";
import { rescoreUserRfp } from "@/lib/match-rescore";
import { visibleRfpSourceClause } from "@/lib/rfp-source-visibility";

export async function GET(
  request: Request,
  context: { params: Promise<{ rfpId: string }> },
) {
  const auth = await getAuthenticatedUser(request);
  if (!auth) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }

  const { rfpId } = await context.params;
  const [rfpRow, cachedRow, profile] = await Promise.all([
    db
      .select()
      .from(rfpCache)
      .where(and(eq(rfpCache.id, rfpId), visibleRfpSourceClause()))
      .limit(1),
    db
      .select({ matchData: matchState.matchData })
      .from(matchState)
      .where(and(eq(matchState.userId, auth.userId), eq(matchState.rfpId, rfpId)))
      .limit(1),
    getFullProfile(auth.userId),
  ]);
  if (rfpRow.length === 0) {
    return NextResponse.json({ error: "RFP not found" }, { status: 404 });
  }

  const rfp = rfpRow[0];

  if (!profile) {
    return NextResponse.json({ error: "Profile not found" }, { status: 404 });
  }
  const m = matchV2(profile, rfp);
  const cached = cachedRow[0]?.matchData as MatchResult | null | undefined;
  if (cached && (cached.modelVersion !== m.modelVersion || matchResultKey(cached) !== matchResultKey(m))) {
    after(() => rescoreUserRfp(profile, rfp));
  }

  // The richer fields (contact, eventUrl, attachments, evaluation criteria,
  // contract duration, attachment_rollup) live in rfp_cache.raw — the
  // populator stores the full V2EnrichedEvent there. Pull them out so the
  // detail page can render contact info and feed the LLM summary endpoints
  // with the same shape /api/events uses.
  const raw = (rfp.raw ?? {}) as Record<string, unknown>;
  const rawLicenses = rawLicenseRequirements(raw);
  const contact = (raw.contact ?? {}) as { name?: string; email?: string; phone?: string };

  return NextResponse.json(
    {
      rfp: {
        id: rfp.id,
        title: rfp.title,
        description: rfp.description,
        agency: rfp.agency,
        location: rfp.location,
        deadline: rfp.deadline,
        sourceId: rfp.sourceId,
        estimatedValueUsd: rfp.estimatedValueUsd,
        // Typed cache columns
        capabilities: rfp.capabilities ?? [],
        naicsCodes: rfp.naicsCodes ?? [],
        certificationsRequired: rfp.certificationsRequired ?? [],
        // Prefer the RFP's own wording over the parsed class codes.
        licensesRequired: rawLicenses.length > 0 ? rawLicenses : (rfp.licensesRequired ?? []),
        setAsideTypes: rfp.setAsideLockout ?? [],
        deliverables: rfp.deliverables ?? [],
        incumbentVendor: rfp.incumbentVendor,
        incumbentContractEnd: rfp.incumbentContractEnd,
        // Raw payload extras (populator writes the full V2EnrichedEvent)
        industry: raw.industry ?? null,
        contractType: raw.procurement_type ?? null,
        contractDuration: raw.contract_duration ?? null,
        evaluationCriteria: Array.isArray(raw.evaluation_criteria)
          ? (raw.evaluation_criteria as string[])
          : [],
        clearancesRequired: Array.isArray(raw.clearances_required)
          ? (raw.clearances_required as string[])
          : [],
        attachmentUrls: Array.isArray(raw.attachment_urls)
          ? (raw.attachment_urls as string[])
          : [],
        mirroredAttachments: Array.isArray(raw.mirrored_attachments)
          ? (raw.mirrored_attachments as Array<{ filename?: string; s3_key?: string; original_url?: string | null }>)
              .filter((m) => m && typeof m.s3_key === "string" && typeof m.filename === "string")
              .map((m) => ({
                filename: m.filename!,
                s3Key: m.s3_key!,
                originalUrl: m.original_url ?? null,
              }))
          : [],
        attachmentRollup: raw.attachment_rollup ?? null,
        eventUrl: raw.source_url ?? null,
        contactName: contact.name ?? null,
        contactEmail: contact.email ?? null,
        contactPhone: contact.phone ?? null,
      },
      score: m.score,
      resultKey: matchResultKey(m),
      winProbability: m.winProbability,
      tier: m.tier,
      primeEligible: m.primeEligible,
      subEligible: m.subEligible,
      gateFailures: m.gateFailures,
      hardRequirements: hardRequirements(profile, rfp),
      incumbent: m.incumbent,
      dataQuality: m.dataQuality,
      breakdown: m.breakdown,
      advantages: m.advantages ?? [],
      subTrack: m.subTrack,
      thinlyScored: {
        prime: isThinlyScored(m.breakdown),
        sub: isThinlyScored(m.subTrack.breakdown),
      },
    },
    { headers: { "Cache-Control": "private, max-age=30" } },
  );
}
