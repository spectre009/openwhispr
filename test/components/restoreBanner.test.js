const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { installSettingsDom, settle } = require("../lib/settingsDomHarness");

// The banner after a restore (RestoreBanner.tsx) in happy-dom over a stubbed preload: what
// came back and from where, the sync hold, what retention will delete once dismissed,
// Dismiss, and Undo behind a confirmation, with main's refusals worded.

const STATE = {
  job: "r0123456789abcdef",
  restoredAt: "2026-12-15T15:00:00.000Z",
  undoUntil: "2026-12-22T15:00:00.000Z",
  canUndo: true,
  from: {
    name: "OpenWhispr-backup_cerberus-x_2026-12-15_020001_97c7.zip",
    computer: "cerberus-x",
    createdAt: "2026-12-15T10:00:01.000Z",
    appVersion: "1.11.1",
  },
  categories: { history: true, recordings: true, settings: true, keys: true },
  counts: { dictations: 8656, recordings: 5185, keys: 12, settings: true, skills: true },
  retentionPaused: true,
  impact: { dictations: 0, recordings: 1234, transcriptDays: 0, sweepDays: 30 },
};

let state = STATE;
let dismissResult = { success: true };
let undoResult = { success: true };
const calls = [];
let dom;
let vite;
const cleanups = [];

test.before(async () => {
  dom = await installSettingsDom({
    api: {
      restoreGetState: async () => state,
      restoreDismiss: async () => {
        calls.push("dismiss");
        return dismissResult;
      },
      restoreUndo: async () => {
        calls.push("undo");
        return undoResult;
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

async function mount(t, props = {}) {
  const React = require("react");
  const { createRoot } = require("react-dom/client");
  const { RestoreBanner } = await vite.ssrLoadModule("/components/RestoreBanner.tsx");
  const doc = dom.window.document;
  const host = doc.createElement("div");
  doc.body.appendChild(host);
  const root = createRoot(host);
  t.after(async () => {
    await React.act(async () => root.unmount());
    host.remove();
  });
  await React.act(async () => {
    root.render(React.createElement(RestoreBanner, props));
    await settle();
  });
  await React.act(async () => settle());
  const click = (element) =>
    React.act(async () => {
      element.click();
      await settle();
    });
  const buttons = () => [...doc.querySelectorAll("button")];
  const byText = (text) => buttons().find((b) => b.textContent.includes(text));
  return { host, doc, click, byText };
}

test("banner: says what came back, from where, and what retention will delete", async (t) => {
  state = STATE;
  const { host, byText } = await mount(t);
  const text = host.textContent;
  assert.match(text, /Restored from the backup of .+ \(cerberus-x\)/);
  assert.match(text, /8,656 dictations, 5,185 recordings, settings, and 12 API keys and sign-ins/);
  assert.match(text, /Reconnect calendars and connectors in Integrations/);
  assert.match(text, /Cloud sync stays off on this computer until the restore is undone/);
  assert.match(text, /keep recordings for 30 days: 1,234 older recordings will be deleted/);
  assert.doesNotMatch(text, /older dictation/);
  assert.ok(byText("Dismiss and apply retention"));
  assert.ok(byText("Undo restore (until"));
});

test("banner: nothing to show without a restore", async (t) => {
  state = null;
  const { host } = await mount(t);
  assert.equal(host.textContent, "");
  state = STATE;
});

test("banner: Dismiss hides it; a failed dismiss says so", async (t) => {
  state = { ...STATE, impact: { dictations: 0, recordings: 0, transcriptDays: 0, sweepDays: 0 } };
  dismissResult = { success: false, code: "WRITE_FAILED" };
  const { host, click, byText } = await mount(t);
  await click(byText("Dismiss"));
  assert.match(host.textContent, /Couldn't dismiss this/);
  dismissResult = { success: true };
  await click(byText("Dismiss"));
  assert.equal(host.textContent, "");
  state = STATE;
});

test("banner: Undo asks first, then names main's refusal", async (t) => {
  state = STATE;
  calls.length = 0;
  undoResult = { success: false, code: "BACKUP_RUNNING" };
  const { host, doc, click, byText } = await mount(t);
  await click(byText("Undo restore (until"));
  assert.deepEqual(calls, []);
  const confirm = [...doc.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === "Undo restore"
  );
  assert.ok(confirm, "the confirmation offers Undo restore");
  assert.match(doc.body.textContent, /Anything you dictated since the restore is set aside/);
  await click(confirm);
  assert.deepEqual(calls, ["undo"]);
  assert.match(host.textContent, /A backup is running/);
});

test("banner: no Undo once main says it can't", async (t) => {
  state = { ...STATE, canUndo: false };
  const { byText } = await mount(t);
  assert.equal(byText("Undo restore"), undefined);
  state = STATE;
});
