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

test("an SB holder is told they meet a small business set-aside", () => {
  const text = eligibilityForPrompt(profile, rfp);
  assert.match(text, /^- MET: Set-aside: Total Small Business Set-Aside/m);
  assert.match(text, /^- NOT MET: Certification: DVBE/m);
});
