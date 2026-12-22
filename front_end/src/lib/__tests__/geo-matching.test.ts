import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { haversineMiles, isWithinTravelLimit, matchWorkAreas, matchableLocation, resolveCaliforniaPlace, travelLimit } from "../geo-matching";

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

describe("travel limit", () => {
  const place = (kind: string, name: string) => ({ kind, name, isHard: true, radiusMiles: null });
  const oakland = place("city", "Oakland");
  it("keeps to the listed cities at 0 miles", () => {
    assert.equal(isWithinTravelLimit("Oakland, CA", [oakland], 0), true);
    assert.equal(isWithinTravelLimit("Fremont, CA", [oakland], 0), false);
  });
  it("allows cities within the radius", () => {
    assert.equal(isWithinTravelLimit("Fremont, CA", [oakland], 40), true);
  });
  it("allows anywhere inside a listed county or region, even past the radius from its middle", () => {
    assert.equal(isWithinTravelLimit("Fremont, CA", [place("county", "Alameda County")], 0), true);
    assert.equal(isWithinTravelLimit("Fremont, CA", [place("county", "Alameda County")], 1), true);
    assert.equal(isWithinTravelLimit("Fremont, CA", [place("region", "Bay Area")], 10), true);
  });
  it("holds a county-only RFP to the radius unless a listed place is in that county", () => {
    assert.equal(isWithinTravelLimit("Alameda County, CA", [oakland], 0), true);
    assert.equal(isWithinTravelLimit("Marin County, CA", [oakland], 5), false);
    assert.equal(isWithinTravelLimit("Marin County, CA", [oakland], 40), true);
  });
  it("reads San Francisco Bay Area as the region, not the city", () => {
    assert.equal(isWithinTravelLimit("San Francisco Bay Area, CA", [oakland], 0), true);
    assert.equal(isWithinTravelLimit("San Francisco, CA", [oakland], 0), false);
    assert.equal(resolveCaliforniaPlace("Oakland, San Francisco Bay Area").city, "oakland");
    assert.equal(resolveCaliforniaPlace("Greater Los Angeles").region, "greater los angeles");
  });
  it("matches the same region under another name, and ignores extra spaces", () => {
    assert.equal(isWithinTravelLimit("Greater LA, CA", [place("metro", "Greater Los Angeles")], 0), true);
    assert.equal(isWithinTravelLimit("Bay Area, CA", [place("metro", "Greater Los Angeles")], 0), false);
    for (const text of ["Bay  Area, CA", "Bay-Area, CA", "San Francisco  Bay Area"]) {
      assert.equal(resolveCaliforniaPlace(text).region, "bay area", text);
    }
  });
  it("doesn't rule out an RFP that names only the region a listed place is in", () => {
    assert.equal(isWithinTravelLimit("Bay Area, California", [oakland], 0), true);
    assert.equal(isWithinTravelLimit("Bay Area, California", [place("city", "San Diego")], 30), false);
  });
  it("reads older city-by-city limits as one limit", () => {
    const row = (isHard: boolean, radiusMiles: number | null) => ({ isHard, radiusMiles });
    assert.equal(travelLimit([row(false, null), row(false, 25)]), null);
    assert.deepEqual(travelLimit([row(false, null), row(true, null)]), { radiusMiles: 0 });
    assert.deepEqual(travelLimit([row(true, null), row(true, 25), row(true, 40)]), { radiusMiles: 40 });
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
