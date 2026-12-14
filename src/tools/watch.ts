import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { parseItemRef } from "../core/browse.js";
import { formatVariations, timeLeft } from "../core/format.js";
import { isVariationGroup, readItem } from "../core/item.js";
import { INPUTS } from "../core/descriptions.js";
import { clip, itemLink, money, SELLER_NAME, sellerKey } from "../core/types.js";
import { ebayClient } from "../ebay/node.js";
import { Match, MAX_SEARCH_ALERTS, runChecks, SearchSpec, searchMatches, topSellers } from "../watch/check.js";
import { addWatch, ItemWatch, readStore, removeWatch, SearchWatch, updateStore, Watch, WATCHLIST_PATH, WatchEvent, withCheckLock } from "../watch/store.js";
import { reply } from "./result.js";

const checkedAt = (w: Watch) => (w.lastCheck ? ` · checked ${w.lastCheck.slice(0, 16).replace("T", " ")} UTC` : "");

function itemPrice(w: ItemWatch): string {
  if (w.lastTotal === undefined) return "price unknown";
  return `${money(w.lastTotal)}${w.lastShipping === null ? " + unknown shipping" : " shipped"}${w.auctionOnly ? " (current bid)" : ""}`;
}

function describe(w: Watch): string {
  if (w.kind === "item") {
    const first = w.history[0]?.total;
    return (
      `- **${w.id}** item ${w.status === "ended" ? "**SOLD/ENDED**" : itemPrice(w)}` +
      `${w.target !== undefined ? ` (target ${money(w.target)})` : ""}` +
      `${first !== undefined && first !== w.lastTotal ? ` | was ${money(first)} at first` : ""}\n  ${w.title}\n  ${w.link}${checkedAt(w)}`
    );
  }
  return (
    `- **${w.id}** search "${w.query}" ${w.minTotal ? `${money(w.minTotal)}–` : "up to "}${money(w.maxTotal)} shipped, ${w.condition}` +
    `${w.categoryId ? `, category ${w.categoryId}` : ""}` +
    `${w.mustInclude?.length ? `, title must have ${w.mustInclude.join(" + ")}` : ""}` +
    `${w.exclude.length ? `, excluding ${w.exclude.join(", ")}` : ""}${sellerRules(w)} · ${w.seen.length} listings seen${checkedAt(w)}`
  );
}

function sellerRules(w: SearchSpec): string {
  const rules = [
    w.excludeSellers?.length ? `not from ${w.excludeSellers.join(", ")}` : "",
    w.minSellerFeedback ? `sellers with ${w.minSellerFeedback}+ feedback` : "",
    w.minSellerPercent ? `${w.minSellerPercent}%+ positive` : "",
    w.skipMultiOption ? "no multi-option listings" : "",
  ].filter(Boolean);
  return rules.length ? `, ${rules.join(", ")}` : "";
}

/** The cheapest matches and who is selling them, so a flooding seller shows up straight away. */
function matchSummary(matches: Match[], what: string): string {
  const cheapest = [...matches]
    .sort((x, y) => x.total - y.total)
    .slice(0, 5)
    .map((l) => `- ${money(l.total)}${l.shippingCost === null ? " + unknown shipping" : ""} ${clip(l.title, 80)}${l.seller ? ` (${l.seller})` : ""}\n  ${l.link}`);
  return (
    `${matches.length} listings match right now (${what}).` +
    `${matches.length ? `\nSellers with the most matches: ${topSellers(matches)}.` : ""}` +
    `${cheapest.length ? `\nCheapest current matches:\n${cheapest.join("\n")}` : ""}`
  );
}

/** Usernames tidied and checked, without repeats. */
function sellerNames(names: string[] | undefined): string[] | undefined {
  if (!names) return undefined;
  const out = new Map<string, string>();
  for (const n of names.map((x) => x.trim()).filter(Boolean)) {
    if (!SELLER_NAME.test(n)) throw new Error(`"${n}" isn't an eBay username (no spaces, |, {, }, : or commas).`);
    out.set(sellerKey(n), n);
  }
  return [...out.values()];
}

