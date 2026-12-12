import { amount, shippingOf } from "./browse.js";

/** The parts of a Browse API getItem answer that decide whether and what you'd pay. */
export interface ItemState {
  title: string;
  /** Buy It Now price, or the current bid when `auctionOnly`. */
  price: number;
  currency: string;
  /** The seller's own price and shipping when eBay converted them to dollars, else null. */
  original: string | null;
  shipping: number | null;
  /** Open for bids, with or without a Buy It Now price. */
  auction: boolean;
  /** Price can only go up until it ends, so drops and "Buy It Now" wording don't apply. */
  auctionOnly: boolean;
  currentBid: number | null;
  bidCount: number;
  endsAt: string | null;
  ended: boolean;
  /** For ended listings: true = sold, false = ended unsold, null = eBay didn't say. */
  sold: boolean | null;
  /** An auction with bids that just ended: eBay needs up to a minute to count it as sold. */
  settling: boolean;
}

export const isVariationGroup = (data: any): data is { items: any[] } => Array.isArray(data?.items);

export const inStock = (item: any): boolean =>
  item.estimatedAvailabilities?.[0]?.estimatedAvailabilityStatus !== "OUT_OF_STOCK";

export const variationIdOf = (item: any): string => /^v1\|\d+\|(\d+)$/.exec(item.itemId ?? "")?.[1] ?? "";

const SETTLE_MS = 10 * 60_000;

/** eBay converts foreign prices at the day's rate, so the dollars move while the price doesn't. */
function originalPrice(item: any): string | null {
  const parts = [item.price, item.currentBidPrice, item.shippingOptions?.[0]?.shippingCost];
  if (!parts.some((p) => p?.convertedFromValue)) return null;
  return parts.map((p) => (p ? `${p.convertedFromValue ?? p.value} ${p.convertedFromCurrency ?? p.currency}` : "-")).join(" | ");
}

export function readItem(item: any, now = Date.now()): ItemState {
  const buyNow = amount(item.price?.value);
  const currentBid = amount(item.currentBidPrice?.value);
  const price = buyNow ?? currentBid;
  if (!item.title || !price) throw new Error("eBay sent this listing without a title or price. Try again.");
  const options: string[] = item.buyingOptions ?? [];
  const stock = item.estimatedAvailabilities?.[0];
  const soldCount = stock?.estimatedSoldQuantity;
  const auction = options.includes("AUCTION");
  const auctionOnly = auction && !options.includes("FIXED_PRICE");
  const bidCount = Number(item.bidCount ?? 0);
  const endedAgo = item.itemEndDate ? now - Date.parse(item.itemEndDate) : -1;
  // A seller can end a listing early with some sold and some left; that isn't "sold".
  const leftOver = !auctionOnly && (stock?.estimatedRemainingQuantity ?? stock?.estimatedAvailableQuantity ?? 0) > 0;
  return {
    title: item.title,
    price,
    currency: item.price?.currency ?? item.currentBidPrice?.currency ?? "USD",
    shipping: shippingOf(item),
    original: originalPrice(item),
    auction,
    auctionOnly,
    currentBid,
    bidCount,
    endsAt: item.itemEndDate ?? null,
    ended: !inStock(item) || endedAgo >= 0,
    sold: typeof soldCount !== "number" || (soldCount > 0 && leftOver) ? null : soldCount > 0,
    settling: auction && bidCount > 0 && !soldCount && endedAgo >= 0 && endedAgo < SETTLE_MS,
  };
}
