const test = require("node:test");
const assert = require("node:assert/strict");
const { createBrowseClient, parseItemRef } = require("../dist/core/browse.js");
const { isJunkTitle, isAccessoryTitle, titleHas, titleMatchesQuery } = require("../dist/core/titles.js");
const { priceCheck } = require("../dist/core/priceCheck.js");
const { formatItem, formatSearch, timeLeft } = require("../dist/core/format.js");
const { readItem } = require("../dist/core/item.js");

const json = (status, body) => new Response(JSON.stringify(body), { status });
/** A client whose fetch answers from a list, recording each call. */
function fake(answers, opts = {}) {
  const calls = [];
  const tokens = [];
  const client = createBrowseClient({
    fetch: async (url, init) => {
      calls.push({ url: decodeURIComponent(url.replace(/\+/g, " ")), headers: init.headers });
      const a = answers[Math.min(calls.length, answers.length) - 1];
      if (a instanceof Error) throw a;
      return typeof a === "function" ? a(url) : a.clone();
    },
    token: async (renew) => (tokens.push(renew), "T"),
    retryDelaysMs: [0, 0],
    ...opts,
  });
  return { client, calls, tokens };
}
let nextId = 100000000000;
const summary = (title, price, extra = {}) => ({
  legacyItemId: String(nextId++),
  title,
  price: { value: String(price), currency: "USD" },
  condition: "Used",
  conditionId: "3000",
  buyingOptions: ["FIXED_PRICE"],
  leafCategoryIds: ["177"],
  categories: [{ categoryId: "177", categoryName: "Laptops" }],
  shippingOptions: [{ shippingCost: { value: "0.00", currency: "USD" } }],
  ...extra,
});
const page = (items, extra = {}) => json(200, { total: items.length, itemSummaries: items, ...extra });

