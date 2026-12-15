const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { installSettingsDom, settle } = require("../lib/settingsDomHarness");

// Settings › Data › Backups (settings/BackupsPage.tsx) in happy-dom with a stubbed preload
// standing in for main: the last backup and recent runs, Back up now (categories with Storage's
// sizes, Recordings following History, the keys passphrase, the folder and its same-drive
// warning, Create backup, progress from the broadcast, the result), Verify and the command line.

const MB = 1024 * 1024;
const P = "%USERPROFILE%\\AppData\\Roaming\\OpenWhispr";
const item = (id, bytes, files = 1) => ({
  id,
  path: `${P}\\${id}`,
  paths: [`${P}\\${id}`],
  target: "folder",
  exists: true,
  bytes,
  files,
  parts: [],
  clearable: false,
});
const INVENTORY = {
  measuredAt: "2026-12-14T10:00:00.000Z",
  cached: false,
  totalBytes: 0,
  items: [
    item("database", 21 * MB),
    item("settings", 0.1 * MB),
    item("recordings", 1800 * MB, 5180),
    item("logs", 47 * MB, 34),
    item("secrets", 0.01 * MB),
    item("models", 753 * MB),
  ],
  database: { counts: { dictations: 8651 } },
  recordingPace: null,
};

const ARCHIVE = "E:\\Backups\\openwhispr\\OpenWhispr-backup_PC_2026-12-14_020000_abcd.zip";
let state;
let startResult;
let verifyResult;
const progressListeners = [];
const finishedListeners = [];
let dom;
let vite;
const cleanups = [];

function baseState(overrides = {}) {
  return {
    running: null,
    receipts: [],
    destination: "E:\\Backups\\openwhispr",
    dataRoot: "C:\\",
    cliPath: "C:\\Program Files\\OpenWhispr\\resources\\bin\\openwhispr-data.cmd",
    ...overrides,
  };
}

test.before(async () => {
  dom = await installSettingsDom({
    api: {
      getStorageInventory: async () => INVENTORY,
      backupGetState: async () => state,
      backupStart: async () => startResult,
      backupChooseDestination: async () => ({ success: true, destination: "F:\\Copies" }),
      backupVerify: async () => verifyResult,
      backupShowInFolder: async () => ({ success: true }),
      writeClipboard: async () => ({ success: true }),
      onBackupProgress: (cb) => {
        progressListeners.push(cb);
        return () => progressListeners.splice(progressListeners.indexOf(cb), 1);
      },
      onBackupFinished: (cb) => {
        finishedListeners.push(cb);
        return () => finishedListeners.splice(finishedListeners.indexOf(cb), 1);
      },
    },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vite = await createRendererServer(
    { after: (fn) => cleanups.push(fn) },
    { resolveAlias: { "@": path.resolve(__dirname, "../../src") } }
  );
  await vite.ssrLoadModule("/i18n.ts");
});

test.after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  await dom.close();
});

const calls = (name) => dom.calls.filter(([called]) => called === name);

async function mount(t) {
  const React = require("react");
  const { createRoot } = require("react-dom/client");
  const { default: BackupsPage } = await vite.ssrLoadModule("/components/settings/BackupsPage.tsx");
  const doc = dom.window.document;
  const host = doc.createElement("div");
  doc.body.appendChild(host);
  const root = createRoot(host);
  t.after(async () => {
    await React.act(async () => root.unmount());
    host.remove();
  });
  await React.act(async () => {
    root.render(React.createElement(BackupsPage, { showing: true }));
    await settle();
  });
  await React.act(async () => settle());
  const act = (fn) =>
    React.act(async () => {
      await fn();
      await settle();
    });
  const click = (element) => act(() => element.click());
  const button = (text) =>
    [...host.querySelectorAll("button")].find((b) => b.textContent.trim() === text);
  const category = (id) => host.querySelector(`[data-backup-category="${id}"] [role="checkbox"]`);
  const type = (input, value) =>
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value"
      ).set;
      setter.call(input, value);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  return { host, act, click, button, category, type };
}

