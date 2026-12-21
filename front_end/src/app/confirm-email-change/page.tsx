"use client";

import { Suspense, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { MeshBackground } from "@/components/MeshBackground";

// Landing page for the link sent to a new email address. The address only
// changes when the button is pressed: mail scanners open links on their own,
// and they should not be able to confirm the change or use up the link.

type State =
  | { step: "idle" | "working" }
  | { step: "done"; email: string }
  | { step: "failed"; error: string };

const INVALID =
  "This confirmation link is invalid or has expired. Request the change again from your profile.";

function ConfirmEmailChange() {
  const token = useSearchParams().get("token") ?? "";
  const [state, setState] = useState<State>(
    token ? { step: "idle" } : { step: "failed", error: INVALID },
  );

  const confirm = async () => {
    setState({ step: "working" });
    try {
      const res = await fetch("/api/auth/confirm-email-change", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const data = await res.json().catch(() => ({}));
      setState(
        res.ok
          ? { step: "done", email: data.email ?? "" }
          : { step: "failed", error: data.error || INVALID },
      );
    } catch {
      setState({ step: "failed", error: "Cannot connect to the server. Please try again." });
    }
  };

  if (state.step === "done") {
    return (
      <>
        <h1 className="text-2xl font-bold text-slate-900">Your email has been changed</h1>
        <p className="text-slate-600 mt-2">
          {state.email ? (
            <>
              Your Civitas account now uses <strong>{state.email}</strong>.
            </>
          ) : (
            "Your Civitas account now uses the new address."
          )}
        </p>
        <Link href="/profile/v2#account" className="inline-block mt-6 px-4 py-2 rounded-xl bg-[#3C89C6] text-white text-sm font-semibold hover:bg-[#2d6fa0] disabled:opacity-60 transition-colors">
          Go to your profile
        </Link>
      </>
    );
  }

  if (state.step === "failed") {
    return (
      <>
        <h1 className="text-2xl font-bold text-slate-900">Your email wasn&apos;t changed</h1>
        <p className="text-slate-600 mt-2" role="alert">
          {state.error}
        </p>
        <Link href="/profile/v2#account" className="inline-block mt-6 px-4 py-2 rounded-xl bg-[#3C89C6] text-white text-sm font-semibold hover:bg-[#2d6fa0] disabled:opacity-60 transition-colors">
          Go to your profile
        </Link>
      </>
    );
  }

  return (
    <>
      <h1 className="text-2xl font-bold text-slate-900">Confirm your new email</h1>
      <p className="text-slate-600 mt-2">
        Use this address for your Civitas account? Sign-in emails and the daily roundup will
        go here from now on.
      </p>
      <button
        type="button"
        onClick={confirm}
        disabled={state.step === "working"}
        className="inline-block mt-6 px-4 py-2 rounded-xl bg-[#3C89C6] text-white text-sm font-semibold hover:bg-[#2d6fa0] disabled:opacity-60 transition-colors"
      >
        {state.step === "working" ? "Confirming…" : "Confirm email"}
      </button>
    </>
  );
}

export default function ConfirmEmailChangePage() {
  return (
    <div className="min-h-screen relative overflow-hidden bg-[#f5f9ff]">
      <MeshBackground />
      <main className="relative flex items-center justify-center min-h-screen px-6">
        <div className="w-full max-w-md bg-white/80 backdrop-blur-sm rounded-2xl border border-white/60 shadow-lg shadow-slate-200/50 p-8 text-center">
          <Suspense fallback={<p className="text-slate-500">Loading…</p>}>
            <ConfirmEmailChange />
          </Suspense>
        </div>
      </main>
    </div>
  );
}
