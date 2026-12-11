/** BAEWATCH command line, for cron. Run `node dist/cli.js help` for the commands. */
import { errorText, money } from "./core/types.js";
import { ebayClient } from "./ebay/node.js";
import { CheckResult, runChecks } from "./watch/check.js";
import { deliverOutbox, sendTelegram, telegramReady } from "./watch/notify.js";
import { readHealth, readStore, WATCHLIST_PATH, writeHealth } from "./watch/store.js";

const HELP = `Usage: node dist/cli.js <command>

  check            check every watch once and print what changed
  check --notify   the same, and send alerts to Telegram (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID)
  list             print the watchlist
  help             show this`;

/** Runs that must fail in a row before Telegram hears about it: an hour, when run every 20 minutes. */
const WARN_AFTER = 3;

function list(): void {
  const { watches, outbox } = readStore();
  console.log(`${watches.length} watch(es) in ${WATCHLIST_PATH}`);
  for (const w of watches) {
    if (w.kind === "item") console.log(`${w.id} item ${w.status} ${w.lastTotal === undefined ? "?" : money(w.lastTotal)} ${w.title}`);
    else console.log(`${w.id} search "${w.query}" up to ${money(w.maxTotal)} (${w.seen.length} seen)`);
  }
  if (outbox.length) console.log(`${outbox.length} alert(s) waiting to be sent`);
}

/** Tell the owner once when checks keep failing, and once when they work again. */
async function trackHealth(problem: string | null, notify: boolean): Promise<void> {
  const before = readHealth();
  if (!problem && !before.failedRuns) return; // the normal case: write nothing
  const health = problem ? { failedRuns: before.failedRuns + 1, warned: before.warned } : { failedRuns: 0, warned: false };
  if (notify && problem && health.failedRuns >= WARN_AFTER && !before.warned) {
    try {
      await sendTelegram(`⚠️ <b>BAEWATCH</b> has failed ${health.failedRuns} checks in a row, so you may be missing deals. Details are in its log.`);
      health.warned = true;
    } catch (e) {
      console.log(`  couldn't send the warning: ${errorText(e)}`);
    }
  } else if (notify && !problem && before.warned) {
    await sendTelegram("✅ <b>BAEWATCH</b> checks are working again.").catch(() => undefined);
  }
  writeHealth(health);
}

async function check(notify: boolean): Promise<void> {
  // Checked first: running without it would use up the alerts and send them nowhere.
  if (notify && !telegramReady()) throw new Error("--notify needs TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID. Nothing was checked.");

  const stamp = new Date().toISOString().slice(0, 19).replace("T", " ");
  let problem: string | null = null;
  let sent = 0;
  let sendError = "";
  const deliver = async (stillRunning: () => void) => {
    try {
      sent = await deliverOutbox(stillRunning);
    } catch (e) {
      sendError = errorText(e);
    }
  };

  let r: CheckResult | null = null;
  try {
    r = await runChecks(ebayClient, notify ? { deliver } : {});
    if (!r) {
      console.log(`[${stamp}] another check is still running; skipped`);
      return;
    }
    if (r.errors.length && !r.checked) problem = r.errors[0];
  } catch (e) {
    problem = errorText(e);
  }

  if (r) {
    const alerts = r.events.filter((e) => e.level === "alert").length;
    console.log(`[${stamp}] checked ${r.checked}, ${r.events.length} event(s), ${alerts} alert(s), ${r.errors.length} error(s)`);
    for (const e of r.events) console.log(`  ${e.level}: ${e.text} ${e.link ?? ""}`);
    for (const e of r.errors) console.log(`  error: ${e}`);
  } else {
    console.log(`[${stamp}] check failed: ${problem}`);
  }
  if (sent) console.log(`  sent ${sent} alert(s) to Telegram`);
  if (sendError) console.log(`  not sent, will retry next time: ${sendError}`);
  if (problem || sendError) process.exitCode = 1;
  await trackHealth(problem, notify);
}

async function main(): Promise<void> {
  const [command = "help", ...flags] = process.argv.slice(2);
  const unknown = flags.filter((f) => !(command === "check" && f === "--notify"));
  if (unknown.length) throw new Error(`Unknown option ${unknown.join(" ")}.\n\n${HELP}`);
  if (command === "check") return check(flags.includes("--notify"));
  if (command === "list") return list();
  if (["help", "--help", "-h"].includes(command)) return console.log(HELP);
  throw new Error(`Unknown command "${command}".\n\n${HELP}`);
}

main().catch((e) => {
  console.error(`BAEWATCH: ${errorText(e)}`);
  process.exitCode = 1;
});
