import { inStock, isVariationGroup } from "./item.js";

/**
 * Listing photos, for Claude to look at. Shared by the local server and the OneDoor app, so it only
 * uses what both have: a fetch function, Uint8Array and btoa.
 */

/** eBay serves every photo in several sizes; the size is part of the address (…/s-l960.jpg). */
export const PHOTO_QUALITY = {
  low: { px: 500, about: "500 px, roughly 250 tokens each" },
  medium: { px: 960, about: "960 px, roughly 900 tokens each" },
  high: { px: 1600, about: "1600 px, roughly 1,600 tokens each" },
} as const;
export type PhotoQuality = keyof typeof PHOTO_QUALITY;
export const QUALITY_NAMES = Object.keys(PHOTO_QUALITY) as [PhotoQuality, ...PhotoQuality[]];

/** eBay allows 24 photos per listing. */
export const MAX_PHOTOS = 24;
const MAX_BYTES = 5 * 1024 * 1024; // Claude's limit for one image
const TIMEOUT_MS = 15_000;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

/** The listing (or, for a listing with options, the option) whose photos to show, and its photo addresses. */
export function listingPhotos(data: any): { urls: string[]; option: string | null } {
  const group = isVariationGroup(data);
  const item = group ? data.items.find(inStock) ?? data.items[0] : data;
  if (!item) return { urls: [], option: null };
  const urls = [item.image?.imageUrl, ...(item.additionalImages ?? []).map((i: any) => i?.imageUrl)].filter(
    (u): u is string => typeof u === "string" && /^https?:\/\//.test(u)
  );
  // For an option, name what tells it apart (Color: Blue), so Claude knows which option it sees.
  const option = group
    ? (item.localizedAspects ?? [])
        .filter((a: any) => new Set(data.items.map((v: any) => v.localizedAspects?.find((x: any) => x.name === a.name)?.value)).size > 1)
        .map((a: any) => `${a.name}: ${a.value}`)
        .join(", ") || item.title
    : null;
  return { urls: [...new Set(urls)].slice(0, MAX_PHOTOS), option };
}

/** The same photo at another size. Addresses without a size in them are used as they are. */
export function photoUrl(url: string, quality: PhotoQuality): string {
  return url.replace(/\/s-l\d+\.(?:jpe?g|png|webp)(?=$|\?)/i, `/s-l${PHOTO_QUALITY[quality].px}.jpg`);
}

/**
 * Which photos to send, from "all", "3", "1-4" or "1,3,5-7" (numbered from 1).
 * Numbers past the last photo are dropped; the result says which ones were asked for but don't exist.
 */
export function pickPhotos(spec: string, count: number): { numbers: number[]; missing: number[] } {
  const s = spec.trim().toLowerCase();
  if (s === "" || s === "all") return { numbers: Array.from({ length: count }, (_, i) => i + 1), missing: [] };
  const wanted = new Set<number>();
  for (const part of s.split(",").map((p) => p.trim()).filter(Boolean)) {
    const m = /^(\d+)\s*(?:-\s*(\d+))?$/.exec(part);
    if (!m) throw new Error(`photos must be "all", a number like "3", a range like "1-4", or a list like "1,3,5-7" (got "${spec}").`);
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : Number(m[2]);
    if (from < 1 || to < from) throw new Error(`"${part}" isn't a valid photo range. Photos are numbered from 1.`);
    for (let n = from; n <= Math.min(to, 100); n++) wanted.add(n);
  }
  const all = [...wanted].sort((a, b) => a - b);
  return { numbers: all.filter((n) => n <= count), missing: all.filter((n) => n > count) };
}

export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export interface Photo {
  number: number;
  url: string;
  /** Set when the download worked. */
  image?: { mimeType: string; data: string };
  error?: string;
}

/** Download the photos at once. A photo that fails is reported, not fatal. */
export async function downloadPhotos(
  fetchFn: (url: string, init: { signal: AbortSignal }) => Promise<Response>,
  urls: string[],
  numbers: number[],
  quality: PhotoQuality
): Promise<Photo[]> {
  return Promise.all(
    numbers.map(async (number): Promise<Photo> => {
      const url = photoUrl(urls[number - 1], quality);
      try {
        const res = await fetchFn(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (!res.ok) return { number, url, error: `eBay's photo server answered ${res.status}` };
        const mimeType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
        if (!IMAGE_TYPES.has(mimeType)) return { number, url, error: `not a picture Claude can read (${mimeType || "unknown type"})` };
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length > MAX_BYTES) return { number, url, error: "too big; ask for a lower quality" };
        return { number, url, image: { mimeType, data: toBase64(bytes) } };
      } catch (e: any) {
        return { number, url, error: e?.name === "TimeoutError" ? "no answer in 15 seconds" : "couldn't download it" };
      }
    })
  );
}

/** The text that goes with the photos: what was sent, what wasn't, and how to get more. */
export function photosHeader(
  title: string,
  total: number,
  photos: Photo[],
  quality: PhotoQuality,
  option: string | null,
  missing: number[]
): string {
  const sent = photos.filter((p) => p.image);
  let out = `## Photos: ${title}\n\n`;
  out += `Showing ${sent.length} of ${total} photo${total === 1 ? "" : "s"} at ${quality} quality (${PHOTO_QUALITY[quality].about}).\n`;
  if (option) out += `This listing has options; these are the photos of: ${option}. Pass a link with ?var= for another option.\n`;
  if (missing.length) {
    const which = missing.length === 1 ? `photo ${missing[0]}` : missing.length <= 5 ? `photos ${missing.join(", ")}` : `photos ${missing[0]}-${missing[missing.length - 1]}`;
    out += `It has no ${which}.\n`;
  }
  for (const p of photos.filter((p) => p.error)) out += `Photo ${p.number} wasn't sent: ${p.error}. ${p.url}\n`;
  const notSent = total - sent.length;
  if (notSent > 0 && sent.length) out += `${notSent} not shown. Ask for them with photos, e.g. "all".\n`;
  out += "\nEach photo below is labeled with its number. Sellers' photos can be stock pictures, so check they match the description.\n";
  return out;
}

/** Everything item_photos does: find the listing, pick the photos, download them, describe the result. */
export async function itemPhotos(
  client: { item(ref: string, zip?: string): Promise<any> },
  fetchFn: (url: string, init: { signal: AbortSignal }) => Promise<Response>,
  a: { item: string; photos?: string; quality?: PhotoQuality }
): Promise<{ text: string; photos: Photo[] }> {
  const quality = a.quality ?? "medium";
  const data = await client.item(a.item);
  const { urls, option } = listingPhotos(data);
  const title = (isVariationGroup(data) ? data.items[0]?.title : data.title) ?? "eBay listing";
  if (!urls.length) return { text: `## Photos: ${title}\n\nThis listing has no photos.`, photos: [] };
  const { numbers, missing } = pickPhotos(a.photos ?? "all", urls.length);
  if (!numbers.length) return { text: `## Photos: ${title}\n\nThis listing has only ${urls.length} photo${urls.length === 1 ? "" : "s"}; ask for 1-${urls.length}.`, photos: [] };
  const photos = await downloadPhotos(fetchFn, urls, numbers, quality);
  return { text: photosHeader(title, urls.length, photos, quality, option, missing), photos };
}
