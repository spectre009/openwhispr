const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/utils/notificationDuration.ts");

test("Keep notifications on screen: what each choice does to a toast's time", async () => {
  const { effectiveToastDuration: time } = await load();
  const plain = { duration: 3500, presentation: "standard", hasActions: false };
  const withButtons = { duration: 8000, presentation: "standard", hasActions: true };
  assert.equal(time({ ...plain, setting: "normal" }), 3500);
  assert.equal(time({ ...plain, setting: "longer" }), 7000);
  assert.equal(time({ ...withButtons, setting: "longer" }), 16000);
  assert.equal(time({ ...withButtons, setting: "untilClosed" }), 0, "stays until closed");
  assert.equal(time({ ...plain, setting: "untilClosed" }), 7000, "a confirmation still fades");
  assert.equal(
    time({
      duration: 4000,
      presentation: "dictation-error",
      hasActions: true,
      setting: "untilClosed",
    }),
    4000,
    "dictation error cards keep their own time"
  );
  assert.equal(time({ ...withButtons, duration: 0, setting: "longer" }), 0, "one that stays stays");
});

test("an unknown saved value reads as Normal", async () => {
  const { normalizeNotificationDuration } = await load();
  for (const value of ["normal", "longer", "untilClosed"]) {
    assert.equal(normalizeNotificationDuration(value), value);
  }
  for (const value of [null, undefined, "", "forever", 2]) {
    assert.equal(normalizeNotificationDuration(value), "normal");
  }
});
