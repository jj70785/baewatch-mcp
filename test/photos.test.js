const test = require("node:test");
const assert = require("node:assert/strict");
const { htmlToText, descriptionOf } = require("../dist/core/htmlText.js");
const { pickPhotos, photoUrl, listingPhotos, downloadPhotos, itemPhotos } = require("../dist/core/photos.js");
const { formatItem, DESCRIPTION_CHARS } = require("../dist/core/format.js");

const img = (id) => ({ imageUrl: `https://i.ebayimg.com/images/g/${id}/s-l1600.jpg` });
const listing = (extra = {}) => ({
  title: "Apple iPhone 15 Pro 1TB",
  price: { value: "325.37", currency: "USD" },
  legacyItemId: "287721614878",
  itemId: "v1|287721614878|0",
  buyingOptions: ["FIXED_PRICE"],
  image: img("a"),
  additionalImages: [img("b"), img("c")],
  shortDescription: "Model Number: A2848. Color: Black Titanium.",
  ...extra,
});

test("seller HTML becomes readable text", () => {
  const html = `<html><head><style>.x{color:red}</style><title>t</title></head><body>
    <div><b>Screen is lifting.</b><br>Front camera does&nbsp;not work &amp; Face ID doesn&#39;t &#x2013; ok</div>
    <script>alert(1)</script><!-- hidden -->
    <ul><li>Charger</li><li>Box</li></ul><table><tr><td>Model</td><td>A2848</td></tr></table><p></p><p></p><p>End</p></body></html>`;
  assert.equal(
    htmlToText(html),
    "Screen is lifting.\nFront camera does not work & Face ID doesn't – ok\n\n- Charger\n- Box\n\nModel A2848\n\nEnd"
  );
  assert.equal(htmlToText("<p>a &bogus; &#0; b</p><span"), "a &bogus; b");
});

test("the description comes from the listing, or the shared one for listings with options", () => {
  assert.equal(descriptionOf(listing({ description: "<p>Hi</p>" })), "Hi");
  assert.equal(descriptionOf({ items: [listing()], commonDescriptions: [{ description: "<p>Shared</p>" }] }), "Shared");
  assert.equal(descriptionOf(listing()), "");
});

test("item details show the full description, cut it when long, and count the photos", () => {
  const text = formatItem(listing({ description: "<p>Front camera does not work. Face ID does not work.</p>" }));
  assert.match(text, /Seller's full description[^\n]*\n> Front camera does not work\. Face ID does not work\./);
  assert.match(text, /\*\*Photos:\*\* 3 — look at them with item_photos/);
  assert.doesNotMatch(text, /Model Number: A2848/, "the short summary is left out when the full text is there");

  const long = "word ".repeat(1000);
  const cut = formatItem(listing({ description: long }));
  assert.match(cut, new RegExp(`Cut at ${DESCRIPTION_CHARS.toLocaleString("en-US")} of 4,999 characters\\. Call again with full_description: true`));
  const full = formatItem(listing({ description: long }), { fullDescription: true });
  assert.doesNotMatch(full, /Cut at/);

  const picturesOnly = formatItem(listing({ description: "<img src=x>", additionalImages: [] }));
  assert.match(picturesOnly, /short summary[^\n]*\n> Model Number: A2848/);
  assert.match(picturesOnly, /\*\*Photos:\*\* 1 —/);
});

test("photo choices", () => {
  assert.deepEqual(pickPhotos("all", 3), { numbers: [1, 2, 3], missing: [] });
  assert.deepEqual(pickPhotos(" 2 ", 3), { numbers: [2], missing: [] });
  assert.deepEqual(pickPhotos("1,3-5, 9", 4), { numbers: [1, 3, 4], missing: [5, 9] });
  assert.throws(() => pickPhotos("first", 3), /photos must be/);
  assert.throws(() => pickPhotos("0", 3), /numbered from 1/);
  assert.throws(() => pickPhotos("4-2", 3), /isn't a valid photo range/);
});

test("photo quality changes the size in eBay's address only", () => {
  assert.equal(photoUrl("https://i.ebayimg.com/images/g/a/s-l1600.jpg", "low"), "https://i.ebayimg.com/images/g/a/s-l500.jpg");
  assert.equal(photoUrl("https://i.ebayimg.com/images/g/a/s-l140.webp", "high"), "https://i.ebayimg.com/images/g/a/s-l1600.jpg");
  assert.equal(photoUrl("https://i.ebayimg.com/00/s/MTIw/$_57.JPG", "low"), "https://i.ebayimg.com/00/s/MTIw/$_57.JPG");
});

test("photos of a listing with options come from one option, and say which", () => {
  const opt = (color, stock, id) => ({
    ...listing({ image: img(id), additionalImages: [] }),
    localizedAspects: [{ name: "Brand", value: "Apple" }, { name: "Color", value: color }],
    estimatedAvailabilities: [{ estimatedAvailabilityStatus: stock }],
  });
  const r = listingPhotos({ items: [opt("Red", "OUT_OF_STOCK", "r"), opt("Blue", "IN_STOCK", "b")] });
  assert.deepEqual(r, { urls: ["https://i.ebayimg.com/images/g/b/s-l1600.jpg"], option: "Color: Blue" });
  assert.deepEqual(listingPhotos(listing({ additionalImages: [img("a"), img("b")] })).urls.length, 2, "duplicates are dropped");
});

test("downloading photos: base64 images, and a failed photo doesn't stop the rest", async () => {
  const urls = ["https://x/a/s-l1600.jpg", "https://x/b/s-l1600.jpg", "https://x/c/s-l1600.jpg"];
  const asked = [];
  const fetchFn = async (url) => {
    asked.push(url);
    if (url.includes("/b/")) return new Response("nope", { status: 404 });
    if (url.includes("/c/")) return new Response("<html>", { headers: { "content-type": "text/html" } });
    return new Response(new Uint8Array([255, 216, 255, 0, 1, 2]), { headers: { "content-type": "image/jpeg" } });
  };
  const photos = await downloadPhotos(fetchFn, urls, [1, 2, 3], "medium");
  assert.deepEqual(asked, ["https://x/a/s-l960.jpg", "https://x/b/s-l960.jpg", "https://x/c/s-l960.jpg"]);
  assert.deepEqual(photos[0].image, { mimeType: "image/jpeg", data: Buffer.from([255, 216, 255, 0, 1, 2]).toString("base64") });
  assert.match(photos[1].error, /answered 404/);
  assert.match(photos[2].error, /not a picture/);
});

test("item_photos end to end, with the text saying what was and wasn't sent", async () => {
  const client = { item: async () => listing() };
  const fetchFn = async () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } });
  const r = await itemPhotos(client, fetchFn, { item: "287721614878", photos: "2,7", quality: "low" });
  assert.equal(r.photos.length, 1);
  assert.equal(r.photos[0].number, 2);
  assert.match(r.text, /Showing 1 of 3 photos at low quality/);
  assert.match(r.text, /It has no photo 7\./);
  assert.match(r.text, /2 not shown/);

  const none = await itemPhotos({ item: async () => listing({ image: undefined, additionalImages: [] }) }, fetchFn, { item: "1" });
  assert.match(none.text, /has no photos/);
  const past = await itemPhotos(client, fetchFn, { item: "1", photos: "9" });
  assert.match(past.text, /has only 3 photos; ask for 1-3/);
});
