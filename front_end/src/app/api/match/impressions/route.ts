// POST /api/match/impressions — record which matches the user was shown.
//
// Body: { surface: ImpressionSurface, visitId?, items: [{ rfpId, resultKey, position?, exploration? }] }
// Sent by lib/impression-tracker.ts; feeds match_impressions (training data
// for learned weights, see docs/Matching-Finetuning.md § 3.1).

import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth";
import { config } from "@/lib/config";
import { logMatchImpressions, parseImpressionBody } from "@/lib/match-learning-log";
import { checkRateLimit } from "@/lib/rate-limit";

export async function POST(request: Request) {
  const auth = await getAuthenticatedUser(request);
  if (!auth) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }

  const { limit, windowMs } = config.kpi.rateLimit;
  if (!checkRateLimit(`impressions:${auth.userId}`, limit, windowMs).allowed) {
    return NextResponse.json({ error: "Rate limited" }, { status: 429 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = parseImpressionBody(body, config.kpi.maxBatchSize);
  if (!parsed) {
    return NextResponse.json({ error: "Invalid impression payload" }, { status: 400 });
  }

  const logged = await logMatchImpressions(auth.userId, parsed.surface, parsed.items, parsed.visitId);
  return NextResponse.json({ logged });
}
