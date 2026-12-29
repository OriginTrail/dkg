/** Timers that fire only when the test moves the clock, earliest first. */
export function manualClock() {
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  return {
    clock: {
      setTimeout: (callback: () => void, ms: number) => {
        nextId += 1;
        timers.set(nextId, { at: now + ms, callback });
        return nextId;
      },
      clearTimeout: (timer: unknown) => { timers.delete(timer as number); },
      now: () => now,
      random: () => 0,
    },
    advance(ms: number) {
      const end = now + ms;
      for (let fired = 0; ; fired += 1) {
        // A timer that keeps re-arming without the clock moving on fails the test instead of spinning.
        if (fired > 10_000) throw new Error('timers keep firing without the clock moving on');
        let due: [number, { at: number; callback: () => void }] | undefined;
        for (const timer of timers) if (timer[1].at <= end && (!due || timer[1].at < due[1].at)) due = timer;
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = end;
    },
  };
}
