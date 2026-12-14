import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { INPUTS, TOOLS } from "../core/descriptions.js";
import { formatItem, formatSearch } from "../core/format.js";
import { itemPhotos, QUALITY_NAMES } from "../core/photos.js";
import { priceCheck } from "../core/priceCheck.js";
import { BUYING_NAMES, CONDITION_NAMES, SORT_NAMES, errorText } from "../core/types.js";
import { loadConfig } from "../ebay/config.js";
import { ebayClient } from "../ebay/node.js";
import { reply } from "./result.js";

const price = z.number().nonnegative();
const zip = z.string().regex(/^\d{5}$/, "Use a 5-digit US ZIP").optional().describe(`${INPUTS.zip}. Defaults to the configured one`);
const categoryId = z.string().regex(/^\d+$/, "Use the category's number").optional().describe(INPUTS.categoryId);
const query = z.string().trim().min(1);
const readsEbay = { readOnlyHint: true, openWorldHint: true };

export function registerEbayTools(server: McpServer): void {
  server.registerTool(
    "ebay_status",
    {
      description: "Check whether BAEWATCH has eBay credentials configured (no API call). Use test_ebay_connection to see if they work.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      reply(() => {
        const c = loadConfig();
        return (
          `## eBay config: ${c.problems.length ? "NOT READY" : "READY"}\n\n` +
          c.problems.map((p) => `- Problem: ${p}\n`).join("") +
          `- Config file: ${c.file ?? "none"}\n- App ID: ${c.appId ? "set" : "missing"}\n- Cert ID: ${c.certId ? "set" : "missing"}\n` +
          `- Buyer ZIP: ${c.zip ? "set" : c.badZip ? "IGNORED, it isn't 5 digits" : "not set, so some shipping can't be quoted (add EBAY_ZIP, or zip in the config file)"}\n` +
          `- Environment: ${c.sandbox ? "sandbox" : "production"}\n`
        );
      })
  );

  server.registerTool(
    "test_ebay_connection",
    { description: "Make a live call to eBay to verify the credentials work (gets a token and runs a 1-result search).", annotations: readsEbay },
    () =>
      reply(async () => {
        const { total } = await ebayClient().search("laptop", { limit: 1 });
        return `## eBay connection: OK\n\nA test search for "laptop" matched ${total.toLocaleString("en-US")} listings.`;
      })
  );

  server.registerTool(
    "search_active",
    {
      description: TOOLS.search,
      inputSchema: {
        query: query.describe(INPUTS.query),
        condition: z.enum(CONDITION_NAMES).default("All").describe(INPUTS.condition),
        min_price: price.optional().describe(INPUTS.minPrice),
        max_price: price.optional().describe(INPUTS.maxPrice),
        sort: z.enum(SORT_NAMES).default("best_match").describe(INPUTS.sort),
        buying_option: z.enum(BUYING_NAMES).default("buy_it_now").describe(INPUTS.buyingOption),
        category_id: categoryId,
        limit: z.number().int().min(1).max(50).default(10).describe(INPUTS.limit),
        zip,
        exclude_sellers: z
          .array(z.string().trim().min(1))
          .max(100)
          .optional()
          .describe("eBay usernames to leave out, e.g. ['wirelesssdepot'], when one seller fills the results"),
      },
      annotations: readsEbay,
    },
    (a) =>
      reply(async () => {
        const ebay = ebayClient();
        const found = await ebay.search(a.query, {
          excludeSellers: a.exclude_sellers,
          condition: a.condition,
          minPrice: a.min_price,
          maxPrice: a.max_price,
          sort: a.sort,
          buyingOption: a.buying_option,
          categoryId: a.category_id,
          limit: a.limit,
          zip: a.zip,
        });
        return formatSearch(found, !ebay.hasZip && !a.zip);
      })
  );

  server.registerTool(
    "price_check",
    {
      description: TOOLS.priceCheck,
      inputSchema: {
        query: query.describe(INPUTS.priceQuery),
        asking_price: z.number().positive().optional().describe(INPUTS.askingPrice),
        condition: z.enum(CONDITION_NAMES).default("All").describe(INPUTS.priceCondition),
        category_id: categoryId,
        zip,
      },
      annotations: readsEbay,
    },
    (a) =>
      reply(() =>
        priceCheck(ebayClient(), {
          query: a.query,
          askingPrice: a.asking_price,
          condition: a.condition,
          categoryId: a.category_id,
          zip: a.zip,
        })
      )
  );

  server.registerTool(
    "item_details",
    {
      description: TOOLS.itemDetails,
      inputSchema: {
        item: z.string().describe(INPUTS.item),
        full_description: z.boolean().default(false).describe(INPUTS.fullDescription),
        zip,
      },
      annotations: readsEbay,
    },
    (a) => reply(async () => formatItem(await ebayClient().item(a.item, a.zip), { fullDescription: a.full_description }))
  );

  server.registerTool(
    "item_photos",
    {
      description: TOOLS.itemPhotos,
      inputSchema: {
        item: z.string().describe(INPUTS.item),
        photos: z.string().default("all").describe(INPUTS.photos),
        quality: z.enum(QUALITY_NAMES).default("medium").describe(INPUTS.quality),
      },
      annotations: readsEbay,
    },
    async (a) => {
      try {
        const { text, photos } = await itemPhotos(ebayClient(), (url, init) => fetch(url, init), a);
        const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [{ type: "text", text }];
        for (const p of photos) {
          if (!p.image) continue;
          content.push({ type: "text", text: `Photo ${p.number}:` }, { type: "image", data: p.image.data, mimeType: p.image.mimeType });
        }
        return { content };
      } catch (e) {
        return { content: [{ type: "text" as const, text: `Error: ${errorText(e)}` }], isError: true };
      }
    }
  );
}
