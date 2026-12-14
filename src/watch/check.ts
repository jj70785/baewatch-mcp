import { BrowseClient } from "../core/browse.js";
import { timeLeft } from "../core/format.js";
import { isVariationGroup, ItemState, readItem } from "../core/item.js";
import { isAccessoryTitle, isJunkTitle, titleHas } from "../core/titles.js";
import { clip, EbayError, errorText, FOR_PARTS_ID, Listing, money, sellerKey } from "../core/types.js";
import { ItemWatch, readStore, saveChecked, SearchWatch, Watch, WatchEvent, withCheckLock } from "./store.js";

const MAX_HISTORY = 200;
const MAX_SEEN = 1000;
const SEARCH_LIMIT = 200;
/**
 * Raise this whenever the junk filter or the matching below changes. The first check with new
 * rules, or with a ZIP added or removed, then absorbs the old listings that lets in instead of
 * announcing them all.
 */
const SEARCH_RULES = 3;
const DAY_MS = 24 * 60 * 60_000;
/** Tell the owner about a watch that fails this many times in a row while others work. */
const WATCH_FAILURES = 3;
/** Smaller total changes are shipping-quote wobble, not a deal. They still add up (see baseTotal). */
const MIN_DROP = 1;
/** The scheduled check runs every 20 minutes, so this gives 2 or 3 chances to bid. */
const ENDING_SOON_MS = 60 * 60_000;
/** eBay's price filter ignores shipping, so ask for a bit below the minimum total. */
const SHIPPING_ALLOWANCE = 40;
/**
 * New listings one saved search may alert in one check. A seller who lists dozens at once
 * would otherwise bury everything else; the rest go into one summary alert.
 */
export const MAX_SEARCH_ALERTS = 3;

const cents = (n: number) => Math.round(n * 100) / 100;

/** The listing as it is now, or null when eBay no longer knows it. */
export async function fetchState(ebay: BrowseClient, itemId: string, variationId?: string): Promise<ItemState | null> {
  let data: any;
  try {
    data = await ebay.item(variationId ? `v1|${itemId}|${variationId}` : itemId);
  } catch (e) {
    // eBay's "no such item" (11001, 11003) and "no such option" (11007). Any other 404 is a problem, not a sale.
    if (e instanceof EbayError && e.ids.some((id) => [11001, 11003, 11007].includes(id))) return null;
    throw e;
  }
  if (isVariationGroup(data)) throw new Error("this listing has several options; remove the watch and add the option you want");
  return readItem(data);
}