const formatEvents = (events: WatchEvent[]) =>
  events.map((e) => `- ${e.level === "alert" ? "🔔 " : ""}${e.text}${e.link ? `\n  ${e.link}` : ""}`).join("\n");

async function watchItem(item: string, target?: number): Promise<string> {
  const ref = parseItemRef(item);
  const data = await ebayClient().item(item);
  if (isVariationGroup(data)) {
    const link = itemLink(ref.itemId, "<number>");
    throw new Error(`this listing has several options with their own prices. Pick one and add it as ${link}\n\n${formatVariations(data.items)}`);
  }
  const now = new Date().toISOString();
  const s = readItem(data);
  if (s.ended) throw new Error(`"${s.title}" has already sold or ended.`);
  const total = Math.round((s.price + (s.shipping ?? 0)) * 100) / 100;
  const targetMet = target !== undefined && total <= target;
  const { watch, existed } = addWatch({
    kind: "item",
    itemId: ref.itemId,
    variationId: ref.variationId,
    title: s.title,
    link: itemLink(ref.itemId, ref.variationId),
    target,
    addedAt: now,
    status: "active",
    lastShipping: s.shipping,
    lastTotal: total,
    baseTotal: total,
    targetMet,
    auctionOnly: s.auctionOnly,
    original: s.original,
    lastCheck: now,
    history: [{ t: now, total }],
  });
  if (existed) return `Already watching this one:\n${describe(watch)}\nTo change the target, remove ${watch.id} and add it again.`;

  const priceNow = itemPrice(watch as ItemWatch);
  let out = `Watching (${watch.id}): ${s.title}\nNow ${priceNow}`;
  if (s.auctionOnly) {
    out += `. It's an auction${s.endsAt ? ` ending ${timeLeft(s.endsAt)}` : ""}, so you'll be alerted in its last hour${target === undefined ? "" : ` if it's still at ${money(target)} or less`}, and when it ends.`;
  } else {
    if (targetMet) out += `, which is ALREADY at or below your ${money(target!)} target`;
    else if (target !== undefined) out += `. You'll be alerted at ${money(target)} or less`;
    out += `. You'll also be alerted if the price drops by $1 or more, ${s.auction ? "in the last hour of the auction, " : ""}or if it sells.`;
  }
  if (s.shipping === null) out += "\neBay didn't quote shipping, so totals leave it out. Setting EBAY_ZIP usually fixes that.";
  return out;
}

const SELLERS_HELP =
  "eBay usernames whose listings never alert, e.g. ['wirelesssdepot']. Use it when one seller floods the search with listings you don't want; any case works";
const FEEDBACK_HELP = "Skip sellers with fewer feedback ratings than this, e.g. 50, to cut brand-new accounts";
const PERCENT_HELP = "Skip sellers whose positive feedback is below this percent, e.g. 98";
const MULTI_HELP =
  "Skip listings with several options (e.g. 'NEW S25 Ultra/S24 Ultra/S23 Ultra' with a model menu). eBay shows the cheapest option's price, often for a different model than you want, so these alert at prices you can't get. Good for phones";

