// Run with: npx tsx --test src/lib/__tests__/license-classes.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLicenseClasses, requiredLicenses } from "../license-classes";

const cases: [string, string[]][] = [
  ["C-20 HVAC Contractor License", ["C-20"]],
  ["C 10 Electrical", ["C-10"]],
  ["C10", ["C-10"]],
  ["CSLB Class A General Contractor", ["A"]],
  ["Class B-2", ["B-2"]],
  ["B-2 Residential Remodeling Contractor License", ["B-2"]],
  ["A or C-12", ["A", "C-12"]],
  ["A or B", ["A", "B"]],
  ["B - General Building Contractor", ["B"]],
  ["Class A or B license", ["A", "B"]],
  ["Class A or C-12", ["A", "C-12"]],
  ["Class C-10 or B", ["C-10", "B"]],
  ["Professional Engineer (PE) License", ["PE"]],
  ["PE", ["PE"]],
  ["California CSLB A License (General Engineering)", ["A"]],
  ["CSLB A License", ["A"]],
  ['Class "A" License', ["A"]],
  ['"A" License', ["A"]],
  ["License Class: A", ["A"]],
  ["General Engineering Contractor (A)", ["A"]],
  ["A or B License", ["A", "B"]],
  ["Contractor's License B", ["B"]],
  ["A", ["A"]],
  // Must not be read as a contractor class.
  ["8(a)", []],
  ["SBA", []],
  ["California Small Business", []],
  ["A valid California Contractor License", []],
  ["Must hold a license", []],
  ["A license from the state", []],
  ["Possess a California contractor license", []],
  ["Class A CDL", []],
  ["Class B Commercial Driver's License", []],
  ["Architect License", []],
  ["C-99", []],
];

for (const [text, expected] of cases) {
  test(`parses "${text}"`, () => assert.deepEqual(parseLicenseClasses(text), expected));
}

test("requiredLicenses reads licenses_required", () => {
  assert.deepEqual(
    requiredLicenses({ licenses_required: ["C-20 HVAC Contractor License", "Class A"], certifications: ["8(a)"] }),
    ["C-20", "A"],
  );
});

test("requiredLicenses keeps either/or requirements as one entry", () => {
  assert.deepEqual(requiredLicenses({ licenses_required: ["Class A or C-12"] }), ["A or C-12"]);
});

test("an alternative replaces the classes it was split into", () => {
  assert.deepEqual(
    requiredLicenses({ licenses_required: ["Class A Contractor License", "Class C-12 Contractor License", "Class A or Class C-12 License"] }),
    ["A or C-12"],
  );
  assert.deepEqual(requiredLicenses({ licenses_required: ["A or C-12", "C-10"] }), ["A or C-12", "C-10"]);
});

test("an explicit requirement survives being an option elsewhere", () => {
  assert.deepEqual(
    requiredLicenses({ licenses_required: ["(C-27 or C-36) for irrigation and C-27 for landscaping"] }),
    ["C-27 or C-36", "C-27"],
  );
  assert.deepEqual(requiredLicenses({ licenses_required: ["A or C-12", "Class A and Class C-12"] }), ["A or C-12", "A", "C-12"]);
});

