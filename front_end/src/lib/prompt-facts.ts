// Facts the models get wrong without help: the current date (they guess from
// training data, so deadlines come out a year off) and California contracting
// acronyms (they invent expansions). Append to any prompt that reasons about an
// RFP's deadline or requirements.
export function promptFacts(now: Date = new Date()): string {
  const today = now.toLocaleDateString("en-US", {
    timeZone: "America/Los_Angeles",
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  return `Facts to rely on:
- Today is ${today}. Work out all time remaining from this date.
- Timestamps ending in "Z" are UTC. Convert them to Pacific time (PST is UTC-8, PDT is UTC-7) before stating a date or time.
- DIR means registration with the California Department of Industrial Relations, required for public works. It is not a certification of business ownership.
- CSLB license classes: A is General Engineering, B is General Building, C-xx are specialty trades.
- SB is Small Business, DVBE is Disabled Veteran Business Enterprise, DBE is Disadvantaged Business Enterprise.
- There is no SBA certificate for a plain federal small business set-aside: firms certify their own size in SAM.gov, against the size standard for the RFP's NAICS code. 8(a), HUBZone, WOSB, EDWOSB and SDVOSB do need SBA certification. California's SB certification comes from the Department of General Services (DGS).
- If the RFP text doesn't state a requirement, say it isn't stated. Don't expand an acronym you aren't sure of, and don't guess a project's value.`;
}
