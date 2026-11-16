#!/usr/bin/env node
// Runs the test suite under Electron's own Node (ELECTRON_RUN_AS_NODE=1), the
// runtime better-sqlite3 is built for locally, with REQUIRE_DB_TESTS=1 so every
// database test runs instead of skipping. Same flags as `npm test`.
//
//   npm run test:electron
//   npm run test:electron -- test/helpers/glossaryDatabase.test.js
//   npm run test:electron -- --test-reporter=tap
//
// Extra arguments pass through: options go before the test files, and with no
// file or glob the whole suite ("test/**/*.test.js") runs. Electron is spawned
// from Node because on Windows electron.exe is a GUI-subsystem program: a shell
// neither waits for it nor captures its output.

const { spawn } = require("node:child_process");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const DEFAULT_PATTERN = "test/**/*.test.js";
const BASE_ARGS = ["--import", "tsx", "--require", "./test/setup/noSystemBrowser.cjs", "--test"];

// Node options that take their value as the next argument when written without "=".
const OPTIONS_WITH_VALUE = new Set([
  "--conditions",
  "-C",
  "--env-file",
  "--experimental-loader",
  "--loader",
  "--import",
  "--require",
  "-r",
  "--test-concurrency",
  "--test-coverage-branches",
  "--test-coverage-exclude",
  "--test-coverage-functions",
  "--test-coverage-include",
  "--test-coverage-lines",
  "--test-isolation",
  "--test-name-pattern",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-shard",
  "--test-skip-pattern",
  "--test-timeout",
]);

// The arguments Electron's Node gets: the npm test flags, the caller's options,
// then the caller's files and globs, or the whole suite when there are none.
function testArgs(extra) {
  const options = [];
  const patterns = [];
  for (let i = 0; i < extra.length; i++) {
    const arg = extra[i];
    if (!arg.startsWith("-") || arg === "-") {
      patterns.push(arg);
      continue;
    }
    options.push(arg);
    if (OPTIONS_WITH_VALUE.has(arg) && i + 1 < extra.length) options.push(extra[++i]);
  }
  return [...BASE_ARGS, ...options, ...(patterns.length ? patterns : [DEFAULT_PATTERN])];
}

function testEnv(env) {
  return { ...env, ELECTRON_RUN_AS_NODE: "1", REQUIRE_DB_TESTS: "1" };
}

function electronPath() {
  try {
    return require("electron");
  } catch (error) {
    console.error(
      "[test-electron] The Electron binary is missing (node_modules/electron/dist). " +
        "Run npm install with lifecycle scripts enabled, or npm rebuild electron."
    );
    console.error(error && error.stack ? error.stack : error);
    process.exit(1);
  }
}

function main() {
  const child = spawn(electronPath(), testArgs(process.argv.slice(2)), {
    cwd: ROOT,
    env: testEnv(process.env),
    stdio: "inherit",
    windowsHide: true,
  });
  child.on("error", (error) => {
    console.error("[test-electron] Failed to start Electron:", error);
    process.exit(1);
  });
  child.on("close", (code, signal) => {
    if (signal) console.error(`[test-electron] Electron exited on ${signal}`);
    process.exit(code ?? 1);
  });
}

if (require.main === module) main();

module.exports = { DEFAULT_PATTERN, testArgs, testEnv };