test("item numbers are read from every kind of link", () => {
  const id = "336937638686";
  for (const s of [
    id,
    ` ${id} `,
    `https://www.ebay.com/itm/${id}`,
    `https://www.ebay.com/itm/${id}?hash=item123456789012`,
    `https://www.ebay.com/itm/Some-Book-9780123456789/${id}?x=1`,
    `https://www.ebay.com/p/25049287324?iid=${id}`,
  ]) assert.deepEqual(parseItemRef(s), { itemId: id }, s);
  assert.deepEqual(parseItemRef(`https://www.ebay.com/itm/${id}?var=535311898159`), { itemId: id, variationId: "535311898159" });
  assert.deepEqual(parseItemRef(`v1|${id}|0`), { itemId: id });
  for (const s of ["", "laptop", "12345", "https://www.ebay.com/p/25049287324"]) assert.throws(() => parseItemRef(s), /doesn't look like/);
});

test("junk titles", () => {
  for (const t of [
    "Dell Latitude 7420 for parts", "iPhone 13 cracked screen", "iPhone 13 BAD ESN", "Laptop won't turn on", "Laptop wont power",
    "iPhone 13 iCloud Locked", "Pixel 8 FRP lock", "Latitude 7420 BIOS Locked", "Laptop No Battery", "Laptop 16GB No SSD", "MacBook i9 READ",
    "MacBook i9 Read", "Laptop Read Description", "Phone blacklisted", "Phone untested", "Switch console doesn't work", "RTX 3070 BAD HDMI",
    "Laptop Fail Battery 80%", "Laptop No OS/AC/SSD", "iPhone 13 No Issues, cracked back glass", "iPhone 13 No iCloud, Cracked Screen",
    "iPhone No iCloud lock / broken face id", "iPhone not locked, for parts", "iPhone no damage or repairs, locked", "iPhone ESN BAD", "Laptop boot loop",
    "Laptop not turning on", "iPhone 13 (Parts)", "Switch lines on screen", "iPhone lot of 5", "AirPods Pro Right Side Only", "Steam Deck LCD Screen Replacement", "iPhone 13 faulty", "Xbox AS-IS", "Switch dead battery",
    "Galaxy S23 Unlocked 256GB *HEAVY IMAGE BURN*", "Galaxy S23 Ultra screen burn-in", "S23 Ultra burned in display", "Pixel 7 minor burn", "S22 burn in",
  ]) assert.equal(isJunkTitle(t), true, t);
  for (const t of [
    "iPhone 13 Unlocked - No Issues", "MacBook Pro No MDM No iCloud Lock", "Steam Deck LCD 64GB", "Desk lamp No Assembly Required",
    "Lego set All Parts Included", "SSD READ 7450MB/s", "Laptop NOT for parts, works great", "Laptop nothing broken", "iPhone 13 AT&T Locked",
    "iPhone 13 Locked to Verizon", "iPhone never repaired no cracks or issues", "Switch OLED Tablet Only", "MacBook New Battery", "iPhone Clean iCloud", "iPhone AT&T Sim Locked", "iPhone T-Mobile (Locked)",
    "iPhone Verizon Wireless Locked", "PS4 Region Locked", "TI-84 Plus LCD Display", "iPhone Crack Free", "Laptop No Battery Issues", "Phone no screen burn",
    "SSD READ/WRITE 7450MB/s", "SSD READ SPEED 7450", "iPhone Fully Unlocked",
    "Galaxy S23 Ultra No Burn-In", "S23 Ultra no image burn", "Galaxy S23 Ultra no burn or cracks", "Burner phone prepaid",
  ]) assert.equal(isJunkTitle(t), false, t);
  assert.equal(isJunkTitle("MSI B550 Motherboard", "B550 motherboard"), false);
  assert.equal(isJunkTitle("MSI B550 Motherboard broken", "B550 motherboard"), true);
  assert.equal(isJunkTitle("Dell 7420 Replacement Battery", "Dell 7420 battery"), false);
});

test("accessories made for the item", () => {
  assert.equal(isAccessoryTitle("USB-C Charger for Dell Latitude 7420", "Dell Latitude 7420"), true);
  assert.equal(isAccessoryTitle("Dell Latitude 7420 great for school", "Dell Latitude 7420"), false);
  assert.equal(isAccessoryTitle("Battery for Dell Latitude 7420", "Dell 7420 battery"), false);
  assert.equal(isAccessoryTitle("Great for School Apple iPad 9", "iPad 9"), false);
});

test("titles must name the model that was asked for", () => {
  const match = (t, q) => titleMatchesQuery(t, q);
  assert.equal(match("Lenovo ThinkPad T480s", "ThinkPad T480"), false);
  assert.equal(match("RTX 2070 Super", "RTX 3070"), false);
  for (const t of ["MSI RTX3070 8GB", "MSI RTX 3070", "MSI RTX-3070"]) for (const q of ["rtx 3070", "RTX3070"]) assert.equal(match(t, q), true, `${t} / ${q}`);
  assert.equal(match("Sony PlayStation 5 Slim", "PS5"), true);
  assert.equal(match("Sony PS5 Slim", "playstation 5"), true);
  assert.equal(match("Sony WH1000XM5 Black", "Sony WH-1000XM5"), true);
  assert.equal(match("Apple iPhone 13 128 GB", "used unlocked iPhone 13 128GB"), true);
});

test("title words match whole words and sizes in any spelling", () => {
  assert.equal(titleHas("iPhone 128GB", "8gb"), false);
  assert.equal(titleHas("Laptop 8 GB RAM", "8gb"), true);
  for (const t of ['MacBook 13"', "MacBook 13-inch", "MacBook 13 in", "MacBook 13 Inch"]) assert.equal(titleHas(t, "13 inch"), true, t);
  assert.equal(titleHas("MacBook 13.3 inch", "13 inch"), false);
  assert.equal(titleHas("Core i9-9880H", "i9"), true);
  assert.equal(titleHas("anything", " "), false);
});

test("search sends the right request", async () => {
  const { client, calls } = fake([page([])], { zip: "90210" });
  await client.search("iphone 13", { condition: "Open Box", minPrice: 10, maxPrice: 20, sort: "price_low", categoryId: "9355", limit: 999 });
  const { url, headers } = calls[0];
  for (const part of ["q=iphone 13", "limit=200", "conditionIds:{1500|1750}", "price:[10..20],priceCurrency:USD", "sort=price", "category_ids=9355"])
    assert.ok(url.includes(part), part);
  assert.equal(headers["X-EBAY-C-ENDUSERCTX"], "contextualLocation=country%3DUS%2Czip%3D90210");
});

test("searches can leave sellers out, and listings name their seller", async () => {
  const seller = { username: "wirelesssdepot", feedbackPercentage: "98.7", feedbackScore: 15234 };
  const { client, calls } = fake([page([summary("Galaxy S23 Ultra", 300, { seller })])]);
  const r = await client.search("s23 ultra", { excludeSellers: [" wirelesssdepot ", "phone-ink"] });
  assert.ok(calls[0].url.includes("excludeSellers:{wirelesssdepot|phone-ink}"), calls[0].url);
  assert.deepEqual([r.listings[0].seller, r.listings[0].sellerScore, r.listings[0].sellerPercent], ["wirelesssdepot", 15234, 98.7]);
  assert.match(formatSearch(r, false), /seller wirelesssdepot 98\.7% \(15,234\)/);
  await assert.rejects(client.search("x", { excludeSellers: ["a|b"] }), /isn't an eBay username/);
  assert.equal(calls.length, 1);
  const bare = await fake([page([summary("x", 5)])]).client.search("x");
  assert.deepEqual([bare.listings[0].seller, bare.listings[0].sellerScore], [null, null]);
});

test("bad searches fail instead of returning wrong results", async () => {
  const { client, calls } = fake([page([], { warnings: [{ errorId: 12002, message: "The price filter value is invalid." }] })]);
  await assert.rejects(client.search(" "), /empty/);
  await assert.rejects(client.search("x", { minPrice: 300, maxPrice: 100 }), /higher than/);
  await assert.rejects(client.search("x", { minPrice: -1 }), /negative/);
  await assert.rejects(client.search("x", { zip: "abcde" }), /ZIP/);
  assert.equal(calls.length, 0);
  await assert.rejects(client.search("x", { categoryId: "1" }), /price filter value is invalid/);
});

test("eBay trouble: renews a token once, retries when busy, then explains", async () => {
  let f = fake([json(401, {}), page([])]);
  await f.client.search("x");
  assert.deepEqual(f.tokens, [false, true]);

  f = fake([json(401, { errors: [{ errorId: 1001, message: "Invalid access token" }] })]);
  await assert.rejects(f.client.search("x"), /401: Invalid access token/);
  assert.equal(f.calls.length, 2);

  f = fake([json(429, {}), json(503, {}), page([])]);
  await f.client.search("x");
  assert.equal(f.calls.length, 3);

  f = fake([json(429, {})]);
  await assert.rejects(f.client.search("x"), /429/);
  assert.equal(f.calls.length, 3);

  f = fake([Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } })]);
  await assert.rejects(f.client.search("x"), /Can't reach eBay \(ENOTFOUND\)/);

  f = fake([new Response("<html>", { status: 200 })]);
  await assert.rejects(f.client.search("x"), /unreadable/);
  f = fake([json(200, {})]);
  await assert.rejects(f.client.search("x"), /incomplete/);
});

