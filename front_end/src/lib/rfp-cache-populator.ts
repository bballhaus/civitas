// rfp_cache populator (Architecture-v2 § 3, § 11).
//
// Reads v2 webscraping manifests from S3 and upserts into the rfp_cache
// Postgres table so the v2 matcher (matching-v2.ts) has data to score
// against. The matcher operates on the Drizzle schema; this module is
// the bridge between scrapes that land in S3 and the relational shape
// the matcher expects.
//
// Idempotent: keyed on rfp_cache.id (the same id used in S3 manifests).
// Safe to re-run; ON CONFLICT DO UPDATE replaces the row.
//
// Usage:
//   - CLI (one-off backfill / cron):
//       npx tsx src/lib/rfp-cache-populator.ts
//   - From server code (e.g. wired into GET /api/events for write-through):
//       await populateRfpCacheFromV2Manifests();

import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import { db } from "@/db/client";
import { rfpCache, rfpBidders } from "@/db/schema";
import { getS3Client, getBucket, getObjectJSON } from "@/lib/s3";
import { withOfficialNaics } from "@/lib/official-naics";
import { pacificDateString, parseDeadline } from "@/lib/parse-deadline";
import { requiredLicenses } from "@/lib/license-classes";
import { sql, type SQL } from "drizzle-orm";

// Same shape as the V2EnrichedEvent in app/api/events/route.ts. Repeated
// here so the populator can live without depending on Next.js route code.
export interface V2EnrichedEvent {
  id: string;
  source_id: string;
  source_event_id: string;
  source_url: string;
  status: "open" | "closed";
  title: string;
  description: string;
  agency: string;
  location: string;
  deadline: string;
  estimated_value: string;
  industry: string;
  procurement_type: string;
  naics_codes: string[];
  /** Codes the agency itself published (SAM.gov). */
  official_naics_codes?: string[];
  capabilities: string[];
  certifications: string[];
  licenses_required?: string[]; // absent on older manifests
  contact: { name?: string; email?: string; phone?: string };
  attachment_urls: string[];
  mirrored_attachments?: { filename: string; s3_key: string; original_url?: string | null }[];
  clearances_required: string[];
  set_aside_types: string[];
  deliverables: string[];
  contract_duration: string | null;
  evaluation_criteria: string[];
  attachment_rollup: {
    summary: string;
    text: string;
    pdfsProcessed: string[];
  } | null;
  posted_date: string | null;
  scraped_at: string;
  // Optional market-intel fields (PlanetBids). Manifests vary by source.
  prospective_bidders?: { name: string; classification?: string }[];
  bid_results?: {
    name: string;
    bid_amount?: number;
    responsive?: boolean;
  }[];
  award?: { winner: string; winning_bid?: number };
  incumbent_vendor?: string;
  requires_past_gov_experience?: boolean;
  // LLM-extracted dates from attachment PDFs. Each entry may be absent or null.
  // See webscraping/v2/models.py KeyDates.
  key_dates?: {
    qa_deadline?: KeyDateEntry | null;
    qa_response_date?: KeyDateEntry | null;
    prebid_meeting_at?: KeyDateEntry | null;
    site_visit_at?: KeyDateEntry | null;
    award_date?: KeyDateEntry | null;
    contract_start?: KeyDateEntry | null;
    contract_end?: KeyDateEntry | null;
  };
}

interface KeyDateEntry {
  value: string;
  snippet?: string | null;
}

export interface V2Manifest {
  source_id: string;
  source_name: string;
  updated_at: string;
  total_events: number;
  events: V2EnrichedEvent[];
}

// Cents conversion helper for monetary fields. Source values are dollars.
function dollarsToCents(usd: number | undefined | null): number | null {
  if (usd == null || Number.isNaN(usd)) return null;
  return Math.round(usd * 100);
}

// Parse "$5M", "$1,500,000", "Estimated: $250,000-$500,000". Returns the
// max when ranges appear. Falls back to null on anything weird.
function parseEstimatedUsd(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[,$\s]/g, "");
  const match = cleaned.match(/(\d+(?:\.\d+)?)\s*([KMB])?/gi);
  if (!match) return null;
  // Take the largest number — handles "$5M-$10M" → 10M.
  let best = 0;
  for (const tok of match) {
    const m = tok.match(/(\d+(?:\.\d+)?)([KMB])?/i);
    if (!m) continue;
    let v = parseFloat(m[1]);
    const suffix = (m[2] || "").toUpperCase();
    if (suffix === "K") v *= 1_000;
    else if (suffix === "M") v *= 1_000_000;
    else if (suffix === "B") v *= 1_000_000_000;
    best = Math.max(best, v);
  }
  return best > 0 ? Math.round(best) : null;
}

