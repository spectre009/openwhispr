const test = require("node:test");
const assert = require("node:assert/strict");

const { DEFAULT_PATTERN, testArgs, testEnv } = require("../../scripts/test-electron.js");
const { scripts } = require("../../package.json");

const BASE = ["--import", "tsx", "--require", "./test/setup/noSystemBrowser.cjs", "--test"];

test("with no arguments it runs what npm test runs", () => {
  const npmTest = scripts.test
    .split(" ")
    .slice(1)
    .map((arg) => arg.replace(/^"(.*)"$/, "$1"));
  assert.deepEqual(testArgs([]), npmTest);
  assert.deepEqual(testArgs([]), [...BASE, DEFAULT_PATTERN]);
});

test("files and globs replace the whole suite", () => {
  assert.deepEqual(testArgs(["test/helpers/glossaryDatabase.test.js", "test/utils/*.test.js"]), [
    ...BASE,
    "test/helpers/glossaryDatabase.test.js",
    "test/utils/*.test.js",
  ]);
});

test("options keep their values and go before the files", () => {
  assert.deepEqual(
    testArgs(["test/a.test.js", "--test-reporter", "tap", "--test-name-pattern=window"]),
    [...BASE, "--test-reporter", "tap", "--test-name-pattern=window", "test/a.test.js"]
  );
  assert.deepEqual(testArgs(["--test-reporter=tap"]), [
    ...BASE,
    "--test-reporter=tap",
    DEFAULT_PATTERN,
  ]);
});

test("Electron runs as Node with the database tests required", () => {
  const env = testEnv({ PATH: "x", REQUIRE_DB_TESTS: "" });
  assert.deepEqual(env, { PATH: "x", ELECTRON_RUN_AS_NODE: "1", REQUIRE_DB_TESTS: "1" });
});
