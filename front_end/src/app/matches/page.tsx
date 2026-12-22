"use client";

// v2 match dashboard (Architecture-v2 § 12).
//
// Lives at /matches alongside the existing /dashboard so the v2 surface
// can be evaluated without breaking the v1 features users already rely on
// (saved/applied/in_progress filters, proposal/POE generation). Once the
// v2 path covers those, this should be promoted to /dashboard.
//
// Differences from v1 worth noting:
//   - Score and win_probability are surfaced separately. A high score
//     with a low win_probability = "good fit, likely renewal — not worth
//     bidding." Spec § 9.8.
//   - Each card carries a data_quality badge so the user knows whether
//     they're looking at full extracted requirements or thin-source title-only.
//   - Incumbent chips: red when state=likely (with named vendor), green
//     when state=open_field. No chip when state=unknown — don't fake
//     precision the matcher doesn't have.
//   - "Hide likely incumbents" filter (§ 12).

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AppHeader } from "@/components/AppHeader";
import { MeshBackground } from "@/components/MeshBackground";
import { trackEvent } from "@/lib/event-tracker";
import { placeExploration } from "@/lib/match-exploration";
import { confirmImpression, endImpressionSession, observeImpression } from "@/lib/impression-tracker";
import {
  FilterPanel,
  applyFilters,
  computeFacets,
  serializeFilters,
  useFilterState,
} from "./FilterPanel";

interface MatchListItem {
  rfpId: string;
  title: string;
  agency: string | null;
  location: string | null;
  deadline: string | null;
  sourceId: string;
  estimatedValueUsd: number | null;
  capabilities: string[];
  naicsCodes: string[];
  score: number;
  resultKey: string; // identifies the exact result shown; see matchResultKey()
  exploreScore?: number | null; // see lib/match-exploration.ts
  subScore?: number;
  winProbability: number;
  tier: "excellent" | "strong" | "moderate" | "low" | "minimal" | "not_eligible";
  primeEligible: boolean;
  subEligible: boolean;
  gateFailures?: string[];
  requirementsToCheck?: string[];
  incumbentState: "likely" | "open_field" | "unknown";
  incumbentVendor: string | null;
  pipelineStatus?: string | null;
  saved?: boolean;
  feedback?: string | null;
  topCitation?: {
    category: string;
    rfpPhrase: string | null;
    profileClaim: string | null;
  } | null;
  topGap?: {
    category: string;
    detail: string;
  } | null;
  dataQuality: {
    sourceId: string;
    hasPdfExtraction: boolean;
    hasMarketIntel: boolean;
    coverage: "full" | "requirements_only" | "market_intel_only" | "thin";
  };
  topReasons: { category: string; status: string; detail: string }[];
}

const PAGE_SIZE = 30;

const REJECTION_REASONS = [
  "Wrong industry / scope",
  "Out of service area",
  "Too big / too small",
  "Likely incumbent",
  "Missing license or cert",
  "Not enough lead time",
] as const;

interface MatchResponse {
  count: number;
  profileCompleteness: number;
  // ISO timestamp set when a profile mutation kicks off a background rescore;
  // cleared (null) when the rescore lands. Drives the "Updating your matches…"
  // banner and the poll loop in MatchesPageInner.
  matchScoresPendingSince: string | null;
  /** One in this many slots is exploratory; 0 = none. */
  exploreEvery?: number;
  matches: MatchListItem[];
}

const TIER_STYLES: Record<MatchListItem["tier"], { dot: string; chip: string; label: string }> = {
  excellent: { dot: "bg-emerald-500", chip: "bg-emerald-50 text-emerald-700 border-emerald-200", label: "Excellent" },
  strong: { dot: "bg-blue-500", chip: "bg-blue-50 text-blue-700 border-blue-200", label: "Strong" },
  moderate: { dot: "bg-amber-500", chip: "bg-amber-50 text-amber-700 border-amber-200", label: "Moderate" },
  low: { dot: "bg-slate-400", chip: "bg-slate-50 text-slate-600 border-slate-200", label: "Low" },
  minimal: { dot: "bg-slate-300", chip: "bg-slate-50 text-slate-500 border-slate-200", label: "Minimal" },
  not_eligible: { dot: "bg-red-400", chip: "bg-red-50 text-red-700 border-red-200", label: "Not eligible" },
};

