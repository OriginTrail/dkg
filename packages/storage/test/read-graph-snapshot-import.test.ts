// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { MemoryLayer, readGraphIri, readGraphStateGraphIri, readScope } from '@origintrail-official/dkg-core';
import { BlazegraphStore, OxigraphStore, OxigraphWorkerStore, ReadGraphBuilder, repairReadGraph, readGraphMembership, ReadGraphStore, readGraphBackendRuntime, buildReadGraph, withReadGraphSnapshotImport } from '../src/index.js';
import { readStoredReadGraphBuildProgress } from '../src/read-graph/build-progress.js';
import { markReadGraphDirty } from '../src/read-graph/rebuild.js';
import { isReadGraphSnapshotImportHeld } from '../src/read-graph/snapshot-import-state.js';
import { parseReadGraphStateRows, readGraphStateRowQuery, readGraphStateReset } from '../src/read-graph/state.js';
import { AGENT, layerFixture, layeredStore, q, readyRow, expectLayerUnions } from './helpers/read-graph-layer-conformance.js';
import { copiedGraphs } from './helpers/read-graph-build-resume.js';

const endpoint = process.env.BLAZEGRAPH_TEST_URL;
if (process.env.DKG_REQUIRE_BLAZEGRAPH === '1' && !endpoint) throw new Error('Blazegraph endpoint required');
// A case takes up to 3.7 s against a live server in passing CI runs, and slow bursts there have pushed single
// cases past vitest's 5 s default. Live runs get more time; in-memory runs keep the default.
const LIVE_TIMEOUT_MS = endpoint ? 30_000 : undefined;
async function fixture(serial = true, backend: 'embedded' | 'worker' | 'blazegraph' = endpoint ? 'blazegraph' : 'embedded') {
  const live = backend === 'blazegraph';
  const raw = live ? new BlazegraphStore(endpoint!) : backend === 'worker' ? new OxigraphWorkerStore() : new OxigraphStore();
  if (!serial) Object.defineProperty(raw, 'readGraphCapabilities', { value: { ...raw.readGraphCapabilities, serialUpdates: false } });
  const f = layerFixture(`bulk-import-${randomUUID()}`);
  const { layer, store } = await layeredStore(raw, { backend: live ? 'blazegraph' : 'oxigraph' }, f, true);
  const graph = (n: number, sub = '') => `${f.root}${sub ? '/' + sub : ''}/_shared_memory/${AGENT}/${100 + n}`;
  const put = (n: number, sub = '') => store.replaceGraph!(graph(n, sub), [q(`urn:bulk:${n}`, `"${n}"`, graph(n, sub))]);
  const fill = async (n: number) => { for (let i = 1; i <= n; i++) await put(i); };
  const state = async (readGraph = f.readGraphs.wholeSwm) => {
    const result = await raw.query(readGraphStateRowQuery(readGraph));
    return parseReadGraphStateRows(result.type === 'bindings' ? result.bindings : []).rows[0];
  };
  const rebuild = () => buildReadGraph({ store: layer, batching: { pauseRatio: 0 } }, { scope: readScope(f.contextGraphId), layer: MemoryLayer.SharedWorkingMemory });
  const cleanup = async () => {
    vi.restoreAllMocks();
    if (live) await raw.update!([...Object.values(f.readGraphs), readGraphIri({ scope: readScope(f.contextGraphId, 'code'), layer: MemoryLayer.SharedWorkingMemory }), readGraphStateGraphIri(f.contextGraphId),
      ...(await raw.listGraphs()).filter(g => g.startsWith(f.root))].map(g => `DROP SILENT GRAPH <${g}>`).join('; '));
    await raw.close();
  };
  return { ...f, raw, layer, store, graph, put, fill, state, rebuild, cleanup };
}

