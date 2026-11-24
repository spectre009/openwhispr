const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

// useAudioRecording when main says a paste went out but the app never read it
// (`paste-unconfirmed`): a persistent card with Retry (main's token: the same
// text into the same window, never a new recording), Copy text (the final
// text, only when asked, through main's queued copy) and Open in History; no
// automatic copy or second paste; a Retry that fails updates the card; an
// older dictation's card never covers a newer one, and a stale card's Retry
// does nothing.

const FINAL = "Final text, cleaned.";
const RAW = "final text cleaned";

function deferred() {
  let resolve;
  const promise = new Promise((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

async function mount(t) {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__unconfirmedManager;
  });
  const toasts = [];
  const dismissed = [];
  const opened = [];
  const retries = [];
  const copies = [];
  const writes = [];
  const noopDispose = () => () => {};
  const { window } = installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onToggleDictation: noopDispose,
        onToggleVoiceAgent: noopDispose,
        onToggleTranslation: noopDispose,
        onStartDictation: noopDispose,
        onStopDictation: noopDispose,
        hideDictationPreview: async () => {},
        completeDictationPreview: async () => {},
        dictationLifecycleStateChanged: async () => true,
        dictationDeliveryStateChanged: () => {},
        openHistoryItem: async (id) => {
          opened.push(id);
          return { opened: true, id };
        },
        retryPaste: async (token) => {
          retries.push(token);
          return { success: true, pasted: true, retryAvailable: false };
        },
        copyPasteRecoveryText: async (text) => {
          copies.push(text);
          return { success: true };
        },
        writeClipboard: async (text) => {
          writes.push(text);
          return { success: true };
        },
      },
    },
  });
  const container = installHookDom(t);
  localStorage.setItem("onboardingCompleted", "true");
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-unconfirmed-paste-hook-",
    mockModules: {
      "/utils/logger": "export default { debug() {}, info() {}, warn() {}, error() {} };",
      "/utils/visualFrame": "export async function waitForVisualFrames() {}",
      "/helpers/audioManager": `export default class FakeAudioManager {
      constructor() { this.voiceAgentRequested=false; this.sttConfig={success:true}; this.starts=0; this.pastes=[]; this.outcome={ pasted:true }; this.pasteGate=null; this.savedRowId=7463; this.state={ isRecording:false, isProcessing:false }; globalThis.__unconfirmedManager=this; }
      setCallbacks(callbacks) { this.callbacks=callbacks; }
      getState() { return this.state; }
      shouldUseStreaming() { return false; }
      isSttConfigStale() { return false; }
      setVoiceAgentRequested(value) { this.voiceAgentRequested=value; }
      setAssistantSelectionContext() {}
      setTranslationRequested() {}
      async startRecording() { this.starts+=1; return true; }
      async safePaste(text, options) {
        this.pastes.push({ text, options });
        if (this.pasteGate) await this.pasteGate;
        return this.outcome;
      }
      async saveTranscription(text, rawText, options) {
        options?.onIdentity?.({
          clientTranscriptionId: options.clientTranscriptionId ?? "generated-client-id",
        });
        options?.onRowSaved?.(this.savedRowId);
        return true;
      }
      cleanup() {}
    }`,
    },
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");
  await i18n.changeLanguage("en");
  useSettingsStore.setState({
    autoPasteEnabled: true,
    keepTranscriptionInClipboard: false,
    snippets: [],
    useLocalWhisper: true,
    pauseMediaOnDictation: false,
  });
  let recording;
  const toast = (value) => toasts.push(value);
  const options = { dismissDictationError: () => dismissed.push(true) };
  function Harness() {
    recording = useAudioRecording(toast, options);
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  const manager = globalThis.__unconfirmedManager;
  return {
    toasts,
    dismissed,
    opened,
    retries,
    copies,
    writes,
    manager,
    api: window.electronAPI,
    recording: () => recording,
    // The completion's promise itself, for a test that acts while it runs.
    completeRaw: (result = {}) =>
      manager.callbacks.onTranscriptionComplete({
        success: true,
        text: FINAL,
        rawText: RAW,
        source: "local",
        clientTranscriptionId: "client-7463",
        trace: { runId: "run-7463", steps: [] },
        ...result,
      }),
    complete: (result = {}) =>
      React.act(async () =>
        manager.callbacks.onTranscriptionComplete({
          success: true,
          text: FINAL,
          rawText: RAW,
          source: "local",
          clientTranscriptionId: "client-7463",
          trace: { runId: "run-7463", steps: [] },
          ...result,
        })
      ),
  };
}

const action = (card, icon) => card.actions.find((candidate) => candidate.icon === icon);
const unconfirmed = (extra = {}) => ({
  pasted: false,
  reason: "paste-unconfirmed",
  recoveryToken: "token-1",
  pasteAttemptId: "a1b2c3d4",
  ...extra,
});

