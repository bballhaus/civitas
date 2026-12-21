import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeCompletenessScore,
  completenessItems,
  missingCompletenessItems,
  type CompletenessInput,
} from "../profile-completeness";

const full: CompletenessInput = {
  companyName: "Acme Paving",
  scopeMinUsd: 50_000,
  scopeMaxUsd: 2_000_000,
  durationPref: "medium",
  complexityPref: "moderate",
  primeVsSub: ["prime"],
  govExperience: ["city"],
  naicsCodes: ["237310"],
  specialties: [{}],
  capabilities: [{}],
  licenses: [{}],
  certifications: [{}],
  workAreas: [{}],
  agencyRelationships: [{}],
};

const empty: CompletenessInput = {
  companyName: null,
  scopeMinUsd: null,
  scopeMaxUsd: null,
  durationPref: null,
  complexityPref: null,
  primeVsSub: null,
  govExperience: null,
  naicsCodes: null,
  specialties: [],
  capabilities: [],
  licenses: [],
  certifications: [],
  workAreas: [],
  agencyRelationships: [],
};

test("a full profile scores 100 with nothing missing", () => {
  assert.equal(computeCompletenessScore(full), 100);
  assert.deepEqual(missingCompletenessItems(full), []);
});

test("an empty profile scores 0 and every item is missing", () => {
  assert.equal(computeCompletenessScore(empty), 0);
  assert.equal(missingCompletenessItems(empty).length, completenessItems(empty).length);
});

test("item points add up to 100", () => {
  const total = completenessItems(empty).reduce((sum, i) => sum + i.points, 0);
  assert.ok(Math.abs(total - 100) < 1e-9);
});

test("missing items explain the whole gap in the score", () => {
  const p = { ...full, durationPref: null, primeVsSub: [], scopeMaxUsd: null };
  const missing = missingCompletenessItems(p);
  assert.deepEqual(
    missing.map((m) => m.key),
    ["scopeRange", "durationPref", "primeVsSub"],
  );
  const gap = missing.reduce((sum, m) => sum + m.points, 0);
  assert.equal(computeCompletenessScore(p), Math.round(100 - gap));
});

test("a whitespace-only company name counts as missing", () => {
  const missing = missingCompletenessItems({ ...full, companyName: "   " });
  assert.deepEqual(missing.map((m) => m.key), ["companyName"]);
  assert.equal(missing[0].section, "identity");
});
