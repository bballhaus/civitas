// Whether an RFP's agency is one the vendor has worked with. Portals, the
// onboarding list and typed-in names all write the same agency differently:
// "Caltrans (Dept. of Transportation)" is "Department of Transportation" on Cal
// eProcure, and "County of Fresno" is "Fresno County".

import { COMMON_AGENCIES } from "@/lib/onboarding-data";

// Names that differ from what onboarding shows by more than formatting, by
// agencyCanonical. An RFP has to use the whole name.
const OTHER_NAMES: Record<string, string[]> = {
  caltrans: ["Department of Transportation"],
  dmv: ["Department of Motor Vehicles"],
  cdcr: ["Department of Corrections and Rehabilitation"],
  cal_fire: ["Department of Forestry and Fire Protection"],
  calfire: ["Department of Forestry and Fire Protection"],
  calhr: ["Department of Human Resources"],
  // Cal eProcure cuts long names short; these include its versions.
  calpers: ["Public Employees Retirement System", "Public Employees Retirement"],
  calstrs: ["State Teachers Retirement System"],
  cal_epa: ["Environmental Protection Agency"],
  cal_oes: ["Office of Emergency Services"],
  swrcb: ["State Water Resources Control"],
  calrecycle: ["Department of Resources Recycling and Recovery"],
  dhcs: ["State Dept Hlth Care Services"],
  uc: ["UCLA"],
  lottery: ["State Lottery Commission"],
  // Local agencies onboarding lists by nickname.
  metro_la: ["Los Angeles County Metropolitan Transportation Authority"],
  vta: ["Santa Clara Valley Transportation Authority"],
  bart: ["San Francisco Bay Area Rapid Transit District", "Bay Area Rapid Transit"],
  ac_transit: ["Alameda-Contra Costa Transit District"],
  muni: ["San Francisco Municipal Transportation Agency"],
  sfmta: ["San Francisco Municipal Transportation Agency"],
  sdmts: ["San Diego Metropolitan Transit System"],
  samtrans: ["San Mateo County Transit District"],
  smart: ["Sonoma-Marin Area Rail Transit District", "Sonoma-Marin Area Rail Transit"],
  sandag: ["San Diego Association of Governments"],
  scag: ["Southern California Association of Governments"],
  ladwp: ["Los Angeles Department of Water and Power"],
  sfpuc: ["San Francisco Public Utilities Commission"],
  ebmud: ["East Bay Municipal Utility District"],
  valley_water: ["Santa Clara Valley Water District"],
  scvwd: ["Valley Water"],
  smud: ["Sacramento Municipal Utility District"],
  sfo: ["San Francisco Airport", "San Francisco International Airport"],
};

const FILLER = ["of", "the", "and", "for", "department", "dept"];
const STATE_FILLER = new Set([...FILLER, "ca", "calif", "california", "state"]);
// On federal jobs "California" means a different agency, and "State" can be the
// whole name (Department of State).
const FEDERAL_FILLER = new Set([...FILLER, "us", "usa", "united", "states"]);

/** The words that identify an agency, in a fixed order. Empty if none do. */
function nameKey(name: string, filler = STATE_FILLER): string {
  const words = name
    .toLowerCase()
    .replace(/['’.]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((w) => (w === "rehab" ? "rehabilitation" : w === "sys" ? "system" : w));
  // Only "California State" separates CSU from UC.
  const kept = words.includes("university") ? words : words.filter((w) => !filler.has(w));
  return [...new Set(kept)].sort().join(" ");
}

// Codes that are also ordinary words or another agency's initials ("ABC Unified
// School District"), so they only count as the whole name.
const AMBIGUOUS_CODES = new Set(["abc", "controller", "lottery", "smart", "sos", "treasurer"]);

// What onboarding adds in parentheses to say where or what an agency is, rather
// than another name for it.
const HINTS = new Set(["system", "santa clara", "sacramento", "sonoma-marin", "lax"]);

/** "DGS (Dept. of General Services)" is two names for one agency. */
const namesIn = (text: string) =>
  text.split(/[()]/).map((n) => n.trim()).filter((n) => n && !HINTS.has(n.toLowerCase()));

/** Whether `agency` is `parent` or an office of it, which starts with its name. */
function isPartOf(agency: string, parent: string): boolean {
  const a = agency.toLowerCase().replace(/^the\s+/, "");
  const p = parent.toLowerCase();
  if (!p || !a.startsWith(p) || /^[a-z0-9]/.test(a.slice(p.length))) return false;
  // The one city onboarding lists whose name starts another city's.
  return !(p === "city of orange" && a.startsWith("city of orange cove"));
}

// Everything onboarding lists is a state or local agency.
const STATE_OR_LOCAL = new Set<string>(COMMON_AGENCIES.map((a) => a.canonical));

export function isSameAgency(
  rfp: { agency: string; sourceId: string },
  relationship: { agencyCanonical: string; agencyDisplay: string },
): boolean {
  const rfpAgency = rfp.agency;
  const display = relationship.agencyDisplay;
  const code = relationship.agencyCanonical.toLowerCase();

  // SAM.gov jobs read "Dept Of Defense - Navfac Southwest", and either part may
  // be what the vendor typed in. The federal "Transportation, Department Of"
  // isn't Caltrans.
  if (rfp.sourceId.startsWith("sam_gov")) {
    if (STATE_OR_LOCAL.has(code)) return false;
    const key = (name: string) => nameKey(name, FEDERAL_FILLER);
    const known = new Set([display, ...namesIn(display)].map(key));
    known.delete("");
    return [rfpAgency, ...rfpAgency.split(" - ")].some((n) => known.has(key(n)));
  }

  // "Caltrans District 4", "UC Davis", "University of California, Davis".
  if (isPartOf(rfpAgency, display.replace(/\s*\(system\)$/i, ""))) return true;
  if (!AMBIGUOUS_CODES.has(code) && isPartOf(rfpAgency, code)) return true;

  const known = new Set([code, ...namesIn(display), ...(OTHER_NAMES[code] ?? [])].map((n) => nameKey(n)));
  known.delete("");
  return [rfpAgency, ...namesIn(rfpAgency)].some((n) => known.has(nameKey(n)));
}
