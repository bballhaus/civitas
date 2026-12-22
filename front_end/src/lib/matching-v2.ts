// v2 matching algorithm (Architecture-v2 § 9 + § 10).
//
// Replaces the synonym-Jaccard scorer in rfp-matching.ts. Differences worth
// calling out before reading:
//
//   1. Empty fields are UNKNOWN, not zero. A PlanetBids RFP with
//      `licenses_required: []` does not mean "no license needed" — it means
//      "PDFs are gated, we don't know." Hard gates fire only when the RFP
//      field is non-empty (spec § 9.2).
//
//   2. Semantic matches are confidence-weighted by data quality. BidSync's
//      title-only embeddings cannot speak as loudly as Cal eProcure's
//      attachment-rollup-backed ones (spec § 9.4).
//
//   3. Win probability is separated from score. A high-fit RFP with a likely
//      incumbent reads as "good fit, probably not worth bidding." Incumbent
//      detection is source-routed via the § 10 state machine.
//
//   4. Sub-on-prime track runs in parallel — failing a prime gate routes
//      the RFP to sub rather than disqualifying outright (spec § 9.7).
//
//   5. Every category produces a citation: the RFP phrase + the profile
//      claim that justifies the score (spec § 9.10).

import {
  checkCertification,
  checkListedCertification,
  checkSetAside,
  heldCertifications,
  isBidPaperwork,
  parseCertifications,
  type RequirementStatus,
} from "@/lib/certifications";
import {
  parseLicenseClasses,
  rawLicenseRequirements,
  requiredLicenses,
} from "@/lib/license-classes";
import type { FullProfile } from "@/db/queries/profile";
import { isWithinTravelLimit, matchWorkAreas, matchableLocation, travelLimit } from "@/lib/geo-matching";
import type { RfpCacheRow } from "@/db/schema";
import {
  lookupNaicsSimilarity,
  lookupNaicsSimilarityDetailed,
} from "@/lib/naics-similarity";
import { isSameAgency } from "@/lib/agency-match";
import { closestTerm } from "@/lib/scope-similarity";
import { NAICS_MAP } from "@/data/filter-options";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type Tier =
  | "excellent"
  | "strong"
  | "moderate"
  | "low"
  | "minimal"
  | "not_eligible";

export type CategoryStatus =
  | "strong"
  | "partial"
  | "weak"
  | "missing"
  | "neutral"
  | "unknown";

export interface CategoryBreakdown {
  category: string;
  status: CategoryStatus;
  // Normalized 0..1 score for the category. `null` means neutral/unknown —
  // category is excluded from the weighted sum (spec § 9.2 "unknown" handling).
  score: number | null;
  weight: number;
  // Free-form explanation suitable for the UI tooltip.
  detail: string;
  // Citation — the verbatim RFP phrase and the profile claim that backed it.
  rfpPhrase?: string;
  profileClaim?: string;
  profileClaimSource?: string;
}

export interface IncumbentStateInfo {
  state: "likely" | "open_field" | "unknown";
  confidence: number | null;
  source:
    | "text_extraction"
    | "award_history"
    | "thin_bid_response"
    | "distinct_winners"
    | "none";
  namedVendor?: string;
  contractEnd?: string;
}

export interface DataQuality {
  sourceId: string;
  hasPdfExtraction: boolean;
  hasMarketIntel: boolean;
  // Plain-English summary used by the dashboard "data quality" badge.
  coverage:
    | "full"
    | "requirements_only"
    | "market_intel_only"
    | "thin";
}

export interface MatchResult {
  score: number; // 0-100
  winProbability: number; // 0-100
  tier: Tier;
  primeEligible: boolean;
  subEligible: boolean;
  incumbent: IncumbentStateInfo;
  dataQuality: DataQuality;
  breakdown: CategoryBreakdown[];
  // Sub-on-prime track. Always computed (spec § 9.7); only meaningful if the
  // user is open to subbing or prime gates failed.
  subTrack: {
    eligible: boolean;
    score: number;
    breakdown: CategoryBreakdown[];
  };
  // Aggregate disqualifier reasons surfaced when primeEligible=false.
  gateFailures: string[];
  // License and certification requirements we couldn't interpret; the user should check
  // them. Absent on results cached before this field existed.
  requirementsToCheck?: string[];
  // Why softBonus isn't 0. Prime only. Absent on older cached results.
  advantages?: Advantage[];
  // Provenance for the learning log. Optional because MatchResults cached in
  // match_state before these fields existed don't have them.
  softBonus?: number;
  weightsVersion?: string;
  modelVersion?: string;
}

// ---------------------------------------------------------------------------
// Category weights (spec § 9.8). Sum to 1.0. Any category with a null score
// is dropped from both numerator AND denominator so unknown categories
// don't penalize the total.
// ---------------------------------------------------------------------------

// Capability is the NAICS-substitutes scorer (see data/naics-substitutes.json
// + lib/naics-similarity.ts) — measures substitutability across related
// codes via the curated matrix. Specialty compares the work itself with what
// the vendor says they do (see scoreSpecialty). Scope is the
// dollar-value/budget-band scorer (unchanged from v1).
//
// Bump WEIGHTS_VERSION whenever a value here changes, and MODEL_VERSION
// whenever a scorer's logic changes. Logged impressions carry both, and
// training can't separate old scores from new ones without them.
export const WEIGHTS_VERSION = "hand-tuned-2";
export const MODEL_VERSION = "matching-v2.4";
export const WEIGHTS: Record<string, number> = {
  capability: 0.35,
  specialty: 0.2,
  scope: 0.15,
  complexity: 0.05,
  agency: 0.1,
  location: 0.1,
  duration: 0.05,
};

