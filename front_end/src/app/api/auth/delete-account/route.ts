// Delete account. Permanent: requires the current password, removes the
// user's data (see lib/account-deletion.ts) and clears the session cookie.

import { NextResponse } from "next/server";
import { clearAuthCookie, getAuthenticatedUser, verifyPassword } from "@/lib/auth";
import { getUserById } from "@/db/queries/users";
import { deleteAccount } from "@/lib/account-deletion";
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
    if (!currentPassword) {
      return NextResponse.json(
        { error: "Current password is required." },
        { status: 400 },
      );
    }

    const user = await getUserById(auth.userId);
    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }
    if (!(await verifyPassword(currentPassword, user.passwordHash))) {
      return NextResponse.json({ error: "Current password is incorrect." }, { status: 400 });
    }

    const { s3Failures } = await deleteAccount(user);

    logSecurityEvent({
      type: "account_deleted",
      username: user.username,
      ip: request.headers.get("x-forwarded-for") || undefined,
      details: s3Failures > 0 ? `${s3Failures} S3 object(s) failed to delete` : undefined,
    });
    void recordEvent(user.username, "account_deleted");
    if (s3Failures > 0) {
      recordError(user.username, {
        source: "api/auth/delete-account",
        code: "S3_CLEANUP_INCOMPLETE",
        message: `${s3Failures} S3 object(s) failed to delete for user ${user.id}`,
        statusCode: 200,
      });
    }

    const response = NextResponse.json({ message: "Your account has been deleted." });
    clearAuthCookie(response);
    return response;
  } catch (err) {
    console.error("Delete account error:", err);
    recordError(auth.username, {
      source: "api/auth/delete-account",
      code: err instanceof Error ? err.name : "UNKNOWN",
      message: err instanceof Error ? err.message : String(err),
      statusCode: 500,
    });
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
