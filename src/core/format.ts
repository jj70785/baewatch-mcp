import { Listing, SearchResult, itemLink } from "./types.js";
import { amount } from "./browse.js";
import { inStock, isVariationGroup, readItem, variationIdOf } from "./item.js";
import { descriptionOf } from "./htmlText.js";
import { listingPhotos } from "./photos.js";

export const NO_ZIP_TIP = "No buyer ZIP is set, so eBay can't quote some shipping. Pass `zip` for full totals.";

export function formatPrice(n: number, currency = "USD"): string {
  return currency === "USD" ? `$${n.toFixed(2)}` : `${n.toFixed(2)} ${currency}`;
}

const total = (n: number) => n.toLocaleString("en-US");

/** "in 2 h 5 min": relative, so it's right whatever time zone this runs in. */
export function timeLeft(endsAt: string, now = Date.now()): string {
  const min = Math.floor((Date.parse(endsAt) - now) / 60_000);
  if (Number.isNaN(min)) return "at an unknown time";
  if (min < 0) return "already";
  if (min < 60) return `in ${min} min`;
  const h = Math.floor(min / 60);
  return h < 48 ? `in ${h} h ${min % 60} min` : `in ${Math.floor(h / 24)} days`;
}

function formatOptions(options: string[]): string {
  const names: Record<string, string> = { FIXED_PRICE: "Buy It Now", AUCTION: "Auction", BEST_OFFER: "Best Offer" };
  return Object.keys(names).filter((o) => options.includes(o)).map((o) => names[o]).join(" / ") || "Unknown format";
}

export function listingLine(l: Listing): string {
  const isAuction = l.buyingOptions.includes("AUCTION");
  const buyNow = l.buyingOptions.includes("FIXED_PRICE");
  const bids = `${l.bidCount} bid${l.bidCount === 1 ? "" : "s"}`;
  const ship =
    l.shippingCost === null ? "shipping not quoted"
    : l.shippingCost === 0 ? "free shipping"
    : `+ ${formatPrice(l.shippingCost, l.currency)} ship = ${formatPrice(l.price + l.shippingCost, l.currency)}`;
  let out = `- **${formatPrice(l.price, l.currency)}**${isAuction && !buyNow ? ` current bid (${bids})` : ""} ${ship}`;
  out += ` — ${l.title} (${l.condition}) [${formatOptions(l.buyingOptions)}`;
  if (isAuction && l.endsAt) out += `, ends ${timeLeft(l.endsAt)}`;
  if (isAuction && buyNow && l.currentBid !== null) out += `, bidding at ${formatPrice(l.currentBid, l.currency)} (${bids})`;
  out += "]";
  if (l.variationId) out += " · price of one option, others may differ";
  if (l.seller || l.sellerFeedback) out += ` · seller ${[l.seller, l.sellerFeedback].filter(Boolean).join(" ")}`;
  return `${out}\n  ${l.link}\n`;
}

export function formatSearch(r: SearchResult, quotesNeedZip: boolean): string {
  if (!r.listings.length) return "No current listings match this search. Try fewer or broader words.";
  let out = `## eBay listings (showing ${r.listings.length} of ${total(r.total)})\n\n`;
  for (const l of r.listings) out += listingLine(l);
  if (quotesNeedZip && r.listings.some((l) => l.shippingCost === null)) out += `\n_${NO_ZIP_TIP}_\n`;
  return out;
}

const MAX_VARIATIONS = 40;

function variationLine(v: any): string {
  const varies = (v.localizedAspects ?? []).filter((a: any) => v.variesBy?.has(a.name));
  const label = varies.map((a: any) => `${a.name}: ${a.value}`).join(", ") || v.title;
  const price = amount(v.price?.value);
  return `- ${price === null ? "no price" : formatPrice(price, v.price.currency)} — ${label}${inStock(v) ? "" : " (SOLD OUT)"} · var=${variationIdOf(v)}\n`;
}

/** The options of a multi-variation listing, in-stock and cheapest first. */
export function formatVariations(items: any[]): string {
  // Only the aspects that differ tell the options apart (Color, Storage), not Brand or Model.
  const values = new Map<string, Set<string>>();
  for (const v of items) {
    for (const a of v.localizedAspects ?? []) values.set(a.name, (values.get(a.name) ?? new Set()).add(a.value));
  }
  const variesBy = new Set([...values].filter(([, seen]) => seen.size > 1).map(([name]) => name));
  const sorted = items
    .map((v) => ({ ...v, variesBy }))
    .sort((a, b) => Number(inStock(b)) - Number(inStock(a)) || Number(a.price?.value ?? Infinity) - Number(b.price?.value ?? Infinity));
  const available = items.filter(inStock).length;
  let out = `**${items.length} options, ${available} in stock:**\n`;
  for (const v of sorted.slice(0, MAX_VARIATIONS)) out += variationLine(v);
  if (sorted.length > MAX_VARIATIONS) out += `- …and ${sorted.length - MAX_VARIATIONS} more\n`;
  return out;
}

