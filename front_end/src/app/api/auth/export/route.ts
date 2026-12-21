// Download my data: everything Civitas stores about the signed-in account,
// as one JSON file. Uploaded contract files themselves are not inlined; the
// export lists them, and they can be downloaded from the Contracts page.

import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import {
  claims,
  contracts,
  generatedDocuments,
  matchImpressions,
  matchOutcomes,
  matchState,
  rfpTasks,
} from "@/db/schema";
import { getUserData } from "@/lib/user-data";
import { getAuthenticatedUser } from "@/lib/auth";
import { getUserById } from "@/db/queries/users";
import { getFullProfile } from "@/db/queries/profile";
import { logSecurityEvent } from "@/lib/security-log";
import { recordEvent } from "@/lib/event-log";

/** Drop embedding vectors (large, and meaningless to a person) at any depth. */
function withoutEmbeddings(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutEmbeddings);
  if (value instanceof Date || value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "embedding") continue;
    out[k] = withoutEmbeddings(v);
  }
  return out;
}

export async function GET(request: Request) {
  const auth = await getAuthenticatedUser(request);
  if (!auth) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }

  const user = await getUserById(auth.userId);
  if (!user) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

  const [
    profile,
    contractRows,
    claimRows,
    matchRows,
    taskRows,
    documentRows,
    impressionRows,
    outcomeRows,
    legacy,
  ] = await Promise.all([
      getFullProfile(user.id),
      db.select().from(contracts).where(eq(contracts.userId, user.id)),
      db.select().from(claims).where(eq(claims.userId, user.id)),
      db.select().from(matchState).where(eq(matchState.userId, user.id)),
      db.select().from(rfpTasks).where(eq(rfpTasks.userId, user.id)),
      db.select().from(generatedDocuments).where(eq(generatedDocuments.userId, user.id)),
      db.select().from(matchImpressions).where(eq(matchImpressions.userId, user.id)),
      db.select().from(matchOutcomes).where(eq(matchOutcomes.userId, user.id)),
      // Pre-Postgres per-user JSON, which some routes still read as a
      // fallback. Not every account has one.
      getUserData(user.username).catch(() => null),
    ]);

  const data = withoutEmbeddings({
    exportedAt: new Date().toISOString(),
    account: {
      username: user.username,
      email: user.email,
      emailVerified: user.emailVerified,
      createdAt: user.createdAt,
    },
    profile,
    contracts: contractRows,
    claims: claimRows,
    rfpActivity: matchRows,
    tasks: taskRows,
    generatedDocuments: documentRows,
    matchHistory: { impressions: impressionRows, outcomes: outcomeRows },
    // Named fields only. The legacy file also holds password hashes and old
    // tokens, which must never be exported.
    legacy: legacy
      ? {
          profile: legacy.profile ?? null,
          generatedPlansByRfp: legacy.generated_poe_by_rfp ?? {},
          generatedProposalsByRfp: legacy.generated_proposal_by_rfp ?? {},
        }
      : null,
  });

  logSecurityEvent({
    type: "data_exported",
    username: user.username,
    ip: request.headers.get("x-forwarded-for") || undefined,
  });
  void recordEvent(user.username, "data_exported");

  const date = new Date().toISOString().slice(0, 10);
  return new NextResponse(JSON.stringify(data, null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="civitas-data-${date}.json"`,
      "Cache-Control": "no-store",
    },
  });
}
