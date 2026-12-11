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

const { compareItem, compareSearch, runChecks, searchMatches, fetchState, SEARCH_RULES } = require("../dist/watch/check.js");
const store = require("../dist/watch/store.js");
const { deliverOutbox, isQuiet, toMessages } = require("../dist/watch/notify.js");
const { EbayError } = require("../dist/core/types.js");

test.beforeEach(() => fs.readdirSync(dir).forEach((f) => fs.rmSync(path.join(dir, f))));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const NOW = Date.parse("2026-12-11T12:00:00Z");
const state = (o = {}) => ({
  title: "Laptop", price: 100, currency: "USD", shipping: 10, auctionOnly: false, currentBid: null, bidCount: 0, endsAt: null, ended: false, sold: null, ...o,
});
const item = (o = {}) => ({
  id: "w1", kind: "item", itemId: "123456789012", title: "Laptop", link: "L", addedAt: "2026-12-01T00:00:00Z", status: "active",
  lastPrice: 100, lastShipping: 10, lastTotal: 110, history: [{ t: "t", total: 110 }], ...o,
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
  const s = state({ auctionOnly: true, price: 70, bidCount: 3, endsAt });
  assert.deepEqual(say(w, s), []);
  assert.deepEqual(say(w, s, NOW + 3600_000 + 1000), ["alert: Auction ends in 59 min, now at $80.00 shipped (3 bids): Laptop"]);
  assert.deepEqual(say(w, s, NOW + 3600_000 + 2000), []);
  const over = item({ auctionOnly: true, target: 50 });
  assert.match(say(over, s, NOW + 3600_000 + 1000)[0], /^info: .*already over your \$50\.00/);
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
  lastCheck: "2026-12-11T00:00:00Z", seen: ["1"], rules: SEARCH_RULES, ...o,
});
const found = (...ls) => ({ matches: ls.map((l) => ({ ...l, total: l.price + (l.shippingCost ?? 0) })), truncated: false });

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

test("only eBay's own 'no such item' counts as gone", async () => {
  const client = (e) => ({ item: async () => { throw e; } });
  assert.equal(await fetchState(client(new EbayError("x", 404, [11003])), "1"), null);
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
