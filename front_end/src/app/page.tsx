import Link from "next/link";
import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { AUTH_COOKIE_NAME, verifyJwt } from "@/lib/auth";
import { MeshBackground } from "@/components/MeshBackground";

const STEPS = [
  {
    title: "Tell us what you do",
    body: "Answer a short interview about your trades, licenses and service area, or upload past proposals and approve what we find in them.",
  },
  {
    title: "We read the portals",
    body: "Civitas collects open solicitations from Cal eProcure, OpenGov and BidSync, then works out what each one is really asking for.",
  },
  {
    title: "You see why it fits",
    body: "Every score breaks down into capability, licenses, location, size and agency history, with the gaps called out before you spend time on a bid.",
  },
];

const EXAMPLE_ROWS = [
  { label: "Capability", width: "w-[94%]", tone: "bg-emerald-500", detail: "You work in the RFP's primary industry, highway and street construction." },
  { label: "Location", width: "w-full", tone: "bg-emerald-500", detail: "Sacramento County is in your service area." },
  { label: "Scope", width: "w-[70%]", tone: "bg-blue-500", detail: "$3.2M is within your usual project size." },
  { label: "Duration", width: "w-[35%]", tone: "bg-amber-500", detail: "Longer than the contracts you usually take on." },
];

export default async function LandingPage() {
  const token = (await cookies()).get(AUTH_COOKIE_NAME)?.value;
  if (token && (await verifyJwt(token))) redirect("/home");

  return (
    <div className="min-h-screen relative overflow-hidden bg-[#f5f9ff] text-slate-900">
      <MeshBackground />
      <header className="relative max-w-6xl mx-auto px-6 py-5 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/logo.png" alt="" className="h-10 w-10 mix-blend-multiply" />
          <span className="text-xl font-extrabold tracking-tight">Civitas</span>
        </div>
        <nav className="flex items-center gap-2 text-sm font-semibold">
          <Link href="/login" className="px-4 py-2 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-white/70 transition-colors">
            Sign in
          </Link>
          <Link href="/signup" className="px-4 py-2 rounded-lg bg-[#2d6fa0] text-white hover:bg-[#245a83] transition-colors">
            Get started
          </Link>
        </nav>
      </header>

      <main className="relative max-w-6xl mx-auto px-6">
        <section className="grid lg:grid-cols-[1.05fr_1fr] gap-12 lg:gap-16 items-center pt-14 pb-20 lg:pt-20 lg:pb-28">
          <div>
            <h1 className="text-4xl sm:text-5xl font-extrabold tracking-tight leading-[1.08] text-balance">
              Find the government contracts you can actually win.
            </h1>
            <p className="mt-5 text-lg text-slate-600 leading-relaxed max-w-xl">
              California&apos;s public bids are scattered across dozens of portals. Civitas brings them
              into one place, scores each against your business, and shows you the reasons.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Link href="/signup" className="px-6 py-3 rounded-xl bg-[#2d6fa0] text-white font-semibold shadow-lg shadow-[#3C89C6]/25 hover:bg-[#245a83] transition-colors">
                Find my matches
              </Link>
              <Link href="/login" className="px-6 py-3 rounded-xl bg-white border border-slate-200 font-semibold text-slate-700 hover:border-slate-300 transition-colors">
                Sign in
              </Link>
            </div>
          </div>

          <figure className="bg-white rounded-2xl border border-slate-200 shadow-xl shadow-slate-300/40 p-6">
            <div className="flex items-start justify-between gap-4">
              <div>
                <p className="font-bold leading-snug">ADA Sidewalk and Curb Ramp Improvements</p>
                <p className="text-sm text-slate-500 mt-1">City public works · Sacramento County</p>
              </div>
              <div className="text-right shrink-0">
                <p className="text-3xl font-extrabold leading-none tabular-nums">88</p>
                <p className="text-xs font-semibold text-slate-500 mt-1">match</p>
              </div>
            </div>
            <ul className="mt-5 pt-5 border-t border-slate-100 space-y-4">
              {EXAMPLE_ROWS.map((r) => (
                <li key={r.label} className="grid grid-cols-[88px_1fr] gap-4 text-sm">
                  <div>
                    <p className="font-semibold text-slate-700">{r.label}</p>
                    <div className="mt-1.5 h-1.5 rounded-full bg-slate-100 overflow-hidden">
                      <div className={`h-full rounded-full ${r.width} ${r.tone}`} />
                    </div>
                  </div>
                  <p className="text-slate-600 leading-snug">{r.detail}</p>
                </li>
              ))}
            </ul>
            <figcaption className="mt-5 text-xs text-slate-500">Example match for a sample contractor.</figcaption>
          </figure>
        </section>

        <section className="border-t border-slate-200/80 py-16 grid md:grid-cols-3 gap-10">
          {STEPS.map((s) => (
            <div key={s.title}>
              <h2 className="text-lg font-bold">{s.title}</h2>
              <p className="mt-2 text-slate-600 leading-relaxed">{s.body}</p>
            </div>
          ))}
        </section>
      </main>

      <footer className="relative max-w-6xl mx-auto px-6 py-8 text-sm text-slate-500 border-t border-slate-200/80">
        Civitas, built for small and medium California contractors.
      </footer>
    </div>
  );
}