// Share of the total weight that must be known before a score can reach 100.
// Below it, the unknown remainder counts as zero, so one trivially-met category
// can't carry a match. Capability and specialty together clear it.
export const MIN_KNOWN_WEIGHT = 0.5;

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function matchV2(profile: FullProfile, rfp: RfpCacheRow): MatchResult {
  const gateFailures = checkHardGates(profile, rfp);
  const primeEligible = gateFailures.length === 0;

  const dataQuality = computeDataQuality(rfp);
  const incumbent = computeIncumbentState(rfp);

  const primeBreakdown: CategoryBreakdown[] = [
    scoreCapability(profile, rfp),
    scoreSpecialty(profile, rfp),
    scoreScope(profile, rfp),
    scoreDuration(profile, rfp),
    scoreComplexity(profile, rfp),
    scoreAgency(profile, rfp),
    scoreLocation(profile, rfp),
  ];

  const advantages = findAdvantages(profile, rfp);
  const softBonus = Math.min(MAX_BONUS, advantages.reduce((sum, a) => sum + a.bonus, 0));
  const rawScore = aggregateWeighted(primeBreakdown) + softBonus;
  const score = clamp01to100(rawScore);

  const winProbability = clamp01to100(rawScore * incumbentMultiplier(incumbent));

  // Sub track — looser gates, specialty weighted higher (spec § 9.7).
  const sub = scoreAsSub(profile, rfp);

  const tier = primeEligible ? tierFor(score) : sub.eligible ? tierFor(sub.score) : "not_eligible";

  return {
    score: primeEligible ? score : 0,
    winProbability: primeEligible ? winProbability : 0,
    tier,
    primeEligible,
    subEligible: sub.eligible,
    incumbent,
    dataQuality,
    breakdown: primeBreakdown,
    subTrack: sub,
    gateFailures,
    requirementsToCheck: findRequirementsToCheck(profile, rfp),
    advantages,
    softBonus,
    weightsVersion: WEIGHTS_VERSION,
    modelVersion: MODEL_VERSION,
  };
}

// ---------------------------------------------------------------------------
// Stage 1 — Hard gates (spec § 9.2). Each gate fires ONLY when the RFP
// exposes the relevant field; otherwise we say "unknown" and let the gate
// pass. Failures route to the sub track, except the travel limit, which
// disqualifies outright.
// ---------------------------------------------------------------------------

function checkHardGates(profile: FullProfile, rfp: RfpCacheRow): string[] {
  const failures: string[] = [];

  // Travel limit, first because it also rules out subbing (see scoreAsSub).
  if (travelLimitStatus(profile, rfp) === "missing") {
    failures.push(`Outside your travel limit: ${rfp.location}`);
  }

  // License class
  const missingLicenses = requiredLicenseEntries(rfp).filter((req) => lacksLicense(profile, rfp, req));
  if (missingLicenses.length > 0) {
    failures.push(`Missing license class: ${missingLicenses.join(", ")}`);
  }

  // Required certifications. Only ones we recognize can disqualify; the rest
  // are surfaced through requirementsToCheck.
  const held = heldCertifications(profile);
  const certs = rfp.certificationsRequired ?? [];
  const missingCerts = certs.filter((req) => checkListedCertification(req, certs, held) === "missing");
  if (missingCerts.length > 0) {
    failures.push(`Missing certification(s): ${missingCerts.join(", ")}`);
  }

  // Set-aside lockout (e.g. small-business-only). Profile must qualify for
  // at least one of the lockouts to be eligible as prime.
  if (setAsideStatus(rfp, held) === "missing") {
    failures.push(`Restricted to set-aside: ${rfp.setAsideLockout!.join(", ")}`);
  }

  // Past gov experience gate. govExperience is a text[] — a profile claiming
  // {none} or an empty/null array fails the gate; any other tier (local,
  // state, federal) lets it through.
  if (rfp.requiresPastGovExp === true && !hasGovExperience(profile)) {
    failures.push("Requires past government contract experience");
  }

  // NAICS-capability gate (Moderate eligibility per design notes 2026-05-26).
  // Prime requires vendor to hold ANY code with substitutability >= 0.5
  // against the RFP's primary NAICS. Fires only when BOTH sides have
  // codes — unknown on either side falls through to "pass" so we don't
  // lock out profiles that haven't yet picked NAICS or RFPs from
  // sources without NAICS extraction.
  // Codes outside our catalog count as unknown: no vendor can select them.
  const industry = unmatchedIndustry(profile, rfp);
  if (industry) {
    failures.push(`Required capability (NAICS ${industry}) doesn't substantially match your industries`);
  }

  return failures;
}

