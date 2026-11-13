const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/utils/describeProviderError.ts");

// A fake t that renders "key|json(params)" so the test sees exactly what was asked.
const t = (key, params) => (params ? `${key}|${JSON.stringify(params)}` : key);

test("a keyed error is translated with its params", async () => {
  const { describeProviderError } = await load();
  const out = describeProviderError(
    {
      message: "Mistral rejected your API key.",
      messageKey: "providerErrors.authFailed",
      messageParams: { provider: "Mistral" },
      settingsTarget: "speechToText",
      technicalDetails: { provider: "Mistral", status: 401 },
    },
    t
  );
  assert.equal(out.description, 'providerErrors.authFailed|{"provider":"Mistral"}');
  assert.equal(out.settingsTarget, "speechToText");
  assert.deepEqual(out.technicalDetails, { provider: "Mistral", status: 401 });
});

test("a self-hosted key is translated as is: its sentence names the server itself", async () => {
  const { describeProviderError } = await load();
  const out = describeProviderError(
    { messageKey: "providerErrors.selfHosted.unknown", messageParams: { provider: "Your server" } },
    t
  );
  assert.equal(out.description, 'providerErrors.selfHosted.unknown|{"provider":"Your server"}');
});

test("an unkeyed error renders its message unchanged and offers no settings link", async () => {
  const { describeProviderError } = await load();
  assert.deepEqual(describeProviderError(new Error("boom"), t), { description: "boom" });
  assert.deepEqual(describeProviderError("plain text", t), { description: "plain text" });
  assert.deepEqual(describeProviderError({ settingsTarget: "account", message: "x" }, t), {
    description: "x",
  });
});

test("formatProviderErrorDetails labels provider details generically", async () => {
  const { formatProviderErrorDetails } = await load();
  assert.equal(
    formatProviderErrorDetails(
      {
        provider: "Mistral",
        status: 401,
        requestId: "r1",
        underlyingError: '{"detail":"Invalid API Key"}',
      },
      t
    ),
    [
      "providerErrors.details.provider: Mistral",
      "reasoning.enterprise.technicalDetails.httpStatus: 401",
      "providerErrors.details.requestId: r1",
      'reasoning.enterprise.technicalDetails.underlyingError: {"detail":"Invalid API Key"}',
    ].join("\n")
  );
});

test("formatProviderErrorDetails names a self-hosted server in the UI language", async () => {
  const { formatProviderErrorDetails } = await load();
  assert.equal(
    formatProviderErrorDetails({ provider: "Your server", status: 404 }, t),
    [
      "providerErrors.details.provider: settingsPage.aiModels.modes.selfHosted",
      "reasoning.enterprise.technicalDetails.httpStatus: 404",
    ].join("\n")
  );
});

test("formatProviderErrorDetails keeps AWS labels for Bedrock details", async () => {
  const { formatProviderErrorDetails } = await load();
  assert.equal(
    formatProviderErrorDetails({ exceptionType: "ThrottlingException", requestId: "aws-1" }, t),
    [
      "reasoning.enterprise.technicalDetails.awsException: ThrottlingException",
      "reasoning.enterprise.technicalDetails.awsRequestId: aws-1",
    ].join("\n")
  );
});

const AZURE_SAID =
  "Your requests to MAI-Transcribe-2 for fastapi-mai-transcribe-2 in westus have exceeded request rate limit.";

