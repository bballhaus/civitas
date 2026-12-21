import Link from "next/link";
import { MeshBackground } from "@/components/MeshBackground";
import { LEGAL_LAST_UPDATED } from "@/lib/legal";

/** Shared shell for the privacy policy and terms pages. */
export function LegalPage({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="min-h-screen relative overflow-hidden bg-[#f5f9ff]">
      <MeshBackground />
      <header className="relative max-w-3xl mx-auto px-6 pt-8">
        <Link href="/" aria-label="Civitas home">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/logo-full.png" alt="Civitas" className="h-12 w-auto" />
        </Link>
      </header>
      <main className="relative max-w-3xl mx-auto px-6 py-8">
        <article className="bg-white/80 backdrop-blur-sm rounded-2xl border border-white/60 shadow-lg shadow-slate-200/50 p-6 md:p-10">
          <h1 className="text-3xl font-bold text-slate-900">{title}</h1>
          <p className="text-sm text-slate-500 mt-1">Last updated {LEGAL_LAST_UPDATED}</p>
          <div className="mt-6 space-y-6 text-slate-700 leading-relaxed">{children}</div>
        </article>
        <p className="text-sm text-slate-500 mt-6 flex gap-4">
          <Link href="/privacy" className="hover:underline">
            Privacy Policy
          </Link>
          <Link href="/terms" className="hover:underline">
            Terms of Service
          </Link>
        </p>
      </main>
    </div>
  );
}

export function LegalSection({
  heading,
  children,
}: {
  heading: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-2">
      <h2 className="text-lg font-bold text-slate-900">{heading}</h2>
      {children}
    </section>
  );
}