test("reads and/or wording between licenses, not inside their names", () => {
  const cases: [string, string[]][] = [
    ["C-12 Earthwork and Paving or Class A", ["C-12 or A"]],
    ["Class A or C-12 Earthwork and Paving", ["A or C-12"]],
    ["Class A or (C-8 and C-12)", ["A or C-8", "A or C-12"]],
    ["(C-8 and C-12) or Class A", ["C-8 or A", "C-12 or A"]],
    ["(Class A or C-8) and C-12", ["A or C-8", "C-12"]],
    ["(Class A or B) and C-36", ["A or B", "C-36"]],
    ["C-12 Earthwork and Paving and (C-10 or C-20)", ["C-12", "C-10 or C-20"]],
    ["Class A (or C-12)", ["A or C-12"]],
    ["Class A and/or C-12", ["A or C-12"]],
    ["Class A, Class B, or C-12", ["A or B or C-12"]],
    ["Valid license (Class A or C-12)", ["A or C-12"]],
    ["Class A or B, or (C-8 and C-12)", ["A or B or C-8", "A or B or C-12"]],
    ["(Class A or C-8)\nand (C-10\nand C-20)", ["A or C-8", "C-10", "C-20"]],
    ["C-10 or C-20 and C-36 (plus C-38 and C-43)", ["C-10 or C-20", "C-36", "C-38", "C-43"]],
    ["Class A (General Engineering) or C-12", ["A or C-12"]],
    ["Class A or equivalent and C-12", ["A", "C-12"]],
    ["Class A or C-8, C-10, and C-12", ["A or C-8", "C-10", "C-12"]],
    ["C-12 Earthwork & Paving, C-8 Concrete, or Class A", ["C-12 or C-8 or A"]],
    ["C-8 & C-12, or Class A", ["C-8", "C-12 or A"]],
    ["(C-10 or C-20) and Flooring (C-15)", ["C-10 or C-20", "C-15"]],
    ["C-15 Flooring and Floor Covering or Class B", ["C-15 or B"]],
    ["C-8 or equivalent Class A license and C-27", ["C-8 or A", "C-27"]],
    ["C-8/C-12 and (C-27 or C-36)", ["C-8 or C-12", "C-27 or C-36"]],
    ["C-8/C-12", ["C-8 or C-12"]],
    ["C-8 or Class A, General Engineering, and C-27", ["C-8 or A", "C-27"]],
    ["C-8 or equivalent is acceptable\nC-10 and C-27 are also required.", ["C-8", "C-10", "C-27"]],
    ["C-8 or equivalent\nC-10 license", ["C-8", "C-10"]],
    ["1. C-8; 2. C-12; or 3. C-27.", ["C-8 or C-12 or C-27"]],
    ["(1) C-8; (2) C-12; or (3) C-27", ["C-8 or C-12 or C-27"]],
    ["10. Class A or C-12. 11. C-27.", ["A or C-12", "C-27"]],
    ["C-8/C-12 for paving, C-12 for grading, and C-10 for lighting", ["C-8 or C-12", "C-12", "C-10"]],
    ["C-8 or C-12 required. C-10 and one of the following: C-27; or C-36.", ["C-8 or C-12", "C-10", "C-27 or C-36"]],
    ["C-8 or equivalent state-issued C-12 license and C-10", ["C-8 or C-12", "C-10"]],
    ["Class B or equivalent with C-36 and C-10", ["B", "C-36", "C-10"]],
    ["Class B or equivalent. C-36 or C-10 required", ["B", "C-36 or C-10"]],
    ["C-8/C-12 license required; C-10 license required", ["C-8 or C-12", "C-10"]],
    ["C-8 or C-12 license. C-10 license.", ["C-8 or C-12", "C-10"]],
    ["Class A; C-8; or C-12", ["A or C-8 or C-12"]],
    ["Lic. No. C-8 or No. C-12", ["C-8 or C-12"]],
    ["C-8/Class A (General Engineering) and C-27", ["C-8 or A", "C-27"]],
    ["Class B or a valid C-36", ["B or C-36"]],
    ["Class B and a C-36 license", ["B", "C-36"]],
    ["Class A or equivalent, C-10, and C-12", ["A", "C-10", "C-12"]],
    ["C-21 Building Moving/Demolition and (Class A or B)", ["C-21", "A or B"]],
    ["A or B license and C-36", ["A or B", "C-36"]],
  ];
  for (const [text, expected] of cases) assert.deepEqual(requiredLicenses({ licenses_required: [text] }), expected, text);
});

test("reads a mislabeled paving license, but not an elevator one", () => {
  assert.deepEqual(parseLicenseClasses("C-11 Asphalt Paving Contractor License"), ["C-12"]);
  assert.notDeepEqual(parseLicenseClasses("C-11 Elevator Contractor"), ["C-12"]);
});

test("requiredLicenses keeps mandatory licenses apart from alternatives", () => {
  assert.deepEqual(requiredLicenses({ licenses_required: ["(C-10 or C-20) and C-36"] }), ["C-10 or C-20", "C-36"]);
});

test("requiredLicenses falls back to certifications, but not for DIR", () => {
  assert.deepEqual(requiredLicenses({ certifications: ["CSLB Class B", "DIR Registration"] }), ["B"]);
  assert.equal(requiredLicenses({ certifications: ["DBE"] }), null);
});
