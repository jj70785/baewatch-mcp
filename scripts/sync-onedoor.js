/**
 * Copies src/core into onedoor/core, so the OneDoor app runs the same eBay code as the
 * local server. The copy is gitignored: run `npm run onedoor` before deploying.
 */
const fs = require("fs");
const path = require("path");

const target = path.join(__dirname, "..", "onedoor", "core");
fs.rmSync(target, { recursive: true, force: true });
fs.cpSync(path.join(__dirname, "..", "src", "core"), target, { recursive: true });
console.log(`Copied ${fs.readdirSync(target).length} files to onedoor/core`);
