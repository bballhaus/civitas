import type { Metadata } from "next";
import Link from "next/link";
import { MeshBackground } from "@/components/MeshBackground";

export const metadata: Metadata = {
  title: "Unsubscribed | Civitas",
};

export default async function UnsubscribedPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const failed = Boolean((await searchParams).error);
  return (
    <div className="min-h-screen relative overflow-hidden bg-[#f5f9ff]">
      <MeshBackground />
      <main className="relative flex items-center justify-center min-h-screen px-6">
        <div className="w-full max-w-md bg-white/80 backdrop-blur-sm rounded-2xl border border-white/60 shadow-lg shadow-slate-200/50 p-8 text-center">
          <h1 className="text-2xl font-bold text-slate-900">
            {failed ? "That link didn't work" : "You're unsubscribed"}
          </h1>
          <p className="text-slate-600 mt-2">
            {failed
              ? "The unsubscribe link is not valid. You can turn the daily roundup off from your profile instead."
              : "We won't send you the daily roundup anymore. You can turn it back on from your profile whenever you like."}
          </p>
          <Link
            href="/profile/v2"
            className="inline-block mt-6 px-4 py-2 rounded-xl bg-[#3C89C6] text-white text-sm font-semibold hover:bg-[#2d6fa0] transition-colors"
          >
            Go to your profile
          </Link>
        </div>
      </main>
    </div>
  );
}