test("the page shows sizes, counts, the folder and a same-drive warning", async (t) => {
  state = baseState({ destination: "C:\\Backups" });
  const { host, category } = await mount(t);
  assert.equal(host.querySelector('[data-backups-status="none"]').textContent, "No backup yet.");
  const history = host.querySelector('[data-backup-category="history"]').textContent;
  assert.match(history, /8,651 dictations/);
  assert.match(history, /21 MB/);
  assert.match(
    host.querySelector('[data-backup-category="recordings"]').textContent,
    /5,180 recordings/
  );
  assert.equal(category("keys").getAttribute("aria-checked"), "false");
  assert.equal(category("logs").getAttribute("aria-checked"), "true");
  assert.match(host.textContent, /Not backed up: local models \(753 MB/);
  assert.match(host.querySelector("[data-backups-estimate]").textContent, /About 1\.8 GB/);
  assert.match(
    host.querySelector('[data-backups-warning="sameDrive"]').textContent,
    /C: is the drive your data is on/
  );
  assert.equal(host.querySelector("[data-backups-cli-path]").textContent, state.cliPath);
});

test("recordings follow History, and keys need an 8-character passphrase", async (t) => {
  state = baseState();
  const { host, click, button, category, type } = await mount(t);
  await click(category("history"));
  assert.equal(category("recordings").getAttribute("aria-checked"), "false");
  await click(category("recordings"));
  assert.equal(category("history").getAttribute("aria-checked"), "true");

  await click(category("keys"));
  const input = host.querySelector("#backup-pass");
  assert.ok(input, "the passphrase field shows with keys ticked");
  assert.equal(input.type, "password");
  assert.equal(button("Create backup").disabled, true);
  assert.match(
    host.querySelector('[data-backups-blocked="passphraseTooShort"]').textContent,
    /at least 8 characters/
  );
  await type(input, "short");
  assert.equal(button("Create backup").disabled, true);
  await type(input, "long enough");
  assert.equal(button("Create backup").disabled, false);
  await click(host.querySelector('button[aria-label="Show passphrase"]'));
  assert.equal(host.querySelector("#backup-pass").type, "text");
});

test("Create backup starts with the choices, follows progress and shows the result", async (t) => {
  state = baseState();
  startResult = { started: true, jobId: "job_abc123" };
  const { host, act, click, button, category, type } = await mount(t);
  await click(category("keys"));
  await type(host.querySelector("#backup-pass"), "correct horse");
  await click(button("Create backup"));
  const [, [options]] = calls("backupStart").at(-1);
  assert.deepEqual(options, {
    categories: { history: true, settings: true, recordings: true, logs: true, keys: true },
    destination: "E:\\Backups\\openwhispr",
    passphrase: "correct horse",
  });

  await act(() =>
    progressListeners.forEach((cb) =>
      cb({ jobId: "job_abc123", phase: "writing", done: 50 * MB, total: 100 * MB })
    )
  );
  const progress = host.querySelector("[data-backups-progress]");
  assert.match(progress.textContent, /Writing the backup/);
  assert.match(progress.textContent, /50 MB of 100 MB/);
  await act(() =>
    progressListeners.forEach((cb) => cb({ jobId: "job_abc123", phase: "writing", paused: true }))
  );
  assert.match(
    host.querySelector("[data-backups-progress]").textContent,
    /Paused while you dictate/
  );
  await click(button("Cancel"));
  assert.deepEqual(calls("backupCancel").at(-1)[1], ["job_abc123"]);

  const receipt = {
    id: "job_abc123",
    outcome: "omissions",
    exitCode: 2,
    finishedAt: "2026-12-14T10:05:00.000Z",
    archive: ARCHIVE,
    size: 2_000_000,
    omissions: 2,
    omissionSummary: { "recordings:missing": 2 },
  };
  state = baseState({ receipts: [receipt] });
  await act(() => finishedListeners.forEach((cb) => cb(receipt)));
  const result = host.querySelector('[data-backups-result="omissions"]');
  assert.match(
    result.textContent,
    /Backup saved with 2 items left out: OpenWhispr-backup_PC_2026-12-14_020000_abcd\.zip/
  );
  assert.match(result.textContent, /Recordings: file missing \(2\)/);
  assert.equal(
    host.querySelector("#backup-pass").value,
    "",
    "the keys stay ticked, the passphrase is cleared"
  );
  assert.equal(host.querySelector("[data-backups-progress]"), null);
});

test("no folder blocks Create backup until one is chosen; a refused start says why", async (t) => {
  state = baseState({ destination: null });
  startResult = { started: false, busy: true };
  const { host, click, button } = await mount(t);
  assert.equal(button("Create backup").disabled, true);
  assert.match(
    host.querySelector('[data-backups-blocked="noDestination"]').textContent,
    /Choose a folder/
  );
  await click(button("Choose…"));
  assert.equal(host.querySelector("[data-backups-destination]").textContent, "F:\\Copies");
  await click(button("Create backup"));
  assert.equal(
    host.querySelector("[data-backups-error]").textContent,
    "Another backup is running."
  );
});

test("the status names the last good backup and a later failure", async (t) => {
  state = baseState({
    receipts: [
      {
        id: "job_2",
        outcome: "destination",
        exitCode: 4,
        finishedAt: new Date(Date.now() - 3600_000).toISOString(),
        error: { code: "BACKUP_DESTINATION_MISSING", message: "x" },
      },
      {
        id: "job_1",
        outcome: "complete",
        exitCode: 0,
        finishedAt: new Date(Date.now() - 2 * 86400_000).toISOString(),
        archive: ARCHIVE,
        size: 1_900_000_000,
      },
    ],
  });
  const { host, click } = await mount(t);
  const last = host.querySelector('[data-backups-status="last"]');
  assert.match(last.textContent, /2 days ago · 1\.8 GB/);
  assert.match(last.textContent, /E:\\Backups\\openwhispr/);
  assert.match(
    host.querySelector('[data-backups-status="latestFailed"]').textContent,
    /Backup folder unavailable\. The backup folder isn't available\. Is the drive connected\?/
  );
  assert.deepEqual(
    [...host.querySelectorAll("[data-backups-run]")].map((el) =>
      el.getAttribute("data-backups-run")
    ),
    ["destination", "complete"]
  );
  await click(last.querySelector("button"));
  assert.deepEqual(calls("backupShowInFolder").at(-1)[1], [ARCHIVE]);
});

test("Verify reports an intact backup and a damaged one", async (t) => {
  state = baseState();
  verifyResult = {
    ok: true,
    file: ARCHIVE,
    bytes: 1_900_000_000,
    createdAt: "2026-12-14T10:00:00.000Z",
    complete: true,
    omissions: 0,
    computer: "PC",
    appVersion: "1.11.1",
    categories: { history: true, settings: true, recordings: true, logs: false, keys: false },
    members: 5183,
    rowCounts: { transcriptions: 8651 },
  };
  const { host, click, button } = await mount(t);
  await click(button("Choose a backup…"));
  const ok = host.querySelector('[data-backups-verify="ok"]');
  assert.match(ok.textContent, /Intact: 5,183 files, 1\.8 GB/);
  assert.match(ok.textContent, /on PC, OpenWhispr 1\.11\.1/);
  assert.match(ok.textContent, /Contains History & notes, Settings, Recordings · 8,651 dictations/);

  verifyResult = {
    ok: false,
    file: ARCHIVE,
    error: { code: "BACKUP_MEMBER_CORRUPT", message: "x" },
  };
  await click(button("Choose a backup…"));
  assert.match(
    host.querySelector('[data-backups-verify="failed"]').textContent,
    /can't be used as a backup\. A file in this backup is damaged\./
  );
});

test("running from source shows the npm command instead of a path", async (t) => {
  state = baseState({ cliPath: null });
  const { host } = await mount(t);
  assert.equal(
    host.querySelector("[data-backups-cli-path]").getAttribute("data-backups-cli-path"),
    "none"
  );
  assert.match(
    host.querySelector('[data-backups-section="commandLine"] pre').textContent,
    /^npm run openwhispr-data -- export --to E:\\Backups\\openwhispr/
  );
});
