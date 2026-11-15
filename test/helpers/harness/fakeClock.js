// A manual clock for code that takes `now`, `setTimer` and `clearTimer`:
// `advance(ms)` fires every timer due by then, in order, letting promises
// settle between them, so a send's stall watch, deadline and waits run in
// test time.
const settle = async (turns = 20) => {
  for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve));
};

function fakeClock(start = 1_700_000_000_000) {
  let current = start;
  let sequence = 0;
  const timers = new Map();
  const clock = {
    now: () => current,
    setTimer: (fn, ms) => {
      sequence += 1;
      timers.set(sequence, { id: sequence, at: current + Math.max(0, ms || 0), fn });
      return sequence;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
    /** Pending timers' delays from now (tests). */
    pending: () => [...timers.values()].map((timer) => timer.at - current),
    async advance(ms) {
      const until = current + ms;
      for (;;) {
        await settle();
        const next = [...timers.values()]
          .filter((timer) => timer.at <= until)
          .sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!next) break;
        timers.delete(next.id);
        current = next.at;
        next.fn();
      }
      current = until;
      await settle();
    },
  };
  return clock;
}

module.exports = { fakeClock, settle };
