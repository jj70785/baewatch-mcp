import { BUYING_FILTERS, CONDITIONS, EbayError, Listing, SearchOptions, SearchResult, SELLER_NAME, SORTS, errorText, itemLink } from "./types.js";

/**
 * eBay Browse API client with no Node-only code, so the local MCP server and the
 * OneDoor app share it. The caller supplies fetch and the access token.
 */
export interface BrowseDeps {
  fetch: (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;
  /** `renew` is true after eBay rejected the previous token. */
  token: (renew: boolean) => Promise<string>;
  baseUrl?: string;
  /** Buyer ZIP. Without it eBay leaves calculated shipping blank. */
  zip?: string;
  /** Waits between retries of a busy or failing eBay. */
  retryDelaysMs?: number[];
}

export interface BrowseClient {
  readonly hasZip: boolean;
  search(query: string, opts?: SearchOptions): Promise<SearchResult>;
  item(ref: string, zip?: string): Promise<any>;
}

export const TIMEOUT_MS = 15_000;
const RETRY_DELAYS_MS = [1000, 3000];
export const isZip = (s: string): boolean => /^\d{5}$/.test(s);
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** Item number (and variation, if the link picked one) from a number, an eBay link or a v1|…|… id. */
export function parseItemRef(input: string): { itemId: string; variationId?: string } {
  const s = input.trim();
  const v1 = /^v1\|(\d{9,})\|(\d+)$/.exec(s);
  const itemId =
    (/^\d{9,}$/.test(s) && s) ||
    v1?.[1] ||
    // /itm/<id> or /itm/<title-slug>/<id>; a slug can contain long numbers too (ISBNs).
    /\/itm\/(?:[^/?#]+\/)?(\d{9,})(?=[/?#]|$)/i.exec(s)?.[1] ||
    // Product pages (/p/<product>?iid=<id>) carry the item number in iid.
    /[?&](?:iid|item)=(\d{9,})/i.exec(s)?.[1];
  if (!itemId) throw new Error(`"${input}" doesn't look like an eBay item number or listing link.`);
  const variationId = v1?.[2] ?? /[?&]var=(\d+)/i.exec(s)?.[1];
  return variationId && variationId !== "0" ? { itemId, variationId } : { itemId };
}

/** A positive price, or null. Never turns a missing price into $0. */
export function amount(value: unknown): number | null {
  const n = typeof value === "string" || typeof value === "number" ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function shippingOf(item: any): number | null {
  return amount(item.shippingOptions?.[0]?.shippingCost?.value);
}

function sellerFeedback(seller: any): string | null {
  if (!seller?.feedbackPercentage) return null;
  if (!Number(seller.feedbackScore)) return "with no feedback yet";
  return `${seller.feedbackPercentage}% (${Number(seller.feedbackScore).toLocaleString("en-US")})`;
}

function toListing(item: any): Listing | null {
  const itemId = String(item.legacyItemId ?? /\|(\d+)\|/.exec(item.itemId ?? "")?.[1] ?? "");
  const price = amount(item.price?.value) ?? amount(item.currentBidPrice?.value);
  if (!itemId || price === null) return null;
  const categoryId = String(item.leafCategoryIds?.[0] ?? item.categories?.[0]?.categoryId ?? "");
  const variationId = /^v1\|\d+\|(\d+)$/.exec(item.itemId ?? "")?.[1] ?? "0";
  return {
    itemId,
    variationId: variationId === "0" ? null : variationId,
    title: item.title || "Untitled listing",
    price,
    currency: item.price?.currency ?? item.currentBidPrice?.currency ?? "USD",
    condition: item.condition || "Condition not stated",
    conditionId: String(item.conditionId ?? ""),
    link: itemLink(itemId, variationId === "0" ? undefined : variationId),
    shippingCost: shippingOf(item),
    buyingOptions: item.buyingOptions ?? [],
    currentBid: amount(item.currentBidPrice?.value),
    bidCount: Number(item.bidCount ?? 0),
    endsAt: item.itemEndDate ?? null,
    createdAt: item.itemCreationDate ?? null,
    categoryId,
    categoryName: item.categories?.find((c: any) => String(c.categoryId) === categoryId)?.categoryName ?? "",
    sellerFeedback: sellerFeedback(item.seller),
    seller: typeof item.seller?.username === "string" && item.seller.username ? item.seller.username : null,
    sellerScore: amount(item.seller?.feedbackScore),
    sellerPercent: amount(item.seller?.feedbackPercentage),
  };
}

/**
 * Ask eBay, with a time limit, and again after a pause when it can't be reached, is busy or
 * failing. Returns the last answer whatever its status; `body` is undefined if it isn't JSON.
 */
export async function askEbay(send: (signal: AbortSignal) => Promise<Response>, delays: number[] = RETRY_DELAYS_MS): Promise<{ res: Response; body: any }> {
  for (let attempt = 0; ; attempt++) {
    const retry = attempt < delays.length;
    try {
      const res = await send(AbortSignal.timeout(TIMEOUT_MS));
      const body = await res.json().catch((e) => {
        // A body cut off by the timeout is a network failure, not an empty answer.
        if (e?.name === "TimeoutError" || e?.name === "AbortError") throw e;
        return undefined;
      });
      if (!retry || !(res.status === 429 || res.status >= 500)) return { res, body };
    } catch (e: any) {
      if (!retry) {
        const why = e?.name === "TimeoutError" ? `no answer in ${TIMEOUT_MS / 1000} seconds` : e?.cause?.code ?? errorText(e);
        throw new EbayError(`Can't reach eBay (${why}). Check the internet connection.`, 0);
      }
    }
    await sleep(delays[attempt]);
  }
}

export function createBrowseClient(deps: BrowseDeps): BrowseClient {
  const base = `${deps.baseUrl ?? "https://api.ebay.com"}/buy/browse/v1`;
  const defaultZip = deps.zip && isZip(deps.zip) ? deps.zip : undefined;

  async function get(path: string, zip = defaultZip): Promise<any> {
    if (zip && !isZip(zip)) throw new Error(`"${zip}" isn't a 5-digit US ZIP code.`);
    for (let renew = false; ; renew = true) {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${await deps.token(renew)}`,
        "X-EBAY-C-MARKETPLACE-ID": "EBAY_US",
      };
      // With a buyer ZIP, eBay fills in calculated shipping instead of leaving it blank.
      if (zip) headers["X-EBAY-C-ENDUSERCTX"] = `contextualLocation=${encodeURIComponent(`country=US,zip=${zip}`)}`;

      const { res, body } = await askEbay((signal) => deps.fetch(base + path, { headers, signal }), deps.retryDelaysMs);
      if (res.ok) {
        if (body && typeof body === "object") return body;
        throw new EbayError("eBay sent an unreadable answer. Try again.", res.status);
      }
      if (res.status === 401 && !renew) continue;
      const errors: any[] = Array.isArray(body?.errors) ? body.errors : [];
      const text = errors.map((e) => e.longMessage || e.message).filter(Boolean).join("; ");
      throw new EbayError(`eBay API error ${res.status}${text ? `: ${text}` : ""}`, res.status, errors.map((e) => Number(e.errorId)));
    }
  }

  return {
    hasZip: defaultZip !== undefined,

    async search(query, opts = {}) {
      if (!query.trim()) throw new Error("The search text is empty.");
      const { minPrice, maxPrice } = opts;
      if ((minPrice ?? 0) < 0 || (maxPrice ?? 0) < 0) throw new Error("Prices can't be negative.");
      if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
        throw new Error(`The minimum price (${minPrice}) is higher than the maximum (${maxPrice}).`);
      }

      const filters = [`buyingOptions:{${BUYING_FILTERS[opts.buyingOption ?? "buy_it_now"]}}`];
      const conditions = CONDITIONS[opts.condition ?? "All"];
      if (conditions.length) filters.push(`conditionIds:{${conditions.join("|")}}`);
      if (minPrice !== undefined || maxPrice !== undefined) {
        filters.push(`price:[${minPrice ?? ""}..${maxPrice ?? ""}]`, "priceCurrency:USD");
      }
      const excluded = (opts.excludeSellers ?? []).map((n) => n.trim()).filter(Boolean);
      const bad = excluded.find((n) => !SELLER_NAME.test(n));
      if (bad !== undefined) throw new Error(`"${bad}" isn't an eBay username (no spaces, |, {, }, : or commas).`);
      if (excluded.length) filters.push(`excludeSellers:{${excluded.join("|")}}`);
      const params = new URLSearchParams({
        q: query.trim(),
        limit: String(Math.min(Math.max(Math.trunc(opts.limit ?? 10), 1), 200)),
        filter: filters.join(","),
      });
      const sort = SORTS[opts.sort ?? "best_match"];
      if (sort) params.set("sort", sort);
      if (opts.categoryId) params.set("category_ids", opts.categoryId);

      const body = await get(`/item_summary/search?${params}`, opts.zip);
      // eBay answers 200 and ignores a filter it doesn't like, so the results would be wrong.
      if (body.warnings?.length) {
        throw new EbayError(`eBay rejected part of the search: ${body.warnings.map((w: any) => w.message).join("; ")}`, 200);
      }
      if (typeof body.total !== "number") throw new EbayError("eBay sent an incomplete answer. Try again.", 200);
      const byId = new Map<string, Listing>();
      for (const raw of body.itemSummaries ?? []) {
        const listing = toListing(raw);
        if (listing) byId.set(listing.itemId, listing);
      }
      return { listings: [...byId.values()], total: body.total };
    },

    /** One listing. A listing with options (sizes, colors) and no option picked returns `{ items: [...] }`. */
    async item(ref, zip) {
      const { itemId, variationId } = parseItemRef(ref);
      const variation = variationId ? `&legacy_variation_id=${variationId}` : "";
      try {
        return await get(`/item/get_item_by_legacy_id?legacy_item_id=${itemId}${variation}`, zip);
      } catch (e) {
        if (!(e instanceof EbayError && e.ids.includes(11006))) throw e;
        return get(`/item/get_items_by_item_group?item_group_id=${itemId}`, zip);
      }
    },
  };
}
