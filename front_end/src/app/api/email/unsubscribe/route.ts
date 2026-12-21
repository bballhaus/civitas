// Unsubscribe from the daily roundup via the signed link in the email.
//
// GET  — the visible link in the email; turns the roundup off and shows a
//        confirmation page.
// POST — RFC 8058 one-click unsubscribe, which mail clients call directly
//        from their own "Unsubscribe" button (List-Unsubscribe-Post header).
//
// No session is needed: the token proves the request came from the email.

import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { profiles, users } from "@/db/schema";
import { verifyUnsubscribeToken } from "@/lib/auth";
import { recordEvent } from "@/lib/event-log";

async function unsubscribe(request: Request): Promise<boolean> {
  const token = new URL(request.url).searchParams.get("token") ?? "";
  const userId = await verifyUnsubscribeToken(token);
  if (!userId) return false;

  const [row] = await db
    .update(profiles)
    .set({ dailyRoundupEnabled: false, updatedAt: new Date() })
    .where(eq(profiles.userId, userId))
    .returning({ userId: profiles.userId });
  if (!row) return false;

  const [user] = await db
    .select({ username: users.username })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (user) void recordEvent(user.username, "roundup_unsubscribed");
  return true;
}

export async function GET(request: Request) {
  const ok = await unsubscribe(request);
  return NextResponse.redirect(
    new URL(ok ? "/unsubscribed" : "/unsubscribed?error=1", request.url),
  );
}

export async function POST(request: Request) {
  const ok = await unsubscribe(request);
  return ok
    ? new NextResponse(null, { status: 204 })
    : NextResponse.json({ error: "Invalid unsubscribe link" }, { status: 400 });
}
