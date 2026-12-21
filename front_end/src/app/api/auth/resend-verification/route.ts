// Resend the signup verification email for a pending (not yet verified) signup.
//
// The caller identifies the attempt with the `signupId` that signup returned,
// not an email address. That lets us report the real outcome without revealing
// which addresses are mid-signup, and a replaced attempt can't look successful.
//
// Re-sends the existing token rather than rotating it, so a first email that
// arrives late still works. Expired attempts are never revived.

import { NextResponse } from "next/server";
import {
  extendPendingUserExpiry,
  getPendingUserById,
} from "@/db/queries/pending-users";
import { sendVerificationEmail } from "@/lib/email";
import { logSecurityEvent } from "@/lib/security-log";
import { recordEvent, recordError } from "@/lib/event-log";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";

const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_IP = 5;
const MAX_PER_EMAIL = 3;
const VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000; // 24h, same as signup
const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function tooManyRequests(resetMs: number) {
  return NextResponse.json(
    { error: "Too many resend attempts. Please try again in a few minutes." },
    {
      status: 429,
      headers: { "Retry-After": String(Math.ceil(resetMs / 1000)) },
    },
  );
}

export async function POST(request: Request) {
  // Keys are prefixed because the limiter's store is shared with signup and
  // password reset, which key on the bare IP.
  const ip = getClientIp(request);
  const ipLimit = checkRateLimit(`resend-ip:${ip}`, MAX_PER_IP, WINDOW_MS);
  if (!ipLimit.allowed) return tooManyRequests(ipLimit.resetMs);

  try {
    const body = await request.json().catch(() => null);
    const signupId = body?.signupId;
    if (typeof signupId !== "string" || !UUID_PATTERN.test(signupId)) {
      return NextResponse.json({ error: "Invalid request." }, { status: 400 });
    }

    const pending = await getPendingUserById(signupId);
    if (!pending || pending.expiresAt.getTime() < Date.now()) {
      return NextResponse.json(
        {
          error:
            "This signup is no longer active. If you already verified your email, sign in. Otherwise, start over.",
        },
        { status: 404 },
      );
    }

    const emailLimit = checkRateLimit(
      `resend-email:${pending.email}`,
      MAX_PER_EMAIL,
      WINDOW_MS,
    );
    if (!emailLimit.allowed) return tooManyRequests(emailLimit.resetMs);

    const host = request.headers.get("host") || "localhost:3000";
    const proto = request.headers.get("x-forwarded-proto") || "http";
    const emailSent = await sendVerificationEmail(
      pending.email,
      pending.username,
      pending.verificationToken,
      host,
      proto,
    );

    logSecurityEvent({
      type: "signup_verification_sent",
      username: pending.username,
      ip,
      details: emailSent ? "resend" : "resend_failed",
    });
    void recordEvent(pending.username, "signup_verification_sent", {
      emailSent,
      resend: true,
    });

    if (!emailSent) {
      return NextResponse.json(
        { error: "We couldn't send the email. Please try again shortly." },
        { status: 502 },
      );
    }

    // Only a successful resend earns the fresh 24h its email promises.
    await extendPendingUserExpiry(
      pending.id,
      new Date(Date.now() + VERIFICATION_TTL_MS),
    );

    return NextResponse.json(
      { ok: true },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    console.error("Resend verification error:", err);
    recordError(null, {
      source: "api/auth/resend-verification",
      code: err instanceof Error ? err.name : "UNKNOWN",
      message: err instanceof Error ? err.message : String(err),
      statusCode: 500,
    });
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
