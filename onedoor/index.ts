/**
 * BAEWATCH for claude.ai (web and phone), hosted by OneDoor. Read-only eBay lookups.
 * Price alerts stay with the local server, which has the watchlist and the cron job.
 */
import { array, boolean, defineApp, defineProvider, number, object, oauth2, ProviderError, query, router, string } from "apps";
import type { QueryContext } from "apps";
import { createBrowseClient } from "./core/browse.js";
import type { BrowseClient } from "./core/browse.js";
import { INPUTS, TOOLS } from "./core/descriptions.js";
import { formatItem, formatSearch } from "./core/format.js";
import { itemPhotos, QUALITY_NAMES } from "./core/photos.js";
import { priceCheck } from "./core/priceCheck.js";
import { BUYING_NAMES, CONDITION_NAMES, EbayError, SORT_NAMES } from "./core/types.js";

const ebay = defineProvider({
  name: "eBay",
  hosts: ["api.ebay.com"],
  auth: {
    keys: oauth2({
      grant: "client_credentials",
      tokenUrl: "https://api.ebay.com/identity/v1/oauth2/token",
      scopes: ["https://api.ebay.com/oauth/api_scope"],
      tokenEndpointAuthMethod: "client_secret_basic",
      clientGuide: `Use your **Production** keys from [eBay's developer site](https://developer.ebay.com/my/keys):

1. **Client ID** is eBay's **App ID**.
2. **Client secret** is eBay's **Cert ID**.

These keys can only search public listings. They can't see or use your eBay account.`,
    }),
  },
  async health({ fetch, signal, account }) {
    const res = await fetch("https://api.ebay.com/buy/browse/v1/item_summary/search?q=laptop&limit=1", {
      headers: { Authorization: `Bearer ${account.fields.access_token}`, "X-EBAY-C-MARKETPLACE-ID": "EBAY_US" },
      signal,
    });
    if (res.ok) return { accountInfo: { displayName: "eBay search" } };
    const reason = res.status === 401 ? "unauthorized" : res.status === 429 ? "rate_limited" : res.status >= 500 ? "unavailable" : "rejected";
    throw new ProviderError({ reason, status: res.status });
  },
});

const requirements = { user: { accounts: { ebay } } };
type Context = QueryContext<typeof requirements>;

function client(ctx: Context, zip?: string): BrowseClient {
  return createBrowseClient({
    fetch: (url, init) => ctx.fetch(url, { headers: init.headers, signal: AbortSignal.any([init.signal, ctx.signal]) }),
    // OneDoor gets and renews the token; this is a stand-in it swaps for the real one on the way out.
    token: async () => `${ctx.user.accounts.ebay.fields.access_token}`,
    zip,
  });
}

/** Schemas here have no enums, so check the choice and say what's allowed. */
function pick<T extends string>(name: string, value: string, allowed: readonly T[]): T {
  const match = allowed.find((a) => a.toLowerCase() === value.toLowerCase());
  if (!match) throw new Error(`${name} must be one of: ${allowed.join(", ")}`);
  return match;
}

/** Problems are returned as text, so Claude can read them and correct the call. */
async function answer(fn: () => Promise<string>): Promise<{ text: string }> {
  try {
    return { text: await fn() };
  } catch (e) {
    if (e instanceof EbayError && e.status === 401) throw new ProviderError({ reason: "unauthorized", status: 401 });
    return { text: `Error: ${e instanceof Error ? e.message : String(e)}` };
  }
}

const output = object({ text: string() });
const oneOf = (about: string, names: readonly string[]) => string({ description: `${about}. One of: ${names.join(", ")}` });
const zip = string({ description: `${INPUTS.zip}. Ask for it once if you don't know it: without it some shipping is missing` }).optional();
const categoryId = string({ description: INPUTS.categoryId }).optional();
const annotations = { readOnlyHint: true, openWorldHint: true };

