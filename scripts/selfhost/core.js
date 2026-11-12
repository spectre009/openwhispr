// Pure decisions for scripts/selfhost.js, kept free of processes, git and the
// file system so they can be unit-tested (test/scripts/selfhostCore.test.js).

const crypto = require("crypto");
const path = require("path");

// Files whose code changes stored data: schema DDL (database.js, noteUndo.js),
// inputs the database migrations import (builtinActions.js, templatePrompts.js),
// settings migrations that delete legacy keys (settingsStore.ts) and secret
// storage (environment.js, secretCrypto.js). Advisory: a refusal names them, but
// an unchanged list never proves that two builds are compatible.
const DATA_PATHS = [
  "src/helpers/database.js",
  "src/helpers/noteUndo.js",
  "src/helpers/builtinActions.js",
  "src/helpers/templatePrompts.js",
  "src/stores/settingsStore.ts",
  "src/helpers/environment.js",
  "src/helpers/secretCrypto.js",
];

// Helpers that build-*.js / download-*.js download from upstream releases before
// (or instead of) compiling, so a fork edit to their source would not ship. None
// of the resources/*.c helpers today: they all compile first.
const DOWNLOAD_FIRST_HELPER_SOURCES = [];

// Helpers that compile from source first. After resources/bin is wiped, the
// prebuild log must show each one compiled, not downloaded.
const COMPILED_HELPERS = [
  "windows-key-listener",
  "windows-text-monitor",
  "windows-process-stats",
  "windows-mic-listener",
  "windows-system-audio-helper",
  "windows-fast-paste",
];

const RUN_VALUE = "com.gizmolabs.openwhispr";
const LEGACY_DOGFOOD_RUN_VALUE = "OpenWhispr (dogfood)";

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function pad(n) {
  return String(n).padStart(2, "0");
}

function releaseId(date, sha) {
  const stamp =
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `${stamp}-${sha.slice(0, 8)}`;
}

// ids sort chronologically (timestamp prefix). Keeps the newest `keep`, plus any pinned id.
function selectPrunable(ids, { keep, pinned = [] }) {
  const pinnedSet = new Set(pinned.filter(Boolean));
  const sorted = [...ids].sort();
  const excess = sorted.length - keep;
  if (excess <= 0) return [];
  return sorted.slice(0, excess).filter((id) => !pinnedSet.has(id));
}

function runEntryValue(exePath) {
  return `"${exePath}" --hidden`;
}

// StartupApproved\Run holds a REG_BINARY per entry; Task Manager and Settings set
// an odd first byte (03) when the user disables a startup app.
function isStartupApprovedDisabled(hexBytes) {
  if (!hexBytes) return false;
  const first = parseInt(hexBytes.slice(0, 2), 16);
  return Number.isFinite(first) && first % 2 === 1;
}

// Vite's watch log: settled when the newest session's latest build finished.
// Callers also wait for the log to go quiet: the watcher can rebuild several times
// in a row (seen right after a reboot), and each rebuild empties src/dist.
function rendererBuildSettled(logText) {
  if (!logText) return false;
  const session = logText.slice(Math.max(0, logText.lastIndexOf("===== ")));
  const lastStart = session.lastIndexOf("build started");
  const lastDone = session.lastIndexOf("built in");
  return lastDone !== -1 && lastDone > lastStart;
}

// main.js logs this and keeps running when the window can't load, so an alive
// process alone doesn't prove Dev started.
function devStartFailed(logText) {
  return /Failed to start app/.test(logText || "");
}

// Files that decide which helper binaries end up in resources/bin.
function isHelperInput(filePath) {
  return (
    /^scripts\/(build|download)-[^/]+\.js$/.test(filePath) ||
    filePath.startsWith("scripts/lib/") ||
    (filePath.startsWith("resources/") && !filePath.startsWith("resources/bin/")) ||
    filePath === "package.json"
  );
}