const COVERAGE_LABEL: Record<MatchListItem["dataQuality"]["coverage"], { label: string; tone: string }> = {
  full: { label: "Full data", tone: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  requirements_only: { label: "Requirements only", tone: "bg-blue-50 text-blue-700 border-blue-200" },
  market_intel_only: { label: "Market intel only", tone: "bg-violet-50 text-violet-700 border-violet-200" },
  thin: { label: "Limited data", tone: "bg-amber-50 text-amber-700 border-amber-200" },
};

function formatUsd(n: number | null): string {
  if (!n) return "—";
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `$${Math.round(n / 1_000)}k`;
  return `$${n}`;
}

function formatDeadline(raw: string | null): string {
  if (!raw) return "—";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  const diffDays = Math.ceil((d.getTime() - Date.now()) / (24 * 60 * 60 * 1000));
  if (diffDays < 0) return "Past";
  if (diffDays === 0) return "today";
  if (diffDays === 1) return "tomorrow";
  if (diffDays <= 30) return `in ${diffDays} days`;
  return d.toLocaleDateString();
}

export default function MatchesPage() {
  // useFilterState reads useSearchParams which Next requires under Suspense.
  return (
    <Suspense fallback={<MatchesLoading />}>
      <MatchesPageInner />
    </Suspense>
  );
}

function MatchesPageInner() {
  const router = useRouter();
  const [data, setData] = useState<MatchResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters, resetFilters] = useFilterState();

  useEffect(() => {
    let cancelled = false;
    const load = async (opts: { setLoading: boolean }) => {
      if (opts.setLoading) setLoading(true);
      try {
        const res = await fetch("/api/match/", { cache: "no-store" });
        if (res.status === 401) {
          router.replace("/login");
          return null;
        }
        if (!res.ok) throw new Error(`Failed to load matches (${res.status})`);
        const d = (await res.json()) as MatchResponse;
        if (cancelled) return null;
        setData(d);
        return d;
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : "Failed to load");
        return null;
      } finally {
        if (!cancelled && opts.setLoading) setLoading(false);
      }
    };

    // Poll loop: while a background rescore is in flight, refetch every 3s
    // so the banner clears and cards refresh as soon as the new scores land.
    // First load uses the loading state; polled refreshes don't toggle it
    // (avoids a flicker every 3 seconds).
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const d = await load({ setLoading: false });
      if (cancelled) return;
      if (d?.matchScoresPendingSince) {
        pollTimer = setTimeout(tick, 3000);
      }
    };
    (async () => {
      const d = await load({ setLoading: true });
      if (cancelled || !d) return;
      if (d.matchScoresPendingSince) {
        pollTimer = setTimeout(tick, 3000);
      }
    })();

    return () => {
      cancelled = true;
      if (pollTimer) clearTimeout(pollTimer);
    };
  }, [router]);

  const facets = useMemo(() => computeFacets(data?.matches ?? []), [data]);
  // Explore only in the default ranking; any other sort is the user's own ask.
  const { rows: filtered, explored } = useMemo(() => {
    const byPrimeScore = filters.sortBy === "score" && filters.eligibility !== "sub";
    return placeExploration(
      data ? applyFilters(data.matches, filters) : [],
      byPrimeScore ? (data?.exploreEvery ?? 0) : 0,
    );
  }, [data, filters]);

  // Cards seen under different filters or sorts were not on offer together.
  const view = useMemo(() => serializeFilters(filters).toString(), [filters]);

  // Render in pages; a full catalog is several hundred cards. The count resets
  // whenever the filters change.
  const [paging, setPaging] = useState({ filters, count: PAGE_SIZE });
  const visibleCount = paging.filters === filters ? paging.count : PAGE_SIZE;

  // Page view, filter-change diff, result count, and impression tracking.
  // Filters object on this page is a Record-shaped state — diff every key,
  // emit filter_applied with values (joined) or filter_cleared on emptying.
  useEffect(() => {
    trackEvent("page_viewed", { pagePath: "/matches" });
  }, []);

  const prevFiltersRef = useRef(filters);
  useEffect(() => {
    const prev = prevFiltersRef.current;
    const cur = filters;
    if (prev !== cur) {
      const prevRec = prev as unknown as Record<string, unknown>;
      const curRec = cur as unknown as Record<string, unknown>;
      const keys = new Set([...Object.keys(prevRec), ...Object.keys(curRec)]);
      for (const k of keys) {
        const a = prevRec[k];
        const b = curRec[k];
        const sameRef = a === b;
        if (sameRef) continue;
        const aArr = Array.isArray(a) ? a.map(String) : [];
        const bArr = Array.isArray(b) ? b.map(String) : [];
        if (
          aArr.length === bArr.length &&
          aArr.every((v, i) => v === bArr[i]) &&
          typeof a === typeof b
        )
          continue;
        if (Array.isArray(b)) {
          if (b.length === 0) {
            trackEvent("filter_cleared", { filterName: k });
          } else {
            const joined = bArr.join("|");
            trackEvent("filter_applied", {
              filterName: k,
              filterValueCount: bArr.length,
              filterValues: joined.length > 180 ? joined.slice(0, 180) + "…" : joined,
              source: "matches",
            });
          }
        } else if (typeof b === "boolean") {
          if (!b) trackEvent("filter_cleared", { filterName: k });
          else trackEvent("filter_applied", { filterName: k, filterValues: "true", source: "matches" });
        } else if (typeof b === "number" || typeof b === "string") {
          trackEvent("filter_applied", {
            filterName: k,
            filterValues: String(b).slice(0, 180),
            source: "matches",
          });
        }
      }
      prevFiltersRef.current = cur;
    }
  }, [filters]);

  // Result count + impression batch.
  const lastResultKey = useRef("");
  useEffect(() => {
    if (!data) return;
    const key = `${filtered.length}::${data.matches.length}`;
    if (key === lastResultKey.current) return;
    lastResultKey.current = key;
    trackEvent("search_result_count", {
      resultCount: filtered.length,
      zeroResults: filtered.length === 0,
      source: "matches",
      totalCount: data.matches.length,
    });
  }, [filtered.length, data]);

  const lastImpressionRef = useRef("");
  useEffect(() => {
    const top = filtered.slice(0, 25);
    const key = top.map((m) => m.rfpId).join(",");
    if (key === lastImpressionRef.current) return;
    const handle = setTimeout(() => {
      lastImpressionRef.current = key;
      for (let i = 0; i < top.length; i++) {
        const m = top[i];
        trackEvent("rfp_impression", {
          rfpId: m.rfpId,
          position: i,
          source: "matches",
          matchTier: m.tier,
          matchScore: m.score,
        });
      }
    }, 800);
    return () => clearTimeout(handle);
  }, [filtered]);

  // Learning-log impressions are observed per card (see MatchCard). Ending the
  // session on unmount flushes the queue and lets a revisit log again.
  useEffect(() => endImpressionSession, []);

  if (loading) {
    return <MatchesLoading />;
  }

  if (error) {
    return (
      <div className="min-h-screen relative overflow-hidden bg-[#f5f9ff]">
        <MeshBackground />
        <AppHeader />
        <main className="relative max-w-3xl mx-auto px-6 md:px-10 py-10">
          <div className="bg-white/80 backdrop-blur-sm rounded-2xl border border-white/60 shadow-lg shadow-slate-200/50 border-l-4 border-l-red-500 p-6">
            <h2 className="text-lg font-bold text-red-700">Couldn&apos;t load matches</h2>
            <p className="text-sm text-slate-600 mt-2">{error}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-4 text-sm font-semibold text-[#3C89C6] hover:underline"
            >
              Try again
            </button>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen relative overflow-hidden bg-[#f5f9ff]">
      <MeshBackground />
      <AppHeader />

      <main className="relative max-w-7xl mx-auto px-6 md:px-10 py-10">
        <div className="mb-6 flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold text-slate-900 mb-1">Matches</h1>
            <p className="text-slate-600 text-sm">
              {data?.count ?? 0} open RFPs scored against your profile
              {data?.profileCompleteness !== undefined && (
                <>
                  {" "}· profile {data.profileCompleteness}% complete
                </>
              )}
            </p>
          </div>
        </div>

        {data?.matchScoresPendingSince && (
          <div
            role="status"
            aria-live="polite"
            className="mb-4 flex items-center gap-3 rounded-xl border border-blue-200 bg-blue-50/80 backdrop-blur-sm px-4 py-3 text-sm text-blue-800 shadow-sm"
          >
            <span
              aria-hidden="true"
              className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-blue-400 border-t-transparent"
            />
            <span>
              Updating your matches… The cards below may briefly show the
              previous scores.
            </span>
          </div>
        )}

        <FilterPanel
          filters={filters}
          facets={facets}
          onChange={setFilters}
          onReset={resetFilters}
          totalCount={data?.matches.length ?? 0}
          filteredCount={filtered.length}
        />

        {/* Results */}
        {filtered.length === 0 ? (
          <div className="bg-white/80 backdrop-blur-sm rounded-2xl border border-white/60 shadow-lg shadow-slate-200/50 p-8 text-center">
            <p className="text-slate-600 text-sm">No matches under these filters.</p>
            {data && data.matches.length > 0 && (
              <button
                type="button"
                onClick={resetFilters}
                className="mt-3 text-sm font-medium text-[#3C89C6] hover:underline"
              >
                Clear all filters
              </button>
            )}
            {data?.matches.length === 0 && (
              <p className="text-xs text-slate-500 mt-3">
                New RFPs show up here as soon as they&apos;re collected and scored.
              </p>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {filtered.slice(0, visibleCount).map((m, idx) => (
              <MatchCard
                key={m.rfpId}
                m={m}
                position={idx}
                view={view}
                exploration={explored.has(m.rfpId)}
                subMode={filters.eligibility === "sub" || filters.sortBy === "subScore"}
                onUpdateItem={(rfpId, patch) =>
                  setData((prev) =>
                    prev
                      ? {
                          ...prev,
                          matches: prev.matches.map((row) =>
                            row.rfpId === rfpId ? { ...row, ...patch } : row,
                          ),
                        }
                      : prev,
                  )
                }
              />
            ))}
          </div>
        )}
        {filtered.length > visibleCount && (
          <div className="mt-8 text-center">
            <button
              type="button"
              onClick={() => setPaging({ filters, count: visibleCount + PAGE_SIZE })}
              className="px-5 py-2.5 rounded-xl bg-white border border-slate-200 text-sm font-semibold text-slate-700 shadow-sm hover:border-[#3C89C6] hover:text-[#3C89C6] transition-colors"
            >
              Show more matches
            </button>
            <p className="mt-2 text-xs text-slate-500">
              Showing {visibleCount} of {filtered.length}
            </p>
          </div>
        )}
      </main>
    </div>
  );
}

function MatchCard({
  m,
  position,
  view,
  exploration,
  subMode,
  onUpdateItem,
}: {
  m: MatchListItem;
  position: number;
  view: string;
  exploration: boolean;
  subMode: boolean;
  onUpdateItem: (rfpId: string, patch: Partial<MatchListItem>) => void;
}) {
  const tier = TIER_STYLES[m.tier];
  const coverage = COVERAGE_LABEL[m.dataQuality.coverage];
  const cardRef = useRef<HTMLDivElement>(null);
  const [busySave, setBusySave] = useState(false);
  const [busyFb, setBusyFb] = useState(false);
  const [showRejectPicker, setShowRejectPicker] = useState(false);

  const hasActivePipelineStage =
    Boolean(m.pipelineStatus) &&
    m.pipelineStatus !== "saved" &&
    m.pipelineStatus !== "none";

  const track = subMode ? "sub" : "prime";

  const toggleSave = async () => {
    if (hasActivePipelineStage) return;
    setBusySave(true);
    const nextSaved = !m.saved;
    onUpdateItem(m.rfpId, {
      saved: nextSaved,
      pipelineStatus: nextSaved ? "saved" : null,
    });
    try {
      await confirmImpression(cardRef.current);
      const res = await fetch("/api/user/rfp-status/", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          set_status: { rfp_id: m.rfpId, status: nextSaved ? "saved" : null },
          track,
        }),
      });
      if (!res.ok) throw new Error("Failed to update status");
    } catch {
      onUpdateItem(m.rfpId, {
        saved: !nextSaved,
        pipelineStatus: !nextSaved ? "saved" : null,
      });
    } finally {
      setBusySave(false);
    }
  };

  const displayScore = subMode && m.subScore !== undefined ? m.subScore : m.score;

  const submitFeedback = async (value: "good" | "bad", reason?: string) => {
    setBusyFb(true);
    setShowRejectPicker(false);
    const removing = m.feedback === value && !reason;
    const nextFb = removing ? null : value;
    onUpdateItem(m.rfpId, { feedback: nextFb });
    try {
      await confirmImpression(cardRef.current);
      const res = await fetch("/api/user/rfp-status/", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          removing
            ? { remove_match_feedback: m.rfpId, track }
            : {
                submit_match_feedback: {
                  rfp_id: m.rfpId,
                  rating: value,
                  reason: reason ?? undefined,
                  match_score: displayScore,
                  match_tier: m.tier,
                },
                track,
              },
        ),
      });
      if (!res.ok) throw new Error("Failed to update feedback");
    } catch {
      onUpdateItem(m.rfpId, { feedback: m.feedback ?? null });
    } finally {
      setBusyFb(false);
    }
  };

  // Learning log: report the card once it has actually been seen. Sub mode
  // ranks and displays a different score, so it is a separate surface.
  const { rfpId, resultKey } = m;
  const surface = subMode ? "matches_sub" : "matches";
  useEffect(() => {
    if (!cardRef.current) return;
    return observeImpression(cardRef.current, { view, surface, rfpId, resultKey, position: position + 1, exploration });
  }, [view, surface, rfpId, resultKey, position, exploration]);

  return (
    <div
      ref={cardRef}
      className="bg-white/80 backdrop-blur-sm rounded-2xl border border-white/60 shadow-lg shadow-slate-200/50 hover:shadow-xl hover:-translate-y-0.5 transition-all duration-200 ease-out overflow-hidden group flex flex-col"
    >
      <div className="p-5 border-l-4 flex-1 flex flex-col" style={{ borderLeftColor: tierAccent(m.tier) }}>
        {/* Top row: clickable title + score */}
        <div className="flex items-start justify-between gap-3 mb-3">
          <Link
            href={`/matches/${encodeURIComponent(m.rfpId)}`}
            onClick={() =>
              trackEvent("rfp_viewed", {
                rfpId: m.rfpId,
                source: "matches",
                position,
                matchTier: m.tier,
                matchScore: m.score,
              })
            }
            className="min-w-0 flex-1"
          >
            <h3 className="font-bold text-slate-900 text-sm leading-snug line-clamp-2 group-hover:text-[#3C89C6] transition-colors">
              {m.title}
            </h3>
            <p className="text-xs text-slate-500 mt-1 truncate">
              {m.agency ?? "Unknown agency"}
              {m.location ? ` · ${m.location}` : ""}
            </p>
          </Link>
          <ScoreBadges
            score={displayScore}
            winProbability={m.winProbability}
            tier={m.tier}
            isSubScore={subMode && m.subScore !== undefined}
          />
        </div>

        {/* Chips row */}
        <div className="flex flex-wrap gap-1.5 mb-3">
          <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-xs font-semibold ${tier.chip}`}>
            <span className={`w-1.5 h-1.5 rounded-full ${tier.dot}`} />
            {tier.label}
          </span>
          <span className={`inline-flex items-center px-2 py-0.5 rounded-full border text-xs font-medium ${coverage.tone}`}>
            {coverage.label}
          </span>
          {m.incumbentState === "likely" && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border bg-red-50 text-red-700 border-red-200 text-xs font-semibold">
              ⚠ Incumbent likely
              {m.incumbentVendor && <span className="font-normal opacity-80">· {m.incumbentVendor}</span>}
            </span>
          )}
          {m.incumbentState === "open_field" && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border bg-emerald-50 text-emerald-700 border-emerald-200 text-xs font-semibold">
              ✓ Open field
            </span>
          )}
          {!m.primeEligible && m.subEligible && (
            <span className="inline-flex items-center px-2 py-0.5 rounded-full border bg-violet-50 text-violet-700 border-violet-200 text-xs font-semibold">
              Sub track{m.subScore ? ` (${m.subScore})` : ""}
            </span>
          )}
        </div>

        {/* Reasons */}
        {m.topReasons.length > 0 && (
          <ul className="space-y-1 mb-2.5">
            {m.topReasons.slice(0, 2).map((r) => (
              <li key={r.category} className="text-xs text-slate-600 line-clamp-2">
                <span className="font-semibold text-slate-700">{r.category}:</span> {r.detail}
              </li>
            ))}
          </ul>
        )}

        {/* Key gap strip */}
        {(m.topGap || (m.gateFailures && m.gateFailures.length > 0)) && (
          <div className="mb-3 space-y-1 text-[11px] bg-slate-50/80 border border-slate-200/70 rounded-lg px-2.5 py-2">
            {m.gateFailures && m.gateFailures.length > 0 ? (
              <p className="text-red-700 line-clamp-1">
                <span className="font-semibold">{m.subEligible ? "Prime blocker" : "Blocker"}:</span> {m.gateFailures[0]}
              </p>
            ) : m.topGap ? (
              <p className="text-amber-700 line-clamp-1">
                <span className="font-semibold">Gap ({m.topGap.category}):</span> {m.topGap.detail}
              </p>
            ) : null}
          </div>
        )}

        {m.requirementsToCheck && m.requirementsToCheck.length > 0 && (
          <p className="mb-3 text-[11px] text-slate-600 line-clamp-1">
            <span className="font-semibold">To confirm:</span>{" "}
            {m.requirementsToCheck.join(", ")}
          </p>
        )}

        {/* Optional structured rejection reason picker */}
        {showRejectPicker && (
          <div className="mb-3 p-2.5 rounded-lg bg-red-50/80 border border-red-200">
            <p className="text-[11px] font-semibold text-red-800 mb-1.5">
              Why isn&apos;t this a good match?
            </p>
            <div className="flex flex-wrap gap-1">
              {REJECTION_REASONS.map((reason) => (
                <button
                  key={reason}
                  type="button"
                  onClick={() => void submitFeedback("bad", reason)}
                  className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-white border border-red-200 text-red-700 hover:bg-red-100 transition-colors"
                >
                  {reason}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Footer: value + deadline + quick actions */}
        <div className="mt-auto flex items-center justify-between gap-2 text-xs text-slate-500 pt-2.5 border-t border-slate-100">
          <div className="flex items-center gap-3">
            {m.estimatedValueUsd ? (
              <span className="font-medium text-slate-600">{formatUsd(m.estimatedValueUsd)}</span>
            ) : null}
            <span className="font-semibold text-slate-700">Due {formatDeadline(m.deadline)}</span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={busyFb}
              onClick={() => void submitFeedback("good")}
              title="Good match"
              aria-label="Mark as good match"
              className={`px-2 py-1 rounded-md border text-xs font-medium transition-colors ${
                m.feedback === "good"
                  ? "bg-emerald-50 border-emerald-300 text-emerald-700"
                  : "bg-white border-slate-200 text-slate-500 hover:text-emerald-700 hover:border-emerald-300"
              }`}
            >
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 10v11M15 5.9L14 10h5.8a2 2 0 011.9 2.6l-2.3 7A2 2 0 0117.500 21H4a2 2 0 01-2-2v-7a2 2 0 012-2h2.800a2 2 0 001.800-1.100L12 2a3.100 3.100 0 013 3.900z" />
              </svg>
            </button>
            <button
              type="button"
              disabled={busyFb}
              onClick={() => {
                if (m.feedback === "bad") {
                  void submitFeedback("bad");
                } else {
                  setShowRejectPicker((v) => !v);
                }
              }}
              title="Not a fit"
              aria-label="Mark as not a fit"
              className={`px-2 py-1 rounded-md border text-xs font-medium transition-colors ${
                m.feedback === "bad"
                  ? "bg-red-50 border-red-300 text-red-700"
                  : "bg-white border-slate-200 text-slate-500 hover:text-red-700 hover:border-red-300"
              }`}
            >
              <svg className="w-3.5 h-3.5 rotate-180" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 10v11M15 5.9L14 10h5.8a2 2 0 011.9 2.6l-2.3 7A2 2 0 0117.500 21H4a2 2 0 01-2-2v-7a2 2 0 012-2h2.800a2 2 0 001.800-1.100L12 2a3.100 3.100 0 013 3.900z" />
              </svg>
            </button>
            {hasActivePipelineStage ? (
              <Link
                href="/tracker"
                title={`Tracked in pipeline (${m.pipelineStatus}) — manage on Tracker`}
                className="px-2.5 py-1 rounded-md border bg-indigo-50 border-indigo-200 text-indigo-700 text-xs font-semibold capitalize hover:bg-indigo-100 transition-colors"
              >
                {(m.pipelineStatus ?? "").replace(/_/g, " ")}
              </Link>
            ) : (
              <button
                type="button"
                disabled={busySave}
                onClick={() => void toggleSave()}
                className={`px-2.5 py-1 rounded-md border text-xs font-semibold transition-colors ${
                  m.saved
                    ? "bg-[#3C89C6] border-[#3C89C6] text-white"
                    : "bg-white border-slate-200 text-slate-700 hover:border-[#3C89C6] hover:text-[#3C89C6]"
                }`}
              >
                {m.saved ? "Saved" : "Save"}
              </button>
            )}
            <Link
              href={`/matches/${encodeURIComponent(m.rfpId)}`}
              className="px-2.5 py-1 rounded-md bg-slate-100 hover:bg-[#3C89C6]/10 text-slate-700 hover:text-[#3C89C6] text-xs font-semibold transition-colors"
            >
              Review →
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}

function ScoreBadges({
  score,
  winProbability,
  tier,
  isSubScore = false,
}: {
  score: number;
  winProbability: number;
  tier: MatchListItem["tier"];
  isSubScore?: boolean;
}) {
  if (tier === "not_eligible" && !isSubScore) {
    return (
      <div className="text-right shrink-0">
        <div className="text-xs font-bold text-red-700">Not eligible</div>
        <div className="text-[10px] text-slate-400 uppercase tracking-wider mt-0.5">prime or sub</div>
      </div>
    );
  }
  const gap = score - winProbability;
  return (
    <div className="text-right shrink-0">
      <div className="text-2xl font-extrabold text-slate-900 leading-none">{score}</div>
      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mt-0.5">
        {isSubScore ? "sub score" : "match"}
      </div>
      {!isSubScore && gap > 1 && (
        <div className="mt-1.5">
          <div className="text-sm font-bold text-amber-700 leading-none">{winProbability}</div>
          <div className="text-[10px] font-bold uppercase tracking-wider text-amber-600 mt-0.5">win prob</div>
        </div>
      )}
    </div>
  );
}

function tierAccent(tier: MatchListItem["tier"]): string {
  switch (tier) {
    case "excellent":
      return "rgb(16 185 129)"; // emerald-500
    case "strong":
      return "rgb(59 130 246)"; // blue-500
    case "moderate":
      return "rgb(245 158 11)"; // amber-500
    case "low":
      return "rgb(148 163 184)"; // slate-400
    case "not_eligible":
      return "rgb(248 113 113)"; // red-400
    default:
      return "rgb(203 213 225)"; // slate-300
  }
}

function MatchesLoading() {
  return (
    <div className="min-h-screen relative overflow-hidden bg-[#f5f9ff]">
      <MeshBackground />
      <AppHeader />
      <div className="relative flex flex-col items-center justify-center min-h-[calc(100vh-65px)] gap-4">
        <div className="animate-spin rounded-full h-10 w-10 border-2 border-slate-300 border-t-[#3C89C6]" />
        <p className="text-slate-600 font-medium">Loading matches&hellip;</p>
      </div>
    </div>
  );
}
