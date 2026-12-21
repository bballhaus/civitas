// Forgot password — Postgres-backed (Architecture-v2 § 11).
//
// Issues a single-use reset token (account_tokens) and emails the link.
// Always answers with the same message so the response does not reveal
// whether an account exists for the address.

import { NextResponse } from "next/server";
import { appOrigin } from "@/lib/auth";
import { getUserByEmail } from "@/db/queries/users";
import { createAccountToken } from "@/db/queries/account-tokens";
import { logSecurityEvent } from "@/lib/security-log";
import { recordEvent, recordError } from "@/lib/event-log";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { sendPasswordResetEmail } from "@/lib/email";

// 3 reset requests per 15 minutes per IP
const RESET_MAX = 3;
const RESET_WINDOW = 15 * 60 * 1000;
const RESET_TTL_MS = 60 * 60 * 1000; // link is valid for 1 hour

export async function POST(request: Request) {
  const ip = getClientIp(request);
  const rl = checkRateLimit(ip, RESET_MAX, RESET_WINDOW);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Too many requests. Please try again later." },
      { status: 429, headers: { "Retry-After": String(Math.ceil(rl.resetMs / 1000)) } },
    );
  }

  try {
    const body = await request.json();
    const email = (body.email || "").trim().toLowerCase();

    if (!email) {
      return NextResponse.json({ error: "Email is required" }, { status: 400 });
    }

    // Always return success to prevent email enumeration
    const successMsg = "If an account with that email exists, a reset link has been sent.";

    const user = await getUserByEmail(email);
    // No reset for an account that is being deleted.
    if (!user || user.deletionRequestedAt) {
      return NextResponse.json({ message: successMsg });
    }

    const token = await createAccountToken({
      userId: user.id,
      purpose: "password_reset",
      ttlMs: RESET_TTL_MS,
    });
    await sendPasswordResetEmail(user.email, token, appOrigin(request));

    logSecurityEvent({ type: "password_reset_request", username: user.username, ip });
    void recordEvent(user.username, "password_reset_request");

    return NextResponse.json({ message: successMsg });
  } catch (err) {
    console.error("Forgot password error:", err);
    recordError(null, {
      source: "api/auth/forgot-password",
      code: err instanceof Error ? err.name : "UNKNOWN",
      message: err instanceof Error ? err.message : String(err),
      statusCode: 500,
    });
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
