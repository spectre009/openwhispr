const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { installSettingsDom, captureConsole, settle } = require("../lib/settingsDomHarness");

// History's references and row menus rendered (happy-dom, stubbed preload):
// OW-<id> on a row (hover/focus) and in the detail, a click copying it with
// feedback; the row menu from a right-click, the row's overflow button and
// Shift+F10, offering exactly what the detail's own menu offers, bound to the
// row it was opened on; 👍/👎 from it under the review's rules and the
// revision the menu read; focus back on the list when it closes (even after
// the row went); and an exact OW reference in the search opening its row.

const CLEANUP = "Open the OpenWhispr repo.";
const OLD_FINAL = "Let's meet at 3 on Thursday.";
const DICTATED = [CLEANUP, OLD_FINAL, "open the open whisper repo"];

const listRow = (id, extra = {}) => ({
  id,
  clientTranscriptionId: `0000000${id % 10}-1111-4222-8333-444444444444`,
  timestamp: `2026-10-24 1${id % 10}:00:00`,
  status: "completed",
  errorCode: null,
  preview: null,
  hasAudio: false,
  audioDurationMs: null,
  routeKind: null,
  app: null,
  marks: null,
  rating: null,
  ...extra,
});
let ROWS = [];
const freshRows = () => [
  listRow(103, { preview: CLEANUP }),
  listRow(102, { preview: OLD_FINAL }),
  listRow(101, { status: "failed", errorCode: "TIMEOUT", hasAudio: true, audioDurationMs: 4000 }),
];

const item = (id, extra = {}) => ({
  id,
  clientTranscriptionId: `0000000${id % 10}-1111-4222-8333-444444444444`,
  timestamp: "2026-10-24 12:00:00",
  status: "completed",
  text: "",
  rawText: null,
  errorCode: null,
  errorMessage: null,
  hasAudio: false,
  audioDurationMs: null,
  routeKind: null,
  provider: null,
  model: null,
  ...extra,
});
const step = (kind, output) => ({
  kind,
  outcome: "ok",
  output,
  provider: null,
  model: null,
  ms: 10,
  errorCode: null,
  prompt: null,
  detail: null,
});

const versions = new Map();
const ITEMS = {
  103: () => ({
    item: item(103, { text: CLEANUP, rawText: "open the open whisper repo" }),
    status: "captured",
    route: "cleanup",
    context: { targetApp: "Code.exe" },
    steps: [step("stt", "open the open whisper repo"), step("cleanup", CLEANUP)],
  }),
  102: () => ({
    item: item(102, { text: OLD_FINAL, rawText: "lets meet at three on thursday" }),
    status: "none",
    route: null,
    context: null,
    steps: [],
  }),
  101: () => ({
    item: item(101, {
      status: "failed",
      errorCode: "TIMEOUT",
      errorMessage: "The connection timed out.",
      hasAudio: true,
      audioDurationMs: 4000,
    }),
    status: "none",
    route: null,
    context: null,
    steps: [],
  }),
};

let dom;
const listeners = {};
const listRequests = [];
const saves = [];
const clipboard = [];
test.before(async () => {
  dom = await installSettingsDom({
    api: {
      getPlatform: () => "win32",
      listHistory: async (request) => {
        listRequests.push(request);
        const query = (request.query || "").toLowerCase();
        const { cursor, limit = 50 } = request;
        const clientMatch = ROWS.find((row) => {
          const clientId = ITEMS[row.id]?.().item.clientTranscriptionId?.toLowerCase();
          return clientId === query;
        });
        const rows = ROWS.filter(
          (row) =>
            (!query || clientMatch?.id === row.id || `ow-${row.id}` === query) &&
            (!cursor ||
              row.timestamp < cursor.timestamp ||
              (row.timestamp === cursor.timestamp && row.id < cursor.id))
        );
        return { success: true, rows: rows.slice(0, limit), nextCursor: null };
      },
      getHistoryApps: async () => ({ success: true, apps: [] }),
      getHistoryItem: async (id) =>
        ITEMS[id] && ROWS.some((row) => row.id === id)
          ? {
              success: true,
              ...ITEMS[id](),
              revision: `rev-${id}-${versions.get(id) ?? 1}`,
              owner: "owner-a",
              feedback: null,
            }
          : { success: false, code: "NOT_FOUND" },
      saveHistoryFeedback: async (input) => {
        saves.push(input);
        return {
          success: true,
          feedback: {
            revision: input.revision,
            verdict: input.verdict,
            stage: input.stage,
            expectedText: input.expectedText,
            note: input.note,
            createdAt: "2026-10-24T12:00:00.000Z",
            updatedAt: "2026-10-24T12:00:00.000Z",
          },
        };
      },
      getAudioBuffer: async () => new ArrayBuffer(8),
    },
  });
  const api = dom.window.electronAPI;
  dom.window.electronAPI = new Proxy(
    {},
    {
      get: (_target, name) => {
        if (typeof name === "string" && /^on[A-Z]/.test(name)) {
          return (callback) => {
            (listeners[name] ??= []).push(callback);
            return () => {
              listeners[name] = listeners[name].filter((entry) => entry !== callback);
            };
          };
        }
        return api[name];
      },
    }
  );
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text) => {
        clipboard.push(text);
      },
    },
  });
  const proto = dom.window.HTMLElement.prototype;
  Object.defineProperty(proto, "offsetHeight", { configurable: true, get: () => 800 });
  Object.defineProperty(proto, "offsetWidth", { configurable: true, get: () => 900 });
  proto.getBoundingClientRect = () => ({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 900,
    bottom: 800,
    width: 900,
    height: 800,
    toJSON() {},
  });
  proto.scrollTo = () => {};
  proto.scrollIntoView = () => {};
});

