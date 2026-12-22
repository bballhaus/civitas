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
  return [...new Set(findClasses(normalize(text)).map((f) => f.cls))];
}

// Quotes only get in the way: Class "A", Contractor's.
function normalize(text: string): string {
  return text.toUpperCase().replace(/["'“”‘’]/g, "").trim();
}

/** Each mention of a known class in normalized text, with its position. */
function findClasses(s: string): { at: number; cls: string; byName?: boolean }[] {
  // Entries requiredLicenses wrote: "A" or "A or C-12".
  const stored = s.split(" OR ").map((c) => c.trim());
  if (stored.every((c) => KNOWN.has(c))) return [...s.matchAll(/\b(?!OR\b)[A-Z][-\w]*/g)].map((m) => ({ at: m.index, cls: m[0] }));

  const found: { at: number; cls: string; byName?: boolean }[] = [];

  for (const m of s.matchAll(/\bC[-\s]?0?(\d{1,2})\b/g)) {
    // Extraction calls the paving license "C-11 Asphalt Paving". C-11 is elevators.
    const paving = m[1] === "11" && /\bPAVING\b|\bASPHALT\b/.test(s);
    found.push({ at: m.index, cls: paving ? "C-12" : `C-${m[1]}` });
  }

  for (const m of s.matchAll(/\bB-2\b/g)) found.push({ at: m.index, cls: "B-2" });

  // "Class A" / "Class B" are also commercial driver's licenses.
  if (!/\bCDL\b|\bDRIVER/.test(s)) {
    // Covers "Class A", "Class A or B", "Class C-10 or B", but not the article
    // in "Class B and a valid C-36".
    const lists = s.matchAll(
      /\b(?:CLASS(?:IFICATION)?|TYPE)\s*:?\s+((?:C[-\s]?\d{1,2}|B-2|[AB])\b(?:\s*(?:,|\/|&|\bOR\b|\bAND\b)\s*(?:(?:OR|AND|CLASS)\s+)*(?!A\s+(?:VALID|CURRENT|ACTIVE|SEPARATE|CLASS|DIR|C[-\s]?\d))(?:C[-\s]?\d{1,2}|B-2|[AB])\b)*)/g,
    );
    for (const list of lists) {
      const start = list.index + list[0].length - list[1].length;
      for (const m of list[1].matchAll(/\b(?:B-2|[AB])\b/g)) {
        found.push({ at: start + m.index, cls: m[0] });
      }
    }
    // The classes by name: "General Engineering Contractor (A)".
    for (const m of s.matchAll(/\bGENERAL ENGINEERING\b/g)) found.push({ at: m.index, cls: "A", byName: true });
    for (const m of s.matchAll(/\bGENERAL BUILDING\b/g)) found.push({ at: m.index, cls: "B", byName: true });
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
      found.push({ at: m.index, cls: m[1] }, { at: m.index + m[0].length - "B LICENSE".length, cls: m[2] });
    }
  }

  for (const m of s.matchAll(/\bPROFESSIONAL ENGINEER\b|\bP\.?E\.? LICENSE\b/g)) {
    found.push({ at: m.index, cls: "PE" });
  }
  for (const m of s.matchAll(/\bDIR\b/g)) found.push({ at: m.index, cls: "DIR" });

  found.sort((a, b) => a.at - b.at);
  return found.filter((f) => KNOWN.has(f.cls));
}

/** The license wording as the RFP states it, from the raw scraped event. */
export function rawLicenseRequirements(raw: unknown): string[] {
  const list = (raw as { licenses_required?: unknown } | null | undefined)?.licenses_required;
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];
}

type Operator = "and" | "or";
type Stop = ";" | ".";
// Every clause must be met, each by holding any one of its classes.
type Clauses = string[][];
type Token = Operator | "or equivalent" | "/" | "," | ";" | "." | "(" | ")" | { cls: string; byName?: boolean };

// Trade names whose "and" doesn't join two licenses: "C-12 Earthwork and Paving".
const TRADE_NAMES = new RegExp(
  [
    ["INSULATION", "ACOUSTICAL"],
    ["HEATING", "STEAM"],
    ["VENTILATING", "AIR"],
    ["VENTILATION", "AIR"],
    ["HEATING", "AIR"],
    ["FRAMING", "ROUGH"],
    ["MILLWORK", "FINISH"],
    ["EARTHWORK", "PAVING"],
    ["GRADING", "PAVING"],
    ["PAVING", "GRADING"],
    ["FLOORING", "FLOOR"],
    ["MOVING", "DEMOLITION"],
    ["LOCK", "SECURITY"],
    ["PARKING", "HIGHWAY"],
    ["PAINTING", "DECORATING"],
    ["LATHING", "PLASTERING"],
    ["TREE", "PALM"],
    ["CERAMIC", "MOSAIC"],
  ]
    .map(([x, y]) => `\\b${x},?\\s*(?:&|\\bAND\\b)\\s*${y}\\b`)
    .join("|"),
  "g",
);

// A slash counts only right before a class: "C-8/C-12", not "Moving/Demolition".
// A period ends a sentence after a class or a whole word, not after "No.",
// "Lic." or the number of a list item ("2. C-12").
const CONNECTORS =
  /[()&,;]|(?<=(?<!(?:^|(?<!\bC)[\s(;,])\d?)\d|\)|\b[AB]|(?!DEPT|CERT|CALIF)[A-Z]{4,})\.(?=\s)|\/(?=\s*(?:CLASS\s+)?(?:C[-\s]?\d{1,2}|B-2|[AB])\b)|\b(?:PLUS|WITH|AS WELL AS|AND|OR(?:\s+(?:EQUIVALENT|EQUAL|HIGHER|BETTER|GREATER|SIMILAR))?)\b/g;

