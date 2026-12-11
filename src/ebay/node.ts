import { BrowseClient, createBrowseClient, TIMEOUT_MS } from "../core/browse.js";
import { EbayError, errorText } from "../core/types.js";
import { Config, loadConfig } from "./config.js";

const baseUrl = (c: Config) => (c.sandbox ? "https://api.sandbox.ebay.com" : "https://api.ebay.com");

let cached: { token: Promise<string>; key: string; expiresAt: number } | null = null;

/**
 * Application token (OAuth client-credentials grant). Searching only needs the App ID
 * and Cert ID: no user login, and no refresh token that can expire.
 */
async function requestToken(c: Config): Promise<{ token: string; seconds: number }> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl(c)}/identity/v1/oauth2/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(`${c.appId}:${c.certId}`).toString("base64")}`,
      },
      body: new URLSearchParams({ grant_type: "client_credentials", scope: "https://api.ebay.com/oauth/api_scope" }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e: any) {
    throw new EbayError(`Can't reach eBay (${e.cause?.code ?? errorText(e)}). Check the internet connection.`, 0);
  }
  const body: any = await res.json().catch(() => ({}));
  if (body.error === "invalid_client") throw new EbayError("eBay refused the keys. Check the App ID and Cert ID.", res.status);
  if (!res.ok || !body.access_token) throw new EbayError(`eBay didn't give an access token (${res.status}).`, res.status);
  return { token: body.access_token, seconds: Number(body.expires_in) || 7200 };
}

function getToken(c: Config, renew: boolean): Promise<string> {
  const key = `${c.appId}:${c.certId}:${c.sandbox}`;
  if (!renew && cached?.key === key && Date.now() < cached.expiresAt) return cached.token;
  // Store the promise, so calls made at the same time share one token request.
  const entry = { key, expiresAt: Date.now() + TIMEOUT_MS * 2, token: Promise.resolve("") };
  entry.token = requestToken(c).then(
    ({ token, seconds }) => {
      entry.expiresAt = Date.now() + (seconds - 60) * 1000; // renew a minute early
      return token;
    },
    (e) => {
      if (cached === entry) cached = null;
      throw e;
    }
  );
  cached = entry;
  return entry.token;
}

/** A client for the current config. Cheap to call: the token is shared between clients. */
export function ebayClient(): BrowseClient {
  const c = loadConfig();
  if (c.problems.length) throw new Error(`BAEWATCH isn't set up: ${c.problems.join("; ")}.`);
  return createBrowseClient({ fetch, token: (renew) => getToken(c, renew), baseUrl: baseUrl(c), zip: c.zip });
}