test.after(async () => {
  await dom.close();
});

async function mountHistory(t) {
  ROWS = freshRows();
  versions.clear();
  saves.length = 0;
  clipboard.length = 0;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const consoleOutput = captureConsole(t);
  const React = require("react");
  const { createRoot } = require("react-dom/client");
  const h = React.createElement;
  const vite = await createRendererServer(t, {
    resolveAlias: { "@": path.resolve(__dirname, "../../src") },
    mockModules: {
      "/stores/promptTestSetStore": `
        export const pins = [];
        export async function pinHistoryTestCase(id) {
          pins.push(id);
          return { success: true, durable: true };
        }
        export const storageNoticeKey = () => "promptStudio.testSet.storage.unavailable";
      `,
    },
  });
  await vite.ssrLoadModule("/i18n.ts");
  const { default: HistoryBrowser } = await vite.ssrLoadModule(
    "/components/history/HistoryBrowser.tsx"
  );
  const { pins } = await vite.ssrLoadModule("/stores/promptTestSetStore");
  const store = await vite.ssrLoadModule("/components/history/historyViewStore.ts");
  const { ToastProvider } = await vite.ssrLoadModule("/components/ui/Toast.tsx");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({ dataRetentionEnabled: true });
  store.useHistoryViewStore.setState({
    query: "",
    filter: "all",
    app: null,
    dictionaryWord: null,
    selectedId: null,
    detailOpen: false,
    drafts: {},
    rowReview: null,
    notice: null,
    holdSelection: false,
  });

  const copies = [];
  const retries = [];
  const deletes = [];
  const shown = [];
  const doc = dom.window.document;
  const win = dom.window;
  const host = doc.createElement("div");
  doc.body.appendChild(host);
  const root = createRoot(host);
  t.after(async () => {
    await React.act(async () => root.unmount());
    host.remove();
  });
  const act = async (fn, ms = 30) => {
    await React.act(async () => {
      await fn();
      await settle(ms);
    });
    await settle();
  };
  const listbox = () => doc.querySelector('[role="listbox"]');
  const rowElement = (id) => doc.getElementById(`history-row-${id}`);
  const menu = () => doc.querySelector('[role="menu"]');
  const actionsOf = (container) =>
    [...container.querySelectorAll("[data-history-action]")].map((entry) => ({
      id: entry.getAttribute("data-history-action"),
      disabled: entry.hasAttribute("data-disabled"),
    }));
  const view = {
    doc,
    win,
    act,
    consoleOutput,
    pins,
    copies,
    retries,
    deletes,
    shown,
    store,
    listbox,
    rowElement,
    menu,
    actionsOf,
    selectedId: () => store.useHistoryViewStore.getState().selectedId,
    rightClick: (element) =>
      act(() =>
        element.dispatchEvent(
          new win.MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: 40,
            clientY: 40,
          })
        )
      ),
    press: (target, key, extra = {}) =>
      act(() =>
        target.dispatchEvent(
          new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra })
        )
      ),
    choose: (id) => act(() => menu().querySelector(`[data-history-action="${id}"]`).click()),
    openDetailMenu: () =>
      act(() =>
        doc.querySelector('[data-history-detail] button[aria-label="More actions"]').dispatchEvent(
          new win.PointerEvent("pointerdown", {
            bubbles: true,
            cancelable: true,
            button: 0,
            ctrlKey: false,
            pointerType: "mouse",
          })
        )
      ),
  };
  await act(() =>
    root.render(
      h(
        ToastProvider,
        null,
        h(HistoryBrowser, {
          hotkey: "Control+`",
          onCopy: (text) => copies.push(text),
          onDelete: (id) => deletes.push(id),
          onRetry: async (id, retryOptions) => {
            retries.push(
              retryOptions.cleanupOnly
                ? [id, retryOptions.routeKind, "cleanup"]
                : [id, retryOptions.routeKind]
            );
            retryOptions.onSettled();
          },
          onShowAudioInFolder: (id) => shown.push(id),
          onOpenSettings: () => {},
        })
      )
    )
  );
  return view;
}

