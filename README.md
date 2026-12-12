# BAEWATCH

MCP server for eBay price research and deal hunting. Connects Claude directly to eBay's API so you can research fair market prices and find deals to flip.
Runs on your own computer (Claude Code, Claude Desktop, Hermes), or on claude.ai through [OneDoor](#claudeai-web-and-phone).

```
┌─────────────┐      ┌─────────────┐      ┌─────────────┐
│ Claude Code │ ←──→ │  BAEWATCH   │ ←──→ │  eBay API   │
│             │      │ MCP Server  │      │ (Internet)  │
└─────────────┘      └─────────────┘      └─────────────┘
```

## Tools

| Tool | Description |
|------|-------------|
| `ebay_status` | Check whether credentials are configured (no API call) |
| `test_ebay_connection` | Live check: gets a token and runs a 1-result search |
| `search_active` | Search current listings: condition, price range, category, sort, Buy It Now / auction, shipping, seller feedback, bids and time left |
| `price_check` | Market price from up to 100 comps whose titles name the exact item, with parts, accessories, broken or locked units and outliers filtered out; shows the median per condition; compares an asking price |
| `item_details` | Vet one listing: item specifics, condition notes, seller, ship-from, returns, quantity sold, and the price and stock of each option (color, storage) |
| `watch_item` | Track a listing: alerts on a price drop of $1 or more, an optional target price, the last hour of an auction, or when it sells/ends |
| `watch_search` | Save a search: alerts on new Buy It Now listings in a price range (junk titles skipped; optional required words and category) |
| `watch_list` / `watch_remove` | Show or delete watches |
| `watch_check` | Run the checks now and report what changed |

> **No sold-price data.** eBay shut down the Finding API (`findCompletedItems`) in Feb 2025, and its
> replacement (Marketplace Insights API) is restricted to approved partners. `price_check` uses current
> asking prices; real sale prices usually land somewhat below the median.

## Setup

Requires Node.js 20+ and an [eBay Developer](https://developer.ebay.com/) production keyset. Only the
**App ID (Client ID)** and **Cert ID (Client Secret)** are needed. BAEWATCH uses an application token
(client-credentials grant), so there is no user login and no refresh token to expire.

```bash
git clone https://github.com/jj70785/baewatch-mcp.git
cd baewatch-mcp
npm ci
npm run build
cp config/config.example.json config/config.json   # then fill in appId / certId (and zip)
```

Credentials can also come from environment variables, which take priority over the file:

| Variable | Meaning |
|----------|---------|
| `EBAY_APP_ID` | App ID (Client ID) |
| `EBAY_CERT_ID` | Cert ID (Client Secret) |
| `EBAY_ZIP` | Your US ZIP. Without it eBay leaves many shipping costs blank, so totals are less accurate (optional, recommended) |
| `EBAY_ENV` | `production` (default) or `sandbox` |
| `BAEWATCH_CONFIG` | Path to a config.json somewhere else |

### Claude Code

```bash
claude mcp add --scope user baewatch -- node /absolute/path/to/baewatch-mcp/dist/index.js
```

### Claude Desktop

Add this to `claude_desktop_config.json` (Settings > Developer > Edit Config), then restart the app:

```json
{ "mcpServers": { "baewatch": { "command": "node", "args": ["/absolute/path/to/baewatch-mcp/dist/index.js"] } } }
```

### claude.ai (web and phone)

claude.ai can't reach a server on your computer. The `onedoor/` folder is a small hosted version for
[OneDoor](https://onedoor.team) with `search_active`, `price_check` and `item_details`. It runs the same code from
`src/core`. Price tracking isn't included: that stays on the machine with the cron job.

1. Run `npm run onedoor` to copy `src/core` into `onedoor/core`.
2. Deploy the `onedoor` folder: ask Claude to do it through the OneDoor connector, or run
   `executor apps create --name BaeWatch --files ./onedoor` and then `executor apps deploy`.
3. Open the app in OneDoor and connect eBay there with your App ID and Cert ID. Never paste them into a chat.

### Hermes Agent

```bash
hermes mcp add baewatch --command node --args /absolute/path/to/baewatch-mcp/dist/index.js
hermes mcp test baewatch
```

Restart the gateway (or `/reload-mcp` in an open session) to pick it up.

## Price tracking

Watches live in `data/watchlist.json` (gitignored; set `BAEWATCH_DATA` to move it). The MCP tools add and
list watches; a scheduled job does the checking:

```bash
node dist/cli.js check --notify   # check everything; send alerts to Telegram
node dist/cli.js list             # print the watchlist
```

`--notify` needs `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`. Alerts are saved before they're sent, so if Telegram is
down they go out with the next check. If checks fail 3 times in a row, all of them or just one watch, you get one message about it.
`BAEWATCH_QUIET_HOURS=23-7` makes alerts silent overnight. Example crontab line (every 20 minutes, 72 runs a day;
each watch costs one Browse API call, well under eBay's 5,000/day limit):

```cron
*/20 * * * * cd /path/to/baewatch-mcp && EBAY_ZIP=... TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=... node dist/cli.js check --notify >> check.log 2>&1
```

Leave `EBAY_ZIP` out if the ZIP is in `config.json`. Two checks never run at the same time.

Each copy of BAEWATCH has its own watchlist, so add watches on the machine that runs the cron job.

## Usage Examples

Once eBay credentials are configured, just talk to Claude naturally:

> "I found a Dell Latitude 7420 on Facebook Marketplace for $150. Is that a good deal?"

> "Show me used iPhone 13 listings under $400"

> "What do used Nintendo Switch OLEDs go for right now?"

> "Tell me when a MacBook Pro with an i9 shows up under $250"

Claude will automatically pick the right BAEWATCH tool.

## Project Structure

```
baewatch-mcp/
├── src/
│   ├── index.ts          # MCP server entry point
│   ├── cli.ts            # Command line for cron: check, list
│   ├── core/             # eBay and pricing code with nothing Node-specific (shared with OneDoor)
│   │   ├── browse.ts     # Browse API client: timeouts, retries, errors
│   │   ├── priceCheck.ts # Picks the comps and writes the price check
│   │   ├── titles.ts     # Junk and accessory filter, word matching
│   │   ├── item.ts       # Reads one listing: price, shipping, auction, sold
│   │   ├── format.ts     # Output text
│   │   └── stats.ts, types.ts, descriptions.ts
│   ├── ebay/             # Keys (config.ts) and the access token (node.ts)
│   ├── tools/            # The MCP tools
│   └── watch/            # Watchlist file, checks and Telegram alerts
├── onedoor/              # The claude.ai version
├── test/                 # Tests (no network needed)
└── config/config.example.json
```

## Development

```bash
npm run build      # Compile TypeScript to dist/
npm test           # Build, then run the tests
npm run typecheck  # Check types without building
```

After changing the junk filter or search matching, raise `SEARCH_RULES` in `src/watch/check.ts`, so saved searches
don't announce old listings as new.

## Troubleshooting

| Problem | Fix |
|---------|-----|
| Claude doesn't see BAEWATCH | Run `claude mcp list` to check. Re-add and restart Claude Code. |
| "the App ID is missing" | Copy `config/config.example.json` to `config/config.json`, or set `EBAY_APP_ID` / `EBAY_CERT_ID` |
| "eBay refused the keys" | Check appId and certId, and that they're the production keys |
| Shipping says "not quoted" | Set `zip` / `EBAY_ZIP`. Listings that stay unquoted are usually local pickup only |
| "Can't reach eBay" | Check the internet connection |
| Accessories in a price check | Use more specific words, or pass a `category_id` |
| No alerts | Run `node dist/cli.js check --notify` by hand and read what it prints |

## License

MIT