// Strip NUL bytes (U+0000) from any string anywhere in a value tree. Postgres
// JSONB cannot store \u0000 — it errors with code 22P05. Real upstream cause
// is malformed OCR / PDF text that occasionally contains stray null bytes;
// scrubbing them at the cache boundary is the cheapest fix.
function scrubNullBytes<T>(value: T): T {
  if (value == null) return value;
  if (typeof value === "string") {
    return (value.includes("\u0000") ? value.replace(/\u0000/g, "") : value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((v) => scrubNullBytes(v)) as unknown as T;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubNullBytes(v);
    }
    return out as T;
  }
  return value;
}

// Parse a KeyDateEntry's value into a Date suitable for Postgres timestamptz.
// LLM emits ISO date (YYYY-MM-DD) or datetime (YYYY-MM-DDTHH:MM). Falls back
// to parseDeadline (which handles a few extra portal-style formats) so weird
// LLM outputs don't black-hole the whole upsert.
function parseKeyDateTs(entry: KeyDateEntry | null | undefined): Date | null {
  if (!entry?.value) return null;
  return parseDeadline(entry.value);
}

// Same idea but as a YYYY-MM-DD string (for `date` columns). Postgres
// accepts ISO dates directly; null otherwise.
function parseKeyDateDate(entry: KeyDateEntry | null | undefined): string | null {
  const ts = parseKeyDateTs(entry);
  if (!ts) return null;
  // Pacific YYYY-MM-DD. We're dropping the time component intentionally —
  // these columns are `date`, not `timestamp`.
  return pacificDateString(ts);
}

