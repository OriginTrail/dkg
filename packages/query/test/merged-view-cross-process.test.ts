// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { MemoryLayer, readGraphIri, readGraphStateGraphIri, readScope } from '@origintrail-official/dkg-core';
import {
  BlazegraphStore, OxigraphStore, GraphSetIndexStore, ReadGraphStore, readGraphBackendRuntime,
  buildReadGraph, CURRENT_READ_GRAPH_VERSIONS, readGraphStateReset, readGraphStateCompareAndSet, readStoredReadGraphRow, workingMemoryIdentityRule,
  type Quad, type ReadGraphStateRow,
} from '@origintrail-official/dkg-storage';
import { DKGQueryEngine } from '../src/dkg-query-engine.js';
import { ViewNotReadyError, type ViewReadGraphs } from '../src/view-dataset-plan.js';

const endpoint = process.env.BLAZEGRAPH_TEST_URL;
if (process.env.DKG_REQUIRE_BLAZEGRAPH === '1' && !endpoint) throw new Error('Blazegraph endpoint required');

type CatalogReader = Pick<BlazegraphStore, 'readGraphInventory'> | Pick<OxigraphStore, 'listGraphs'>;

// Pause only the first complete result, after reading. Later refreshes must remain independent.
function watchCatalog(store: CatalogReader, afterFirstRead?: () => Promise<void>) {
  const scans = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  async function full<T>(read: () => Promise<T>): Promise<T> {
    const pause = afterFirstRead;
    afterFirstRead = undefined;
    await scans();
    const result = await read();
    if (pause) await pause();
    return result;
  }
  if ('readGraphInventory' in store) {
    const read = store.readGraphInventory.bind(store);
    vi.spyOn(store, 'readGraphInventory').mockImplementation((prefix, options) =>
      prefix === undefined ? full(() => read(undefined, options)) : read(prefix, options));
  } else {
    const list = store.listGraphs.bind(store);
    vi.spyOn(store, 'listGraphs').mockImplementation(options => full(() => list(options)));
  }
  return scans;
}

it('keeps prefix reads outside the complete-catalog count, pause and failure', async () => {
  const store = {
    async readGraphInventory(prefix: string | undefined) {
      const graphs = ['urn:a', 'urn:b'].filter(g => prefix === undefined || g.startsWith(prefix));
      return { graphs, materializedBytes: Buffer.byteLength(JSON.stringify(graphs)) };
    },
  };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const pause = vi.fn(() => gate);
  const scans = watchCatalog(store, pause);
  const slice = store.readGraphInventory('urn:a');
  let finished = false;
  const first = store.readGraphInventory(undefined).then(result => { finished = true; return result; });
  try {
    expect(scans).toHaveBeenCalledTimes(1);
    expect((await slice).graphs).toEqual(['urn:a']);
    await vi.waitFor(() => expect(pause).toHaveBeenCalledTimes(1));
    expect((await store.readGraphInventory(undefined)).graphs).toEqual(['urn:a', 'urn:b']);
    expect(scans).toHaveBeenCalledTimes(2);
    expect(finished).toBe(false);
  } finally {
    release();
    await Promise.all([slice, first]);
  }
  expect(finished).toBe(true);
  scans.mockRejectedValueOnce(new Error('full refresh failed'));
  expect((await store.readGraphInventory('urn:b')).graphs).toEqual(['urn:b']);
  await expect(store.readGraphInventory(undefined)).rejects.toThrow('full refresh failed');
  expect(scans).toHaveBeenCalledTimes(3);
});

