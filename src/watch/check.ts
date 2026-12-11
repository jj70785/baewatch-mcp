import { BrowseClient } from "../core/browse.js";
import { timeLeft } from "../core/format.js";
import { isVariationGroup, ItemState, readItem } from "../core/item.js";
import { isJunkTitle, titleHas } from "../core/titles.js";
import { EbayError, errorText, FOR_PARTS_ID, Listing, money } from "../core/types.js";
import { ItemWatch, readStore, saveChecked, SearchWatch, Watch, WatchEvent, withCheckLock } from "./store.js";

const MAX_HISTORY = 200;
const MAX_SEEN = 1000;
const SEARCH_LIMIT = 200;
/**
 * Raise this whenever the junk filter or the matching below changes. The first check with new
 * rules then absorbs old listings they let in, instead of announcing them all as new.
 */
export const SEARCH_RULES = 2;
/** Smaller total changes are shipping-quote wobble, not a deal. They still add up (see baseTotal). */
const MIN_DROP = 1;
/** The scheduled check runs every 20 minutes, so this gives 2 or 3 chances to bid. */
const ENDING_SOON_MS = 60 * 60_000;
/** eBay's price filter ignores shipping, so ask for a bit below the minimum total. */
const SHIPPING_ALLOWANCE = 40;

const short = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const cents = (n: number) => Math.round(n * 100) / 100;

/** The listing as it is now, or null when eBay no longer knows it. */
export async function fetchState(ebay: BrowseClient, itemId: string, variationId?: string): Promise<ItemState | null> {
  let data: any;
  try {
    data = await ebay.item(variationId ? `v1|${itemId}|${variationId}` : itemId);
  } catch (e) {
    // 11001/11003: eBay's "no such item". Any other 404 is a problem, not a sale.
    if (e instanceof EbayError && e.status === 404 && e.ids.some((id) => id === 11001 || id === 11003)) return null;
    throw e;
  }
  if (isVariationGroup(data)) throw new Error("this listing has several options; remove the watch and add the option you want");
  return readItem(data);
}

/** Compare a listing with what was saved, update the watch, and return what's worth saying. */
export function compareItem(w: ItemWatch, state: ItemState | null, now = Date.now()): WatchEvent[] {
  const stamp = new Date(now).toISOString();
  const name = short(state?.title ?? w.title, 70);
  const events: WatchEvent[] = [];
  const say = (level: WatchEvent["level"], text: string) => events.push({ level, watchId: w.id, text: `${text}: ${name}`, link: w.link });
  w.lastCheck = stamp;

  if (!state) {
    w.missing = (w.missing ?? 0) + 1;
    // eBay sometimes loses a listing for one answer, so wait for a second one.
    if (w.missing >= 2 && w.status !== "ended") {
      w.status = "ended";
      say("alert", "Gone from eBay (sold, ended or removed)");
    }
    return events;
  }
  delete w.missing;

  // A quote that's missing this time doesn't make shipping free.
  const shipping = state.shipping ?? w.lastShipping ?? null;
  const total = cents(state.price + (shipping ?? 0));
  const price = `${money(total)}${shipping === null ? " + unknown shipping" : " shipped"}`;

  if (state.ended) {
    if (w.status !== "ended") {
      const what = state.sold ? "SOLD" : state.sold === false ? "Ended without selling (it may be relisted)" : "SOLD or ended";
      say("alert", state.auctionOnly && state.sold ? `${what} for ${money(state.price)}` : what);
    }
    w.status = "ended";
    return events;
  }

  const wasEnded = w.status === "ended";
  // The total is only comparable with the last one if both were the same kind of number.
  const shippingAppeared = state.shipping !== null && w.lastShipping === null;
  const comparable = !shippingAppeared && (w.auctionOnly ?? state.auctionOnly) === state.auctionOnly;
  const before = comparable ? w.lastTotal : undefined;
  const base = comparable ? w.baseTotal ?? w.lastTotal : undefined;
  const targetWasMet = w.targetMet ?? (w.target !== undefined && w.lastTotal !== undefined && w.lastTotal <= w.target);
  const targetMet = w.target !== undefined && total <= w.target;

  Object.assign(w, { status: "active", title: state.title, lastPrice: state.price, lastShipping: shipping, lastTotal: total, auctionOnly: state.auctionOnly });
  if (w.history[w.history.length - 1]?.total !== total) {
    w.history.push({ t: stamp, total });
    w.history.splice(0, w.history.length - MAX_HISTORY);
  }

  if (state.auctionOnly) {
    // Bids only go up, so the one useful moment is just before the end.
    w.targetMet = targetMet;
    w.baseTotal = total;
    if (wasEnded) say("alert", "Up for auction again");
    const left = state.endsAt ? Date.parse(state.endsAt) - now : Infinity;
    if (left <= ENDING_SOON_MS && w.endingAlertedFor !== state.endsAt) {
      w.endingAlertedFor = state.endsAt!;
      const bids = `${state.bidCount} bid${state.bidCount === 1 ? "" : "s"}`;
      const over = w.target !== undefined && !targetMet ? `, already over your ${money(w.target)}` : "";
      say(over ? "info" : "alert", `Auction ends ${timeLeft(state.endsAt!, now)}, now at ${price} (${bids}${over})`);
    }
    return events;
  }

  w.targetMet = targetMet;
  const hitsTarget = targetMet && !targetWasMet ? `hits your ${money(w.target!)} target` : "";
  const dropped = base !== undefined && base - total >= MIN_DROP;
  w.baseTotal = base === undefined || dropped || total > base ? total : base;

  // One alert per check, however many of these are true at once.
  if (wasEnded) say("alert", `Back for sale at ${price}${hitsTarget && `, ${hitsTarget}`}`);
  else if (dropped) say("alert", `Price DROP ${money(base!)} → ${price} (-${money(base! - total)})${hitsTarget && `, ${hitsTarget}`}`);
  else if (hitsTarget) say("alert", `Now ${price}, ${hitsTarget}`);
  else if (before !== undefined && before !== total) say("info", `Price ${total > before ? "up" : "down a little"} ${money(before)} → ${price}`);
  return events;
}

