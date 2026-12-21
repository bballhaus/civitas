// Seed a demo contractor (the fictional Sierra West Infrastructure profile in
// docs/Example-Test-Profiles.md) into the LOCAL database.
//
//   npx tsx --env-file=.env.local scripts/seed-demo-profile.ts
//
// Local sign-in: sierrawest / LocalDemo!2026
import { eq } from "drizzle-orm";
import { db } from "../src/db/client";
import * as t from "../src/db/schema";
import { hashPassword } from "../src/lib/auth";
import { rescoreUserMatches } from "../src/lib/match-rescore";

async function main() {
  const host = new URL(process.env.DATABASE_URL ?? "").hostname;
  if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) {
    throw new Error(`Refusing to seed non-local database host "${host}"`);
  }
  await db.delete(t.users).where(eq(t.users.username, "sierrawest"));
  const [{ id: userId }] = await db.insert(t.users).values({
    username: "sierrawest", email: "demo@sierrawest.test", emailVerified: true,
    passwordHash: await hashPassword("LocalDemo!2026"),
  }).returning({ id: t.users.id });
  await db.insert(t.profiles).values({
    userId, companyName: "Sierra West Infrastructure", yearFounded: 2009, employeeBand: "11-50",
    scopeMinUsd: 250_000, scopeMaxUsd: 10_000_000, durationPref: "any", complexityPref: "any_with_subs",
    primeVsSub: ["prime", "sub"], govExperience: ["local", "state"],
    naicsCodes: ["236220", "237310", "237990", "238990"], onboardedAt: new Date(), completenessScore: 100,
  });
  await db.insert(t.specialties).values(
    ["Highway, Street, and Bridge Construction", "Commercial and Institutional Building Construction"]
      .map((value) => ({ userId, value })));
  await db.insert(t.capabilities).values(
    ["Roadway and bridge construction", "ADA sidewalk installation", "Concrete foundations",
     "Stormwater drainage", "Public facility renovation", "Grading and paving"]
      .map((value) => ({ userId, value })));
  await db.insert(t.licenses).values(["A", "B", "DIR"].map((licenseClass) => ({ userId, licenseClass })));
  await db.insert(t.certifications).values([
    { userId, canonicalId: "sb", displayName: "Small Business (SB)", kind: "hard" },
    { userId, canonicalId: "dbe", displayName: "Disadvantaged Business Enterprise (DBE)", kind: "hard" },
  ]);
  await db.insert(t.workAreas).values(
    ["Sacramento", "Santa Clara", "Alameda", "San Joaquin", "Stanislaus", "Fresno"]
      .map((name) => ({ userId, kind: "county", name })));
  await db.insert(t.agencyRelationships).values([
    { userId, agencyCanonical: "caltrans", agencyDisplay: "Caltrans", role: "prime", contractCount: 1 },
    { userId, agencyCanonical: "sacramento_public_works", agencyDisplay: "City of Sacramento", role: "prime", contractCount: 1 },
  ]);
  console.log(await rescoreUserMatches(userId));
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
