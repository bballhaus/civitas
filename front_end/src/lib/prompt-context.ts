// What the bid plan and proposal prompts are told about the vendor and the RFP.
//
// Never stringify database rows into a prompt: each embedding is 1,024 numbers,
// so a single specialty used up the whole length limit and cut off everything
// after it, including licenses and certifications.

import { travelLimit } from "@/lib/geo-matching";
import type { FullProfile } from "@/db/queries/profile";
import type { RfpCacheRow } from "@/db/schema";
import { NAICS_MAP } from "@/data/filter-options";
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

/** The same requirement checks the RFP page shows, so the text can't contradict it. */
export function eligibilityForPrompt(profile: FullProfile, rfp: RfpCacheRow): string {
  const rows = hardRequirements(profile, rfp).map((r) => `- ${STATUS_WORD[r.status]}: ${r.label}: ${r.text}`);
  return `Eligibility check (already compared against the company's saved profile):
${rows.length > 0 ? rows.join("\n") : "- No hard requirements were found in the RFP data."}
Treat this check as settled. MET means the company holds it: never call it missing or unconfirmed, or list it as a gap. NOT MET is a gap. UNCONFIRMED means the company has to check it themselves.`;
}
