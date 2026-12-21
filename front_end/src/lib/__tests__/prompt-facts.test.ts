import test from "node:test";
import assert from "node:assert/strict";
import { promptFacts } from "../prompt-facts";

test("promptFacts states today's date in Pacific time", () => {
  // 02:00 UTC on Dec 22 is still Dec 21 in California.
  const facts = promptFacts(new Date("2026-12-22T02:00:00Z"));
  assert.match(facts, /Today is Monday, December 21, 2026\./);
});
