// What the bid plan and proposal prompts are told about the vendor and the RFP.
//
// Never stringify database rows into a prompt: each embedding is 1,024 numbers,
// so a single specialty used up the whole length limit and cut off everything
// after it, including licenses and certifications.

import { travelLimit } from "@/lib/geo-matching";
import type { FullProfile } from "@/db/queries/profile";
import type { RfpCacheRow } from "@/db/schema";
import { NAICS_MAP } from "@/data/filter-options";
import { heldCertifications, parseCertifications } from "@/lib/certifications";
import { hardRequirements } from "@/lib/matching-v2";

/** The profile without IDs, embeddings or bookkeeping; credentials come first. */
export function profileForPrompt(p: FullProfile) {
  return {
    companyName: p.companyName,
    certifications: p.certifications.map((c) => ({ name: c.displayName, expiresOn: c.expiresOn })),
    licenses: p.licenses.map((l) => ({
      class: l.licenseClass,
      number: l.licenseNumber,
      expiresOn: l.expiresOn,
    })),
    naicsCodes: (p.naicsCodes ?? []).map((c) => (NAICS_MAP[c] ? `${c} ${NAICS_MAP[c]}` : c)),
    workAreas: p.workAreas.map((w) => ({
      name: w.name,
      kind: w.kind,
    })),
    // Null means no limit. Otherwise they won't work farther than this outside those areas.
    maxMilesOutsideWorkAreas: travelLimit(p.workAreas)?.radiusMiles ?? null,
    govExperience: p.govExperience,
    agencyRelationships: p.agencyRelationships.map((a) => ({
      agency: a.agencyDisplay,
      role: a.role,
      contractCount: a.contractCount,
    })),
    yearFounded: p.yearFounded,
    employeeBand: p.employeeBand,
    website: p.website,
    contractSizeUsd: { min: p.scopeMinUsd, max: p.scopeMaxUsd },
    durationPref: p.durationPref,
    complexityPref: p.complexityPref,
    primeVsSub: p.primeVsSub,
    specialties: p.specialties.map((s) => s.value),
    capabilities: p.capabilities.map((c) => c.value),
  };
}

export function rfpForPrompt(rfp: RfpCacheRow): Record<string, unknown> {
  const rest: Partial<RfpCacheRow> = { ...rfp };
  delete rest.embedding;
  delete rest.naicsCritiquedAt;
  delete rest.refreshedAt;
  return rest;
}

const STATUS_WORD = { met: "MET", missing: "NOT MET", unrecognized: "UNCONFIRMED" } as const;

/** The profile without credentials whose saved expiry date has passed. */
function withoutExpired(profile: FullProfile, now: Date): FullProfile {
  const today = now.toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" }); // YYYY-MM-DD
  const current = (c: { expiresOn: string | null }) => !c.expiresOn || c.expiresOn >= today;
  return {
    ...profile,
    licenses: profile.licenses.filter(current),
    certifications: profile.certifications.filter(current),
  };
}

// Certified by the SBA, which checks size. A saved "Small Business (SB)" may be
// California's certification, which says nothing about federal size.
const SBA_CERTIFIED = ["8a", "hubzone", "wosb", "edwosb", "sdvosb"];

function needsFederalSizeCheck(profile: FullProfile, rfp: RfpCacheRow): boolean {
  const labels = rfp.setAsideLockout ?? [];
  const federal = rfp.sourceId?.startsWith("sam_gov") || labels.some((l) => /\bFAR\b/.test(l));
  if (!federal) return false;
  const held = heldCertifications(profile);
  return (
    !SBA_CERTIFIED.some((id) => held.has(id)) &&
    labels.some((l) => parseCertifications(l).join() === "sb")
  );
}

/**
 * The requirement checks the RFP page shows, plus what a written bid has to be
 * careful about: expired credentials and federal small business size.
 */
export function eligibilityForPrompt(profile: FullProfile, rfp: RfpCacheRow, now: Date = new Date()): string {
  const currentStatus = new Map(
    hardRequirements(withoutExpired(profile, now), rfp).map((r) => [`${r.label}:${r.text}`, r.status]),
  );
  const rows = hardRequirements(profile, rfp).map((r) => {
    const line = `${r.label}: ${r.text}`;
    if (r.status === "met" && currentStatus.get(`${r.label}:${r.text}`) !== "met") {
      return `- UNCONFIRMED: ${line}. The company has this on file, but its saved expiry date has passed. Tell them to confirm it was renewed.`;
    }
    if (r.status === "met" && r.label === "Set-aside" && needsFederalSizeCheck(profile, rfp)) {
      return `- UNCONFIRMED: ${line}. The company does have small business status on its profile, so never say it's missing. What's left is to confirm in SAM.gov that it is small under the federal size standard for this RFP's NAICS code.`;
    }
    return `- ${STATUS_WORD[r.status]}: ${line}`;
  });
  return `Eligibility check (already compared against the company's saved profile):
${rows.length > 0 ? rows.join("\n") : "- No hard requirements were found in the RFP data."}
Treat this check as settled. MET means the company holds it: never call it missing or unconfirmed, or list it as a gap. NOT MET is a gap. UNCONFIRMED means the company has to check it themselves.`;
}
