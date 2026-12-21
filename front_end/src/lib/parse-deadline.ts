// Shared deadline parser for RFP timestamps coming off the v2 manifests.
//
// Each portal emits its own format: ISO 8601 with an offset (OpenGov),
// "Apr 16, 2026 5:00:00 AM PDT" (BidSync), "04/09/2026 10:00AM PDT"
// (Cal eProcure: no space before AM/PM, sometimes a U+00A0 after the date),
// plus zone-less dates from PDF extraction.
//
// Our portals are Californian and SAM.gov always sends an offset, so anything
// without another explicit zone is Pacific time. We never use the machine's own zone: production runs
// in UTC, which would store "2:00PM PDT" as 7:00 AM Pacific.

const PACIFIC = "America/Los_Angeles";

const PACIFIC_LABEL = /\s*\(?\b(?:P[SD]?T|Pacific(?:\s+(?:Standard|Daylight))?(?:\s+Time)?)\b\)?/gi;

// "...T06:59:00Z", "...-07:00", "... GMT", "... EST"
const OTHER_ZONE = /(?:\d\s*Z|:\d{2}(?:\.\d+)?\s*[+-]\d{2}:?\d{2}|\b(?:UTC|GMT|[ECM][SD]T)\b.*)$/i;

const pacificParts = new Intl.DateTimeFormat("en-US", {
  timeZone: PACIFIC,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

// The Pacific wall-clock reading of an instant, encoded as if it were UTC.
function pacificWallClock(ms: number): number {
  const p = Object.fromEntries(
    pacificParts.formatToParts(ms).map((x) => [x.type, Number(x.value)]),
  );
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

function fromPacificWallClock(wall: number): Date {
  // Second pass settles times near a daylight-saving change.
  let ms = wall;
  for (let i = 0; i < 2; i++) ms = wall - (pacificWallClock(ms) - ms);
  return new Date(ms);
}

export function parseDeadline(deadline: string | null | undefined): Date | null {
  const text = deadline?.replace(/\s+/g, " ").trim();
  if (!text || text.toUpperCase() === "TBD") return null;

  const cleaned = text
    .replace(PACIFIC_LABEL, "")
    .replace(/(\d)\s*([AP]M)\b/i, "$1 $2")
    .trim();

  if (OTHER_ZONE.test(cleaned)) {
    const exact = Date.parse(cleaned);
    return Number.isNaN(exact) ? null : new Date(exact);
  }

  // Read the wall-clock fields as UTC so the machine's zone can't leak in,
  // then shift them to the real Pacific instant.
  const isIsoDateTime = /^\d{4}-\d{2}-\d{2}T/.test(cleaned);
  const wall = Date.parse(isIsoDateTime ? `${cleaned}Z` : `${cleaned} UTC`);
  return Number.isNaN(wall) ? null : fromPacificWallClock(wall);
}

/** The Pacific calendar date (YYYY-MM-DD) of an instant. */
export function pacificDateString(d: Date): string {
  return new Date(pacificWallClock(d.getTime())).toISOString().slice(0, 10);
}
