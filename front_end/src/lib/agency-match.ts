// Whether an RFP's agency is one the vendor has worked with. Portals, the
// onboarding list and typed-in names all write the same agency differently:
// "Caltrans (Dept. of Transportation)" is "Department of Transportation" on Cal
// eProcure, and "County of Fresno" is "Fresno County".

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
  sfo: ["San Francisco Airport", "San Francisco Airport (Construction)", "San Francisco International Airport"],
};

const FILLER = new Set(["of", "the", "and", "for", "department", "dept", "ca", "calif", "california", "state"]);

/** The words that identify an agency, in a fixed order. Empty if none do. */
function nameKey(name: string): string {
  const words = name
    .toLowerCase()
    .replace(/['’.]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((w) => (w === "rehab" ? "rehabilitation" : w === "sys" ? "system" : w));
  // Only "California State" separates CSU from UC.
  const kept = words.includes("university") ? words : words.filter((w) => !FILLER.has(w));
  return [...new Set(kept)].sort().join(" ");
}

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const containsPhrase = (text: string, phrase: string) =>
  phrase.trim() !== "" && new RegExp(`(^|[^a-z0-9])${escaped(phrase.toLowerCase())}($|[^a-z0-9])`).test(text.toLowerCase());

export function isSameAgency(
  rfpAgency: string,
  relationship: { agencyCanonical: string; agencyDisplay: string },
): boolean {
  const { agencyCanonical, agencyDisplay } = relationship;
  // "DGS (Dept. of General Services)" is two names for one agency.
  const names = [
    agencyDisplay,
    ...agencyDisplay.split(/[()]/),
    ...(OTHER_NAMES[agencyCanonical.toLowerCase()] ?? []),
  ].map((n) => n.trim()).filter(Boolean);

  // A district, office or campus: "Caltrans District 4", "University of
  // California, Davis".
  const mainName = agencyDisplay.split("(")[0].trim();
  if (containsPhrase(rfpAgency, mainName) || containsPhrase(rfpAgency, agencyCanonical)) return true;

  const key = nameKey(rfpAgency);
  return key !== "" && names.some((n) => nameKey(n) === key);
}
