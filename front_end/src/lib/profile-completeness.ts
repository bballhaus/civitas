// Profile completeness: which weighted fields are filled in, and the
// "X% complete" score derived from them.
//
// Pure (no DB imports) so the server can compute the score and the profile
// page can list exactly which fields are still missing from the same rules.
//
// Weights follow the matching algorithm: fields the matcher cares most about
// count more toward completeness.

/** The slice of a profile the completeness rules read. */
export interface CompletenessInput {
  companyName: string | null;
  scopeMinUsd: number | null;
  scopeMaxUsd: number | null;
  durationPref: string | null;
  complexityPref: string | null;
  primeVsSub: string[] | null;
  govExperience: string[] | null;
  naicsCodes: string[] | null;
  specialties: unknown[];
  capabilities: unknown[];
  licenses: unknown[];
  certifications: unknown[];
  workAreas: unknown[];
  agencyRelationships: unknown[];
}

/** Profile page sections, in page order. `id` is the section's anchor. */
export const PROFILE_SECTIONS = {
  identity: "Identity",
  specialties: "Specialties",
  capabilities: "Capabilities",
  naics: "NAICS codes",
  licenses: "Licenses",
  certifications: "Certifications",
  "work-areas": "Work areas",
  scope: "Scope & duration",
  capacity: "Capacity & agencies",
} as const;

export type ProfileSectionId = keyof typeof PROFILE_SECTIONS;

interface CompletenessRule {
  key: string;
  /** What the user has to add, phrased as the thing that is missing. */
  label: string;
  weight: number;
  /** Profile page section where the field is edited. */
  section: ProfileSectionId;
  isDone: (p: CompletenessInput) => boolean;
}

const RULES: CompletenessRule[] = [
  {
    key: "companyName",
    label: "Company name",
    weight: 5,
    section: "identity",
    isDone: (p) => Boolean(p.companyName?.trim()),
  },
  {
    key: "specialties",
    label: "At least one specialty",
    weight: 25, // single biggest signal in the matcher
    section: "specialties",
    isDone: (p) => p.specialties.length > 0,
  },
  {
    key: "capabilities",
    label: "At least one capability",
    weight: 15,
    section: "capabilities",
    isDone: (p) => p.capabilities.length > 0,
  },
  {
    key: "naicsCodes",
    label: "At least one NAICS code",
    weight: 5,
    section: "naics",
    isDone: (p) => (p.naicsCodes?.length ?? 0) > 0,
  },
  {
    key: "licenses",
    label: "At least one license",
    weight: 10,
    section: "licenses",
    isDone: (p) => p.licenses.length > 0,
  },
  {
    key: "certifications",
    label: "At least one certification",
    weight: 10,
    section: "certifications",
    isDone: (p) => p.certifications.length > 0,
  },
  {
    key: "workAreas",
    label: "At least one work area",
    weight: 10,
    section: "work-areas",
    isDone: (p) => p.workAreas.length > 0,
  },
  {
    key: "scopeRange",
    label: "Minimum contract size",
    weight: 5,
    section: "scope",
    // No maximum is a real answer: the vendor takes jobs of any size above it.
    isDone: (p) => p.scopeMinUsd != null,
  },
  {
    key: "durationPref",
    label: "Duration preference",
    weight: 3,
    section: "scope",
    isDone: (p) => Boolean(p.durationPref),
  },
  {
    key: "complexityPref",
    label: "Complexity preference",
    weight: 3,
    section: "scope",
    isDone: (p) => Boolean(p.complexityPref),
  },
  {
    key: "primeVsSub",
    label: "Whether you bid as prime, sub, or both",
    weight: 2,
    section: "capacity",
    isDone: (p) => (p.primeVsSub?.length ?? 0) > 0,
  },
  {
    key: "govExperience",
    label: "Government contracting experience",
    weight: 2,
    section: "capacity",
    isDone: (p) => (p.govExperience?.length ?? 0) > 0,
  },
  {
    key: "agencyRelationships",
    label: "At least one agency you've worked with",
    weight: 10,
    section: "capacity",
    isDone: (p) => p.agencyRelationships.length > 0,
  },
];

const TOTAL_WEIGHT = RULES.reduce((sum, r) => sum + r.weight, 0);

export interface CompletenessItem {
  key: string;
  label: string;
  section: ProfileSectionId;
  sectionTitle: string;
  done: boolean;
  /** Share of the total score this field is worth, in percentage points. */
  points: number;
  /**
   * How much the displayed score rises if this field alone is added: the
   * rounded score with it minus the rounded score now. 0 when done. Show
   * this, not a rounded `points`: the score rounds the total once, so
   * rounding each share on its own can overstate the gain by a point.
   */
  gain: number;
}

const scoreFor = (earned: number) => Math.round((earned / TOTAL_WEIGHT) * 100);

const earnedWeight = (profile: CompletenessInput) =>
  RULES.reduce((sum, r) => sum + (r.isDone(profile) ? r.weight : 0), 0);

export function completenessItems(profile: CompletenessInput): CompletenessItem[] {
  const earned = earnedWeight(profile);
  return RULES.map((r) => {
    const done = r.isDone(profile);
    return {
      key: r.key,
      label: r.label,
      section: r.section,
      sectionTitle: PROFILE_SECTIONS[r.section],
      done,
      points: (r.weight / TOTAL_WEIGHT) * 100,
      gain: done ? 0 : scoreFor(earned + r.weight) - scoreFor(earned),
    };
  });
}

/** Fields still missing, biggest score gain first. */
export function missingCompletenessItems(profile: CompletenessInput): CompletenessItem[] {
  return completenessItems(profile)
    .filter((i) => !i.done)
    .sort((a, b) => b.points - a.points);
}

/** % of weighted profile fields populated, 0-100. */
export function computeCompletenessScore(profile: CompletenessInput): number {
  return scoreFor(earnedWeight(profile));
}
