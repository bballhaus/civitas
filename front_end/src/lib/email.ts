/**
 * Transactional email via Resend.
 *
 * Setup:
 *   1. Add `civitas-ai.net` to your Resend dashboard and verify DNS.
 *   2. Set RESEND_API_KEY in env (starts with `re_`).
 *   3. Set CIVITAS_FROM_EMAIL to a verified sender on that domain,
 *      e.g. `Civitas <register@civitas-ai.net>`.
 *
 * In dev without RESEND_API_KEY or CIVITAS_FROM_EMAIL, sendEmail logs
 * the message instead of dispatching it and returns true so the calling
 * flow (signup, password reset, daily digest) continues to work locally.
 * Outside dev the same misconfiguration returns false.
 */
import { Resend } from "resend";

const API_KEY = process.env.RESEND_API_KEY || "";
const FROM_EMAIL = process.env.CIVITAS_FROM_EMAIL || "";
const isDev = process.env.NODE_ENV === "development";

const resend = API_KEY ? new Resend(API_KEY) : null;

interface EmailParams {
  to: string;
  subject: string;
  textBody: string;
  htmlBody?: string;
  /** Extra message headers, e.g. List-Unsubscribe. */
  headers?: Record<string, string>;
}

export async function sendEmail(params: EmailParams): Promise<boolean> {
  if (!resend || !FROM_EMAIL) {
    console.log(
      `[Email] RESEND_API_KEY or CIVITAS_FROM_EMAIL not set. Would send to ${params.to}: ${params.subject}`,
    );
    if (isDev) console.log(`[Email] Body: ${params.textBody}`);
    // Outside dev nothing was delivered, so callers must not report success.
    return isDev;
  }

  const { data, error } = await resend.emails.send({
    from: FROM_EMAIL,
    to: [params.to],
    subject: params.subject,
    text: params.textBody,
    ...(params.htmlBody ? { html: params.htmlBody } : {}),
    ...(params.headers ? { headers: params.headers } : {}),
  });

  if (error) {
    console.error(`[Email] Failed to send to ${params.to}:`, error);
    return false;
  }
  console.log(`[Email] Sent to ${params.to} (id=${data?.id}): ${params.subject}`);
  return true;
}

export async function sendVerificationEmail(
  email: string,
  username: string,
  token: string,
  host: string,
  proto: string
): Promise<boolean> {
  const verifyUrl = `${proto}://${host}/api/auth/verify-email?token=${token}&username=${encodeURIComponent(username)}`;

  return sendEmail({
    to: email,
    subject: "Verify your Civitas account",
    textBody: `Welcome to Civitas!\n\nPlease verify your email by clicking the link below:\n\n${verifyUrl}\n\nIf you didn't create this account, you can ignore this email.`,
    htmlBody: `
      <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
        <h2 style="color: #1a1a1a;">Welcome to Civitas</h2>
        <p>Please verify your email address by clicking the button below:</p>
        <p style="margin: 24px 0;">
          <a href="${verifyUrl}" style="background: #3C89C6; color: white; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: 600;">
            Verify Email
          </a>
        </p>
        <p style="color: #666; font-size: 14px;">Or copy this link: ${verifyUrl}</p>
        <p style="color: #999; font-size: 12px;">If you didn't create this account, you can ignore this email.</p>
      </div>
    `,
  });
}

export interface RoundupRfp {
  rfpId: string;
  title: string;
  agency: string | null;
  matchScore: number; // 0-100
  deadline: string | null; // ISO date or null
  detailUrl: string; // absolute URL to /dashboard/rfp/[id]
}

/**
 * Daily morning roundup of unviewed >75% matches.
 *
 * Caller is responsible for filtering — this just renders. If `rfps` is
 * empty the cron skips the send entirely (see /api/cron/daily-roundup),
 * so we don't bother with an empty-state body here.
 */
