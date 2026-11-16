const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom, findElement } = require("../lib/interactiveDom");
const translations = require("../../src/locales/en/translation.json");

const click = (button) => button.dispatchEvent({ type: "click", bubbles: true, button: 0 });

async function setup(t, electronAPI = {}, { storage = {} } = {}) {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t, {
    initialStorage: storage,
    window: { location: { search: "", pathname: "/" }, electronAPI },
  });
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-toast-settle-",
    // The real card measures itself with ResizeObserver, which the fake DOM lacks.
    mockModules: {
      "/dictation/DictationErrorCard": "export function DictationErrorCard() { return null; }",
    },
  });
  const [{ default: i18n }, { initReactI18next }] = await Promise.all([
    vite.ssrLoadModule("i18next"),
    vite.ssrLoadModule("react-i18next"),
  ]);
  await i18n.use(initReactI18next).init({
    lng: "en",
    resources: { en: { translation: translations } },
    interpolation: { escapeValue: false },
  });
  root = createRoot(container);
  return {
    container,
    vite,
    i18n,
    render: async (element) => React.act(async () => root.render(element)),
  };
}

async function renderProvider(h, Child) {
  const { ToastProvider } = await h.vite.ssrLoadModule("/components/ui/Toast.tsx");
  const { useToast } = await h.vite.ssrLoadModule("/components/ui/useToast.ts");
  const probe = {};
  function Probe() {
    probe.context = useToast();
    return Child ? React.createElement(Child, { context: probe.context }) : null;
  }
  await h.render(React.createElement(ToastProvider, null, React.createElement(Probe)));
  return probe;
}

test("a dictation error a newer one replaces settles at once, and only once", async (t) => {
  const h = await setup(t);
  const probe = await renderProvider(h);
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const events = [];
  let first;
  await React.act(async () => {
    first = probe.context.toast({
      title: "Transcription failed",
      presentation: "dictation-error",
      duration: 0,
      dismissible: true,
      onSettled: () => events.push("first settled"),
      onRemoved: () => events.push("first removed"),
    });
  });
  await React.act(async () => t.mock.timers.tick(60_000));
  assert.deepEqual(events, [], "a card that stays until dismissed hasn't gone");

  await React.act(async () => {
    probe.context.toast({
      title: "Paste failed",
      presentation: "dictation-error",
      duration: 0,
      dismissible: true,
      onRemoved: () => events.push("second removed"),
    });
  });
  assert.deepEqual(events, ["first settled", "first removed"]);
  assert.equal(probe.context.toastCount, 1);

  await React.act(async () => probe.context.dismiss(first));
  await React.act(async () => t.mock.timers.tick(201));
  assert.deepEqual(events, ["first settled", "first removed"], "the replaced card is gone already");
  assert.equal(probe.context.toastCount, 1);

  await React.act(async () => probe.context.dismissByPresentation("dictation-error"));
  assert.deepEqual(events, ["first settled", "first removed", "second removed"]);
  await React.act(async () => t.mock.timers.tick(201));
  assert.equal(probe.context.toastCount, 0);
});

test("a listener that throws still lets its toast go", async (t) => {
  const h = await setup(t);
  const probe = await renderProvider(h);
  t.mock.timers.enable({ apis: ["setTimeout"] });

  let id;
  await React.act(async () => {
    id = probe.context.toast({
      title: "Saved",
      duration: 0,
      onSettled: () => {
        throw new Error("listener failed");
      },
    });
  });
  await React.act(async () => probe.context.dismiss(id));
  await React.act(async () => t.mock.timers.tick(201));
  assert.equal(probe.context.toastCount, 0);
});

test("suggested dictionary words offer Review and Add on the shared card", async (t) => {
  let suggested;
  const calls = [];
  let accept = { success: false };
  const h = await setup(t, {
    onCorrectionsSuggested: (listener) => {
      suggested = listener;
      return () => {};
    },
    openDictionarySuggestions: async () => calls.push("review"),
    acceptDictionarySuggestions: async (ids) => {
      calls.push(["accept", ids]);
      return accept;
    },
  });
  const { useMainProcessNotifications } = await h.vite.ssrLoadModule(
    "/hooks/useMainProcessNotifications.tsx"
  );
  function Notifications({ context }) {
    useMainProcessNotifications({ toast: context.toast, dismiss: context.dismiss, t: h.i18n.t });
    return null;
  }
  const probe = await renderProvider(h, Notifications);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const button = (label) =>
    findElement(h.container, (e) => e.tagName === "BUTTON" && e.textContent.trim() === label);
  const review = translations.app.toasts.reviewSuggestions;
  const add = translations.app.toasts.addSuggested;

  await React.act(async () => suggested([{ id: 7, word: "Kusto" }]));
  assert.ok(button(review) && button(add));

  await React.act(async () => click(button(add)));
  assert.deepEqual(calls, [["accept", [7]]]);
  assert.equal(probe.context.toastCount, 1, "a refused Add keeps the toast");

  accept = { success: true };
  await React.act(async () => click(button(add)));
  await React.act(async () => t.mock.timers.tick(201));
  assert.equal(probe.context.toastCount, 0);

  await React.act(async () => suggested([{ id: 8, word: "Aria" }]));
  await React.act(async () => click(button(review)));
  await React.act(async () => t.mock.timers.tick(201));
  assert.deepEqual(calls.at(-1), "review");
  assert.equal(probe.context.toastCount, 0, "Review opens the Dictionary and closes the toast");
});