// `git ls-tree -r <sha>` lines: "<mode> <type> <object>\t<path>".
function parseLsTree(output) {
  return output
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      const [, , objectId] = line.slice(0, tab).split(" ");
      return { path: line.slice(tab + 1), objectId };
    });
}

function helperFingerprint(lsTreeOutput) {
  const lines = parseLsTree(lsTreeOutput)
    .filter((entry) => isHelperInput(entry.path))
    .map((entry) => `${entry.objectId} ${entry.path}`)
    .sort();
  return sha256(lines.join("\n"));
}

// Names of compile-first helpers the prebuild log does not show as compiled.
function helpersNotCompiled(prebuildLog) {
  return COMPILED_HELPERS.filter(
    (name) => !new RegExp(`\\[${name}\\] Successfully built with`).test(prebuildLog)
  );
}

// { path: contentHash } for DATA_PATHS; readFile returns null for a missing file.
function dataHashes(readFile) {
  const hashes = {};
  for (const filePath of DATA_PATHS) {
    const content = readFile(filePath);
    hashes[filePath] = content == null ? null : sha256(content);
  }
  return hashes;
}

function changedDataPaths(a, b) {
  return DATA_PATHS.filter((p) => (a?.[p] ?? null) !== (b?.[p] ?? null));
}

function writerKey(writer) {
  return `${writer.sha}|${writer.dirty ? "dirty" : "clean"}|${sha256(JSON.stringify(writer.data || {}))}`;
}

function addWriter(writers, writer, now = new Date()) {
  const key = writerKey(writer);
  if (writers.some((w) => writerKey(w) === key)) return writers;
  return [...writers, { ...writer, at: now.toISOString() }];
}

// May `target` run on data every recorded writer has touched? Allowed when the
// writer had the same data code, or when it is a committed ancestor of the target
// (migrations only run forward). An uncommitted writer counts as the commit it
// was later committed as: one of committedCandidates(writer, target) — commits
// the target descends from, as an iterable of { sha, data }, read lazily —
// carrying exactly its data code. Older, diverged or never-committed data code
// refuses. isAncestor(writerSha, targetSha) comes from git.
function guardDecision({ writers, target, isAncestor, committedCandidates = () => [] }) {
  const blockers = [];
  for (const writer of writers) {
    const paths = changedDataPaths(writer.data, target.data);
    if (paths.length === 0) continue;
    if (!writer.dirty && isAncestor(writer.sha, target.sha)) continue;
    if (writer.dirty && committedAs(writer, committedCandidates(writer, target))) continue;
    blockers.push({ writer, paths });
  }
  return { allowed: blockers.length === 0, blockers };
}

// The first candidate commit whose data code equals the writer's, or null.
function committedAs(writer, candidates) {
  for (const candidate of candidates) {
    if (changedDataPaths(writer.data, candidate.data).length === 0) return candidate.sha;
  }
  return null;
}

function describeWriter(writer) {
  const label = writer.label ? ` (${writer.label})` : "";
  const dirty = writer.dirty ? " with uncommitted data-code changes" : "";
  return `${writer.sha.slice(0, 8)}${label}${dirty}`;
}

function renderGuardRefusal({ targetLabel, blockers }) {
  const lines = [
    `Refusing to run ${targetLabel} on the current data: different code has migrated it.`,
  ];
  for (const { writer, paths } of blockers) {
    lines.push(
      `  - written by ${describeWriter(writer)}; data code differs in: ${paths.join(", ")}`
    );
  }
  lines.push(
    "Restore a compatible data snapshot first (`selfhost status` lists them), or pass",
    "--accept-data-risk if the difference is harmless (for example, the change only",
    "touched comments or formatting in those files)."
  );
  return lines.join("\n");
}

