import { amount, shippingOf } from "./browse.js";

/** The parts of a Browse API getItem answer that decide whether and what you'd pay. */
export interface ItemState {
  title: string;
  /** Buy It Now price, or the current bid when `auctionOnly`. */
  price: number;
  currency: string;
  shipping: number | null;
  /** Price can only go up until it ends, so drops and "Buy It Now" wording don't apply. */
  auctionOnly: boolean;
  currentBid: number | null;
  bidCount: number;
  endsAt: string | null;
  ended: boolean;
  /** For ended listings: true = sold, false = ended unsold, null = eBay didn't say. */
  sold: boolean | null;
}

export const isVariationGroup = (data: any): data is { items: any[] } => Array.isArray(data?.items);

export const inStock = (item: any): boolean =>
  item.estimatedAvailabilities?.[0]?.estimatedAvailabilityStatus !== "OUT_OF_STOCK";

export const variationIdOf = (item: any): string => /^v1\|\d+\|(\d+)$/.exec(item.itemId ?? "")?.[1] ?? "";

export function readItem(item: any, now = Date.now()): ItemState {
  const buyNow = amount(item.price?.value);
  const currentBid = amount(item.currentBidPrice?.value);
  const price = buyNow ?? currentBid;
  if (!item.title || !price) throw new Error("eBay sent this listing without a title or price. Try again.");
  const options: string[] = item.buyingOptions ?? [];
  const stock = item.estimatedAvailabilities?.[0];
  const soldCount = stock?.estimatedSoldQuantity;
  return {
    title: item.title,
    price,
    currency: item.price?.currency ?? item.currentBidPrice?.currency ?? "USD",
    shipping: shippingOf(item),
    auctionOnly: options.includes("AUCTION") && !options.includes("FIXED_PRICE"),
    currentBid,
    bidCount: Number(item.bidCount ?? 0),
    endsAt: item.itemEndDate ?? null,
    ended: !inStock(item) || (!!item.itemEndDate && Date.parse(item.itemEndDate) <= now),
    sold: typeof soldCount === "number" ? soldCount > 0 : null,
  };
}