test("detail lines: the tries, the provider's wait and its words, from the error or its details", async () => {
  const { describeProviderError, providerErrorDetailLines, providerErrorDetailLine } = await load();
  const error = {
    messageKey: "providerErrors.rateLimited",
    messageParams: { provider: "Azure Speech" },
    technicalDetails: {
      provider: "Azure Speech",
      status: 429,
      providerMessage: AZURE_SAID,
      attempts: 3,
      retryAfterMs: 1500,
    },
  };
  const expected = [
    'providerErrors.attempts|{"count":3}',
    // A wait is shown in whole seconds, rounded up.
    'providerErrors.retryAfter|{"provider":"Azure Speech","count":2}',
    `providerErrors.providerSaid|${JSON.stringify({ provider: "Azure Speech", message: AZURE_SAID })}`,
  ];
  assert.deepEqual(providerErrorDetailLines(error, t), expected);
  const described = describeProviderError(error, t);
  assert.equal(described.description, 'providerErrors.rateLimited|{"provider":"Azure Speech"}');
  assert.deepEqual(described.detailLines, expected);
  assert.equal(providerErrorDetailLine(error, t), expected.join(" "));

  // The same fields on the error itself (a classified error before it crossed IPC).
  assert.deepEqual(
    providerErrorDetailLines(
      {
        messageParams: { provider: "Groq" },
        providerMessage: "Slow down",
        attempts: 2,
      },
      t
    ),
    [
      'providerErrors.attempts|{"count":2}',
      'providerErrors.providerSaid|{"provider":"Groq","message":"Slow down"}',
    ]
  );
});

test("detail lines: a server says it in its own words; one try, no wait or no name say nothing", async () => {
  const { providerErrorDetailLines } = await load();
  assert.deepEqual(
    providerErrorDetailLines(
      {
        technicalDetails: {
          provider: "Your server",
          providerMessage: "busy",
          retryAfterMs: 4000,
        },
      },
      t
    ),
    [
      'providerErrors.selfHosted.retryAfter|{"provider":"Your server","count":4}',
      'providerErrors.selfHosted.providerSaid|{"provider":"Your server","message":"busy"}',
    ]
  );
  assert.deepEqual(
    providerErrorDetailLines(
      { technicalDetails: { provider: "OpenAI", status: 429, attempts: 1, retryAfterMs: 0 } },
      t
    ),
    []
  );
  // Without a provider's name there's nobody to quote.
  assert.deepEqual(
    providerErrorDetailLines({ technicalDetails: { providerMessage: "x", attempts: 2 } }, t),
    ['providerErrors.attempts|{"count":2}']
  );
  assert.deepEqual(providerErrorDetailLines(null, t), []);
  assert.deepEqual(providerErrorDetailLines("boom", t), []);
});

test("detail lines join with a space, but none after a full-width stop", async () => {
  const { providerErrorDetailLine } = await load();
  const error = {
    technicalDetails: { provider: "Azure Speech", providerMessage: "x", attempts: 3 },
  };
  const zh = (key) =>
    key === "providerErrors.attempts" ? "已尝试 3 次。" : "Azure Speech 返回：“x”";
  assert.equal(providerErrorDetailLine(error, zh), "已尝试 3 次。Azure Speech 返回：“x”");
  const en = (key) => (key === "providerErrors.attempts" ? "Tried 3 times." : "Azure said: “x”");
  assert.equal(providerErrorDetailLine(error, en), "Tried 3 times. Azure said: “x”");
  assert.equal(providerErrorDetailLine({}, en), "");
});

test("Copy details adds the tries, the requested wait and the provider's message", async () => {
  const { formatProviderErrorDetails } = await load();
  assert.equal(
    formatProviderErrorDetails(
      {
        provider: "Azure Speech",
        status: 429,
        requestId: "apim-1",
        attempts: 3,
        retryAfterMs: 2000,
        providerMessage: AZURE_SAID,
        underlyingError: "MAI service returned an error: TooManyRequests - {…}",
      },
      t
    ),
    [
      "providerErrors.details.provider: Azure Speech",
      "reasoning.enterprise.technicalDetails.httpStatus: 429",
      "providerErrors.details.requestId: apim-1",
      "providerErrors.details.attempts: 3",
      "providerErrors.details.retryAfter: 2000 ms",
      `providerErrors.details.providerMessage: ${AZURE_SAID}`,
      "reasoning.enterprise.technicalDetails.underlyingError: MAI service returned an error: TooManyRequests - {…}",
    ].join("\n")
  );
});

function withClipboard(ctx, writeClipboard) {
  const original = globalThis.window;
  globalThis.window = { electronAPI: { writeClipboard } };
  ctx.after(() => {
    globalThis.window = original;
  });
}