test("a listing without a price is skipped, not shown as $0", async () => {
  const { client } = fake([page([summary("no price", 1, { price: undefined }), summary("ok", 5)])]);
  assert.deepEqual((await client.search("x")).listings.map((l) => l.title), ["ok"]);
});

test("a search result for one option of a listing links to that option", async () => {
  const { client } = fake([page([summary("phone", 5, { itemId: "v1|123456789012|99", legacyItemId: "123456789012" })])]);
  const text = formatSearch(await client.search("x"), false);
  assert.match(text, /price of one option[^]*itm\/123456789012\?var=99/);
});

test("listings with options fall back to the option list", async () => {
  const { client, calls } = fake([json(400, { errors: [{ errorId: 11006, message: "group" }] }), json(200, { items: [{ itemId: "v1|1|2" }] })]);
  assert.equal((await client.item("235272916954")).items.length, 1);
  assert.match(calls[1].url, /get_items_by_item_group\?item_group_id=235272916954/);
});

test("price check: right category, no junk or accessories, split by condition", async () => {
  const isNew = { condition: "New", conditionId: "1000" };
  const items = [
    ...[200, 205, 210, 215, 220].map((p) => summary("Dell Latitude 7420", p)),
    ...[300, 310, 320].map((p) => summary("Dell Latitude 7420", p, isNew)),
    summary("Dell Latitude 7420 for parts", 60),
    summary("Charger for Dell Latitude 7420", 70),
    summary("Latitude 7420 button", 5),
    summary("Dell Latitude 7420 screen", 80, { leafCategoryIds: ["31569"] }),
  ];
  const { client, calls } = fake([page(items)], { zip: "90210" });
  const text = await priceCheck(client, { query: "Dell Latitude 7420", askingPrice: 150 });
  assert.match(text, /8 comps/);
  assert.match(text, /Median: \$217\.50/);
  assert.match(text, /New \$310\.00 \(3\), Used \$210\.00 \(5\)/);
  assert.match(text, /1 in other categories, 2 parts\/accessories\/broken\/locked, 1 far too cheap/);
  assert.match(text, /\$150\.00 is 31% below the median; 0% of comps are cheaper\.\nCompare it with the right condition: 52% below the New median, 29% below the Used median/);
  assert.equal(calls.length, 1);

  const second = fake([page(items), page(items.filter((i) => i.conditionId === "1000"))]);
  assert.match(await priceCheck(second.client, { query: "Dell Latitude 7420", condition: "New" }), /Median: \$310\.00/);
  assert.match(second.calls[1].url, /conditionIds:\{1000\}.*category_ids=177/);
});

