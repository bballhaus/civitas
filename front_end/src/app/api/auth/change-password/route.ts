// Change password — Postgres-backed (Architecture-v2 § 11).

import { NextResponse } from "next/server";
import {
  getAuthenticatedUser,
  verifyPassword,
  validatePassword,
  hashPassword,
  signJwt,
  setAuthCookie,
} from "@/lib/auth";
import { getUserById, updatePasswordHash, bumpSessionVersion } from "@/db/queries/users";
import { deleteAccountTokens } from "@/db/queries/account-tokens";
import { logSecurityEvent } from "@/lib/security-log";
import { recordEvent, recordError } from "@/lib/event-log";

export async function POST(request: Request) {
  const auth = await getAuthenticatedUser(request);
  if (!auth) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }

  try {
    const body = await request.json();
    const currentPassword = body.current_password || "";
    const newPassword = body.new_password || "";

    if (!currentPassword || !newPassword) {
      return NextResponse.json(
        { error: "Current password and new password are required." },
        { status: 400 },
      );
    }

    const user = await getUserById(auth.userId);
    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    const valid = await verifyPassword(currentPassword, user.passwordHash);
    if (!valid) {
      return NextResponse.json(
        { error: "Current password is incorrect." },
        { status: 400 },
      );
    }

    const passwordError = validatePassword(newPassword);
    if (passwordError) {
      return NextResponse.json({ error: passwordError }, { status: 400 });
    }

    await updatePasswordHash(user.id, await hashPassword(newPassword));

    logSecurityEvent({
      type: "password_change",
      username: user.username,
      ip: request.headers.get("x-forwarded-for") || undefined,
    });
    void recordEvent(user.username, "password_change");

    // End every other session, then re-issue this one under the new version
    // so the person who just changed the password stays signed in.
    const sessionVersion = await bumpSessionVersion(user.id);
    // Cancel reset and email-change links issued under the old password.
    await deleteAccountTokens(user.id);
    const response = NextResponse.json({ message: "Password changed successfully." });
    setAuthCookie(response, await signJwt(user.id, user.username, sessionVersion));
    return response;
  } catch (err) {
    console.error("Change password error:", err);
    recordError(auth.username, {
      source: "api/auth/change-password",
      code: err instanceof Error ? err.name : "UNKNOWN",
      message: err instanceof Error ? err.message : String(err),
      statusCode: 500,
    });
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
