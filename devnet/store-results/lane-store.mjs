// lane-store.mjs: the namespaces of one test file. They are made while a store is opened, which is synchronous in the tests, and deleted after the file (lane-setup.mjs).
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
// Tests put clocks of their own in place of Date.now.
const { now } = Date, BASE = process.env.LANE_BLAZEGRAPH; // …/bigdata
const lane = globalThis[Symbol.for('store-lane')] ??= { made: [], paths: new Map(), ms: 0, open: 0 };
export const laneState = lane;
export function laneNamespace(path, options, xml) {
  const key = path && resolve(String(path)), known = key && lane.paths.get(key);
  if (known) return known;
  if (key && existsSync(key)) throw new Error(`STORE-LANE: this store would read the file ${key} of the embedded store`);
  if (options.readOnly) throw new Error('STORE-LANE: this store would be opened for reading only');
  const name = `store-results-${randomUUID()}`, began = now();
  execFileSync('curl', ['-sS', '--fail', '--max-time', '60', '-o', '/dev/null', '-H', 'Content-Type: application/xml', '--data-binary', '@-', `${BASE}/namespace`], { input: xml(name), stdio: ['pipe', 'ignore', 'pipe'] });
  lane.ms += now() - began; lane.made.push(name);
  const url = `${BASE}/namespace/${name}/sparql`; if (key) lane.paths.set(key, url);
  return url;
}
/** Counts the calls that wait for the server, so that a clock moved by a test can wait for them (lane-setup.mjs). */
export function laneCounted(own, base) {
  for (const [name, { value }] of Object.entries(Object.getOwnPropertyDescriptors(base))) {
    if (name === 'constructor' || typeof value !== 'function') continue;
    Object.defineProperty(own, name, { configurable: true, writable: true, value(...args) {
      const answer = value.apply(this, args);
      if (typeof answer?.then === 'function') { const done = () => { lane.open -= 1; }; lane.open += 1; answer.then(done, done); }
      return answer;
    } });
  }
}
