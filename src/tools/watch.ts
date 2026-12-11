import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { parseItemRef } from "../core/browse.js";
import { formatVariations, timeLeft } from "../core/format.js";
import { isVariationGroup, readItem } from "../core/item.js";
import { INPUTS } from "../core/descriptions.js";
import { clip, itemLink, money } from "../core/types.js";
import { ebayClient } from "../ebay/node.js";
import { runChecks, searchMatches } from "../watch/check.js";
import { addWatch, ItemWatch, readStore, removeWatch, Watch, WATCHLIST_PATH, WatchEvent } from "../watch/store.js";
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
    `${w.exclude.length ? `, excluding ${w.exclude.join(", ")}` : ""} · ${w.seen.length} listings seen${checkedAt(w)}`
  );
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

export function registerWatchTools(server: McpServer): void {
  const price = z.number().positive();
  const words = z.array(z.string().trim().min(1)).default([]);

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
        "Save an eBay search. The scheduled checker alerts on NEW Buy It Now listings whose total with shipping is in range. Titles that say parts, broken, locked, issues etc. are skipped automatically. Listings that already exist when you add it are not alerted.",
      inputSchema: {
        query: z.string().trim().min(1).describe("Search words, e.g. 'MacBook Pro 16 2019 i9'"),
        max_total: price.describe("Max total price including shipping"),
        min_total: z.number().nonnegative().optional().describe("Min total; use it to skip accessories like chargers and cases"),
        condition: z.enum(["All", "New", "Open Box", "Refurbished", "Used"]).default("All").describe(INPUTS.condition),
        exclude: words.describe("Extra title words to skip, e.g. ['13 inch', '2017']. Whole words only: '8gb' doesn't match 128GB"),
        must_include: words.describe("Words that must ALL be in the title, e.g. ['i9']. eBay's search is loose, so this cuts noise a lot"),
        category_id: z.string().regex(/^\d+$/, "Use the category's number").optional().describe(INPUTS.categoryId),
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
        };
        const now = new Date().toISOString();
        const { matches, rules } = await searchMatches(ebayClient(), spec);
        const { watch } = addWatch({ kind: "search", ...spec, addedAt: now, lastCheck: now, seen: matches.map((l) => l.itemId), rules });
        const cheapest = [...matches]
          .sort((x, y) => x.total - y.total)
          .slice(0, 5)
          .map((l) => `- ${money(l.total)}${l.shippingCost === null ? " + unknown shipping" : ""} ${clip(l.title, 80)}\n  ${l.link}`);
        return (
          `Saved search (${watch.id}). ${matches.length} listings match right now (not alerted).` +
          `${cheapest.length ? `\nCheapest current matches:\n${cheapest.join("\n")}` : ""}\nFrom now on, new matches will be alerted.`
        );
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