test("an unconfirmed paste shows a persistent card with Retry, Copy text and Open in History, and copies nothing by itself", async (t) => {
  const h = await mount(t);
  h.manager.outcome = unconfirmed();
  await h.complete();

  // The paste carried the dictation's correlation, never its text.
  assert.equal(h.manager.pastes.length, 1);
  assert.deepEqual(h.manager.pastes[0].options.correlation, {
    clientTranscriptionId: "client-7463",
    runId: "run-7463",
  });
  const card = h.toasts.at(-1);
  assert.equal(card.title, "Paste not confirmed");
  assert.match(card.description, /didn't read your text/);
  assert.equal(card.presentation, "dictation-error");
  assert.equal(card.duration, 0);
  assert.equal(card.dismissible, true);
  assert.deepEqual(
    card.actions.map((entry) => entry.icon),
    ["retry", "copy", "history"]
  );
  assert.equal(action(card, "transcript"), undefined, "never the raw transcript");
  assert.deepEqual(h.copies, [], "nothing copied by itself");
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.retries, [], "nothing pasted again by itself");
  assert.equal(h.manager.pastes.length, 1);

  // Copy text: the final text, through main's queued copy, only when asked.
  assert.equal(await action(card, "copy").onClick(), true);
  assert.deepEqual(h.copies, [FINAL]);
  // Open in History: this dictation's own row.
  await action(card, "history").onClick();
  assert.deepEqual(h.opened, [7463]);
  // Retry: the token, never a new recording; a read paste dismisses the card.
  await React.act(async () => action(card, "retry").onClick());
  assert.deepEqual(h.retries, ["token-1"]);
  assert.equal(h.manager.starts, 0);
  assert.equal(h.manager.pastes.length, 1);
  assert.equal(h.dismissed.length, 2, "the completion's own dismissal, then the Retry's");
});

test("a Retry that fails updates the card truthfully, and Copy stays", async (t) => {
  const h = await mount(t);
  h.manager.outcome = unconfirmed();
  await h.complete();
  const replies = [
    { success: true, pasted: false, reason: "paste-unconfirmed", retryAvailable: true },
    { success: true, pasted: false, reason: "paste-target-unavailable", retryAvailable: false },
  ];
  h.api.retryPaste = async (token) => {
    h.retries.push(token);
    return replies.shift();
  };

  await React.act(async () => action(h.toasts.at(-1), "retry").onClick());
  let card = h.toasts.at(-1);
  assert.equal(card.title, "Retry not confirmed");
  assert.match(card.description, /still didn't read/);
  assert.ok(action(card, "retry"), "the token can still be tried");

  await React.act(async () => action(card, "retry").onClick());
  card = h.toasts.at(-1);
  assert.equal(card.title, "Can't retry this paste");
  assert.match(card.description, /gone or has changed/);
  assert.equal(action(card, "retry"), undefined, "no Retry, and never a new recording");
  assert.equal(await action(card, "copy").onClick(), true);
  assert.deepEqual(h.copies, [FINAL]);
  assert.deepEqual(h.retries, ["token-1", "token-1"]);
  assert.equal(h.manager.starts, 0);
});

test("an unconfirmed paste without a window to retry into offers Copy and Open in History only", async (t) => {
  const h = await mount(t);
  h.manager.outcome = {
    pasted: false,
    reason: "paste-unconfirmed",
    retryUnavailable: "paste-target-unavailable",
  };
  await h.complete();
  const card = h.toasts.at(-1);
  assert.equal(card.title, "Paste not confirmed");
  assert.match(card.description, /can't be pasted into again/);
  assert.deepEqual(
    card.actions.map((entry) => entry.icon),
    ["copy", "history"]
  );
});

test("an unconfirmed paste of an older dictation never covers a newer one, and copies nothing", async (t) => {
  const h = await mount(t);
  const gate = deferred();
  h.manager.outcome = unconfirmed();
  h.manager.pasteGate = gate.promise;
  let completing;
  await React.act(async () => {
    completing = h.completeRaw();
  });
  await React.act(async () => h.recording().startRecording());
  const shown = h.toasts.length;
  await React.act(async () => {
    gate.resolve();
    await completing;
  });
  assert.equal(h.toasts.length, shown, "no card over the newer dictation");
  assert.deepEqual(h.copies, []);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.retries, []);
});

test("a stale card's Retry and Copy do nothing once a newer dictation started", async (t) => {
  const h = await mount(t);
  h.manager.outcome = unconfirmed();
  await h.complete();
  const card = h.toasts.at(-1);
  h.manager.outcome = { pasted: true };
  await h.complete({ text: "A newer dictation.", clientTranscriptionId: "client-2" });

  await React.act(async () => action(card, "retry").onClick());
  assert.equal(await action(card, "copy").onClick(), undefined);
  assert.deepEqual(h.retries, []);
  assert.deepEqual(h.copies, []);
});

test("a Retry still running when a newer dictation starts never brings the old card back", async (t) => {
  const h = await mount(t);
  h.manager.outcome = unconfirmed();
  await h.complete();
  const card = h.toasts.at(-1);
  const reply = deferred();
  h.api.retryPaste = (token) => {
    h.retries.push(token);
    return reply.promise;
  };
  let retrying;
  await React.act(async () => {
    retrying = action(card, "retry").onClick();
  });
  await React.act(async () => h.recording().startRecording());
  const shown = h.toasts.length;
  await React.act(async () => {
    reply.resolve({
      success: true,
      pasted: false,
      reason: "paste-unconfirmed",
      retryAvailable: true,
    });
    await retrying;
  });
  assert.equal(h.toasts.length, shown);
  assert.deepEqual(h.retries, ["token-1"]);
});

test("a selection edit nobody read offers its exact text to copy, never Retry", async (t) => {
  const h = await mount(t);
  const replacements = [];
  h.api.replaceSelectedText = async (...args) => {
    replacements.push(args);
    return { success: false, code: "paste_unconfirmed" };
  };
  await h.complete({ selectionEdit: { sessionId: "selection-1" } });

  assert.equal(replacements.length, 1);
  assert.deepEqual(replacements[0][2].correlation, {
    clientTranscriptionId: "client-7463",
    runId: "run-7463",
  });
  const card = h.toasts.at(-1);
  assert.equal(card.title, "Selection edit not applied");
  assert.match(card.description, /may not have been replaced/);
  assert.deepEqual(
    card.actions.map((entry) => entry.icon),
    ["copy", "history"]
  );
  assert.equal(await action(card, "copy").onClick(), true);
  assert.deepEqual(h.copies, [FINAL]);
  assert.deepEqual(h.writes, []);
});
