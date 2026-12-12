import { clip, errorText } from "../core/types.js";
import { dropFromOutbox, readStore, WatchEvent } from "./store.js";

const MAX_MESSAGE = 4000; // Telegram allows 4096
const MAX_PER_MESSAGE = 10;
const MAX_WAIT_S = 30;
const HEADER = "<b>BAEWATCH</b>";

export const telegramReady = (): boolean => !!(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);

/** BAEWATCH_QUIET_HOURS="23-7" sends silently (no sound) between 11 PM and 7 AM local time. */
export function isQuiet(setting = process.env.BAEWATCH_QUIET_HOURS ?? "", hour = new Date().getHours()): boolean {
  if (!setting.trim()) return false;
  const m = /^\s*(\d{1,2})(?::00)?\s*-\s*(\d{1,2})(?::00)?\s*$/.exec(setting);
  if (!m || +m[1] > 24 || +m[2] > 24) {
    console.error(`BAEWATCH_QUIET_HOURS="${setting}" is ignored. Write whole hours, like 23-7.`);
    return false;
  }
  const [from, to] = [+m[1] % 24, +m[2] % 24];
  return from <= to ? hour >= from && hour < to : hour >= from || hour < to;
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const formatAlert = (e: WatchEvent) =>
  `🔔 ${escapeHtml(clip(e.text, 500))}${e.link ? `\n<a href="${escapeHtml(e.link)}">Open listing</a>` : ""}`;

/** Split alerts into messages without ever cutting one in half. */
export function toMessages(events: WatchEvent[]): { html: string; count: number }[] {
  const out: { html: string; count: number }[] = [];
  for (const e of events) {
    const alert = formatAlert(e);
    const last = out[out.length - 1];
    if (last && last.count < MAX_PER_MESSAGE && last.html.length + alert.length + 2 <= MAX_MESSAGE) {
      last.html += `\n\n${alert}`;
      last.count++;
    } else {
      out.push({ html: `${HEADER}\n\n${alert}`, count: 1 });
    }
  }
  return out;
}

/** Telegram won't ever accept this text, so sending it again is pointless. */
class BadMessage extends Error {}

export async function sendTelegram(text: string, opts: { preview?: boolean; plain?: boolean } = {}): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: process.env.TELEGRAM_CHAT_ID,
          text,
          parse_mode: opts.plain ? undefined : "HTML",
          disable_web_page_preview: !opts.preview,
          disable_notification: isQuiet(),
        }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e: any) {
      throw new Error(`Can't reach Telegram (${e.cause?.code ?? errorText(e)})`);
    }
    if (res.ok) return;
    const body: any = await res.json().catch(() => ({}));
    const wait = Number(body.parameters?.retry_after ?? NaN);
    if (res.status === 429 && attempt === 0 && wait <= MAX_WAIT_S) {
      await new Promise((done) => setTimeout(done, wait * 1000));
      continue;
    }
    const why = `Telegram refused the message (${res.status}): ${body.description ?? "no reason given"}`;
    throw res.status === 400 && /pars|entit|utf-?8|encod|text|too long/i.test(body.description ?? "") ? new BadMessage(why) : new Error(why);
  }
}

/** Send everything in the outbox. Each message is forgotten only after Telegram accepts it. */
export async function deliverOutbox(stillRunning: () => void = () => undefined): Promise<number> {
  const events = readStore().outbox;
  let done = 0;
  for (const m of toMessages(events)) {
    stillRunning();
    try {
      await sendTelegram(m.html, { preview: events.length === 1 });
    } catch (e) {
      if (!(e instanceof BadMessage)) throw e;
      // One odd title mustn't hold up every alert behind it. Links alone always go through.
      console.error(`${e.message}. Sending only the links.`);
      const links = events.slice(done, done + m.count).map((x) => `${x.watchId}: ${x.link ?? "see watch_list"}`);
      await sendTelegram(`BAEWATCH alerts:\n${links.join("\n")}`, { plain: true });
    }
    done += m.count;
    dropFromOutbox(m.count);
  }
  return done;
}
