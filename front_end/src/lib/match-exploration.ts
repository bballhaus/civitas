// Exploration on /matches (docs/Matching-Finetuning.md § 5.3).
//
// If users only ever see what the current weights rank highly, the choice model
// can never find out that the weights are wrong. So a few slots go to RFPs that
// rank highly under weights drawn at random from the model's posterior
// (Thompson sampling). The less certain the model, the more adventurous they are.
//
// Displayed scores never change. The server attaches the exploreScore
// (lib/match-weight-posterior.ts); this file runs in the browser, so don't
// import the matcher here.

const TOP_SLOTS = 3; // never explore in the first three slots of a block

function slotFor(rfpId: string, every: number): number {
  let h = 0;
  for (let i = 0; i < rfpId.length; i++) h = (Math.imul(h, 31) + rfpId.charCodeAt(i)) >>> 0;
  return TOP_SLOTS + (h % (every - TOP_SLOTS));
}

/**
 * Give one slot in every `every` to the RFP with the best exploreScore among
 * those that would otherwise rank below this block. Expects rows sorted by
 * score; everything else keeps its order.
 */
export function placeExploration<T extends { rfpId: string; exploreScore?: number | null }>(
  sorted: T[],
  every: number,
): { rows: T[]; explored: Set<string> } {
  const explored = new Set<string>();
  if (every <= TOP_SLOTS) return { rows: sorted, explored };

  const rest = [...sorted];
  const rows: T[] = [];
  while (rest.length > every) {
    let best = -1;
    for (let i = every; i < rest.length; i++) {
      const s = rest[i].exploreScore;
      if (s != null && (best < 0 || s > rest[best].exploreScore!)) best = i;
    }
    if (best < 0) break;
    const [pick] = rest.splice(best, 1);
    const block = rest.splice(0, every - 1);
    block.splice(slotFor(pick.rfpId, every), 0, pick);
    explored.add(pick.rfpId);
    rows.push(...block);
  }
  return { rows: [...rows, ...rest], explored };
}
