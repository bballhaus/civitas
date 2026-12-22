// Tagging, critique and embedding read an RFP, wait on a model, then write.
// A sync can amend the RFP in between, and saving a result for the old text
// would stick, because later passes skip rows that look finished.

import { and, eq, sql, type SQL } from "drizzle-orm";
import { rfpCache, type RfpCacheRow } from "@/db/schema";

/** The columns a caller has to read to use `unchangedSince`. */
export const rfpContentColumns = {
  id: rfpCache.id,
  title: rfpCache.title,
  description: rfpCache.description,
  deliverables: rfpCache.deliverables,
  naicsCodes: rfpCache.naicsCodes,
  scopeSummary: rfpCache.scopeSummary,
  raw: rfpCache.raw,
};

export type RfpContent = Pick<RfpCacheRow, keyof typeof rfpContentColumns>;

/**
 * WHERE clause for writing a result computed from `row`: matches only while the
 * RFP still has the text and codes that were read. A skipped row stays
 * unfinished, so the next pass picks it up.
 */
export function unchangedSince(row: RfpContent): SQL {
  const summary = (row.raw as { attachment_rollup?: { summary?: string } | null } | null)?.attachment_rollup?.summary;
  const json = (value: unknown) => (value == null ? null : JSON.stringify(value));
  return and(
    eq(rfpCache.id, row.id),
    eq(rfpCache.title, row.title),
    sql`${rfpCache.description} is not distinct from ${row.description}::text`,
    sql`${rfpCache.scopeSummary} is not distinct from ${row.scopeSummary}::text`,
    sql`to_jsonb(${rfpCache.deliverables}) is not distinct from ${json(row.deliverables)}::jsonb`,
    sql`to_jsonb(${rfpCache.naicsCodes}) is not distinct from ${json(row.naicsCodes)}::jsonb`,
    sql`${rfpCache.raw}->'attachment_rollup'->>'summary' is not distinct from ${summary ?? null}::text`,
  )!;
}
