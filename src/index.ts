import fs from "fs";
import path from "path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerEbayTools } from "./tools/ebay.js";
import { registerWatchTools } from "./tools/watch.js";

const { version } = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf-8"));
const server = new McpServer({ name: "baewatch", version });
registerEbayTools(server);
registerWatchTools(server);

server.connect(new StdioServerTransport()).then(
  () => console.error(`BAEWATCH ${version} is running`),
  (error) => {
    console.error("BAEWATCH couldn't start:", error);
    process.exit(1);
  }
);