const search = query(
  {
    title: "Search eBay",
    description: TOOLS.search,
    annotations,
    input: object({
      query: string({ minLength: 1, description: INPUTS.query }),
      condition: oneOf(INPUTS.condition, CONDITION_NAMES).default("All"),
      min_price: number({ description: INPUTS.minPrice }).optional(),
      max_price: number({ description: INPUTS.maxPrice }).optional(),
      sort: oneOf(INPUTS.sort, SORT_NAMES).default("best_match"),
      buying_option: oneOf(INPUTS.buyingOption, BUYING_NAMES).default("buy_it_now"),
      category_id: categoryId,
      limit: number({ description: INPUTS.limit }).default(10),
      zip,
    }),
    output,
  },
  (ctx: Context, a) =>
    answer(async () => {
      const found = await client(ctx, a.zip).search(a.query, {
        condition: pick("condition", a.condition, CONDITION_NAMES),
        minPrice: a.min_price,
        maxPrice: a.max_price,
        sort: pick("sort", a.sort, SORT_NAMES),
        buyingOption: pick("buying_option", a.buying_option, BUYING_NAMES),
        categoryId: a.category_id,
        limit: Math.min(a.limit, 50),
        zip: a.zip,
      });
      return formatSearch(found, !a.zip);
    })
);

const price = query(
  {
    title: "Check a price",
    description: TOOLS.priceCheck,
    annotations,
    input: object({
      query: string({ minLength: 1, description: INPUTS.priceQuery }),
      asking_price: number({ description: INPUTS.askingPrice }).optional(),
      condition: oneOf(INPUTS.priceCondition, CONDITION_NAMES).default("All"),
      category_id: categoryId,
      zip,
    }),
    output,
  },
  (ctx: Context, a) =>
    answer(() =>
      priceCheck(client(ctx, a.zip), {
        query: a.query,
        askingPrice: a.asking_price,
        condition: pick("condition", a.condition, CONDITION_NAMES),
        categoryId: a.category_id,
        zip: a.zip,
      })
    )
);

const details = query(
  {
    title: "Look at one listing",
    description: TOOLS.itemDetails,
    annotations,
    input: object({
      item: string({ minLength: 1, description: INPUTS.item }),
      full_description: boolean({ description: INPUTS.fullDescription }).default(false),
      zip,
    }),
    output,
  },
  (ctx: Context, a) => answer(async () => formatItem(await client(ctx, a.zip).item(a.item, a.zip), { fullDescription: a.full_description }))
);

/** MCP image blocks: OneDoor hands each one to Claude as a picture, wherever it sits in the result. */
const image = object({ type: string(), mimeType: string(), data: string() });

const photos = query(
  {
    title: "Look at a listing's photos",
    description: TOOLS.itemPhotos,
    annotations,
    input: object({
      item: string({ minLength: 1, description: INPUTS.item }),
      photos: string({ description: INPUTS.photos }).default("all"),
      quality: oneOf(INPUTS.quality, QUALITY_NAMES).default("medium"),
    }),
    output: object({ text: string(), photos: array(object({ number: number(), image })) }),
  },
  async (ctx: Context, a) => {
    try {
      const r = await itemPhotos(
        client(ctx),
        // Photos are public, so they're fetched without the eBay token.
        (url, init) => ctx.fetch(url, { signal: AbortSignal.any([init.signal, ctx.signal]) }),
        { item: a.item, photos: a.photos, quality: pick("quality", a.quality, QUALITY_NAMES) }
      );
      return {
        text: r.text,
        photos: r.photos.flatMap((p) => (p.image ? [{ number: p.number, image: { type: "image", ...p.image } }] : [])),
      };
    } catch (e) {
      if (e instanceof EbayError && e.status === 401) throw new ProviderError({ reason: "unauthorized", status: 401 });
      return { text: `Error: ${e instanceof Error ? e.message : String(e)}`, photos: [] };
    }
  }
);

export default defineApp(requirements, {
  tools: router({ search_active: search, price_check: price, item_details: details, item_photos: photos }),
});
