/**
 * Sellers write their descriptions in HTML, often with a big shop template around a few lines of
 * real text. This turns it into readable plain text: line breaks kept, tags and styling gone.
 */

const NAMED: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", ndash: "–", mdash: "—", hellip: "…",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", bull: "•", middot: "·", trade: "™", reg: "®",
  copy: "©", deg: "°", times: "×", frac12: "½", frac14: "¼", frac34: "¾", plusmn: "±", micro: "µ",
};

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (all, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : " ";
    }
    return NAMED[code.toLowerCase()] ?? all;
  });
}

export function htmlToText(html: string): string {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|head|title|noscript|svg|iframe|template)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<(br|hr)\b[^>]*>/gi, "\n")
    .replace(/<\/?(p|div|tr|table|tbody|thead|ul|ol|h[1-6]|section|article|header|footer|blockquote|center|dl|dt|dd)\b[^>]*>/gi, "\n")
    .replace(/<\/t[dh]\s*>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/<[^>]*$/, "");
  return decode(text)
    .replace(/[​-‍﻿]/g, "")
    .split("\n")
    .map((line) => line.replace(/[ \t\r\f\v ]+/g, " ").trim())
    .filter((line, i, all) => line !== "-" && !(line === "" && all[i - 1] === ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** The seller's description as text, or "" when there's none (or it's only pictures). */
export function descriptionOf(data: any): string {
  const html = Array.isArray(data?.items)
    ? data.commonDescriptions?.[0]?.description ?? data.items.find((i: any) => i?.description)?.description
    : data?.description;
  return typeof html === "string" ? htmlToText(html) : "";
}
