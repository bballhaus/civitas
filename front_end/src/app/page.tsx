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

const PROCESS = ["Find the right RFP", "Submit a proposal", "Win the contract", "Do the work"];

const TESTIMONIALS = [
  {
    quote:
      "The Civitas platform highly automates crucial elements of the business development process, which is critical to the livelihood of contractors supporting state and local government contracts.",
    who: "Chairman of a state and local government contractor",
  },
  {
    quote:
      "Unlike most government sites that are cumbersome and hard to figure out, Civitas is useful and user-friendly.",
    who: "Contractor specializing in state procurement of automotive products",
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
    <div className="min-h-screen relative overflow-hidden bg-[#f5f9ff] text-[#14304f]">
      <MeshBackground />
      <header className="relative max-w-6xl mx-auto px-6 py-5 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/logo-full.png" alt="Civitas" className="h-10 w-auto" />
        </div>
        <nav className="flex items-center gap-2 text-sm font-semibold">
          <Link href="/login" className="px-4 py-2 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-white/70 transition-colors">
            Sign in
          </Link>
          <Link href="/signup" className="px-4 py-2 rounded-lg bg-[#14304f] text-white hover:bg-[#1d426b] transition-colors">
            Get started
          </Link>
        </nav>
      </header>

      <main className="relative max-w-6xl mx-auto px-6">
        <section className="grid lg:grid-cols-[1.05fr_1fr] gap-12 lg:gap-16 items-center pt-14 pb-20 lg:pt-20 lg:pb-28">
          <div>
            <p className="text-xs sm:text-sm font-semibold uppercase tracking-[0.22em] text-[#5b7ea8]">
              AI-powered government contract matching
            </p>
            <h1 className="mt-4 text-4xl sm:text-5xl font-extrabold tracking-tight leading-[1.05]">
              Less time searching.
              <br />
              <span className="text-[#4a78ad]">More time building.</span>
            </h1>
            <p className="mt-6 text-lg text-slate-600 leading-relaxed max-w-xl">
              We do the work so that you can get building. Civitas reads California&apos;s public bid
              portals every day, matches each contract to your business, and shows you why it fits.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Link href="/signup" className="px-6 py-3 rounded-xl bg-[#14304f] text-white font-semibold shadow-lg shadow-[#14304f]/20 hover:bg-[#1d426b] transition-colors">
                Get building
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

        <section className="border-t border-slate-200/80 py-16">
          <h2 className="text-2xl sm:text-3xl font-extrabold tracking-tight">
            Winning public work takes four steps. We take the first one off your plate.
          </h2>
          <ol className="mt-8 grid grid-cols-2 md:grid-cols-4 gap-3">
            {PROCESS.map((step, i) => (
              <li
                key={step}
                className={
                  i === 0
                    ? "rounded-xl bg-[#14304f] text-white px-4 py-4"
                    : "rounded-xl bg-white/70 border border-slate-200 px-4 py-4"
                }
              >
                <p className={`text-xs font-semibold uppercase tracking-[0.18em] ${i === 0 ? "text-[#a9c1dc]" : "text-slate-400"}`}>
                  {i === 0 ? "Civitas" : "You"}
                </p>
                <p className="mt-1 font-bold">{step}</p>
              </li>
            ))}
          </ol>
          <div className="mt-12 grid md:grid-cols-3 gap-10">
            {STEPS.map((s) => (
              <div key={s.title}>
                <h3 className="text-lg font-bold">{s.title}</h3>
                <p className="mt-2 text-slate-600 leading-relaxed">{s.body}</p>
              </div>
            ))}
          </div>
        </section>

        <section className="border-t border-slate-200/80 py-16">
          <h2 className="text-2xl sm:text-3xl font-extrabold tracking-tight">What contractors told us</h2>
          <div className="mt-8 grid md:grid-cols-2 gap-6">
            {TESTIMONIALS.map((t) => (
              <figure key={t.who} className="bg-white rounded-2xl border border-slate-200 p-6">
                <blockquote className="text-lg leading-relaxed text-slate-700">&ldquo;{t.quote}&rdquo;</blockquote>
                <figcaption className="mt-4 text-sm font-semibold text-[#5b7ea8]">{t.who}</figcaption>
              </figure>
            ))}
          </div>
        </section>

        <section className="mb-16 rounded-3xl bg-[#14304f] text-white px-8 py-12 sm:px-12 flex flex-wrap items-center justify-between gap-6">
          <h2 className="text-2xl sm:text-3xl font-extrabold tracking-tight">Sign up for Civitas to get building.</h2>
          <Link href="/signup" className="px-6 py-3 rounded-xl bg-white text-[#14304f] font-semibold hover:bg-slate-100 transition-colors">
            Get building
          </Link>
        </section>
      </main>

      <footer className="relative max-w-6xl mx-auto px-6 py-8 text-sm text-slate-500 border-t border-slate-200/80">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <span>Civitas, built for small and medium California contractors.</span>
          <span className="flex gap-4">
            <Link href="/privacy" className="hover:underline">
              Privacy
            </Link>
            <Link href="/terms" className="hover:underline">
              Terms
            </Link>
          </span>
        </div>
      </footer>
    </div>
  );
}
