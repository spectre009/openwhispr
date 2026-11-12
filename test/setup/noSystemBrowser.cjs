// Preloaded into every test process (package.json "test"). A test must never
// launch the system browser, but the real URL opener (externalUrlOpener.js)
// hands plain http(s) URLs to explorer.exe on Windows, past any electron mock,
// so a test that forgets to stub it opens real browser tabs. This refuses any
// launcher spawned with a URL and fails the test that tried, loudly: the opener
// falls back to shell.openExternal when the spawn throws, which a test's stub
// would otherwise record as a pass.
const childProcess = require("node:child_process");
const path = require("node:path");

const LAUNCHERS = new Set(["explorer", "explorer.exe", "xdg-open", "open", "gio"]);
// A scheme of two characters or more, so a Windows drive path (C:\) isn't one.
const URL_ARG = /^[a-z][a-z0-9+.-]+:/i;

function refusedUrl(command, args) {
  if (typeof command !== "string" || !Array.isArray(args)) return null;
  const name = path.win32.basename(path.posix.basename(command)).toLowerCase();
  if (!LAUNCHERS.has(name)) return null;
  return args.find((arg) => typeof arg === "string" && URL_ARG.test(arg)) ?? null;
}

function guard(original) {
  return function guardedLaunch(command, args, ...rest) {
    const url = refusedUrl(command, args);
    if (url !== null) {
      const error = new Error(
        `A test tried to open the system browser (${path.basename(command)} ${url}). ` +
          "Stub the opener (e.g. ./externalUrlOpener) instead."
      );
      process.exitCode = 1;
      process.nextTick(() => {
        throw error;
      });
      throw error;
    }
    return original.call(this, command, args, ...rest);
  };
}

for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
  childProcess[name] = guard(childProcess[name]);
}
