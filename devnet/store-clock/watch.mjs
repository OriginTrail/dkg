// watch.mjs: says what the two nodes of one test case still wait for. The case itself is changed only where watch-plugin.mjs says so.
// $WATCH_MODE stopped: the test clock stands still while the case waits, as in the repository. After $WATCH_STUCK_MS real milliseconds the open work is written down and the clock goes on.
// $WATCH_MODE real: no test clock at all, every wait takes its real time.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
const { now } = Date, realTimeout = globalThis.setTimeout, clearReal = globalThis.clearTimeout, REAL = process.env.WATCH_MODE === 'real', STUCK_MS = Number(process.env.WATCH_STUCK_MS || 40_000);
const sleep = (ms) => new Promise((next) => { realTimeout(next, ms); });
const began = now(), write = (event) => appendFileSync(join(process.env.LANE_OUT, 'watch.jsonl'), `${JSON.stringify({ run: process.env.WATCH_RUN, at: now() - began, ...event })}\n`);
let vi, faked = false, fakeFrom = 0, timers = new Map(), id = 0, nodes = {}, open = new Map(), lines = [], title = '', restore = () => {};
const clock = () => (faked ? Date.now() - fakeFrom : null);
const where = () => new Error().stack.split('\n').slice(3).map((l) => l.trim().replace(/^at /, '').replace(/^(.*?)\(?(?:file:\/\/)?\/.*\/packages\//, '$1(').replace(/\?.*?(:\d+:\d+)/, '$1')).filter((l) => !/node_modules|watch\.mjs|node:internal/.test(l)).slice(0, 4);
const keyOf = (key) => String(key).replaceAll('\0', ' | ').slice(0, 220);
/** What is open now: the nodes' background work by key, the timers of the test clock that have not fired, and the last log lines. */
const state = () => ({ clock: clock(), work: [...open.values()], timers: [...timers.values()].filter((t) => t.ms < 3_600_000).slice(0, 60), lines: lines.slice(-50) });

export const watch = {
  begin(name) { title = name; faked = false; timers = new Map(); open = new Map(); lines = []; nodes = {}; write({ title, event: 'begin' }); },
  /** From here on, notes the background work and the log lines of these nodes. */
  nodes(given) {
    nodes = given;
    for (const [name, agent] of Object.entries(nodes)) {
      const owner = agent.rfc64BackgroundWorkDispatcherV1, schedule = owner.scheduleKeyed.bind(owner);
      owner.scheduleKeyed = (key, work) => schedule(key, async (signal) => {
        const token = ++id, one = { node: name, key: keyOf(key), since: now() - began, clock: clock() };
        open.set(token, one); write({ title, event: 'work begins', ...one });
        try { return await work(signal); } catch (error) { write({ title, event: 'work fails', ...one, error: String(error?.message ?? error).slice(0, 300) }); throw error; }
        finally { open.delete(token); write({ title, event: 'work ends', node: name, key: one.key, clock: clock(), ms: now() - began - one.since }); }
      });
      for (const level of ['debug', 'info', 'warn', 'error']) {
        const log = agent.log, real = log?.[level]?.bind(log); if (!real) continue;
        log[level] = (ctx, message, ...rest) => { lines.push(`${now() - began} ${clock() ?? ''} ${name} ${level} ${String(message).slice(0, 260)}`); if (lines.length > 400) lines.splice(0, 200); return real(ctx, message, ...rest); };
      }
    }
  },
  fake(given) {
    vi = given; if (REAL) return;
    vi.useFakeTimers(); faked = true; fakeFrom = Date.now();
    const set = globalThis.setTimeout, clear = globalThis.clearTimeout;
    globalThis.setTimeout = Object.assign(function watched(run, ms = 0, ...rest) {
      const token = ++id, handle = set((...args) => { timers.delete(token); return run(...args); }, ms, ...rest);
      timers.set(token, { ms, due: clock() + Number(ms), from: where() }); handle.watchToken = token; return handle;
    }, set);
    restore = () => { globalThis.setTimeout = set; globalThis.clearTimeout = clear; };
    globalThis.clearTimeout = (handle) => { if (handle?.watchToken) timers.delete(handle.watchToken); return clear(handle); };
  },
  /** `least`: how long the real clock runs instead, so that a slow store has answered. */
  async advance(ms, least) {
    const from = now(); write({ title, event: 'clock moves', ms, clock: clock() });
    if (REAL) await sleep(Math.max(ms, least)); else await vi.advanceTimersByTimeAsync(ms);
    write({ title, event: 'clock moved', ms, clock: clock(), took: now() - from, work: [...open.values()], due: [...timers.values()].filter((t) => t.ms < 3_600_000).map((t) => t.due) });
  },
  real() { if (REAL) return; const lost = [...timers.values()].filter((t) => t.ms < 3_600_000); if (faked) { restore(); vi.useRealTimers(); write({ title, event: 'test clock ends', lost }); } faked = false; },
  /** Waits as the case does. One that does not end is written down, and then the test clock goes on. */
  async wait(name, promise) {
    const from = now(), first = clock(); let done = false, stuck = false;
    const ended = Promise.resolve(promise).finally(() => { done = true; }); ended.catch(() => {});
    let timer; await Promise.race([ended.catch(() => {}), new Promise((next) => { timer = realTimeout(next, STUCK_MS); })]); clearReal(timer);
    if (!done) {
      stuck = true; write({ title, event: 'STUCK', wait: name, ...state() });
      for (let i = 0; faked && !done && i < 1_500 && now() - from < STUCK_MS + 90_000; i += 1) { await vi.advanceTimersByTimeAsync(250); await sleep(20); }
      for (let i = 0; !faked && !done && i < 60; i += 1) await sleep(1_000);
      write({ title, event: done ? 'ends once the clock goes on' : 'STILL STUCK', wait: name, clockMoved: faked ? clock() - first : null, ...(done ? {} : state()) });
    }
    if (!done) throw new Error(`the wait for ${name} did not end`);
    const answer = await ended; write({ title, event: 'waited', wait: name, took: now() - from, stuck }); return answer;
  },
};