// Build the per-date sources jsonb. Only includes fields the LLM populated;
// null/absent entries are omitted so we don't store noisy {"qa_deadline": null}
// payloads.
function buildKeyDatesSources(
  kd: V2EnrichedEvent["key_dates"] | undefined,
): Record<string, { value: string; snippet: string | null }> | null {
  if (!kd) return null;
  const out: Record<string, { value: string; snippet: string | null }> = {};
  for (const [field, entry] of Object.entries(kd)) {
    if (entry?.value) {
      out[field] = { value: entry.value, snippet: entry.snippet ?? null };
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function eventToCacheRow(eRaw: V2EnrichedEvent) {
  // Scrub once at the top so both the typed columns AND the raw JSONB
  // payload are clean. Any unsanitized string from upstream will otherwise
  // surface as 22P05 on insert.
  const e = scrubNullBytes(eRaw);
  return {
    id: e.id,
    sourceId: e.source_id,
    title: e.title,
    description: e.description ?? null,
    agency: e.agency ?? null,
    location: e.location ?? null,
    deadline: parseDeadline(e.deadline),
    estimatedValueUsd: parseEstimatedUsd(e.estimated_value),
    capabilities: e.capabilities ?? null,
    naicsCodes: e.naics_codes ? withOfficialNaics(e, e.naics_codes.filter((c) => !e.official_naics_codes?.includes(c))) : null,
    certificationsRequired: e.certifications ?? null,
    licensesRequired: requiredLicenses(e),
    setAsideLockout: e.set_aside_types ?? null,
    deliverables: e.deliverables ?? null,
    requiresPastGovExp: e.requires_past_gov_experience ?? null,
    incumbentVendor: e.incumbent_vendor ?? null,
    incumbentContractEnd: null,
    qaDeadline: parseKeyDateTs(e.key_dates?.qa_deadline),
    qaResponseDate: parseKeyDateDate(e.key_dates?.qa_response_date),
    prebidMeetingAt: parseKeyDateTs(e.key_dates?.prebid_meeting_at),
    siteVisitAt: parseKeyDateTs(e.key_dates?.site_visit_at),
    awardDate: parseKeyDateDate(e.key_dates?.award_date),
    contractStart: parseKeyDateDate(e.key_dates?.contract_start),
    contractEnd: parseKeyDateDate(e.key_dates?.contract_end),
    keyDatesSources: buildKeyDatesSources(e.key_dates),
    prospectiveBidderCount: e.prospective_bidders?.length ?? null,
    bidCount: e.bid_results?.length ?? null,
    bidAmountsCents:
      e.bid_results
        ?.map((b) => dollarsToCents(b.bid_amount))
        .filter((c): c is number => c != null) ?? null,
    winningBidCents: dollarsToCents(e.award?.winning_bid),
    winningVendorFingerprint: null, // resolved later by vendor index
    embedding: null, // populated by refreshRfpEmbeddings()
    raw: e as unknown as Record<string, unknown>,
    refreshedAt: new Date(),
  };
}

async function listSourcePrefixes(s3: ReturnType<typeof getS3Client>, bucket: string) {
  const cmd = new ListObjectsV2Command({
    Bucket: bucket,
    Prefix: "scrapes/v2/manifests/",
    Delimiter: "/",
  });
  const resp = await s3.send(cmd);
  return resp.CommonPrefixes?.map((p) => p.Prefix).filter((p): p is string => !!p) ?? [];
}

export interface PopulatorResult {
  manifestsRead: number;
  eventsTotal: number;
  rowsUpserted: number;
  biddersInserted: number;
}

export async function populateRfpCacheFromV2Manifests(): Promise<PopulatorResult> {
  const s3 = getS3Client();
  const bucket = getBucket();
  const prefixes = await listSourcePrefixes(s3, bucket);

  let manifestsRead = 0;
  let eventsTotal = 0;
  let rowsUpserted = 0;
  let biddersInserted = 0;

  for (const prefix of prefixes) {
    const key = `${prefix}latest.json`;
    const manifest = await getObjectJSON<V2Manifest>(key);
    if (!manifest || !Array.isArray(manifest.events)) continue;
    manifestsRead += 1;
    eventsTotal += manifest.events.length;

    const result = await mirrorOneManifest(manifest);
    rowsUpserted += result.rowsUpserted;
    biddersInserted += result.biddersInserted;
  }

  return { manifestsRead, eventsTotal, rowsUpserted, biddersInserted };
}

// Single-source variant. Used by the scrape Lambda post-batch trigger so we
// only re-read the manifest that just changed instead of sweeping every
// prefix in S3 after each batch.
export async function loadAndMirrorOneSource(
  sourceId: string,
): Promise<PopulatorResult> {
  const key = `scrapes/v2/manifests/${sourceId}/latest.json`;
  const manifest = await getObjectJSON<V2Manifest>(key);
  if (!manifest || !Array.isArray(manifest.events)) {
    return { manifestsRead: 0, eventsTotal: 0, rowsUpserted: 0, biddersInserted: 0 };
  }
  const result = await mirrorOneManifest(manifest);
  return {
    manifestsRead: 1,
    eventsTotal: manifest.events.length,
    rowsUpserted: result.rowsUpserted,
    biddersInserted: result.biddersInserted,
  };
}

// One manifest worth of upserts. Extracted so both the CLI populator and
// the live `/api/events/` write-through can share the same SQL — and so
// the per-manifest loop above stays readable.
//
// `raw` keeps the codes each manifest came with, so comparing it with the new
// manifest shows whether the source changed. The naics_codes column can't: the
// tagger and the critic rewrite it.
const codesIn = (raw: SQL, key: string) =>
  sql`coalesce(nullif(${raw}->${sql.raw(`'${key}'`)}, 'null'::jsonb), '[]'::jsonb)`;
const oldRaw = sql`${rfpCache.raw}`;
const newRaw = sql`excluded.raw`;

// Codes the agency published win. Without any, go by the ones the scraper read.
const sourceNaicsChanged = sql`(
  ${codesIn(newRaw, "official_naics_codes")} <> ${codesIn(oldRaw, "official_naics_codes")}
  or (
    ${codesIn(newRaw, "official_naics_codes")} = '[]'::jsonb
    and ${codesIn(newRaw, "naics_codes")} <> ${codesIn(oldRaw, "naics_codes")}
  )
)`;

// What the tagger reads (toInputs in rfp-tagger.ts). If an amendment changes it,
// the old tags may describe different work.
const taggerInputsChanged = sql`(
  ${rfpCache.title} is distinct from excluded.title
  or ${rfpCache.description} is distinct from excluded.description
  or ${rfpCache.raw}->'attachment_rollup'->>'summary' is distinct from excluded.raw->'attachment_rollup'->>'summary'
)`;

// Otherwise keep the tagged and corrected codes.
const needsRetag = sql`(${sourceNaicsChanged} or ${taggerInputsChanged})`;

const nextNaicsCodes = sql`case when ${needsRetag} or ${rfpCache.scopeSummary} is null or array_length(${rfpCache.naicsCodes}, 1) is null then excluded.naics_codes else ${rfpCache.naicsCodes} end`;

// Whether anything buildRfpEmbeddingText reads is different in the new row.
// Keep the two in step: a field missing here leaves Specialty scoring old text.
const embeddingInputsChanged = sql`(
  ${needsRetag}
  or ${rfpCache.deliverables} is distinct from excluded.deliverables
  or ${rfpCache.naicsCodes} is distinct from (${nextNaicsCodes})
)`;

export async function mirrorOneManifest(
  manifest: V2Manifest,
): Promise<{ rowsUpserted: number; biddersInserted: number }> {
  let rowsUpserted = 0;
  let biddersInserted = 0;

  const BATCH = 50;
  for (let i = 0; i < manifest.events.length; i += BATCH) {
    const slice = manifest.events.slice(i, i + BATCH);
    const rows = slice.map(eventToCacheRow);

    await db
      .insert(rfpCache)
      .values(rows)
      .onConflictDoUpdate({
        target: rfpCache.id,
        set: {
          sourceId: sql`excluded.source_id`,
          title: sql`excluded.title`,
          description: sql`excluded.description`,
          agency: sql`excluded.agency`,
          location: sql`excluded.location`,
          deadline: sql`excluded.deadline`,
          estimatedValueUsd: sql`excluded.estimated_value_usd`,
          capabilities: sql`excluded.capabilities`,
          // Clearing the summary and audit date gets the row tagged and checked
          // again.
          naicsCodes: nextNaicsCodes,
          scopeSummary: sql`case when ${needsRetag} then null else ${rfpCache.scopeSummary} end`,
          naicsCritiquedAt: sql`case when ${needsRetag} then null else ${rfpCache.naicsCritiquedAt} end`,
          certificationsRequired: sql`excluded.certifications_required`,
          licensesRequired: sql`excluded.licenses_required`,
          setAsideLockout: sql`excluded.set_aside_lockout`,
          deliverables: sql`excluded.deliverables`,
          requiresPastGovExp: sql`excluded.requires_past_gov_exp`,
          incumbentVendor: sql`excluded.incumbent_vendor`,
          qaDeadline: sql`excluded.qa_deadline`,
          qaResponseDate: sql`excluded.qa_response_date`,
          prebidMeetingAt: sql`excluded.prebid_meeting_at`,
          siteVisitAt: sql`excluded.site_visit_at`,
          awardDate: sql`excluded.award_date`,
          contractStart: sql`excluded.contract_start`,
          contractEnd: sql`excluded.contract_end`,
          keyDatesSources: sql`excluded.key_dates_sources`,
          prospectiveBidderCount: sql`excluded.prospective_bidder_count`,
          bidCount: sql`excluded.bid_count`,
          bidAmountsCents: sql`excluded.bid_amounts_cents`,
          winningBidCents: sql`excluded.winning_bid_cents`,
          raw: sql`excluded.raw`,
          refreshedAt: sql`excluded.refreshed_at`,
          // Clear the embedding only when its text changed, so the next
          // refreshRfpEmbeddings() redoes that row and no others.
          embedding: sql`case when ${embeddingInputsChanged} then null else ${rfpCache.embedding} end`,
        },
      });
    rowsUpserted += rows.length;

    const bidderRows: {
      rfpId: string;
      vendorFingerprint: string | null;
      vendorName: string;
      role: "prospective" | "bidder" | "winner";
      bidAmountCents: number | null;
      responsive: boolean | null;
      classification: string | null;
    }[] = [];
    for (const e of slice) {
      // Some PlanetBids manifests have prospective_bidders entries with
      // null or empty name strings. rfp_bidders.vendor_name is NOT NULL,
      // so skip those rather than blow up the entire batch.
      for (const b of e.prospective_bidders ?? []) {
        const name = b?.name?.trim();
        if (!name) continue;
        bidderRows.push({
          rfpId: e.id,
          vendorFingerprint: null,
          vendorName: name,
          role: "prospective",
          bidAmountCents: null,
          responsive: null,
          classification: b.classification ?? null,
        });
      }
      for (const b of e.bid_results ?? []) {
        const name = b?.name?.trim();
        if (!name) continue;
        bidderRows.push({
          rfpId: e.id,
          vendorFingerprint: null,
          vendorName: name,
          role: "bidder",
          bidAmountCents: dollarsToCents(b.bid_amount),
          responsive: b.responsive ?? null,
          classification: null,
        });
      }
      const winnerName = e.award?.winner?.trim();
      if (winnerName) {
        bidderRows.push({
          rfpId: e.id,
          vendorFingerprint: null,
          vendorName: winnerName,
          role: "winner",
          bidAmountCents: dollarsToCents(e.award?.winning_bid),
          responsive: true,
          classification: null,
        });
      }
    }
    if (bidderRows.length > 0) {
      await db.delete(rfpBidders).where(
        sql`${rfpBidders.rfpId} IN (${sql.join(
          slice.map((e) => sql`${e.id}`),
          sql`, `,
        )})`,
      );
      await db.insert(rfpBidders).values(bidderRows);
      biddersInserted += bidderRows.length;
    }
  }

  return { rowsUpserted, biddersInserted };
}

// CLI entry — `npx tsx src/lib/rfp-cache-populator.ts`
const isCli =
  typeof require !== "undefined" && require.main === module;
if (isCli) {
  populateRfpCacheFromV2Manifests()
    .then((r) => {
      console.log("[rfp-cache] populator finished:", r);
      process.exit(0);
    })
    .catch((err) => {
      console.error("[rfp-cache] populator failed:", err);
      process.exit(1);
    });
}