async function fixture() {
  const id = `cross-process-${randomUUID()}`;
  const root = `did:dkg:context-graph:${id}`;
  const readGraph = readGraphIri({ scope: readScope(id), layer: MemoryLayer.VerifiableMemory });
  const rawReader = endpoint ? new BlazegraphStore(endpoint) : new OxigraphStore();
  // On HTTP these are independent connections; embedded tests use one engine with independent runtimes.
  const rawWriter = endpoint ? new BlazegraphStore(endpoint) : rawReader;
  const writer = new ReadGraphStore(rawWriter, readGraphBackendRuntime(undefined), endpoint ? 'blazegraph' : 'oxigraph');
  const readerLayer = new ReadGraphStore(rawReader, readGraphBackendRuntime(undefined), endpoint ? 'blazegraph' : 'oxigraph');
  const row: ReadGraphStateRow = { readGraph, state: 'ready', generation: 7, ...CURRENT_READ_GRAPH_VERSIONS };
  await rawWriter.update!(readGraphStateReset(row));
  for (const layer of [writer, readerLayer]) layer.runtime.mirror.set(row);
  const source: ViewReadGraphs = {
    keeps: () => true, state: graph => readerLayer.runtime.mirror.get(graph),
    refreshReadyState: (graph, options) => readerLayer.refreshReadyState(graph, options),
    registryTimesUnread: () => readerLayer.runtime.registries.timesUnread(id),
    identity: workingMemoryIdentityRule({ defaultAgentAddress: '0x' + 'ab'.repeat(20), peerId: '12D3KooWCrossProcess' }),
  };
  const reader = new GraphSetIndexStore(readerLayer, { revalidateMs: 3_600_000 });
  const engine = new DKGQueryEngine(reader, { readGraphs: source });
  const options = { contextGraphId: id, view: 'verifiable-memory' as const, semantics: 'merged' as const };
  const graph = (n: number) => `${root}/_verifiable_memory/0xaa/${n}`;
  const add = (n: number) => writer.insert([
    { graph: graph(n), subject: `urn:product:${n}`, predicate: 'urn:type', object: 'urn:Product' },
    { graph: graph(n), subject: `urn:product:${n}`, predicate: 'urn:price', object: `"${n}"` },
  ] satisfies Quad[]);
  await add(1);
  const query = 'SELECT ?p WHERE { ?p <urn:type> <urn:Product> GRAPH ?g { ?p <urn:price> ?price } }';
  const ask = (sparql = query) => engine.query(sparql, options);
  const cleanup = async () => {
    vi.restoreAllMocks();
    if (endpoint) {
      const graphs = [readGraph, readGraphStateGraphIri(id), ...(await rawWriter.listGraphs()).filter(g => g.startsWith(root))];
      await rawWriter.update!(graphs.map(g => `DROP SILENT GRAPH <${g}>`).join('; '));
      await rawWriter.close();
    }
    await rawReader.close();
  };
  return { id, root, rawReader, rawWriter, writer, reader, readerLayer, readGraph, graph, add, ask, query, cleanup };
}

it.each(['join', 'not-exists'])('retries a %s against fresh membership after an independent writer changes it between discovery and query', async kind => {
  const f = await fixture();
  try {
    const query = kind === 'join' ? f.query : `SELECT ?p WHERE { ?p <urn:type> <urn:Product> GRAPH ?g { ?p <urn:price> ?price } FILTER NOT EXISTS { GRAPH <${f.graph(1)}> { ?p <urn:price> ?existing } } }`;
    await f.ask(query); // Warm both the catalog and its durable-revision evidence.
    const list = watchCatalog(f.rawReader);
    const original = f.rawReader.query.bind(f.rawReader);
    let writes = 0;
    const read = vi.spyOn(f.rawReader, 'query').mockImplementation(async (sparql, options) => {
      if (!writes && sparql.includes(`FROM <${f.readGraph}>`)) { writes++; await f.add(2); }
      return original(sparql, options);
    });
    const expected = kind === 'join' ? [{ p: 'urn:product:1' }, { p: 'urn:product:2' }] : [{ p: 'urn:product:2' }];
    expect((await f.ask(query)).bindings.sort((a, b) => a.p!.localeCompare(b.p!))).toEqual(expected);
    expect(writes).toBe(1);
    expect(read.mock.calls.filter(([sparql]) => sparql.includes(`FROM <${f.readGraph}>`))).toHaveLength(2);
    expect(list).toHaveBeenCalledTimes(1); // Only the revision change needs a full listing.
    list.mockClear(); read.mockClear();
    expect((await f.ask(query)).bindings.sort((a, b) => a.p!.localeCompare(b.p!))).toEqual(expected);
    expect(list).not.toHaveBeenCalled();
    expect(read.mock.calls.filter(([sparql]) => sparql.includes('?memberRevision'))).toHaveLength(2);
    expect(f.readerLayer.runtime.mirror.get(f.readGraph)).not.toHaveProperty('memberRevision'); // Never repaired by sharing the writer's mirror.
  } finally { await f.cleanup(); }
}, 60_000);

