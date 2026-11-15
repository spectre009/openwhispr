const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { installSettingsDom, settle } = require("../lib/settingsDomHarness");

// Insights › AI usage (insights/AiUsageTab.tsx) in happy-dom with a stubbed
// preload standing in for main's `usage-summary`: the tiles, the estimate
// shown apart, the by-day chart (its screen-reader table, its metrics, the
// arrow keys reading a day), the connections table's expandable rows, recent
// problems opening their History row, stalled dictations counted and left out
// of response times, upload and provider times, the footer's honesty, the
// range, and a reload after main records something (throttled; none while
// hidden). Also the tab beside Your Usage with OpenWhispr Cloud off.
// Synthetic numbers.

const DAY = 24 * 60 * 60 * 1000;
const pad = (value) => String(value).padStart(2, "0");
const dayKey = (ms) => {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};
const now = Date.now();
const DAYS = Array.from({ length: 7 }, (_, i) => dayKey(now - (6 - i) * DAY));
const AZURE = "azure-speech|provider:azure-speech";
const COPILOT = "copilot|copilot";

function fixture(overrides = {}) {
  return {
    range: { key: 7, startMs: now - 7 * DAY, endMs: now + DAY, days: DAYS },
    tiles: {
      dictations: 40,
      spokenMs: 900000,
      requests: 49,
      modelRequests: 4,
      speechRequests: 45,
      audioMs: 960000,
      requestsByFeature: { recognition: 45, cleanup: 3, styles: 1 },
      tokens: { input: 1200000, output: 50000, cacheRead: 0, cacheWrite: null, reasoning: null },
      problems: 5,
      problemsByCode: { PROVIDER_RATE_LIMITED: 2, PROVIDER_TIMEOUT: 1, SOMETHING_NEW: 2 },
      cancelled: 1,
      unknown: 0,
      medianMs: 800,
      stalled: { operations: 0, totalMs: 0, leftOut: 0, speech: 0 },
    },
    estimated: {
      requests: 12,
      modelRequests: 6,
      speechRequests: 6,
      audioMs: 180000,
      requestsByFeature: { recognition: 6, cleanup: 6 },
    },
    daily: [
      {
        day: DAYS[5],
        key: AZURE,
        requests: 20,
        audioMs: 480000,
        problems: 2,
        medianMs: 900,
        estimated: { requests: 6, audioMs: 180000 },
      },
      {
        day: DAYS[6],
        key: AZURE,
        requests: 25,
        audioMs: 480000,
        problems: 1,
        medianMs: 700,
        estimated: { requests: 0, audioMs: 0 },
      },
      {
        day: DAYS[6],
        key: COPILOT,
        requests: 4,
        audioMs: 0,
        problems: 0,
        medianMs: 1600,
        estimated: { requests: 6, audioMs: 0 },
      },
    ],
    connections: [
      {
        key: AZURE,
        provider: "azure-speech",
        connectionRef: "provider:azure-speech",
        models: ["MAI-Transcribe-2"],
        features: { observed: { recognition: 45 }, estimated: { recognition: 6 } },
        requests: 45,
        audioMs: 960000,
        problems: 3,
        problemsByCode: { PROVIDER_RATE_LIMITED: 2, PROVIDER_TIMEOUT: 1 },
        cancelled: 1,
        unknown: 0,
        retries: 3,
        requestsWithTokens: 0,
        tokens: { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null },
        medianMs: 800,
        p95Ms: 1400,
        slowestMs: 2100,
        uploadMedianMs: null,
        serverMedianMs: null,
        stalled: { operations: 0, totalMs: 0, leftOut: 0, speech: 0 },
        busiestMinute: { at: now - DAY, requests: 4 },
        estimated: { requests: 6, audioMs: 180000 },
      },
      {
        key: COPILOT,
        provider: "copilot",
        connectionRef: "copilot",
        models: ["claude-haiku-5.5"],
        features: { observed: { cleanup: 3, styles: 1 }, estimated: { cleanup: 6 } },
        requests: 4,
        audioMs: 0,
        problems: 0,
        problemsByCode: {},
        cancelled: 0,
        unknown: 0,
        retries: 0,
        requestsWithTokens: 4,
        tokens: { input: 1200000, output: 50000, cacheRead: 0, cacheWrite: null, reasoning: null },
        medianMs: 1600,
        p95Ms: 2400,
        slowestMs: 2400,
        uploadMedianMs: null,
        serverMedianMs: null,
        stalled: { operations: 0, totalMs: 0, leftOut: 0, speech: 0 },
        busiestMinute: { at: now - 2 * DAY, requests: 2 },
        estimated: { requests: 6, audioMs: 0 },
      },
    ],
    recentProblems: [
      {
        at: now - 60 * 1000,
        key: AZURE,
        provider: "azure-speech",
        connectionRef: "provider:azure-speech",
        model: "MAI-Transcribe-2",
        feature: "recognition",
        code: "PROVIDER_RATE_LIMITED",
        httpStatus: 429,
        transport: "failed",
        transcriptionId: 314,
      },
      {
        at: now - 120 * 1000,
        key: AZURE,
        provider: "azure-speech",
        connectionRef: "provider:azure-speech",
        model: "MAI-Transcribe-2",
        feature: "recognition",
        code: "PROVIDER_TIMEOUT",
        httpStatus: null,
        transport: "timeout",
        transcriptionId: null,
      },
    ],
    coverage: {
      observed: 49,
      inferred: 12,
      requestsWithTokens: 4,
      modelRequestsWithTokens: 4,
      unknownDurations: 0,
      observedSince: now - 3 * DAY,
      notCovered: ["proxiedSpeech", "streamingSpeech", "meetings", "localModels", "enterprise"],
    },
    ...overrides,
  };
}