it('keeps small imports incremental and wakes once only after real writes', async () => {
  const f = await fixture(); const wake = vi.fn();
  try {
    await withReadGraphSnapshotImport(f.store, f.contextGraphId, async () => {}, wake);
    expect(wake).not.toHaveBeenCalled();
    await withReadGraphSnapshotImport(f.store, f.contextGraphId, async () => {
      await f.fill(4);
      expect((await f.state())?.state).toBe('ready');
      expect(isReadGraphSnapshotImportHeld(f.layer.runtime, f.readGraphs.wholeSwm)).toBe(false);
      expect(wake).not.toHaveBeenCalled();
      await expectLayerUnions(f.raw, f.layer, f, 'small import');
    }, wake);
    expect(wake).toHaveBeenCalledOnce();
  } finally { await f.cleanup(); }
}, LIVE_TIMEOUT_MS);

it('invalidates SWM but maintains VM in the same write after the import threshold', async () => {
  const f = await fixture();
  try {
    await withReadGraphSnapshotImport(f.store, f.contextGraphId, async () => {
      await f.fill(16);
      await f.store.insert([
        q('urn:mixed:shared', '"shared"', f.graph(17)),
        q('urn:mixed:verified', '"verified"', f.graphs[1]!),
      ]);
      const { wholeSwm, wholeVm } = f.readGraphs;
      expect((await f.state(wholeSwm))?.state).toBe('dirty');
      expect((await f.state(wholeVm))?.state).toBe('ready');
      expect(isReadGraphSnapshotImportHeld(f.layer.runtime, wholeSwm)).toBe(true);
      expect(isReadGraphSnapshotImportHeld(f.layer.runtime, wholeVm)).toBe(false);
      expect(await f.raw.query(`ASK { GRAPH <${wholeSwm}> { <urn:mixed:shared> ?p ?o } }`)).toMatchObject({ value: false });
      expect(await f.raw.query(`ASK { GRAPH <${wholeVm}> { <urn:mixed:verified> ?p ?o } }`)).toMatchObject({ value: true });
    }, () => {});
    expect((await f.rebuild()).outcome).toBe('done');
    await expectLayerUnions(f.raw, f.layer, f, 'mixed import');
  } finally { await f.cleanup(); }
});

it('marks bulk writes dirty atomically and rebuilds their exact union once after the round', async () => {
  const f = await fixture(); const wake = vi.fn();
  try {
    await withReadGraphSnapshotImport(f.store, f.contextGraphId, async () => {
      await f.fill(16);
      expect((await f.state())?.state).toBe('ready');
      await f.put(17);
      expect((await f.state())?.state).toBe('dirty');
      expect((await f.state(f.readGraphs.wholeVm))?.state).toBe('ready');
      expect(isReadGraphSnapshotImportHeld(f.layer.runtime, f.readGraphs.wholeSwm)).toBe(true);
      expect((await f.rebuild()).outcome).toBe('deferred');
      const rows = await f.raw.query(`SELECT ?s WHERE { GRAPH <${f.readGraphs.wholeSwm}> { ?s ?p ?o } FILTER(?s = <urn:bulk:17>) }`);
      expect(rows.type === 'bindings' && rows.bindings).toEqual([]);
    }, wake);
    expect(wake).toHaveBeenCalledOnce();
    expect(isReadGraphSnapshotImportHeld(f.layer.runtime, f.readGraphs.wholeSwm)).toBe(false);
    expect((await f.rebuild()).outcome).toBe('done');
    await expectLayerUnions(f.raw, f.layer, f, 'rebuilt bulk import');
  } finally { await f.cleanup(); }
}, LIVE_TIMEOUT_MS);

it('keeps ordinary maintenance on an adapter that cannot serialize update transactions', async () => {
  const f = await fixture(false);
  try {
    await withReadGraphSnapshotImport(f.store, f.contextGraphId, () => f.fill(20), () => {});
    expect((await f.state())?.state).toBe('ready');
    expect(isReadGraphSnapshotImportHeld(f.layer.runtime, f.readGraphs.wholeSwm)).toBe(false);
    await expectLayerUnions(f.raw, f.layer, f, 'snapshot-isolated fallback');
  } finally { await f.cleanup(); }
}, LIVE_TIMEOUT_MS);