test(
  "rows and the detail show OW references; a click copies one, with feedback",
  { timeout: 90000 },
  async (t) => {
    const v = await mountHistory(t);
    assert.equal(v.selectedId(), 103);
    const rowChips = v.rowElement(102).querySelectorAll("[data-history-reference]");
    assert.equal(rowChips.length, 1);
    assert.equal(rowChips[0].textContent, "OW-102");
    assert.equal(rowChips[0].tabIndex, -1, "out of the tab order; the menu has Copy ID");

    const detailChip = v.doc.querySelector("[data-history-detail] [data-history-reference]");
    assert.equal(detailChip.getAttribute("data-history-reference"), "OW-103");
    assert.match(detailChip.title, /0000000\d-1111-4222-8333-444444444444/, "the diagnostic id");
    await v.act(() => detailChip.click());
    assert.deepEqual(clipboard, ["OW-103"]);
    assert.match(detailChip.textContent, /Copied/);
    assert.match(
      v.doc.querySelector("[data-history-detail] [role='status']").textContent,
      /Copied OW-103/
    );

    // A row's chip copies that row's reference and leaves the selection alone.
    await v.act(() => rowChips[0].click());
    assert.deepEqual(clipboard, ["OW-103", "OW-102"]);
    assert.equal(v.selectedId(), 103);
    assert.deepEqual(v.consoleOutput.errors, []);
  }
);

test(
  "a right-click opens that row's menu with what the detail's menu offers, bound to that row",
  { timeout: 90000 },
  async (t) => {
    const v = await mountHistory(t);
    assert.equal(v.selectedId(), 103);

    // Row 102's menu while 103 is shown.
    await v.rightClick(v.rowElement(102).querySelector("p"));
    assert.ok(v.menu(), "the menu opened");
    const fromRow = v.actionsOf(v.menu());
    assert.deepEqual(
      fromRow.map((entry) => entry.id),
      ["markGood", "markBad", "copyText", "copyId", "addToTestSet", "rerunCleanup", "delete"]
    );
    assert.ok(
      fromRow.every((entry) => !entry.disabled),
      "read in full: every action operable"
    );
    // Copy text copies 102's full text, not the shown row's.
    await v.choose("copyText");
    assert.deepEqual(v.copies, [OLD_FINAL]);
    assert.equal(v.menu(), null);
    assert.equal(v.doc.activeElement, v.listbox(), "focus back on the list");
    assert.equal(v.selectedId(), 103);

    // The detail's own menu for 102 offers exactly the same.
    await v.act(() => v.rowElement(102).click());
    await v.openDetailMenu();
    assert.deepEqual(v.actionsOf(v.menu()), fromRow);
    await v.press(v.menu(), "Escape");

    // A failed row with audio: no Copy text, Re-transcribe and the audio folder instead.
    await v.rightClick(v.rowElement(101));
    assert.deepEqual(
      v.actionsOf(v.menu()).map((entry) => entry.id),
      ["markGood", "markBad", "copyId", "retranscribe", "showAudio", "delete"]
    );
    await v.choose("retranscribe");
    assert.deepEqual(v.retries, [[101, null]]);
    await v.rightClick(v.rowElement(101));
    await v.choose("showAudio");
    assert.deepEqual(v.shown, [101]);
    await v.rightClick(v.rowElement(101));
    await v.choose("delete");
    assert.deepEqual(v.deletes, [101]);
    await v.rightClick(v.rowElement(103));
    await v.choose("addToTestSet");
    assert.deepEqual(v.pins, [103]);
    await v.rightClick(v.rowElement(103));
    await v.choose("copyId");
    assert.deepEqual(clipboard, ["OW-103"]);

    // Item reads go by id only; dictated text never reaches the console.
    const printed = v.consoleOutput.lines.join("\n");
    for (const text of DICTATED) assert.ok(!printed.includes(text), `"${text}" was printed`);
    assert.deepEqual(v.consoleOutput.errors, []);
  }
);

