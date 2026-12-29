// lane-setup.mjs: lets a clock moved by a test wait for the store; after each test file, notes how many namespaces it had and deletes them.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, vi } from 'vitest';
import { laneState } from './lane-store.mjs';
const { fetch } = globalThis, { now } = Date, began = now();
// A test that moves the clock expects a store that answers at once: the clock waits for open calls, for at most 3 real seconds in case one of them waits for the clock.
const turn = globalThis.setImmediate;
async function answered() {
  for (let quiet = 0, from = now(); quiet < 3 && now() - from < 3_000;) { await new Promise((next) => { turn(next); }); quiet = laneState.open ? 0 : quiet + 1; }
}
for (const name of ['advanceTimersByTimeAsync', 'advanceTimersToNextTimerAsync', 'runAllTimersAsync', 'runOnlyPendingTimersAsync']) {
  const real = vi[name]; vi[name] = async function moved(...args) {
    await answered();
    // One long move would also pass the time limits of the calls that it starts on its way: it goes in steps, and each waits for the store.
    if (name === 'advanceTimersByTimeAsync' && Number.isInteger(args[0]) && args[0] > 1) {
      const step = Math.ceil(args[0] / 60); for (let left = args[0]; left > 0; left -= step) { await real.call(vi, Math.min(step, left)); await answered(); }
    } else { await real.apply(vi, args); await answered(); }
    return vi;
  };
}
afterAll(async () => {
  const made = laneState.made.splice(0), file = globalThis.__vitest_worker__?.filepath ?? '?', work = now() - began;
  appendFileSync(join(process.env.LANE_OUT, 'usage.jsonl'), `${JSON.stringify({ file, namespaces: made.length, makeMs: laneState.ms, ms: work })}\n`);
  for (const name of made) await fetch(`${process.env.LANE_BLAZEGRAPH}/namespace/${name}`, { method: 'DELETE', signal: AbortSignal.timeout(60_000) }).then((r) => r.text()).catch(() => {});
}, 180_000);
