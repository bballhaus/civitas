import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { haversineMiles, isWithinHardWorkAreas, matchWorkAreas, matchableLocation, resolveCaliforniaPlace } from "../geo-matching";

describe("geo-matching (California hierarchy + radius)", () => {
  it("matches a city inside a county work area", () => {
    const res = matchWorkAreas("Sunnyvale, CA", [
      { kind: "county", name: "Santa Clara County", isHard: true, radiusMiles: null },
    ]);
    assert.equal(res.matched, true);
    assert.equal(res.strength, "county");
    assert.ok(res.score >= 0.9);
  });

  it("matches a city inside a metro region work area", () => {
    const res = matchWorkAreas("Oakland, CA", [
      { kind: "region", name: "Bay Area", isHard: true, radiusMiles: null },
    ]);
    assert.equal(res.matched, true);
    assert.equal(res.strength, "region");
    assert.ok(res.score >= 0.85);
  });

  it("matches within radiusMiles using Haversine distance", () => {
    const res = matchWorkAreas("Fremont, CA", [
      { kind: "city", name: "San Jose", isHard: true, radiusMiles: 30 },
    ]);
    assert.equal(res.matched, true);
    assert.equal(res.strength, "radius");
    assert.ok((res.distanceMiles ?? 99) < 25);
  });

  it("rejects cities outside hard radiusMiles limit", () => {
    const res = matchWorkAreas("San Diego, CA", [
      { kind: "city", name: "San Jose", isHard: true, radiusMiles: 50 },
    ]);
    assert.equal(res.matched, false);
    assert.equal(res.score, 0);
  });

  it("matches statewide California work area even without ', CA' suffix", () => {
    const res = matchWorkAreas("Pasadena", [
      { kind: "state", name: "California", isHard: false, radiusMiles: null },
    ]);
    assert.equal(res.matched, true);
    assert.equal(res.strength, "state");
    assert.ok(res.score >= 0.85);
  });

  it("computes accurate Haversine distance between SF and San Jose", () => {
    const sf = resolveCaliforniaPlace("San Francisco");
    const sj = resolveCaliforniaPlace("San Jose");
    assert.ok(sf.coord && sj.coord);
    const miles = haversineMiles(sf.coord, sj.coord);
    assert.ok(miles > 38 && miles < 48, `Expected ~42 mi, got ${miles}`);
  });

  it("enforces radiusMiles strictly even when RFP is in the same county", () => {
    // Palo Alto to Gilroy is ~43 miles, both in Santa Clara County
    const res = matchWorkAreas("Gilroy, CA", [
      { kind: "city", name: "Palo Alto", radiusMiles: 15, isHard: true },
    ]);
    assert.equal(res.matched, false);
  });

  it("resolves city before county suffix in 'Palo Alto, Santa Clara County, CA'", () => {
    const place = resolveCaliforniaPlace("Palo Alto, Santa Clara County, CA");
    assert.equal(place.city, "palo alto");
    assert.equal(place.county?.name, "santa clara");
  });

  it("supports radius matching for Hollister → Gilroy within 25 miles", () => {
    const res = matchWorkAreas("Gilroy, CA", [
      { kind: "city", name: "Hollister", radiusMiles: 25, isHard: true },
    ]);
    assert.equal(res.matched, true);
    assert.equal(res.strength, "radius");
    assert.ok((res.distanceMiles ?? 999) <= 25);
  });

  it("does not falsely reject an unlisted city in the same county using county centroid under a tight radius", () => {
    const res = matchWorkAreas("Los Altos Hills, Santa Clara County, CA", [
      { kind: "city", name: "Palo Alto", radiusMiles: 10, isHard: true },
    ]);
    assert.equal(res.matched, true);
    assert.equal(res.strength, "nearby");
  });
});

describe("hard work area limits", () => {
  const oakland = { kind: "city" as const, name: "Oakland", isHard: true, radiusMiles: null };
  it("keeps other cities out of a hard city limit", () => {
    assert.equal(isWithinHardWorkAreas("Oakland, CA", [oakland]), true);
    assert.equal(isWithinHardWorkAreas("Fremont, CA", [oakland]), false);
  });
  it("allows nearby cities inside an explicit radius", () => {
    assert.equal(isWithinHardWorkAreas("Fremont, CA", [{ ...oakland, radiusMiles: 40 }]), true);
  });
  it("allows any city in a hard county limit", () => {
    const county = { kind: "county" as const, name: "Alameda County", isHard: true, radiusMiles: null };
    assert.equal(isWithinHardWorkAreas("Fremont, CA", [county]), true);
  });
});

describe("locations that don't name a place", () => {
  it("doesn't read street names or longer words as places", () => {
    assert.equal(resolveCaliforniaPlace("1200 Orange Avenue").county, undefined);
    assert.equal(resolveCaliforniaPlace("Lakewood, CA").county?.name === "lake", false);
    assert.equal(resolveCaliforniaPlace("500 Orange Ave, Oakland, CA").city, "oakland");
  });
  it("uses a city or county agency when the location can't be placed", () => {
    const streets = "Jefferson Street and Rubicon Street";
    assert.equal(matchableLocation(streets, "City of San Diego"), "City of San Diego");
    assert.equal(matchableLocation(streets, "Department of General Services"), null);
    assert.equal(matchableLocation("California", null), null);
    assert.equal(matchableLocation("Fresno, CA", "City of San Diego"), "Fresno, CA");
    assert.equal(matchableLocation("Dayton, OH", null), "Dayton, OH");
  });
});