export function registerWatchTools(server: McpServer): void {
  const price = z.number().positive();
  const words = z.array(z.string().trim().min(1)).default([]);
  const sellers = z.array(z.string().trim().min(1)).max(100);
  const feedback = z.number().int().nonnegative();
  const percent = z.number().min(0).max(100);

  server.registerTool(
    "watch_item",
    {
      description:
        "Track one eBay listing. The scheduled checker alerts when its total with shipping drops or hits your target, when an auction is about to end, or when it sells or ends.",
      inputSchema: {
        item: z.string().describe(INPUTS.item),
        target_price: price.optional().describe("Alert when the total with shipping is at or below this"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (a) => reply(() => watchItem(a.item, a.target_price))
  );

  server.registerTool(
    "watch_search",
    {
      description:
        "Save an eBay search. The scheduled checker alerts on NEW Buy It Now listings whose total with shipping is in range. Titles that say parts, broken, locked, issues etc. are skipped automatically. Listings that already exist when you add it are not alerted. " +
        "Seller rules (exclude_sellers, min_seller_feedback, min_seller_percent) skip sellers who flood a search or look risky. " +
        "The answer names the sellers with the most current matches: if one seller has most of them, exclude them with watch_edit. " +
        "Each check alerts at most 3 new listings per search, cheapest first, plus one summary of the rest.",
      inputSchema: {
        query: z.string().trim().min(1).describe("Search words, e.g. 'MacBook Pro 16 2019 i9'"),
        max_total: price.describe("Max total price including shipping"),
        min_total: z.number().nonnegative().optional().describe("Min total; use it to skip accessories like chargers and cases"),
        condition: z.enum(["All", "New", "Open Box", "Refurbished", "Used"]).default("All").describe(INPUTS.condition),
        exclude: words.describe("Extra title words to skip, e.g. ['13 inch', '2017']. Whole words only: '8gb' doesn't match 128GB"),
        must_include: words.describe("Words that must ALL be in the title, e.g. ['i9']. eBay's search is loose, so this cuts noise a lot"),
        category_id: z.string().regex(/^\d+$/, "Use the category's number").optional().describe(INPUTS.categoryId),
        exclude_sellers: sellers.optional().describe(SELLERS_HELP),
        min_seller_feedback: feedback.optional().describe(FEEDBACK_HELP),
        min_seller_percent: percent.optional().describe(PERCENT_HELP),
        skip_multi_option: z.boolean().default(false).describe(MULTI_HELP),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (a) =>
      reply(async () => {
        if (a.min_total !== undefined && a.min_total > a.max_total) throw new Error("min_total is higher than max_total.");
        const spec = {
          query: a.query,
          maxTotal: a.max_total,
          minTotal: a.min_total,
          condition: a.condition,
          exclude: a.exclude,
          mustInclude: a.must_include,
          categoryId: a.category_id,
          excludeSellers: sellerNames(a.exclude_sellers),
          minSellerFeedback: a.min_seller_feedback || undefined,
          minSellerPercent: a.min_seller_percent || undefined,
          skipMultiOption: a.skip_multi_option || undefined,
        };
        const now = new Date().toISOString();
        const { matches, rules } = await searchMatches(ebayClient(), spec);
        const { watch } = addWatch({ kind: "search", ...spec, addedAt: now, lastCheck: now, seen: matches.map((l) => l.itemId), rules });
        return (
          `Saved search (${watch.id}). ${matchSummary(matches, "not alerted")}\nFrom now on, new matches will be alerted, ` +
          `at most ${MAX_SEARCH_ALERTS} per check plus one summary. If one seller has most of the matches, ` +
          `exclude them with watch_edit (exclude_sellers).`
        );
      })
  );

  server.registerTool(
    "watch_edit",
    {
      description:
        "Change a saved search's filters without starting over: price range, condition, title words, seller rules and skip_multi_option. " +
        "Give only what changes; lists replace the old list (pass [] to clear one), and 0 turns a minimum off. " +
        "Listings on eBay right now that the new filters let in are NOT alerted; only listings that appear later are. " +
        "To search for different words, remove the search and add a new one.",
      inputSchema: {
        id: z.string().trim().describe("Saved search id from watch_list, e.g. 'w3'"),
        max_total: price.optional().describe("Max total price including shipping"),
        min_total: z.number().nonnegative().optional().describe("Min total; 0 turns it off"),
        condition: z.enum(["All", "New", "Open Box", "Refurbished", "Used"]).optional().describe(INPUTS.condition),
        exclude: z.array(z.string().trim().min(1)).optional().describe("Title words to skip (replaces the old list)"),
        must_include: z.array(z.string().trim().min(1)).optional().describe("Words that must ALL be in the title (replaces the old list)"),
        exclude_sellers: sellers.optional().describe(`${SELLERS_HELP}. Replaces the old list`),
        add_exclude_sellers: sellers.optional().describe("Sellers to add to the excluded list, keeping the ones already there"),
        min_seller_feedback: feedback.optional().describe(`${FEEDBACK_HELP}. 0 turns it off`),
        min_seller_percent: percent.optional().describe(`${PERCENT_HELP}. 0 turns it off`),
        skip_multi_option: z.boolean().optional().describe(MULTI_HELP),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (a) =>
      reply(async () => {
        // Inside the check lock, so a scheduled check can't save its older copy over the edit.
        const out = await withCheckLock(async () => {
          const old = readStore().watches.find((w) => w.id === a.id);
          if (!old) throw new Error(`there is no watch with id ${a.id}. Use watch_list to see them.`);
          if (old.kind !== "search") throw new Error(`${a.id} watches one listing, not a search. Remove it and add it again to change the target.`);
          const has = (v: unknown) => v !== undefined;
          const next: SearchWatch = {
            ...old,
            ...(has(a.max_total) && { maxTotal: a.max_total! }),
            ...(has(a.min_total) && { minTotal: a.min_total || undefined }),
            ...(has(a.condition) && { condition: a.condition! }),
            ...(has(a.exclude) && { exclude: a.exclude! }),
            ...(has(a.must_include) && { mustInclude: a.must_include! }),
            ...(has(a.min_seller_feedback) && { minSellerFeedback: a.min_seller_feedback || undefined }),
            ...(has(a.min_seller_percent) && { minSellerPercent: a.min_seller_percent || undefined }),
            ...(has(a.skip_multi_option) && { skipMultiOption: a.skip_multi_option || undefined }),
          };
          const excluded = sellerNames([...(a.exclude_sellers ?? old.excludeSellers ?? []), ...(a.add_exclude_sellers ?? [])])!;
          next.excludeSellers = excluded.length ? excluded : undefined;
          if (next.minTotal !== undefined && next.minTotal > next.maxTotal) throw new Error("min_total would be higher than max_total.");

          const { matches, rules } = await searchMatches(ebayClient(), next);
          // What's on sale now counts as seen, so loosening a filter doesn't flood Telegram.
          const seen = new Set(old.seen);
          next.seen = [...old.seen, ...matches.map((l) => l.itemId).filter((id) => !seen.has(id))];
          next.rules = rules;
          updateStore((s) => {
            s.watches = s.watches.map((w) => (w.id === next.id ? next : w));
          });
          return `Updated ${next.id}:\n${describe(next)}\n\n${matchSummary(matches, "not alerted")}`;
        });
        return out ?? "A check is running right now. Try again in a minute.";
      })
  );

  server.registerTool(
    "watch_list",
    {
      description: "List tracked eBay listings and saved searches with their latest prices.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      reply(() => {
        const { watches, outbox } = readStore();
        if (!watches.length) return `Nothing is being watched yet. Use watch_item or watch_search.\n(Watchlist file: ${WATCHLIST_PATH})`;
        const waiting = outbox.length ? `\n\n${outbox.length} alert(s) are waiting to be sent to Telegram.` : "";
        return `## Watchlist (${watches.length})\n\n${watches.map(describe).join("\n")}${waiting}`;
      })
  );

  server.registerTool(
    "watch_remove",
    {
      description: "Stop watching a listing or saved search.",
      inputSchema: { id: z.string().trim().describe("Watch id from watch_list, e.g. 'w3'") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    (a) =>
      reply(() => {
        const w = removeWatch(a.id);
        if (!w) throw new Error(`there is no watch with id ${a.id}.`);
        return `Removed ${a.id}: ${w.kind === "item" ? w.title : `search "${w.query}"`}`;
      })
  );

  server.registerTool(
    "watch_check",
    {
      description:
        "Check all watches now (or one by id) and report price drops, sold listings and new search matches. Updates the saved state, so the scheduled checker won't alert the same thing again.",
      inputSchema: { id: z.string().trim().optional().describe("Only check this watch id") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (a, { signal }) =>
      reply(async () => {
        const r = await runChecks(ebayClient, { onlyId: a.id, signal });
        if (!r) return "Another check is running right now. Try again in a minute.";
        const errors = r.errors.length ? `\n\nCouldn't check:\n${r.errors.map((e) => `- ${e}`).join("\n")}` : "";
        return `Checked ${r.checked} watch(es).\n\n${r.events.length ? formatEvents(r.events) : "No changes."}${errors}`;
      })
  );
}