export async function sendDailyRoundupEmail(
  email: string,
  rfps: RoundupRfp[],
  appOrigin: string,
  /** Signed token that turns the roundup off without signing in. */
  unsubscribeToken: string,
): Promise<boolean> {
  const tokenParam = encodeURIComponent(unsubscribeToken);
  // The visible link opens a page with a confirm button. The header URL is
  // the API endpoint mail clients POST to for one-click unsubscribe.
  const unsubscribeUrl = `${appOrigin}/unsubscribe?token=${tokenParam}`;
  const oneClickUrl = `${appOrigin}/api/email/unsubscribe?token=${tokenParam}`;
  const subject =
    rfps.length === 1
      ? "1 new RFP match this morning"
      : `${rfps.length} new RFP matches this morning`;

  const textLines = [
    "Your daily Civitas roundup",
    "",
    `${rfps.length} new ${rfps.length === 1 ? "RFP is" : "RFPs are"} above a 75% match and waiting for your first look.`,
    "",
    ...rfps.map((r, i) => {
      const lines = [
        `${i + 1}. ${r.title} — ${Math.round(r.matchScore)}% match`,
      ];
      if (r.agency) lines.push(`   ${r.agency}`);
      if (r.deadline) lines.push(`   Closes ${r.deadline}`);
      lines.push(`   ${r.detailUrl}`);
      return lines.join("\n");
    }),
    "",
    `View matches: ${appOrigin}/matches`,
    "",
    "You're getting this because you opted in to the daily roundup.",
    `Unsubscribe: ${unsubscribeUrl}`,
  ];

  const htmlRows = rfps
    .map((r) => {
      const meta = [
        r.agency ? `<span style="color:#475569;">${escapeHtml(r.agency)}</span>` : "",
        r.deadline ? `<span style="color:#dc2626;">Closes ${escapeHtml(r.deadline)}</span>` : "",
      ]
        .filter(Boolean)
        .join(" &middot; ");
      return `
        <tr>
          <td style="padding:14px 0; border-bottom:1px solid #e2e8f0;">
            <div style="font-size:15px; font-weight:600; color:#0f172a;">
              <a href="${escapeHtml(r.detailUrl)}" style="color:#3C89C6; text-decoration:none;">${escapeHtml(r.title)}</a>
            </div>
            <div style="font-size:13px; color:#475569; margin-top:4px;">
              <span style="display:inline-block; padding:2px 8px; border-radius:999px; background:#dbeafe; color:#1d4ed8; font-weight:600; font-size:12px;">${Math.round(r.matchScore)}% match</span>
              ${meta ? `&nbsp; ${meta}` : ""}
            </div>
          </td>
        </tr>`;
    })
    .join("");

  return sendEmail({
    to: email,
    subject,
    // Lets Gmail, Apple Mail and others show their own Unsubscribe button
    // (RFC 8058 one-click).
    headers: {
      "List-Unsubscribe": `<${oneClickUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
    textBody: textLines.join("\n"),
    htmlBody: `
      <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; color:#0f172a;">
        <h2 style="color:#1a1a1a; margin-bottom:8px;">Your daily Civitas roundup</h2>
        <p style="color:#475569; margin-top:0;">
          ${rfps.length} new ${rfps.length === 1 ? "RFP is" : "RFPs are"} above a 75% match and waiting for your first look.
        </p>
        <table style="width:100%; border-collapse:collapse; margin-top:16px;">${htmlRows}</table>
        <p style="margin: 24px 0;">
          <a href="${escapeHtml(appOrigin)}/matches" style="background:#3C89C6; color:white; padding:12px 20px; border-radius:6px; text-decoration:none; font-weight:600;">
            View matches
          </a>
        </p>
        <p style="color:#94a3b8; font-size:12px;">
          You're getting this because you opted in to the daily roundup.
          <a href="${escapeHtml(unsubscribeUrl)}" style="color:#94a3b8;">Unsubscribe</a>
        </p>
      </div>
    `,
  });
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export async function sendPasswordResetEmail(
  email: string,
  token: string,
  origin: string,
): Promise<boolean> {
  const resetUrl = `${origin}/reset-password?token=${encodeURIComponent(token)}`;

  return sendEmail({
    to: email,
    subject: "Reset your Civitas password",
    textBody: `A password reset was requested for your Civitas account.\n\nClick the link below to set a new password:\n\n${resetUrl}\n\nThis link expires in 1 hour.\n\nIf you didn't request this, you can ignore this email.`,
    htmlBody: `
      <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
        <h2 style="color: #1a1a1a;">Reset Your Password</h2>
        <p>A password reset was requested for your Civitas account.</p>
        <p style="margin: 24px 0;">
          <a href="${resetUrl}" style="background: #3C89C6; color: white; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: 600;">
            Reset Password
          </a>
        </p>
        <p style="color: #666; font-size: 14px;">Or copy this link: ${resetUrl}</p>
        <p style="color: #999; font-size: 12px;">This link expires in 1 hour. If you didn't request this, you can ignore this email.</p>
      </div>
    `,
  });
}

/** Sent to the NEW address; the change only happens when the link is opened. */
export async function sendEmailChangeConfirmation(
  newEmail: string,
  token: string,
  origin: string,
): Promise<boolean> {
  const confirmUrl = `${origin}/confirm-email-change?token=${encodeURIComponent(token)}`;

  return sendEmail({
    to: newEmail,
    subject: "Confirm your new Civitas email",
    textBody: `Someone asked to use this address for their Civitas account.\n\nOpen the link below to confirm the change:\n\n${confirmUrl}\n\nThis link expires in 24 hours.\n\nIf this wasn't you, you can ignore this email and nothing will change.`,
    htmlBody: `
      <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
        <h2 style="color: #1a1a1a;">Confirm your new email</h2>
        <p>Someone asked to use this address for their Civitas account.</p>
        <p style="margin: 24px 0;">
          <a href="${confirmUrl}" style="background: #3C89C6; color: white; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: 600;">
            Confirm email
          </a>
        </p>
        <p style="color: #666; font-size: 14px;">Or copy this link: ${confirmUrl}</p>
        <p style="color: #999; font-size: 12px;">This link expires in 24 hours. If this wasn't you, you can ignore this email and nothing will change.</p>
      </div>
    `,
  });
}

/** Sent to the OLD address after a change, so a takeover does not go unnoticed. */
export async function sendEmailChangedNotice(
  oldEmail: string,
  newEmail: string,
): Promise<boolean> {
  return sendEmail({
    to: oldEmail,
    subject: "Your Civitas email was changed",
    textBody: `The email on your Civitas account was changed to ${newEmail}.\n\nIf you made this change, you don't need to do anything.\n\nIf you didn't, reply to this email right away so we can help you recover the account.`,
    htmlBody: `
      <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
        <h2 style="color: #1a1a1a;">Your email was changed</h2>
        <p>The email on your Civitas account was changed to <strong>${escapeHtml(newEmail)}</strong>.</p>
        <p>If you made this change, you don't need to do anything.</p>
        <p>If you didn't, reply to this email right away so we can help you recover the account.</p>
      </div>
    `,
  });
}
