"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

const RESEND_COOLDOWN_SECONDS = 60;

interface VerifyEmailNoticeProps {
  /** Identifies this signup attempt to the resend endpoint. */
  signupId: string;
  email: string;
  /** Whether the server managed to send the first email. */
  initiallySent: boolean;
  onChangeEmail: () => void;
}

/** Post-signup card: where to look for the verification email, and a resend. */
export function VerifyEmailNotice({
  signupId,
  email,
  initiallySent,
  onChangeEmail,
}: VerifyEmailNoticeProps) {
  const [sent, setSent] = useState(initiallySent);
  const [cooldown, setCooldown] = useState(
    initiallySent ? RESEND_COOLDOWN_SECONDS : 0,
  );
  const [isSending, setIsSending] = useState(false);
  const [resent, setResent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown(cooldown - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const handleResend = async () => {
    setError(null);
    setResent(false);
    setIsSending(true);
    try {
      const res = await fetch("/api/auth/resend-verification/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ signupId }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.error || "We couldn't send the email. Please try again.");
        return;
      }
      setSent(true);
      setResent(true);
      setCooldown(RESEND_COOLDOWN_SECONDS);
    } catch {
      setError("Cannot connect to server. Please try again.");
    } finally {
      setIsSending(false);
    }
  };

  let buttonLabel = sent ? "Resend email" : "Try again";
  if (isSending) buttonLabel = "Sending...";
  else if (cooldown > 0) buttonLabel = `Resend email in ${cooldown}s`;

  return (
    <div className="bg-white rounded-xl shadow-lg border border-slate-200 p-8">
      <h1 className="text-2xl font-semibold text-slate-800 mb-2">
        {sent ? "Check your inbox" : "We couldn't send your email"}
      </h1>

      {sent ? (
        <>
          <p className="text-slate-600 text-sm mb-4">
            We sent a verification link to{" "}
            <span className="font-medium text-slate-800">{email}</span>. Click it
            to activate your account. The link expires in 24 hours.
          </p>
          <div className="p-3 mb-6 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-sm">
            <p className="font-medium mb-1">Don&apos;t see it?</p>
            <p>
              Check your spam or junk folder. Work and school email systems
              sometimes quarantine messages from new senders, so look there too,
              or sign up with a personal address.
            </p>
          </div>
        </>
      ) : (
        <p className="text-slate-600 text-sm mb-6">
          Your details are saved, but the verification email to{" "}
          <span className="font-medium text-slate-800">{email}</span>{" "}
          didn&apos;t go out. Try sending it again.
        </p>
      )}

      <div role="status">
        {resent && (
          <p className="p-3 mb-4 rounded-lg bg-green-50 text-green-700 text-sm">
            Email sent. It can take a few minutes to arrive.
          </p>
        )}
      </div>
      {error && (
        <p role="alert" className="p-3 mb-4 rounded-lg bg-red-50 text-red-700 text-sm">
          {error}
        </p>
      )}

      <button
        type="button"
        onClick={handleResend}
        disabled={isSending || cooldown > 0}
        className="w-full py-2.5 px-4 bg-[#3C89C6] text-white font-medium rounded-lg hover:bg-[#2d6da3] focus:outline-none focus:ring-2 focus:ring-[#3C89C6] focus:ring-offset-2 disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
      >
        {buttonLabel}
      </button>

      <div className="mt-6 flex justify-between text-sm">
        <button
          type="button"
          onClick={onChangeEmail}
          className="text-[#3C89C6] font-medium hover:underline"
        >
          Start over
        </button>
        <Link href="/login" className="text-[#3C89C6] font-medium hover:underline">
          Back to sign in
        </Link>
      </div>
    </div>
  );
}