let answer = () => ({ success: true, summary: fixture() });
const requests = [];
let broadcast = null;
let dom;
let vite;
const cleanups = [];

test.before(async () => {
  dom = await installSettingsDom({
    api: {
      getPlatform: () => "win32",
      getUsageSummary: async (request) => {
        requests.push(request);
        return answer(request);
      },
      onUsageLedgerChanged: (callback) => {
        broadcast = callback;
        return () => {
          if (broadcast === callback) broadcast = null;
        };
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
  const { default: AiUsageTab } = await vite.ssrLoadModule("/components/insights/AiUsageTab.tsx");
  const doc = dom.window.document;
  const host = doc.createElement("div");
  doc.body.appendChild(host);
  const root = createRoot(host);
  t.after(async () => {
    await React.act(async () => root.unmount());
    host.remove();
  });
  await React.act(async () => {
    root.render(React.createElement(AiUsageTab, props));
    await settle();
  });
  await React.act(async () => settle());
  const act = (fn) =>
    React.act(async () => {
      await fn();
      await settle();
    });
  const button = (label) =>
    [...host.querySelectorAll("button")].find((node) => node.textContent.trim() === label);
  return { host, act, button };
}

test("tiles, the estimate apart, the table, problems and the footer", async (t) => {
  answer = () => ({ success: true, summary: fixture() });
  const { host, act, button } = await mount(t);
  const text = host.textContent;
  for (const expected of [
    "Audio transcribed",
    "15 min",
    "40 dictations · average 22.5 sec",
    "Model requests",
    "Cleanup 3 · Styles 1 · ≈1.3M tokens",
    "Problems",
    "Rate-limited 2 · Timed out 1",
    "Median response time",
    "800 ms",
  ]) {
    assert.ok(text.includes(expected), expected);
  }
  const estimate = host.querySelector("[data-ai-usage-estimate]");
  assert.ok(estimate, "the estimate is shown apart");
  assert.match(estimate.textContent, /12 requests and 3 min of audio/);

  // Two connections; Copilot's usage reads as tokens, Azure's as audio.
  const rows = [...host.querySelectorAll("[data-ai-usage-row]")];
  assert.deepEqual(
    rows.map((row) => row.getAttribute("data-ai-usage-row")),
    [AZURE, COPILOT]
  );
  assert.match(rows[0].textContent, /Azure Speech/);
  assert.match(rows[0].textContent, /16 min · 3 min estimated/);
  assert.match(rows[1].textContent, /1\.3M tokens/);
  const expand = rows[0].querySelector("button[aria-expanded]");
  assert.equal(expand.getAttribute("aria-expanded"), "false");
  await act(() => expand.click());
  assert.equal(expand.getAttribute("aria-expanded"), "true");
  const detail = host.querySelector(`[data-ai-usage-detail="${AZURE}"]`);
  assert.ok(detail);
  for (const expected of [
    "Dictation",
    "+6 estimated",
    "1.4 sec",
    "2.1 sec",
    "4 requests",
    "Retries",
  ]) {
    assert.ok(detail.textContent.includes(expected), expected);
  }
  assert.match(detail.textContent, /Rate-limited2/);

  // Recent problems: Open in History only where the row is known.
  const opened = [];
  const onOpen = (event) => opened.push(event.detail.id);
  dom.window.addEventListener("openwhispr:open-history-item", onOpen);
  t.after(() => dom.window.removeEventListener("openwhispr:open-history-item", onOpen));
  const problems = host.querySelectorAll("[data-ai-usage-problems] li");
  assert.equal(problems.length, 2);
  assert.match(problems[0].textContent, /Rate-limited/);
  assert.match(problems[0].textContent, /HTTP 429/);
  assert.equal(problems[1].querySelector("button"), null);
  await act(() => button("Open in History").click());
  assert.deepEqual(opened, [314]);

  const footer = host.querySelector("[data-ai-usage-footer]").textContent;
  assert.match(footer, /This isn't your bill/);
  assert.match(footer, /estimated come from the steps History kept/);
  assert.match(footer, /4 of 4 model requests reported their tokens/);
  assert.match(
    footer,
    /Not counted yet: .*Gemini.*live streaming transcription.*meetings.*local models.*enterprise deployments/
  );
});

test("the chart: a table for screen readers, its metrics, and the arrow keys reading each day", async (t) => {
  answer = () => ({ success: true, summary: fixture() });
  const { host, act, button } = await mount(t);
  const figure = host.querySelector("figure[data-ai-usage-chart]");
  assert.equal(figure.getAttribute("data-ai-usage-chart"), "minutes");
  assert.ok(host.querySelectorAll("[data-ai-usage-bar=estimated]").length > 0, "hatched estimate");
  const table = host.querySelector("table[data-ai-usage-table]");
  assert.match(table.querySelector("caption").textContent, /Audio minutes by day and connection/);
  assert.equal(table.querySelectorAll("tbody tr").length, 2, "the days with something");
  assert.match(table.textContent, /3 min estimated/);

  const chart = figure.querySelector("[role=group][tabindex='0']");
  const readout = host.querySelector("[data-ai-usage-readout]");
  assert.equal(readout.getAttribute("aria-live"), "polite");
  await act(() =>
    chart.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "End", bubbles: true }))
  );
  assert.match(readout.textContent, /: 8 min$/);
  await act(() =>
    chart.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })
    )
  );
  assert.match(readout.textContent, /: 8 min \(\+3 min estimated\)$/);

  await act(() => button("Response time").click());
  assert.equal(
    host.querySelector("figure[data-ai-usage-chart]").getAttribute("data-ai-usage-chart"),
    "responseTime"
  );
  assert.equal(
    host.querySelectorAll("[data-ai-usage-bar=estimated]").length,
    0,
    "no estimate of times"
  );
  assert.match(host.textContent, /Median per day, recorded requests only/);
});

