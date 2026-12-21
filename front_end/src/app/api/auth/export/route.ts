// Download my data: everything Civitas stores about the signed-in account,
// as one JSON file. Uploaded contract files themselves are not inlined; the
// export lists them, and they can be downloaded from the Contracts page.
//
// The response is streamed. Match history is append-only and grows with
// every visit to the matches page, and a buffered response is capped at
// 4.5 MB on Vercel, so a long-lived account could not download anything.
// History is read from Postgres in batches and written as it arrives, so
// neither the response size nor memory use depends on how much there is.

import { and, asc, eq, gt } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/db/client";
import {
  claims,
  contracts,
  generatedDocuments,
  matchImpressions,
  matchOutcomes,
  matchState,
  rfpTasks,
  type User,
} from "@/db/schema";
import { getAuthenticatedUser } from "@/lib/auth";
import { getUserById } from "@/db/queries/users";
import { getFullProfile } from "@/db/queries/profile";
import { getUserData } from "@/lib/user-data";
import { logSecurityEvent } from "@/lib/security-log";
import { recordEvent } from "@/lib/event-log";

const HISTORY_BATCH = 500;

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

const json = (value: unknown) => JSON.stringify(withoutEmbeddings(value));

/** A user's rows from an append-only table, oldest id first, in batches. */
async function* historyRows(
  table: typeof matchImpressions | typeof matchOutcomes,
  userId: string,
): AsyncGenerator<unknown> {
  let after: string | null = null;
  for (;;) {
    const rows: { id: string }[] = await db
      .select()
      .from(table)
      .where(and(eq(table.userId, userId), after ? gt(table.id, after) : undefined))
      .orderBy(asc(table.id))
      .limit(HISTORY_BATCH);
    yield* rows;
    if (rows.length < HISTORY_BATCH) return;
    after = rows[rows.length - 1].id;
  }
}

/** A JSON array written one row per line, without holding it all in memory. */
async function* jsonArray(rows: AsyncGenerator<unknown>): AsyncGenerator<string> {
  yield "[";
  let first = true;
  for await (const row of rows) {
    yield (first ? "\n" : ",\n") + json(row);
    first = false;
  }
  yield first ? "]" : "\n]";
}

/** The export document, as a sequence of text chunks that concatenate to valid JSON. */
async function* exportChunks(user: User): AsyncGenerator<string> {
  const [profile, contractRows, claimRows, matchRows, taskRows, documentRows, legacy] =
    await Promise.all([
      getFullProfile(user.id),
      db.select().from(contracts).where(eq(contracts.userId, user.id)),
      db.select().from(claims).where(eq(claims.userId, user.id)),
      db.select().from(matchState).where(eq(matchState.userId, user.id)),
      db.select().from(rfpTasks).where(eq(rfpTasks.userId, user.id)),
      db.select().from(generatedDocuments).where(eq(generatedDocuments.userId, user.id)),
      // Pre-Postgres per-user JSON, which some routes still read as a
      // fallback. Not every account has one.
      getUserData(user.username).catch(() => null),
    ]);

  const sections: [string, unknown][] = [
    ["exportedAt", new Date().toISOString()],
    [
      "account",
      {
        username: user.username,
        email: user.email,
        emailVerified: user.emailVerified,
        createdAt: user.createdAt,
      },
    ],
    ["profile", profile],
    ["contracts", contractRows],
    ["claims", claimRows],
    ["rfpActivity", matchRows],
    ["tasks", taskRows],
    ["generatedDocuments", documentRows],
    // Named fields only. The legacy file also holds password hashes and old
    // tokens, which must never be exported.
    [
      "legacy",
      legacy
        ? {
            profile: legacy.profile ?? null,
            generatedPlansByRfp: legacy.generated_poe_by_rfp ?? {},
            generatedProposalsByRfp: legacy.generated_proposal_by_rfp ?? {},
          }
        : null,
    ],
  ];

  yield "{\n";
  for (const [key, value] of sections) {
    yield `${JSON.stringify(key)}: ${json(value)},\n`;
  }
  yield `"matchHistory": {\n"impressions": `;
  yield* jsonArray(historyRows(matchImpressions, user.id));
  yield `,\n"outcomes": `;
  yield* jsonArray(historyRows(matchOutcomes, user.id));
  yield "\n}\n}\n";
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

  logSecurityEvent({
    type: "data_exported",
    username: user.username,
    ip: request.headers.get("x-forwarded-for") || undefined,
  });
  void recordEvent(user.username, "data_exported");

  const encoder = new TextEncoder();
  const chunks = exportChunks(user);
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await chunks.next();
        if (done) controller.close();
        else controller.enqueue(encoder.encode(value));
      } catch (err) {
        // Headers are already sent, so the download is cut short rather
        // than finished with a misleading, valid-looking file.
        console.error("[auth/export] stream failed:", err);
        controller.error(err);
      }
    },
    async cancel() {
      await chunks.return(undefined);
    },
  });

  const date = new Date().toISOString().slice(0, 10);
  return new Response(stream, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="civitas-data-${date}.json"`,
      "Cache-Control": "no-store",
    },
  });
}