test("a fixable classified error gets Open Settings, then an icon-only Copy details that copies the details", async (ctx) => {
  const { providerErrorActions } = await load();
  const written = [];
  withClipboard(ctx, async (text) => {
    written.push(text);
    return { success: true };
  });
  const actions = providerErrorActions(
    { settingsTarget: "llms", technicalDetails: { provider: "OpenAI", status: 401 } },
    t
  );
  assert.deepEqual(
    actions.map(({ label, icon, iconOnly }) => ({ label, icon, iconOnly })),
    [
      { label: "providerErrors.openSettings", icon: "settings", iconOnly: undefined },
      { label: "providerErrors.copyDetails", icon: "copy", iconOnly: true },
    ]
  );
  assert.equal(actions[1].dismissOnClick, false);
  assert.equal(await actions[1].onClick(), true);
  assert.match(written[0], /providerErrors\.details\.provider: OpenAI/);
  // Open Settings leaves the card (and the recording it keeps for Retry) up.
  assert.equal(actions[0].dismissOnClick, false);
});

test("a stored step failure is the sentence its card showed; none without a key", async () => {
  const { describeStepFailure } = await load();
  assert.equal(
    describeStepFailure(
      {
        code: "PROVIDER_QUOTA_EXHAUSTED",
        messageKey: "providerErrors.quotaExhausted",
        messageParams: { provider: "GitHub Copilot" },
      },
      t
    ),
    'providerErrors.quotaExhausted|{"provider":"GitHub Copilot"}'
  );
  assert.equal(describeStepFailure({ code: "unknown" }, t), null, "the code is shown instead");
  assert.equal(describeStepFailure(null, t), null);
});

test("Open in History waits for the dictation's row and opens that one, never another", async (ctx) => {
  const { openInHistoryAction } = await load();
  const opened = [];
  const original = globalThis.window;
  globalThis.window = { electronAPI: { openHistoryItem: async (id) => opened.push(id) } };
  ctx.after(() => {
    globalThis.window = original;
  });
  let resolveRow;
  const action = openInHistoryAction(
    new Promise((resolve) => {
      resolveRow = resolve;
    }),
    t
  );
  assert.equal(action.icon, "history");
  assert.equal(action.dismissOnClick, false);
  const click = action.onClick();
  resolveRow(12);
  await click;
  assert.deepEqual(opened, [12]);
  // No saved row (history off, or the save failed): nothing to open.
  await openInHistoryAction(Promise.resolve(null), t).onClick();
  // A card replaced meanwhile ignores the click.
  await openInHistoryAction(Promise.resolve(13), t, () => false).onClick();
  assert.deepEqual(opened, [12]);
});

test("Copy details on a superseded card neither copies nor reports a result", async (ctx) => {
  const { providerErrorActions } = await load();
  let current = true;
  let writes = 0;
  withClipboard(ctx, async () => {
    writes += 1;
    current = false;
    return { success: true };
  });
  const [copy] = providerErrorActions(
    { technicalDetails: { provider: "Groq", status: 429 } },
    t,
    () => current
  );
  assert.equal(await copy.onClick(), undefined, "a click that outlived its card reports nothing");
  assert.equal(await copy.onClick(), undefined);
  assert.equal(writes, 1, "a click after the card was replaced never writes");
});

test("toast props: a classified error gets actions, an unclassified one stays a plain message", async () => {
  const { providerErrorToastProps } = await load();
  const classified = providerErrorToastProps(
    {
      messageKey: "providerErrors.rateLimited",
      messageParams: { provider: "Groq" },
      technicalDetails: { provider: "Groq", status: 429 },
    },
    t
  );
  assert.equal(classified.description, 'providerErrors.rateLimited|{"provider":"Groq"}');
  assert.deepEqual(
    classified.actions.map((action) => action.label),
    ["providerErrors.copyDetails"],
    "a rate limit has nothing to fix in Settings"
  );
  assert.deepEqual(providerErrorToastProps(new Error("Network down"), t), {
    description: "Network down",
  });
});