// The log gets every toast's kind, timing and how it went, never its text.
function logCapture() {
  const lines = [];
  return {
    lines,
    api: {
      getLogState: async () => ({ level: "debug" }),
      log: async (entry) => {
        lines.push(entry);
      },
    },
  };
}
const flushLogs = () => React.act(async () => new Promise((resolve) => setImmediate(resolve)));
const undoAction = () => ({ label: "Undo", onClick: () => {} });

test("the same toast again while it shows is one toast, starts its time again, and warns", async (t) => {
  const capture = logCapture();
  const h = await setup(t, capture.api);
  const probe = await renderProvider(h);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });

  let first;
  let second;
  await React.act(async () => {
    first = probe.context.toast({ kind: "copied", title: "Copied it", duration: 3000 });
  });
  await React.act(async () => t.mock.timers.tick(2000));
  await React.act(async () => {
    second = probe.context.toast({ kind: "copied", title: "Copied it", duration: 3000 });
  });
  assert.equal(second, first, "the caller gets the one showing");
  assert.equal(probe.context.toastCount, 1);

  await React.act(async () => t.mock.timers.tick(2500));
  assert.equal(probe.context.toastCount, 1, "its time started again with the repeat");
  await React.act(async () => t.mock.timers.tick(500));
  await React.act(async () => t.mock.timers.tick(201));
  assert.equal(probe.context.toastCount, 0);

  await flushLogs();
  const warn = capture.lines.find((line) => line.message === "Duplicate toast");
  assert.equal(warn.level, "warn");
  assert.equal(warn.scope, "toast");
  assert.deepEqual(
    { kind: warn.meta.kind, sinceMs: warn.meta.sinceMs, repeats: warn.meta.repeats },
    { kind: "copied", sinceMs: 2000, repeats: 1 }
  );
  assert.equal(warn.meta.shownOnce, true);
  const closed = capture.lines.filter((line) => line.message === "Toast closed");
  assert.deepEqual(
    closed.map((line) => [line.meta.how, line.meta.shownMs, line.meta.repeats]),
    [["timeout", 5000, 1]]
  );
  assert.ok(!JSON.stringify(capture.lines).includes("Copied it"), "never the text");
});

test("identical toasts with buttons still stack, each with its own action, and warn", async (t) => {
  const capture = logCapture();
  const h = await setup(t, capture.api);
  const probe = await renderProvider(h);
  t.mock.timers.enable({ apis: ["setTimeout"] });

  await React.act(async () => {
    probe.context.toast({ title: "Removed 2 words", actions: [undoAction()], duration: 6000 });
    probe.context.toast({ title: "Removed 2 words", actions: [undoAction()], duration: 6000 });
  });
  assert.equal(probe.context.toastCount, 2);
  await flushLogs();
  const warns = capture.lines.filter((line) => line.message === "Duplicate toast");
  assert.equal(warns.length, 1);
  assert.equal(warns[0].meta.shownOnce, false);
});

test("a repeated dictionary suggestion shows once, and the log never names the word", async (t) => {
  let suggested;
  const capture = logCapture();
  const h = await setup(t, {
    ...capture.api,
    onCorrectionsSuggested: (listener) => {
      suggested = listener;
      return () => {};
    },
  });
  const { useMainProcessNotifications } = await h.vite.ssrLoadModule(
    "/hooks/useMainProcessNotifications.tsx"
  );
  function Notifications({ context }) {
    useMainProcessNotifications({ toast: context.toast, dismiss: context.dismiss, t: h.i18n.t });
    return null;
  }
  const probe = await renderProvider(h, Notifications);
  t.mock.timers.enable({ apis: ["setTimeout"] });

  await React.act(async () => suggested([{ id: 7, word: "Kusto" }]));
  await React.act(async () => suggested([{ id: 7, word: "Kusto" }]));
  assert.equal(probe.context.toastCount, 1);
  await React.act(async () => suggested([{ id: 8, word: "Aria" }]));
  assert.equal(probe.context.toastCount, 2, "another suggestion is another toast");

  await flushLogs();
  const shown = capture.lines.filter((line) => line.message === "Toast shown");
  assert.deepEqual(
    shown.map((line) => line.meta.kind),
    ["dictionarySuggested", "dictionarySuggested"]
  );
  const warn = capture.lines.find((line) => line.message === "Duplicate toast");
  assert.equal(warn.meta.kind, "dictionarySuggested");
  const logged = JSON.stringify(capture.lines);
  assert.ok(!logged.includes("Kusto") && !logged.includes("Aria"), "never the words");
});