// Read from the RFP's own wording when there is any: the stored entries may
// predate the current rules, and don't say which classes were alternatives.
function requiredLicenseEntries(rfp: RfpCacheRow): string[] {
  const certifications = (rfp.raw as { certifications?: unknown } | null | undefined)?.certifications;
  return (
    requiredLicenses({
      licenses_required: rawLicenseRequirements(rfp.raw),
      certifications: Array.isArray(certifications) ? certifications.filter((c) => typeof c === "string") : [],
    }) ??
    rfp.licensesRequired ??
    []
  );
}

// More than one class in an entry means any of them qualifies.
function lacksLicense(profile: FullProfile, rfp: RfpCacheRow, req: string): boolean {
  const held = new Set(profile.licenses.map((l) => l.licenseClass.toUpperCase()));
  const accepted = parseLicenseClasses(req);
  if (accepted.length === 0 || accepted.some((c) => held.has(c))) return false;
  const others = requiredLicenseEntries(rfp).map(parseLicenseClasses);
  // Class A covers paving and grading, so an RFP that requires A and C-12
  // doesn't need both from an A contractor.
  return !(accepted.includes("C-12") && held.has("A") && others.some((o) => o.join() === "A"));
}

// Null when the vendor set no travel limit or the RFP gives no location. A
// location we can't place isn't proof it's outside the area.
function travelLimitStatus(profile: FullProfile, rfp: RfpCacheRow): RequirementStatus | null {
  const limit = travelLimit(profile.workAreas);
  if (!limit || !rfp.location) return null;
  const location = matchableLocation(rfp.location, rfp.agency);
  if (location) return isWithinTravelLimit(location, profile.workAreas, limit.radiusMiles) ? "met" : "missing";
  return matchWorkAreas(rfp.location, profile.workAreas).matched ? "met" : "unrecognized";
}

function hasGovExperience(profile: FullProfile): boolean {
  return (profile.govExperience ?? []).some((t) => t && t !== "none");
}

// The RFP's main industry when none of the vendor's NAICS codes come close to it.
function unmatchedIndustry(profile: FullProfile, rfp: RfpCacheRow): string | null {
  const primary = rfp.naicsCodes?.find((c) => c in NAICS_MAP);
  const held = profile.naicsCodes ?? [];
  if (!primary || held.length === 0) return null;
  const best = Math.max(...held.map((c) => lookupNaicsSimilarity(c, primary)));
  return best < 0.5 ? `${primary} — ${NAICS_MAP[primary]}` : null;
}

// Qualifying for any one listed set-aside is enough, so one we can't read might
// be the one the vendor meets.
function setAsideStatus(rfp: RfpCacheRow, held: Set<string>): RequirementStatus {
  const statuses = (rfp.setAsideLockout ?? []).map((label) => checkSetAside(label, held));
  if (statuses.length === 0 || statuses.includes("met")) return "met";
  return statuses.includes("unrecognized") ? "unrecognized" : "missing";
}

// Requirements we couldn't match to a known license or certification. They don't affect
// the score; the user decides whether they apply.
function findRequirementsToCheck(profile: FullProfile, rfp: RfpCacheRow): string[] {
  const held = heldCertifications(profile);
  const certs = (rfp.certificationsRequired ?? []).filter(
    (req) => checkCertification(req, held) === "unrecognized",
  );
  const setAsides =
    setAsideStatus(rfp, held) === "unrecognized" ? (rfp.setAsideLockout ?? []) : [];
  const licenses = rawLicenseRequirements(rfp.raw).filter(
    (req) => parseLicenseClasses(req).length === 0,
  );
  const location =
    travelLimitStatus(profile, rfp) === "unrecognized" ? [`Work location: ${rfp.location}`] : [];
  return [...new Set([...licenses, ...certs, ...setAsides, ...location])];
}

export interface HardRequirement {
  label: string;
  text: string;
  status: RequirementStatus;
}

/**
 * Everything that can rule a vendor out as prime, with whether they meet it.
 * Uses the same checks as the hard gates, so "missing" here means ineligible.
 */
export function hardRequirements(profile: FullProfile, rfp: RfpCacheRow): HardRequirement[] {
  const out: HardRequirement[] = [];
  const add = (label: string, text: string, status: RequirementStatus) => {
    if (!out.some((r) => r.label === label && r.text === text)) out.push({ label, text, status });
  };

  // Show the RFP's own wording, plus any stored class that wording doesn't cover.
  const raw = rawLicenseRequirements(rfp.raw);
  const covered = new Set(requiredLicenses({ licenses_required: raw }));
  const entries = requiredLicenseEntries(rfp);
  const missing = (c: string) => {
    // A class dropped as a repeat of an alternative is met when that is.
    const repeats = entries.includes(c) ? [] : entries.filter((e) => e.split(" or ").includes(c));
    return repeats.length > 0
      ? repeats.every((e) => lacksLicense(profile, rfp, e))
      : lacksLicense(profile, rfp, c);
  };
  for (const text of raw) {
    const classes = requiredLicenses({ licenses_required: [text] });
    if (!classes) add("License", text, "unrecognized");
    else add("License", text, classes.some(missing) ? "missing" : "met");
  }
  for (const c of entries) {
    if (!covered.has(c)) add("License", c, missing(c) ? "missing" : "met");
  }

  const held = heldCertifications(profile);
  for (const text of rfp.certificationsRequired ?? []) {
    if (!text.trim() || isBidPaperwork(text)) continue;
    const status = checkListedCertification(text, rfp.certificationsRequired ?? [], held);
    // Older manifests list licenses here; the license rows above cover them.
    if (status === "unrecognized" && requiredLicenses({ certifications: [text] })) continue;
    add("Certification", text, status);
  }

  // Any one listed set-aside is enough. A partial one doesn't restrict who can bid.
  const setAsides = rfp.setAsideLockout ?? [];
  if (setAsides.length > 0 && !setAsides.some((s) => /\bpartial\b/i.test(s))) {
    add("Set-aside", setAsides.join(" or "), setAsideStatus(rfp, held));
  }

  // Profiles don't record clearances, so the vendor has to check.
  const clearances = (rfp.raw as { clearances_required?: unknown } | null)?.clearances_required;
  for (const c of Array.isArray(clearances) ? clearances : []) {
    if (typeof c === "string" && c.trim()) add("Clearance", c, "unrecognized");
  }

  const location = travelLimitStatus(profile, rfp);
  if (location) add("Work location", rfp.location!, location);

  if (rfp.requiresPastGovExp === true) {
    add("Experience", "Past government contracts", hasGovExperience(profile) ? "met" : "missing");
  }

  // Only worth a row when it rules the vendor out; NAICS codes are listed elsewhere.
  const industry = unmatchedIndustry(profile, rfp);
  if (industry) add("Industry", `NAICS ${industry}`, "missing");

  return out;
}

