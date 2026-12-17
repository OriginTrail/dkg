/**
 * A builder process for the restart lane, run as its own process with `node --import tsx`. It builds
 * one context graph's whole verifiable-memory read graph, one member graph per copy batch. It prints
 * `batch <n> <member graphs>` before copy batch n goes to the store and `returned <n>` once the store
 * answered. With DKG_KILL_FLUSH=1 it then flushes the store to its file and prints `flushed <n>`. After
 * copy batch DKG_KILL_BATCHES it stops and waits to be killed.
 *
 * DKG_KILL_BACKEND is `blazegraph` (with DKG_KILL_URL) or `oxigraph` (with DKG_KILL_PATH, a persistent
 * store, which dumps itself shortly after each write). DKG_KILL_CG names the context graph. With
 * DKG_KILL_CHECKPOINT_MS the build records its progress at most that often, 0 after every copy batch.
 * DKG_KILL_DATA_DIR is the data directory whose journal takes the marks the store refuses, as a start-up in
 * it makes it: the records of progress name it.
 */
import { MemoryLayer, readScope } from '@origintrail-official/dkg-core';
import { guardReadGraphPartition } from '../../src/read-graph-partition-store.js';
import { useReadGraphMarkJournal } from '../../src/read-graph/mark-journal.js';
import { wrapReadGraphLayer } from '../../src/read-graph/read-graph-store.js';
import { buildReadGraph } from '../../src/read-graph/rebuild.js';
import { openKillWriterStore } from './kill-writer-store.js';

const contextGraphId = process.env.DKG_KILL_CG;
if (!contextGraphId) throw new Error('DKG_KILL_CG is required');
const stopAfter = Number(process.env.DKG_KILL_BATCHES);
if (!Number.isSafeInteger(stopAfter) || stopAfter < 1) throw new Error('DKG_KILL_BATCHES must name a copy batch by its number');
const flushEach = process.env.DKG_KILL_FLUSH === '1';
const checkpointMs = process.env.DKG_KILL_CHECKPOINT_MS === undefined ? undefined : Number(process.env.DKG_KILL_CHECKPOINT_MS);
if (checkpointMs !== undefined && !(checkpointMs >= 0)) throw new Error('DKG_KILL_CHECKPOINT_MS must be a number of milliseconds');

const { adapter, config } = openKillWriterStore();

// A copy batch is one fenced update naming its member graphs in a VALUES list: announce it at the adapter.
let copies = 0;
const update = adapter.update!.bind(adapter);
adapter.update = async (sparql, options) => {
  if (!sparql.includes('VALUES ?g')) return update(sparql, options);
  copies += 1;
  const n = copies;
  const graphs = [...(/VALUES \?g \{([^}]*)\}/.exec(sparql)?.[1] ?? '').matchAll(/<([^>]+)>/g)].map(match => match[1]);
  process.stdout.write(`batch ${n} ${graphs.join(' ')}\n`);
  await update(sparql, options);
  process.stdout.write(`returned ${n}\n`);
  if (flushEach) {
    // An explicit flush: once it returns, the store's file holds this batch.
    await adapter.flush!();
    process.stdout.write(`flushed ${n}\n`);
  }
  // No batch after this one: hold the lock and wait for the kill.
  if (n >= stopAfter) await new Promise(() => setInterval(() => undefined, 60_000));
};

// A verifiable-memory read graph's membership does not depend on a working-memory identity, so the process needs none.
const layer = wrapReadGraphLayer(adapter, config);
if (process.env.DKG_KILL_DATA_DIR) useReadGraphMarkJournal(layer.runtime, process.env.DKG_KILL_DATA_DIR);
const store = guardReadGraphPartition(layer);
await buildReadGraph(
  { store, batching: { graphsPerBatch: 1, maxGraphsPerBatch: 1, pauseRatio: 0, ...(checkpointMs === undefined ? {} : { checkpointMs }) } },
  { scope: readScope(contextGraphId), layer: MemoryLayer.VerifiableMemory },
);
process.stdout.write('finished\n');
await new Promise(() => setInterval(() => undefined, 60_000));