test("price check: other models are left out when enough exact ones remain", async () => {
  const exact = Array.from({ length: 8 }, (_, i) => summary("ThinkPad T480", 300 + i));
  const others = Array.from({ length: 8 }, (_, i) => summary("ThinkPad T480s", 200 + i));
  let text = await priceCheck(fake([page([...exact, ...others])]).client, { query: "ThinkPad T480" });
  assert.match(text, /8 comps[^]*Median: \$303\.50[^]*8 other models/);
  text = await priceCheck(fake([page([...exact.slice(0, 3), ...others])]).client, { query: "ThinkPad T480" });
  assert.match(text, /3 comps[^]*Median: \$301\.00[^]*Only 3 comps, so treat this as a rough guide/);
  text = await priceCheck(fake([page([...exact.slice(0, 2), ...others])]).client, { query: "ThinkPad T480" });
  assert.match(text, /Only 2 titles contain every word/);
});

test("price check: nothing found, nothing usable, and shipping left out when rarely quoted", async () => {
  assert.match(await priceCheck(fake([page([])]).client, { query: "zzz" }), /No current listings/);
  assert.match(await priceCheck(fake([page([summary("x for parts", 5)])]).client, { query: "x" }), /All 1 results/);
  const items = [10, 11, 12].map((p) => summary("thing", p, { shippingOptions: undefined }));
  assert.match(await priceCheck(fake([page(items)]).client, { query: "thing" }), /NOT including shipping[^]*No buyer ZIP is set/);
});

test("auctions show the bid, the count and the time left", async () => {
  const endsAt = new Date(Date.now() + 90 * 60_000 + 5000).toISOString();
  const bid = { currentBidPrice: { value: "71.00", currency: "USD" }, bidCount: 1, itemEndDate: endsAt };
  const { client } = fake([
    page([summary("only auction", 0, { ...bid, price: undefined, buyingOptions: ["AUCTION"] }), summary("both", 200, { ...bid, buyingOptions: ["FIXED_PRICE", "AUCTION"] })]),
  ]);
  const text = formatSearch(await client.search("x"), false);
  assert.match(text, /\$71\.00\*\* current bid \(1 bid\) free shipping — only auction \(Used\) \[Auction, ends in 1 h 30 min\]/);
  assert.match(text, /\$200\.00\*\* free shipping — both \(Used\) \[Buy It Now \/ Auction, ends in 1 h 30 min, bidding at \$71\.00 \(1 bid\)\]/);
  assert.equal(timeLeft("nonsense"), "at an unknown time");
});

test("item details mark sold-out options and put the ones in stock first", () => {
  const option = (id, color, price, status) => ({
    itemId: `v1|235272916954|${id}`, legacyItemId: "235272916954", title: "Phone", price: { value: String(price), currency: "USD" },
    localizedAspects: [{ name: "Color", value: color }, { name: "Brand", value: "Apple" }],
    estimatedAvailabilities: [{ estimatedAvailabilityStatus: status }],
  });
  const text = formatItem({ items: [option(1, "Red", 100, "OUT_OF_STOCK"), option(2, "Blue", 120, "IN_STOCK")] });
  assert.match(text, /2 options, 1 in stock/);
  assert.match(text, /\$120\.00 — Color: Blue · var=2\n- \$100\.00 — Color: Red \(SOLD OUT\) · var=1/);
  assert.doesNotMatch(text, /Brand/);
});

test("an item without a price is an error, not $0", () => {
  assert.throws(() => readItem({ title: "x" }), /without a title or price/);
  assert.throws(() => readItem({}), /without a title or price/);
});