// ---------------------------------------------------------------------------
// Stage 2/3 — Range + semantic scorers
// ---------------------------------------------------------------------------

// Specialty = how close the RFP's scope is to the work the vendor names in
// their specialties and capabilities, by embedding (lib/scope-similarity.ts).
// How much of Specialty comes from the vendor's specialties alone ("What's your
// bread and butter?"). The rest is the closest of everything they listed. In a
// blind test on 103 labeled RFPs, anything from 0.5 to 0.7 ranked best.
const BREAD_AND_BUTTER = 0.6;

// One NAICS code covers levees, dredging and marinas alike; Capability scores
// the code, this scores the work. Each part uses the closest term, so listing
// more kinds of work never lowers it.
function scoreSpecialty(profile: FullProfile, rfp: RfpCacheRow): CategoryBreakdown {
  const terms = [...profile.specialties, ...profile.capabilities];
  if (terms.length === 0) return neutral("Specialty", "No specialties or capabilities on profile.");
  const best = closestTerm(terms, rfp.embedding);
  if (!best) return neutral("Specialty", "Not compared with your specialties yet.");

  // Without a specialty to compare, go by capabilities alone.
  const core = closestTerm(profile.specialties, rfp.embedding);
  const s = core ? BREAD_AND_BUTTER * core.similarity + (1 - BREAD_AND_BUTTER) * best.similarity : best.similarity;
  const status: CategoryStatus = s >= 0.7 ? "strong" : s >= 0.4 ? "partial" : s >= 0.15 ? "weak" : "missing";

  const closeness = (n: number) => (n >= 0.7 ? "closely matches" : n >= 0.4 ? "is similar to" : "is loosely related to");
  // Specialties come first in `terms` and win ties, so a different closest term
  // is always a capability.
  const detail =
    status === "missing" ? "The work isn't close to any specialty or capability on your profile."
    : !core ? `The work ${closeness(best.similarity)} "${best.value}" on your profile.`
    : best.value === core.value ? `The work ${closeness(best.similarity)} "${best.value}", one of your specialties.`
    : `The work ${closeness(best.similarity)} "${best.value}", one of your capabilities. ` +
      (core.similarity >= 0.15
        ? `It ${closeness(core.similarity)} your specialty "${core.value}".`
        : "It isn't close to your specialties, which count more.");
  return {
    category: "Specialty",
    status,
    score: s,
    weight: WEIGHTS.specialty,
    detail,
    rfpPhrase: rfp.title,
    profileClaim: status === "missing" ? undefined : best.value,
  };
}

