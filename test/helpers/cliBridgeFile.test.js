const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

// The CLI reads only ~/.openwhispr/cli-bridge.json, so that file is production's:
// development and staging instances write their own, and an instance removes the
// file on stop only while it still holds its own token.

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "./windowBroadcast") return { broadcastToWindows() {} };
  return originalLoad.call(this, request, parent, isMain);
};
const CliBridge = require("../../src/helpers/cliBridge.js");
Module._load = originalLoad;

const {
  bridgeFileName,
  getBridgeFilePath,
  bridgeFileHoldsToken,
} = require("../../src/helpers/cliBridgeFile.js");

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-bridge-file-"));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

function withChannel(channel, fn) {
  const previous = process.env.OPENWHISPR_CHANNEL;
  if (channel === undefined) delete process.env.OPENWHISPR_CHANNEL;
  else process.env.OPENWHISPR_CHANNEL = channel;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.OPENWHISPR_CHANNEL;
    else process.env.OPENWHISPR_CHANNEL = previous;
  }
}

function bridgeAt(file) {
  const bridge = new CliBridge({ databaseManager: {} });
  bridge.bridgeFilePath = file;
  return bridge;
}

test("production keeps cli-bridge.json; development and staging get their own file", () => {
  assert.equal(bridgeFileName("production"), "cli-bridge.json");
  assert.equal(bridgeFileName(undefined), "cli-bridge.json");
  assert.equal(bridgeFileName("development"), "cli-bridge-development.json");
  assert.equal(bridgeFileName("staging"), "cli-bridge-staging.json");
  assert.equal(bridgeFileName("../evil"), "cli-bridge.json", "only known channels get a suffix");
  assert.equal(
    getBridgeFilePath({ homeDir: scratch, channel: "staging" }),
    path.join(scratch, ".openwhispr", "cli-bridge-staging.json")
  );
});

test("a bridge picks its file from the app's channel", () => {
  const home = os.homedir();
  assert.equal(
    withChannel("production", () => new CliBridge({}).bridgeFilePath),
    path.join(home, ".openwhispr", "cli-bridge.json")
  );
  assert.equal(
    withChannel(undefined, () => new CliBridge({}).bridgeFilePath),
    path.join(home, ".openwhispr", "cli-bridge.json")
  );
  assert.equal(
    withChannel("staging", () => new CliBridge({}).bridgeFilePath),
    path.join(home, ".openwhispr", "cli-bridge-staging.json")
  );
  assert.equal(
    withChannel("development", () => new CliBridge({}).bridgeFilePath),
    path.join(home, ".openwhispr", "cli-bridge-development.json")
  );
});

test("the token check reads the file and refuses anything that isn't this instance's", () => {
  const file = path.join(scratch, "check", "cli-bridge.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, port: 8200, token: "mine" }));
  assert.equal(bridgeFileHoldsToken(file, "mine"), true);
  assert.equal(bridgeFileHoldsToken(file, "theirs"), false);
  assert.equal(bridgeFileHoldsToken(file, null), false);
  fs.writeFileSync(file, "{not json");
  assert.equal(bridgeFileHoldsToken(file, "mine"), false);
  assert.equal(bridgeFileHoldsToken(path.join(scratch, "missing.json"), "mine"), false);
});

test("start writes the file and stop removes it while it still holds this bridge's token", async () => {
  const file = path.join(scratch, "own", ".openwhispr", "cli-bridge.json");
  const bridge = bridgeAt(file);
  await bridge.start();
  try {
    const written = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(written.version, 1);
    assert.equal(written.port, bridge.port);
    assert.equal(written.token, bridge.token);
  } finally {
    await bridge.stop();
  }
  assert.equal(fs.existsSync(file), false);
});

test("stop leaves the file another instance wrote after this one started", async () => {
  const file = path.join(scratch, "replaced", ".openwhispr", "cli-bridge.json");
  const first = bridgeAt(file);
  await first.start();
  const second = bridgeAt(file);
  await second.start();
  const secondsFile = fs.readFileSync(file, "utf8");
  try {
    await first.stop();
    assert.equal(fs.readFileSync(file, "utf8"), secondsFile, "the newer instance's file stays");
  } finally {
    await second.stop();
  }
  assert.equal(fs.existsSync(file), false, "its owner still removes it");
});

test("stop leaves a file it can't read as its own", async () => {
  const file = path.join(scratch, "garbled", ".openwhispr", "cli-bridge.json");
  const bridge = bridgeAt(file);
  await bridge.start();
  fs.writeFileSync(file, "garbage");
  await bridge.stop();
  assert.equal(fs.readFileSync(file, "utf8"), "garbage");
});
