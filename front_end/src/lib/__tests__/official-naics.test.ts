import test from "node:test";
import assert from "node:assert/strict";
import { withOfficialNaics } from "../official-naics";

test("the agency's code stays primary over the LLM's pick", () => {
  const raw = { official_naics_codes: ["237310"] };
  assert.deepEqual(withOfficialNaics(raw, ["238210", "237310"]), ["237310", "238210"]);
});

test("a published code outside the catalog is kept but not primary", () => {
  const raw = { official_naics_codes: ["999999"] };
  assert.deepEqual(withOfficialNaics(raw, ["238210"]), ["238210", "999999"]);
});

test("sources without published codes keep the LLM's", () => {
  assert.deepEqual(withOfficialNaics({}, ["238210"]), ["238210"]);
  assert.deepEqual(withOfficialNaics(null, ["238210"]), ["238210"]);
});
