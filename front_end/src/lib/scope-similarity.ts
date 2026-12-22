// How closely a vendor's own words ("Stormwater drainage") match what an RFP
// asks for, from the Voyage embeddings of each.
//
// Raw cosine barely separates trades: every short phrase shares a lot with
// every other, and every RFP with every other RFP, so related and unrelated
// pairs all land between 0.55 and 0.75. Subtracting the average vector of each
// side removes what they share and leaves what's specific.

import means from "@/data/embedding-means.json";

// Centered cosine that scores 0 and 1. Set from 513 RFPs against a quarter of
// the NAICS titles (2026-12-21): 90% of unrelated pairs are below 0.09, and
// the closest tenth of same-industry pairs are above 0.42.
const UNRELATED = 0.1;
const CLOSE = 0.4;

/** Center on the mean and scale to length 1, so a dot product is the cosine. */
function centered(v: number[], mean: number[]): number[] {
  const d = v.map((x, i) => x - mean[i]);
  const norm = Math.sqrt(d.reduce((s, x) => s + x * x, 0));
  return norm === 0 ? d : d.map((x) => x / norm);
}

// Rescoring compares the same vectors hundreds of times.
const cache = new WeakMap<number[], number[]>();
function cachedCentered(v: number[], mean: number[]): number[] {
  let c = cache.get(v);
  if (!c) cache.set(v, (c = centered(v, mean)));
  return c;
}

/** 0 (unrelated) to 1 (closely related). */
export function scopeSimilarity(vendorTerm: number[], rfp: number[]): number {
  const a = cachedCentered(vendorTerm, means.vendorTerm);
  const b = cachedCentered(rfp, means.rfp);
  let cosine = 0;
  for (let i = 0; i < a.length; i++) cosine += a[i] * b[i];
  return Math.max(0, Math.min(1, (cosine - UNRELATED) / (CLOSE - UNRELATED)));
}

/** The vendor's term closest to the RFP's scope. Null if either side has no embedding. */
export function closestTerm(
  terms: { value: string; embedding: number[] | null }[],
  rfp: number[] | null,
): { value: string; similarity: number } | null {
  if (!rfp) return null;
  let best: { value: string; similarity: number } | null = null;
  for (const t of terms) {
    if (!t.embedding) continue;
    const similarity = scopeSimilarity(t.embedding, rfp);
    if (!best || similarity > best.similarity) best = { value: t.value, similarity };
  }
  return best;
}
