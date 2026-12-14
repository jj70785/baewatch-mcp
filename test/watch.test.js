const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// The store picks its folder when it loads, so set this first.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "baewatch-test-"));
process.env.BAEWATCH_DATA = dir;
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.TELEGRAM_CHAT_ID = "1";
delete process.env.BAEWATCH_QUIET_HOURS;

const { compareItem, compareSearch, runChecks, searchMatches, fetchState, sellerAllowed, topSellers, MAX_SEARCH_ALERTS } = require("../dist/watch/check.js");
const store = require("../dist/watch/store.js");
const { deliverOutbox, isQuiet, toMessages } = require("../dist/watch/notify.js");
const { readItem } = require("../dist/core/item.js");
const { clip, EbayError } = require("../dist/core/types.js");

test.beforeEach(() => fs.readdirSync(dir).forEach((f) => fs.rmSync(path.join(dir, f), { recursive: true })));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const NOW = Date.parse("2026-12-11T12:00:00Z");
const state = (o = {}) => ({
  title: "Laptop", price: 100, currency: "USD", shipping: 10, original: null, auction: false, auctionOnly: false, settling: false, currentBid: null, bidCount: 0, endsAt: null, ended: false, sold: null, ...o,
});
const item = (o = {}) => ({
  id: "w1", kind: "item", itemId: "123456789012", title: "Laptop", link: "L", addedAt: "2026-12-01T00:00:00Z", status: "active",
  lastShipping: 10, lastTotal: 110, history: [{ t: "t", total: 110 }], ...o,
});
const say = (w, s, now = NOW) => compareItem(w, s, now).map((e) => `${e.level}: ${e.text}`);

test("price drops and targets give one alert, once", () => {
  const w = item({ target: 100 });
  assert.deepEqual(say(w, state()), []);
  assert.deepEqual(say(w, state({ price: 85 })), ["alert: Price DROP $110.00 → $95.00 shipped (-$15.00), hits your $100.00 target: Laptop"]);
  assert.deepEqual(say(w, state({ price: 85 })), []);
  assert.deepEqual(say(w, state({ price: 100 })), ["info: Price up $95.00 → $110.00 shipped: Laptop"]);
});

test("tiny changes don't alert, but they add up", () => {
  const w = item();
  assert.match(say(w, state({ price: 99.5 }))[0], /^info: Price down a little/);
  assert.match(say(w, state({ price: 98.9 }))[0], /^alert: Price DROP \$110\.00 → \$108\.90/);
});

test("a missing shipping quote isn't free shipping", () => {
  const w = item({ target: 105 });
  assert.deepEqual(say(w, state({ shipping: null })), []);
  assert.equal(w.lastShipping, 10);
  // Never quoted before, quoted now: the total goes up, but the price didn't.
  const u = item({ lastShipping: null, lastTotal: 100, history: [] });
  assert.deepEqual(say(u, state()), []);
  assert.equal(u.lastTotal, 110);
  // ...but a drop in the same check still counts.
  const d = item({ lastShipping: null, lastTotal: 100, history: [] });
  assert.match(say(d, state({ price: 50 }))[0], /^alert: Price DROP \$100\.00 → \$60\.00/);
});

test("a total wobbling around the target alerts once", () => {
  const w = item({ target: 110, lastTotal: 120, history: [] });
  const hits = [99.9, 100.2, 99.9, 100.2, 99.9].flatMap((p) => say(w, state({ price: p }))).filter((t) => t.startsWith("alert"));
  assert.equal(hits.length, 1);
});

test("exchange rates aren't price drops", () => {
  const eur = (usd, value) => readItem({
    title: "Lamp", price: { value: usd, currency: "USD", convertedFromValue: value, convertedFromCurrency: "EUR" },
    buyingOptions: ["FIXED_PRICE"], shippingOptions: [{ shippingCost: { value: "0.00", currency: "USD" } }],
  });
  const w = item({ lastShipping: 0, lastTotal: 1055.7, original: eur("1055.70", "900.00").original, history: [] });
  assert.deepEqual(say(w, eur("1050.00", "900.00")), []);
  assert.deepEqual(say(w, eur("1040.00", "900.00")), []);
  assert.match(say(w, eur("1000.00", "850.00"))[0], /^alert: Price DROP \$1040\.00/);
});

