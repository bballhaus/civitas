// Whether an RFP's agency is one the vendor has worked with. Portals, the
// onboarding list and typed-in names all write the same agency differently:
// "Caltrans (Dept. of Transportation)" is "Department of Transportation" on Cal
// eProcure, and "County of Fresno" is "Fresno County".

// Names that share no words with what onboarding shows, by agencyCanonical.
const OTHER_NAMES: Record<string, string[]> = {
  caltrans: ["Department of Transportation"],
  dmv: ["Department of Motor Vehicles"],
  cdcr: ["Department of Corrections and Rehabilitation"],
  cal_fire: ["Department of Forestry and Fire Protection"],
  calfire: ["Department of Forestry and Fire Protection"],
  calhr: ["Department of Human Resources"],
  calpers: ["Public Employees Retirement System"],
  calstrs: ["State Teachers Retirement System"],
  cal_epa: ["Environmental Protection Agency"],
  cal_oes: ["Office of Emergency Services"],
  // Cal eProcure cuts long names short.
  swrcb: ["State Water Resources Control"],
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

  // A district or office of the agency: "Caltrans District 4", "DGS - Procurement".
  if (containsPhrase(rfpAgency, agencyDisplay) || containsPhrase(rfpAgency, agencyCanonical)) return true;

  const key = nameKey(rfpAgency);
  return key !== "" && names.some((n) => nameKey(n) === key);
}