it('answers not ready when membership changes during both query attempts', async () => {
  const f = await fixture();
  try {
    await f.ask();
    const query = f.rawReader.query.bind(f.rawReader);
    let n = 1;
    vi.spyOn(f.rawReader, 'query').mockImplementation(async (sparql, options) => {
      if (sparql.includes(`FROM <${f.readGraph}>`)) await f.add(++n);
      return query(sparql, options);
    });
    await expect(f.ask()).rejects.toBeInstanceOf(ViewNotReadyError);
    expect(n).toBe(3);
  } finally { await f.cleanup(); }
}, 60_000);

it('refreshes after a delayed local drop removes membership certified after an independent recreation', async () => {
  const f = await fixture();
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let committed!: () => void; const dropped = new Promise<void>(resolve => { committed = resolve; });
  let pending: Promise<void> | undefined;
  try {
    expect((await f.ask()).bindings).toEqual([{ p: 'urn:product:1' }]);
    const drop = f.readerLayer.dropGraph.bind(f.readerLayer);
    vi.spyOn(f.readerLayer, 'dropGraph').mockImplementation(async (...args) => {
      await drop(...args); committed(); await gate;
    });
    pending = f.reader.dropGraph(f.graph(1));
    await dropped;
    await f.add(1);
    expect((await f.ask()).bindings).toEqual([{ p: 'urn:product:1' }]);
    release(); await pending;
    // The delayed response must not certify its stale removal as the recreated revision.
    expect((await f.ask()).bindings).toEqual([{ p: 'urn:product:1' }]);
  } finally { release(); if (pending) await Promise.allSettled([pending]); await f.cleanup(); }
}, 60_000);

it('does not substitute a warm stale catalog when the required refresh fails', async () => {
  const f = await fixture();
  try {
    await f.ask();
    await f.add(2);
    const list = watchCatalog(f.rawReader).mockRejectedValueOnce(new Error('required refresh unavailable'));
    await expect(f.ask()).rejects.toThrow('required refresh unavailable');
    expect((await f.ask()).bindings).toHaveLength(2);
    expect(list).toHaveBeenCalledTimes(2);
    await f.writer.dropGraph(f.graph(2));
    expect((await f.ask()).bindings).toEqual([{ p: 'urn:product:1' }]);
  } finally { await f.cleanup(); }
}, 60_000);


it.each(['before', 'during'])('rejects an external dirty lifecycle %s execution without GRAPH, then recovers from its rebuild', async timing => {
  const f = await fixture();
  const simple = 'SELECT ?p WHERE { ?p <urn:type> <urn:Product> }';
  try {
    const initial = f.writer.runtime.mirror.get(f.readGraph)!;
    const dirty = { ...initial, state: 'dirty' as const, generation: 8 };
    const markDirty = () => f.rawWriter.update!(readGraphStateCompareAndSet(initial, dirty));
    let changed = false;
    if (timing === 'before') await markDirty();
    else {
      const query = f.rawReader.query.bind(f.rawReader);
      vi.spyOn(f.rawReader, 'query').mockImplementation(async (sparql, options) => {
        const result = await query(sparql, options);
        if (!changed && sparql.includes(`FROM <${f.readGraph}>`)) { changed = true; await markDirty(); }
        return result;
      });
    }
    await expect(f.ask(simple)).rejects.toBeInstanceOf(ViewNotReadyError);
    expect(f.readerLayer.runtime.mirror.get(f.readGraph)).toMatchObject({ state: 'ready', generation: 7 });
    // The external builder keeps the same membership witnesses and registry.
    const rebuilt = { ...dirty, state: 'ready' as const, generation: 9 };
    await f.rawWriter.update!(readGraphStateCompareAndSet(dirty, rebuilt));
    expect((await f.ask(simple)).bindings).toEqual([{ p: 'urn:product:1' }]);
    expect(f.readerLayer.runtime.mirror.get(f.readGraph)).toMatchObject({ state: 'ready', generation: 9 });
  } finally { await f.cleanup(); }
}, 60_000);

