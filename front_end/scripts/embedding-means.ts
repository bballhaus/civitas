// Recompute src/data/embedding-means.json, the averages that
// lib/scope-similarity.ts subtracts. NAICS titles stand in for the terms
// vendors use; RFPs come from rfp_cache (read-only).
//
//   npx tsx --env-file=.env.local scripts/embedding-means.ts
//
// Rerun after changing the embedding model or buildRfpEmbeddingText, then
// recheck UNRELATED and CLOSE in lib/scope-similarity.ts and bump MODEL_VERSION.

import { writeFileSync } from "fs";
import { isNotNull } from "drizzle-orm";
import { db } from "../src/db/client";
import { rfpCache } from "../src/db/schema";
import { NAICS_ENTRIES } from "../src/data/filter-options";
import { embedBatch } from "../src/lib/embeddings";

const mean = (vectors: number[][]) =>
  vectors[0].map((_, i) => Number((vectors.reduce((s, v) => s + v[i], 0) / vectors.length).toFixed(5)));

async function main() {
  const rfps = await db.select({ e: rfpCache.embedding }).from(rfpCache).where(isNotNull(rfpCache.embedding));
  // Sector 92 is government itself, not work a vendor does.
  const titles = NAICS_ENTRIES.filter((e) => !e.code.startsWith("92")).map((e) => e.title);
  const out = { vendorTerm: mean(await embedBatch(titles)), rfp: mean(rfps.map((r) => r.e!)) };
  writeFileSync("src/data/embedding-means.json", JSON.stringify(out) + "\n");
  console.log(`averaged ${titles.length} NAICS titles and ${rfps.length} RFPs`);
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
