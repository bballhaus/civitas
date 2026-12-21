// Delete account. Permanent: requires the current password, closes the
// account, removes the user's data (see lib/account-deletion.ts) and clears
// the session cookie. Answers 202 when the account is closed but file
// cleanup is still pending.

import { NextResponse } from "next/server";
import { clearAuthCookie, getAuthenticatedUser, verifyPassword } from "@/lib/auth";
import { getUserById } from "@/db/queries/users";
import { AccountFilesError, deleteAccount } from "@/lib/account-deletion";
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

    let filesPending = false;
    try {
      await deleteAccount(user);
    } catch (err) {
      if (!(err instanceof AccountFilesError)) throw err;
      // The account is closed, but some files are still in S3. The hourly
      // cron retries until they are gone, then removes the row.
      filesPending = true;
      console.error("Delete account: file purge failed, deletion pending:", err.cause);
      recordError(user.username, {
        source: "api/auth/delete-account",
        code: "S3_PURGE_PENDING",
        message: err.cause instanceof Error ? err.cause.message : String(err.cause),
        statusCode: 202,
      });
    }

    logSecurityEvent({
      type: "account_deleted",
      username: user.username,
      ip: request.headers.get("x-forwarded-for") || undefined,
      details: filesPending ? "file cleanup pending" : undefined,
    });
    void recordEvent(user.username, "account_deleted");

    const response = filesPending
      ? NextResponse.json(
          {
            message:
              "Your account is closed and you have been signed out. We are still removing your stored files and will finish automatically.",
            pending: true,
          },
          { status: 202 },
        )
      : NextResponse.json({ message: "Your account has been deleted." });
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
