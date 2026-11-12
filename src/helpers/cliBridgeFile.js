// The file that tells the `openwhispr` CLI the loopback bridge's port and token.
// The CLI reads only ~/.openwhispr/cli-bridge.json, so that name is the production
// app's; development and staging instances (`npm run dev`, the e2e harness) write
// their own, so they never take over or delete production's.

const fs = require("fs");
const os = require("os");
const path = require("path");

const SEPARATE_CHANNELS = new Set(["development", "staging"]);

function bridgeFileName(channel) {
  return SEPARATE_CHANNELS.has(channel) ? `cli-bridge-${channel}.json` : "cli-bridge.json";
}

function getBridgeFilePath({
  homeDir = os.homedir(),
  channel = process.env.OPENWHISPR_CHANNEL,
} = {}) {
  return path.join(homeDir, ".openwhispr", bridgeFileName(channel));
}

// True only when the file still names `token`: an unreadable, malformed or
// replaced file belongs to someone else.
function bridgeFileHoldsToken(filePath, token, { readFile = fs.readFileSync } = {}) {
  if (!token) return false;
  try {
    return JSON.parse(readFile(filePath, "utf8"))?.token === token;
  } catch {
    return false;
  }
}

module.exports = { bridgeFileName, getBridgeFilePath, bridgeFileHoldsToken };