// Capability = NAICS-substitutes fit. Replaced the pre-2026-05-26 regex
// bag-of-tokens scorer, which used the polluted rfp.capabilities[] field
// (~32% wrong tags from over-broad regex patterns). The new scorer reads
// the LLM-tagged + Sonnet-audited rfp.naics_codes plus the hand-curated
// substitutes matrix at data/naics-substitutes.json.
//
// Score: for each profile NAICS code, find its best match against the
// RFP's primary NAICS (weighted 2x) AND the best match against any RFP
// secondary NAICS (weighted 1x). Then combine: primary_best * 0.75 +
// secondary_best * 0.25, but never less than primary_best. A sub-trade match
// can add credit; lacking one (or the RFP listing none) isn't a penalty.
function scoreCapability(
  profile: FullProfile,
  rfp: RfpCacheRow,
): CategoryBreakdown {
  const profileCodes = profile.naicsCodes ?? [];
  const rfpCodes = rfp.naicsCodes ?? [];
  if (profileCodes.length === 0) {
    return neutral(
      "Capability",
      "Add NAICS industries to your profile to enable capability matching.",
    );
  }
  if (rfpCodes.length === 0) {
    return neutral("Capability", "RFP has no NAICS classification yet.");
  }

  const rfpPrimary = rfpCodes[0];
  const rfpSecondaries = rfpCodes.slice(1);

  // Best primary match across vendor's codes, with the matched details so
  // we can cite which substitute fired and why.
  let bestPrimary = { vendor: "", sim: 0, rationale: undefined as string | undefined };
  for (const vc of profileCodes) {
    const r = lookupNaicsSimilarityDetailed(vc, rfpPrimary);
    if (r && r.sim > bestPrimary.sim) {
      bestPrimary = { vendor: vc, sim: r.sim, rationale: r.rationale };
    }
  }

  // Best secondary match — only meaningful if the RFP has secondaries.
  let bestSecondary = { vendor: "", rfp: "", sim: 0 };
  for (const vc of profileCodes) {
    for (const rs of rfpSecondaries) {
      const r = lookupNaicsSimilarityDetailed(vc, rs);
      if (r && r.sim > bestSecondary.sim) {
        bestSecondary = { vendor: vc, rfp: rs, sim: r.sim };
      }
    }
  }

  const combined = Math.max(bestPrimary.sim, bestPrimary.sim * 0.75 + bestSecondary.sim * 0.25);
  const status: CategoryStatus =
    combined >= 0.85 ? "strong"
    : combined >= 0.55 ? "partial"
    : combined >= 0.30 ? "weak"
    : "missing";

  // Build the citation. Prefer the primary match since it dominates the
  // score; fall back to secondary if primary returned nothing.
  const primaryTitle = NAICS_MAP[rfpPrimary] ?? rfpPrimary;
  const detail = bestPrimary.vendor === rfpPrimary
    ? `You work in the RFP's primary industry, ${primaryTitle} (NAICS ${rfpPrimary}).`
    : bestPrimary.sim > 0
    ? `Your NAICS ${bestPrimary.vendor} (${NAICS_MAP[bestPrimary.vendor] ?? bestPrimary.vendor}) substitutes for required ${rfpPrimary} (${primaryTitle}) at ${(bestPrimary.sim * 100).toFixed(0)}%${bestPrimary.rationale ? ` — ${bestPrimary.rationale}` : ""}.`
    : bestSecondary.sim > 0
      ? `Partial fit via secondary NAICS — your ${bestSecondary.vendor} substitutes for the RFP's ${bestSecondary.rfp} at ${(bestSecondary.sim * 100).toFixed(0)}%.`
      : `None of your industries (${profileCodes.length}) substitute for required ${rfpPrimary} (${primaryTitle}).`;

  return {
    category: "Capability",
    status,
    score: status === "missing" ? 0.1 : Math.max(0, Math.min(1, combined)),
    weight: WEIGHTS.capability,
    detail,
    rfpPhrase: `${rfpPrimary} ${primaryTitle}`,
    profileClaim: bestPrimary.vendor || bestSecondary.vendor || undefined,
  };
}

// Sub-track variant of scoreCapability. Same per-pair similarity math but:
//   - Considers ALL RFP NAICS equally (not weighted toward primary), since
//     a sub vendor matches a single trade slice
//   - Looser status thresholds (≥0.50 strong, ≥0.30 partial, ≥0.15 weak)
//     so a vendor that's only a partial fit for a sub slot still surfaces
function scoreCapabilityForSub(
  profile: FullProfile,
  rfp: RfpCacheRow,
): CategoryBreakdown {
  const profileCodes = profile.naicsCodes ?? [];
  const rfpCodes = rfp.naicsCodes ?? [];
  if (profileCodes.length === 0) {
    return neutral("Capability", "No NAICS industries on profile.");
  }
  if (rfpCodes.length === 0) {
    return neutral("Capability", "RFP has no NAICS classification.");
  }

  let best = { vendor: "", rfp: "", sim: 0, rationale: undefined as string | undefined };
  for (const vc of profileCodes) {
    for (const rc of rfpCodes) {
      const r = lookupNaicsSimilarityDetailed(vc, rc);
      if (r && r.sim > best.sim) {
        best = { vendor: vc, rfp: rc, sim: r.sim, rationale: r.rationale };
      }
    }
  }

  const status: CategoryStatus =
    best.sim >= 0.50 ? "strong"
    : best.sim >= 0.30 ? "partial"
    : best.sim >= 0.15 ? "weak"
    : "missing";

  const rfpTitle = NAICS_MAP[best.rfp] ?? best.rfp;
  const vendorTitle = NAICS_MAP[best.vendor] ?? best.vendor;
  const detail = best.sim > 0
    ? `As sub: your NAICS ${best.vendor} (${vendorTitle}) covers the RFP's ${best.rfp} (${rfpTitle}) at ${(best.sim * 100).toFixed(0)}%${best.rationale ? ` — ${best.rationale}` : ""}.`
    : `None of your industries overlap any RFP NAICS.`;

  return {
    category: "Capability",
    status,
    score: status === "missing" ? 0 : Math.max(0, Math.min(1, best.sim)),
    weight: WEIGHTS.capability,
    detail,
    profileClaim: best.vendor || undefined,
  };
}

