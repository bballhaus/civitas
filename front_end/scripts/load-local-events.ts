// Load scraper `--json-out` files straight into rfp_cache, then tag and embed.
//
//   npx tsx --env-file=.env.local scripts/load-local-events.ts <dir-or-file>...
//
// Lets you work with fresh RFPs without writing to S3. Refuses to run against a
// non-local database unless ALLOW_DB_HOST names that exact host. There it only
// adds RFPs that aren't in the cache yet: --skip-enrich output has no PDF data,
// so upserting it over an enriched row would blank the row's requirements.
// Existing rows only get a new deadline.
import { readFileSync, readdirSync, statSync } from "fs";
import path from "path";
import { eq, inArray } from "drizzle-orm";
import { db } from "../src/db/client";
import { rfpCache } from "../src/db/schema";
import { eventToCacheRow, mirrorOneManifest, type V2EnrichedEvent } from "../src/lib/rfp-cache-populator";
import { tagUntaggedRfps } from "../src/lib/rfp-tagger";
import { refreshRfpEmbeddings } from "../src/lib/embeddings";
import { rebuildAllMatchState } from "../src/lib/match-rescore";

async function keepNewOnly(events: V2EnrichedEvent[]): Promise<V2EnrichedEvent[]> {
  const existing = await db
    .select({ id: rfpCache.id, deadline: rfpCache.deadline })
    .from(rfpCache)
    .where(inArray(rfpCache.id, events.map((e) => e.id)));
  const known = new Map(existing.map((r) => [r.id, r.deadline]));
  let moved = 0;
  for (const e of events) {
    if (!known.has(e.id)) continue;
    const next = eventToCacheRow(e).deadline;
    if (!next || next.getTime() === known.get(e.id)?.getTime()) continue;
    await db.update(rfpCache).set({ deadline: next }).where(eq(rfpCache.id, e.id));
    moved++;
  }
  console.log(`  ${known.size} already loaded (${moved} deadlines updated)`);
  return events.filter((e) => !known.has(e.id));
}

async function main() {
  const host = new URL(process.env.DATABASE_URL ?? "").hostname;
  const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(host);
  if (!isLocal && process.env.ALLOW_DB_HOST !== host) {
    throw new Error(`Refusing to load into non-local database host "${host}"`);
  }
  const files = process.argv.slice(2).flatMap((p) =>
    statSync(p).isDirectory()
      ? readdirSync(p).filter((f) => f.endsWith(".json")).map((f) => path.join(p, f))
      : [p],
  );
  const bySource = new Map<string, V2EnrichedEvent[]>();
  for (const f of files) {
    for (const e of JSON.parse(readFileSync(f, "utf8")) as V2EnrichedEvent[]) {
      bySource.set(e.source_id, [...(bySource.get(e.source_id) ?? []), e]);
    }
  }
  for (const [source_id, all] of bySource) {
    let events = [...new Map(all.map((e) => [e.id, e])).values()];
    if (!isLocal) events = await keepNewOnly(events);
    const { rowsUpserted } = await mirrorOneManifest({
      source_id, source_name: source_id, updated_at: new Date().toISOString(),
      total_events: events.length, events,
    });
    console.log(`${source_id}: ${rowsUpserted}`);
  }
  if (process.env.SKIP_LLM !== "1") {
    console.log("tagged:", await tagUntaggedRfps(2000));
    let total = 0;
    for (let n; (n = await refreshRfpEmbeddings(500)) > 0; ) total += n;
    console.log("embedded:", total);
  }
  console.log("rescored:", await rebuildAllMatchState());
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
