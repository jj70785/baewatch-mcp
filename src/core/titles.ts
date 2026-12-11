/** Reading listing titles: spotting broken or partial items, and matching required words. */

// "No issues", "not for parts", "iCloud unlocked", "unlocked, never repaired"…
const PROBLEM = "(?:issues?|problems?|damage[ds]?|crack(?:s|ed)?|broken|defects?|faults?|faulty|repairs?|repaired|for parts|parts only|dead pixels?|read desc\\w*)";
const LOCK = "(?:(?:icloud|activation|mdm|bios|frp|google|account)(?:[ -]?lock(?:ed|s)?)?|locked|locks?)";
const FINE = [
  new RegExp(`\\b(?:no|not|zero|without|w/o|never|nothing|isn'?t|free of)\\s+(?:(?:any|known|been|an?)\\s+)*(?:${PROBLEM}|${LOCK})\\b(?:\\s*(?:/|,|&|or|and|nor)\\s*(?:${PROBLEM}|${LOCK})\\b)*`, "gi"),
  /\b(?:icloud|mdm|activation|google|frp|bios)(?:[ -]?lock)?[ -]?(?:unlocked|free|removed|clean|clear(?:ed)?|off)\b/gi,
  // A phone tied to a carrier still works.
  /\b(?:at&t|att|verizon|t-?mobile|tmobile|sprint|cricket|metro(?:pcs)?|xfinity|spectrum|visible|boost|tracfone|straight talk|us cellular|carrier|network)[ -]+locked\b/gi,
  /\blocked to (?:at&t|att|verizon|t-?mobile|tmobile|sprint|cricket|metro|xfinity|spectrum|visible|boost|tracfone)\b/gi,
];

const JUNK = new RegExp(
  `\\b(?:${[
    "for parts?", "parts only", "parts? (?:or|and|&|unit|machine|laptop|phone)", "parts ?/ ?repair", "spares",
    "needs? (?:repair|work|fix\\w*|battery|screen)", "repair", "as[- ]is", "salvage", "scrap",
    "(?:not|non)[- ]?(?:working|functional|functioning|tested)", "untested", "does(?:n'?t| not) (?:work|power|turn|charge|boot)",
    "wo(?:n'?t|nt) (?:turn|power|boot|charge|start)", "no (?:power|post|display|boot)", "faulty", "defective", "broken",
    "crack(?:s|ed)?", "damaged?", "issues?", "problems?", "dead (?:battery|unit|board|on arrival|pixels?)",
    "bad [a-z]+", "(?:fail(?:s|ed|ing)?|poor|swollen|service|weak|dead) (?:batt(?:ery)?|screen|display|lcd|port|fan)", "blacklisted",
    "locked", "(?:bios|activation|icloud|mdm|frp|google|account)[ -]?lock", "icloud", "mdm",
    "(?:box|charger|case|screen|lcd|display|board|cable|dock|shell|manual|lid|keyboard) only", "empty box",
    "no (?:[a-z]{2,3} ?[/,&] ?){0,3}(?:battery|ssd|hdd|hard ?drive|drive|storage|ram|memory|screen)",
    "(?:logic|mother|main|system) ?board", "mboard", "housing", "top ?case", "bottom case", "palm ?rest",
    "(?:lcd|led|oled|screen|display|digitizer) (?:screen|display|panel|assembly|digitizer|replacement)",
    "replacement (?:screen|lcd|battery|display|part|parts|keyboard|glass|for)", "read desc\\w*", "see desc\\w*", "please read",
  ].join("|")})\\b`,
  "gi"
);
// A shouted READ, or one at the end, means "read the description". "READ 7450MB/s" and "READ/WRITE" don't.
const SHOUTED_READ = /\bREAD\b(?!\s*(?:\d|speed|only|[/&]\s*write))/;
const ENDS_WITH_READ = /\bread[\s!*.)]*$/i;

const squash = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ");

/**
 * True when a title says the item is broken, locked, untested or just a part of the thing.
 * Words the buyer searched for don't count: someone searching "B550 motherboard" wants one.
 */
export function isJunkTitle(title: string, query = ""): boolean {
  let rest = squash(title);
  for (const fine of FINE) rest = rest.replace(fine, " ~ ");
  const wanted = squash(query);
  for (const hit of rest.matchAll(JUNK)) if (!wanted.includes(hit[0])) return true;
  return ENDS_WITH_READ.test(title) || (SHOUTED_READ.test(title) && /[a-z]/.test(title));
}

/** True for "Charger for Dell Latitude 7420" when the query is "Dell Latitude 7420". */
export function isAccessoryTitle(title: string, query: string): boolean {
  const wanted = normalize(query);
  const first = wanted.trim().split(" ")[0];
  const made = /\b(?:for|fits?|compatible with|replaces)\b/;
  if (!first || made.test(wanted)) return false;
  const name = normalize(title);
  const at = name.indexOf(` ${first} `);
  return at > 0 && made.test(name.slice(0, at));
}

/** One spelling for the things sellers write many ways: 13" / 13-inch / 13 in, 8 GB / 8GB. */
function normalize(s: string): string {
  return ` ${squash(s)
    .replace(/(\d)\s*-?\s*(?:["”″]|''|in(?:ch(?:es)?)?\b)/g, "$1 inch ")
    .replace(/(\d)\s+(gb|tb|mb|ghz|mhz|hz|mm|cm|oz|w|wh|mah)\b/g, "$1$2")
    .replace(/[^a-z0-9.]+/g, " ")
    .replace(/\.(?!\d)/g, " ")
    .replace(/\s+/g, " ")
    .trim()} `;
}

/** Whole-word match, so "8gb" doesn't match "128GB". */
export function titleHas(title: string, phrase: string): boolean {
  const p = normalize(phrase);
  return p.trim() !== "" && normalize(title).includes(p);
}
