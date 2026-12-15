const test = require("node:test");
const assert = require("node:assert/strict");

const { runBackupSession } = require("../../../src/helpers/backup/backupSession");

// A service whose scans start the queued jobs one after another.
function fakeService(queue) {
  let running = false;
  const calls = { scans: 0, idles: 0 };
  return {
    calls,
    async scanRequests() {
      calls.scans++;
      if (!running && queue.length) {
        queue.shift();
        running = true;
      }
    },
    isRunning: () => running,
    async whenIdle() {
      calls.idles++;
      running = false;
    },
  };
}

test("ends at once when no request is pending", async () => {
  const service = fakeService([]);
  await runBackupSession({ service });
  assert.deepEqual(service.calls, { scans: 1, idles: 0 });
});

test("runs every request that arrives while a backup runs, then ends", async () => {
  const service = fakeService(["a", "b", "c"]);
  await runBackupSession({ service });
  assert.deepEqual(service.calls, { scans: 4, idles: 3 });
});

test("stops picking up requests after its lifetime", async () => {
  let clock = 0;
  const service = fakeService(["a", "b", "c"]);
  const idle = service.whenIdle;
  service.whenIdle = async () => {
    clock += 2 * 60 * 60 * 1000;
    return idle();
  };
  const logged = [];
  await runBackupSession({ service, now: () => clock, log: (m) => logged.push(m) });
  assert.equal(service.calls.idles, 2);
  assert.match(logged[0], /time limit/);
});
