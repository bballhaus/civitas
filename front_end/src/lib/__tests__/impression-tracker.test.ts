import { test } from "node:test";
import assert from "node:assert/strict";
import { confirmImpression, endImpressionSession, observeImpression } from "../impression-tracker";

// Just enough browser for the tracker.
const sent: { visitId: string; items: { rfpId: string; position: number }[] }[] = [];
Object.assign(globalThis, {
  IntersectionObserver: class {
    observe() {}
    unobserve() {}
  },
  document: { visibilityState: "visible", addEventListener() {} },
  window: { addEventListener() {} },
  fetch: async (_url: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body));
    return new Response("{}");
  },
});

const card = (rfpId: string, view: string, position = 1) => {
  const el = {} as Element;
  const stop = observeImpression(el, { view, surface: "matches", rfpId, resultKey: "k", position, exploration: false });
  return { el, stop };
};

test("changing the filters starts a new visit and logs the card again", async () => {
  const before = [card("a", "loc=SD"), card("b", "loc=SD", 2)];
  for (const c of before) await confirmImpression(c.el);
  for (const c of before) c.stop();
  const after = card("b", "loc=LA", 1);
  await confirmImpression(after.el);
  await confirmImpression(after.el); // already logged in this visit

  assert.deepEqual(sent.map((s) => s.items[0].rfpId), ["a", "b", "b"]);
  assert.equal(sent[0].visitId, sent[1].visitId);
  assert.notEqual(sent[1].visitId, sent[2].visitId);
  after.stop();
});

test("leaving the page starts a new visit under the same filters", async () => {
  sent.length = 0;
  const c = card("a", "");
  await confirmImpression(c.el);
  endImpressionSession();
  await confirmImpression(c.el);
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].visitId, sent[1].visitId);
  c.stop();
});
