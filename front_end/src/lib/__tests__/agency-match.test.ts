import { test } from "node:test";
import assert from "node:assert/strict";
import { isSameAgency } from "@/lib/agency-match";
import { COMMON_AGENCIES } from "@/lib/onboarding-data";

/** Onboarding agencies an RFP's agency counts as. */
const matches = (agency: string, sourceId = "caleprocure") =>
  COMMON_AGENCIES.filter((a) => isSameAgency({ agency, sourceId }, { agencyCanonical: a.canonical, agencyDisplay: a.display })).map((a) => a.canonical);

test("recognizes agencies however the portal writes them", () => {
  const cases: [string, string][] = [
    ["Department of Transportation", "caltrans"],
    ["Caltrans District 4", "caltrans"],
    ["Department of General Services", "dgs"],
    ["DGS - Statewide Procurement", "dgs"],
    ["Dept of Corrections & Rehab", "cdcr"],
    ["Dept of the CA Highway Patrol", "chp"],
    ["Department of Motor Vehicles", "dmv"],
    ["Dept of Parks & Recreation", "dpr"],
    ["Department of Fish & Wildlife", "dfw"],
    ["State Teachers' Retirement Sys", "calstrs"],
    ["State Water Resources Control", "swrcb"],
    ["State Air Resources Board", "carb"],
    ["Public Employees' Retirement", "calpers"],
    ["Resources Recycling & Recovery", "calrecycle"],
    ["State Dept Hlth Care Services", "dhcs"],
    ["UCLA", "uc"],
    ["CA State Lottery Commission", "lottery"],
    ["Alameda-Contra Costa Transit District (AC Transit)", "ac_transit"],
    ["UC Davis Medical Center", "uc"],
    ["University of California, Davis", "uc"],
    ["San Francisco Airport (Construction)", "sfo"],
    ["Santa Clara Valley Transportation Authority", "vta"],
    ["Solano County", "solano_county"],
    ["County of Alameda, CA", "alameda_county"],
    ["The City of Anaheim", "anaheim_city"],
  ];
  for (const [agency, canonical] of cases) assert.deepEqual(matches(agency), [canonical], agency);
});

test("doesn't confuse agencies with similar names", () => {
  for (const agency of [
    "Department of Rehabilitation",
    "Public Employment Relations Bd",
    // Names that contain a listed agency's name or initials.
    "Scotts Valley Water District",
    "Coachella Valley Water District",
    "East Orange County Water District",
    "City of Orange Cove",
    "ABC Unified School District",
    "Los Angeles County Treasurer and Tax Collector",
    "Smart Growth Agency",
    "Parks Department (Santa Clara)",
    "Los Angeles Department of Transportation",
    "Homeland Security, Department Of - Base Alameda",
    "State of California",
  ]) assert.deepEqual(matches(agency), [], agency);
  assert.deepEqual(matches("Orange County Transportation Authority, CA"), ["octa"]);
  assert.deepEqual(matches("Metropolitan Transportation Commission (MTC)"), ["mtc"]);
  assert.deepEqual(matches("City of Los Angeles - Transportation"), ["la_city"]);
  assert.deepEqual(matches("Valley Water"), ["valley_water", "scvwd"]);
  assert.deepEqual(matches("Santa Clara Valley Water District"), ["valley_water", "scvwd"]);
  assert.deepEqual(matches("City of Fresno"), ["fresno_city"]);
  assert.deepEqual(matches("County of Fresno"), ["fresno_county"]);
  assert.deepEqual(matches("California State University"), ["csu"]);
  assert.deepEqual(matches("University of California"), ["uc"]);
});

test("matches either part of a SAM.gov agency, and never a state one", () => {
  const worked = (agencyDisplay: string, agency: string) =>
    isSameAgency(
      { agency, sourceId: "sam_gov_ca" },
      { agencyCanonical: agencyDisplay.toLowerCase().replace(/[^a-z0-9]+/g, "_"), agencyDisplay },
    );
  assert.equal(worked("NAVFAC Southwest", "Dept Of Defense - Navfac Southwest"), true);
  assert.equal(worked("Department of Defense", "Dept Of Defense - Navfac Southwest"), true);
  assert.equal(worked("Department of Homeland Security", "Homeland Security, Department Of - Base Alameda"), true);
  assert.equal(worked("NAVFAC Southwest", "Dept Of Defense - Navfac Northwest"), false);
  const prisons = "Justice, Department Of - Bureau Of Prisons";
  assert.equal(worked("U.S. Department of Justice", prisons), true);
  assert.equal(worked("California Department of Justice", prisons), false);
  assert.equal(worked("CA Dept. of Justice", prisons), false);
  for (const name of ["Department of State", "State, Department Of", "US Department of State"]) {
    assert.equal(worked(name, "State, Department Of"), true, name);
  }
  assert.equal(worked("Department of State", prisons), false);
  for (const agency of ["Transportation, Department Of", "Justice, Department Of - Bureau Of Prisons"]) {
    assert.deepEqual(matches(agency, "sam_gov_ca"), [], agency);
  }
});