/** Characters of the seller's description shown unless the whole of it is asked for. */
export const DESCRIPTION_CHARS = 3000;
const MAX_DESCRIPTION_CHARS = 20_000;

/** The seller's full description (what eBay hides behind "See full description"), as quoted text. */
function formatDescription(data: any, item: any, full: boolean): string {
  const text = descriptionOf(data);
  if (!text) {
    return item.shortDescription
      ? `\n**Description** (eBay's short summary; the seller's full description has no text, often only pictures):\n> ${String(item.shortDescription).slice(0, 600)}\n`
      : "";
  }
  const limit = full ? MAX_DESCRIPTION_CHARS : DESCRIPTION_CHARS;
  const shown = [...text].length > limit ? `${[...text].slice(0, limit).join("")}…` : text;
  let out = `\n**Seller's full description** (the seller's own words, not checked by eBay):\n`;
  out += shown.split("\n").map((l) => `> ${l}`).join("\n") + "\n";
  if (shown !== text) {
    out += full
      ? `_Cut at ${limit.toLocaleString("en-US")} of ${text.length.toLocaleString("en-US")} characters._\n`
      : `_Cut at ${limit.toLocaleString("en-US")} of ${text.length.toLocaleString("en-US")} characters. Call again with full_description: true for all of it._\n`;
  }
  return out;
}

/** Everything worth knowing before buying one listing. */
export function formatItem(data: any, opts: { fullDescription?: boolean } = {}): string {
  const group = isVariationGroup(data);
  if (group && !data.items.length) return "eBay returned no options for this listing.";
  // Options share the seller, condition, shipping and returns, so any one of them can stand in.
  const item = group ? data.items.find(inStock) ?? data.items[0] : data;
  const state = readItem(item);
  const seller = item.seller ?? {};
  const loc = item.itemLocation ?? {};
  const ret = item.returnTerms;
  const lines: string[] = [];

  if (!group) {
    const label = state.auctionOnly ? `Current bid (${state.bidCount} bids)` : "Price";
    lines.push(`**${label}:** ${formatPrice(state.price, state.currency)}`);
    if (!state.auctionOnly && state.currentBid !== null) {
      lines.push(`**Bidding instead:** ${formatPrice(state.currentBid, state.currency)} (${state.bidCount} bids)`);
    }
    if (state.ended) lines.push(`**Status:** ${state.sold ? "SOLD" : "ENDED"}`);
  }
  lines.push(`**Format:** ${formatOptions(item.buyingOptions ?? [])}${item.itemEndDate && !state.ended ? `, ends ${timeLeft(item.itemEndDate)}` : ""}`);
  lines.push(`**Condition:** ${item.condition ?? "Not stated"}${item.conditionDescription ? ` — "${item.conditionDescription}"` : ""}`);
  lines.push(`**Seller:** ${seller.username ?? "?"}, ${seller.feedbackPercentage ?? "?"}% positive (${seller.feedbackScore ?? "?"})`);
  lines.push(`**Ships from:** ${[loc.city, loc.stateOrProvince, loc.country].filter(Boolean).join(", ") || "?"}`);
  lines.push(
    `**Shipping:** ${state.shipping === null ? "not quoted (pickup only, or eBay needs your ZIP)" : state.shipping === 0 ? "free" : formatPrice(state.shipping, state.currency)}`
  );
  if (ret) {
    const period = `${ret.returnPeriod?.value ?? "?"} ${String(ret.returnPeriod?.unit ?? "").toLowerCase().replace("calendar_", "")}s`;
    lines.push(`**Returns:** ${ret.returnsAccepted ? period : "not accepted"}`);
  }
  const sold = item.estimatedAvailabilities?.[0]?.estimatedSoldQuantity;
  if (sold && !group) lines.push(`**Sold so far:** ${sold}`);
  const photos = listingPhotos(data).urls.length;
  lines.push(`**Photos:** ${photos ? `${photos} — look at them with item_photos` : "none"}`);

  let out = `## ${item.title}\n\n${lines.map((l) => `- ${l}`).join("\n")}\n`;
  if (group) {
    out += `\n${formatVariations(data.items)}`;
  } else {
    const aspects = (item.localizedAspects ?? []).slice(0, 25);
    if (aspects.length) out += `\n**Item specifics:**\n${aspects.map((a: any) => `- ${a.name}: ${a.value}`).join("\n")}\n`;
  }
  out += formatDescription(data, item, !!opts.fullDescription);
  const id = item.legacyItemId ?? "";
  return `${out}\n${id ? itemLink(id, group ? undefined : variationIdOf(item).replace(/^0$/, "")) : item.itemWebUrl ?? ""}\n`;
}
