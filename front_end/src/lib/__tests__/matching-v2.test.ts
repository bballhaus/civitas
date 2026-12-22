// Behavioral tests for the v2 matcher. Focus on the spec's invariants —
// empty fields treated as unknown, hard gates routing to sub track, scope
// banding, incumbent multiplier — rather than exact score values, which
// will drift as we tune weights.
//
// Run with: npx tsx --test src/lib/__tests__/matching-v2.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { hardRequirements, isThinlyScored, matchV2, MIN_KNOWN_WEIGHT, WEIGHTS, WEIGHTS_VERSION } from "../matching-v2";
import { requiredLicenses } from "../license-classes";
import { impressionFeatures, isRevision, matchResultKey, outcomeForStatus, parseImpressionBody } from "../match-learning-log";
import means from "@/data/embedding-means.json";
import type { FullProfile } from "@/db/queries/profile";
import type { RfpCacheRow } from "@/db/schema";

// ---------------------------------------------------------------------------
// Factories — keep tests skinny by mutating from a baseline
// ---------------------------------------------------------------------------

type Cert = FullProfile["certifications"][number];
type License = FullProfile["licenses"][number];
const cert = (canonicalId: string) => ({ canonicalId, displayName: canonicalId, kind: "hard" }) as Cert;
const license = (licenseClass: string) => ({ licenseClass }) as License;

function makeProfile(overrides: Partial<FullProfile> = {}): FullProfile {
  return {
    userId: "u1",
    companyName: "Acme Concrete",
    yearFounded: 2015,
    employeeBand: "11-50",
    website: null,
    scopeMinUsd: 100_000,
    scopeMaxUsd: 5_000_000,
    durationPref: "any",
    complexityPref: "any",
    primeVsSub: ["prime", "sub"],
    govExperience: ["local"],
    naicsCodes: null,
    vendorFingerprint: null,
    vendorResolvedAt: null,
    completenessScore: 80,
    onboardedAt: new Date(),
    embeddingUpdatedAt: null,
    lastDashboardViewedAt: null,
    dailyRoundupEnabled: false,
    dailyRoundupTimezone: null,
    dailyRoundupLastSentAt: null,
    matchScoresPendingSince: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    specialties: [],
    capabilities: [],
    licenses: [],
    certifications: [],
    workAreas: [],
    agencyRelationships: [],
    ...overrides,
  };
}