it.each(['before', 'during'])('answers not ready when a registry that cannot be read pauses the read graph %s execution, with its stored row still ready', async timing => {
  const f = await fixture();
  const simple = 'SELECT ?p WHERE { ?p <urn:type> <urn:Product> }';
  try {
    // A local write caches the registry. After an update of the metadata the layer has to read it again.
    await f.readerLayer.insert([{ graph: f.graph(1), subject: 'urn:product:1', predicate: 'urn:price', object: '"1"' }]);
    const meta = `${f.root}/_meta`;
    const publish = (n: number) => f.readerLayer.update!(`INSERT DATA { GRAPH <${meta}> { <urn:asset:${n}> <urn:type> <urn:Asset> } }`, { writtenGraphs: [meta] });
    const query = f.rawReader.query.bind(f.rawReader);
    let [readable, published] = [false, false];
    vi.spyOn(f.rawReader, 'query').mockImplementation(async (sparql, options) => {
      if (!readable && options?.source === 'storage.readGraphRegistry') throw new Error('The registry cannot be read now');
      const result = await query(sparql, options);
      // The answer over the read graph is there, and the query has not looked at its state again.
      if (timing === 'during' && !published && sparql.includes(`FROM <${f.readGraph}>`)) { published = true; await publish(1); }
      return result;
    });
    if (timing === 'before') await publish(1);
    await expect(f.ask(simple)).rejects.toBeInstanceOf(ViewNotReadyError);
    expect((await readStoredReadGraphRow(f.rawReader, f.readGraph)).row).toMatchObject({ state: 'ready', generation: 7 });
    readable = true;
    await publish(2);
    expect((await f.ask(simple)).bindings).toEqual([{ p: 'urn:product:1' }]);
    expect(f.readerLayer.runtime.mirror.get(f.readGraph)).toMatchObject({ state: 'ready', generation: 7 });
  } finally { await f.cleanup(); }
}, 60_000);

it('drops an answer that spans a pause during which a sub-graph was registered and removed again', async () => {
  const f = await fixture();
  // No registry gives it an answer: a registered sub-graph's triples are in the read graph too. One that takes its named
  // graphs from the one registry and its read graph from the other gives product 9.
  const mixed = 'SELECT ?p WHERE { GRAPH ?g { ?p <urn:price> ?price } FILTER NOT EXISTS { ?p <urn:price> ?same } }';
  try {
    await f.readerLayer.insert([{ graph: f.graph(1), subject: 'urn:product:1', predicate: 'urn:price', object: '"1"' }]);
    const [meta, docs] = [`${f.root}/_meta`, `${f.root}/docs`];
    const registration = `<${docs}> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://dkg.io/ontology/SubGraph> ; <http://schema.org/name> "docs"`;
    const update = (form: 'INSERT' | 'DELETE') => f.readerLayer.update!(`${form} DATA { GRAPH <${meta}> { ${registration} } }`, { writtenGraphs: [meta] });
    await f.rawWriter.insert([{ graph: `${docs}/_verifiable_memory/0xaa/9`, subject: 'urn:product:9', predicate: 'urn:price', object: '"9"' }]);
    const query = f.rawReader.query.bind(f.rawReader);
    let readable = true;
    const seen: string[] = [];
    vi.spyOn(f.rawReader, 'query').mockImplementation(async (sparql, options) => {
      if (options?.source === 'storage.readGraphRegistry') {
        if (!readable) throw new Error('The registry cannot be read now');
        return query(sparql, options);
      }
      // Registered as the query looks for the sub-graphs, with the reading after it failing.
      if (seen.length === 0 && sparql.includes('<http://dkg.io/ontology/SubGraph>')) {
        readable = false;
        await update('INSERT');
        seen.push(f.readerLayer.runtime.mirror.get(f.readGraph)!.state);
      }
      const result = await query(sparql, options);
      // Removed once the query has its answer. The registry is read, and is the one it was.
      if (seen.length === 1 && sparql.includes(`FROM <${f.readGraph}>`)) {
        seen.push(result.type === 'bindings' ? result.bindings.map((row) => row.p).join() : '');
        readable = true;
        await update('DELETE');
        seen.push(f.readerLayer.runtime.mirror.get(f.readGraph)!.state);
      }
      return result;
    });
    expect((await f.ask(mixed)).bindings).toEqual([]);
    expect(seen).toEqual(['dirty', 'urn:product:9', 'ready']);
    expect(f.readerLayer.runtime.mirror.get(f.readGraph)).toMatchObject({ state: 'ready', generation: 7 });
  } finally { await f.cleanup(); }
}, 60_000);

