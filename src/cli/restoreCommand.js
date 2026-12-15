// `openwhispr-data restore`: what you run on a new (or the same) computer to put a backup back.
//
// Everything before the first change happens here, in the CLI: read the backup's manifest, show
// what it holds, ask for the keys' passphrase (and check it against the backup right away), ask
// to confirm. Then OpenWhispr itself does the work (`OpenWhispr.exe --restore-session …`,
// src/helpers/backup/restoreLaunch.js): only it can hold the profile's lock, write its settings
// and encrypt keys for this computer. The CLI draws its progress file and exits with its
// receipt's code. The passphrase reaches it only through a pipe.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const EXIT = {
  OK: 0,
  FAILED: 1,
  RUNNING: 3,
  NO_SPACE: 4,
  INTERRUPTED: 5,
  REFUSED: 7,
  ROLLED_BACK: 8,
};

const PHASE_LABELS = {
  restore: {
    check: "Check and unpack",
    database: "Prepare History",
    prepare: "Prepare settings and keys",
    replace: "Replace data",
    settings: "Apply settings",
    verify: "Check in a fresh start",
  },
  undo: {
    replace: "Put the previous data back",
    settings: "Put the previous settings back",
    verify: "Check in a fresh start",
  },
};

function formatBytes(n) {
  if (!Number.isFinite(n)) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  return `${n.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function formatLocal(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function parseRestoreArgs(args) {
  const opts = { include: null, dryRun: false, yes: false, passphraseStdin: false, start: true };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--include")
      opts.include = String(args[++i] ?? "")
        .split(",")
        .filter(Boolean);
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--yes" || a === "-y") opts.yes = true;
    else if (a === "--passphrase-stdin") opts.passphraseStdin = true;
    else if (a === "--no-start") opts.start = false;
    else if (a === "--undo") opts.undo = true;
    else if (a === "--status") opts.status = true;
    else if (a.startsWith("--")) return { error: `unknown option ${a}` };
    else if (!opts.zip) opts.zip = a;
    else return { error: `unexpected argument ${a}` };
  }
  if (!opts.undo && !opts.status && !opts.zip)
    return { error: "restore needs a backup file: openwhispr-data restore <backup.zip>" };
  return opts;
}

/** A progress bar line: `[████████░░░░░░░░░░░░]  41%`. */
function bar(fraction, width = 20) {
  const f = Math.min(1, Math.max(0, fraction));
  const full = Math.round(f * width);
  return `[${"█".repeat(full)}${"░".repeat(width - full)}] ${String(Math.floor(f * 100)).padStart(3)}%`;
}

/**
 * Draws progress.json. On a console it rewrites the running phase's line in place and leaves a
 * ✓ line per finished phase; otherwise it prints a line per phase and every 5 s.
 */
function createRenderer({ write, tty, kind, now = Date.now }) {
  const labels = PHASE_LABELS[kind];
  const printed = new Set();
  let started = new Set();
  let lastPlain = 0;
  let onLine = false;
  const rate = new Map();

  function clearLine() {
    if (tty && onLine) write("\r\x1b[2K");
    onLine = false;
  }

  function detail(p) {
    if (p.unit === "bytes" && Number.isFinite(p.total) && p.total > 0) {
      const r = rate.get(p.id);
      const t = now();
      if (!r) rate.set(p.id, { t0: t, d0: p.done });
      const sample = rate.get(p.id);
      const secs = (t - sample.t0) / 1000;
      const speed = secs > 1 ? (p.done - sample.d0) / secs : 0;
      const left = speed > 0 ? formatDuration(((p.total - p.done) / speed) * 1000) : "";
      return `${formatBytes(p.done)} / ${formatBytes(p.total)}${speed ? ` · ${formatBytes(speed)}/s` : ""}${left ? ` · ${left} left` : ""}`;
    }
    if (Number.isFinite(p.total) && p.total > 0)
      return `${p.done} / ${p.total} ${p.unit ?? ""}`.trim();
    return "";
  }

  function finished(p) {
    const parts = [];
    if (Number.isFinite(p.files)) parts.push(`${p.files.toLocaleString("en-US")} files`);
    if (Number.isFinite(p.bytes)) parts.push(formatBytes(p.bytes));
    if (Number.isFinite(p.dictations))
      parts.push(`${p.dictations.toLocaleString("en-US")} dictations`);
    if (p.startedAt && p.endedAt)
      parts.push(formatDuration(Date.parse(p.endedAt) - Date.parse(p.startedAt)));
    return parts.join(" · ");
  }

  return {
    draw(progress) {
      if (!progress?.phases) return;
      for (const p of progress.phases) {
        const label = (labels[p.id] ?? p.id).padEnd(32);
        if ((p.state === "done" || p.state === "failed") && !printed.has(p.id)) {
          printed.add(p.id);
          clearLine();
          write(
            `  ${p.state === "done" ? "✓" : "✗"} ${label}${p.state === "done" ? finished(p) : "failed"}\n`
          );
        } else if (p.state === "running") {
          const frac = Number.isFinite(p.total) && p.total > 0 ? p.done / p.total : null;
          if (tty) {
            clearLine();
            write(`  ▸ ${label}${frac !== null ? `${bar(frac)}  ${detail(p)}` : "…"}`);
            onLine = true;
          } else if (!started.has(p.id) || now() - lastPlain >= 5000) {
            started.add(p.id);
            lastPlain = now();
            write(
              `  ▸ ${label}${frac !== null ? `${Math.floor(frac * 100)}%  ${detail(p)}` : ""}\n`
            );
          }
        }
      }
    },
    end() {
      clearLine();
    },
  };
}

/** One line from the console through PowerShell (Node mode can't read the console itself). */
function promptLine(spawnSync, prompt, { secure = false } = {}) {
  const read = secure
    ? `$s = Read-Host -AsSecureString ${JSON.stringify(prompt)}; $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }`
    : `[Console]::Out.Write((Read-Host ${JSON.stringify(prompt)}))`;
  const r = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ${read}`,
    ],
    { stdio: ["inherit", "pipe", "inherit"], windowsHide: false }
  );
  if (r.status !== 0 || !r.stdout) return null;
  return r.stdout.toString("utf8");
}

