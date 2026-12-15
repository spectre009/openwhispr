#!/usr/bin/env node
// openwhispr-data: OpenWhispr's backups from the command line.
//
//   openwhispr-data export [--to <folder>] [--include history,recordings,settings,logs] [--max-wait-sec <n>]
//   openwhispr-data verify <backup.zip>
//   openwhispr-data list [<folder>] [--verify]
//
// Installed as resources\bin\openwhispr-data.cmd, which runs this file with OpenWhispr.exe in
// Node mode (ELECTRON_RUN_AS_NODE). `export` never backs anything up here: it runs
// `OpenWhispr.exe --backup export …` (src/helpers/backup/backupClient.js), which hands the job to
// the running app or a backup-only launch, and exits with its code. `verify` and `list` read the
// archives here, with the app's verifier. In the repository: `npm run openwhispr-data -- …`
// (export then drives the repository's Electron on the development profile).

const fs = require("fs");
const path = require("path");

const HELP = `Usage:
  openwhispr-data export [--to <folder>] [--include history,recordings,settings,logs] [--max-wait-sec <n>]
      Make a backup now. Without --to, the folder chosen in Settings > Backups.
      API keys are backed up only from Settings, with a passphrase.
  openwhispr-data verify <backup.zip>
      Check every file in a backup against its manifest.
  openwhispr-data list [<folder>] [--verify]
      The backups in a folder (default: the one chosen in Settings > Backups), newest first.
  openwhispr-data schedule show | check | run
      The nightly backup's Windows task: show it, check it against the settings saved in
      OpenWhispr (exit 1 when they differ), or start it now (it backs up only when a night
      is due).
  openwhispr-data restore <backup.zip> [--include history,recordings,settings,keys] [--dry-run]
                          [--yes] [--passphrase-stdin] [--no-start]
      Replace this computer's OpenWhispr data with a backup's (quit OpenWhispr first). What's
      here now is kept for 7 days. --dry-run only checks the backup.
  openwhispr-data restore --undo [--yes]
      Put back the data this computer had before the last restore.
  openwhispr-data restore --status
      When the last restore happened, and until when it can be undone.

Exit codes: 0 done, 1 failed, 2 done but something was left out, 3 another backup is
running, 4 backup folder unavailable, 5 interrupted, 6 still running (export gave up waiting).
Restore: 0 restored, 1 failed (nothing changed), 3 OpenWhispr is running, 4 not enough
space, 5 interrupted (the previous data was put back), 7 refused (damaged or newer backup,
wrong passphrase), 8 put back after a failed check.`;

const EXIT = { ok: 0, failed: 1, destination: 4 };

