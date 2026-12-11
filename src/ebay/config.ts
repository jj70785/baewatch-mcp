import fs from "fs";
import path from "path";
import { isZip } from "../core/browse.js";

/**
 * Credentials come from environment variables (handy for MCP hosts) or from
 * config/config.json. Environment variables win when both are set.
 *
 *   EBAY_APP_ID      App ID (Client ID)
 *   EBAY_CERT_ID     Cert ID (Client Secret)
 *   EBAY_ZIP         Buyer ZIP code, so eBay quotes real shipping (optional, recommended)
 *   EBAY_ENV         "production" (default) or "sandbox"
 *   BAEWATCH_CONFIG  Another path for config.json
 */
export const CONFIG_PATH = process.env.BAEWATCH_CONFIG || path.join(__dirname, "../../config/config.json");

export interface Config {
  appId: string;
  certId: string;
  /** 5 digits, or "" when missing or unusable. */
  zip: string;
  badZip: boolean;
  sandbox: boolean;
  /** The config file in use, or null when only environment variables are. */
  file: string | null;
  /** What has to be fixed before eBay can be called. Empty = ready. */
  problems: string[];
}

export function loadConfig(): Config {
  let fromFile: Record<string, unknown> = {};
  let file: string | null = null;
  const problems: string[] = [];
  try {
    const text = fs.readFileSync(CONFIG_PATH, "utf-8").replace(/^﻿/, "");
    file = CONFIG_PATH;
    fromFile = JSON.parse(text)?.ebay ?? {};
  } catch (e: any) {
    // Never quote the parser's message: it can contain a piece of the file, so a piece of a key.
    if (e.code !== "ENOENT") problems.push(`${CONFIG_PATH} can't be read (is it valid JSON?)`);
  }

  const pick = (env: string | undefined, saved: unknown): string => {
    for (const v of [env, saved]) {
      const s = v === undefined || v === null ? "" : String(v).trim();
      if (s && !s.startsWith("YOUR_")) return s;
    }
    return "";
  };
  const appId = pick(process.env.EBAY_APP_ID, fromFile.appId);
  const certId = pick(process.env.EBAY_CERT_ID, fromFile.certId);
  const givenZip = pick(process.env.EBAY_ZIP, fromFile.zip);
  const zip = givenZip.replace(/-\d{4}$/, "");

  // A broken file doesn't matter when the environment supplies both keys.
  if (appId && certId) problems.length = 0;
  if (!appId) problems.push("the App ID is missing (EBAY_APP_ID, or appId in the config file)");
  if (!certId) problems.push("the Cert ID is missing (EBAY_CERT_ID, or certId in the config file)");

  const sandbox = pick(process.env.EBAY_ENV, fromFile.environment).toLowerCase() === "sandbox";
  // A bad ZIP only costs some shipping quotes, so it doesn't stop anything.
  return { appId, certId, zip: isZip(zip) ? zip : "", badZip: !!zip && !isZip(zip), sandbox, file, problems };
}
