// Change email, step 1: confirm the password, then email a confirmation
// link to the NEW address. Nothing changes on the account until that link
// is opened (see ../confirm-email-change), so a typo cannot lock anyone out.

import { NextResponse } from "next/server";
import { appOrigin, getAuthenticatedUser, verifyPassword } from "@/lib/auth";
import { getUserByEmail, getUserById } from "@/db/queries/users";
import { getPendingUserByEmail } from "@/db/queries/pending-users";
import { createAccountToken } from "@/db/queries/account-tokens";
import { sendEmailChangeConfirmation } from "@/lib/email";
import { logSecurityEvent } from "@/lib/security-log";
import { recordEvent, recordError } from "@/lib/event-log";

const EMAIL_CHANGE_TTL_MS = 24 * 60 * 60 * 1000; // link is valid for 24 hours

export async function POST(request: Request) {
  const auth = await getAuthenticatedUser(request);
  if (!auth) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }

  try {
    const body = await request.json();
    const newEmail = (body.new_email || "").trim().toLowerCase();
    const currentPassword = body.current_password || "";

    if (!newEmail || !currentPassword) {
      return NextResponse.json(
        { error: "New email and current password are required." },
        { status: 400 },
      );
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
      return NextResponse.json(
        { error: "Please enter a valid email address." },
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
    if (newEmail === user.email) {
      return NextResponse.json({ error: "That is already your email." }, { status: 400 });
    }
    // An unexpired signup reserves its address; an expired one can no longer
    // become an account, so it must not block the change.
    const pending = await getPendingUserByEmail(newEmail);
    const reserved = pending !== null && pending.expiresAt.getTime() > Date.now();
    if ((await getUserByEmail(newEmail)) || reserved) {
      return NextResponse.json(
        { error: "An account with that email already exists." },
        { status: 400 },
      );
    }

    const token = await createAccountToken({
      userId: user.id,
      purpose: "email_change",
      ttlMs: EMAIL_CHANGE_TTL_MS,
      newEmail,
    });
    const sent = await sendEmailChangeConfirmation(newEmail, token, appOrigin(request));
    if (!sent) {
      return NextResponse.json(
        { error: "We couldn't send the confirmation email. Please try again." },
        { status: 502 },
      );
    }

    logSecurityEvent({
      type: "email_change_requested",
      username: user.username,
      ip: request.headers.get("x-forwarded-for") || undefined,
    });
    void recordEvent(user.username, "email_change_requested");

    return NextResponse.json({
      message: `We sent a confirmation link to ${newEmail}. Your email changes once you open it.`,
    });
  } catch (err) {
    console.error("Change email error:", err);
    recordError(auth.username, {
      source: "api/auth/change-email",
      code: err instanceof Error ? err.name : "UNKNOWN",
      message: err instanceof Error ? err.message : String(err),
      statusCode: 500,
    });
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
