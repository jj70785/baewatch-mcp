/** Reading listing titles: spotting broken or partial items, and matching required words. */

// Reassuring phrases, taken out before looking for bad ones: "No issues", "never repaired", "iCloud unlocked"…
const PROBLEM = "(?:issues?|problems?|damage[ds]?|crack(?:s|ed)?|broken|defects?|faults?|faulty|repairs?|repaired|for parts|parts only|dead pixels?|burn(?:[- ]?in)?|read desc\\w*)";
const LOCK = "(?:(?:icloud|activation|mdm|bios|frp|google|account)(?:[ -]?lock(?:ed|s)?)?|locked|locks?)";
const CARRIER = "(?:at&t|att|verizon|t-?mobile|tmobile|sprint|cricket|metro(?:pcs)?|xfinity|spectrum|visible|boost|tracfone|straight talk|us cellular|carrier|network|sim|region)";
const FINE = [
  // Only "or" and "nor" carry the "no" over: "No issues, cracked glass" is cracked.
  new RegExp(`\\b(?:no|not|zero|without|w/o|never|nothing|isn'?t|free of)\\s+(?:(?:any|known|been|an?)\\s+)*(?:${PROBLEM}|${LOCK})\\b(?:\\s*/\\s*${LOCK}\\b|\\s+n?or\\s+(?:any\\s+)?(?:${PROBLEM}|${LOCK})\\b)*`, "g"),
  /\bno (?:battery|screen|image|power|display|charging) (?:issues?|problems?|damage|burn|cracks?|defects?)\b/g,
  /\b(?:crack|damage|issue|problem|defect)s?[ -]free\b/g,
  /\b(?:icloud|mdm|activation|google|frp|bios)(?:[ -]?lock)?[ -]?(?:unlocked|free|removed|clean|clear(?:ed)?|off)\b/g,
  /\bclean (?:icloud|mdm|esn|imei)\b/g,
  // A phone tied to a carrier, or a console to a region, still works.
  new RegExp(`\\b${CARRIER}(?: wireless)?(?: (?:sim|network|carrier))?[ (-]+locked\\b|\\blocked to ${CARRIER}`, "g"),
];

const JUNK = new RegExp(
  `\\b(?:${[
    "for parts?", "parts only", "parts? (?:or|and|&|unit|machine|laptop|phone)", "parts ?/ ?repair", "spares", "lot of \\d+",
    "needs? (?:repair|work|fix\\w*|battery|screen)", "repair", "as[- ]is", "salvage", "scrap",
    "(?:not|non)[- ]?(?:working|functional|functioning|tested)", "untested", "does(?:n'?t| not) (?:work|power|turn|charge|boot)",
    "not (?:turning on|charging|powering|booting)", "wo(?:n'?t|nt) (?:turn|power|boot|charge|start)", "no (?:power|post|display|boot)", "boot ?loop\\w*",
    "faulty", "defects?", "defective", "broken", "crack(?:s|ed)?", "damaged?", "issues?", "problems?",
    "dead (?:unit|board|on arrival|pixels?)", "burn(?:ed|t)?[- ]?in", "(?:image|screen|display|oled|heavy|light|minor|slight|faint|some|bad) burns?",
    "(?:screen|display|image) ghosting", "(?:is|completely|totally) dead", "lines (?:on|in) (?:the )?(?:screen|display|lcd)",
    "bad [a-z]+", "(?:esn|imei|battery) (?:is )?bad", "(?:fail(?:s|ed|ing)?|poor|swollen|service|weak|dead) (?:batt(?:ery)?|screen|display|lcd|port|fan)", "blacklisted",
    "locked", "(?:bios|activation|icloud|mdm|frp|google|account)[ -]?lock", "icloud", "mdm",
    "(?:box|charger|case|cover|screen|lcd|display|board|cable|dock|shell|manual|lid|keyboard|earbuds?|left|right|left side|right side) only", "empty box",
    "no (?:[a-z]{2,3} ?[/,&] ?){0,3}(?:battery|ssd|hdd|hard ?drive|drive|storage|ram|memory|screen)",
    "(?:logic|mother|main|system) ?board", "mboard", "housing", "top ?case", "bottom case", "palm ?rest",
    "digitizer", "(?:lcd|led|oled|touch)? ?(?:screen|display|panel|lcd) (?:assembly|replacement)",
    "replacement (?:screen|lcd|battery|display|part|parts|keyboard|glass|for)", "read desc\\w*", "see desc\\w*", "please read",
  ].join("|")})\\b|\\(parts\\)`,
  "g"
);
// A shouted READ, or one at the end, means "read the description". "READ 7450MB/s" and "READ/WRITE" don't.
const SHOUTED_READ = /\bREAD\b(.*)/;
const DISK_SPEED = /^\s*(?:\d|speed|only|[/&]\s*write)/i;
const ENDS_WITH_READ = /\bread[\s!*.)]*$/i;