test("sold, unsold, or too early to tell", () => {
  const ended = (minutesAgo, sold, o = {}) => readItem({
    title: "x", price: { value: "5", currency: "USD" }, itemEndDate: new Date(NOW - minutesAgo * 60_000).toISOString(),
    buyingOptions: ["AUCTION"], bidCount: 28, estimatedAvailabilities: [{ estimatedSoldQuantity: sold, estimatedAvailabilityStatus: "OUT_OF_STOCK" }], ...o,
  }, NOW);
  const w = item({ auctionOnly: true });
  assert.deepEqual(say(w, ended(0.05, 0)), []);
  assert.equal(w.status, "active");
  assert.match(say(w, ended(20, 1))[0], /SOLD for \$5\.00/);
  assert.match(say(item({ auctionOnly: true }), ended(1, 0, { bidCount: 0 }))[0], /Ended without selling/);
  // Three sold, seven left, ended by the seller.
  const left = { buyingOptions: ["FIXED_PRICE"], estimatedAvailabilities: [{ estimatedSoldQuantity: 3, estimatedRemainingQuantity: 7 }] };
  assert.match(say(item(), ended(1, 3, left))[0], /alert: SOLD or ended:/);
});

test("sold, ended, relisted", () => {
  const w = item();
  assert.deepEqual(say(w, state({ ended: true, sold: true })), ["alert: SOLD: Laptop"]);
  assert.deepEqual(say(w, state({ ended: true, sold: true })), []);
  assert.deepEqual(say(w, state({ price: 80 })), ["alert: Back for sale at $90.00 shipped: Laptop"]);
  assert.match(say(w, state({ ended: true, sold: false }))[0], /Ended without selling/);
});

test("a vanished listing needs two checks in a row", () => {
  const w = item();
  assert.deepEqual(say(w, null), []);
  assert.deepEqual(say(w, state()), []);
  assert.deepEqual(say(w, null), []);
  assert.match(say(w, null)[0], /^alert: Gone from eBay/);
  assert.deepEqual(say(w, null), []);
});

test("auctions: no drop alerts, one ending-soon alert", () => {
  const endsAt = new Date(NOW + 2 * 3600_000).toISOString();
  const w = item({ auctionOnly: true, target: 200, lastPrice: 50, lastTotal: 60, history: [] });
  const s = state({ auction: true, auctionOnly: true, price: 70, currentBid: 70, bidCount: 3, endsAt });
  assert.deepEqual(say(w, s), []);
  assert.deepEqual(say(w, s, NOW + 3600_000 + 1000), ["alert: Auction ends in 59 min, now at $80.00 shipped (3 bids): Laptop"]);
  assert.deepEqual(say(w, s, NOW + 3600_000 + 2000), []);
  const over = item({ auctionOnly: true, target: 50 });
  assert.match(say(over, s, NOW + 3600_000 + 1000)[0], /^info: .*already over your \$50\.00/);
  const both = item({ target: 90 }); // $100 Buy It Now, bidding at $70
  assert.deepEqual(say(both, { ...s, price: 100, auctionOnly: false }, NOW + 3600_000 + 1000), ["alert: Auction ends in 59 min, now at $80.00 shipped (3 bids): Laptop"]);
});

test("a watch saved by version 2 keeps working", () => {
  const w = item({ target: 120 }); // already under target back then, so already announced
  assert.deepEqual(say(w, state()), []);
  assert.match(say(w, state({ price: 90 }))[0], /^alert: Price DROP \$110\.00 → \$100\.00/);
});

