// Sign out of all devices: invalidates every session for the account,
// including the one making the request.

import { NextResponse } from "next/server";
import { clearAuthCookie, getAuthenticatedUser } from "@/lib/auth";
import { bumpSessionVersion } from "@/db/queries/users";
import { logSecurityEvent } from "@/lib/security-log";
import { recordEvent } from "@/lib/event-log";

export async function POST(request: Request) {
  const auth = await getAuthenticatedUser(request);
  if (!auth) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }

  await bumpSessionVersion(auth.userId);
  logSecurityEvent({
    type: "sessions_revoked",
    username: auth.username,
    ip: request.headers.get("x-forwarded-for") || undefined,
  });
  void recordEvent(auth.username, "sessions_revoked");

  const response = new NextResponse(null, { status: 204 });
  clearAuthCookie(response);
  return response;
}