test("the range reloads; a recorded request reloads it, throttled, and never while hidden", async (t) => {
  answer = () => ({ success: true, summary: fixture() });
  requests.length = 0;
  const { act, button } = await mount(t, { reloadThrottleMs: 40 });
  assert.deepEqual(requests, [{ range: 30 }]);
  await act(() => button("7 days").click());
  assert.deepEqual(requests.at(-1), { range: 7 });
  const count = requests.length;

  await act(async () => {
    broadcast();
    broadcast();
    broadcast();
    await settle(80);
  });
  assert.equal(requests.length, count + 1, "a burst reloads once");

  Object.defineProperty(dom.window.document, "visibilityState", {
    configurable: true,
    get: () => "hidden",
  });
  await act(async () => {
    broadcast();
    await settle(80);
  });
  assert.equal(requests.length, count + 1, "nothing while hidden");
  Object.defineProperty(dom.window.document, "visibilityState", {
    configurable: true,
    get: () => "visible",
  });
  await act(async () => {
    dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"));
    await settle(80);
  });
  assert.equal(requests.length, count + 2, "caught up once seen");
});

test("Insights shows the tab beside Your Usage, also with OpenWhispr Cloud off", async (t) => {
  answer = () => ({ success: true, summary: fixture() });
  const React = require("react");
  const { createRoot } = require("react-dom/client");
  const { useOpenWhisprCloudStore } = await vite.ssrLoadModule("/stores/openWhisprCloudStore.ts");
  useOpenWhisprCloudStore.setState({ disabled: true });
  t.after(() => useOpenWhisprCloudStore.setState({ disabled: false }));
  const { default: InsightsView } = await vite.ssrLoadModule("/components/InsightsView.tsx");
  const { SettingsProvider } = await vite.ssrLoadModule("/hooks/useSettings.ts");
  const { ToastProvider } = await vite.ssrLoadModule("/components/ui/Toast.tsx");
  const doc = dom.window.document;
  const host = doc.createElement("div");
  doc.body.appendChild(host);
  const root = createRoot(host);
  t.after(async () => {
    await React.act(async () => root.unmount());
    host.remove();
  });
  await React.act(async () => {
    root.render(
      React.createElement(
        SettingsProvider,
        null,
        React.createElement(
          ToastProvider,
          null,
          React.createElement(InsightsView, { onSignIn: () => {} })
        )
      )
    );
    await settle();
  });
  const tabs = [...host.querySelectorAll("[role=tab]")].map((tab) => tab.textContent.trim());
  assert.deepEqual(tabs, ["Your Usage", "AI usage"], "no leaderboard with Cloud off");
  requests.length = 0;
  const aiTab = [...host.querySelectorAll("[role=tab]")].find(
    (tab) => tab.textContent.trim() === "AI usage"
  );
  await React.act(async () => {
    aiTab.dispatchEvent(new dom.window.MouseEvent("mousedown", { button: 0, bubbles: true }));
    await settle(100);
  });
  await React.act(async () => settle(100));
  assert.ok(host.querySelector("[data-ai-usage]"), "the tab renders");
  assert.deepEqual(requests, [{ range: 30 }], "loaded when it shows");
});

