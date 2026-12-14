import fs from "fs";
import path from "path";
import { Condition } from "../core/types.js";

/** A single listing being tracked for price drops / selling out. */
export interface ItemWatch {
  id: string;
  kind: "item";
  itemId: string;
  /** The option being tracked on a listing with sizes/colors. */
  variationId?: string;
  title: string;
  link: string;
  /** Alert when the total (price + shipping) drops to this or lower. */
  target?: number;
  addedAt: string;
  status: "active" | "ended";
  /** Last shipping cost eBay quoted; kept when a later answer has no quote. null = never quoted. */
  lastShipping?: number | null;
  lastTotal?: number;
  lastCheck?: string;
  /** Total-price history, newest last; only stored when the total changes. */
  history: { t: string; total: number }[];
  /** The total that drops are measured from, so many small cuts still add up to an alert. */
  baseTotal?: number;
  /** The seller's own price in another currency, to tell real changes from exchange rates. */
  original?: string | null;
  /** Whether the target is currently met, so it's announced once. */
  targetMet?: boolean;
  /** True while the only way to buy is bidding. */
  auctionOnly?: boolean;
  /** End time that the "ending soon" alert was already sent for. */
  endingAlertedFor?: string;
  /** Checks in a row in which eBay didn't know the listing. */
  missing?: number;
  /** Failed checks in a row. */
  failures?: number;
  failureAlerted?: boolean;
}

/** A saved search that alerts on new Buy It Now listings under a price. */
export interface SearchWatch {
  id: string;
  kind: "search";
  query: string;
  maxTotal: number;
  minTotal?: number;
  condition: Condition;
  /** Extra words that disqualify a title, on top of the built-in junk filter. */
  exclude: string[];
  /** Words that must all appear in the title. */
  mustInclude?: string[];
  /** Optional eBay category id (175672 = Laptops & Netbooks). */
  categoryId?: string;
  /** eBay usernames whose listings never alert. */
  excludeSellers?: string[];
  /** Skip sellers with fewer feedback ratings than this. */
  minSellerFeedback?: number;
  /** Skip sellers whose positive feedback is below this percent. */
  minSellerPercent?: number;
  /** Skip listings with several options (models, sizes): their price is only the cheapest option's. */
  skipMultiOption?: boolean;
  addedAt: string;
  lastCheck?: string;
  /** Item ids already reported (or present when the watch started). */
  seen: string[];
  /** The matching rules that `seen` was built with (see SEARCH_RULES). */
  rules?: string;
  failures?: number;
  failureAlerted?: boolean;
}

export type Watch = ItemWatch | SearchWatch;
export type NewWatch = Omit<ItemWatch, "id"> | Omit<SearchWatch, "id">;

export interface WatchEvent {
  /** alert = worth a notification; info = only shown when you ask. */
  level: "alert" | "info";
  watchId: string;
  text: string;
  link?: string;
}

export interface StoreFile {
  nextId: number;
  watches: Watch[];
  /** Alerts not delivered yet. They stay here until Telegram accepts them. */
  outbox: WatchEvent[];
}

const DATA_DIR = process.env.BAEWATCH_DATA || path.join(__dirname, "..", "..", "data");
/** data/watchlist.json next to the repo, or $BAEWATCH_DATA/watchlist.json. */
export const WATCHLIST_PATH = path.join(DATA_DIR, "watchlist.json");
const HEALTH_PATH = path.join(DATA_DIR, "health.json");

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

interface Lock {
  release: () => void;
  /** Show that the holder is still alive, so the lock doesn't go stale. */
  refresh: () => void;
}

function readOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch {
    return null;
  }
}

/** Remove a lock left by a process that crashed or lost power, unless someone just replaced it. */
function clearStaleLock(file: string, staleMs: number): void {
  const owner = readOrNull(file);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  // A date in the future means the clock was changed, so it says nothing about being alive.
  if (!stat || Math.abs(Date.now() - stat.mtimeMs) < staleMs) return;
  const aside = `${file}.${process.pid}.stale`;
  try {
    fs.renameSync(file, aside); // only one process can win this
    if (readOrNull(aside) === owner) fs.rmSync(aside, { force: true });
    else fs.renameSync(aside, file); // it was a fresh lock: put it back
  } catch {
    // Someone else cleared it first.
  }
}

/** Take a lock file, or return null if someone else holds it. */
function tryLock(name: string, staleMs: number): Lock | null {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const file = path.join(DATA_DIR, name);
  const mine = `${process.pid}-${Date.now()}-${Math.random()}`;
  clearStaleLock(file, staleMs);
  for (let attempt = 0; ; attempt++) {
    try {
      fs.writeFileSync(file, mine, { flag: "wx" });
      break;
    } catch (e: any) {
      if (e.code === "EEXIST") return null;
      // Windows answers EPERM or EBUSY for a moment while another process deletes the file.
      if (!["EPERM", "EBUSY"].includes(e.code) || attempt >= 10) throw e;
      pause(20);
    }
  }
  const isMine = () => readOrNull(file) === mine;
  return {
    release: () => void (isMine() && fs.rmSync(file, { force: true, maxRetries: 5 })),
    refresh: () => void (isMine() && fs.utimesSync(file, new Date(), new Date())),
  };
}

