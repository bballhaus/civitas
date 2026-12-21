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
  /** "matches_sub" when the list shows and ranks by the subcontractor score. */
  surface: "matches" | "matches_sub";
  rfpId: string;
  /** Prime match score, even in sub mode. The server skips the row if it no longer matches. */
  score: number;
  /** 1 = top of the list. */
  position: number;
}

let observer: IntersectionObserver | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let queue: ShownCard[] = [];
const seen = new Set<string>();
const cards = new Map<Element, ShownCard>();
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
        if (e.isIntersecting) {
          dwellTimers.set(e.target, setTimeout(() => markShown(e.target), DWELL_MS));
        }
      }
    },
    { threshold: VISIBLE_RATIO },
  );
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void flush();
  });
  window.addEventListener("pagehide", () => void flush());
  return observer;
}

function markShown(el: Element): void {
  dwellTimers.delete(el);
  const card = cards.get(el);
  if (!card) return;
  // Once per page visit, unless a rescore changed what the user is looking at.
  const key = `${card.surface}:${card.rfpId}:${card.score}`;
  if (seen.has(key)) return;
  seen.add(key);
  queue.push(card);
  if (queue.length >= MAX_BATCH) void flush();
  else flushTimer ??= setTimeout(flush, FLUSH_DELAY_MS);
}

async function flush(): Promise<void> {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  if (queue.length === 0) return;
  const items = queue;
  queue = [];
  await Promise.all(
    (["matches", "matches_sub"] as const).map((surface) => {
      const batch = items.filter((i) => i.surface === surface);
      return batch.length > 0
        ? send({
            surface,
            items: batch.map(({ rfpId, score, position }) => ({ rfpId, score, position })),
          })
        : undefined;
    }),
  );
}

async function send(body: unknown): Promise<void> {
  // keepalive lets the request outlive a navigation or tab close.
  await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    keepalive: true,
  }).catch(() => {});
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
 * Call before saving or rating from a card, so the impression is stored first
 * and the outcome can link to it. Acting on a card counts as having seen it.
 * Never rejects, and gives up waiting after a second.
 */
export async function confirmImpression(el: Element | null): Promise<void> {
  if (!el) return;
  clearDwell(el);
  markShown(el);
  await Promise.race([
    flush(),
    new Promise<void>((resolve) => setTimeout(resolve, CONFIRM_TIMEOUT_MS)),
  ]);
}

/** Call when the list page unmounts. */
export function endImpressionSession(): void {
  void flush();
  seen.clear();
}

/** The user opened an RFP's detail page, possibly from an email link. */
export function logDetailImpression(rfpId: string, score: number): void {
  void send({ surface: "detail", items: [{ rfpId, score }] });
}
