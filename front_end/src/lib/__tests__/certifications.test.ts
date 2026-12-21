// Run with: npx tsx --test src/lib/__tests__/certifications.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkCertification,
  checkSetAside,
  heldCertifications,
  parseCertifications,
} from "../certifications";
import { HARD_CERTIFICATIONS, SOFT_CERTIFICATIONS } from "../onboarding-data";

const CATALOG = [...HARD_CERTIFICATIONS, ...SOFT_CERTIFICATIONS];

test("every catalog entry parses to exactly itself", () => {
  for (const c of CATALOG) {
    assert.deepEqual(parseCertifications(c.displayName), [c.canonicalId], c.displayName);
  }
});

const cases: [string, string[]][] = [
  ["Women-Owned Business Enterprise (WBE)", ["wbe"]],
  ["Minority Business Enterprise (MBE)", ["mbe"]],
  ["Disabled Veteran Business Enterprise", ["dvbe"]],
  ["Service-Disabled Veteran-Owned Small Business", ["sdvosb"]],
  ["Small and Micro Business Certification (State of California)", ["sb", "mb"]],
  ["SB/MB", ["mb", "sb"]],
  ["DBE/MBE", ["dbe", "mbe"]],
  ["ISO/IEC 27001:2022", ["iso_27001"]],
  ["SOC 2 Type II", ["soc_2"]],
  ["OSHA 30-Hour", ["osha_30"]],
  ["CMMC Level 2", ["cmmc"]],
  // Must not be recognized.
  ["Live Scan", []],
  ["SB 854 compliance", []],
  ["LEED Silver", []],
  ["OSHA 10-Hour", []],
  ["Section 3.2 compliance", []],
];
for (const [text, expected] of cases) {
  test(`parses "${text}"`, () => assert.deepEqual(parseCertifications(text), expected));
}

const holding = (canonicalId: string, displayName = canonicalId, kind = "soft") =>
  heldCertifications({
    certifications: [{ canonicalId, displayName, kind }],
    licenses: [],
  } as unknown as Parameters<typeof heldCertifications>[0]);
const nothing = new Set<string>();

test("quality certifications saved as soft satisfy a requirement", () => {
  assert.equal(checkCertification("ISO 27001", holding("iso_27001")), "met");
  assert.equal(checkCertification("ISO 27001", nothing), "missing");
});

test("typed-in and extracted names count", () => {
  assert.equal(checkCertification("DVBE", holding("california_dvbe", "California DVBE")), "met");
  assert.equal(checkCertification("Green Business", holding("green_business", "Green Business")), "met");
});

test("narrower certifications satisfy broader ones, not the reverse", () => {
  assert.equal(checkCertification("Small Business", holding("mb")), "met");
  assert.equal(checkCertification("Microbusiness", holding("sb")), "missing");
  assert.equal(checkCertification("VOSB", holding("sdvosb")), "met");
  assert.equal(checkCertification("SDVOSB", holding("vosb")), "missing");
});

test("unknown requirements are unrecognized, not missing", () => {
  assert.equal(checkCertification("Live Scan", nothing), "unrecognized");
  assert.equal(checkSetAside("Preference for coastal vendors", nothing), "unrecognized");
});