/**
 * Run one whole check at a time, across the MCP server and cron: two at once would
 * send every alert twice. Returns null if another check is already running.
 */
export async function withCheckLock<T>(fn: (stillRunning: () => void) => Promise<T>): Promise<T | null> {
  const lock = tryLock("check.lock", 5 * 60_000);
  if (!lock) return null;
  try {
    return await fn(lock.refresh);
  } finally {
    lock.release();
  }
}

function load(raw: any): StoreFile {
  const bad = (why: string) => new Error(`Can't use ${WATCHLIST_PATH}: ${why}. Fix or rename the file.`);
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.watches)) throw bad("it has no list of watches");
  const watches: Watch[] = raw.watches.filter(Boolean).map((w: any, i: number) => {
    if (typeof w.id !== "string" || (w.kind !== "item" && w.kind !== "search")) throw bad(`watch number ${i + 1} is damaged`);
    return w.kind === "item" ? { ...w, history: w.history ?? [] } : { ...w, exclude: w.exclude ?? [], seen: w.seen ?? [] };
  });
  const highest = Math.max(0, ...watches.map((w) => Number(/^w(\d+)$/.exec(w.id)?.[1] ?? 0)));
  return {
    nextId: Math.max(Number(raw.nextId) || 1, highest + 1),
    watches,
    outbox: Array.isArray(raw.outbox) ? raw.outbox : [],
  };
}

export function readStore(): StoreFile {
  let text: string;
  try {
    text = fs.readFileSync(WATCHLIST_PATH, "utf-8");
  } catch (e: any) {
    if (e.code === "ENOENT") return { nextId: 1, watches: [], outbox: [] };
    throw new Error(`Can't read ${WATCHLIST_PATH}: ${e.message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`Can't read ${WATCHLIST_PATH}: it isn't valid JSON. Fix or rename the file.`);
  }
  return load(raw);
}

/** Write-then-rename, so a reader never sees half a file. */
function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e: any) {
      // Windows refuses for a moment while someone else is reading the file.
      if (attempt >= 20 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      pause(25);
    }
  }
}

/** Read, change and write the watchlist as one step, safe against other processes. */
export function updateStore<T>(fn: (s: StoreFile) => T): T {
  const deadline = Date.now() + 10_000;
  let lock = tryLock("store.lock", 5_000);
  while (!lock) {
    if (Date.now() > deadline) throw new Error("The watchlist is busy. Try again in a moment.");
    pause(20);
    lock = tryLock("store.lock", 5_000);
  }
  try {
    const s = readStore();
    const out = fn(s);
    writeJson(WATCHLIST_PATH, s);
    return out;
  } finally {
    lock.release();
  }
}

const sameItem = (a: { itemId: string; variationId?: string }, b: Watch) =>
  b.kind === "item" && b.itemId === a.itemId && (b.variationId ?? "") === (a.variationId ?? "");

/** Add a watch, or return the existing one if this listing is already tracked. */
export function addWatch(w: NewWatch): { watch: Watch; existed: boolean } {
  return updateStore((s) => {
    const old = w.kind === "item" ? s.watches.find((x) => sameItem(w, x)) : undefined;
    if (old) return { watch: old, existed: true };
    const watch = { ...w, id: `w${s.nextId++}` } as Watch;
    s.watches.push(watch);
    return { watch, existed: false };
  });
}

export function removeWatch(id: string): Watch | null {
  return updateStore((s) => {
    const i = s.watches.findIndex((w) => w.id === id);
    return i === -1 ? null : s.watches.splice(i, 1)[0];
  });
}

const MAX_OUTBOX = 200;

/**
 * Save checked watches and queue their alerts in the same write, so a crash can't
 * lose one without the other. Merges by id: watches added or removed meanwhile stay so.
 */
export function saveChecked(checked: Watch[], queue: WatchEvent[] = []): void {
  if (!checked.length && !queue.length) return;
  const byId = new Map(checked.map((w) => [w.id, w]));
  updateStore((s) => {
    s.watches = s.watches.map((w) => byId.get(w.id) ?? w);
    s.outbox = [...s.outbox, ...queue].slice(-MAX_OUTBOX);
  });
}

/** Forget the oldest `n` queued alerts, once they've been delivered. */
export const dropFromOutbox = (n: number): void => updateStore((s) => void s.outbox.splice(0, n));

/** Failed runs in a row, kept apart from the watchlist so a damaged watchlist can be reported too. */
export interface Health {
  failedRuns: number;
  warned: boolean;
}

export function readHealth(): Health {
  try {
    const h = JSON.parse(fs.readFileSync(HEALTH_PATH, "utf-8"));
    return { failedRuns: Number(h.failedRuns) || 0, warned: !!h.warned };
  } catch {
    return { failedRuns: 0, warned: false };
  }
}

export const writeHealth = (h: Health): void => writeJson(HEALTH_PATH, h);
