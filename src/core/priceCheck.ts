import { BrowseClient } from "./browse.js";
import { formatPrice, listingLine, NO_ZIP_TIP } from "./format.js";
import { calculateStats, percentileRank, removeOutliers } from "./stats.js";
import { isAccessoryTitle, isJunkTitle } from "./titles.js";
import { CONDITIONS, Condition, FOR_PARTS_ID, Listing } from "./types.js";

export interface PriceCheckInput {
  query: string;
  askingPrice?: number;
  condition?: Condition;
  categoryId?: string;
  zip?: string;
}

const COMPS = 100;
/** A category needs this share of the results before it's trusted to be "the item itself". */
const MAIN_CATEGORY_SHARE = 0.6;
const MIN_PER_CONDITION = 3;
/** Below this share of the usual price, a "working" listing is an accessory or a mistake. */
const ACCESSORY_SHARE = 0.25;

/** The category most listings are in, if one clearly dominates. */
export function mainCategory(listings: Listing[]): { id: string; name: string } | null {
  const counts = new Map<string, { name: string; n: number }>();
  for (const l of listings) {
    if (!l.categoryId) continue;
    const c = counts.get(l.categoryId) ?? { name: l.categoryName, n: 0 };
    c.n++;
    counts.set(l.categoryId, c);
  }
  const top = [...counts].sort((a, b) => b[1].n - a[1].n)[0];
  return top && top[1].n / listings.length >= MAIN_CATEGORY_SHARE ? { id: top[0], name: top[1].name || `category ${top[0]}` } : null;
}

const conditionGroup = (l: Listing): Condition | null => {
  const has = (c: Condition) => (CONDITIONS[c] as readonly string[]).includes(l.conditionId);
  return (["New", "Open Box", "Refurbished", "Used"] as const).find(has) ?? null;
};

export async function priceCheck(ebay: BrowseClient, input: PriceCheckInput): Promise<string> {
  const { query, askingPrice, condition = "All", zip } = input;
  if (askingPrice !== undefined && askingPrice <= 0) throw new Error("The asking price must be more than 0.");

  // A narrow condition skews what comes back: "Steam Deck, New" is mostly cases and stickers. So learn
  // the item's own category and usual price from all conditions first, then look for comps.
  const all = await ebay.search(query, { limit: COMPS, zip, categoryId: input.categoryId });
  const category = input.categoryId ? { id: input.categoryId, name: `category ${input.categoryId}` } : mainCategory(all.listings);
  const { listings, total } =
    condition === "All" ? all : await ebay.search(query, { condition, limit: COMPS, zip, categoryId: category?.id });
  if (!listings.length) return `No current listings found for "${query}"${condition === "All" ? "" : ` in condition "${condition}"`}. Try broader words.`;

  const inMain = (l: Listing) => !!input.categoryId || !category || l.categoryId === category.id;
  const works = (l: Listing) => l.conditionId !== FOR_PARTS_ID && !isJunkTitle(l.title, query) && !isAccessoryTitle(l.title, query);
  const payable = (l: Listing) => l.price + (l.shippingCost ?? 0);

  const inCategory = listings.filter(inMain);
  const notJunk = condition === "For Parts" ? inCategory : inCategory.filter(works);
  // Sellers also put cases and buttons in the item's own category. Nothing that cheap is the item.
  const usual = all.listings.filter((l) => inMain(l) && works(l)).map(payable);
  const floor = condition === "For Parts" || !usual.length ? 0 : calculateStats(usual).median * ACCESSORY_SHARE;
  const working = notJunk.filter((l) => payable(l) >= floor);
  if (!working.length) return `All ${listings.length} results for "${query}" looked like parts, broken items or accessories.`;

  // Only fold shipping in when eBay quoted it for nearly everything; otherwise free-shipping
  // listings would look expensive next to unquoted ones.
  const quoted = working.filter((l) => l.shippingCost !== null);
  const withShipping = quoted.length / working.length >= 0.8;
  const comps = withShipping ? quoted : working;
  const value = (l: Listing) => l.price + (withShipping ? l.shippingCost ?? 0 : 0);
  const { kept, removed } = removeOutliers(comps, value);
  const values = kept.map(value);
  const stats = calculateStats(values);
  const hasZip = ebay.hasZip || !!zip;

  let out = `## Price check: ${query}${condition === "All" ? "" : ` (${condition})`}\n\n`;
  out += `**Current Buy It Now asking prices**, ${withShipping ? "including shipping" : "NOT including shipping"}: ${stats.count} comps`;
  out += ` from ${total.toLocaleString("en-US")} matching listings${category ? ` in ${category.name} (category_id ${category.id})` : ""}\n`;
  out += `- Median: ${formatPrice(stats.median)}\n- Average: ${formatPrice(stats.average)}\n`;
  out += `- Range: ${formatPrice(stats.lowest)} – ${formatPrice(stats.highest)}\n`;

  if (condition === "All") {
    const groups = (["New", "Open Box", "Refurbished", "Used"] as const)
      .map((name) => ({ name, prices: kept.filter((l) => conditionGroup(l) === name).map(value) }))
      .filter((g) => g.prices.length >= MIN_PER_CONDITION);
    if (groups.length > 1) {
      out += `- Median by condition: ${groups.map((g) => `${g.name} ${formatPrice(calculateStats(g.prices).median)} (${g.prices.length})`).join(", ")}\n`;
    }
  }

  const left: string[] = [];
  const skip = (n: number, why: string) => n && left.push(`${n} ${why}`);
  skip(listings.length - inCategory.length, "in other categories");
  skip(inCategory.length - notJunk.length, "parts/accessories/broken/locked");
  skip(notJunk.length - working.length, `far too cheap to be the item (under ${formatPrice(floor)})`);
  skip(working.length - comps.length, `without a shipping quote${hasZip ? " (usually pickup only)" : ""}`);
  skip(removed.length, "price outliers");
  if (left.length) out += `- Left out: ${left.join(", ")}\n`;

  out += `\n**Cheapest comps:**\n`;
  // Ranked by what's known to be payable, even when the stats above leave shipping out.
  for (const l of [...kept].sort((a, b) => payable(a) - payable(b)).slice(0, 3)) out += listingLine(l);

  if (askingPrice !== undefined) {
    const diff = ((askingPrice - stats.median) / stats.median) * 100;
    const where = Math.abs(diff) < 1 ? "right at the median" : `${Math.abs(diff).toFixed(0)}% ${diff < 0 ? "below" : "above"} the median`;
    out += `\n**Deal check:** ${formatPrice(askingPrice)} is ${where}; ${Math.round(percentileRank(values, askingPrice) * 100)}% of comps are cheaper.\n`;
  }

  const notes = ["These are asking prices, not sold prices. Overpriced listings sit unsold, so real sale prices usually land below the median."];
  if (stats.count < 8) notes.push(`Only ${stats.count} comps, so treat this as a rough guide.`);
  if (!category) notes.push("Results are spread over several categories, so accessories may be mixed in. Use more specific words or pass category_id.");
  if (!hasZip && quoted.length < working.length) notes.push(NO_ZIP_TIP);
  return `${out}\n_${notes.join(" ")}_\n`;
}
