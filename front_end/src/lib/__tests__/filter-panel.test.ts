import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyFilters,
  sortMatches,
  serializeFilters,
  parseFilters,
  type FilterableMatch,
} from "../../app/matches/FilterPanel";

const EMPTY = parseFilters(new URLSearchParams());

const futureDate = (daysFromNow: number) =>
  new Date(Date.now() + daysFromNow * 86_400_000).toISOString();

const SAMPLE: FilterableMatch[] = [
  {
    rfpId: "r1",
    title: "Solar Microgrid Engineering",
    agency: "City of San Jose",
    location: "San Jose, CA",
    deadline: futureDate(5),
    estimatedValueUsd: 500_000,
    sourceId: "caleprocure",
    capabilities: ["Solar", "Electrical"],
    naicsCodes: ["238210"],
    score: 88,
    subScore: 60,
    winProbability: 72,
    primeEligible: true,
    subEligible: true,
    incumbentState: "open_field",
    dataQuality: { coverage: "full" },
    saved: true,
  },
  {
    rfpId: "r2",
    title: "Highway Bridge Repaving",
    agency: "Caltrans District 4",
    location: "Oakland, CA",
    deadline: futureDate(45),
    estimatedValueUsd: 2_500_000,
    sourceId: "opengov",
    capabilities: ["Paving", "Bridge"],
    naicsCodes: ["237310"],
    score: 45,
    subScore: 84,
    winProbability: 50,
    primeEligible: false,
    subEligible: true,
    incumbentState: "likely",
    dataQuality: { coverage: "requirements_only" },
    saved: false,
  },
  {
    rfpId: "r3",
    title: "Municipal Fiber Network",
    agency: "City of Palo Alto",
    location: "Palo Alto, CA",
    deadline: futureDate(75),
    estimatedValueUsd: 1_200_000,
    sourceId: "caleprocure",
    capabilities: ["Fiber", "Networking"],
    naicsCodes: ["237130"],
    score: 79,
    subScore: 55,
    winProbability: 81,
    primeEligible: true,
    subEligible: false,
    incumbentState: "unknown",
    dataQuality: { coverage: "full" },
    saved: false,
  },
];

describe("matches FilterPanel logic", () => {
  it("filters by minDaysOut prep lead time", () => {
    const out = applyFilters(SAMPLE, { ...EMPTY, minDaysOut: 14 });
    assert.deepEqual(
      out.map((m) => m.rfpId),
      ["r3", "r2"],
    );
  });

  it("filters by 60-day dueWithinDays horizon", () => {
    const out = applyFilters(SAMPLE, { ...EMPTY, dueWithinDays: 60 });
    assert.deepEqual(
      out.map((m) => m.rfpId),
      ["r1", "r2"],
    );
  });

  it("supports agency blacklist (excludeAgencies)", () => {
    const out = applyFilters(SAMPLE, {
      ...EMPTY,
      excludeAgencies: ["Caltrans District 4"],
    });
    assert.deepEqual(
      out.map((m) => m.rfpId),
      ["r1", "r3"],
    );
  });

  it("filters savedOnly and eligibility=sub", () => {
    assert.deepEqual(
      applyFilters(SAMPLE, { ...EMPTY, savedOnly: true }).map((m) => m.rfpId),
      ["r1"],
    );
    assert.deepEqual(
      applyFilters(SAMPLE, { ...EMPTY, eligibility: "sub" }).map((m) => m.rfpId),
      ["r2", "r1"],
    );
  });

  it("sorts by subScore, winProb, deadline, and value", () => {
    assert.equal(sortMatches(SAMPLE, "subScore")[0].rfpId, "r2");
    assert.equal(sortMatches(SAMPLE, "winProb")[0].rfpId, "r3");
    assert.equal(sortMatches(SAMPLE, "deadline")[0].rfpId, "r1");
    assert.equal(sortMatches(SAMPLE, "value")[0].rfpId, "r2");
  });

  it("round-trips new filters through URL search params", () => {
    const f = {
      ...EMPTY,
      eligibility: "sub" as const,
      minDaysOut: 7,
      dueWithinDays: 90,
      savedOnly: true,
      sortBy: "deadline" as const,
      excludeAgencies: ["Caltrans District 4"],
    };
    const qs = serializeFilters(f);
    const parsed = parseFilters(new URLSearchParams(qs));
    assert.deepEqual(parsed, f);
  });

  it("preserves commas in locations and agencies across URL round-trip", () => {
    const f = {
      ...EMPTY,
      locations: ["San Jose, CA", "Palo Alto, CA"],
      agencies: ["Veterans Affairs, Department Of"],
    };
    const qs = serializeFilters(f);
    const parsed = parseFilters(new URLSearchParams(qs.toString()));
    assert.deepEqual(parsed.locations, ["San Jose, CA", "Palo Alto, CA"]);
    assert.deepEqual(parsed.agencies, ["Veterans Affairs, Department Of"]);
    const out = applyFilters(SAMPLE, { ...EMPTY, locations: parsed.locations });
    assert.deepEqual(
      out.map((m) => m.rfpId),
      ["r1", "r3"],
    );
  });

  it("remains backwards-compatible with legacy comma-joined multi-select URLs", () => {
    const legacy = new URLSearchParams(
      "agency=Caltrans,City+of+Pasadena&excludeAgency=Caltrans,Metro&cap=HVAC,Electrical&loc=San+Jose,+CA,Palo+Alto,+CA",
    );
    const parsed = parseFilters(legacy);
    assert.deepEqual(parsed.agencies, ["Caltrans", "City of Pasadena"]);
    assert.deepEqual(parsed.excludeAgencies, ["Caltrans", "Metro"]);
    assert.deepEqual(parsed.capabilities, ["HVAC", "Electrical"]);
    assert.deepEqual(parsed.locations, ["San Jose, CA", "Palo Alto, CA"]);
  });

  it("preserves a single selection containing a comma without following whitespace", () => {
    const f = {
      ...EMPTY,
      locations: ["San Jose,CA"],
      agencies: ["Dept,Div"],
    };
    const qs = serializeFilters(f);
    const parsed = parseFilters(new URLSearchParams(qs.toString()));
    assert.deepEqual(parsed.locations, ["San Jose,CA"]);
    assert.deepEqual(parsed.agencies, ["Dept,Div"]);
  });
});

describe("minimum score", () => {
  it("tests the sub score when sorting by it", () => {
    const row = { ...SAMPLE[0], score: 40, subScore: 80 };
    assert.equal(applyFilters([row], { ...EMPTY, minScore: 70 }).length, 0);
    assert.equal(applyFilters([row], { ...EMPTY, minScore: 70, sortBy: "subScore" }).length, 1);
  });
});