/** Custom endpoint hosts a backup would set (the preview lists them: they receive your keys). */
function endpointHosts(settings) {
  const hosts = new Set();
  const visit = (value) => {
    if (typeof value !== "string" || value.length > 4096) return;
    for (const m of value.matchAll(/https?:\/\/[^\s"'<>]+/gi)) {
      try {
        const u = new URL(m[0]);
        if (!/(^|\.)openwhispr\.com$/i.test(u.hostname)) hosts.add(u.host);
      } catch {
        // Not a URL after all.
      }
    }
  };
  for (const v of Object.values(settings?.localStorage ?? {})) visit(v);
  for (const v of Object.values(settings?.env ?? {})) visit(v);
  return [...hosts].sort();
}

async function readMember(zip, name, maxBytes) {
  const { ZipReader } = require("../helpers/backup/zip64");
  const reader = ZipReader.open(zip);
  try {
    const entry = reader.get(name);
    return entry ? await reader.read(entry, { maxBytes }) : null;
  } finally {
    reader.close();
  }
}

function isAlive(pid) {
  if (!Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Starts the session and draws its progress until its receipt appears. Resolves the receipt. */
async function runSession({ deps, sessionArgs, out, stdinText, kind }) {
  const { spawn, launcher, env, write, tty, sleep } = deps;
  const { childEnv } = deps;
  fs.mkdirSync(out, { recursive: true });
  const receiptFile = path.join(out, "receipt.json");
  const progressFile = path.join(out, "progress.json");
  let child;
  let exited = null;
  try {
    child = spawn(
      launcher.command,
      [...launcher.prefix, "--restore-session", ...sessionArgs, "--out", out],
      {
        stdio: [stdinText != null ? "pipe" : "ignore", "ignore", "ignore"],
        env: childEnv(env, launcher.dev),
        windowsHide: true,
        // The restore must finish even if this window closes.
        detached: true,
      }
    );
  } catch (error) {
    return {
      code: EXIT.FAILED,
      outcome: "failed",
      message: `couldn't start OpenWhispr: ${error.message}`,
    };
  }
  child.on("error", (error) => (exited = { error }));
  child.on("exit", (code) => (exited = { code }));
  if (stdinText != null) child.stdin.end(stdinText, "utf8");

  const renderer = createRenderer({ write, tty, kind });
  let lostSince = null;
  for (;;) {
    await sleep(200);
    const receipt = readJson(receiptFile);
    const progress = readJson(progressFile);
    renderer.draw(progress);
    if (receipt) {
      renderer.end();
      return receipt;
    }
    if (exited?.error) {
      renderer.end();
      return {
        code: EXIT.FAILED,
        outcome: "failed",
        message: `couldn't start OpenWhispr: ${exited.error.message}`,
      };
    }
    // Who's working: the process in progress.json (the apply process hands over to a fresh one).
    const alive = (progress && isAlive(progress.pid)) || (exited === null && child.pid);
    if (alive) lostSince = null;
    else {
      lostSince ??= Date.now();
      const grace = progress?.handoff ? 90_000 : 10_000;
      if (Date.now() - lostSince > grace) {
        renderer.end();
        return {
          code: EXIT.FAILED,
          outcome: "failed",
          message: `OpenWhispr stopped without finishing${exited && Number.isInteger(exited.code) ? ` (exit code ${exited.code})` : ""}. Start OpenWhispr: it finishes or undoes an interrupted restore by itself.`,
        };
      }
    }
  }
}

function printSummary(manifest, categories, { out, settings }) {
  const { availableCategories } = require("../helpers/backup/restorePlan");
  const available = availableCategories(manifest);
  const dictations = manifest.database?.rowCounts?.transcriptions;
  const recordings = manifest.members.filter((m) => m.path.startsWith("recordings/"));
  const recBytes = recordings.reduce((s, m) => s + m.bytes, 0);
  const skills = new Set(
    manifest.members
      .filter((m) => m.path.startsWith("settings/skills/"))
      .map((m) => m.path.split("/")[2])
  );
  const line = (on, what) => out(`    ${on ? "✓" : "–"} ${what}`);
  out(
    `  Made      ${formatLocal(manifest.createdAt)} on ${manifest.source.computer} (OpenWhispr ${manifest.app.version})`
  );
  out("  Restores");
  if (available.history) {
    line(
      categories.history,
      `History & notes${Number.isInteger(dictations) ? `: ${dictations.toLocaleString("en-US")} dictations` : ""}`
    );
  }
  if (available.recordings)
    line(
      categories.recordings,
      `Recordings: ${recordings.length.toLocaleString("en-US")} (${formatBytes(recBytes)})`
    );
  else if (categories.history)
    out("    – Recordings: not in this backup (restored dictations have no audio)");
  if (available.settings) {
    line(
      categories.settings,
      `Settings${skills.size && categories.history && categories.settings ? ` and ${skills.size} skill${skills.size === 1 ? "" : "s"} (${[...skills].join(", ")})` : ""}`
    );
  } else if (manifest.categories.settings)
    out("    – Settings: weren't captured in this backup; this computer's settings stay");
  if (available.keys) line(categories.keys, `API keys & sign-ins (${manifest.keys.count})`);
  out("    – Logs, local models, the search index: not restored (the index rebuilds itself)");
  const hosts = categories.settings ? endpointHosts(settings) : [];
  if (hosts.length) out(`  Endpoints the restored settings use: ${hosts.join(", ")}`);
}

async function cmdRestore(args, deps) {
  const { out, err } = deps;
  const opts = parseRestoreArgs(args);
  if (opts.error) {
    err(opts.error);
    return EXIT.FAILED;
  }
  const out_ = path.join(
    os.tmpdir(),
    `openwhispr-restore-${crypto.randomBytes(6).toString("hex")}`
  );
  const newJob = () => `r${crypto.randomBytes(8).toString("hex")}`;

  if (opts.status) {
    const r = await runSession({ deps, sessionArgs: ["--status"], out: out_, kind: "restore" });
    if (r.outcome !== "status") {
      err(r.message ?? "couldn't read the restore state");
      return r.code ?? EXIT.FAILED;
    }
    if (r.pending)
      out(
        `An interrupted ${r.pending.kind} is waiting (${r.pending.phase}); starting OpenWhispr finishes it.`
      );
    if (!r.state) out("No restore on this computer.");
    else {
      out(
        `Restored ${formatLocal(r.state.restoredAt)} from the backup of ${formatLocal(r.state.from?.createdAt)} (${r.state.from?.computer}).`
      );
      out(
        Date.parse(r.state.undoUntil) > Date.now()
          ? `Undo is possible until ${formatLocal(r.state.undoUntil)}: openwhispr-data restore --undo`
          : "The Undo window has passed."
      );
    }
    return EXIT.OK;
  }

  if (opts.undo) {
    if (!opts.yes) {
      if (!deps.tty) {
        err("Undo needs --yes when it isn't run from a console.");
        return EXIT.FAILED;
      }
      out(
        "Undo puts back the data this computer had before the restore. What's here now, including"
      );
      out(
        "anything dictated since the restore, is moved aside (kept 7 days in restore-originals)."
      );
      const answer = deps.promptLine("Undo the restore? Type yes to continue");
      if (!/^\s*y(es)?\s*$/i.test(answer ?? "")) {
        out("Nothing changed.");
        return EXIT.FAILED;
      }
    }
    const job = newJob();
    const sessionArgs = ["--undo", "--job", job];
    if (!opts.start) sessionArgs.push("--no-start");
    out("Undoing the restore");
    const r = await runSession({ deps, sessionArgs, out: out_, kind: "undo" });
    out(r.code === EXIT.OK ? "Done: the previous data is back." : `Not undone: ${r.message}`);
    if (r.log) out(`Log: ${r.log}`);
    return r.code ?? EXIT.FAILED;
  }

  const zip = path.resolve(opts.zip);
  const { readArchiveManifest, verifyArchive } = require("../helpers/backup/verify");
  const { resolveCategories } = require("../helpers/backup/restorePlan");
  let manifest;
  let digest;
  try {
    ({ manifest, digest } = await readArchiveManifest(zip, { withDigest: true }));
  } catch (error) {
    err(`Can't restore ${zip}: ${error.message}`);
    return EXIT.REFUSED;
  }
  const resolved = resolveCategories(manifest, opts.include);
  if (resolved.error) {
    err(`Can't restore: ${resolved.error}`);
    return EXIT.REFUSED;
  }
  const { categories } = resolved;
  let settings = null;
  if (categories.settings) {
    try {
      settings = JSON.parse(
        (await readMember(zip, "settings/settings.json", 8 * 1024 * 1024)).toString("utf8")
      );
    } catch {
      settings = null;
    }
  }
  out(`Backup ${path.basename(zip)}`);
  printSummary(manifest, categories, { out, settings });

  if (opts.dryRun) {
    out("Checking every file (nothing is changed)…");
    const renderer = createRenderer({ write: deps.write, tty: deps.tty, kind: "restore" });
    try {
      const started = new Date().toISOString();
      await verifyArchive(zip, {
        onProgress: ({ done, total }) =>
          renderer.draw({
            phases: [{ id: "check", state: "running", done, total, unit: "bytes" }],
          }),
      });
      renderer.draw({
        phases: [
          {
            id: "check",
            state: "done",
            files: manifest.members.length,
            startedAt: started,
            endedAt: new Date().toISOString(),
          },
        ],
      });
      renderer.end();
      out("The backup is complete and can be restored.");
      return EXIT.OK;
    } catch (error) {
      renderer.end();
      err(`The backup can't be restored: ${error.message}`);
      return EXIT.REFUSED;
    }
  }

  let passphrase = null;
  if (categories.keys) {
    const { openKeys } = require("../helpers/backup/keysBundle");
    const sealed = await readMember(zip, "keys/keys.enc", 1024 * 1024);
    const tryPass = async (p) => {
      try {
        await openKeys(sealed, p);
        return true;
      } catch {
        return false;
      }
    };
    if (opts.passphraseStdin) {
      const text = deps.readStdin().replace(/\r?\n$/, "");
      if (!(await tryPass(text))) {
        err("Wrong passphrase for this backup's keys. Nothing changed.");
        return EXIT.REFUSED;
      }
      passphrase = text;
    } else if (!deps.tty) {
      err(
        "This backup has API keys: pass the passphrase with --passphrase-stdin, or leave keys out with --include."
      );
      return EXIT.FAILED;
    } else {
      for (let attempt = 1; attempt <= 3 && passphrase === null; attempt++) {
        const p = deps.promptLine("Passphrase for the API keys", { secure: true });
        if (p === null) break;
        if (await tryPass(p)) passphrase = p;
        else err(attempt < 3 ? "Wrong passphrase, try again." : "Wrong passphrase.");
      }
      if (passphrase === null) {
        err("Nothing changed. To restore without the keys: --include history,recordings,settings");
        return EXIT.REFUSED;
      }
    }
  }

  if (!opts.yes) {
    if (!deps.tty) {
      err("Restore needs --yes when it isn't run from a console.");
      return EXIT.FAILED;
    }
    out("");
    out(
      "This replaces OpenWhispr's data on this computer with the backup's. What's here now is kept"
    );
    out(
      "as it is for 7 days, and openwhispr-data restore --undo puts it back. Quit OpenWhispr first."
    );
    const answer = deps.promptLine("Restore now? Type yes to continue");
    if (!/^\s*y(es)?\s*$/i.test(answer ?? "")) {
      out("Nothing changed.");
      return EXIT.FAILED;
    }
  }

  const job = newJob();
  const sessionArgs = [
    "--job",
    job,
    "--manifest-sha256",
    digest,
    "--include",
    Object.keys(categories)
      .filter((c) => categories[c])
      .join(","),
  ];
  if (passphrase !== null) sessionArgs.push("--keys");
  if (!opts.start) sessionArgs.push("--no-start");
  sessionArgs.push(zip);
  out("");
  out(`Restoring ${path.basename(zip)}`);
  const r = await runSession({
    deps,
    sessionArgs,
    out: out_,
    stdinText: passphrase,
    kind: "restore",
  });
  out("");
  if (r.code === EXIT.OK) {
    const c = r.counts ?? {};
    const parts = [];
    if (Number.isInteger(c.dictations))
      parts.push(`${c.dictations.toLocaleString("en-US")} dictations`);
    if (c.recordings) parts.push(`${c.recordings.toLocaleString("en-US")} recordings`);
    if (c.settings) parts.push("settings");
    if (c.keys) parts.push(`${c.keys} API keys & sign-ins`);
    out(`Restored${parts.length ? `: ${parts.join(", ")}` : ""}.`);
    out(
      "Reconnect calendars and connectors in Integrations. Undo within 7 days: openwhispr-data restore --undo"
    );
  } else {
    out(`Not restored: ${r.message}`);
  }
  if (r.log) out(`Log: ${r.log}`);
  return r.code ?? EXIT.FAILED;
}

const promptLineDefault = (prompt, options) =>
  promptLine(require("child_process").spawnSync, prompt, options);

module.exports = {
  cmdRestore,
  parseRestoreArgs,
  createRenderer,
  endpointHosts,
  promptLine,
  promptLineDefault,
  bar,
  PHASE_LABELS,
};