function scoreScope(profile: FullProfile, rfp: RfpCacheRow): CategoryBreakdown {
  const val = rfp.estimatedValueUsd;
  if (!val) {
    return neutral("Scope", "RFP value not disclosed.");
  }
  const min = profile.scopeMinUsd;
  const max = profile.scopeMaxUsd;
  if (!min && !max) {
    return neutral("Scope", "No scope preferences set on profile.");
  }

  if (min && val < min * 0.5) {
    return {
      category: "Scope",
      status: "weak",
      score: 0.2,
      weight: WEIGHTS.scope,
      detail: `RFP value ($${val.toLocaleString()}) is far below your minimum ($${min.toLocaleString()}).`,
    };
  }
  if (max && val > max * 1.5) {
    return {
      category: "Scope",
      status: "weak",
      score: 0.2,
      weight: WEIGHTS.scope,
      detail: `RFP value ($${val.toLocaleString()}) is far above your max ($${max.toLocaleString()}).`,
    };
  }
  const inBand = (!min || val >= min) && (!max || val <= max);
  if (inBand) {
    return {
      category: "Scope",
      status: "strong",
      score: 1.0,
      weight: WEIGHTS.scope,
      detail: `RFP value falls within your scope band.`,
    };
  }
  return {
    category: "Scope",
    status: "partial",
    score: 0.6,
    weight: WEIGHTS.scope,
    detail: `RFP value is just outside your scope band (within 1.5×).`,
  };
}

function scoreDuration(profile: FullProfile, rfp: RfpCacheRow): CategoryBreakdown {
  // Without a durationMonths field on rfp_cache we infer from text. Best effort.
  const months = parseDurationMonths(rfp);
  if (months == null) {
    return neutral("Duration", "RFP duration not stated.");
  }
  const pref = profile.durationPref;
  if (!pref) return neutral("Duration", "No duration preference set.");
  // Being open to everything says nothing about this RFP.
  if (pref !== "short") return neutral("Duration", "You're open to any duration, so this isn't scored.");

  if (months <= 6) return strong("Duration", "Short job, matches your preference.", 1.0);
  if (months <= 12) return partial("Duration", "Slightly longer than ideal.", 0.6);
  return weak("Duration", "Longer than your preference.");
}

function parseDurationMonths(rfp: RfpCacheRow): number | null {
  const raw = rfp.raw as Record<string, unknown> | null | undefined;
  const dur = raw && typeof raw === "object" && "duration_months" in raw
    ? raw.duration_months
    : undefined;
  if (typeof dur === "number") return dur;
  // Try to parse from the description.
  if (rfp.description) {
    const m = rfp.description.match(/(\d+)\s*(?:-|to)?\s*(\d+)?\s*month/i);
    if (m) return parseInt(m[1], 10);
    const yr = rfp.description.match(/(\d+)\s*year/i);
    if (yr) return parseInt(yr[1], 10) * 12;
  }
  return null;
}

function scoreComplexity(profile: FullProfile, rfp: RfpCacheRow): CategoryBreakdown {
  // Tier inferred from deliverables length + naics breadth.
  const tier = inferComplexityTier(rfp);
  if (!tier) return neutral("Complexity", "Insufficient signal to infer complexity.");
  const pref = profile.complexityPref;
  if (!pref) return neutral("Complexity", "No complexity preference set.");

  // Being open to everything says nothing about this RFP.
  if (pref !== "simple_only") return neutral("Complexity", "You're open to any complexity, so this isn't scored.");

  if (tier === "simple") return strong("Complexity", "Simple job, fits your preference.", 1.0);
  return { category: "Complexity", status: "weak", score: 0.1, weight: WEIGHTS.complexity, detail: `${tier} job, you prefer simple-only.` };
}

function inferComplexityTier(rfp: RfpCacheRow): "simple" | "moderate" | "complex" | null {
  const deliverables = rfp.deliverables?.length ?? 0;
  const naics = rfp.naicsCodes?.length ?? 0;
  if (deliverables === 0 && naics === 0) return null;
  const score = deliverables + naics * 2;
  if (score >= 8) return "complex";
  if (score >= 3) return "moderate";
  return "simple";
}

function scoreAgency(profile: FullProfile, rfp: RfpCacheRow): CategoryBreakdown {
  if (!rfp.agency) return neutral("Agency", "RFP missing agency.");
  if (profile.agencyRelationships.length === 0) {
    return neutral("Agency", "No agency history on profile.");
  }
  const issuer = { agency: rfp.agency, sourceId: rfp.sourceId };
  const matches = profile.agencyRelationships.filter((r) => isSameAgency(issuer, r));
  // Known, not unknown: the vendor listed their agencies and this isn't one.
  // Leaving it out would also rank it above agencies they've only subbed for.
  if (matches.length === 0) {
    return {
      category: "Agency",
      status: "missing",
      score: 0,
      weight: WEIGHTS.agency,
      detail: "No prior work with this agency.",
    };
  }

  matches.sort((a, b) => b.strength - a.strength);
  const best = matches[0];
  if (best.role === "prime" && best.strength >= 4) {
    return {
      category: "Agency",
      status: "strong",
      score: 1.0,
      weight: WEIGHTS.agency,
      detail: `Strong prime relationship with ${best.agencyDisplay}.`,
      profileClaim: `${best.agencyDisplay} (prime, strength ${best.strength})`,
    };
  }
  if (best.role === "prime") {
    return partial("Agency", `Prior prime work with ${best.agencyDisplay}.`, 0.7, best.agencyDisplay);
  }
  if (best.role === "sub") {
    return partial("Agency", `Prior sub work with ${best.agencyDisplay}.`, 0.5, best.agencyDisplay);
  }
  return weak("Agency", `Some exposure to ${best.agencyDisplay}.`);
}

