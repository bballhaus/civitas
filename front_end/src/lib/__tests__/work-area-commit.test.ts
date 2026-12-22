import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  commitDraft,
  makeDeferredCommitHandler,
  makeOptimisticCommitHandler,
  removeWorkAreaKeepingLimit,
} from "../../app/onboarding/commit";
import { travelLimit } from "../geo-matching";
import type { OnboardingSnapshot } from "../../app/onboarding/types";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const snapshot = {
  specialties: [],
  capabilities: [],
  licenses: [],
  certifications: [],
  agencyRelationships: [],
  workAreas: [
    { id: "1", kind: "city", name: "Oakland", isHard: false, radiusMiles: null },
    { id: "2", kind: "city", name: "Fremont", isHard: false, radiusMiles: null },
  ],
} as unknown as OnboardingSnapshot;

const oakland = { kind: "city" as const, name: "Oakland", isHard: true, radiusMiles: 25 };

/** Records each request; the first is the slowest, so unordered writes show. */
function recordFetch() {
  const calls: { method: string; url: string; body: unknown }[] = [];
  let delay = 20;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const wait = delay;
    delay = 0;
    await new Promise((r) => setTimeout(r, wait));
    calls.push({ method: init.method!, url, body: init.body ? JSON.parse(init.body as string) : null });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  return calls;
}

function draftOf(start: OnboardingSnapshot) {
  let draft = start;
  const handler = makeDeferredCommitHandler((fn) => {
    draft = fn(draft);
  });
  return { handler, get: () => draft };
}

test("saving a profile edit sends only the city whose limit changed", async () => {
  const calls = recordFetch();
  const { handler, get } = draftOf(snapshot);
  await handler.updateWorkArea(oakland);
  assert.equal(calls.length, 0); // nothing saved until Save
  await commitDraft(snapshot, get());
  assert.deepEqual(calls, [{ method: "POST", url: "/api/profile/work-areas/", body: oakland }]);
});

test("switching a limit on and back off saves nothing", async () => {
  const calls = recordFetch();
  const { handler, get } = draftOf(snapshot);
  await handler.updateWorkArea(oakland);
  await handler.updateWorkArea({ ...oakland, isHard: false, radiusMiles: null });
  await commitDraft(snapshot, get());
  assert.deepEqual(calls, []);
});

test("removing a city and re-adding it with a limit keeps it", async () => {
  const calls = recordFetch();
  const { handler, get } = draftOf(snapshot);
  await handler.removeWorkArea("1");
  await handler.addWorkArea(oakland);
  await handler.removeWorkArea("2");
  await commitDraft(snapshot, get());
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
    "POST /api/profile/work-areas/",
    "DELETE /api/profile/work-areas/2/",
  ]);
});

test("the wizard saves quick switch flips in order", async () => {
  const calls = recordFetch();
  let current = snapshot;
  const handler = makeOptimisticCommitHandler((fn) => {
    current = fn(current);
  }, () => {});
  const first = handler.updateWorkArea(oakland);
  assert.equal(current.workAreas[0].isHard, true); // shows before it's saved
  await Promise.all([first, handler.updateWorkArea({ ...oakland, isHard: false, radiusMiles: null })]);
  assert.deepEqual(calls.map((c) => (c.body as typeof oakland).isHard), [true, false]);
});

test("removing a city leaves the travel limit as it was", async () => {
  const area = (id: string, name: string, isHard: boolean, radiusMiles: number | null) => ({ id, kind: "city", name, isHard, radiusMiles });
  const cases = [
    // The only city that stored the limit, then the one with the widest radius.
    [area("1", "Oakland", true, 30), area("2", "Fremont", false, null)],
    [area("1", "Oakland", true, 30), area("2", "Fremont", true, 10)],
  ];
  for (const workAreas of cases) {
    const calls = recordFetch();
    const start = { ...snapshot, workAreas };
    const { handler, get } = draftOf(start);
    await removeWorkAreaKeepingLimit(handler, workAreas, "1");
    assert.deepEqual(get().workAreas.map((w) => w.name), ["Fremont"]);
    assert.deepEqual(travelLimit(get().workAreas), { radiusMiles: 30 });
    await commitDraft(start, get());
    assert.deepEqual(calls.map((c) => c.method), ["POST", "DELETE"]);
  }

  // With no limit, removing a city changes nothing else.
  const calls = recordFetch();
  const { handler, get } = draftOf(snapshot);
  await removeWorkAreaKeepingLimit(handler, snapshot.workAreas, "1");
  await commitDraft(snapshot, get());
  assert.deepEqual(calls.map((c) => c.method), ["DELETE"]);
});