function makeRfp(overrides: Partial<RfpCacheRow> = {}): RfpCacheRow {
  return {
    id: "rfp-1",
    sourceId: "caleprocure",
    title: "Sidewalk and curb ramp installation",
    description: "City-wide sidewalk and curb ramp installation per ADA standards.",
    scopeSummary: null,
    agency: "Caltrans District 4",
    location: "San Francisco, CA",
    deadline: new Date("2026-08-01"),
    estimatedValueUsd: 750_000,
    capabilities: ["concrete flatwork", "ADA compliance"],
    naicsCodes: ["237310"],
    certificationsRequired: [],
    licensesRequired: [],
    setAsideLockout: [],
    deliverables: ["Curb ramp installation", "Sidewalk repair"],
    requiresPastGovExp: null,
    incumbentVendor: null,
    incumbentContractEnd: null,
    // Key dates extracted from attachments — not exercised by these tests.
    qaDeadline: null,
    qaResponseDate: null,
    prebidMeetingAt: null,
    siteVisitAt: null,
    awardDate: null,
    contractStart: null,
    contractEnd: null,
    keyDatesSources: null,
    prospectiveBidderCount: null,
    bidCount: null,
    bidAmountsCents: null,
    winningBidCents: null,
    winningVendorFingerprint: null,
    embedding: null,
    naicsCritiquedAt: null,
    raw: null,
    refreshedAt: new Date(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("empty RFP requirement fields do not fire hard gates", () => {
  // PlanetBids case: licenses_required is [] because the PDF is gated, NOT
  // because no license is needed. The matcher must treat this as unknown.
  const profile = makeProfile({ licenses: [] });
  const rfp = makeRfp({ licensesRequired: [] });
  const result = matchV2(profile, rfp);
  assert.equal(result.primeEligible, true);
  assert.equal(result.gateFailures.length, 0);
});

test("non-empty license requirement disqualifies a profile that doesn't hold it", () => {
  const profile = makeProfile({ licenses: [] });
  const rfp = makeRfp({ licensesRequired: ["A"] });
  const result = matchV2(profile, rfp);
  assert.equal(result.primeEligible, false);
  assert.ok(result.gateFailures.some((f) => f.includes("Missing license")));
});

test("license held satisfies the gate", () => {
  const profile = makeProfile({
    licenses: [{
      id: "l1", userId: "u1", licenseClass: "A", licenseNumber: null,
      expiresOn: null, verified: false, createdAt: new Date(),
    }],
  });
  const rfp = makeRfp({ licensesRequired: ["Class A"] });
  const result = matchV2(profile, rfp);
  assert.equal(result.primeEligible, true);
});

test("travel limit blocks an RFP outside it", () => {
  const profile = makeProfile({
    workAreas: [{
      id: "w1", userId: "u1", kind: "city", name: "San Diego",
      isHard: true, radiusMiles: null, createdAt: new Date(),
    }],
  });
  const rfp = makeRfp({ location: "Sacramento, CA" });
  const result = matchV2(profile, rfp);
  assert.equal(result.primeEligible, false);
  assert.ok(result.gateFailures.some((f) => f.includes("travel limit")));
});

test("the travel limit covers every listed place, for prime and sub", () => {
  const vendor = (isHard: boolean, radiusMiles: number | null, ...names: string[]) =>
    makeProfile({
      naicsCodes: ["237310"],
      workAreas: names.map((name) => ({ kind: "city", name, isHard, radiusMiles })) as FullProfile["workAreas"],
    });
  const sacramento = makeRfp({ location: "Sacramento, CA" }); // same industry as the vendor

  const outside = matchV2(vendor(true, 30, "San Diego", "Fresno"), sacramento);
  assert.equal(outside.primeEligible, false);
  assert.equal(outside.subEligible, false);
  assert.equal(outside.subTrack.score, 0);
  assert.equal(outside.tier, "not_eligible");
  assert.equal(outside.breakdown.find((b) => b.category === "Location")!.score, 0);

  // In a listed city, or close enough to one: fine.
  assert.equal(matchV2(vendor(true, 0, "San Diego", "Sacramento"), sacramento).primeEligible, true);
  const davis = makeRfp({ location: "Davis, CA" }); // ~14 miles from Sacramento
  assert.equal(matchV2(vendor(true, 30, "San Diego", "Sacramento"), davis).primeEligible, true);
  assert.equal(matchV2(vendor(true, 5, "San Diego", "Sacramento"), davis).primeEligible, false);

  // No limit, and somewhere we can't place: not ruled out.
  assert.equal(matchV2(vendor(false, null, "San Diego"), sacramento).subEligible, true);
  const unclear = makeRfp({ location: "Jefferson Street", agency: "Department of General Services" });
  assert.equal(matchV2(vendor(true, 30, "San Diego"), unclear).subEligible, true);
});

test("no prior work with an agency counts against it, but less history never beats more", () => {
  const rel = (role: string, strength: number) =>
    [{ agencyCanonical: "caltrans", agencyDisplay: "Caltrans", role, strength }] as FullProfile["agencyRelationships"];
  const elsewhere = [{ agencyCanonical: "lausd", agencyDisplay: "LAUSD", role: "prime", strength: 5 }] as FullProfile["agencyRelationships"];
  const agency = (agencyRelationships: FullProfile["agencyRelationships"]) =>
    matchV2(makeProfile({ agencyRelationships }), makeRfp()).breakdown.find((b) => b.category === "Agency")!;
  assert.equal(agency(elsewhere).score, 0);
  assert.equal(agency(elsewhere).status, "missing");
  assert.ok(agency(rel("sub", 1)).score! > 0);
  // Nothing listed is unknown, not a negative.
  assert.equal(agency([]).score, null);
});

test("past gov experience gate fires only when required", () => {
  const profile = makeProfile({ govExperience: ["none"] });
  const noGate = matchV2(profile, makeRfp({ requiresPastGovExp: null }));
  assert.equal(noGate.primeEligible, true);

  const withGate = matchV2(profile, makeRfp({ requiresPastGovExp: true }));
  assert.equal(withGate.primeEligible, false);
});

test("scope band — in-range RFP scores strong", () => {
  const result = matchV2(makeProfile(), makeRfp({ estimatedValueUsd: 1_000_000 }));
  const scope = result.breakdown.find((b) => b.category === "Scope")!;
  assert.equal(scope.status, "strong");
});

test("scope band — RFP far below minimum scores weak", () => {
  const result = matchV2(makeProfile(), makeRfp({ estimatedValueUsd: 5_000 }));
  const scope = result.breakdown.find((b) => b.category === "Scope")!;
  assert.equal(scope.status, "weak");
});

test("scope band — no maximum means no job is too big", () => {
  const noMax = makeProfile({ scopeMaxUsd: null });
  const scope = (value: number) =>
    matchV2(noMax, makeRfp({ estimatedValueUsd: value })).breakdown.find((b) => b.category === "Scope")!.score;
  assert.equal(scope(1_000_000), 1);
  assert.equal(scope(900_000_000), 1);
});

test("scope is neutral when RFP value is unknown", () => {
  const result = matchV2(makeProfile(), makeRfp({ estimatedValueUsd: null }));
  const scope = result.breakdown.find((b) => b.category === "Scope")!;
  assert.equal(scope.status, "neutral");
  assert.equal(scope.score, null);
});

test("incumbent_vendor flips state to 'likely' and trims win probability", () => {
  const result = matchV2(
    makeProfile(),
    makeRfp({ incumbentVendor: "Existing Vendor Inc.", estimatedValueUsd: 750_000 }),
  );
  assert.equal(result.incumbent.state, "likely");
  assert.equal(result.incumbent.namedVendor, "Existing Vendor Inc.");
  // Win probability must be strictly lower than score when incumbent likely.
  assert.ok(result.winProbability < result.score);
});

test("no incumbent signal yields 'unknown' state with no multiplier", () => {
  const result = matchV2(makeProfile(), makeRfp({ incumbentVendor: null }));
  assert.equal(result.incumbent.state, "unknown");
  assert.equal(result.winProbability, result.score);
});

test("data_quality coverage classification", () => {
  const full = matchV2(
    makeProfile(),
    makeRfp({
      deliverables: ["A", "B"],
      prospectiveBidderCount: 5,
    }),
  );
  assert.equal(full.dataQuality.coverage, "full");

  const requirementsOnly = matchV2(
    makeProfile(),
    makeRfp({
      deliverables: ["A"],
      prospectiveBidderCount: null,
    }),
  );
  assert.equal(requirementsOnly.dataQuality.coverage, "requirements_only");

  const marketOnly = matchV2(
    makeProfile(),
    makeRfp({
      deliverables: null,
      prospectiveBidderCount: 5,
    }),
  );
  assert.equal(marketOnly.dataQuality.coverage, "market_intel_only");

  const thin = matchV2(
    makeProfile(),
    makeRfp({ deliverables: null, prospectiveBidderCount: null }),
  );
  assert.equal(thin.dataQuality.coverage, "thin");
});

test("failed prime routes to sub track if NAICS capability match exists", () => {
  // Profile holds the RFP's exact NAICS (237310 Highway/Street/Bridge),
  // satisfying the NAICS gate. Prime still fails because the required
  // license isn't held — but sub-track capability fires at sim=1.0
  // (exact code match), so the user surfaces as sub-eligible.
  const profile = makeProfile({
    naicsCodes: ["237310"],
    licenses: [],
  });
  const rfp = makeRfp({
    licensesRequired: ["A"],
    naicsCodes: ["237310"],
    title: "Concrete flatwork project",
  });
  const result = matchV2(profile, rfp);
  assert.equal(result.primeEligible, false);
  assert.equal(result.subEligible, true);
  assert.ok(result.subTrack.score > 0);
});

test("tier 'not_eligible' when prime gates fail and sub track is empty", () => {
  const profile = makeProfile({ specialties: [], licenses: [] });
  const rfp = makeRfp({ licensesRequired: ["A"] });
  const result = matchV2(profile, rfp);
  assert.equal(result.tier, "not_eligible");
});

test("NAICS gate blocks prime when profile NAICS don't substitute for RFP primary", () => {
  // Profile is a tile contractor (238340) — totally different trade from
  // the RFP's primary NAICS (237310 Highway/Street/Bridge). Matrix gives
  // similarity < 0.5, so the prime gate fires.
  const profile = makeProfile({ naicsCodes: ["238340"] });
  const rfp = makeRfp({ naicsCodes: ["237310"] });
  const result = matchV2(profile, rfp);
  assert.equal(result.primeEligible, false);
  assert.ok(
    result.gateFailures.some((f) => f.toLowerCase().includes("capability")),
    "expected a capability gate failure",
  );
});

test("NAICS gate is unknown-as-pass when either side lacks codes", () => {
  // RFP has no NAICS → gate can't evaluate → must NOT fire.
  const noRfpCodes = matchV2(
    makeProfile({ naicsCodes: ["999999"] }),
    makeRfp({ naicsCodes: null }),
  );
  assert.equal(noRfpCodes.primeEligible, true);

  // Profile has no NAICS → gate can't evaluate → must NOT fire (don't
  // lock out users who haven't picked NAICS yet).
  const noProfileCodes = matchV2(
    makeProfile({ naicsCodes: null }),
    makeRfp({ naicsCodes: ["237310"] }),
  );
  assert.equal(noProfileCodes.primeEligible, true);
});

test("Capability matches via matrix substitute (not just exact code)", () => {
  // 541511 (Custom Programming) ↔ 541512 (Systems Design) is a curated
  // substitute pair with weight ~0.9. A vendor at 541511 should pass the
  // gate AND score strong on an RFP at 541512, even though codes differ.
  const profile = makeProfile({ naicsCodes: ["541511"] });
  const rfp = makeRfp({ naicsCodes: ["541512"] });
  const result = matchV2(profile, rfp);
  assert.equal(result.primeEligible, true);
  const cap = result.breakdown.find((b) => b.category === "Capability")!;
  assert.ok(
    cap.status === "strong" || cap.status === "partial",
    `expected capability status to be strong/partial via substitute, got ${cap.status}`,
  );
});

// Vectors around the real averages: `amount` of a shared direction sets how
// close two of them are once centered.
function vector(side: "vendorTerm" | "rfp", axis: number, amount = 1): number[] {
  return means[side].map((m, i) => m + (i === axis ? amount : 0) + (i === 1000 ? 1 - amount : 0));
}
const named = (value: string, embedding: number[] | null) => ({ value, embedding }) as FullProfile["specialties"][number];
const specialtyRow = (profile: FullProfile, rfp: RfpCacheRow) =>
  matchV2(profile, rfp).breakdown.find((b) => b.category === "Specialty")!;

test("Specialty scores the work, not the NAICS code", () => {
  const levees = makeProfile({
    naicsCodes: ["237990"],
    specialties: [named("Levee repair", vector("vendorTerm", 1))],
  });
  // Same code, different work.
  const levee = makeRfp({ naicsCodes: ["237990"], embedding: vector("rfp", 1) });
  const marina = makeRfp({ naicsCodes: ["237990"], embedding: vector("rfp", 2) });
  assert.equal(specialtyRow(levees, levee).status, "strong");
  assert.equal(specialtyRow(levees, levee).profileClaim, "Levee repair");
  assert.equal(specialtyRow(levees, marina).status, "missing");
  assert.ok(matchV2(levees, levee).score > matchV2(levees, marina).score);
});

test("Specialty counts bread-and-butter work more than other capabilities", () => {
  const profile = makeProfile({
    specialties: [named("Concrete foundations", vector("vendorTerm", 1))],
    capabilities: [named("Equipment rental", vector("vendorTerm", 2))] as FullProfile["capabilities"],
  });
  const core = specialtyRow(profile, makeRfp({ embedding: vector("rfp", 1) }));
  const other = specialtyRow(profile, makeRfp({ embedding: vector("rfp", 2) }));
  assert.equal(core.status, "strong");
  assert.equal(core.profileClaim, "Concrete foundations");
  assert.equal(other.status, "partial");
  assert.match(other.detail, /one of your capabilities.*specialties, which count more/);
  // Someone who only listed capabilities isn't marked down for it.
  const capsOnly = { ...profile, specialties: [] };
  assert.equal(specialtyRow(capsOnly, makeRfp({ embedding: vector("rfp", 2) })).status, "strong");
});

test("Specialty uses the closest term, so naming more work never hurts", () => {
  const rfp = makeRfp({ embedding: vector("rfp", 1) });
  const one = makeProfile({ specialties: [named("Levee repair", vector("vendorTerm", 1))] });
  const more = { ...one, capabilities: [named("Catering", vector("vendorTerm", 2))] as FullProfile["capabilities"] };
  assert.equal(specialtyRow(more, rfp).score, specialtyRow(one, rfp).score);
});

test("Specialty is unknown without terms or embeddings", () => {
  const withTerm = makeProfile({ specialties: [named("Levee repair", vector("vendorTerm", 1))] });
  assert.equal(specialtyRow(makeProfile(), makeRfp({ embedding: vector("rfp", 1) })).score, null);
  assert.equal(specialtyRow(withTerm, makeRfp({ embedding: null })).score, null);
  const notEmbedded = makeProfile({ specialties: [named("Levee repair", null)] });
  assert.equal(specialtyRow(notEmbedded, makeRfp({ embedding: vector("rfp", 1) })).score, null);
});

test("similar wording alone doesn't make a vendor sub-eligible", () => {
  const profile = makeProfile({ specialties: [named("Levee repair", vector("vendorTerm", 1))] });
  const m = matchV2(profile, makeRfp({ licensesRequired: ["A"], embedding: vector("rfp", 1) }));
  assert.equal(m.subEligible, false);
});

test("being open to any complexity or duration isn't scored", () => {
  const rfp = makeRfp({ description: "Term of 4 months." });
  const row = (profile: FullProfile, category: string) =>
    matchV2(profile, rfp).breakdown.find((b) => b.category === category)!;
  for (const complexityPref of ["any", "any_with_subs"]) {
    assert.equal(row(makeProfile({ complexityPref }), "Complexity").score, null);
  }
  for (const durationPref of ["any", "retention_ok"]) {
    assert.equal(row(makeProfile({ durationPref }), "Duration").score, null);
  }
  assert.equal(row(makeProfile({ complexityPref: "simple_only" }), "Complexity").score, 0.1);
  assert.equal(row(makeProfile({ durationPref: "short" }), "Duration").score, 1);
});

test("credentials that thin out the competition add to the score", () => {
  const bonus = (held: Partial<FullProfile>, asks: Partial<RfpCacheRow>) =>
    matchV2(makeProfile(held), makeRfp(asks)).softBonus!;
  const sb = { certifications: [cert("sb")] };
  assert.equal(bonus(sb, { setAsideLockout: ["Total Small Business Set-Aside (FAR 19.5)"] }), 0.05);
  assert.equal(bonus(sb, { setAsideLockout: ["Partial Small Business Set-Aside (FAR 19.5)"] }), 0.05);
  assert.equal(bonus({}, { setAsideLockout: ["Partial Small Business Set-Aside (FAR 19.5)"] }), 0);
  assert.equal(bonus(sb, { setAsideLockout: ["DVBE"] }), 0);
  assert.equal(bonus(sb, { setAsideLockout: ["Coastal vendors"] }), 0);
  assert.equal(bonus(sb, {}), 0);

  const licenses = [license("A"), license("C-12")];
  assert.equal(bonus({ licenses }, { licensesRequired: ["C-12"] }), 0.03);
  assert.equal(bonus({ licenses }, { licensesRequired: ["A"] }), 0);
  assert.equal(bonus({ licenses }, { licensesRequired: ["A or C-12"] }), 0);
  assert.equal(bonus({}, { licensesRequired: ["C-12"] }), 0);

  const m = matchV2(makeProfile(sb), makeRfp({ setAsideLockout: ["Small Business"] }));
  assert.equal(m.score, matchV2(makeProfile(sb), makeRfp()).score + 5);
  assert.equal(m.advantages!.length, 1);
});

test("Capability citation includes RFP phrase and matched profile NAICS", () => {
  // Capability now owns the scope-match signal — its citation should name
  // both the RFP's primary NAICS (with title) and the vendor's matched code.
  const profile = makeProfile({ naicsCodes: ["237310"] });
  const rfp = makeRfp({ naicsCodes: ["237310"] });
  const result = matchV2(profile, rfp);
  const cap = result.breakdown.find((b) => b.category === "Capability")!;
  assert.ok(cap.profileClaim, "capability citation missing profile claim");
  assert.equal(cap.profileClaim, "237310");
  assert.ok(cap.rfpPhrase && cap.rfpPhrase.includes("237310"), "capability citation missing RFP phrase");
});

// ---------------------------------------------------------------------------
// Learning log (docs/Matching-Finetuning.md § 3)
// ---------------------------------------------------------------------------

test("weights version is bumped whenever the weights change", () => {
  // If this fails, you changed WEIGHTS: bump WEIGHTS_VERSION, then update both here.
  assert.deepEqual(
    { version: WEIGHTS_VERSION, weights: WEIGHTS },
    {
      version: "hand-tuned-2",
      weights: {
        capability: 0.35,
        specialty: 0.2,
        scope: 0.15,
        complexity: 0.05,
        agency: 0.1,
        location: 0.1,
        duration: 0.05,
      },
    },
  );
});

test("impression features and weights reproduce the displayed score", () => {
  const m = matchV2(makeProfile({ naicsCodes: ["237310"] }), makeRfp());
  assert.equal(m.primeEligible, true);
  const f = impressionFeatures(m);
  const byCategory: Record<string, number | null> = {
    capability: f.scoreCapability,
    specialty: f.scoreSpecialty,
    scope: f.scoreScope,
    complexity: f.scoreComplexity,
    agency: f.scoreAgency,
    location: f.scoreLocation,
    duration: f.scoreDuration,
  };
  let sum = 0;
  let total = 0;
  for (const [category, score] of Object.entries(byCategory)) {
    if (score == null) continue;
    sum += score * WEIGHTS[category];
    total += WEIGHTS[category];
  }
  assert.ok(total > 0);
  assert.equal(Math.round(Math.min(1, sum / Math.max(total, MIN_KNOWN_WEIGHT) + f.softBonus) * 100), f.scoreTotal);
});

// ---------------------------------------------------------------------------
// Capability cap and thin data
// ---------------------------------------------------------------------------

test("working in the RFP's primary industry scores Capability 100", () => {
  const capability = (rfpCodes: string[]) =>
    matchV2(makeProfile({ naicsCodes: ["237990"] }), makeRfp({ naicsCodes: rfpCodes })).breakdown.find(
      (b) => b.category === "Capability",
    )!;
  // Alone, and with a secondary trade the vendor doesn't cover.
  for (const codes of [["237990"], ["237990", "541511"]]) {
    assert.equal(capability(codes).score, 1, codes.join());
    assert.equal(capability(codes).status, "strong", codes.join());
  }
});

test("one known category can't carry a match", () => {
  const nothingKnown = { naicsCodes: null, estimatedValueUsd: null, description: null, location: null };
  const complexityOnly = matchV2(
    makeProfile({ complexityPref: "simple_only" }),
    makeRfp({ ...nothingKnown, deliverables: ["Report"] }),
  );
  assert.deepEqual(complexityOnly.breakdown.filter((b) => b.score !== null).map((b) => b.category), ["Complexity"]);
  assert.equal(complexityOnly.score, 10);
  assert.equal(complexityOnly.tier, "minimal");
  assert.equal(isThinlyScored(complexityOnly.breakdown), true);

  // A blocked prime bid falls back to the sub score, which has the same floor.
  const blocked = matchV2(
    makeProfile({ workAreas: [{ kind: "city", name: "San Jose", isHard: false }] as FullProfile["workAreas"] }),
    makeRfp({ ...nothingKnown, location: "San Jose, CA", licensesRequired: ["A"] }),
  );
  assert.equal(blocked.score, 0);
  assert.equal(blocked.subTrack.score, 50);
});

test("knowing the industry and the work match is enough for a full score", () => {
  const m = matchV2(
    makeProfile({ naicsCodes: ["237990"], specialties: [named("Levee repair", vector("vendorTerm", 1))] }),
    makeRfp({ naicsCodes: ["237990"], embedding: vector("rfp", 1), estimatedValueUsd: null, description: null, location: null }),
  );
  assert.equal(m.score, 100);
  assert.equal(isThinlyScored(m.breakdown), false);
});

test("impression features keep unknown categories null", () => {
  const f = impressionFeatures(matchV2(makeProfile(), makeRfp({ estimatedValueUsd: null })));
  assert.equal(f.scoreScope, null);
});

test("result key changes when features change under the same total", () => {
  const m = matchV2(makeProfile({ naicsCodes: ["237310"] }), makeRfp());
  const key = matchResultKey(m);
  // Cached results come back through jsonb, so the key must survive that.
  assert.equal(matchResultKey(JSON.parse(JSON.stringify(m))), key);
  assert.notEqual(matchResultKey({ ...m, subTrack: { ...m.subTrack, score: m.subTrack.score - 1 } }), key);
  const breakdown = m.breakdown.map((b) => (b.category === "Capability" ? { ...b, score: 0.01 } : b));
  assert.notEqual(matchResultKey({ ...m, breakdown }), key);
});

test("parseImpressionBody drops bad items and rejects bad envelopes", () => {
  const ok = { rfpId: "a", resultKey: "k", position: 1 };
  assert.deepEqual(
    parseImpressionBody(
      { surface: "matches", items: [ok, ok, { rfpId: "b", resultKey: 80, position: 2 }, { rfpId: "c", resultKey: "k", position: 0 }, null] },
      50,
    ),
    { surface: "matches", visitId: null, items: [{ ...ok, exploration: false }] },
  );
  const visitId = "3f2b8c1e-0a4d-4f6b-9c7e-1d2a3b4c5d6e";
  const explored = parseImpressionBody({ surface: "matches", visitId, items: [{ ...ok, exploration: true }] }, 50);
  assert.equal(explored?.visitId, visitId);
  assert.equal(explored?.items[0].exploration, true);
  assert.equal(parseImpressionBody({ surface: "matches", visitId: "nope", items: [ok] }, 50)?.visitId, null);
  assert.deepEqual(parseImpressionBody({ surface: "detail", items: [{ rfpId: "a", resultKey: "k" }] }, 50)?.items, [
    { rfpId: "a", resultKey: "k", position: null, exploration: false },
  ]);
  assert.equal(parseImpressionBody({ surface: "email", items: [] }, 50), null);
  assert.equal(parseImpressionBody({ surface: "matches", items: [ok, ok] }, 1), null);
  assert.equal(parseImpressionBody(null, 50), null);
});

test("reason edits and undos revise the previous outcome; new votes don't", () => {
  assert.equal(isRevision("thumbs_down", "thumbs_down"), true);
  assert.equal(isRevision("thumbs_down", "feedback_removed"), true);
  assert.equal(isRevision("saved", "status_cleared"), true);
  assert.equal(isRevision("thumbs_down", "thumbs_up"), false);
  assert.equal(isRevision("feedback_removed", "thumbs_down"), false);
  assert.equal(isRevision("saved", "applied"), false);
});

test("outcomeForStatus maps pipeline statuses to labels", () => {
  assert.equal(outcomeForStatus("bid_submitted"), "applied");
  assert.equal(outcomeForStatus("no_bid"), "no_bid");
  assert.equal(outcomeForStatus(null), "status_cleared");
});

// ---------------------------------------------------------------------------
// Certification gate against PDF-extracted wording
// ---------------------------------------------------------------------------

test("a DIR license satisfies a DIR registration requirement", () => {
  for (const wording of ["DIR Registration", "DIR Public Works Contractor Registration"]) {
    const rfp = makeRfp({ certificationsRequired: [wording] });
    assert.equal(matchV2(makeProfile({ licenses: [license("DIR")] }), rfp).primeEligible, true);
    assert.equal(matchV2(makeProfile(), rfp).primeEligible, false);
  }
});

test("forms signed with the bid are not missing certifications", () => {
  const rfp = makeRfp({
    certificationsRequired: [
      "Federal Lobbying Certification (44 C.F.R. Part 18)",
      "Debarment and Suspension Certification",
      "Non-Collusion Affidavit",
    ],
  });
  assert.equal(matchV2(makeProfile(), rfp).primeEligible, true);
});

test("spelled-out certifications match the ones the vendor holds", () => {
  const cases: [string, string][] = [
    ["DBE (Disadvantaged Business Enterprise)", "dbe"],
    ["Small and Micro Business Certification (State of California)", "sb"],
    ["8(a)", "8a"],
  ];
  for (const [wording, id] of cases) {
    const rfp = makeRfp({ certificationsRequired: [wording] });
    assert.equal(matchV2(makeProfile({ certifications: [cert(id)] }), rfp).primeEligible, true, wording);
    assert.equal(matchV2(makeProfile(), rfp).primeEligible, false, wording);
  }
});

test("SAM.gov set-aside labels accept the vendors they're meant for", () => {
  // [label, certifications that qualify, ones that don't]
  const cases: [string, string[], string[]][] = [
    ["Total Small Business Set-Aside (FAR 19.5)", ["sb", "wosb"], ["mbe"]],
    ["8(a) Set-Aside (FAR 19.8)", ["8a"], ["sb"]],
    ["8(a) Sole Source", ["8a"], ["sb"]],
    ["Historically Underutilized Business (HUBZone) Set-Aside (FAR 19.13)", ["hubzone"], ["sb"]],
    ["Service-Disabled Veteran-Owned Small Business (SDVOSB) Set-Aside (FAR 19.14)", ["sdvosb"], ["sb"]],
    ["Women-Owned Small Business (WOSB) Program Set-Aside (FAR 19.15)", ["wosb"], ["sb"]],
    ["Economically Disadvantaged WOSB (EDWOSB) Program Set-Aside (FAR 19.15)", [], ["wosb"]],
  ];
  for (const [label, qualify, dont] of cases) {
    const rfp = makeRfp({ setAsideLockout: [label] });
    const eligible = (id: string) =>
      matchV2(makeProfile({ certifications: [cert(id)] }), rfp).primeEligible;
    for (const id of qualify) assert.equal(eligible(id), true, `${id} should qualify: ${label}`);
    for (const id of dont) assert.equal(eligible(id), false, `${id} should not qualify: ${label}`);
  }
});

test("a partial set-aside leaves the rest open to anyone", () => {
  const rfp = makeRfp({ setAsideLockout: ["Partial Small Business Set-Aside (FAR 19.5)"] });
  assert.equal(matchV2(makeProfile(), rfp).primeEligible, true);
});

// ---------------------------------------------------------------------------
// License gate
// ---------------------------------------------------------------------------

test("license gate: either class satisfies an either/or requirement; PE holders pass", () => {
  const holding = (licenseClass: string) => makeProfile({ licenses: [license(licenseClass)] });
  const eitherOr = makeRfp({ licensesRequired: ["A or C-12"] });
  assert.equal(matchV2(holding("A"), eitherOr).primeEligible, true);
  assert.equal(matchV2(holding("C-12"), eitherOr).primeEligible, true);
  assert.equal(matchV2(holding("C-20"), eitherOr).primeEligible, false);
  assert.equal(matchV2(holding("PE"), makeRfp({ licensesRequired: ["PE"] })).primeEligible, true);
});

// ---------------------------------------------------------------------------
// Requirements we can't interpret
// ---------------------------------------------------------------------------

test("an unrecognized requirement is flagged without blocking prime", () => {
  const m = matchV2(makeProfile(), makeRfp({ certificationsRequired: ["Live Scan", "ISO 9001"] }));
  assert.deepEqual(m.requirementsToCheck, ["Live Scan"]);
  assert.deepEqual(m.gateFailures, ["Missing certification(s): ISO 9001"]);

  const onlyUnknown = matchV2(makeProfile(), makeRfp({ setAsideLockout: ["Coastal vendors"] }));
  assert.equal(onlyUnknown.primeEligible, true);
  assert.deepEqual(onlyUnknown.requirementsToCheck, ["Coastal vendors"]);

  const mixed = matchV2(makeProfile(), makeRfp({ setAsideLockout: ["DVBE", "Coastal vendors"] }));
  assert.equal(mixed.primeEligible, true);
  assert.deepEqual(mixed.requirementsToCheck, ["DVBE", "Coastal vendors"]);
});

test("license wording kept only in raw still gates and flags", () => {
  const rfp = makeRfp({
    licensesRequired: null,
    raw: { licenses_required: ["CSLB A License (General Engineering)", "Architect License"] },
  });
  const without = matchV2(makeProfile(), rfp);
  assert.deepEqual(without.gateFailures, ["Missing license class: A"]);
  assert.deepEqual(without.requirementsToCheck, ["Architect License"]);
  assert.equal(matchV2(makeProfile({ licenses: [license("A")] }), rfp).primeEligible, true);
});

// ---------------------------------------------------------------------------
// Locations we can't place
// ---------------------------------------------------------------------------

test("an unplaceable location isn't scored and isn't ruled out by a travel limit", () => {
  const area = { kind: "city", name: "San Jose", isHard: true, radiusMiles: null };
  const profile = makeProfile({ workAreas: [area] as FullProfile["workAreas"] });
  const at = (location: string, agency: string) => {
    const m = matchV2(profile, makeRfp({ location, agency }));
    return { m, score: m.breakdown.find((b) => b.category === "Location")!.score };
  };
  const streets = "Jefferson Street and Rubicon Street";

  const unknown = at(streets, "Department of General Services");
  assert.equal(unknown.score, null);
  assert.equal(unknown.m.primeEligible, true);
  assert.deepEqual(unknown.m.requirementsToCheck, [`Work location: ${streets}`]);

  assert.equal(at(streets, "City of San Jose").score, 1);
  const elsewhere = at(streets, "City of San Diego");
  assert.equal(elsewhere.score, 0);
  assert.equal(elsewhere.m.primeEligible, false);
});

test("certifications typed in by name count for set-asides", () => {
  // IDs exactly as the onboarding form slugs them.
  const edwosb = makeRfp({ setAsideLockout: ["Economically Disadvantaged WOSB (EDWOSB) Program Set-Aside"] });
  const vosb = makeRfp({ setAsideLockout: ["Veteran-Owned Small Business Set-Aside"] });
  const eligible = (id: string, rfp: RfpCacheRow) =>
    matchV2(makeProfile({ certifications: [cert(id)] }), rfp).primeEligible;
  assert.equal(eligible("economically_disadvantaged_women_owned_small_business", edwosb), true);
  assert.equal(eligible("economically_disadvantaged_wosb", edwosb), true);
  assert.equal(eligible("women_owned_small_business", edwosb), false);
  assert.equal(eligible("veteran_owned_small_business", vosb), true);
  assert.equal(eligible("service_disabled_veteran_owned_small_business", vosb), true);
});

test("a NAICS code outside the catalog doesn't rule vendors out", () => {
  const profile = makeProfile({ naicsCodes: ["238210"] });
  assert.equal(matchV2(profile, makeRfp({ naicsCodes: ["999999"] })).primeEligible, true);
  assert.equal(matchV2(profile, makeRfp({ naicsCodes: ["999999", "238210"] })).primeEligible, true);
  assert.equal(matchV2(profile, makeRfp({ naicsCodes: ["999999", "561720"] })).primeEligible, false);
});

test("certifications picked from the list match spelled-out requirements", () => {
  const eligible = (id: string, required: string) =>
    matchV2(makeProfile({ certifications: [cert(id)] }), makeRfp({ certificationsRequired: [required] })).primeEligible;
  assert.equal(eligible("edwosb", "Economically Disadvantaged Women-Owned Small Business"), true);
  assert.equal(eligible("vosb", "Veteran-Owned Small Business"), true);
  assert.equal(eligible("sdvosb", "Service-Disabled Veteran-Owned Small Business"), true);
  assert.equal(eligible("wosb", "Economically Disadvantaged Women-Owned Small Business"), false);
  assert.equal(eligible("sb", "Veteran-Owned Small Business"), false);
});

// ---------------------------------------------------------------------------
// Hard requirements list
// ---------------------------------------------------------------------------

test("hard requirements: each row has a status, in the RFP's wording", () => {
  const profile = makeProfile({ licenses: [license("C-20")], certifications: [cert("sb")], govExperience: ["none"] });
  const rfp = makeRfp({
    licensesRequired: ["C-20", "A"],
    certificationsRequired: ["DVBE", "Live Scan", "Lobbying certification"],
    setAsideLockout: ["Small Business"],
    requiresPastGovExp: true,
    raw: {
      licenses_required: ["C-20 HVAC Contractor License", "CSLB A License", "Architect License"],
      clearances_required: ["Secret"],
    },
  });
  assert.deepEqual(
    hardRequirements(profile, rfp).map((r) => [r.label, r.text, r.status]),
    [
      ["License", "C-20 HVAC Contractor License", "met"],
      ["License", "CSLB A License", "missing"],
      ["License", "Architect License", "unrecognized"],
      ["Certification", "DVBE", "missing"],
      ["Certification", "Live Scan", "unrecognized"],
      ["Set-aside", "Small Business", "met"],
      ["Clearance", "Secret", "unrecognized"],
      ["Experience", "Past government contracts", "missing"],
    ],
  );
});

test("hard requirements: a missing row appears exactly when prime is blocked", () => {
  const area = { kind: "city", name: "San Jose", isHard: true, radiusMiles: null };
  const profiles = [
    makeProfile(),
    makeProfile({ licenses: [license("C-12")], certifications: [cert("sb")], naicsCodes: ["238210"] }),
    makeProfile({ workAreas: [area] as FullProfile["workAreas"], govExperience: ["none"] }),
  ];
  const rfps = [
    makeRfp(),
    makeRfp({ licensesRequired: ["A or C-12"] }),
    makeRfp({ licensesRequired: ["A"], certificationsRequired: ["Class A license"] }),
    makeRfp({ licensesRequired: null, raw: { licenses_required: ["CSLB A License"] } }),
    makeRfp({ certificationsRequired: ["DVBE"] }),
    makeRfp({ setAsideLockout: ["Small Business"] }),
    makeRfp({ setAsideLockout: ["Partial Small Business Set-Aside"] }),
    makeRfp({ setAsideLockout: ["DVBE", "Coastal vendors"] }),
    makeRfp({ location: "San Diego, CA" }),
    makeRfp({ location: "Jefferson Street", agency: "Department of General Services" }),
    makeRfp({ requiresPastGovExp: true }),
    makeRfp({ naicsCodes: ["561720"] }),
  ];
  for (const profile of profiles) {
    for (const rfp of rfps) {
      const rows = hardRequirements(profile, rfp);
      const { primeEligible, gateFailures } = matchV2(profile, rfp);
      assert.equal(!rows.some((r) => r.status === "missing"), primeEligible, JSON.stringify({ rows, gateFailures }));
    }
  }
});

test("an A contractor isn't ruled out of paving by how the licenses are listed", () => {
  const blocked = (held: string[], licenses_required: string[]) => {
    const profile = makeProfile({ licenses: held.map(license) });
    const rfp = makeRfp({ licensesRequired: requiredLicenses({ licenses_required }), raw: { licenses_required } });
    const gate = matchV2(profile, rfp).gateFailures.some((g) => g.startsWith("Missing license"));
    const row = hardRequirements(profile, rfp).some((r) => r.label === "License" && r.status === "missing");
    assert.equal(gate, row, "the eligibility list agrees with the gate");
    return gate;
  };
  assert.equal(blocked(["A"], ["A", "C-12", "A or C-12"]), false);
  assert.equal(blocked(["C-12"], ["A", "C-12", "A or C-12"]), false);
  assert.equal(blocked(["A"], ["A", "C-12"]), false);
  assert.equal(blocked(["C-12"], ["A", "C-12"]), true);
  assert.equal(blocked(["A"], ["C-12"]), true); // C-12 named on its own
  assert.equal(blocked(["A"], ["A", "C-10"]), true);
  assert.equal(blocked(["C-8"], ["A", "C-12", "A or C-12"]), true);
  // Options met elsewhere don't stand in for an alternative the vendor misses.
  assert.equal(blocked(["B", "C-8"], ["A or B", "C-12 or C-8", "A or C-12"]), true);
  for (const held of ["A", "C-12"]) assert.equal(blocked([held], ["C-12 Earthwork and Paving or Class A"]), false);
  assert.equal(blocked(["A"], ["Class A or (C-8 and C-12)"]), false);
  assert.equal(blocked(["C-8", "C-12"], ["Class A or (C-8 and C-12)"]), false);
  assert.equal(blocked(["C-8"], ["Class A or (C-8 and C-12)"]), true);
  assert.equal(blocked(["C-8"], ["(Class A or C-8) and C-12"]), true);
  const pair = ["Class A or B, or (C-8 and C-12)"];
  for (const held of [["A"], ["B"], ["C-8", "C-12"]]) assert.equal(blocked(held, pair), false);
  for (const held of ["C-8", "C-12"]) assert.equal(blocked([held], pair), true);
  assert.equal(blocked(["A", "C-10"], ["(Class A or C-8)\nand (C-10 and C-20)"]), true);
  assert.equal(blocked(["C-10", "C-36", "C-38"], ["C-10 or C-20 and C-36 (plus C-38 and C-43)"]), true);
  assert.equal(blocked(["C-8"], ["C-12 Earthwork & Paving, C-8 Concrete, or Class A"]), false);
  assert.equal(blocked(["C-10"], ["(C-10 or C-20) and Flooring (C-15)"]), true);
  assert.equal(blocked(["C-8", "C-27"], ["C-8 or equivalent Class A license and C-27"]), false);
  assert.equal(blocked(["C-8", "C-27"], ["C-8/C-12 and (C-27 or C-36)"]), false);
  assert.equal(blocked(["B", "C-10"], ["Class B or equivalent with C-36 and C-10"]), true);
  assert.equal(blocked(["C-10"], ["C-8/C-12 license required; C-10 license required"]), true);
  assert.equal(blocked(["C-8", "C-27"], ["C-8/Class A (General Engineering) and C-27"]), false);
  assert.equal(blocked(["C-8", "C-10"], ["C-8/C-12 for paving, C-12 for grading, and C-10 for lighting"]), true);
  assert.equal(blocked(["C-8", "C-27"], ["C-8 or C-12 required. C-10 and one of the following: C-27; or C-36."]), true);
  assert.equal(blocked(["C-8", "C-27"], ["C-8 or Class A, General Engineering, and C-27"]), false);
  assert.equal(blocked(["C-8", "C-27"], ["C-8 or equivalent is acceptable\nC-10 and C-27 are also required."]), true);
  assert.equal(blocked(["C-8"], ["1. C-8; 2. C-12; or 3. C-27."]), false);
  const irrigation = ["(C-27 or C-36) for irrigation and C-27 for landscaping"];
  assert.equal(blocked(["C-36"], irrigation), true);
  assert.equal(blocked(["C-27"], irrigation), false);
  assert.equal(blocked(["A"], ["(A or C-12) and C-12"]), true);
});

test("a small business meets a requirement that also lists micro businesses", () => {
  const blocked = (certificationsRequired: string[]) =>
    matchV2(makeProfile({ certifications: [cert("sb")] }), makeRfp({ certificationsRequired }))
      .gateFailures.some((g) => g.startsWith("Missing certification"));
  assert.equal(blocked(["Small Business (SB)", "Micro Business"]), false);
  assert.equal(blocked(["Micro Business"]), true);
  assert.equal(blocked(["Small Business (SB)", "Micro Business (MB)", "DVBE"]), true);
});
