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
const MAX_BATCH = 50; // matches kpi.maxBatchSize in civitas.config.json

interface ShownCard {
  rfpId: string;
  /** Score as displayed. The server skips the row if it no longer matches. */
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
    if (document.visibilityState === "hidden") flush();
  });
  window.addEventListener("pagehide", flush);
  return observer;
}

function markShown(el: Element): void {
  dwellTimers.delete(el);
  const card = cards.get(el);
  if (!card) return;
  // Once per page visit, unless a rescore changed what the user is looking at.
  const key = `${card.rfpId}:${card.score}`;
  if (seen.has(key)) return;
  seen.add(key);
  queue.push(card);
  if (queue.length >= MAX_BATCH) flush();
  else flushTimer ??= setTimeout(flush, FLUSH_DELAY_MS);
}

function flush(): void {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  if (queue.length === 0) return;
  const items = queue;
  queue = [];
  send({ surface: "matches", items });
}

function send(body: unknown): void {
  // keepalive lets the request outlive a navigation or tab close.
  fetch(ENDPOINT, {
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

/** Call when the list page unmounts. */
export function endImpressionSession(): void {
  flush();
  seen.clear();
}

/** The user opened an RFP's detail page, possibly from an email link. */
export function logDetailImpression(rfpId: string, score: number): void {
  send({ surface: "detail", items: [{ rfpId, score }] });
}