const listing = (id, o = {}) => ({
  itemId: String(id), title: "MacBook Pro i9", price: 200, shippingCost: 0, conditionId: "3000", createdAt: "2026-12-10T00:00:00Z",
  link: `L${id}`, sellerFeedback: null, buyingOptions: ["FIXED_PRICE"], ...o,
});
const search = (o = {}) => ({
  id: "w2", kind: "search", query: "MacBook Pro", maxTotal: 250, condition: "All", exclude: [], addedAt: "2026-12-01T00:00:00Z",
  lastCheck: "2026-12-11T00:00:00Z", seen: ["1"], rules: "r", ...o,
});
const found = (...ls) => ({ matches: ls.map((l) => ({ ...l, total: l.price + (l.shippingCost ?? 0) })), truncated: false, rules: "r" });

test("saved searches report each new listing once", () => {
  const w = search();
  const events = compareSearch(w, found(listing(1), listing(2)), NOW);
  assert.deepEqual(events.map((e) => e.text), ['New listing for "MacBook Pro" at $200.00 shipped: MacBook Pro i9']);
  assert.deepEqual(compareSearch(w, found(listing(1), listing(2)), NOW), []);
});

test("old listings are labelled, and stay quiet on searches too big to see whole", () => {
  const old = listing(3, { createdAt: "2025-01-01T00:00:00Z" });
  assert.match(compareSearch(search(), found(old), NOW)[0].text, /^Now in range/);
  assert.equal(compareSearch(search(), { ...found(old), truncated: true }, NOW)[0].level, "info");
  // Listed after the watch was added, but days before the last check: a price cut, not a new listing.
  assert.match(compareSearch(search(), found(listing(4, { createdAt: "2026-12-05T00:00:00Z" })), NOW)[0].text, /^Now in range/);
});

test("listings still on sale are never forgotten", () => {
  const steady = Array.from({ length: 50 }, (_, i) => listing(`s${i}`));
  const w = search({ seen: steady.map((l) => l.itemId) });
  for (let n = 0; n < 300; n++) {
    const added = Array.from({ length: 5 }, (_, i) => listing(`n${n}-${i}`));
    assert.equal(compareSearch(w, found(...steady, ...added), NOW).filter((e) => !e.text.startsWith("…")).length, 5);
  }
  assert.equal(w.seen.length, 1000);
});

test("new matching rules don't re-announce old listings", () => {
  const w = search({ rules: undefined });
  const events = compareSearch(w, found(listing(5), listing(6, { createdAt: "2026-12-11T11:00:00Z" })), NOW);
  assert.deepEqual(events.map((e) => e.link), ["L6"]);
  assert.deepEqual(w.seen, ["1", "5", "6"]);
});

test("search matching: range, words, junk and unquoted shipping", async () => {
  const listings = [
    listing(1), listing(2, { title: "MacBook Pro i7" }), listing(3, { title: "MacBook Pro i9 broken" }), listing(4, { price: 245, shippingCost: 20 }),
    listing(5, { title: 'MacBook Pro i9 13"' }), listing(6, { shippingCost: null }), listing(7, { conditionId: "7000" }), listing(8, { price: 100, shippingCost: 30 }),
  ];
  const spec = { query: "MacBook Pro", maxTotal: 250, minTotal: 120, condition: "All", exclude: ["13 inch"], mustInclude: ["i9"] };
  const ids = async (hasZip) => {
    let asked;
    const r = await searchMatches({ hasZip, search: async (_q, o) => ((asked = o), { listings, total: 8 }) }, spec);
    assert.equal(asked.minPrice, 80); // $80 + $40 shipping would be in range
    return r.matches.map((l) => l.itemId);
  };
  assert.deepEqual(await ids(true), ["1", "8"]);
  assert.deepEqual(await ids(false), ["1", "6", "8"]);
});