/** Compare a listing with what was saved, update the watch, and return what's worth saying. */
export function compareItem(w: ItemWatch, state: ItemState | null, now = Date.now()): WatchEvent[] {
  const stamp = new Date(now).toISOString();
  const name = clip(state?.title ?? w.title, 70);
  const events: WatchEvent[] = [];
  const say = (level: WatchEvent["level"], text: string) => events.push({ level, watchId: w.id, text: `${text}: ${name}`, link: w.link });
  if (state?.settling && w.status !== "ended") return events; // sold or not? the next check will know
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
  const withShipping = (n: number) => cents(n + (shipping ?? 0));
  const shown = (n: number) => `${money(withShipping(n))}${shipping === null ? " + unknown shipping" : " shipped"}`;

  if (state.ended) {
    if (w.status !== "ended") {
      const what = state.sold ? "SOLD" : state.sold === false ? "Ended without selling (it may be relisted)" : "SOLD or ended";
      say("alert", state.auctionOnly && state.sold ? `${what} for ${money(state.price)}` : what);
    }
    w.status = "ended";
    return events;
  }

  const total = withShipping(state.price);
  const price = shown(state.price);
  const last = { total: w.lastTotal, base: w.baseTotal ?? w.lastTotal, shipping: w.lastShipping, auctionOnly: w.auctionOnly ?? state.auctionOnly };
  const wasEnded = w.status === "ended";
  const rateOnly = state.original !== null && state.original === w.original;
  // A first shipping quote raises the total without the price changing, so only a lower total means anything then.
  const newQuote = last.shipping === null && state.shipping !== null && total >= (last.total ?? 0);
  const comparable = !rateOnly && !newQuote && last.auctionOnly === state.auctionOnly;
  const before = comparable ? last.total : undefined;
  const base = comparable ? last.base : undefined;

  const targetWasMet = w.targetMet ?? (w.target !== undefined && last.total !== undefined && last.total <= w.target);
  const targetMet = w.target !== undefined && total <= w.target;
  // Once met, it has to rise clearly above the target before it can be announced again.
  w.targetMet = targetMet || (targetWasMet && w.target !== undefined && total < w.target + MIN_DROP);

  Object.assign(w, {
    status: "active", title: state.title, lastShipping: shipping, lastTotal: total, auctionOnly: state.auctionOnly, original: state.original,
  });
  if (w.history[w.history.length - 1]?.total !== total) {
    w.history.push({ t: stamp, total });
    w.history.splice(0, w.history.length - MAX_HISTORY);
  }

  const left = state.auction && state.endsAt ? Date.parse(state.endsAt) - now : Infinity;
  if (left <= ENDING_SOON_MS && w.endingAlertedFor !== state.endsAt) {
    w.endingAlertedFor = state.endsAt!;
    const bid = state.currentBid ?? state.price;
    const bids = `${state.bidCount} bid${state.bidCount === 1 ? "" : "s"}`;
    const over = w.target !== undefined && withShipping(bid) > w.target ? `, already over your ${money(w.target)}` : "";
    say(over ? "info" : "alert", `Auction ends ${timeLeft(state.endsAt!, now)}, now at ${shown(bid)} (${bids}${over})`);
  }

  if (state.auctionOnly) {
    // Bids only go up, so drops and targets mean nothing here.
    w.baseTotal = total;
    if (wasEnded) say("alert", "Up for auction again");
    return events;
  }

  const hitsTarget = targetMet && !targetWasMet ? `hits your ${money(w.target!)} target` : "";
  const dropped = base !== undefined && base - total >= MIN_DROP;
  w.baseTotal = base === undefined || dropped || total > base ? total : base;

  // One price alert per check, however many of these are true at once.
  if (wasEnded) say("alert", `Back for sale at ${price}${hitsTarget && `, ${hitsTarget}`}`);
  else if (dropped) say("alert", `Price DROP ${money(base!)} → ${price} (-${money(base! - total)})${hitsTarget && `, ${hitsTarget}`}`);
  else if (hitsTarget) say("alert", `Now ${price}, ${hitsTarget}`);
  else if (before !== undefined && before !== total) say("info", `Price ${total > before ? "up" : "down a little"} ${money(before)} → ${price}`);
  return events;
}

export type SearchSpec = Pick<
  SearchWatch,
  "query" | "maxTotal" | "minTotal" | "condition" | "exclude" | "mustInclude" | "categoryId" | "excludeSellers" | "minSellerFeedback" | "minSellerPercent" | "skipMultiOption"
>;
export type Match = Listing & { total: number };
export interface Found {
  matches: Match[];
  /** More results exist than were fetched. */
  truncated: boolean;
  /** Which matching rules applied. */
  rules: string;
}

/**
 * Whether the seller passes the search's seller rules. A seller eBay didn't name can't be
 * excluded by name, but with a feedback minimum set, unknown feedback counts as too little.
 */
export function sellerAllowed(l: Pick<Listing, "seller" | "sellerScore" | "sellerPercent">, w: SearchSpec): boolean {
  if (l.seller && (w.excludeSellers ?? []).some((x) => sellerKey(x) === sellerKey(l.seller!))) return false;
  if (w.minSellerFeedback && (l.sellerScore ?? -1) < w.minSellerFeedback) return false;
  if (w.minSellerPercent && (l.sellerPercent ?? -1) < w.minSellerPercent) return false;
  return true;
}

