/**
 * The namespaces of one test file. A test opens its store without waiting for it, so a namespace is made while everything
 * else stands still. `setup.mjs` deletes them after the file.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

// Tests put clocks of their own in place of Date.now.
const { now } = Date;
/** The server with its path, such as http://127.0.0.1:9999/bigdata. */
const SERVER = process.env.BLAZEGRAPH_TESTS_SERVER;
export const NAME = /^blazegraph-tests-[0-9a-f-]{36}$/;
const OURS = /\/namespace\/blazegraph-tests-[0-9a-f-]{36}\/sparql(?:\?|$)/;

/** One for all copies of this module in a test process: `src` and `dist` may both be loaded. */
export const state = globalThis[Symbol.for('blazegraph-tests')] ??= { made: [], paths: new Map(), tookMs: 0, open: 0, calls: 0, asked: false };

/** The address of a new namespace, or of the one that this path already has, as for a file that is opened again. */
export function namespaceFor(path, options, xml) {
  const file = path && resolve(String(path));
  const known = file && state.paths.get(file);
  if (known) return known;
  if (file && existsSync(file)) throw new Error('This test reads a file of the built-in store');
  if (options.readOnly) throw new Error('This test opens a new store for reading only');
  const name = `blazegraph-tests-${randomUUID()}`;
  const from = now();
  execFileSync('curl', ['-sS', '--fail', '--max-time', '60', '-o', '/dev/null', '-H', 'Content-Type: application/xml',
    '--data-binary', '@-', `${SERVER}/namespace`], { input: xml(name), stdio: ['pipe', 'ignore', 'pipe'] });
  state.tookMs += now() - from;
  state.made.push(name);
  const url = `${SERVER}/namespace/${name}/sparql`;
  if (file) state.paths.set(file, url);
  return url;
}

/**
 * The `fetch` of the storage package's adapters (`store-plugin.mjs`). A request to one of our namespaces takes Node's own,
 * and every other one what stands in its place now, such as the answers that a test gives. So does the namespace whose
 * address a test file gets: what a test puts in front of that server is meant for it.
 */
export function fetchForStore(url, init) {
  if (String(url).startsWith(SERVER)) state.asked = true;
  const node = globalThis[Symbol.for('blazegraph-tests-node')];
  const given = process.env.BLAZEGRAPH_TEST_URL;
  if (!node || !OURS.test(String(url)) || (given && String(url).startsWith(given))) return globalThis.fetch(url, init);
  const { signal } = init ?? {};
  if (!signal || signal instanceof node.AbortSignal) return node.fetch(url, init);
  // Node's fetch takes no signal of a browser environment.
  const own = new node.AbortController();
  const stop = () => own.abort(signal.reason);
  if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
  return node.fetch(url, { ...init, signal: own.signal });
}

/** Counts the calls that wait for the server, so that a clock moved by a test can wait for them (`setup.mjs`). */
export function countOpenCalls(target, source) {
  for (const [name, { value }] of Object.entries(Object.getOwnPropertyDescriptors(source))) {
    if (name === 'constructor' || typeof value !== 'function') continue;
    const counted = function counted(...args) {
      const answer = value.apply(this, args);
      if (!(answer instanceof Promise)) return answer;
      state.open += 1;
      const id = state.seq = (state.seq ?? 0) + 1;
      (state.names ??= new Map()).set(id, `${name} ${args.map((a) => typeof a === 'string' ? a.replace(/\s+/g, ' ').slice(0, 90) : a?.source ?? '').join(' ')}`);
      state.calls += 1;
      // The caller gets this promise, so a call that fails unheard still shows.
      return answer.finally(() => { state.open -= 1; state.names.delete(id); });
    };
    Object.defineProperty(target, name, { configurable: true, writable: true, value: counted });
  }
}