export type SearchSpec = Pick<SearchWatch, "query" | "maxTotal" | "minTotal" | "condition" | "exclude" | "mustInclude" | "categoryId">;
export type Match = Listing & { total: number };

/** Current Buy It Now matches for a saved search: in range, with the right words, and no junk. */
export async function searchMatches(ebay: BrowseClient, w: SearchSpec): Promise<{ matches: Match[]; truncated: boolean }> {
  const { listings, total } = await ebay.search(w.query, {
    sort: "newly_listed",
    limit: SEARCH_LIMIT,
    maxPrice: w.maxTotal,
    minPrice: w.minTotal === undefined ? undefined : Math.max(0, w.minTotal - SHIPPING_ALLOWANCE),
    condition: w.condition,
    buyingOption: "buy_it_now",
    categoryId: w.categoryId,
  });
  const matches = listings
    // With a ZIP set, no quote means pickup only. Without one it just means eBay couldn't work it out.
    .filter((l) => l.conditionId !== FOR_PARTS_ID && (l.shippingCost !== null || !ebay.hasZip))
    .map((l) => ({ ...l, total: cents(l.price + (l.shippingCost ?? 0)) }))
    .filter((l) => l.total <= w.maxTotal && l.total >= (w.minTotal ?? 0))
    .filter((l) => !isJunkTitle(l.title, w.query) && !w.exclude.some((x) => titleHas(l.title, x)))
    .filter((l) => (w.mustInclude ?? []).every((x) => titleHas(l.title, x)));
  return { matches, truncated: total > listings.length };
}

/** Report matches that weren't there before, and remember them. */
export function compareSearch(w: SearchWatch, found: { matches: Match[]; truncated: boolean }, now = Date.now()): WatchEvent[] {
  const absorbBefore = w.rules === SEARCH_RULES ? 0 : Date.parse(w.lastCheck ?? w.addedAt);
  w.lastCheck = new Date(now).toISOString();
  w.rules = SEARCH_RULES;
  const seen = new Set(w.seen);
  const fresh = found.matches.filter((l) => !seen.has(l.itemId)).sort((a, b) => a.total - b.total);
  const events: WatchEvent[] = [];
  for (const l of fresh) {
    const created = l.createdAt === null ? Infinity : Date.parse(l.createdAt);
    if (created < absorbBefore) continue;
    const older = created < Date.parse(w.addedAt);
    const seller = l.sellerFeedback ? `, seller ${l.sellerFeedback}` : "";
    const price = `${money(l.total)}${l.shippingCost === null ? " + unknown shipping" : " shipped"}`;
    events.push({
      // Only the newest 200 results are fetched. On a bigger search, old listings slide into view
      // whenever newer ones sell, so there an old listing isn't news.
      level: older && found.truncated ? "info" : "alert",
      watchId: w.id,
      text: `${older ? "Now in range" : "New listing"} for "${short(w.query, 60)}" at ${price}${seller}: ${short(l.title)}`,
      link: l.link,
    });
  }
  w.seen.push(...fresh.map((l) => l.itemId));
  w.seen.splice(0, w.seen.length - MAX_SEEN);
  return events;
}

export interface CheckResult {
  events: WatchEvent[];
  checked: number;
  errors: string[];
}

async function checkWatches(ebay: () => BrowseClient, watches: Watch[], queue: boolean, stillRunning: () => void): Promise<CheckResult> {
  const result: CheckResult = { events: [], checked: 0, errors: [] };
  if (!watches.length) return result;
  const client = ebay();
  const done: Watch[] = [];
  for (const w of watches) {
    stillRunning();
    try {
      const events =
        w.kind === "item"
          ? compareItem(w, await fetchState(client, w.itemId, w.variationId))
          : compareSearch(w, await searchMatches(client, w));
      result.events.push(...events);
      done.push(w);
    } catch (e) {
      // Not saved, so the next check compares with the same old state and nothing is missed.
      result.errors.push(`${w.id}: ${errorText(e)}`);
    }
  }
  result.checked = done.length;
  saveChecked(done, queue ? result.events.filter((e) => e.level === "alert") : []);
  return result;
}

/**
 * Check every watch (or one), save the results, and return what changed.
 * Returns null if another check is already running. With `deliver`, alerts are queued in
 * the store first, and `deliver` runs before the next check can start.
 */
export async function runChecks(
  ebay: () => BrowseClient,
  opts: { onlyId?: string; deliver?: () => Promise<void> } = {}
): Promise<CheckResult | null> {
  return withCheckLock(async (stillRunning) => {
    const watches = readStore().watches.filter((w) => !opts.onlyId || w.id === opts.onlyId);
    if (opts.onlyId && !watches.length) throw new Error(`There is no watch with id ${opts.onlyId}. Use watch_list to see them.`);
    const result = await checkWatches(ebay, watches, !!opts.deliver, stillRunning);
    stillRunning();
    await opts.deliver?.();
    return result;
  });
}
