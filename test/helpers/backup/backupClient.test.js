const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  parseBackupArgs,
  runBackupClient,
  CLAIM_TIMEOUT_MS,
} = require("../../../src/helpers/backup/backupClient");
const { createBackupJobs, EXIT } = require("../../../src/helpers/backup/jobs");
const { createInventory } = require("../../../src/helpers/backup/inventory");

const argv = (...args) => ["OpenWhispr.exe", "--backup", ...args];

test("parseBackupArgs reads the options and refuses what a request can't carry", () => {
  assert.equal(parseBackupArgs(["OpenWhispr.exe", "--hidden"]), null);
  const plain = parseBackupArgs(argv("export", "--to", "D:\\b"));
  assert.equal(plain.mode, "export");
  assert.equal(plain.to, "D:\\b");
  assert.deepEqual(plain.include, ["history", "recordings", "settings", "logs"]);
  assert.deepEqual(parseBackupArgs(argv("scheduled", "--include", "history, settings")).include, [
    "history",
    "settings",
  ]);
  assert.equal(parseBackupArgs(argv("export", "--max-wait-sec", "30")).maxWaitSec, 30);
  assert.match(parseBackupArgs(argv("restore")).error, /usage/);
  assert.match(parseBackupArgs(argv("export", "--include", "history,keys")).error, /passphrase/);
  assert.match(parseBackupArgs(argv("export", "--include", "recordings")).error, /needs history/);
  assert.match(parseBackupArgs(argv("export", "--include", "music")).error, /--include takes/);
  assert.match(parseBackupArgs(argv("export", "--job", "../x")).error, /bad --job/);
  assert.match(parseBackupArgs(argv("export", "--max-wait-sec", "0")).error, /max-wait/);
});

// A fake clock the client's sleeps advance; `owner` runs on every sleep, playing the app.
function harness(t, { lock = true, owner = () => {}, env = null, alive = () => true } = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "ow-backup-client-"));
  t.after(() =>
    fs.promises.rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  );
  if (env) fs.writeFileSync(path.join(userData, ".env"), env);
  let clock = Date.parse("2026-12-14T10:00:00Z");
  const now = () => clock;
  const jobs = createBackupJobs({
    root: path.join(userData, "backups"),
    now,
    isProcessAlive: alive,
  });
  const state = { lockData: null, released: false, sessions: 0, out: [], err: [], jobs, userData };
  const app = {
    requestSingleInstanceLock(data) {
      state.lockData = data;
      return lock;
    },
    releaseSingleInstanceLock() {
      state.released = true;
    },
  };
  const touch = (file) => {
    const at = new Date(clock);
    fs.utimesSync(file, at, at);
  };
  state.run = (opts, extra = {}) =>
    runBackupClient({
      app,
      opts,
      userData,
      startSession: () => {
        state.sessions++;
      },
      out: (line) => state.out.push(line),
      err: (line) => state.err.push(line),
      now,
      sleep: async (ms) => {
        clock += ms;
        const [id] = jobs.pendingRequestIds();
        owner({ id, jobs, clock, touch });
      },
      isProcessAlive: alive,
      ...extra,
    });
  return state;
}

const claimAs = (jobs, id, touch) => {
  jobs.claim(id, { pid: 4242, startedAt: 1 });
  touch(path.join(jobs.dirs.claims, `${id}.json`));
  touch(path.join(jobs.dirs.progress, `${id}.json`));
};

test("with no app running it starts a backup-only launch and returns the receipt's code", async (t) => {
  let step = 0;
  const h = harness(t, {
    lock: true,
    owner: ({ id, jobs, touch }) => {
      step++;
      if (step === 2) claimAs(jobs, id, touch);
      if (step === 4) {
        jobs.writeProgress(id, { phase: "recordings", done: 5, total: 10 });
        touch(path.join(jobs.dirs.progress, `${id}.json`));
      }
      if (step === 5)
        jobs.writeReceipt(id, {
          outcome: "complete",
          exitCode: EXIT.complete,
          archive: "x.zip",
          size: 2_500_000,
          members: 12,
        });
    },
  });
  const dest = path.join(h.userData, "dest");
  const code = await h.run(parseBackupArgs(argv("export", "--to", dest)));
  assert.equal(code, EXIT.complete);
  assert.equal(h.sessions, 1);
  assert.equal(h.released, true);
  assert.match(h.lockData.backupJob, /^job_/);
  assert.ok(h.out.some((l) => l.startsWith("Starting OpenWhispr")));
  assert.ok(h.out.includes("recordings 50%"));
  assert.match(h.out.at(-1), /Backup complete: x\.zip \(2\.5 MB, 12 files\)/);
});

