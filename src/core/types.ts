/** A current eBay listing from a Browse API search. */
export interface Listing {
  itemId: string;
  title: string;
  /** Set when the price is for one option (color, storage) of a listing that has several. */
  variationId: string | null;
  /** What you'd pay now: the Buy It Now price, or the current bid on an auction without one. */
  price: number;
  currency: string;
  condition: string;
  conditionId: string;
  link: string;
  /** null = eBay gave no cost (calculated shipping with no buyer ZIP, or local pickup only) */
  shippingCost: number | null;
  buyingOptions: string[];
  /** Set on auctions, including auctions that also have a Buy It Now price. */
  currentBid: number | null;
  bidCount: number;
  endsAt: string | null;
  createdAt: string | null;
  categoryId: string;
  categoryName: string;
  sellerFeedback: string | null; // e.g. "99.2% (1,234)"
  /** The seller's eBay username, as eBay spells it. */
  seller: string | null;
  /** How many feedback ratings the seller has (eBay's feedback score). */
  sellerScore: number | null;
  /** Percent of the seller's feedback that is positive, e.g. 99.2. */
  sellerPercent: number | null;
}

export interface SearchResult {
  listings: Listing[];
  /** Total matching listings on eBay (not just the ones returned) */
  total: number;
}

/**
 * Condition names to eBay condition ids. Refurbished units cost clearly more than
 * ordinary used ones, so "Used" leaves them out.
 * https://developer.ebay.com/devzone/finding/callref/Enums/conditionIdList.html
 */
export const CONDITIONS = {
  All: [],
  New: ["1000"],
  "Open Box": ["1500", "1750"],
  Refurbished: ["2000", "2010", "2020", "2030", "2500"],
  Used: ["2750", "2990", "3000", "3010", "4000", "5000", "6000"],
  "For Parts": ["7000"],
} as const satisfies Record<string, readonly string[]>;

export type Condition = keyof typeof CONDITIONS;
export const CONDITION_NAMES = Object.keys(CONDITIONS) as [Condition, ...Condition[]];
export const FOR_PARTS_ID = "7000";

export const SORTS = {
  best_match: "",
  price_low: "price",
  price_high: "-price",
  newly_listed: "newlyListed",
  ending_soon: "endingSoonest",
} as const;
export type SortOrder = keyof typeof SORTS;
export const SORT_NAMES = Object.keys(SORTS) as [SortOrder, ...SortOrder[]];

export const BUYING_FILTERS = {
  buy_it_now: "FIXED_PRICE",
  auction: "AUCTION",
  all: "FIXED_PRICE|AUCTION",
} as const;
export type BuyingOption = keyof typeof BUYING_FILTERS;
export const BUYING_NAMES = Object.keys(BUYING_FILTERS) as [BuyingOption, ...BuyingOption[]];

export interface SearchOptions {
  condition?: Condition;
  minPrice?: number;
  maxPrice?: number;
  limit?: number;
  sort?: SortOrder;
  buyingOption?: BuyingOption;
  /** eBay category id, e.g. 175672 = Laptops & Netbooks */
  categoryId?: string;
  zip?: string;
  /** eBay usernames whose listings eBay should leave out. */
  excludeSellers?: string[];
}

/** An error eBay (or the network) answered with. `ids` are eBay's own error numbers. */
export class EbayError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly ids: number[] = []
  ) {
    super(message);
    this.name = "EbayError";
  }
}

/** An eBay username as people type it: no spaces, and none of the characters eBay's filters use. */
export const SELLER_NAME = /^[^\s|{}:,]{1,64}$/;
/** Usernames compare without case: eBay won't let two accounts differ only by case. */
export const sellerKey = (name: string): string => name.trim().toLowerCase();

export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** Shorten by whole characters. Cutting an emoji in half makes text that Telegram refuses. */
export const clip = (s: string, n: number): string => (s.length <= n ? s : `${[...s].slice(0, n - 1).join("")}…`);
export const money = (n: number): string => `$${n.toFixed(2)}`;
export const itemLink = (itemId: string, variationId?: string): string =>
  `https://www.ebay.com/itm/${itemId}${variationId ? `?var=${variationId}` : ""}`;