it('dirties an external bulk row before deleting only the named stored blank node', async () => {
  const f = await fixture(true, 'embedded');
  const member = f.graph(17);
  const readGraph = f.readGraphs.wholeSwm;
  const pointers = async () => {
    const result = await f.raw.query(`SELECT ?o WHERE { GRAPH <${member}> { <urn:pointer> ?p ?o } }`);
    return (result.type === 'bindings' ? result.bindings : []).map(row => row.o!).sort();
  };
  try {
    await withReadGraphSnapshotImport(f.store, f.contextGraphId, async () => {
      await f.fill(16);
      await f.raw.insert([q('urn:pointer', '_:target', member), q('urn:pointer', '_:twin', member)]);
      const [named, twin] = await pointers();
      expect(named).toMatch(/^_:/);
      expect(twin).toMatch(/^_:/);
      const other = new ReadGraphStore(f.raw, readGraphBackendRuntime(undefined), 'oxigraph');
      await buildReadGraph({ store: other, batching: { pauseRatio: 0 } },
        { scope: readScope(f.contextGraphId), layer: MemoryLayer.SharedWorkingMemory });
      f.layer.runtime.mirror.remove(readGraph);
      expect((await f.state())?.state).toBe('ready');
      await f.store.deleteByPattern({ graph: member, subject: 'urn:pointer', object: named! });
      expect(await pointers()).toEqual([twin]);
      expect((await f.state())?.state).toBe('dirty');
      expect(isReadGraphSnapshotImportHeld(f.layer.runtime, readGraph)).toBe(true);
    }, () => {});
    expect(isReadGraphSnapshotImportHeld(f.layer.runtime, readGraph)).toBe(false);
  } finally { await f.cleanup(); }
});

it('fences subgraph rows created by another process after the importer cached its local state', async () => {
  const f = await fixture();
  const sub = readGraphIri({ scope: readScope(f.contextGraphId, 'code'), layer: MemoryLayer.SharedWorkingMemory });
  try {
    await withReadGraphSnapshotImport(f.store, f.contextGraphId, async () => {
      await f.fill(17);
      f.layer.runtime.mirror.remove(sub);
      // Independently published while the importer holds no local row for it.
      await f.raw.update!(readGraphStateReset(readyRow(sub)));
      await f.put(18, 'code');
      expect((await f.state(sub))?.state).toBe('dirty');
      expect((await f.state())?.state).toBe('dirty');
    }, () => {});
    const other = new ReadGraphStore(f.raw, readGraphBackendRuntime(undefined), endpoint ? 'blazegraph' : 'oxigraph');
    await buildReadGraph({ store: other, batching: { pauseRatio: 0 } }, { scope: readScope(f.contextGraphId, 'code'), layer: MemoryLayer.SharedWorkingMemory });
    expect((await f.state(sub))?.state).toBe('ready');
    const rows = await f.raw.query(`ASK { GRAPH <${sub}> { <urn:bulk:18> ?p ?o } }`);
    expect(rows).toMatchObject({ type: 'boolean', value: true });
  } finally { await f.cleanup(); }
}, LIVE_TIMEOUT_MS);