it('refuses another process the view once a delayed reading of the registry finds a sub-graph', async () => {
  const f = await fixture();
  const simple = 'SELECT ?p WHERE { ?p <urn:type> <urn:Product> }';
  try {
    expect((await f.ask(simple)).bindings).toEqual([{ p: 'urn:product:1' }]);
    const [meta, docs] = [`${f.root}/_meta`, `${f.root}/docs`];
    const update = (triples: string) => f.writer.update!(`INSERT DATA { GRAPH <${meta}> { ${triples} } }`, { writtenGraphs: [meta] });
    const query = f.rawWriter.query.bind(f.rawWriter);
    let refused = 0;
    vi.spyOn(f.rawWriter, 'query').mockImplementation(async (sparql, options) => {
      if (refused === 0 && options?.source === 'storage.readGraphRegistry') {
        refused += 1;
        throw new Error('The registry cannot be read now');
      }
      return query(sparql, options);
    });
    // An update does not tell what it registers. The reading after it fails, so only the writer knows to wait.
    await update(`<${docs}> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://dkg.io/ontology/SubGraph> ; <http://schema.org/name> "docs"`);
    expect(refused).toBe(1);
    expect(f.writer.runtime.mirror.get(f.readGraph)?.state).toBe('dirty');
    expect((await readStoredReadGraphRow(f.rawReader, f.readGraph)).row).toMatchObject({ state: 'ready', generation: 7 });
    // The next one reads the registry: what it finds goes to the store, where the other process looks.
    await update('<urn:asset:1> <urn:type> <urn:Asset>');
    expect((await readStoredReadGraphRow(f.rawReader, f.readGraph)).row).toMatchObject({ state: 'dirty' });
    expect(f.readerLayer.runtime.mirror.get(f.readGraph)).toMatchObject({ state: 'ready', generation: 7 });
    await expect(f.ask(simple)).rejects.toBeInstanceOf(ViewNotReadyError);
  } finally { await f.cleanup(); }
}, 60_000);

it('rejects an incompatible external ready row and recovers when a compatible builder publishes', async () => {
  const f = await fixture();
  try {
    const initial = f.writer.runtime.mirror.get(f.readGraph)!;
    const incompatible = { ...initial, generation: 8, builderVersion: 999 };
    await f.rawWriter.update!(readGraphStateCompareAndSet(initial, incompatible));
    await expect(f.ask()).rejects.toBeInstanceOf(ViewNotReadyError);
    expect(f.readerLayer.runtime.mirror.get(f.readGraph)?.generation).toBe(7);
    await f.rawWriter.update!(readGraphStateCompareAndSet(incompatible, { ...initial, generation: 9 }));
    expect((await f.ask()).bindings).toEqual([{ p: 'urn:product:1' }]);
  } finally { await f.cleanup(); }
}, 60_000);

it('never clears a local dirty fence raised while a fresh ready lifecycle is being read', async () => {
  const f = await fixture();
  try {
    const initial = f.readerLayer.runtime.mirror.get(f.readGraph)!;
    const query = f.rawReader.query.bind(f.rawReader);
    vi.spyOn(f.rawReader, 'query').mockImplementation(async (sparql, options) => {
      const result = await query(sparql, options);
      f.readerLayer.runtime.mirror.set({ ...initial, state: 'dirty', generation: 8 });
      return result;
    });
    await f.readerLayer.refreshReadyState(f.readGraph);
    expect(f.readerLayer.runtime.mirror.get(f.readGraph)).toMatchObject({ state: 'dirty', generation: 8 });
  } finally { await f.cleanup(); }
}, 60_000);