test(
  "the overflow button and Shift+F10 open the same menu; closing gives focus back to the list",
  { timeout: 90000 },
  async (t) => {
    const v = await mountHistory(t);
    // The overflow button: row 101's menu, the selection unchanged.
    const overflow = v.rowElement(101).querySelector("[data-history-row-menu]");
    assert.equal(overflow.tabIndex, -1);
    assert.equal(overflow.getAttribute("aria-label"), "Actions for OW-101");
    await v.act(() => overflow.click());
    assert.equal(v.menu().getAttribute("data-history-row-menu-for"), "101");
    assert.equal(v.selectedId(), 103);
    await v.press(v.menu(), "Escape");
    assert.equal(v.menu(), null);

    // Shift+F10 on the list: the active row's menu, its first action focused.
    v.listbox().focus();
    await v.press(v.listbox(), "ArrowDown");
    assert.equal(v.selectedId(), 102);
    await v.press(v.listbox(), "F10", { shiftKey: true });
    assert.equal(v.menu().getAttribute("data-history-row-menu-for"), "102");
    assert.equal(v.doc.activeElement.getAttribute("role"), "menuitem");
    await v.press(v.doc.activeElement, "Escape");
    assert.equal(v.menu(), null);
    assert.equal(v.doc.activeElement, v.listbox());

    // The Menu key does the same; a row deleted while its menu is open leaves
    // nothing operable and focus still comes back to the list.
    await v.press(v.listbox(), "ContextMenu");
    assert.equal(v.menu().getAttribute("data-history-row-menu-for"), "102");
    ROWS = ROWS.filter((row) => row.id !== 102);
    await v.act(() =>
      listeners.onTranscriptionDeleted.forEach((callback) => callback({ id: 102 }))
    );
    assert.equal(v.rowElement(102), null);
    await v.press(v.doc.activeElement, "Escape");
    assert.equal(v.menu(), null);
    assert.equal(v.doc.activeElement, v.listbox());
    assert.deepEqual(v.consoleOutput.errors, []);
  }
);

test(
  "👍 and 👎 from a row's menu follow the review's rules, for the revision the menu read",
  { timeout: 90000 },
  async (t) => {
    const v = await mountHistory(t);
    // 👍 on row 102 from its menu: the detail shows 102 and saves for its revision.
    await v.rightClick(v.rowElement(102));
    await v.choose("markGood");
    await v.act(() => {}, 60);
    assert.equal(v.selectedId(), 102);
    assert.deepEqual(
      saves.map(({ id, revision, verdict }) => ({ id, revision, verdict })),
      [{ id: 102, revision: "rev-102-1", verdict: "good" }]
    );

    // 👎 on row 103 read at one revision; the row changes before the detail
    // shows it: nothing is opened or saved, and the detail says it changed.
    await v.rightClick(v.rowElement(103));
    versions.set(103, 2);
    await v.choose("markBad");
    await v.act(() => {}, 60);
    assert.equal(v.selectedId(), 103);
    assert.match(v.doc.body.textContent, /This dictation changed since you opened the review/);
    assert.doesNotMatch(v.doc.body.textContent, /What went wrong\?/);
    assert.equal(saves.length, 1);

    // Read again at the current revision: 👎 opens the review form on that row.
    await v.rightClick(v.rowElement(103));
    await v.choose("markBad");
    await v.act(() => {}, 60);
    assert.match(v.doc.body.textContent, /What went wrong\?/);
    assert.equal(saves.length, 1, "a 👎 saves nothing before Save");
    assert.equal(v.store.useHistoryViewStore.getState().rowReview, null, "applied once");
  }
);

test("an exact OW reference in the search opens that row", { timeout: 90000 }, async (t) => {
  const v = await mountHistory(t);
  assert.equal(v.selectedId(), 103);
  const search = v.doc.querySelector('input[aria-label="Search dictations"]');
  const setter = Object.getOwnPropertyDescriptor(v.win.HTMLInputElement.prototype, "value").set;
  await v.act(() => {
    setter.call(search, "OW-101");
    search.dispatchEvent(new v.win.Event("input", { bubbles: true }));
  }, 400);
  assert.equal(listRequests.at(-1).query, "OW-101");
  assert.equal(v.selectedId(), 101);
  assert.match(v.doc.body.textContent, /The connection timed out\./);
});

test(
  "a UUID reference waits for its own rows instead of selecting the previous one-row search",
  { timeout: 90000 },
  async (t) => {
    const v = await mountHistory(t);
    const search = v.doc.querySelector('input[aria-label="Search dictations"]');
    const setter = Object.getOwnPropertyDescriptor(v.win.HTMLInputElement.prototype, "value").set;

    await v.act(() => {
      setter.call(search, "OW-102");
      search.dispatchEvent(new v.win.Event("input", { bubbles: true }));
    }, 400);
    assert.equal(v.selectedId(), 102);

    await v.act(() => {
      setter.call(search, item(103).clientTranscriptionId);
      search.dispatchEvent(new v.win.Event("input", { bubbles: true }));
    }, 400);

    assert.equal(listRequests.at(-1).query, item(103).clientTranscriptionId);
    assert.equal(v.selectedId(), 103);
    assert.match(v.doc.body.textContent, /Open the OpenWhispr repo\./);
  }
);