it('preserves concurrent ordinary inserts and deletes across the final rebuild', async () => {
  const f = await fixture();
  let enter!: () => void; const entered = new Promise<void>(resolve => { enter = resolve; });
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let importing: Promise<void> | undefined;
  try {
    importing = withReadGraphSnapshotImport(f.store, f.contextGraphId, async () => { await f.fill(17); enter(); await gate; await f.put(18); }, () => {});
    await entered;
    await f.store.dropGraph(f.graph(1));
    await f.put(50);
    release(); await importing;
    await f.rebuild();
    await expectLayerUnions(f.raw, f.layer, f, 'ordinary writers retained');
    expect(await f.raw.query(`ASK { GRAPH <${f.readGraphs.wholeSwm}> { <urn:bulk:1> ?p ?o } }`)).toMatchObject({ type: 'boolean', value: false });
  } finally { release(); await importing; await f.cleanup(); }
}, LIVE_TIMEOUT_MS);

it('retains a dirty generation and wakes recovery when an import fails after a committed write', async () => {
  const f = await fixture(); const wake = vi.fn();
  try {
    await expect(withReadGraphSnapshotImport(f.store, f.contextGraphId, async () => {
      await f.fill(17); throw new Error('round interrupted');
    }, wake)).rejects.toThrow('round interrupted');
    expect((await f.state())?.state).toBe('dirty');
    expect(wake).toHaveBeenCalledOnce();
    await f.rebuild();
    await expectLayerUnions(f.raw, f.layer, f, 'failed round recovery');
  } finally { await f.cleanup(); }
}, LIVE_TIMEOUT_MS);

it('shares the outer scope for nested imports of the same graph', async () => {
  const f = await fixture(); const outer = vi.fn(); const nested = vi.fn();
  try {
    await withReadGraphSnapshotImport(f.store, f.contextGraphId, async () => {
      await f.fill(16);
      await withReadGraphSnapshotImport(f.store, f.contextGraphId, () => f.put(17), nested);
      expect((await f.state())?.state).toBe('dirty');
      expect(isReadGraphSnapshotImportHeld(f.layer.runtime, f.readGraphs.wholeSwm)).toBe(true);
      expect(outer).not.toHaveBeenCalled();
    }, outer);
    expect(outer).toHaveBeenCalledOnce(); expect(nested).not.toHaveBeenCalled();
  } finally { await f.cleanup(); }
}, LIVE_TIMEOUT_MS);

it('invalidates an external rebuild again in the same request as each later skipped mutation', async () => {
  const f = await fixture();
  try {
    await withReadGraphSnapshotImport(f.store, f.contextGraphId, async () => {
      await f.fill(17);
      const other = new ReadGraphStore(f.raw, readGraphBackendRuntime(undefined), endpoint ? 'blazegraph' : 'oxigraph');
      await buildReadGraph({ store: other, batching: { pauseRatio: 0 } }, { scope: readScope(f.contextGraphId), layer: MemoryLayer.SharedWorkingMemory });
      const published = await f.state();
      expect(published?.state).toBe('ready');
      await f.put(18);
      const after = await f.state();
      expect(after?.state).toBe('dirty');
      expect(after!.generation).toBeGreaterThan(published!.generation);
    }, () => {});
    await f.rebuild();
    await expectLayerUnions(f.raw, f.layer, f, 'external rebuild superseded');
  } finally { await f.cleanup(); }
}, LIVE_TIMEOUT_MS);

it('wakes after a replace committed but its wrapper threw, while preserving durable dirty evidence', async () => {
  const f = await fixture(); const wake = vi.fn();
  try {
    await expect(withReadGraphSnapshotImport(f.store, f.contextGraphId, async () => {
      await f.fill(16);
      const replace = f.raw.replaceGraph!.bind(f.raw);
      vi.spyOn(f.raw, 'replaceGraph').mockImplementation(async (...args) => { await replace(...args); throw new Error('response lost after commit'); });
      await f.put(17);
    }, wake)).rejects.toThrow('response lost after commit');
    expect(wake).toHaveBeenCalledOnce();
    expect((await f.state())?.state).toBe('dirty');
    expect(await f.raw.query(`ASK { GRAPH <${f.graph(17)}> { <urn:bulk:17> ?p ?o } }`)).toMatchObject({ type: 'boolean', value: true });
    vi.restoreAllMocks();
    await f.rebuild();
    await expectLayerUnions(f.raw, f.layer, f, 'indeterminate mutation recovered');
  } finally { await f.cleanup(); }
}, LIVE_TIMEOUT_MS);