const squash = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ");
const wordsOf = (s: string) => normalize(s).trim().split(" ").filter(Boolean);

/**
 * True when a title says the item is broken, locked, untested or just a part of the thing.
 * Words the buyer searched for don't count: someone searching "B550 motherboard" wants one.
 */
export function isJunkTitle(title: string, query = ""): boolean {
  let rest = squash(title);
  for (const fine of FINE) rest = rest.replace(fine, " ~ ");
  const wanted = new Set(wordsOf(query));
  for (const [hit] of rest.matchAll(JUNK)) {
    if (!wordsOf(hit).every((w) => wanted.has(w) || (w === "replacement" && wanted.size > 0 && wordsOf(hit).length > 1))) return true;
  }
  const afterRead = SHOUTED_READ.exec(title)?.[1];
  return ENDS_WITH_READ.test(title) || (afterRead !== undefined && !DISK_SPEED.test(afterRead) && /[a-z]/.test(title));
}

/**
 * True for "Charger for Dell Latitude 7420" when the query is "Dell Latitude 7420", but not
 * when the query is "Dell 7420 charger".
 */
export function isAccessoryTitle(title: string, query: string): boolean {
  const made = /\b(?<!(?:great|perfect|good|ideal) )(?:for|fits?|compatible with|replaces)\b/;
  if (made.test(normalize(query))) return false;
  const name = normalize(title);
  const at = made.exec(name)?.index;
  if (at === undefined) return false;
  const [before, after] = [name.slice(0, at), name.slice(at)];
  const wanted = wordsOf(query);
  return !wanted.some((w) => before.includes(` ${w} `)) && wanted.some((w) => after.includes(` ${w} `));
}

/** Words that buyers type but sellers often leave out. */
const FILLER = new Set("a an the and or for with in of used new unlocked refurbished laptop phone console computer pc".split(" "));

/**
 * True when every word that matters in the query is in the title, so a T480s or a T490 isn't
 * taken for a T480. "RTX 3070", "RTX3070" and "RTX-3070" are the same.
 */
export function titleMatchesQuery(title: string, query: string): boolean {
  const have = wordsOf(title);
  const names = new Set([...have, ...have.slice(1).map((w, i) => have[i] + w)]);
  const want = wordsOf(query);
  return want.every((w, i) => FILLER.has(w) || names.has(w) || names.has((want[i - 1] ?? " ") + w) || names.has(w + (want[i + 1] ?? " ")));
}

/** One spelling for what sellers write many ways: 13" / 13-inch / 13 in, 8 GB / 8GB, PlayStation 5 / PS5. */
function normalize(s: string): string {
  return ` ${squash(s)
    .replace(/(\d)\s*-?\s*(?:["”″]|''|in(?:ch(?:es)?)?\b)/g, "$1 inch ")
    .replace(/(\d)\s+(gb|tb|mb|ghz|mhz|hz|mm|cm|oz|w|wh|mah)\b/g, "$1$2")
    .replace(/\b(?:sony )?(?:playstation|ps) ?(\d)\b/g, "ps$1")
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