test("stalled dictations: counted on the Problems tile and the connection, left out of response times", async (t) => {
  const base = fixture();
  const stalled = { operations: 2, totalMs: 245_000, leftOut: 2, speech: 2 };
  answer = () => ({
    success: true,
    summary: fixture({
      tiles: {
        ...base.tiles,
        problemsByCode: { STALLED: 3, PROVIDER_TIMEOUT: 1 },
        stalled,
      },
      connections: [
        {
          ...base.connections[0],
          problemsByCode: { STALLED: 3, PROVIDER_TIMEOUT: 1 },
          uploadMedianMs: 180,
          serverMedianMs: 640,
          stalled,
        },
        {
          ...base.connections[1],
          stalled: { operations: 1, totalMs: 12_000, leftOut: 0, speech: 0 },
        },
      ],
    }),
  });
  const { host, act } = await mount(t);
  const note = host.querySelector("[data-ai-usage-tile-note]");
  assert.ok(note, "the Problems tile says how many stalled");
  assert.equal(
    note.textContent,
    "2 stalled dictations · 4.1 min in total · left out of response times"
  );
  assert.match(host.textContent, /Stalled 3 · Timed out 1/);

  const rows = [...host.querySelectorAll("[data-ai-usage-row]")];
  await act(() => rows[0].querySelector("button[aria-expanded]").click());
  const detail = host.querySelector(`[data-ai-usage-detail="${AZURE}"]`);
  assert.equal(detail.querySelector("[data-ai-usage-upload-median]").textContent, "180 ms");
  assert.equal(detail.querySelector("[data-ai-usage-server-median]").textContent, "640 ms");
  assert.match(detail.textContent, /Median upload/);
  assert.match(detail.textContent, /Median provider processing/);
  assert.equal(
    detail.querySelector("[data-ai-usage-stalled]").textContent,
    "2 stalled dictations · 4.1 min in total · left out of response times"
  );

  // A model connection's stalled replies read as requests; unknown times aren't shown.
  await act(() => rows[1].querySelector("button[aria-expanded]").click());
  const copilot = host.querySelector(`[data-ai-usage-detail="${COPILOT}"]`);
  assert.equal(
    copilot.querySelector("[data-ai-usage-stalled]").textContent,
    "1 stalled request · 12 sec in total · left out of response times"
  );
  assert.equal(copilot.querySelector("[data-ai-usage-upload-median]"), null);
  assert.equal(copilot.querySelector("[data-ai-usage-server-median]"), null);

  const footer = host.querySelector("[data-ai-usage-footer-response-times]").textContent;
  assert.match(footer, /leave out every request of a dictation or reply that stalled/);
  assert.match(footer, /Answered requests left out in this range: 2\./);
});

test("nothing recorded yet, and a failed read offers Retry", async (t) => {
  answer = () => ({
    success: true,
    summary: fixture({
      daily: [],
      connections: [],
      recentProblems: [],
      estimated: {
        requests: 0,
        modelRequests: 0,
        speechRequests: 0,
        audioMs: 0,
        requestsByFeature: {},
      },
      coverage: { ...fixture().coverage, observed: 0, inferred: 0, observedSince: null },
      tiles: { ...fixture().tiles, requests: 0, modelRequests: 0, speechRequests: 0 },
    }),
  });
  const empty = await mount(t);
  assert.ok(empty.host.querySelector("[data-ai-usage-empty]"));
  assert.match(empty.host.textContent, /Nothing recorded yet/);
  assert.doesNotMatch(
    empty.host.textContent,
    /reported their tokens/,
    "no token coverage line without model requests"
  );

  answer = () => ({ success: false, code: "STORAGE_UNAVAILABLE" });
  const failed = await mount(t);
  assert.match(failed.host.textContent, /Couldn't read your AI usage/);
  assert.ok(failed.button("Retry"));
});