it('retains the hold until both independent imports of one graph have drained', async () => {
  const f = await fixture(); const wake = vi.fn();
  const releases: Array<() => void> = [];
  const entered: Promise<void>[] = [];
  const running: Promise<void>[] = [];
  try {
    for (let round = 0; round < 2; round++) {
      let enter!: () => void; entered.push(new Promise(resolve => { enter = resolve; }));
      const gate = new Promise<void>(resolve => { releases.push(resolve); });
      running.push(withReadGraphSnapshotImport(f.store, f.contextGraphId, async () => {
        await f.fill(17); enter(); await gate;
      }, wake));
    }
    await Promise.all(entered);
    releases[0]!(); await running[0];
    expect(isReadGraphSnapshotImportHeld(f.layer.runtime, f.readGraphs.wholeSwm)).toBe(true);
    expect((await f.rebuild()).outcome).toBe('deferred');
    releases[1]!(); await running[1];
    expect(isReadGraphSnapshotImportHeld(f.layer.runtime, f.readGraphs.wholeSwm)).toBe(false);
    expect(wake).toHaveBeenCalledTimes(2);
    await f.rebuild();
    await expectLayerUnions(f.raw, f.layer, f, 'concurrent imports complete');
  } finally { releases.forEach(release => release()); await Promise.allSettled(running); await f.cleanup(); }
}, LIVE_TIMEOUT_MS);

it('drains writes already started by a failing round before releasing its build hold', async () => {
  const f = await fixture(); const wake = vi.fn();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let reached!: () => void;
  const waiting = new Promise<void>(resolve => { reached = resolve; });
  const drains: Promise<unknown>[] = [];
  let finished = false;
  try {
    const round = withReadGraphSnapshotImport(f.store, f.contextGraphId, async () => {
      await f.fill(17);
      const replace = f.raw.replaceGraph!.bind(f.raw);
      vi.spyOn(f.raw, 'replaceGraph').mockImplementation(async (...args) => {
        await replace(...args); reached(); await gate;
        throw new Error('committed replacement response lost');
      });
      drains.push(Promise.allSettled([f.put(18)]));
      throw new Error('round failed while a write was active');
    }, wake).finally(() => { finished = true; });
    drains.push(Promise.allSettled([round]));
    await waiting;
    expect(finished).toBe(false);
    expect(wake).not.toHaveBeenCalled();
    expect(isReadGraphSnapshotImportHeld(f.layer.runtime, f.readGraphs.wholeSwm)).toBe(true);
    release();
    await expect(round).rejects.toThrow('round failed while a write was active');
    expect(wake).toHaveBeenCalledOnce();
    expect(isReadGraphSnapshotImportHeld(f.layer.runtime, f.readGraphs.wholeSwm)).toBe(false);
    expect((await f.state())?.state).toBe('dirty');
    expect((await f.rebuild()).outcome).toBe('done');
    await expectLayerUnions(f.raw, f.layer, f, 'drained failed import');
  } finally { release(); await Promise.all(drains); await f.cleanup(); }
}, LIVE_TIMEOUT_MS);

it('uses the same atomic bulk path through the Oxigraph worker', async () => {
  const f = await fixture(true, 'worker');
  try {
    await withReadGraphSnapshotImport(f.store, f.contextGraphId, async () => {
      await f.fill(20);
      expect((await f.state())?.state).toBe('dirty');
    }, () => {});
    expect((await f.rebuild()).outcome).toBe('done');
    await expectLayerUnions(f.raw, f.layer, f, 'worker bulk import');
  } finally { await f.cleanup(); }
});

