// SPDX-License-Identifier: Apache-2.0
import { writeSync } from 'node:fs';
import { OxigraphStore } from '../../dist/adapters/oxigraph.js';

const [path, phase] = process.argv.slice(2);
const store = new OxigraphStore(path);
const quad = subject => ({ subject, predicate: 'urn:value', object: '"saved"', graph: 'urn:graph' });
await store.insert([quad('urn:first')]);
await store.flush();
await store.insert([quad('urn:second')]);
if (phase === 'flushed') await store.flush();
// Report readiness synchronously and stop dispatching timers. The parent kills
// this process between complete snapshots, without a race against the 50 ms floor.
writeSync(1, 'crash-ready\n');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