test("seller rules: excluded names in any case, and feedback minimums", async () => {
  const s = (seller, sellerScore, sellerPercent) => ({ seller, sellerScore, sellerPercent });
  const spec = { excludeSellers: ["WirelesssDepot"], minSellerFeedback: 50, minSellerPercent: 98 };
  assert.equal(sellerAllowed(s("wirelesssdepot", 9000, 99), spec), false);
  assert.equal(sellerAllowed(s("goodguy", 9000, 99.5), spec), true);
  assert.equal(sellerAllowed(s("newbie", 3, 100), spec), false);
  assert.equal(sellerAllowed(s("sloppy", 9000, 96.1), spec), false);
  // Unknown feedback is too little when a minimum is set, but fine when none is.
  assert.equal(sellerAllowed(s(null, null, null), spec), false);
  assert.equal(sellerAllowed(s(null, null, null), { excludeSellers: ["x"] }), true);
  assert.equal(sellerAllowed(s("a", 0, 0), {}), true);

  // eBay is asked to leave the sellers out, and anything it lets through is dropped here too.
  const listings = [listing(1, { seller: "wirelesssdepot" }), listing(2, { seller: "goodguy", sellerScore: 80, sellerPercent: 99 })];
  let asked;
  const r = await searchMatches({ hasZip: true, search: async (_q, o) => ((asked = o), { listings, total: 2 }) }, {
    query: "S23", maxTotal: 350, condition: "All", exclude: [], excludeSellers: ["wirelesssdepot"], minSellerFeedback: 50,
  });
  assert.deepEqual(asked.excludeSellers, ["wirelesssdepot"]);
  assert.deepEqual(r.matches.map((l) => l.itemId), ["2"]);

  // Listings with a model menu show the cheapest option's price, so they can be skipped.
  const menu = [listing(1), listing(2, { variationId: "667059576159" })];
  const pick = (skipMultiOption) =>
    searchMatches({ hasZip: true, search: async () => ({ listings: menu, total: 2 }) }, { query: "S23", maxTotal: 350, condition: "All", exclude: [], skipMultiOption })
      .then((x) => x.matches.map((l) => l.itemId));
  assert.deepEqual(await pick(true), ["1"]);
  assert.deepEqual(await pick(undefined), ["1", "2"]);
});

test("a flood of new listings sends a few alerts and one summary", () => {
  const w = search({ seen: [] });
  const flood = Array.from({ length: 12 }, (_, i) => listing(`f${i}`, { price: 300 - i, seller: i < 10 ? "wirelesssdepot" : "other" }));
  const events = compareSearch(w, found(...flood), NOW);
  const alerts = events.filter((e) => e.level === "alert");
  assert.equal(alerts.length, MAX_SEARCH_ALERTS + 1);
  // The cheapest ones are the ones sent.
  assert.deepEqual(alerts.slice(0, MAX_SEARCH_ALERTS).map((e) => e.link), ["Lf11", "Lf10", "Lf9"]);
  assert.match(alerts[MAX_SEARCH_ALERTS].text, /^…and 9 more new listings for "MacBook Pro" \(sellers: wirelesssdepot 9\)/);
  assert.match(alerts[MAX_SEARCH_ALERTS].link, /^https:\/\/www\.ebay\.com\/sch\/i\.html\?_nkw=MacBook\+Pro&/);
  assert.match(alerts[0].text, /seller other/);
  assert.equal(events.length, 13);
  // A few new ones is normal: no summary.
  assert.equal(compareSearch(search({ seen: [] }), found(listing("a"), listing("b")), NOW).length, 2);
  assert.equal(topSellers([{ seller: "a" }, { seller: null }, { seller: "a" }]), "a 2, unknown seller 1");
});

test("only eBay's own 'no such item' counts as gone", async () => {
  const client = (e) => ({ item: async () => { throw e; } });
  assert.equal(await fetchState(client(new EbayError("x", 404, [11003])), "1"), null);
  assert.equal(await fetchState(client(new EbayError("x", 400, [11007])), "1"), null);
  await assert.rejects(fetchState(client(new EbayError("x", 404, [])), "1"));
  await assert.rejects(fetchState(client(new EbayError("x", 500, [])), "1"));
});

/** eBay answering with one Buy It Now price. */
const ebayAt = (price) => () => ({
  hasZip: true,
  item: async () => ({ title: "Laptop", price: { value: String(price), currency: "USD" }, buyingOptions: ["FIXED_PRICE"], shippingOptions: [{ shippingCost: { value: "0" } }] }),
});
const { id: _id, ...newItem } = item({ lastShipping: 0, lastTotal: 100, history: [] });