it('keeps background jobs and repair out of a held import, then builds immediately without retry backoff', async () => {
  const f = await fixture();
  const key = { scope: readScope(f.contextGraphId), layer: MemoryLayer.SharedWorkingMemory };
  const builder = new ReadGraphBuilder({ store: f.store, wanted: () => [key], batching: { pauseRatio: 0 }, now: () => 100 });
  try {
    await withReadGraphSnapshotImport(f.store, f.contextGraphId, async () => {
      await f.fill(20);
      builder.request(); await builder.whenIdle();
      expect(builder.status()).toMatchObject({ pending: 0, retrying: [], lastJob: undefined });
      expect((await repairReadGraph({ store: f.store }, key, { joined: [], leaving: [], membership: readGraphMembership(key, f.registry, f.layer.runtime.workingMemoryIdentity) })).outcome).toBe('deferred');
      expect((await f.state())?.state).toBe('dirty');
    }, () => builder.request());
    await builder.whenIdle();
    expect(builder.status()).toMatchObject({ pending: 0, retrying: [], lastJob: { outcome: 'done' } });
    await expectLayerUnions(f.raw, f.layer, f, 'one post-import background build');
  } finally { await builder.close(); await f.cleanup(); }
}, LIVE_TIMEOUT_MS);

it('starts over a stopped build whose member graph a suppressed import write changed, whatever the build recorded', async () => {
  const f = await fixture();
  const key = { scope: readScope(f.contextGraphId), layer: MemoryLayer.SharedWorkingMemory };
  const batching = { pauseRatio: 0, graphsPerBatch: 1, maxGraphsPerBatch: 1, checkpointMs: 0 };
  const update = f.raw.update!.bind(f.raw);
  try {
    await f.fill(6);
    await markReadGraphDirty({ store: f.layer }, f.readGraphs.wholeSwm);
    // The build stops after it has copied a member graph of the import, with a record of its copies.
    const copied: string[] = [];
    vi.spyOn(f.raw, 'update').mockImplementation(async (sparql, options) => {
      const graphs = copiedGraphs(sparql);
      if (graphs !== undefined && copied.length >= 2 && copied.some((graph) => graph.startsWith(f.graph(0).replace(/100$/, '')))) {
        throw new Error('connection reset');
      }
      await update(sparql, options);
      copied.push(...(graphs ?? []));
    });
    await expect(buildReadGraph({ store: f.layer, batching }, key)).rejects.toThrow('connection reset');
    vi.restoreAllMocks();
    const stopped = await f.state();
    expect((await readStoredReadGraphBuildProgress(f.raw, f.readGraphs.wholeSwm))?.generation).toBe(stopped!.generation);
    // A large import: its seventeenth write changes a member graph the build copied, and is not maintained.
    const member = copied.find((graph) => graph.startsWith(f.graph(0).replace(/100$/, '')))!;
    await withReadGraphSnapshotImport(f.store, f.contextGraphId, async () => {
      for (let n = 21; n <= 36; n++) await f.put(n);
      await f.store.replaceGraph!(member, [q('urn:bulk:changed', '"changed"', member)]);
    }, () => {});
    expect(await f.state()).toMatchObject({ state: 'dirty', generation: stopped!.generation + 1 });
    const sent: string[] = [];
    vi.spyOn(f.raw, 'update').mockImplementation(async (sparql, options) => {
      sent.push(...(copiedGraphs(sparql) ?? []));
      return update(sparql, options);
    });
    // Batches of the default size: a build that starts over sends every member graph however it batches them.
    const result = await buildReadGraph({ store: f.layer, batching: { pauseRatio: 0 } }, key);
    expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(result.resumed).toBeUndefined();
    expect(sent).toEqual(expect.arrayContaining(copied));
    await expectLayerUnions(f.raw, f.layer, f, 'a build after a suppressed import write');
  } finally { await f.cleanup(); }
}, LIVE_TIMEOUT_MS);