test("the log says how each toast went: closed, by an action, or dismissed by its caller", async (t) => {
  const capture = logCapture();
  const h = await setup(t, capture.api);
  const probe = await renderProvider(h);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const button = (label) =>
    findElement(
      h.container,
      (e) =>
        e.tagName === "BUTTON" &&
        (e.textContent.trim() === label || e.getAttribute?.("aria-label") === label)
    );

  await React.act(async () => {
    probe.context.toast({ kind: "a", title: "One", duration: 0 });
  });
  await React.act(async () => click(button(translations.common.close)));
  await React.act(async () => t.mock.timers.tick(201));
  await React.act(async () => {
    probe.context.toast({ kind: "b", title: "Two", duration: 0, actions: [undoAction()] });
  });
  await React.act(async () => click(button("Undo")));
  await React.act(async () => t.mock.timers.tick(201));
  let id;
  await React.act(async () => {
    id = probe.context.toast({ kind: "c", title: "Three", duration: 0 });
  });
  await React.act(async () => probe.context.dismiss(id));
  await React.act(async () => t.mock.timers.tick(201));

  await flushLogs();
  assert.deepEqual(
    capture.lines
      .filter((line) => line.message === "Toast closed")
      .map((line) => [line.meta.kind, line.meta.how]),
    [
      ["a", "closed"],
      ["b", "action"],
      ["c", "dismissed"],
    ]
  );
});

test("Keep notifications on screen: Twice as long", async (t) => {
  const capture = logCapture();
  const h = await setup(t, capture.api, { storage: { notificationDuration: "longer" } });
  const probe = await renderProvider(h);
  t.mock.timers.enable({ apis: ["setTimeout"] });

  await React.act(async () => {
    probe.context.toast({ title: "Saved", duration: 3000 });
  });
  await React.act(async () => t.mock.timers.tick(5900));
  assert.equal(probe.context.toastCount, 1);
  await React.act(async () => t.mock.timers.tick(100));
  await React.act(async () => t.mock.timers.tick(201));
  assert.equal(probe.context.toastCount, 0);
  await flushLogs();
  const shown = capture.lines.find((line) => line.message === "Toast shown");
  assert.deepEqual(
    [shown.meta.durationMs, shown.meta.requestedMs, shown.meta.setting],
    [6000, 3000, "longer"]
  );
});

test("Keep notifications on screen: Until I close them keeps the ones with buttons", async (t) => {
  const h = await setup(t, {}, { storage: { notificationDuration: "untilClosed" } });
  const probe = await renderProvider(h);
  t.mock.timers.enable({ apis: ["setTimeout"] });

  await React.act(async () => {
    probe.context.toast({ title: "Suggested", duration: 8000, actions: [undoAction()] });
    probe.context.toast({ title: "Copied", duration: 3000 });
    probe.context.toast({
      title: "Didn't catch that",
      presentation: "dictation-error",
      duration: 4000,
    });
  });
  assert.equal(probe.context.toastCount, 3);
  await React.act(async () => t.mock.timers.tick(4001));
  await React.act(async () => t.mock.timers.tick(201));
  assert.equal(probe.context.toastCount, 2, "a dictation error card keeps its own time");
  await React.act(async () => t.mock.timers.tick(1800));
  await React.act(async () => t.mock.timers.tick(201));
  assert.equal(probe.context.toastCount, 1, "a plain one fades after twice its time");
  await React.act(async () => t.mock.timers.tick(10 * 60 * 1000));
  assert.equal(probe.context.toastCount, 1, "the one with buttons stays");
});

test("keyboard focus in a toast holds its time until focus leaves", async (t) => {
  const h = await setup(t);
  const probe = await renderProvider(h);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const undo = () =>
    findElement(h.container, (e) => e.tagName === "BUTTON" && e.textContent.trim() === "Undo");

  await React.act(async () => {
    probe.context.toast({ title: "Removed a word", duration: 3000, actions: [undoAction()] });
  });
  await React.act(async () => t.mock.timers.tick(1000));
  await React.act(async () =>
    undo().dispatchEvent({ type: "focusin", bubbles: true, relatedTarget: null })
  );
  await React.act(async () => t.mock.timers.tick(30_000));
  assert.equal(probe.context.toastCount, 1, "held while focused");
  await React.act(async () =>
    undo().dispatchEvent({ type: "focusout", bubbles: true, relatedTarget: null })
  );
  await React.act(async () => t.mock.timers.tick(1900));
  assert.equal(probe.context.toastCount, 1, "the time left when focus came in");
  await React.act(async () => t.mock.timers.tick(100));
  await React.act(async () => t.mock.timers.tick(201));
  assert.equal(probe.context.toastCount, 0);
});
