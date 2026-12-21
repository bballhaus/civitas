// Reset password — Postgres-backed (Architecture-v2 § 11).
//
// Redeems the single-use token from the emailed link, stores the new hash,
// and signs the account out everywhere.

import { NextResponse } from "next/server";
import { hashPassword, validatePassword } from "@/lib/auth";
import { consumeAccountToken, deleteAccountTokens } from "@/db/queries/account-tokens";
import { getUserById, updatePasswordHash, bumpSessionVersion } from "@/db/queries/users";
import { logSecurityEvent } from "@/lib/security-log";
import { recordEvent, recordError } from "@/lib/event-log";

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const token = (body.token || "").trim();
    const newPassword = body.new_password || "";

    if (!token || !newPassword) {
      return NextResponse.json(
        { error: "Token and new password are required." },
        { status: 400 },
      );
    }

    // Validate before redeeming, so a weak password does not burn the link.
    const passwordError = validatePassword(newPassword);
    if (passwordError) {
      return NextResponse.json({ error: passwordError }, { status: 400 });
    }

    const row = await consumeAccountToken(token, "password_reset");
    const user = row ? await getUserById(row.userId) : null;
    if (!user) {
      return NextResponse.json(
        { error: "Invalid or expired reset link. Please request a new one." },
        { status: 400 },
      );
    }

    await updatePasswordHash(user.id, await hashPassword(newPassword));
    await bumpSessionVersion(user.id);
    // Also cancels any email-change link requested before the reset.
    await deleteAccountTokens(user.id);

    logSecurityEvent({
      type: "password_reset_complete",
      username: user.username,
      ip: request.headers.get("x-forwarded-for") || undefined,
    });
    void recordEvent(user.username, "password_reset_complete");

    return NextResponse.json({ message: "Password has been reset. You can now log in." });
  } catch (err) {
    console.error("Reset password error:", err);
    recordError(null, {
      source: "api/auth/reset-password",
      code: err instanceof Error ? err.name : "UNKNOWN",
      message: err instanceof Error ? err.message : String(err),
      statusCode: 500,
    });
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