test("alerts survive a Telegram failure, and each is sent once", async (t) => {
  store.addWatch(newItem);
  const answers = [new Response("{}", { status: 500 }), new Response("{}", { status: 200 })];
  const sent = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => (sent.push(JSON.parse(init.body).text), answers.shift()));
  let failure;
  await runChecks(ebayAt(80), { deliver: () => deliverOutbox().catch((e) => (failure = e)) });
  assert.match(failure.message, /Telegram refused the message \(500\)/);
  assert.equal(store.readStore().outbox.length, 1);
  await runChecks(ebayAt(80), { deliver: deliverOutbox }); // nothing new, but the old alert goes out
  assert.match(sent[1], /Price DROP \$100\.00 → \$80\.00/);
  assert.equal(store.readStore().outbox.length, 0);
  await runChecks(ebayAt(80), { deliver: deliverOutbox });
  assert.equal(sent.length, 2);
});

test("a check without delivery queues nothing; errors leave the watch as it was", async () => {
  store.addWatch(newItem);
  const bad = await runChecks(() => ({ item: async () => { throw new Error("boom"); } }));
  assert.deepEqual(bad.errors, ["w1: boom"]);
  const r = await runChecks(ebayAt(80));
  assert.equal(r.events.length, 1);
  assert.equal(store.readStore().outbox.length, 0);
  await assert.rejects(runChecks(ebayAt(80), { onlyId: "w99" }), /no watch with id w99/);
});