test("with the app running it nudges it and never starts another", async (t) => {
  const h = harness(t, {
    lock: false,
    owner: ({ id, jobs }) => {
      if (id) jobs.writeReceipt(id, { outcome: "busy", exitCode: EXIT.busy });
    },
  });
  // The busy receipt names the request it answers; the request is pending until then.
  const code = await h.run(parseBackupArgs(argv("export", "--to", path.join(h.userData, "d"))));
  assert.equal(code, EXIT.busy);
  assert.equal(h.sessions, 0);
  assert.equal(h.released, false);
  assert.match(h.err.at(-1), /Another backup is running/);
});

test("the request's fields come from the arguments, the folder from .env when --to is absent", async (t) => {
  const dest = path.join(os.tmpdir(), "ow-env-dest");
  let seen = null;
  const h = harness(t, {
    env: `BACKUP_DESTINATION=${dest}\n`,
    owner: ({ id, jobs }) => {
      if (!id) return;
      seen = jobs.readRequest(id);
      jobs.writeReceipt(id, {
        outcome: "complete",
        exitCode: 0,
        archive: "a.zip",
        size: 1,
        members: 1,
      });
    },
  });
  assert.equal(await h.run(parseBackupArgs(argv("export", "--include", "history,settings"))), 0);
  assert.equal(seen.destination, dest);
  assert.equal(seen.trigger, "cli");
  assert.equal(seen.setId, "manual");
  assert.deepEqual(seen.categories, {
    history: true,
    recordings: false,
    settings: true,
    logs: false,
    keys: false,
  });
});

test("no folder anywhere is a destination error before anything is written", async (t) => {
  const h = harness(t);
  assert.equal(await h.run(parseBackupArgs(argv("export"))), EXIT.destination);
  assert.equal(h.lockData, null);
  assert.equal(h.sessions, 0);
});

test("argument errors fail without touching the lock", async (t) => {
  const h = harness(t);
  assert.equal(await h.run(parseBackupArgs(argv("export", "--include", "keys"))), EXIT.failed);
  assert.equal(h.lockData, null);
});

test("nobody claiming the request within two minutes fails", async (t) => {
  const h = harness(t);
  const code = await h.run(parseBackupArgs(argv("export", "--to", path.join(h.userData, "d"))));
  assert.equal(code, EXIT.failed);
  assert.match(h.err.at(-1), /within 2 minutes/);
  assert.ok(CLAIM_TIMEOUT_MS === 120_000);
});

test("an owner that dies after claiming is reported as interrupted", async (t) => {
  let alive = true;
  let step = 0;
  const h = harness(t, {
    alive: () => alive,
    owner: ({ id, jobs, touch }) => {
      step++;
      if (step === 1) claimAs(jobs, id, touch);
      if (step === 3) alive = false;
    },
  });
  assert.equal(
    await h.run(parseBackupArgs(argv("export", "--to", path.join(h.userData, "d")))),
    EXIT.interrupted
  );
  assert.match(h.err.at(-1), /stopped before the backup finished/);
});

test("a stale heartbeat counts as a dead owner", async (t) => {
  let step = 0;
  const h = harness(t, {
    owner: ({ id, jobs, touch }) => {
      step++;
      if (step === 1) claimAs(jobs, id, touch);
    },
  });
  assert.equal(
    await h.run(parseBackupArgs(argv("export", "--to", path.join(h.userData, "d")))),
    EXIT.interrupted
  );
  assert.ok(step >= 30 && step <= 32, `stale after ${step} s`);
});

test("--max-wait-sec gives up waiting with 'still running' while the owner works", async (t) => {
  const h = harness(t, {
    owner: ({ id, jobs, touch }) => {
      if (!jobs.readClaim(id)) claimAs(jobs, id, touch);
      jobs.writeProgress(id, { phase: "history" });
      touch(path.join(jobs.dirs.progress, `${id}.json`));
    },
  });
  const code = await h.run(
    parseBackupArgs(argv("export", "--to", path.join(h.userData, "d"), "--max-wait-sec", "5"))
  );
  assert.equal(code, EXIT.stillRunning);
  assert.match(h.out.at(-1), /Still running/);
});

test("a launch that can't start fails at once", async (t) => {
  const h = harness(t);
  const code = await h.run(parseBackupArgs(argv("export", "--to", path.join(h.userData, "d"))), {
    startSession: () => {
      throw new Error("spawn EACCES");
    },
  });
  assert.equal(code, EXIT.failed);
  assert.match(h.err.at(-1), /spawn EACCES/);
});