function renderRollbackSteps({ release, snapshots, paths }) {
  if (!release) return "No earlier self-built release to roll back to.";
  const lines = [
    `Manual rollback to ${release.id} (${release.sha.slice(0, 8)} ${release.subject}):`,
    "  1. node scripts/selfhost.js stop",
    `  2. robocopy "${paths.dataDir}" "${paths.backupsDir}\\pre-rollback-<timestamp>" /MIR /R:1 /W:1`,
    `  3. node scripts/selfhost.js check ${release.id}`,
    "     If it refuses, restore a snapshot whose writers it accepts:",
    `       robocopy "${paths.backupsDir}\\<snapshot>\\data" "${paths.dataDir}" /MIR /R:1 /W:1`,
    `       delete "${paths.qdrantDir}" so the search index rebuilds`,
    "       node scripts/selfhost.js adopt-snapshot <snapshot>",
    "     Anything dictated since that snapshot is lost.",
    `  4. "${release.installer}" /S /currentuser`,
    "  5. node scripts/selfhost.js stable",
  ];
  if (snapshots?.length) {
    lines.push("  Snapshots (newest first):");
    for (const s of snapshots) {
      const writers = (s.writers || []).map(describeWriter).join(", ") || "unknown";
      lines.push(`    ${s.id}${s.pinned ? " [pinned]" : ""}: writers ${writers}`);
    }
  }
  return lines.join("\n");
}

// Did the installer put this ship's build in place? `installed` is the installed
// app's build-info.json and `built` the one this ship's packaging stamped (each
// parsed, null when absent). The installed file must name the shipped commit
// and, when this ship's package had one, be that very file (same build time). A
// commit from before the stamp existed has neither; the new log's System Info
// line is then the only commit check. Otherwise the log is a secondary signal:
// it's written only while file logging keeps info lines.
function shippedCommitCheck({ sha, installed, built, log }) {
  const problems = [];
  const notes = [];
  let confirmed = false;
  if (installed) {
    if (installed.commit !== sha) {
      problems.push(
        `the installed build-info.json names commit ${installed.commit ?? "unknown"}, expected ${sha}`
      );
    } else if (built && installed.builtAt !== built.builtAt) {
      problems.push(
        `the installed build-info.json was built at ${installed.builtAt ?? "an unknown time"}, not by this ship (${built.builtAt ?? "unknown"})`
      );
    } else {
      confirmed = true;
    }
  } else if (built) {
    problems.push("the installed app has no build-info.json, though this ship's package has one");
  } else {
    notes.push("this commit predates build-info.json, so only the log can confirm the commit");
  }

  if (!log.showsSha) {
    const missing = "the new log's System Info line does not show the shipped commit";
    if (log.exists && confirmed) notes.push(`${missing} (build-info.json does)`);
    else if (log.exists) problems.push(missing);
    else if (!confirmed) {
      notes.push("no new log file (file logging is off), so the System Info check was skipped");
    }
  }
  return { problems, notes, confirmed };
}

// `ship --e2e` runs the harness of the commit being shipped, in the build worktree,
// so that commit must contain it.
const E2E_HARNESS = "scripts/e2e/run.js";

