import test from "node:test";
import assert from "node:assert/strict";
import { eligibilityForPrompt, profileForPrompt, rfpForPrompt } from "../prompt-context";
import type { FullProfile } from "@/db/queries/profile";
import type { RfpCacheRow } from "@/db/schema";

const embedding = Array.from({ length: 1024 }, (_, i) => i / 1024);

const profile = {
  userId: "u1",
  companyName: "Acme",
  naicsCodes: ["237990"],
  specialties: Array.from({ length: 5 }, (_, i) => ({ value: `specialty ${i}`, embedding })),
  capabilities: [{ value: "grading", embedding }],
  licenses: [{ licenseClass: "A" }],
  certifications: [{ canonicalId: "sb", displayName: "Small Business (SB)", expiresOn: null }],
  workAreas: [],
  agencyRelationships: [],
} as unknown as FullProfile;

const rfp = {
  id: "r1",
  title: "Levee repair",
  naicsCodes: ["237990"],
  setAsideLockout: ["Total Small Business Set-Aside (FAR 19.5)"],
  certificationsRequired: ["DVBE"],
  embedding,
  raw: { attachment_rollup: { summary: "Repair the levee." } },
} as unknown as RfpCacheRow;

test("the vendor's certifications survive the prompt's length limit", () => {
  // The raw rows don't fit, which is how the SB certification went missing.
  assert.doesNotMatch(JSON.stringify(profile, null, 2).slice(0, 8000), /Small Business \(SB\)/);
  const sent = JSON.stringify(profileForPrompt(profile), null, 2);
  assert.ok(sent.length < 8000);
  assert.match(sent, /Small Business \(SB\)/);
  assert.doesNotMatch(sent, /embedding/);
});

test("the RFP's attachment summary survives too", () => {
  const sent = JSON.stringify(rfpForPrompt(rfp), null, 2).slice(0, 16000);
  assert.match(sent, /Repair the levee/);
  assert.doesNotMatch(sent, /embedding/);
});

test("an SB holder meets a state set-aside; a federal one still needs a size check", () => {
  const state = eligibilityForPrompt(profile, { ...rfp, sourceId: "caleprocure", setAsideLockout: ["Small Business"] });
  assert.match(state, /^- MET: Set-aside: Small Business$/m);
  assert.match(state, /^- NOT MET: Certification: DVBE/m);

  const federal = eligibilityForPrompt(profile, { ...rfp, sourceId: "sam_gov_ca" });
  assert.match(federal, /^- UNCONFIRMED: Set-aside: Total Small Business Set-Aside.*does have small business status.*SAM\.gov/m);

  // The SBA already checked an 8(a) firm's size.
  const certs = [{ canonicalId: "8a", displayName: "8(a)", expiresOn: null }] as FullProfile["certifications"];
  assert.match(eligibilityForPrompt({ ...profile, certifications: certs }, { ...rfp, sourceId: "sam_gov_ca" }), /^- MET: Set-aside/m);
});

test("an expired license isn't presented as current", () => {
  const now = new Date("2026-12-21T20:00:00Z");
  const c12 = { ...rfp, licensesRequired: ["C-12"] };
  const line = (...expiries: (string | null)[]) =>
    eligibilityForPrompt(
      { ...profile, licenses: expiries.map((expiresOn) => ({ licenseClass: "C-12", expiresOn })) as FullProfile["licenses"] },
      c12,
      now,
    ).match(/^- .*License: C-12.*$/m)![0];
  assert.match(line("2026-11-30"), /^- UNCONFIRMED: .*expiry date has passed/);
  assert.equal(line("2026-12-21"), "- MET: License: C-12"); // still good today
  assert.equal(line(null), "- MET: License: C-12");
  assert.equal(line("2026-11-30", "2027-11-30"), "- MET: License: C-12");
});