test("alerts still go out when eBay isn't set up, or the caller gave up", async (t) => {
  store.addWatch(newItem);
  const gone = new AbortController();
  gone.abort();
  await runChecks(ebayAt(80), { signal: gone.signal });
  assert.equal(store.readStore().outbox.length, 1);
  t.mock.method(globalThis, "fetch", async () => new Response("{}"));
  const broken = () => { throw new Error("isn't set up"); };
  await assert.rejects(runChecks(broken, { deliver: async () => void (await deliverOutbox()) }), /isn't set up/);
  assert.equal(store.readStore().outbox.length, 0);
});

test("one text that Telegram can't read doesn't block the rest, but a wrong chat does", async (t) => {
  const alerts = Array.from({ length: 12 }, (_, i) => ({ level: "alert", watchId: "w1", text: `alert ${i}`, link: `https://e.com/${i}` }));
  const bad = (description) => new Response(JSON.stringify({ description }), { status: 400 });
  t.mock.method(console, "error", () => {});
  store.saveChecked([], alerts);
  const answers = [bad("Bad Request: can't parse entities"), new Response("{}"), new Response("{}")];
  const sent = [];
  const mock = t.mock.method(globalThis, "fetch", async (_u, init) => (sent.push(JSON.parse(init.body)), answers.shift()));
  assert.equal(await deliverOutbox(), 12);
  assert.equal(sent[1].parse_mode, undefined);
  assert.match(sent[1].text, /https:\/\/e\.com\/9$/);
  assert.equal(store.readStore().outbox.length, 0);
  store.saveChecked([], alerts);
  mock.mock.mockImplementation(async () => bad("Bad Request: chat not found"));
  await assert.rejects(deliverOutbox(), /chat not found/);
  assert.equal(store.readStore().outbox.length, 12);
});

test("shortening never cuts an emoji in half", () => {
  for (let n = 1; n < 12; n++) assert.ok(clip("Ship 🇺🇸🇺🇸🇺🇸 1of80", n).isWellFormed());
});

test("one watch that keeps failing is reported once, if others work", async () => {
  store.addWatch(newItem);
  store.addWatch({ ...newItem, itemId: "222222222222", title: "Broken" });
  const good = ebayAt(100)();
  const client = () => ({ ...good, item: async (ref) => { if (ref.startsWith("2")) throw new Error("boom"); return good.item(); } });
  const alerts = [];
  for (let i = 0; i < 5; i++) alerts.push((await runChecks(client)).events.map((e) => e.text));
  assert.deepEqual(alerts, [[], [], ["Can't check w2 (Broken): boom"], [], []]);
});

test("a lock left by a crash is cleared; a live one isn't", async () => {
  store.addWatch(newItem);
  const lock = path.join(dir, "check.lock");
  const leave = (msAgo) => {
    fs.writeFileSync(lock, "someone");
    fs.utimesSync(lock, new Date(Date.now() - msAgo), new Date(Date.now() - msAgo));
  };
  leave(60_000);
  assert.equal(await runChecks(ebayAt(80)), null);
  leave(6 * 60_000);
  assert.ok(await runChecks(ebayAt(80)));
  leave(-3600_000); // the clock was changed
  assert.ok(await runChecks(ebayAt(80)));
  assert.ok(!fs.readdirSync(dir).some((f) => /lock|stale/.test(f)));
});

test("two checks can't run at once", async () => {
  store.addWatch(newItem);
  const [a, b] = await Promise.all([runChecks(ebayAt(80)), runChecks(ebayAt(80))]);
  assert.equal(a.events.length, 1);
  assert.equal(b, null);
  assert.ok(await runChecks(ebayAt(80)));
});

test("watches added or removed during a check are kept that way", async () => {
  store.addWatch(newItem);
  store.addWatch({ ...newItem, itemId: "222222222222" });
  const slow = ebayAt(80)();
  let changed = false;
  await runChecks(() => ({
    item: async () => {
      if (!changed) {
        changed = true;
        store.removeWatch("w2");
        store.addWatch({ ...newItem, itemId: "333333333333" });
      }
      return slow.item();
    },
  }));
  assert.deepEqual(store.readStore().watches.map((w) => [w.id, w.lastTotal]), [["w1", 80], ["w3", 100]]);
});

test("the same listing isn't added twice, but another option of it can be", () => {
  assert.equal(store.addWatch(newItem).existed, false);
  assert.equal(store.addWatch(newItem).existed, true);
  assert.equal(store.addWatch({ ...newItem, variationId: "5" }).existed, false);
});

test("old, odd and damaged watchlist files", () => {
  const write = (s) => fs.writeFileSync(store.WATCHLIST_PATH, typeof s === "string" ? s : JSON.stringify(s));
  write({ watches: [{ id: "w7", kind: "item", itemId: "1" }, null, { id: "w2", kind: "search", query: "x", maxTotal: 1 }] });
  const s = store.readStore();
  assert.equal(s.nextId, 8);
  assert.deepEqual(s.watches.map((w) => w.history ?? w.exclude), [[], []]);
  for (const bad of ["{oops", "null", { watches: {} }, { watches: [{ id: "w1" }] }]) {
    write(bad);
    assert.throws(() => store.addWatch(newItem), /watchlist\.json/);
    assert.equal(fs.readFileSync(store.WATCHLIST_PATH, "utf-8"), typeof bad === "string" ? bad : JSON.stringify(bad));
  }
});

test("messages are split between alerts, never inside one", () => {
  const events = Array.from({ length: 25 }, (_, i) => ({ level: "alert", watchId: "w1", text: `<${i}> ${"&".repeat(300)}`, link: "https://e.com/?a=1&b=2" }));
  const messages = toMessages(events);
  assert.equal(messages.reduce((n, m) => n + m.count, 0), 25);
  for (const m of messages) {
    assert.ok(m.html.length <= 4096);
    assert.equal(m.html.split("<a ").length, m.html.split("</a>").length);
  }
});

test("quiet hours", (t) => {
  const warn = t.mock.method(console, "error", () => {});
  assert.deepEqual([22, 23, 3, 7].map((h) => isQuiet("23-7", h)), [false, true, true, false]);
  assert.equal(isQuiet("23:00-07:00", 2), true);
  assert.equal(isQuiet("", 2), false);
  assert.equal(warn.mock.callCount(), 0);
  assert.equal(isQuiet("11pm-7am", 2), false);
  assert.equal(warn.mock.callCount(), 1);
});
