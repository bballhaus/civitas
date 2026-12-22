// Decides what a certification requirement means and whether a vendor meets it.
//
// RFP text names the same certification many ways ("DBE", "Disadvantaged
// Business Enterprise (DBE)", "ISO/IEC 27001:2022"). parseCertifications maps
// them to the canonicalIds in onboarding-data.ts. Text it can't place is never
// treated as missing: the user is asked to check it instead.

import type { FullProfile } from "@/db/queries/profile";

// Checked in order, and matched text is removed before the next pattern runs.
// Narrow programs must come before the broader ones their names contain:
// "Service-Disabled Veteran-Owned Small Business" is not also VOSB and SB.
const PATTERNS: [RegExp, string[]][] = [
  // Any of the ways an RFP spells out DIR contractor registration.
  [/\bDIR\b|department of industrial relations/gi, ["dir"]],
  [/\bEDWOSB\b|economically[- ]disadvantaged (?:WOSB\b|wom[ae]n[- ]owned(?: small)? business(?:es)?)/gi, ["edwosb"]],
  [/\bWOSB\b|wom[ae]n[- ]owned small business(?:es)?/gi, ["wosb"]],
  [/\bSDVOSB\b|service[- ]disabled[- ]veteran[- ]owned(?: small)? business(?:es)?/gi, ["sdvosb"]],
  [/\bDVBE\b|disabled[- ]veterans?(?:[- ]owned)? business(?:es)?(?: enterprises?)?/gi, ["dvbe"]],
  [/\bVOSB\b|veteran[- ]owned small business(?:es)?/gi, ["vosb"]],
  [/\bACDBE\b|airport concessions? disadvantaged business(?: enterprises?)?/gi, ["acdbe"]],
  [/\bDBE\b|disadvantaged business enterprises?/gi, ["dbe"]],
  [/\bWO?BE\b|wom[ae]n(?:'s|’s)?(?:[- ]owned)? business(?:es)?(?: enterprises?)?/gi, ["wbe"]],
  [/\bMBE\b|minority(?:[- ]owned)? business(?:es)?(?: enterprises?)?/gi, ["mbe"]],
  [/\b8\s?\(?a\)?(?![a-z0-9])/gi, ["8a"]],
  [/\bHUBZone\b/gi, ["hubzone"]],
  [/\bSB[- ]?\(?PW\)?(?![a-z])|small business(?:es)? for (?:the purposes? of )?public works/gi, ["sb_pw"]],
  [/small (?:and|or|&|\/) ?micro[- ]?business(?:es)?/gi, ["sb", "mb"]],
  [/micro[- ]?business(?:es)?|\bMB\b(?!\s*\d)/gi, ["mb"]],
  [/\bSLBE\b|small[- ]local business(?: enterprises?)?|local small business(?: enterprises?)?/gi, ["slbe"]],
  [/\bLBE\b|local business enterprises?/gi, ["lbe"]],
  [/section 3 (?:business|concern|certif)\w*/gi, ["section_3"]],
  // Not "SB 854": that's a Senate bill.
  [/\bSBE\b|\bSB\b(?!\s*\d)|small business(?:es)?(?: enterprises?)?/gi, ["sb"]],
  [/\bISO(?:\/IEC)?[- ]?9001\b/gi, ["iso_9001"]],
  [/\bISO(?:\/IEC)?[- ]?14001\b/gi, ["iso_14001"]],
  [/\bISO(?:\/IEC)?[- ]?27001\b/gi, ["iso_27001"]],
  [/\bFedRAMP\b/gi, ["fedramp"]],
  [/\bCMMC\b/gi, ["cmmc"]],
  [/\bCMMI\b/gi, ["cmmi"]],
  // The person's credential. "LEED Silver" describes a building.
  [/\bLEED[- ](?:AP\b|accredited professional)|^\s*LEED\s*$/gi, ["leed"]],
  [/\bOSHA[- ]?30\b|\b30[- ]hour OSHA\b/gi, ["osha_30"]],
  [/\bSOC[- ]?(?:2|II)\b/gi, ["soc_2"]],
  [/\b800-171\b/gi, ["nist_800_171"]],
];

/** Every known certification named in the text; empty if none is recognized. */
export function parseCertifications(text: string): string[] {
  let rest = text;
  const found = new Set<string>();
  for (const [pattern, ids] of PATTERNS) {
    const next = rest.replace(pattern, " | ");
    if (next !== rest) ids.forEach((id) => found.add(id));
    rest = next;
  }
  return [...found];
}

// Certifications whose holders also meet a broader requirement.
const ALSO_SATISFIED_BY: Record<string, string[]> = {
  sb: ["mb"],
  sb_pw: ["sb", "mb"],
  vosb: ["sdvosb"],
  wosb: ["edwosb"],
};

// Every federal program here also requires being a small business.
const FEDERAL_SMALL_BUSINESS = ["sb", "mb", "8a", "hubzone", "sdvosb", "vosb", "wosb", "edwosb"];

function qualifiersFor(ids: string[]): string[] {
  return ids.flatMap((id) => [id, ...(ALSO_SATISFIED_BY[id] ?? [])]);
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
}

/**
 * Everything the vendor holds. "Hard" and "soft" only say how the profile page
 * groups a certification; holding it is what counts. Names are parsed too, so
 * typed-in and document-extracted entries match the catalog.
 */
export function heldCertifications(
  profile: Pick<FullProfile, "certifications" | "licenses">,
): Set<string> {
  const held = new Set<string>();
  for (const c of profile.certifications) {
    held.add(c.canonicalId);
    // Typed-in entries have a slug of the full name as their id.
    for (const name of [c.displayName, c.canonicalId]) {
      parseCertifications(name.replace(/_/g, " ")).forEach((id) => held.add(id));
    }
  }
  // Onboarding stores DIR public works registration as a license.
  if (profile.licenses.some((l) => l.licenseClass.toUpperCase() === "DIR")) held.add("dir");
  return held;
}

// Forms a bidder signs and submits with the bid. PDF extraction reports them as
// "certifications", but nobody holds them ahead of time, so they can't be missing.
export function isBidPaperwork(req: string): boolean {
  return /\blobbying\b|\bdebarment\b|non-?collusion|drug-?free workplace|affirmative action|equal employment/i.test(req);
}

export type RequirementStatus = "met" | "missing" | "unrecognized";

/** Text naming several certifications ("DBE/MBE") is met by holding any one. */
export function checkCertification(req: string, held: Set<string>): RequirementStatus {
  if (!req.trim() || isBidPaperwork(req) || held.has(slug(req))) return "met";
  const ids = parseCertifications(req);
  if (ids.length === 0) return "unrecognized";
  return qualifiersFor(ids).some((id) => held.has(id)) ? "met" : "missing";
}

/**
 * Status of one of an RFP's required certifications, given the whole list.
 * "Small Business" next to "Micro Business" says who qualifies: every micro
 * business is a small business, so asking for both would make "small" pointless.
 */
export function checkListedCertification(req: string, all: string[], held: Set<string>): RequirementStatus {
  const status = checkCertification(req, held);
  if (status !== "missing" || parseCertifications(req).join() !== "mb") return status;
  return held.has("sb") && all.some((r) => parseCertifications(r).includes("sb")) ? "met" : status;
}

/** Whether a vendor qualifies for one set-aside label, including SAM.gov's. */
export function checkSetAside(label: string, held: Set<string>): RequirementStatus {
  // Only part of the work is reserved, so anyone can bid on the rest.
  if (/\bpartial\b/i.test(label)) return "met";
  if (/total small business|small business set-aside/i.test(label)) {
    const ids = parseCertifications(label);
    // "Women-Owned Small Business Set-Aside" is still the narrow program.
    if (ids.length === 1 && ids[0] === "sb") {
      return FEDERAL_SMALL_BUSINESS.some((id) => held.has(id)) ? "met" : "missing";
    }
  }
  return checkCertification(label, held);
}
