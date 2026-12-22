// Turns free-text license requirements ("C-20 HVAC Contractor License",
// "CSLB Class A General Contractor") into the class codes users pick from in
// onboarding. Shared by the rfp_cache populator and the matcher's license gate
// so both sides agree on what a requirement means.

import { LICENSE_CLASSES } from "@/lib/onboarding-data";

// Only classes a user can actually hold in their profile. Gating on anything
// else would disqualify everyone.
const KNOWN = new Set<string>(LICENSE_CLASSES.map((l) => l.value));

/** Every known license class mentioned in the text, in order, deduplicated. */
export function parseLicenseClasses(text: string): string[] {
  // Quotes only get in the way: Class "A", Contractor's.
  const s = text.toUpperCase().replace(/["'“”‘’]/g, "").trim();
  // Entries requiredLicenses wrote: "A" or "A or C-12".
  const stored = s.split(" OR ").map((c) => c.trim());
  if (stored.every((c) => KNOWN.has(c))) return [...new Set(stored)];

  const found: { at: number; cls: string }[] = [];

  for (const m of s.matchAll(/\bC[-\s]?0?(\d{1,2})\b/g)) {
    // Extraction calls the paving license "C-11 Asphalt Paving". C-11 is elevators.
    const paving = m[1] === "11" && /\bPAVING\b|\bASPHALT\b/.test(s);
    found.push({ at: m.index, cls: paving ? "C-12" : `C-${m[1]}` });
  }

  for (const m of s.matchAll(/\bB-2\b/g)) found.push({ at: m.index, cls: "B-2" });

  // "Class A" / "Class B" are also commercial driver's licenses.
  if (!/\bCDL\b|\bDRIVER/.test(s)) {
    // Covers "Class A", "Class A or B", "Class C-10 or B".
    const lists = s.matchAll(
      /\b(?:CLASS(?:IFICATION)?|TYPE)\s*:?\s+((?:C[-\s]?\d{1,2}|B-2|[AB])\b(?:\s*(?:,|\/|&|\bOR\b|\bAND\b)\s*(?:(?:OR|AND|CLASS)\s+)*(?:C[-\s]?\d{1,2}|B-2|[AB])\b)*)/g,
    );
    for (const list of lists) {
      const start = list.index + list[0].length - list[1].length;
      for (const m of list[1].matchAll(/\b(?:B-2|[AB])\b/g)) {
        found.push({ at: start + m.index, cls: m[0] });
      }
    }
    // The classes by name: "General Engineering Contractor (A)".
    for (const m of s.matchAll(/\bGENERAL ENGINEERING\b/g)) found.push({ at: m.index, cls: "A" });
    for (const m of s.matchAll(/\bGENERAL BUILDING\b/g)) found.push({ at: m.index, cls: "B" });
    // A bare letter next to "license". "A" is also an article ("must hold a
    // license"), so it needs a word before it that an article wouldn't follow.
    const bare = [
      /^([AB]) LICENSE$/g,
      /\b(?:CSLB|CALIFORNIA|STATE|BOARD|VALID|CURRENT|ACTIVE|GENERAL|CONTRACTORS?) ([AB])(?: CONTRACTORS?)? LICENSE\b/g,
      /\bLICENSE:? ([AB])$/g,
      /\b(B) LICENSE\b/g,
    ];
    for (const pattern of bare) {
      for (const m of s.matchAll(pattern)) found.push({ at: m.index, cls: m[1] });
    }
    for (const m of s.matchAll(/\b([AB]) ?(?:OR|AND|\/|&) ?([AB]) LICENSE\b/g)) {
      found.push({ at: m.index, cls: m[1] }, { at: m.index + 1, cls: m[2] });
    }
  }

  for (const m of s.matchAll(/\bPROFESSIONAL ENGINEER\b|\bP\.?E\.? LICENSE\b/g)) {
    found.push({ at: m.index, cls: "PE" });
  }
  for (const m of s.matchAll(/\bDIR\b/g)) found.push({ at: m.index, cls: "DIR" });

  found.sort((a, b) => a.at - b.at);
  return [...new Set(found.map((f) => f.cls))].filter((c) => KNOWN.has(c));
}

/** The license wording as the RFP states it, from the raw scraped event. */
export function rawLicenseRequirements(raw: unknown): string[] {
  const list = (raw as { licenses_required?: unknown } | null | undefined)?.licenses_required;
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];
}

/** Splits on a word, ignoring any inside parentheses. */
function splitOutsideParens(text: string, word: "and" | "or"): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (const m of text.matchAll(/[()]|\b(?:and|or)\b/gi)) {
    if (m[0] === "(") depth++;
    else if (m[0] === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && m[0].toLowerCase() === word) {
      parts.push(text.slice(start, m.index));
      start = m.index + m[0].length;
    }
  }
  return [...parts, text.slice(start)];
}