function scoreLocation(profile: FullProfile, rfp: RfpCacheRow): CategoryBreakdown {
  if (!rfp.location) return neutral("Location", "RFP missing location.");
  if (profile.workAreas.length === 0) {
    return neutral("Location", "No work areas defined on profile.");
  }
  if (travelLimitStatus(profile, rfp) === "missing") {
    return {
      category: "Location",
      status: "missing",
      score: 0,
      weight: WEIGHTS.location,
      detail: `${rfp.location} is outside your travel limit.`,
    };
  }
  // Being in or near a listed place still counts when it's past the radius,
  // which is measured from the middle of a city or county.
  const areas = [...profile.workAreas, ...profile.workAreas.map((a) => ({ ...a, radiusMiles: null }))];
  // Try the stated location first: "California" can still match a statewide area.
  let geo = matchWorkAreas(rfp.location, areas);
  if (!geo.matched) {
    const location = matchableLocation(rfp.location, rfp.agency);
    if (!location) {
      return neutral("Location", `Couldn't tell which city or county "${rfp.location}" is in, so it isn't scored.`);
    }
    geo = matchWorkAreas(location, areas);
  }
  if (geo.matched && geo.matchedArea) {
    const status: CategoryStatus =
      geo.score >= 0.85 ? "strong" : geo.score >= 0.6 ? "partial" : "weak";
    return {
      category: "Location",
      status,
      score: geo.score,
      weight: WEIGHTS.location,
      detail: geo.detail,
      profileClaim: `${geo.matchedArea.name} (${geo.matchedArea.kind})`,
    };
  }
  return {
    category: "Location",
    status: "missing",
    score: 0,
    weight: WEIGHTS.location,
    detail: geo.detail,
  };
}

// scoreNaicsOverlap (origin/main 4fe4941) was deleted as part of the
// merge — its direct-overlap logic is now a special case of scoreCapability
// (exact code match returns sim=1.0 from the substitutes matrix, with the
// added benefit that partial/related codes also score via the curated
// weights instead of returning 0).

// ---------------------------------------------------------------------------
// Stage 4 — Advantages: credentials that thin out the competition (spec § 9.5)
// ---------------------------------------------------------------------------

export interface Advantage {
  label: string;
  bonus: number; // 0..1, added to the weighted average
}

const MAX_BONUS = 0.15;