function connector(text: string): Token {
  if (text === "&") return "and";
  if (/^[()/,;.]$/.test(text)) return text as Token;
  if (text === "OR") return "or";
  return text.startsWith("OR") ? "or equivalent" : "and";
}

/**
 * Reads the and/or wording between the classes in a text. Classes are found in
 * the whole text first, since a bare "B" only reads as one in context.
 */
function licenseClauses(text: string, keep: string[]): Clauses {
  const s = normalize(text);
  const outsideNames = s.replace(TRADE_NAMES, (name) => " ".repeat(name.length));
  const tokens = [
    ...findClasses(s).filter((f) => keep.includes(f.cls)).map((f) => ({ at: f.at, token: { cls: f.cls, byName: f.byName } as Token })),
    ...[...outsideNames.matchAll(CONNECTORS)].map((m) => ({ at: m.index, token: connector(m[0]) })),
  ].sort((a, b) => a.at - b.at);
  // "Class B or equivalent with C-36" names nothing after the "or", but "C-8
  // or equivalent Class A" does.
  return combine(
    tokens.flatMap(({ at, token }, i): Token[] => {
      if (token !== "or equivalent") return [token];
      const next = tokens[i + 1];
      if (typeof next?.token !== "object") return [];
      return [NEW_REQUIREMENT.test(s.slice(at, next.at)) ? "." : "or"];
    }),
  );
}

/** One clause list met by either of two: "A or (C-8 and C-12)" is met by "A or
 * C-8" together with "A or C-12". */
function either(x: Clauses, y: Clauses): Clauses {
  return x.flatMap((a) => y.map((b) => [...new Set([...a, ...b])]));
}

// Anything between "or equivalent" and a class that starts a new requirement,
// as in "C-8 or equivalent is acceptable" with C-10 on the next line.
const NEW_REQUIREMENT = /[,;.()\n]|\b(?:IS|ARE|WILL|MAY|ACCEPTABLE|ACCEPTED|ALLOWED|PERMITTED|REQUIRED|MUST|SHALL|ALSO|IN ADDITION|INCLUDING|HOLD|FOR|TO)\b/;

function combine(tokens: Token[]): Clauses {
  const operands: { clauses: Clauses; op: Operator | null; stop: Stop | null }[] = [];
  let op: Operator | null = null;
  let slash = false;
  let stop: Stop | null = null;
  let comma = false;
  let mention = "";
  let named = false;
  const push = (clauses: Clauses, byName = false) => {
    if (clauses.length === 0) return;
    const last = operands.at(-1);
    // "Class A (General Engineering)" names one license twice.
    // So does "Class A, General Engineering", but not "C-12 for paving, C-12 for grading".
    const repeat = !op && !stop && !slash && (!comma || byName || named) && mention === JSON.stringify(clauses);
    mention = JSON.stringify(clauses);
    named = byName;
    // "C-8/C-12" is one either/or, whatever the words around it join.
    if (slash && !op && !stop && last) last.clauses = either(last.clauses, clauses);
    else if (!repeat) operands.push({ clauses, op, stop });
    op = null;
    slash = comma = false;
    stop = null;
  };

  const queue = [...tokens];
  while (queue.length > 0) {
    const token = queue.shift()!;
    if (token === "(") {
      let depth = 1;
      let end = queue.findIndex((t) => (depth += t === "(" ? 1 : t === ")" ? -1 : 0) === 0);
      if (end < 0) end = queue.length;
      const inner = queue.splice(0, end + 1).slice(0, end);
      // "Class A (or C-12)" continues the list; other parentheses are a group.
      if (inner[0] === "and" || inner[0] === "or") queue.unshift(...inner);
      else push(combine(inner));
    } else if (token === "and" || token === "or") {
      // With no license in between, the last one counts: "and/or".
      op = token;
    } else if (token === "/") slash = true;
    else if (token === ",") comma = true;
    else if (token === "." || (token === ";" && stop !== ".")) stop = token;
    else if (typeof token === "object") push([[token.cls]], token.byName);
  }

  // "A, B, or C-12": a comma means whatever its sentence goes on to say. A new
  // sentence adds a requirement, and so does a semicolon unless its list ends
  // in "; or".
  const listEnd = (from: number): Operator => {
    for (const o of operands.slice(from)) {
      if (o.stop === "." || (!o.stop && o.op === "and")) break;
      if (o.stop && o.op) return o.op;
    }
    return "and";
  };
  const required: Clauses[][] = [];
  operands.forEach(({ clauses, op, stop }, i) => {
    const start = operands.findLastIndex((o, j) => j <= i && (j === 0 || o.stop));
    const end = operands.findIndex((o, j) => j > i && o.stop);
    const sentence = operands.slice(start + 1, end < 0 ? undefined : end);
    const listed = sentence.slice(i - start).find((o) => o.op) ?? sentence.slice(0, i - start).findLast((o) => o.op);
    const joined = op ?? (stop ? (stop === ";" ? listEnd(i + 1) : "and") : (listed?.op ?? "or"));
    if (i === 0 || joined === "and") required.push([clauses]);
    else required.at(-1)!.push(clauses);
  });
  return required.flatMap((options) => options.reduce(either));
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
    if (classes.length < 2 || !/\bor\b|\/\s*(?:class\s+)?(?:c[-\s]?\d{1,2}|b-2|[ab])\b/i.test(text)) {
      classes.forEach((c) => {
        out.add(c);
        if (classes.length > 1) mandatory.add(c);
      });
      return;
    }
    // "(C-10 or C-20) and C-36": each side of the "and" must be met.
    for (const clause of licenseClauses(text, classes)) {
      out.add(clause.join(" or "));
      if (clause.length === 1) mandatory.add(clause[0]);
    }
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