/**
 * Reads and/or wording as a list of clauses. Every clause must be met, each by
 * holding any one of its classes.
 */
function licenseClauses(text: string): string[][] {
  // An "and" can belong to a license's name: in "C-12 Earthwork and Paving or
  // Class A", no class comes between it and the "or", so it joins nothing.
  const required: string[] = [];
  for (const part of splitOutsideParens(text, "and")) {
    const [first, ...rest] = splitOutsideParens(part, "or");
    if (required.length > 0 && rest.length > 0 && parseLicenseClasses(first).length === 0) {
      required[required.length - 1] += `and${part}`;
    } else required.push(part);
  }

  return required.flatMap((part) => {
    const options = splitOutsideParens(part, "or");
    if (options.length > 1) {
      const branches = options.map(licenseClauses).filter((b) => b.length > 0);
      // "A or (C-8 and C-12)" is met by "A or C-8" together with "A or C-12".
      if (branches.some((b) => b.length > 1)) {
        return branches.reduce((all, b) => all.flatMap((x) => b.map((y) => [...new Set([...x, ...y])])));
      }
    } else {
      const inner = part.match(/\((.*)\)/)?.[1];
      if (inner && parseLicenseClasses(part.replace(/\(.*\)/, " ")).length === 0) return licenseClauses(inner);
    }
    const classes = parseLicenseClasses(part.replace(/[()]/g, " "));
    return classes.length > 0 ? [classes] : [];
  });
}

/**
 * Requirements to store in rfp_cache.licenses_required. Each entry must be
 * met; an entry like "A or C-12" is met by holding either one.
 */
export function requiredLicenses(event: {
  licenses_required?: string[] | null;
  certifications?: string[] | null;
}): string[] | null {
  const out = new Set<string>();
  // Classes from a clause naming several licenses ("A and C-12"), which are
  // required even if an alternative also names them.
  const mandatory = new Set<string>();
  const add = (text: string, classes: string[]) => {
    if (classes.length < 2 || !/\bor\b/i.test(text)) {
      classes.forEach((c) => {
        out.add(c);
        if (classes.length > 1) mandatory.add(c);
      });
      return;
    }
    // "(C-10 or C-20) and C-36": each side of the "and" must be met.
    const groups = licenseClauses(text.replace(/\(\s*((?:or|and)\b[^()]*)\)/gi, " $1 "))
      .map((g) => g.filter((c) => classes.includes(c)))
      .filter((g) => g.length > 0);
    const covered = new Set(groups.flat());
    if (classes.every((c) => covered.has(c))) {
      groups.forEach((g) => {
        out.add(g.join(" or "));
        if (g.length === 1) mandatory.add(g[0]);
      });
    } else out.add(classes.join(" or "));
  };
  for (const text of event.licenses_required ?? []) add(text, parseLicenseClasses(text));
  // Manifests from before licenses_required existed mixed licenses into
  // certifications. DIR registration stays a certification there, since the
  // matcher's certification gate already handles it.
  for (const text of event.certifications ?? []) {
    add(text, parseLicenseClasses(text).filter((c) => c !== "DIR"));
  }
  // Extraction often lists "Class A" and "Class C-12" as well as the "Class A or
  // C-12" they came from. The alternative is what the RFP asks for, so drop
  // classes that were only ever listed by themselves.
  const inAlternative = new Set([...out].filter((c) => c.includes(" or ")).flatMap((c) => c.split(" or ")));
  const required = [...out].filter((c) => mandatory.has(c) || !inAlternative.has(c));
  return required.length > 0 ? required : null;
}