/** "wirelesssdepot 52, phone-ink 3": the sellers with the most listings, most first. */
export function topSellers(listings: Pick<Listing, "seller">[], n = 3): string {
  const counts = new Map<string, number>();
  for (const l of listings) counts.set(l.seller ?? "unknown seller", (counts.get(l.seller ?? "unknown seller") ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, count]) => `${name} ${count}`).join(", ");
}

/** eBay's own page for the search, newest first, to see everything at once. */
export const searchLink = (w: Pick<SearchSpec, "query" | "maxTotal">): string =>
  `https://www.ebay.com/sch/i.html?${new URLSearchParams({ _nkw: w.query, _sop: "10", LH_BIN: "1", _udhi: String(w.maxTotal) })}`;

/** Current Buy It Now matches for a saved search: in range, with the right words, good sellers, and no junk. */
export async function searchMatches(ebay: BrowseClient, w: SearchSpec): Promise<Found> {
  const { listings, total } = await ebay.search(w.query, {
    sort: "newly_listed",
    limit: SEARCH_LIMIT,
    maxPrice: w.maxTotal,
    minPrice: w.minTotal === undefined ? undefined : Math.max(0, w.minTotal - SHIPPING_ALLOWANCE),
    condition: w.condition,
    buyingOption: "buy_it_now",
    categoryId: w.categoryId,
    // Asked of eBay too, so a busy seller can't fill the newest 200 and push other listings out of view.
    excludeSellers: w.excludeSellers,
  });
  const matches = listings
    // With a ZIP set, no quote means pickup only. Without one it just means eBay couldn't work it out.
    .filter((l) => l.conditionId !== FOR_PARTS_ID && (l.shippingCost !== null || !ebay.hasZip))
    .map((l) => ({ ...l, total: cents(l.price + (l.shippingCost ?? 0)) }))
    .filter((l) => l.total <= w.maxTotal && l.total >= (w.minTotal ?? 0))
    .filter((l) => !isJunkTitle(l.title, w.query) && !isAccessoryTitle(l.title, w.query) && !w.exclude.some((x) => titleHas(l.title, x)))
    .filter((l) => (w.mustInclude ?? []).every((x) => titleHas(l.title, x)))
    .filter((l) => sellerAllowed(l, w))
    .filter((l) => !(w.skipMultiOption && l.variationId));
  return { matches, truncated: total > SEARCH_LIMIT, rules: `${SEARCH_RULES}${ebay.hasZip ? "-zip" : ""}` };
}

/** Report matches that weren't there before, and remember them. */
export function compareSearch(w: SearchWatch, found: Found, now = Date.now()): WatchEvent[] {
  const previous = Date.parse(w.lastCheck ?? w.addedAt);
  const absorbBefore = w.rules === found.rules ? 0 : previous;
  w.lastCheck = new Date(now).toISOString();
  w.rules = found.rules;
  const seen = new Set(w.seen);
  const fresh = found.matches.filter((l) => !seen.has(l.itemId)).sort((a, b) => a.total - b.total);
  const events: WatchEvent[] = [];
  for (const l of fresh) {
    const created = l.createdAt === null ? Infinity : Date.parse(l.createdAt);
    if (created < absorbBefore) continue;
    // Listed well before the last check, so it only just came into range (a price cut, say).
    const older = created < Math.max(Date.parse(w.addedAt), previous - DAY_MS);
    const who = [l.seller, l.sellerFeedback].filter(Boolean).join(" ");
    const seller = who ? `, seller ${who}` : "";
    const price = `${money(l.total)}${l.shippingCost === null ? " + unknown shipping" : " shipped"}`;
    events.push({
      // Only the newest 200 results are fetched. On a bigger search, old listings slide into view
      // whenever newer ones sell, so there an old listing isn't news.
      level: older && found.truncated ? "info" : "alert",
      watchId: w.id,
      text: `${older ? "Now in range" : "New listing"} for "${clip(w.query, 60)}" at ${price}${seller}: ${clip(l.title, 80)}`,
      link: l.link,
    });
  }
  // Past the limit, the cheapest few still alert and the rest become one summary alert.
  const alerts = events.filter((e) => e.level === "alert");
  if (alerts.length > MAX_SEARCH_ALERTS) {
    const extra = alerts.slice(MAX_SEARCH_ALERTS);
    for (const e of extra) e.level = "info";
    const listings = fresh.filter((l) => extra.some((e) => e.link === l.link));
    events.push({
      level: "alert",
      watchId: w.id,
      text:
        `…and ${extra.length} more new listings for "${clip(w.query, 60)}" (sellers: ${topSellers(listings)}). ` +
        `If one seller is flooding this search, ask Claude to exclude them from ${w.id}`,
      link: searchLink(w),
    });
  }
  // Listings still on sale go to the end, so trimming forgets the ones that are long gone.
  const current = new Set(found.matches.map((l) => l.itemId));
  w.seen = [...w.seen.filter((id) => !current.has(id)), ...current];
  w.seen.splice(0, w.seen.length - MAX_SEEN);
  return events;
}

