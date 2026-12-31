/**
 * Runs in every test process that uses Blazegraph. A test that moves the clock expects a store that answers at once, so
 * the clock waits for open calls. After the file, its namespaces are noted and deleted.
 */
import { appendFileSync } from 'node:fs';
import { afterAll, vi } from 'vitest';
import { namespaceFor, state } from './namespaces.mjs';

const { fetch, setImmediate: nextTurn, setTimeout: realTimeout } = globalThis;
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
/** What an answer sets off at this same moment of the test's clock belongs to the move, too: until nothing is asked any more. */
async function settled() {
  await answered();
  for (let calls = -1, rounds = 0; calls !== state.calls && rounds < 100; rounds += 1) {
    calls = state.calls;
    await advance.call(vi, 0);
    await answered();
  }
}
vi.advanceTimersByTimeAsync = async (ms) => {
  await answered();
  // One long move would also pass the time limits of the calls that it starts on its way. So it goes in steps.
  const step = Math.max(1, Math.ceil(ms / 60));
  for (let left = ms; left > 0; left -= step) {
    await advance.call(vi, Math.min(step, left));
    await settled();
  }
  if (!(ms > 0)) {
    await advance.call(vi, ms);
    await settled();
  }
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
/**
 * What asks a server has to go on while a test holds the clock: Node's HTTP client, which uses these two for its answers
 * and idle connections, and the reader of long answers. The built-in store needs neither of them. So their calls keep to
 * the real clock, also when a test moves the time by minutes or counts the timers that are left.
 */
const ASKS_A_SERVER = /node:internal\/deps\/undici|\/packages\/storage\/(?:src|dist)\/sparql-tsv-query-result/;
const useFakeTimers = vi.useFakeTimers;
vi.useFakeTimers = (...config) => {
  useFakeTimers.apply(vi, config);
  for (const [name, real] of Object.entries({ setTimeout: realTimeout, setImmediate: nextTurn })) {
    const faked = globalThis[name];
    if (faked === real || faked.leavesTheServerAlone) continue;
    const mixed = function mixed(...args) {
      const caller = new Error().stack?.split('\n')[2] ?? '';
      return (ASKS_A_SERVER.test(caller) ? real : faked).apply(this, args);
    };
    globalThis[name] = Object.defineProperties(mixed, {
      ...Object.getOwnPropertyDescriptors(faked), leavesTheServerAlone: { value: true },
    });
  }
  return vi;
};

afterAll(async () => {
  const names = state.made.splice(0);
  // One of them is the address that every file gets, and a test may have made some itself.
  const namespaces = Math.max(names.length - 1, state.asked ? 1 : 0);
  const file = globalThis.__vitest_worker__?.filepath ?? '?';
  appendFileSync(process.env.BLAZEGRAPH_TESTS_USE, `${JSON.stringify({ file, namespaces, makeMs: state.tookMs, ms: now() - began })}\n`);
  // One after the other, for the sake of the file that runs beside this one. What is left when the time is over goes away
  // with the machine.
  const until = now() + 100_000;
  for (const name of names) {
    if (now() > until) break;
    await fetch(`${process.env.BLAZEGRAPH_TESTS_SERVER}/namespace/${name}`, { method: 'DELETE', signal: AbortSignal.timeout(60_000) })
      .then((answer) => answer.arrayBuffer()).catch(() => { /* It stays until then, too. */ });
  }
}, 180_000);