// The nightly task's runs. The harness clock is 2026-12-14T10:00Z; the schedule runs every day an
// hour before that in local time, so its last slot was an hour ago whatever the zone.
const SET = "nightly-0123456789abcdef0123456789abcdef";
const NOW = Date.parse("2026-12-14T10:00:00Z");
const SLOT = NOW - 3600_000;
const slotTime = () => {
  const d = new Date(SLOT);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const nightlyEnv = (dest, over = "") =>
  [
    "BACKUP_SCHEDULE_ENABLED=true",
    "BACKUP_SCHEDULE_DAYS=sun,mon,tue,wed,thu,fri,sat",
    `BACKUP_SCHEDULE_TIME=${slotTime()}`,
    `BACKUP_SCHEDULE_DESTINATION=${dest}`,
    "BACKUP_SCHEDULE_CATEGORIES=history,recordings",
    "BACKUP_SCHEDULE_REVISED_AT=2026-01-01T00:00:00.000Z",
    `BACKUP_SET_ID=${SET}`,
    over,
  ].join("\n");

test("scheduled: off, or no slot yet, exits 0 without asking the app for anything", async (t) => {
  const h = harness(t, { env: "BACKUP_SCHEDULE_ENABLED=false\n" });
  assert.equal(await h.run(parseBackupArgs(argv("scheduled", "--job", "auto"))), EXIT.complete);
  assert.equal(h.lockData, null);
  assert.equal(h.sessions, 0);
  assert.deepEqual(h.jobs.pendingRequestIds(), []);
});

test("scheduled: a due slot becomes a request from .env, and its outcome is the slot's attempt", async (t) => {
  const userDest = fs.mkdtempSync(path.join(os.tmpdir(), "ow-backup-dest-"));
  t.after(() => fs.promises.rm(userDest, { recursive: true, force: true }));
  let seen = null;
  const h = harness(t, {
    lock: false,
    env: nightlyEnv(userDest),
    owner: ({ id, jobs }) => {
      if (!id) return;
      seen = jobs.readRequest(id);
      jobs.writeReceipt(id, { outcome: "complete", exitCode: EXIT.complete, archive: "n.zip", size: 1, members: 1 });
    },
  });
  assert.equal(await h.run(parseBackupArgs(argv("scheduled", "--job", "auto", "--max-wait-sec", "6600"))), EXIT.complete);
  assert.equal(seen.trigger, "scheduled");
  assert.equal(seen.setId, SET);
  assert.equal(seen.destination, userDest);
  assert.deepEqual(seen.categories, { history: true, recordings: true, settings: false, logs: false, keys: false });
  const [attempt] = createInventory({ root: path.join(h.userData, "backups") }).attempts();
  assert.equal(attempt.exitCode, 0);
  assert.equal(attempt.slot, new Date(SLOT).toISOString());
});

test("scheduled: an unplugged folder exits 4 at once and is retried at the next trigger", async (t) => {
  const h = harness(t, { env: nightlyEnv("Z:\\not-plugged-in") });
  assert.equal(await h.run(parseBackupArgs(argv("scheduled"))), EXIT.destination);
  assert.equal(h.lockData, null);
  assert.equal(h.sessions, 0);
  const inv = createInventory({ root: path.join(h.userData, "backups") });
  assert.equal(inv.attempts()[0].exitCode, EXIT.destination);
  // Not backed off: the next trigger checks the folder again.
  assert.equal(await h.run(parseBackupArgs(argv("scheduled"))), EXIT.destination);
  assert.equal(inv.attempts().length, 2);
});

test("scheduled: a covered slot, or a failure less than an hour ago, exits 0 doing nothing", async (t) => {
  const userDest = fs.mkdtempSync(path.join(os.tmpdir(), "ow-backup-dest-"));
  t.after(() => fs.promises.rm(userDest, { recursive: true, force: true }));
  const h = harness(t, { env: nightlyEnv(userDest) });
  const inv = createInventory({ root: path.join(h.userData, "backups") });
  inv.recordAttempt({ setId: SET, slot: new Date(SLOT).toISOString(), at: new Date(NOW - 600_000).toISOString(), exitCode: 1 });
  assert.equal(await h.run(parseBackupArgs(argv("scheduled"))), EXIT.complete);
  assert.match(h.out.at(-1), /less than an hour ago/);

  inv.recordPublication({
    jobId: "job_x_00000001",
    setId: SET,
    destination: userDest,
    file: "n.zip",
    size: 1,
    snapshotAt: new Date(SLOT + 60_000).toISOString(),
    categories: ["history", "recordings", "settings"],
  });
  assert.equal(await h.run(parseBackupArgs(argv("scheduled"))), EXIT.complete);
  assert.match(h.out.at(-1), /Already backed up/);
  assert.equal(h.sessions, 0);
  assert.equal(h.lockData, null);
});