export interface CheckResult {
  events: WatchEvent[];
  checked: number;
  errors: string[];
}

interface RunOptions {
  onlyId?: string;
  /** Send the queued alerts. It runs before another check can start. */
  deliver?: (stillRunning: () => void) => Promise<void>;
  /** If the caller gives up, its alerts are queued for the next scheduled check instead. */
  signal?: AbortSignal;
}

async function checkWatches(client: BrowseClient, watches: Watch[], opts: RunOptions, stillRunning: () => void): Promise<CheckResult> {
  const result: CheckResult = { events: [], checked: 0, errors: [] };
  const failed: { watch: Watch; why: string }[] = [];
  for (const w of watches) {
    stillRunning();
    try {
      const events =
        w.kind === "item"
          ? compareItem(w, await fetchState(client, w.itemId, w.variationId))
          : compareSearch(w, await searchMatches(client, w));
      result.events.push(...events);
      result.checked++;
      delete w.failures;
      delete w.failureAlerted;
    } catch (e) {
      // Only the count changes, so the next check compares with the same old state and nothing is missed.
      w.failures = (w.failures ?? 0) + 1;
      failed.push({ watch: w, why: errorText(e) });
      result.errors.push(`${w.id}: ${errorText(e)}`);
    }
  }
  // When everything fails the problem isn't the watch; the command line warns about that.
  for (const { watch: w, why } of result.checked ? failed : []) {
    if (w.failures! < WATCH_FAILURES || w.failureAlerted) continue;
    w.failureAlerted = true;
    const name = clip(w.kind === "item" ? w.title : `search "${w.query}"`, 70);
    result.events.push({ level: "alert", watchId: w.id, text: `Can't check ${w.id} (${name}): ${clip(why, 200)}`, link: w.kind === "item" ? w.link : undefined });
  }
  const queue = !!opts.deliver || !!opts.signal?.aborted;
  saveChecked(watches, queue ? result.events.filter((e) => e.level === "alert") : []);
  return result;
}

/** Check every watch (or one), save the results, and return what changed, or null if a check is already running. */
export async function runChecks(ebay: () => BrowseClient, opts: RunOptions = {}): Promise<CheckResult | null> {
  return withCheckLock(async (stillRunning) => {
    try {
      const watches = readStore().watches.filter((w) => !opts.onlyId || w.id === opts.onlyId);
      if (opts.onlyId && !watches.length) throw new Error(`There is no watch with id ${opts.onlyId}. Use watch_list to see them.`);
      if (!watches.length) return { events: [], checked: 0, errors: [] };
      return await checkWatches(ebay(), watches, opts, stillRunning);
    } finally {
      // Even if checking failed, alerts from earlier may still be waiting.
      await opts.deliver?.(stillRunning);
    }
  });
}
