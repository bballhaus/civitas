// Regression coverage for the manifest deadline formats we've seen in
// production. Assertions are exact instants, so they hold in any machine
// timezone (CI and Vercel run in UTC).
//
// Run with: npx tsx --test src/lib/__tests__/parse-deadline.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { pacificDateString, parseDeadline } from "../parse-deadline";

const cases: [string, string, string][] = [
  ["OpenGov ISO with Z", "2026-06-24T06:59:00.000Z", "2026-06-24T06:59:00.000Z"],
  ["ISO with offset", "2026-06-24T10:00:00-04:00", "2026-06-24T14:00:00.000Z"],
  ["BidSync PDT", "Apr 16, 2026 5:00:00 AM PDT", "2026-04-16T12:00:00.000Z"],
  ["Cal eProcure PDT", "04/09/2026 10:00AM PDT", "2026-04-09T17:00:00.000Z"],
  ["Cal eProcure PST", "01/09/2026 10:00AM PST", "2026-01-09T18:00:00.000Z"],
  ["Cal eProcure U+00A0", "04/03/2026\u00a0 4:00PM PDT", "2026-04-03T23:00:00.000Z"],
  ["noon", "04/09/2026 12:00PM PDT", "2026-04-09T19:00:00.000Z"],
  ["midnight", "04/09/2026 12:00AM PDT", "2026-04-09T07:00:00.000Z"],
  ["no zone label", "04/09/2026 2:00 PM", "2026-04-09T21:00:00.000Z"],
  ["zone-less ISO datetime", "2026-04-09T14:00", "2026-04-09T21:00:00.000Z"],
  ["ISO date only", "2026-04-09", "2026-04-09T07:00:00.000Z"],
  ["US date only", "04/09/2026", "2026-04-09T07:00:00.000Z"],
  ["morning after spring-forward", "03/08/2026 8:00AM PDT", "2026-03-08T15:00:00.000Z"],
  ["other explicit zone", "Apr 16, 2026 5:00 PM EDT", "2026-04-16T21:00:00.000Z"],
];

for (const [name, input, expected] of cases) {
  test(`parses ${name}`, () => {
    assert.equal(parseDeadline(input)?.toISOString(), expected);
  });
}

test("TBD / empty / null returns null", () => {
  for (const v of ["TBD", "tbd", "", "  ", null, undefined]) {
    assert.equal(parseDeadline(v), null);
  }
});

test("Garbage returns null instead of throwing", () => {
  assert.equal(parseDeadline("not a date"), null);
});

test("pacificDateString keeps a 5 PM Pacific deadline on its own day", () => {
  assert.equal(pacificDateString(parseDeadline("04/09/2026 5:00PM PDT")!), "2026-04-09");
  assert.equal(pacificDateString(parseDeadline("2026-04-09")!), "2026-04-09");
});
