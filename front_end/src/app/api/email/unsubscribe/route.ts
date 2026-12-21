// Unsubscribe from the daily roundup via the signed link in the email.
//
// POST — turns the roundup off. Called by the button on the /unsubscribe
//        page (the visible link in the email) and by mail clients' own
//        "Unsubscribe" button (RFC 8058 one-click, List-Unsubscribe-Post).
// GET  — changes nothing; it only forwards to the /unsubscribe page. Mail
//        scanners and link previews fetch links with GET, so a GET that
//        unsubscribed would do it without anyone clicking.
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
  const token = new URL(request.url).searchParams.get("token") ?? "";
  return NextResponse.redirect(
    new URL(`/unsubscribe?token=${encodeURIComponent(token)}`, request.url),
  );
}

export async function POST(request: Request) {
  const ok = await unsubscribe(request);
  return ok
    ? new NextResponse(null, { status: 204 })
    : NextResponse.json({ error: "Invalid unsubscribe link" }, { status: 400 });
}