function formatBytes(n) {
  if (!Number.isFinite(n)) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatLocal(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Whether this runs as the packaged app's Node mode (the .cmd) rather than under Node. */
function isPackagedNodeMode({ env = process.env, versions = process.versions } = {}) {
  return Boolean(versions.electron && env.ELECTRON_RUN_AS_NODE);
}

/** How the app is started for `export`: the packaged exe, or the repository's Electron. */
function appLauncher({
  execPath = process.execPath,
  env = process.env,
  versions = process.versions,
} = {}) {
  if (isPackagedNodeMode({ env, versions })) return { command: execPath, prefix: [], dev: false };
  // Under Node in the repository: the electron package's main export is the binary's path.
  const root = path.resolve(__dirname, "..", "..");
  return { command: require("electron"), prefix: [root], dev: true };
}

function childEnv(env, dev) {
  const out = { ...env };
  delete out.ELECTRON_RUN_AS_NODE;
  // The development app keeps its settings under the Vite dev server's origin.
  if (dev && !out.NODE_ENV) out.NODE_ENV = "development";
  return out;
}

/**
 * The profile folder the app uses (main.js's channel rule): production keeps Electron's default,
 * named after package.json's "name" (open-whispr); other channels get OpenWhispr-<channel>.
 */
function backupUserData({ env = process.env, dev = false } = {}) {
  const appData = env.APPDATA || path.join(env.USERPROFILE || env.HOME || "", "AppData", "Roaming");
  const channel = String(
    env.OPENWHISPR_CHANNEL || (dev ? "development" : "production")
  ).toLowerCase();
  return path.join(appData, channel === "production" ? "open-whispr" : `OpenWhispr-${channel}`);
}

function savedDestination(userData) {
  try {
    const parsed = require("dotenv").parse(fs.readFileSync(path.join(userData, ".env")));
    return parsed.BACKUP_DESTINATION || null;
  } catch {
    return null;
  }
}

function describe(manifest, out) {
  const { memberCategory } = require("../helpers/backup/manifest");
  const counts = {};
  let bytes = 0;
  for (const m of manifest.members) {
    const category = memberCategory(m.path) ?? "other";
    counts[category] = (counts[category] ?? 0) + 1;
    bytes += m.bytes;
  }
  const included = Object.entries(manifest.categories)
    .filter(([, on]) => on)
    .map(([c]) => c);
  const app = [
    manifest.app?.version && `OpenWhispr ${manifest.app.version}`,
    manifest.app?.commit && `commit ${String(manifest.app.commit).slice(0, 9)}`,
  ]
    .filter(Boolean)
    .join(", ");
  out(
    `  Made      ${formatLocal(manifest.createdAt)} on ${manifest.source?.computer ?? "?"}${app ? ` (${app})` : ""}`
  );
  out(
    `  Contains  ${included.join(", ")} (${manifest.members.length} files, ${formatBytes(bytes)})`
  );
  const parts = [];
  const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const dictations = manifest.database?.rowCounts?.transcriptions;
  if (Number.isInteger(dictations)) parts.push(count(dictations, "dictation"));
  if (counts.recordings) parts.push(count(counts.recordings, "recording"));
  if (counts.logs) parts.push(count(counts.logs, "log file"));
  if (parts.length) out(`            ${parts.join(", ")}`);
  if (manifest.omissions?.length) {
    const grouped = {};
    for (const o of manifest.omissions) {
      const key = `${o.category}: ${o.reason}`;
      grouped[key] = (grouped[key] ?? 0) + 1;
    }
    const text = Object.entries(grouped)
      .map(([k, n]) => (n > 1 ? `${k} (${n})` : k))
      .join("; ");
    out(`  Left out  ${text}`);
  }
}

const problem = (error) => `${error.message}${error.code ? ` (${error.code})` : ""}`;

async function cmdVerify(args, { out, err }) {
  const file = args.find((a) => !a.startsWith("--"));
  if (!file) {
    err("verify needs a backup file: openwhispr-data verify <backup.zip>");
    return EXIT.failed;
  }
  const { verifyArchive } = require("../helpers/backup/verify");
  const resolved = path.resolve(file);
  try {
    const { manifest } = await verifyArchive(resolved);
    out(`OK  ${resolved}`);
    describe(manifest, out);
    return EXIT.ok;
  } catch (error) {
    err(`FAILED  ${resolved}`);
    err(`  ${problem(error)}`);
    return EXIT.failed;
  }
}

async function cmdList(args, { out, err, env, dev }) {
  const { readArchiveManifest, verifyArchive } = require("../helpers/backup/verify");
  const doVerify = args.includes("--verify");
  const folderArg = args.find((a) => !a.startsWith("--"));
  const folder = folderArg
    ? path.resolve(folderArg)
    : savedDestination(backupUserData({ env, dev }));
  if (!folder) {
    err("No backup folder: pass one, or choose it in OpenWhispr's Settings > Backups.");
    return EXIT.destination;
  }
  let names;
  try {
    names = fs.readdirSync(folder);
  } catch (error) {
    err(`Can't read ${folder}: ${error.code || error.message}`);
    return EXIT.destination;
  }
  const files = names
    .filter((n) => /^OpenWhispr-backup_.*\.zip$/i.test(n))
    .map((n) => {
      const file = path.join(folder, n);
      try {
        const st = fs.statSync(file);
        return st.isFile() ? { file, size: st.size, mtime: st.mtimeMs } : null;
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime);
  if (files.length === 0) {
    out(`No backups in ${folder}`);
    return EXIT.ok;
  }
  const plural = files.length === 1 ? "" : "s";
  out(
    `${files.length} backup${plural} in ${folder}${doVerify ? "" : " (not verified; add --verify)"}`
  );
  let bad = 0;
  for (const { file, size } of files) {
    try {
      const manifest = doVerify
        ? (await verifyArchive(file)).manifest
        : await readArchiveManifest(file);
      out(`${doVerify ? "OK " : "   "} ${path.basename(file)}  ${formatBytes(size)}`);
      describe(manifest, out);
    } catch (error) {
      bad++;
      out(`BAD ${path.basename(file)}  ${formatBytes(size)}`);
      out(`  ${problem(error)}`);
    }
  }
  return bad ? EXIT.failed : EXIT.ok;
}

/**
 * `schedule show | check | run`: the nightly task against the settings saved in the app.
 * check exits 0 when the task matches them (or there's none while the nightly is off), else 1.
 */
async function cmdSchedule(args, { out, err, env, dev, task, exePath }) {
  const {
    scheduleFromEnv,
    taskName,
    verifyTaskXml,
    taskOwner,
    nextSlotAfter,
  } = require("../helpers/backup/schedule");
  const sub = args[0];
  if (!["show", "check", "run"].includes(sub)) {
    err("Usage: openwhispr-data schedule show | check | run");
    return EXIT.failed;
  }
  const userData = backupUserData({ env, dev });
  let parsed = {};
  try {
    parsed = require("dotenv").parse(fs.readFileSync(path.join(userData, ".env")));
  } catch {}
  const { schedule } = scheduleFromEnv(parsed);
  const channel = String(env.OPENWHISPR_CHANNEL || (dev ? "development" : "production"));
  const t =
    task ??
    require("../helpers/backup/scheduleTask").createScheduleTask({ name: taskName(channel) });

  if (sub === "run") {
    try {
      await t.start();
    } catch (error) {
      err(`Couldn't start ${t.uri}: ${problem(error)}`);
      return EXIT.failed;
    }
    out(`Started ${t.uri}. Its result shows in Task Scheduler and in Settings > Backups.`);
    return EXIT.ok;
  }

  let q;
  try {
    q = await t.query();
  } catch (error) {
    err(`Couldn't read Task Scheduler: ${problem(error)}`);
    return EXIT.failed;
  }
  const problems = [];
  if (!schedule.enabled) {
    if (q.exists) problems.push("the task is registered but the nightly backup is off");
  } else if (!q.exists) {
    problems.push("the nightly backup is on but its task isn't registered");
  } else {
    const owner = taskOwner(q.xml ?? "")?.toLowerCase();
    if (owner !== String(q.sid).toLowerCase() && owner !== String(q.account).toLowerCase())
      problems.push("the task belongs to another Windows user");
    else
      problems.push(
        ...verifyTaskXml(q.xml, {
          sid: q.sid,
          account: q.account,
          command: exePath,
          schedule,
          uri: t.uri,
        })
      );
  }

  if (sub === "show") {
    out(`Nightly backup  ${schedule.enabled ? "on" : "off"}`);
    if (schedule.enabled) {
      const next = nextSlotAfter(new Date(), schedule.days, schedule.time);
      out(
        `  Days      ${schedule.days.join(", ")} at ${schedule.time}${next ? ` (next ${formatLocal(next.toISOString())})` : ""}`
      );
      out(`  Folder    ${schedule.destination || "(none)"}`);
      out(`  Includes  ${schedule.categories.join(", ")}`);
      out(
        `  Keep      ${schedule.keepDaily} daily, ${schedule.keepWeekly} weekly, ${schedule.keepMonthly} monthly${schedule.sizeCapGb ? `, at most ${schedule.sizeCapGb} GB` : ""}`
      );
    }
    out(`Task  ${t.uri}  ${q.exists ? (q.state ?? "registered") : "not registered"}`);
    if (q.exists) {
      out(
        `  Last run  ${q.lastRunTime ? `${formatLocal(q.lastRunTime)}, result ${q.lastTaskResult}` : "never"}`
      );
      out(`  Next run  ${q.nextRunTime ? formatLocal(q.nextRunTime) : "none"}`);
    }
  }
  if (problems.length) {
    out("Out of sync with the settings saved in OpenWhispr:");
    for (const p of problems) out(`  - ${p}`);
    out("Save the nightly backup in Settings > Backups to register it again.");
    return EXIT.failed;
  }
  if (sub === "check") out(`${t.uri}: in sync`);
  return EXIT.ok;
}

function cmdExport(args, { spawn, launcher, env, err }) {
  const { command, prefix, dev } = launcher;
  if (dev) {
    err(
      "(development: the repository's Electron on the development profile; settings are read from the Vite dev server, so they're left out unless `npm run dev` is running)"
    );
  }
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, [...prefix, "--backup", "export", ...args], {
        stdio: ["ignore", "inherit", "inherit"],
        env: childEnv(env, dev),
        windowsHide: true,
      });
    } catch (error) {
      err(`Couldn't start OpenWhispr: ${error.message}`);
      resolve(EXIT.failed);
      return;
    }
    child.on("error", (error) => {
      err(`Couldn't start OpenWhispr: ${error.message}`);
      resolve(EXIT.failed);
    });
    child.on("exit", (code) => resolve(Number.isInteger(code) ? code : EXIT.failed));
  });
}

