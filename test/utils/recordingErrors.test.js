const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/utils/recordingErrors.ts");
const t = (key, params) => (params ? `${key}|${JSON.stringify(params)}` : key);

test("a classified provider failure gets the surface title and translated description", async () => {
  const { getRecordingErrorTitle, getRecordingErrorDescription } = await load();
  const report = {
    title: "Transcription Error",
    description: "Mistral rejected your API key.",
    code: "PROVIDER_AUTH_FAILED",
    surface: "transcription",
    messageKey: "providerErrors.authFailed",
    messageParams: { provider: "Mistral" },
  };
  assert.equal(getRecordingErrorTitle(report, t), "providerErrors.titles.transcription");
  assert.equal(
    getRecordingErrorDescription(report, t),
    'providerErrors.authFailed|{"provider":"Mistral"}'
  );
});

test("the rate-limit title is unchanged", async () => {
  const { getRecordingErrorTitle } = await load();
  assert.equal(
    getRecordingErrorTitle({ title: "x", code: "PROVIDER_RATE_LIMITED" }, t),
    "hooks.audioRecording.errorTitles.providerRateLimited"
  );
});

test("unclassified reports keep their own title and description", async () => {
  const { getRecordingErrorTitle, getRecordingErrorDescription } = await load();
  const report = { title: "Transcription Error", description: "Transcription failed: boom" };
  assert.equal(getRecordingErrorTitle(report, t), "Transcription Error");
  assert.equal(getRecordingErrorDescription(report, t), "Transcription failed: boom");
});

test("a classified failure's detail line comes apart from its description", async () => {
  const { getRecordingErrorDescription, getRecordingErrorDetailLine } = await load();
  const report = {
    title: "Transcription Error",
    code: "PROVIDER_RATE_LIMITED",
    messageKey: "providerErrors.rateLimited",
    messageParams: { provider: "Azure Speech" },
    technicalDetails: { provider: "Azure Speech", status: 429, attempts: 3, providerMessage: "x" },
  };
  assert.equal(
    getRecordingErrorDescription(report, t),
    'providerErrors.rateLimited|{"provider":"Azure Speech"}'
  );
  assert.equal(
    getRecordingErrorDetailLine(report, t),
    'providerErrors.attempts|{"count":3} providerErrors.providerSaid|{"provider":"Azure Speech","message":"x"}'
  );
  // An unclassified report has none, whatever it carries.
  assert.equal(
    getRecordingErrorDetailLine({ title: "x", technicalDetails: { attempts: 3 } }, t),
    ""
  );
});

test("a selection failure retains its localized title alongside a local model error code", async () => {
  const { getRecordingErrorTitle } = await load();
  assert.equal(
    getRecordingErrorTitle(
      { title: "Selection Edit Failed", code: "CONTEXT_TOO_LARGE", selectionEditFatal: true },
      t
    ),
    "hooks.audioRecording.selectionEditing.notAppliedTitle"
  );
});