it('reconciles an external subgraph registry before accepting maintained writes after a rebuild', async () => {
  const f = await fixture();
  const simple = 'SELECT ?p WHERE { ?p <urn:type> <urn:Product> }';
  try {
    await f.ask(simple);
    // Cache the reader's old registry, as a normal local write does.
    await f.readerLayer.insert([{ graph: f.graph(1), subject: 'urn:product:1', predicate: 'urn:price', object: '"1"' }]);
    expect(f.readerLayer.runtime.registries.get(f.id)?.subGraphNames).toEqual([]);
    const docs = `${f.root}/docs`;
    await f.writer.insert([
      { graph: `${f.root}/_meta`, subject: docs, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: 'http://dkg.io/ontology/SubGraph' },
      { graph: `${f.root}/_meta`, subject: docs, predicate: 'http://schema.org/name', object: '"docs"' },
    ]);
    const key = { scope: readScope(f.id), layer: MemoryLayer.VerifiableMemory } as const;
    expect((await buildReadGraph({ store: f.writer, batching: { pauseRatio: 0 } }, key)).outcome).toBe('done');
    // A may have missed maintained writes while B rebuilt under the new registry.
    // Reconciliation fences that mixed generation until A's normal builder repairs it.
    await expect(f.ask(simple)).rejects.toBeInstanceOf(ViewNotReadyError);
    expect(f.readerLayer.runtime.registries.get(f.id)?.subGraphNames).toEqual(['docs']);
    expect(f.readerLayer.runtime.mirror.get(f.readGraph)?.state).toBe('dirty');
    expect((await buildReadGraph({ store: f.readerLayer, batching: { pauseRatio: 0 } }, key)).outcome).toBe('done');
    await f.readerLayer.insert([
      { graph: `${docs}/_verifiable_memory/0xaa/2`, subject: 'urn:product:2', predicate: 'urn:type', object: 'urn:Product' },
    ]);
    expect((await f.ask(simple)).bindings.sort((a, b) => a.p!.localeCompare(b.p!))).toEqual([
      { p: 'urn:product:1' }, { p: 'urn:product:2' },
    ]);
  } finally { await f.cleanup(); }
}, 60_000);


it('does not adopt a generation rebuilt while its registry read was in flight', async () => {
  const f = await fixture();
  try {
    await f.readerLayer.insert([{ graph: f.graph(1), subject: 'urn:product:1', predicate: 'urn:price', object: '"1"' }]);
    const query = f.rawReader.query.bind(f.rawReader);
    let changed = false;
    vi.spyOn(f.rawReader, 'query').mockImplementation(async (sparql, options) => {
      const result = await query(sparql, options);
      if (!changed && options?.source === 'storage.readGraphRegistry') {
        changed = true;
        await f.writer.insert([
          { graph: `${f.root}/_meta`, subject: `${f.root}/docs`, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: 'http://dkg.io/ontology/SubGraph' },
          { graph: `${f.root}/_meta`, subject: `${f.root}/docs`, predicate: 'http://schema.org/name', object: '"docs"' },
        ]);
        await buildReadGraph({ store: f.writer, batching: { pauseRatio: 0 } }, { scope: readScope(f.id), layer: MemoryLayer.VerifiableMemory });
      }
      return result;
    });
    await f.readerLayer.refreshReadyState(f.readGraph);
    expect(changed).toBe(true);
    expect(f.readerLayer.runtime.mirror.get(f.readGraph)?.generation).toBe(7);
    await expect(f.ask('SELECT ?p WHERE { ?p <urn:type> <urn:Product> }')).rejects.toBeInstanceOf(ViewNotReadyError);
    expect(f.readerLayer.runtime.mirror.get(f.readGraph)?.state).toBe('dirty');
    expect(f.readerLayer.runtime.registries.get(f.id)?.subGraphNames).toEqual(['docs']);
  } finally { await f.cleanup(); }
}, 60_000);

it('separates catalog scans across a durable membership revision while an older scan is held', async () => {
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let captured!: () => void;
  const capturedOldScan = new Promise<void>(resolve => { captured = resolve; });
  const drains: Promise<unknown>[] = [];
  try {
    const scans = watchCatalog(f.rawReader, () => { captured(); return gate; });
    const older = f.ask();
    drains.push(Promise.allSettled([older]));
    await capturedOldScan;
    await f.add(2);
    const newer = f.ask();
    drains.push(Promise.allSettled([newer]));
    // A new revision must not wait for or consume the old captured graph list.
    await vi.waitFor(() => expect(scans).toHaveBeenCalledTimes(2));
    const expected = [{ p: 'urn:product:1' }, { p: 'urn:product:2' }];
    expect((await newer).bindings.sort((a, b) => a.p!.localeCompare(b.p!))).toEqual(expected);
    release();
    expect((await older).bindings.sort((a, b) => a.p!.localeCompare(b.p!))).toEqual(expected);
  } finally {
    release();
    await Promise.all(drains);
    await f.cleanup();
  }
}, 60_000);
