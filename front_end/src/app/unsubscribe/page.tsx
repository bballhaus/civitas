"use client";

import { Suspense, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { MeshBackground } from "@/components/MeshBackground";

// Landing page for the unsubscribe link in the daily roundup email. Nothing
// changes until the button is pressed: mail scanners open links on their
// own, and they should not be able to unsubscribe anyone.

type State = "idle" | "working" | "done" | "failed";

function Unsubscribe() {
  const token = useSearchParams().get("token") ?? "";
  const [state, setState] = useState<State>(token ? "idle" : "failed");

  const confirm = async () => {
    setState("working");
    try {
      const res = await fetch(`/api/email/unsubscribe?token=${encodeURIComponent(token)}`, {
        method: "POST",
      });
      setState(res.ok ? "done" : "failed");
    } catch {
      setState("failed");
    }
  };

  if (state === "done") {
    return (
      <>
        <h1 className="text-2xl font-bold text-slate-900">You&apos;re unsubscribed</h1>
        <p className="text-slate-600 mt-2">
          We won&apos;t send you the daily roundup anymore. You can turn it back on from your
          profile whenever you like.
        </p>
        <Link href="/profile/v2" className="inline-block mt-6 px-4 py-2 rounded-xl bg-[#3C89C6] text-white text-sm font-semibold hover:bg-[#2d6fa0] disabled:opacity-60 transition-colors">
          Go to your profile
        </Link>
      </>
    );
  }

  if (state === "failed") {
    return (
      <>
        <h1 className="text-2xl font-bold text-slate-900">That link didn&apos;t work</h1>
        <p className="text-slate-600 mt-2">
          The unsubscribe link is not valid. You can turn the daily roundup off from your
          profile instead.
        </p>
        <Link href="/profile/v2" className="inline-block mt-6 px-4 py-2 rounded-xl bg-[#3C89C6] text-white text-sm font-semibold hover:bg-[#2d6fa0] disabled:opacity-60 transition-colors">
          Go to your profile
        </Link>
      </>
    );
  }

  return (
    <>
      <h1 className="text-2xl font-bold text-slate-900">Unsubscribe from the daily roundup?</h1>
      <p className="text-slate-600 mt-2">
        You&apos;ll stop getting the morning email of new bid matches. Your account and
        matches stay as they are.
      </p>
      <button
        type="button"
        onClick={confirm}
        disabled={state === "working"}
        className="inline-block mt-6 px-4 py-2 rounded-xl bg-[#3C89C6] text-white text-sm font-semibold hover:bg-[#2d6fa0] disabled:opacity-60 transition-colors"
      >
        {state === "working" ? "Unsubscribing…" : "Unsubscribe"}
      </button>
    </>
  );
}

export default function UnsubscribePage() {
  return (
    <div className="min-h-screen relative overflow-hidden bg-[#f5f9ff]">
      <MeshBackground />
      <main className="relative flex items-center justify-center min-h-screen px-6">
        <div className="w-full max-w-md bg-white/80 backdrop-blur-sm rounded-2xl border border-white/60 shadow-lg shadow-slate-200/50 p-8 text-center">
          <Suspense fallback={<p className="text-slate-500">Loading…</p>}>
            <Unsubscribe />
          </Suspense>
        </div>
      </main>
    </div>
  );
}