/** Runs one command; resolves its exit code. Everything is injectable for tests. */
async function main(argv, deps = {}) {
  const out = deps.out ?? ((line) => process.stdout.write(`${line}\n`));
  const err = deps.err ?? ((line) => process.stderr.write(`${line}\n`));
  const env = deps.env ?? process.env;
  const [command, ...args] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    out(HELP);
    return command ? EXIT.ok : EXIT.failed;
  }
  switch (command) {
    case "export":
      return cmdExport(args, {
        spawn: deps.spawn ?? require("child_process").spawn,
        launcher: deps.launcher ?? appLauncher({ env }),
        env,
        err,
      });
    case "verify":
      return cmdVerify(args, { out, err });
    case "list":
      return cmdList(args, { out, err, env, dev: deps.dev ?? !isPackagedNodeMode({ env }) });
    case "schedule":
      return cmdSchedule(args, {
        out,
        err,
        env,
        dev: deps.dev ?? !isPackagedNodeMode({ env }),
        task: deps.task,
        exePath: deps.exePath ?? process.execPath,
      });
    case "restore": {
      const { cmdRestore, promptLineDefault } = require("./restoreCommand");
      return cmdRestore(args, {
        out,
        err,
        env,
        write: deps.write ?? ((text) => process.stdout.write(text)),
        tty: deps.tty ?? Boolean(process.stdout.isTTY),
        spawn: deps.spawn ?? require("child_process").spawn,
        launcher: deps.launcher ?? appLauncher({ env }),
        childEnv,
        sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
        promptLine: deps.promptLine ?? promptLineDefault,
        readStdin: deps.readStdin ?? (() => fs.readFileSync(0, "utf8")),
      });
    }
    default:
      err(`Unknown command "${command}".\n\n${HELP}`);
      return EXIT.failed;
  }
}

module.exports = { main, appLauncher, childEnv, backupUserData, isPackagedNodeMode, HELP };

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`${error?.stack ?? error}\n`);
      process.exitCode = 1;
    }
  );
}
