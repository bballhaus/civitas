// Change email, step 2. The link emailed to the new address opens the
// /confirm-email-change page, whose button POSTs the token here.
//
// Only POST changes anything. Mail scanners and link previews fetch links
// with GET, and a GET that redeemed the token would change the address
// (and burn the link) before the person ever clicked.

import { NextResponse } from "next/server";
import { consumeAccountToken, deleteAccountTokens } from "@/db/queries/account-tokens";
import { getUserByEmail, getUserById, updateEmail } from "@/db/queries/users";
import { sendEmailChangedNotice } from "@/lib/email";
import { logSecurityEvent } from "@/lib/security-log";
import { recordEvent, recordError } from "@/lib/event-log";

/** Old links, or a client that follows the API URL directly: show the page. */
export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get("token") ?? "";
  return NextResponse.redirect(
    new URL(`/confirm-email-change?token=${encodeURIComponent(token)}`, request.url),
  );
}

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const token = typeof body.token === "string" ? body.token.trim() : "";

    const row = await consumeAccountToken(token, "email_change");
    const user = row?.newEmail ? await getUserById(row.userId) : null;
    if (!row?.newEmail || !user) {
      return NextResponse.json(
        { error: "This confirmation link is invalid or has expired. Request the change again from your profile." },
        { status: 400 },
      );
    }

    // The address may have been claimed between the request and the click.
    if (await getUserByEmail(row.newEmail)) {
      return NextResponse.json(
        { error: "That email now belongs to another account, so it wasn't changed." },
        { status: 409 },
      );
    }

    const oldEmail = user.email;
    await updateEmail(user.id, row.newEmail);
    // A password-reset link already sent to the old inbox must stop working.
    await deleteAccountTokens(user.id);

    logSecurityEvent({ type: "email_changed", username: user.username });
    void recordEvent(user.username, "email_changed");
    // Best effort: the change already happened, so a failed notice must not
    // turn into an error.
    void sendEmailChangedNotice(oldEmail, row.newEmail).catch(() => {});

    return NextResponse.json({ message: "Your email has been changed.", email: row.newEmail });
  } catch (err) {
    console.error("Confirm email change error:", err);
    recordError(null, {
      source: "api/auth/confirm-email-change",
      code: err instanceof Error ? err.name : "UNKNOWN",
      message: err instanceof Error ? err.message : String(err),
      statusCode: 500,
    });
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
