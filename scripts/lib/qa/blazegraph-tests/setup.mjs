/**
 * Runs in every test process that uses Blazegraph. A test that moves the clock expects a store that answers at once, so
 * the clock waits for open calls. After the file, its namespaces are noted and deleted.
 */
import { appendFileSync } from 'node:fs';
import { afterAll, vi } from 'vitest';
import { namespaceFor, state } from './namespaces.mjs';

const { fetch, setImmediate: nextTurn } = globalThis;
const { now } = Date;
const began = now();

// Some test files ask a Blazegraph by themselves once they have its address, as in ci.yml. Every file gets one.
process.env.BLAZEGRAPH_TEST_URL = namespaceFor(undefined, {}, (name) => process.env.BLAZEGRAPH_TESTS_NAMESPACE.replace('NAME', name));

/** Until no call is open, for at most three real seconds: one of them may itself wait for the clock. */
async function answered() {
  const from = now();
  for (let quiet = 0; quiet < 3 && now() - from < 3_000;) {
    await new Promise((next) => { nextTurn(next); });
    quiet = state.open ? 0 : quiet + 1;
  }
}

const advance = vi.advanceTimersByTimeAsync;
vi.advanceTimersByTimeAsync = async (ms) => {
  await answered();
  // One long move would also pass the time limits of the calls that it starts on its way. So it goes in steps.
  const step = Math.max(1, Math.ceil(ms / 60));
  for (let left = ms; left > 0; left -= step) {
    await advance.call(vi, Math.min(step, left));
    await answered();
  }
  if (!(ms > 0)) await advance.call(vi, ms);
  return vi;
};
for (const name of ['advanceTimersToNextTimerAsync', 'runAllTimersAsync', 'runOnlyPendingTimersAsync']) {
  const move = vi[name];
  vi[name] = async (...args) => {
    await answered();
    await move.apply(vi, args);
    await answered();
    return vi;
  };
}
// Reading a long answer lets other work in with setImmediate, which has to go on when the clock stands still. So a test
// that names no timers gets those that Vitest fakes by itself, without this one.
const FAKED = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance', 'hrtime'];
const useFakeTimers = vi.useFakeTimers;
vi.useFakeTimers = (config) => useFakeTimers.call(vi, { ...config, toFake: config?.toFake ?? FAKED });

afterAll(async () => {
  const names = state.made.splice(0);
  // One of them is the address that every file gets, and a test may have made some itself.
  const namespaces = Math.max(names.length - 1, state.asked ? 1 : 0);
  const file = globalThis.__vitest_worker__?.filepath ?? '?';
  appendFileSync(process.env.BLAZEGRAPH_TESTS_USE, `${JSON.stringify({ file, namespaces, makeMs: state.tookMs, ms: now() - began })}\n`);
  for (const name of names) {
    await fetch(`${process.env.BLAZEGRAPH_TESTS_SERVER}/namespace/${name}`, { method: 'DELETE', signal: AbortSignal.timeout(60_000) })
      .then((answer) => answer.arrayBuffer()).catch(() => { /* The server goes away with the machine. */ });
  }
}, 180_000);
