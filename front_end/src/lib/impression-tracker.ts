/**
 * Client side of the match learning log (docs/Matching-Finetuning.md § 3.1).
 *
 * Reports a match card as shown only once at least half of it has been on
 * screen for a second. A card the user never scrolled to must not be logged:
 * training treats "shown, no action" as a weak negative.
 *
 * Separate from the `rfp_impression` KPI event, which counts the top 25 of
 * the list whether or not they were visible. Best-effort: failures are dropped.
 */
"use client";

const ENDPOINT = "/api/match/impressions";
const VISIBLE_RATIO = 0.5;
const DWELL_MS = 1_000;
const FLUSH_DELAY_MS = 3_000;
const CONFIRM_TIMEOUT_MS = 1_000;
const MAX_BATCH = 50; // matches kpi.maxBatchSize in civitas.config.json

interface ShownCard {
  /** Identifies the filters and sort in effect. A new view starts a new visit. */
  view: string;
  /** "matches_sub" when the list shows and ranks by the subcontractor score. */
  surface: "matches" | "matches_sub";
  rfpId: string;
  /** Result on display. The server skips the row if it has since changed. */
  resultKey: string;
  /** 1 = top of the list. */
  position: number;
  /** Placed by the exploration policy rather than by its score. */
  exploration: boolean;
}

let observer: IntersectionObserver | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let queue: (ShownCard & { visitId: string | null })[] = [];
// Groups the cards that were on offer together: one page visit, one view.
let visit: { view: string; id: string | null } | null = null;
const seen = new Set<string>();
const cards = new Map<Element, ShownCard>();
const pendingSends = new Set<Promise<void>>();
const dwellTimers = new Map<Element, ReturnType<typeof setTimeout>>();

function clearDwell(el: Element): void {
  const t = dwellTimers.get(el);
  if (t) clearTimeout(t);
  dwellTimers.delete(el);
}

function getObserver(): IntersectionObserver {
  if (observer) return observer;
  observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        clearDwell(e.target);
        // isIntersecting alone can be true for a sliver of the card.
        if (
          e.isIntersecting &&
          e.intersectionRatio >= VISIBLE_RATIO &&
          document.visibilityState === "visible"
        ) {
          dwellTimers.set(e.target, setTimeout(() => markShown(e.target), DWELL_MS));
        }
      }
    },
    { threshold: VISIBLE_RATIO },
  );
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      for (const el of [...dwellTimers.keys()]) clearDwell(el);
      flush();
      return;
    }
    // Re-observing reports each card's current visibility, restarting dwell.
    for (const el of cards.keys()) {
      observer?.unobserve(el);
      observer?.observe(el);
    }
  });
  window.addEventListener("pagehide", flush);
  return observer;
}

function markShown(el: Element): void {
  dwellTimers.delete(el);
  const card = cards.get(el);
  if (!card) return;
  if (visit?.view !== card.view) {
    // randomUUID is missing on plain-http origins other than localhost.
    visit = { view: card.view, id: crypto.randomUUID?.() ?? null };
    seen.clear();
  }
  // Once per visit, unless a rescore changed what the user is looking at.
  const key = `${card.surface}:${card.rfpId}:${card.resultKey}`;
  if (seen.has(key)) return;
  seen.add(key);
  // Bound now, so a card still queued when the view changes keeps its visit.
  queue.push({ ...card, visitId: visit.id });
  if (queue.length >= MAX_BATCH) flush();
  else flushTimer ??= setTimeout(flush, FLUSH_DELAY_MS);
}

function flush(): void {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  if (queue.length === 0) return;
  const items = queue;
  queue = [];
  const batches = new Map<string, typeof items>();
  for (const i of items) {
    const key = `${i.surface}:${i.visitId}`;
    batches.set(key, [...(batches.get(key) ?? []), i]);
  }
  for (const batch of batches.values()) {
    const { surface, visitId } = batch[0];
    void send({
      surface,
      visitId,
      items: batch.map(({ rfpId, resultKey, position, exploration }) => ({ rfpId, resultKey, position, exploration })),
    });
  }
}

function send(body: unknown): Promise<void> {
  // keepalive lets the request outlive a navigation or tab close.
  const sent: Promise<void> = fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    keepalive: true,
  })
    .then(() => {}, () => {})
    .finally(() => pendingSends.delete(sent));
  pendingSends.add(sent);
  return sent;
}

/** Watch a match card. Returns the cleanup function. */
export function observeImpression(el: Element, card: ShownCard): () => void {
  if (typeof IntersectionObserver === "undefined") return () => {};
  const obs = getObserver();
  cards.set(el, card);
  obs.observe(el);
  return () => {
    obs.unobserve(el);
    clearDwell(el);
    cards.delete(el);
  };
}

/**
 * Wait for impressions already being sent, so an outcome can link to them.
 * Never rejects, and gives up after a second.
 */
export async function pendingImpressions(): Promise<void> {
  await Promise.race([
    Promise.all(pendingSends),
    new Promise<void>((resolve) => setTimeout(resolve, CONFIRM_TIMEOUT_MS)),
  ]);
}

/**
 * Call before saving or rating from a card, so the impression is stored first
 * and the outcome can link to it. Acting on a card counts as having seen it.
 */
export async function confirmImpression(el: Element | null): Promise<void> {
  if (!el) return;
  clearDwell(el);
  markShown(el);
  flush();
  // Includes a batch the timer sent just before the click.
  await pendingImpressions();
}

/** Call when the list page unmounts. */
export function endImpressionSession(): void {
  flush();
  seen.clear();
  visit = null;
}

/** The user opened an RFP's detail page, possibly from an email link. */
export function logDetailImpression(
  surface: "detail" | "detail_sub",
  rfpId: string,
  resultKey: string,
): void {
  void send({ surface, items: [{ rfpId, resultKey }] });
}
