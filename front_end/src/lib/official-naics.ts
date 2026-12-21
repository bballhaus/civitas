import { NAICS_MAP } from "@/data/filter-options";

/**
 * Put the NAICS codes an agency published ahead of the ones the LLM picked. The
 * matcher treats the first code as the RFP's primary industry, so that has to be
 * the agency's when it gave one.
 *
 * A published code outside our catalog goes last instead: vendors can't select
 * it, so making it primary would rule everybody out.
 */
export function withOfficialNaics(raw: unknown, llmCodes: string[]): string[] {
  const published = (raw as { official_naics_codes?: unknown } | null)?.official_naics_codes;
  const official = Array.isArray(published)
    ? published.filter((c): c is string => typeof c === "string")
    : [];
  const known = official.filter((c) => c in NAICS_MAP);
  const unknown = official.filter((c) => !(c in NAICS_MAP));
  return [...new Set([...known, ...llmCodes, ...unknown])];
}