function findAdvantages(profile: FullProfile, rfp: RfpCacheRow): Advantage[] {
  const out: Advantage[] = [];
  const held = heldCertifications(profile);

  // Only set-asides we can read, and only ones the vendor's own status meets:
  // anyone can bid on a partial set-aside, but it still favors those who hold it.
  const setAside = (rfp.setAsideLockout ?? []).find(
    (label) =>
      parseCertifications(label).length > 0 &&
      checkSetAside(label.replace(/\bpartial\b/gi, ""), held) === "met",
  );
  if (setAside) out.push({ label: `You qualify for its set-aside or preference: ${setAside}`, bonus: 0.05 });

  // Specialty trade classes. Most bidders hold A, B and DIR.
  const trade = requiredLicenseEntries(rfp).find((req) => {
    const accepted = parseLicenseClasses(req);
    return accepted.length > 0 && accepted.every((c) => c.startsWith("C-")) && accepted.some((c) => profile.licenses.some((l) => l.licenseClass.toUpperCase() === c));
  });
  if (trade) out.push({ label: `You hold the specialty license it requires: ${trade}`, bonus: 0.03 });

  const raw = rfp.raw as { preferred_certs?: unknown } | null | undefined;
  for (const req of Array.isArray(raw?.preferred_certs) ? (raw.preferred_certs as string[]) : []) {
    if (parseCertifications(req).length > 0 && checkCertification(req, held) === "met") {
      out.push({ label: `You hold a certification it prefers: ${req}`, bonus: 0.05 });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Stage 5 — Incumbent state machine (spec § 10)
// ---------------------------------------------------------------------------

function computeIncumbentState(rfp: RfpCacheRow): IncumbentStateInfo {
  // 1. Cal eProcure live path: LLM-extracted incumbent_vendor from RFP text.
  if (rfp.incumbentVendor) {
    return {
      state: "likely",
      confidence: 0.85,
      source: "text_extraction",
      namedVendor: rfp.incumbentVendor,
      contractEnd: rfp.incumbentContractEnd ?? undefined,
    };
  }

  // 2-4. PlanetBids award-history paths. The rfp_bidders join is not yet
  // wired into this read path (spec § 10.4 — depends on vendor fingerprint
  // pipeline). Stubbed deliberately: returning 'unknown' here is correct
  // behaviour for any source we don't currently have data for, and keeps
  // the matcher from inventing precision it doesn't have.
  //
  // TODO: once webscraping populates rfpBidders, look up award history by
  // (rfp.agency, similar capabilities) and run the n=2 recent-repeat and
  // distinct-winners-n=3 checks per spec § 10.1.

  return { state: "unknown", confidence: null, source: "none" };
}

function incumbentMultiplier(state: IncumbentStateInfo): number {
  if (state.state !== "likely" || state.confidence == null) return 1.0;
  // 80% conf → 0.6×, 90% conf → 0.55× (spec § 10.1)
  return 1.0 - 0.5 * state.confidence;
}

// ---------------------------------------------------------------------------
// Data quality summary (spec § 9.8 / § 2 table)
// ---------------------------------------------------------------------------

function computeDataQuality(rfp: RfpCacheRow): DataQuality {
  const hasPdf =
    (rfp.licensesRequired && rfp.licensesRequired.length > 0) ||
    (rfp.certificationsRequired && rfp.certificationsRequired.length > 0) ||
    (rfp.deliverables && rfp.deliverables.length > 0);
  const hasMarket = (rfp.prospectiveBidderCount ?? 0) > 0 || (rfp.bidCount ?? 0) > 0;

  let coverage: DataQuality["coverage"];
  if (hasPdf && hasMarket) coverage = "full";
  else if (hasPdf) coverage = "requirements_only";
  else if (hasMarket) coverage = "market_intel_only";
  else coverage = "thin";

  return {
    sourceId: rfp.sourceId,
    hasPdfExtraction: !!hasPdf,
    hasMarketIntel: hasMarket,
    coverage,
  };
}

// ---------------------------------------------------------------------------
// Stage 6 — Sub-on-prime track (spec § 9.7)
// ---------------------------------------------------------------------------

function scoreAsSub(
  profile: FullProfile,
  rfp: RfpCacheRow,
): { eligible: boolean; score: number; breakdown: CategoryBreakdown[] } {
  // Sub eligibility is looser than prime — subs aren't the entity holding
  // the prime contract, so prime-only gates (gov experience, set-aside
  // lockouts) don't apply. Sub eligibility is driven by NAICS overlap
  // (any RFP code at sim ≥ 0.3 via the substitutes matrix).
  //
  // The travel limit is the exception: the vendor won't travel there in any role.
  //
  // Sub-track weighting: capability (NAICS) gets the largest share because
  // the sub-eligibility floor is sim ≥ 0.3 against any RFP code (vs ≥ 0.5
  // against the primary for prime). Location stays important since subs
  // are typically local.
  const subCapability = { ...scoreCapabilityForSub(profile, rfp), weight: 0.4 };
  const subSpecialty = { ...scoreSpecialty(profile, rfp), weight: 0.25 };
  const subLocation = { ...scoreLocation(profile, rfp), weight: 0.25 };
  const subAgency = { ...scoreAgency(profile, rfp), weight: 0.1 };
  const breakdown = [subCapability, subSpecialty, subLocation, subAgency];

  if (travelLimitStatus(profile, rfp) === "missing") return { eligible: false, score: 0, breakdown };

  const score = clamp01to100(aggregateWeighted(breakdown));
  // Eligible if any scored category is at least partial — the sub track
  // is permissive on purpose, designed to surface "you could play here"
  // rather than gatekeep. Similar wording alone isn't evidence of that.
  const eligible = [subCapability, subLocation, subAgency].some((b) => b.status === "strong" || b.status === "partial");
  return { eligible, score, breakdown };
}

// ---------------------------------------------------------------------------
// Aggregation helpers
// ---------------------------------------------------------------------------

function knownWeight(rows: CategoryBreakdown[]): number {
  return rows.reduce((sum, r) => (r.score == null ? sum : sum + r.weight), 0);
}

/** Too little is known about the RFP or profile for the score to reach 100. */
export function isThinlyScored(rows: CategoryBreakdown[]): boolean {
  return knownWeight(rows) < MIN_KNOWN_WEIGHT;
}

// match-weight-model.ts repeats this formula with learnable weights; keep the
// two in step.
function aggregateWeighted(rows: CategoryBreakdown[]): number {
  const weightedSum = rows.reduce((sum, r) => sum + (r.score ?? 0) * r.weight, 0);
  // Re-normalize so a few unknown categories don't depress the score, down to
  // the floor where there's too little evidence to extrapolate from.
  return weightedSum / Math.max(knownWeight(rows), MIN_KNOWN_WEIGHT);
}

function clamp01to100(x: number): number {
  return Math.round(Math.max(0, Math.min(1, x)) * 100);
}

function tierFor(score: number): Tier {
  if (score >= 75) return "excellent";
  if (score >= 55) return "strong";
  if (score >= 35) return "moderate";
  if (score >= 15) return "low";
  return "minimal";
}

// ---------------------------------------------------------------------------
// Tiny inline factories for breakdown rows — keeps the scorers above terse.
// ---------------------------------------------------------------------------

function neutral(category: string, detail: string): CategoryBreakdown {
  return { category, status: "neutral", score: null, weight: WEIGHTS[category.toLowerCase()] ?? 0, detail };
}
function strong(category: string, detail: string, score: number): CategoryBreakdown {
  return { category, status: "strong", score, weight: WEIGHTS[category.toLowerCase()] ?? 0, detail };
}
function partial(category: string, detail: string, score: number, profileClaim?: string): CategoryBreakdown {
  return { category, status: "partial", score, weight: WEIGHTS[category.toLowerCase()] ?? 0, detail, profileClaim };
}
function weak(category: string, detail: string): CategoryBreakdown {
  return { category, status: "weak", score: 0.2, weight: WEIGHTS[category.toLowerCase()] ?? 0, detail };
}