// The e2e harness (`npm run e2e`) starts its own Vite dev server, run-electron.js,
// Electron and helpers from this checkout beside Dev and Stable, and stops them
// itself: everything under its root process belongs to it, not to Dev. A harness
// process whose root is gone (a crashed run) counts as Dev's again, so `stop`
// cleans it up.
const E2E_ROOT_COMMAND = /e2e[\\/]run\.js/i;
// Dev's renderer watcher is `vite build --watch`; a Vite dev server isn't it.
const DEV_WATCHER_COMMAND = /vite[\\/]bin[\\/]vite\.js["']?\s+build\b.*\s--watch\b/i;

function harnessProcessIds(processes) {
  const children = new Map();
  for (const p of processes) {
    const siblings = children.get(p.ParentProcessId) ?? [];
    siblings.push(p.ProcessId);
    children.set(p.ParentProcessId, siblings);
  }
  const ids = new Set();
  const queue = processes
    .filter((p) => p.Name === "node.exe" && E2E_ROOT_COMMAND.test(p.CommandLine || ""))
    .map((p) => p.ProcessId);
  while (queue.length) {
    const id = queue.shift();
    if (ids.has(id)) continue;
    ids.add(id);
    queue.push(...(children.get(id) ?? []));
  }
  return ids;
}

// Win32_Process rows (ProcessId, ParentProcessId, Name, ExecutablePath,
// CommandLine) → the processes selfhost owns, by role.
function classifyProcesses(processes, { repo, installDir }) {
  const lower = (s) => (s || "").toLowerCase();
  const under = (p, dir) => lower(p.ExecutablePath).startsWith(lower(dir) + "\\");
  const cmd = (p) => p.CommandLine || "";
  const isMain = (p) => !/--type=/.test(cmd(p));
  const harness = harnessProcessIds(processes);
  const devSide = processes.filter((p) => !harness.has(p.ProcessId));
  const stable = processes.filter((p) => under(p, installDir));
  const devHelpers = devSide.filter((p) => under(p, path.win32.join(repo, "resources", "bin")));
  const devElectron = devSide.filter(
    (p) => p.Name === "electron.exe" && under(p, path.win32.join(repo, "node_modules"))
  );
  const nodeFromRepo = devSide.filter((p) => p.Name === "node.exe");
  return {
    stable,
    stableMains: stable.filter((p) => p.Name === "OpenWhispr.exe" && isMain(p)),
    devElectron,
    devMains: devElectron.filter(isMain),
    devHelpers,
    launchers: nodeFromRepo.filter((p) => /run-electron\.js/i.test(cmd(p))),
    watchers: nodeFromRepo.filter((p) => DEV_WATCHER_COMMAND.test(cmd(p))),
    harness: processes.filter((p) => harness.has(p.ProcessId)),
  };
}

function e2eShipStep({ requested, harnessInCommit }) {
  if (!requested) return { run: false, error: null };
  if (!harnessInCommit) {
    return {
      run: false,
      error: `this commit has no e2e harness (${E2E_HARNESS}); ship it without --e2e`,
    };
  }
  return { run: true, error: null };
}

// The harness's exit code (null when it died on a signal) → whether to install.
function e2eShipOutcome(exitCode) {
  if (exitCode === 0) return { install: true, message: "e2e: every route passed" };
  if (exitCode === 1) {
    return { install: false, message: "e2e: a route failed or a safety check changed" };
  }
  if (exitCode === 2) return { install: false, message: "e2e: the harness could not set up" };
  return { install: false, message: `e2e: the harness ended abnormally (${exitCode})` };
}

function parseArgs(argv) {
  const [command = "status", ...rest] = argv;
  const options = { positional: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--cdp") {
      options.cdpPort = Number(rest[i + 1]);
      i += 1;
    } else if (arg.startsWith("--")) {
      const name = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      options[name] = true;
    } else {
      options.positional.push(arg);
    }
  }
  return { command, options };
}

module.exports = {
  DATA_PATHS,
  DOWNLOAD_FIRST_HELPER_SOURCES,
  COMPILED_HELPERS,
  RUN_VALUE,
  LEGACY_DOGFOOD_RUN_VALUE,
  sha256,
  releaseId,
  selectPrunable,
  runEntryValue,
  isStartupApprovedDisabled,
  rendererBuildSettled,
  devStartFailed,
  isHelperInput,
  parseLsTree,
  helperFingerprint,
  helpersNotCompiled,
  dataHashes,
  changedDataPaths,
  addWriter,
  guardDecision,
  committedAs,
  describeWriter,
  renderGuardRefusal,
  renderRollbackSteps,
  shippedCommitCheck,
  E2E_HARNESS,
  e2eShipStep,
  e2eShipOutcome,
  classifyProcesses,
  parseArgs,
};
