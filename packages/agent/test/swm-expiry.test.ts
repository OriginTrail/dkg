// SPDX-License-Identifier: Apache-2.0
/**
 * What one run of the shared-memory expiry asks of the store, and what it
 * leaves alone: it looks up where expired roots are instead of trying every
 * graph, spares the current copy of a graph-scoped share, keeps what a share
 * made with 10.0.6 or earlier put into the graph of an asset, and removes a
 * bounded number of operations per run.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  MemoryLayer, WORKSPACE_OWNER_PREDICATE, contextGraphSharedMemoryMetaUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import {
  STORAGE_ACK_LEDGER_GRAPH, generateKnowledgeAssetShareMetadata, remainsOfShare, resolveKnowledgeAssetWorkspaceHead, storageAckLedgerEntryQuads,
  storeKnowledgeAssetOperationPublicQuads, storeKnowledgeAssetWorkspaceHead, xsdDateTimeLiteral,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore, UnsupportedTripleStoreCapabilityError, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/index.js';
import { storageAckLedgerOrphansDeleteUpdate } from '../src/vm-promotion-audit.js';

const CG = 'expiry-cg';
const DATA = `did:dkg:context-graph:${CG}/_shared_memory`;
const META = contextGraphSharedMemoryMetaUri(CG);
const DKG = 'http://dkg.io/ontology/';
const AUTHOR = '0x1111111111111111111111111111111111111111';
const HOUR = 60 * 60_000;
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const child = (root: string) => `${root}/.well-known/genid/b0`;
const assetGraph = (n: number) => `${DATA}/0x2222222222222222222222222222222222222222/${n}`;
const quad = (graph: string, subject: string, predicate = 'http://schema.org/name', object = '"x"'): Quad => ({ graph, subject, predicate, object });

function operation(id: string, ageMs: number, roots: readonly string[] = []): Quad[] {
  const subject = `urn:dkg:share:${CG}:${id}`;
  return [
    quad(META, subject, RDF_TYPE, `${DKG}WorkspaceOperation`),
    quad(META, subject, `${DKG}shareOperationId`, `"${id}"`),
    quad(META, subject, `${DKG}publishedAt`, xsdDateTimeLiteral(new Date(Date.now() - ageMs))),
    ...roots.map((root) => quad(META, subject, `${DKG}rootEntity`, root)),
  ];
}

/** One graph-scoped share with its head and its data, through the production writers. */
async function share(store: TripleStore, n: number, ageMs: number, subjects = [`urn:asset:${n}`], id = `v2-${n}`) {
  const kaUal = `did:dkg:otp:20430/${AUTHOR}/${n}`;
  const metadata = generateKnowledgeAssetShareMetadata({
    shareOperationId: id, contextGraphId: CG, kaUal, assertionVersion: 1, publicTripleCount: subjects.length,
    publisherPeerId: 'peer', timestamp: new Date(Date.now() - ageMs),
  }, META);
  await store.insert(metadata);
  await storeKnowledgeAssetWorkspaceHead({
    store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal, assertionVersion: 1, shareOperationId: id,
  });
  const graph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.SharedWorkingMemory, createGraphKnowledgeAssetScope(kaUal, 1));
  await store.insert(subjects.map((subject) => quad(graph, subject)));
  return { op: metadata[0]!.subject, graph, head: `${kaUal}#dkg-swm-head`, kaUal };
}

/** The agent's own method over a bare store: no node, no chain. */
function host(store: TripleStore, nodeRole: 'edge' | 'core' = 'edge', sharedMemoryTtlMs = 60_000) {
  const lines: string[] = [];
  const log = (_ctx: unknown, message: string) => { lines.push(message); };
  const owned = new Map<string, Map<string, string>>();
  const agent = {
    store, config: { nodeRole, sharedMemoryTtlMs }, log: { info: log, warn: log }, swmCleanupInFlight: null,
    writeLocks: new Map<string, Promise<void>>(), workspaceOwnedEntities: owned,
    ensureStorageAckLedgerReady: async () => true, listStorageAckLedgerNamespaces: async () => [CG],
  };
  const run = () => DKGAgent.prototype.cleanupExpiredSharedMemory.call(agent as unknown as DKGAgent);
  return { run, lines, owned };
}

/** Every call that reaches the store, by method. */
function counted(inner: TripleStore) {
  const calls: Array<{ method: string; source?: string; text: string }> = [];
  const store = new Proxy(inner, {
    get(target, method, receiver) {
      const value = Reflect.get(target, method, receiver);
      if (typeof value !== 'function' || typeof method !== 'string') return value;
      return (...args: unknown[]) => {
        calls.push({ method, source: (args[1] as { source?: string } | undefined)?.source, text: JSON.stringify(args[0]) ?? '' });
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { store, calls };
}

describe('shared-memory expiry', () => {
  const stores: OxigraphStore[] = [];
  const open = () => { const store = new OxigraphStore(); stores.push(store); return store; };
  const size = (store: TripleStore, graph: string, subject?: string) =>
    store.query(`SELECT ?p WHERE { GRAPH <${graph}> { ${subject ? `<${subject}>` : '?s'} ?p ?o } }`)
      .then((result) => (result.type === 'bindings' ? result.bindings.length : -1));

  afterEach(async () => {
    await Promise.all(stores.splice(0).map((store) => store.close()));
  });

  it('asks where 100 roots are among 300 graphs, and writes only there', async () => {
    const inner = open();
    const roots = Array.from({ length: 100 }, (_, i) => `urn:root:${i}`);
    await inner.insert([
      ...operation('old', HOUR, roots),
      ...roots.flatMap((root) => [quad(DATA, root), quad(DATA, child(root))]),
      quad(DATA, 'urn:neighbour:0'),
      ...Array.from({ length: 300 }, (_, n) => quad(assetGraph(n), `urn:neighbour:${n}`)),
      quad(META, roots[7]!, WORKSPACE_OWNER_PREDICATE, '"peer"'),
      quad(META, 'urn:neighbour:0', WORKSPACE_OWNER_PREDICATE, '"peer"'),
      quad(META, roots[7]!, 'urn:another:row'),
    ]);
    const { store, calls } = counted(inner);
    const { run, lines, owned } = host(store);
    owned.set(CG, new Map([[roots[3]!, 'peer'], ['urn:neighbour:0', 'peer']]));

    await expect(run()).resolves.toBe(1);

    for (let n = 0; n < 300; n += 1) expect(await size(inner, assetGraph(n))).toBe(1);
    expect(await size(inner, DATA)).toBe(1);
    expect(await size(inner, META)).toBe(2);
    expect(await size(inner, META, roots[7]!)).toBe(1);
    expect([...owned.get(CG)!.keys()]).toEqual(['urn:neighbour:0']);
    expect(lines).toContain(`SWM cleanup for "${CG}": evicted 1 expired operation(s)`);
    // Trying every root in every graph took 60,000 deletes.
    expect(calls.length).toBeLessThanOrEqual(25);
    expect(calls.filter(({ method }) => method.startsWith('delete'))).toEqual([]);
  });

  it('leaves the current copy of a graph-scoped share whole when an expired operation names its entity', async () => {
    const store = open();
    const root = 'urn:shared:root';
    const fresh = await share(store, 1, 0, [root, child(root)]);
    await store.insert([...operation('old', HOUR, [root]), quad(DATA, root)]);

    await expect(host(store).run()).resolves.toBe(1);

    expect(await size(store, fresh.graph)).toBe(2);
    expect(await size(store, META, fresh.op)).toBeGreaterThan(0);
    expect(await size(store, META, fresh.head)).toBeGreaterThan(0);
    expect(await size(store, DATA)).toBe(0);
  });

  it('keeps an old share in the graph of its asset, with its operation and all that names', async () => {
    const inner = open();
    const [root, other, shared] = ['urn:in:asset', 'urn:in:shared:graph', 'urn:in:both'];
    await inner.insert([
      ...operation('stays', HOUR, [root, other]), ...operation('goes', HOUR, [shared]), ...operation('record', HOUR, ['urn:nowhere']),
      ...[root, child(root)].map((subject) => quad(assetGraph(1), subject)),
      ...[other, child(other), shared, child(shared)].map((subject) => quad(DATA, subject)),
      ...[root, other, shared].map((subject) => quad(META, subject, WORKSPACE_OWNER_PREDICATE, '"peer"')),
    ]);
    const record = await size(inner, META, `urn:dkg:share:${CG}:stays`);
    const { store, calls } = counted(inner);
    const { run, lines, owned } = host(store);
    owned.set(CG, new Map([root, other, shared].map((subject) => [subject, 'peer'])));

    await expect(run()).resolves.toBe(2);

    expect(await size(inner, assetGraph(1))).toBe(2);
    expect([await size(inner, DATA, other), await size(inner, DATA, child(other)), await size(inner, DATA)]).toEqual([1, 1, 2]);
    expect(await size(inner, META, `urn:dkg:share:${CG}:stays`)).toBe(record);
    expect(await size(inner, META)).toBe(record + 2);
    expect([...owned.get(CG)!.keys()]).toEqual([root, other]);
    expect(lines).toEqual([`SWM cleanup for "${CG}": evicted 2 expired operation(s)`]);

    // The next run does not look at it again, and still finds nothing to remove.
    calls.length = 0;
    await expect(run()).resolves.toBe(0);
    expect(calls.filter(({ source }) => source?.startsWith('agent.swmCleanup.')).map(({ source }) => source))
      .toEqual(['agent.swmCleanup.expiredOperations']);
    expect(await size(inner, assetGraph(1))).toBe(2);

    // A share that names one of these entities expires later: the entity stays with the one that is kept.
    await inner.insert(operation('later', HOUR, [other]));
    await expect(run()).resolves.toBe(1);
    expect([await size(inner, DATA, other), await size(inner, DATA, child(other)), await size(inner, META, other)]).toEqual([1, 1, 1]);
    expect(await size(inner, META)).toBe(record + 2);
    expect([...owned.get(CG)!.keys()]).toEqual([root, other]);

    // The mark goes with the operation.
    expect(await size(inner, STORAGE_ACK_LEDGER_GRAPH)).toBe(2);
    await inner.update!(storageAckLedgerOrphansDeleteUpdate());
    expect(await size(inner, STORAGE_ACK_LEDGER_GRAPH)).toBe(2);
    await inner.deleteByPattern({ graph: META, subject: `urn:dkg:share:${CG}:stays` });
    await inner.update!(storageAckLedgerOrphansDeleteUpdate());
    expect(await size(inner, STORAGE_ACK_LEDGER_GRAPH)).toBe(0);
  });

  it('lets an entity go only with the last operation that names it', async () => {
    const store = open();
    const n = 60; // three operations each: more than one step takes, in whatever order they come
    await store.insert(Array.from({ length: n }, (_, i) => [
      ...operation(`stays-${i}`, HOUR, [`urn:in:asset:${i}`, `urn:kept:${i}`]), quad(assetGraph(i), `urn:in:asset:${i}`),
      ...operation(`beside-${i}`, HOUR, [`urn:kept:${i}`, `urn:twice:${i}`]), ...operation(`again-${i}`, HOUR, [`urn:twice:${i}`]),
      ...[`urn:kept:${i}`, `urn:twice:${i}`].flatMap((root) => [quad(DATA, root), quad(DATA, child(root)), quad(META, root, WORKSPACE_OWNER_PREDICATE, '"peer"')]),
    ]).flat());
    await store.insert([...operation('old', HOUR, ['urn:shared:again']), ...operation('new', 0, ['urn:shared:again']), quad(DATA, 'urn:shared:again')]);

    await expect(host(store).run()).resolves.toBe(2 * n + 1);

    const left = await store.query(`SELECT ?s WHERE { GRAPH <${DATA}> { ?s ?p ?o } }`);
    expect(left.type === 'bindings' ? left.bindings.map(({ s }) => s).sort() : left).toEqual([
      'urn:shared:again', ...Array.from({ length: n }, (_, i) => [`urn:kept:${i}`, child(`urn:kept:${i}`)]).flat(),
    ].sort());
    for (const i of [0, n - 1]) expect([await size(store, META, `urn:kept:${i}`), await size(store, META, `urn:twice:${i}`)]).toEqual([1, 0]);
  });

  it('keeps an old share that is spread over more graphs than one lookup names', async () => {
    const inner = open();
    const n = 300; // five lookups of entities, two of graphs
    await inner.insert(Array.from({ length: n }, (_, i) => [
      ...operation(`stays-${i}`, HOUR, [`urn:in:asset:${i}`]), quad(assetGraph(i), `urn:in:asset:${i}`),
    ]).flat());
    await inner.insert([...operation('goes', HOUR, ['urn:in:staging']), quad(`${DATA}/staging/0123456789abcdef`, 'urn:in:staging')]);
    const { store, calls } = counted(inner);

    await expect(host(store).run()).resolves.toBe(1);

    for (const i of [0, 255, 256, 299]) expect(await size(inner, assetGraph(i))).toBe(1);
    expect(await size(inner, META)).toBe(4 * n);
    expect(await size(inner, `${DATA}/staging/0123456789abcdef`)).toBe(1); // a copy on its way in, not this run's to touch
    expect(calls.filter(({ method }) => method.startsWith('delete') || method === 'dropGraph')).toEqual([]);
  });

  it('keeps every row of a newer version that arrives while the run is on its way', async () => {
    const inner = open();
    const root = 'urn:entity';
    const graph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.SharedWorkingMemory, createGraphKnowledgeAssetScope(`did:dkg:otp:20430/${AUTHOR}/7`, 1));
    await inner.insert([...operation('old', HOUR, [root]), quad(graph, root)]);
    const query = inner.query.bind(inner);
    let newer: Awaited<ReturnType<typeof share>> | undefined;
    inner.query = async (sparql, options) => {
      const result = await query(sparql, options);
      if (options?.source === 'agent.swmCleanup.currentCopies') newer ??= await share(inner, 7, 0, [root, child(root)]);
      return result;
    };

    await host(inner).run();

    expect(newer!.graph).toBe(graph);
    expect(await size(inner, graph)).toBe(2);
    expect(await size(inner, META, newer!.head)).toBeGreaterThan(0);
  });

  it('goes on past old shares that stay, however many they are', async () => {
    const store = open();
    const keep = 600; // more than two batches
    await store.insert([
      ...Array.from({ length: keep }, (_, i) => [...operation(`keep-${i}`, HOUR, [`urn:keep:${i}`]), quad(assetGraph(i), `urn:keep:${i}`)]),
      ...Array.from({ length: 20 }, (_, i) => [...operation(`old-${i}`, HOUR, [`urn:old:${i}`]), quad(DATA, `urn:old:${i}`)]),
    ].flat());
    const { run } = host(store);

    await expect(run()).resolves.toBe(20);
    expect(await size(store, DATA)).toBe(0);
    for (const n of [0, 299, 599]) expect(await size(store, assetGraph(n))).toBe(1);
    await expect(run()).resolves.toBe(0);
    expect(await size(store, META)).toBe(4 * keep);
  });

  it('keeps an old share of a sub-graph as well', async () => {
    const store = open();
    const base = `did:dkg:context-graph:${CG}/notes`;
    const inAsset = assetGraph(1).replace(DATA, `${base}/_shared_memory`);
    await store.insert([
      ...['stays', 'goes'].flatMap((id) => operation(id, HOUR, [`urn:${id}`])).map((row) => ({ ...row, graph: `${base}/_shared_memory_meta` })),
      quad(inAsset, 'urn:stays'), quad(`${base}/_shared_memory`, 'urn:goes'),
    ]);

    await expect(host(store).run()).resolves.toBe(1);

    expect([await size(store, inAsset), await size(store, `${base}/_shared_memory`)]).toEqual([1, 0]);
  });

  it.each([true, false])('keeps an entity whose name only begins like an expired one (store with updates: %s)', async (updates) => {
    const store = open();
    if (!updates) store.update = async () => { throw new UnsupportedTripleStoreCapabilityError('update', 'test'); };
    const root = 'urn:foo';
    const longer = 'urn:foobar';
    const both = [root, longer].flatMap((subject) => [quad(DATA, subject), quad(DATA, child(subject))]);
    await store.insert([
      ...operation('old', HOUR, [root]), ...operation('new', 0, [longer]), ...both,
      quad(META, root, WORKSPACE_OWNER_PREDICATE, '"peer"'), quad(META, longer, WORKSPACE_OWNER_PREDICATE, '"peer"'),
    ]);
    const asset = await share(store, 2, HOUR);

    await expect(host(store).run()).resolves.toBe(2);

    for (const subject of [root, child(root)]) expect(await size(store, DATA, subject)).toBe(0);
    for (const subject of [longer, child(longer)]) expect(await size(store, DATA, subject)).toBe(1);
    expect(await size(store, META, root)).toBe(0);
    expect(await size(store, META, longer)).toBe(1);
    expect(await size(store, asset.graph)).toBe(0);
    expect(await size(store, META, asset.op) + await size(store, META, asset.head)).toBe(0);
  });

  it('finds an operation again when its data could not be deleted, whether or not the store has updates', async () => {
    for (const updates of [true, false]) {
      const inner = open();
      const root = 'urn:foo';
      await inner.insert([...operation('old', HOUR, [root]), quad(DATA, root), quad(DATA, child(root))]);
      let failing = true;
      const store = new Proxy(inner, {
        get(target, method, receiver) {
          const value = Reflect.get(target, method, receiver);
          if (typeof value !== 'function') return value;
          if (method === 'update' && !updates) return async () => { throw new UnsupportedTripleStoreCapabilityError('update', 'test'); };
          return (...args: unknown[]) => {
            const text = JSON.stringify(args[0]);
            // One request for root and children, or the children's own.
            if (failing && (updates ? method === 'update' && text.includes(`${DATA}>`) : method === 'deleteBySubjectPrefix')) {
              return Promise.reject(new Error('Store scheduler queue wait timeout'));
            }
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      });
      const { run, lines } = host(store);
      await expect(run()).resolves.toBe(0);
      expect(lines).toEqual(['SWM cleanup failed after removing 0 expired operation(s): Store scheduler queue wait timeout']);
      expect(await size(inner, META)).toBeGreaterThan(0);

      failing = false;
      await expect(run()).resolves.toBe(1);
      expect(await size(inner, DATA) + await size(inner, META)).toBe(0);
    }
  });

  it('removes a bounded number of operations per run and goes on in the next', async () => {
    const store = open();
    await store.insert(Array.from({ length: 1_203 }, (_, i) => operation(`old-${i}`, HOUR, [`urn:root:${i}`])).flat());
    const { run, lines } = host(store);

    await expect(run()).resolves.toBe(1_000);
    expect(lines.at(-1)).toBe('SWM cleanup removed 1000 expired operation(s) in this run; more are waiting and the next run goes on');
    await expect(run()).resolves.toBe(203);
    expect(lines.at(-1)).toBe(`SWM cleanup for "${CG}": evicted 203 expired operation(s)`);
    expect(await size(store, META)).toBe(0);
    await expect(run()).resolves.toBe(0);
    expect(lines).toHaveLength(2);
  });

  it('says nothing about more operations when the bound was just enough', async () => {
    const store = open();
    await store.insert(Array.from({ length: 1_000 }, (_, i) => operation(`old-${i}`, HOUR)).flat());
    const { run, lines } = host(store);
    await expect(run()).resolves.toBe(1_000);
    expect(lines).toEqual([`SWM cleanup for "${CG}": evicted 1000 expired operation(s)`]);
  });

  it('stops with a warning when the store keeps listing operations it was told to delete', async () => {
    const inner = open();
    await inner.insert([1, 2].flatMap((i) => operation(`old-${i}`, HOUR)));
    const update = inner.update!.bind(inner);
    inner.update = async (sparql, options) => { if (!sparql.includes(`:old-1>`)) await update(sparql, options); };
    const { store, calls } = counted(inner);
    const { run, lines } = host(store);

    await expect(run()).resolves.toBe(0);
    expect(lines).toEqual([`SWM cleanup for "${META}" made no metadata-deletion progress; stopping this batch loop`]);
    expect(calls.filter(({ source }) => source === 'agent.swmCleanup.expiredOperations')).toHaveLength(2);
  });

  it('keeps a StorageACK copy this core still owes, and drops the record with an expired one', async () => {
    const store = open();
    const copies = [
      await share(store, 3, HOUR, ['urn:kept'], 'storage-ack-3'),
      await share(store, 4, HOUR, ['urn:gone'], 'storage-ack-4'),
    ];
    const ledger = copies.map((copy) => storageAckLedgerEntryQuads({
      operationSubject: copy.op, namespace: CG, metaGraph: META, contextGraphId: '55', kaUal: copy.kaUal,
      assertionVersion: 1, operation: 'publish', signedAt: new Date(Date.now() - HOUR),
    }));
    await store.insert(ledger.flat());
    await store.insert([quad(STORAGE_ACK_LEDGER_GRAPH, copies[1]!.op, `${DKG}storageAckUnregisteredAt`, xsdDateTimeLiteral(new Date()))]);

    await expect(host(store, 'core').run()).resolves.toBe(1);

    expect(await size(store, copies[0]!.graph)).toBe(1);
    expect(await size(store, META, copies[0]!.op)).toBeGreaterThan(0);
    expect(await size(store, STORAGE_ACK_LEDGER_GRAPH, copies[0]!.op)).toBe(ledger[0]!.length);
    expect(await size(store, copies[1]!.graph)).toBe(0);
    expect(await size(store, META, copies[1]!.op)).toBe(0);
    expect(await size(store, STORAGE_ACK_LEDGER_GRAPH, copies[1]!.op)).toBe(0);
  });

  it('keeps a share that was stored anew under the same operation while the run was on its way', async () => {
    const inner = open();
    const again = await share(inner, 5, HOUR);
    const query = inner.query.bind(inner);
    inner.query = async (sparql, options) => {
      const result = await query(sparql, options);
      if (options?.source === 'agent.swmCleanup.graphScopedMetadata') {
        await inner.deleteByPattern({ graph: META, subject: again.op, predicate: `${DKG}publishedAt` });
        await inner.insert([quad(META, again.op, `${DKG}publishedAt`, xsdDateTimeLiteral(new Date()))]);
      }
      return result;
    };

    await host(inner).run();

    expect(await size(inner, again.graph)).toBe(1);
    expect(await size(inner, META, again.op)).toBeGreaterThan(1);
    expect(await size(inner, META, again.head)).toBeGreaterThan(0);
  });

  it('spends at most five requests on a graph-scoped operation', async () => {
    const inner = open();
    for (let n = 100; n < 150; n += 1) await share(inner, n, HOUR);
    const { store, calls } = counted(inner);

    await expect(host(store).run()).resolves.toBe(50);

    expect(await size(inner, META)).toBe(0);
    expect(calls.length / 50).toBeLessThanOrEqual(5);
  });

  it('removes shares without going through the metadata of all others for each of them', async () => {
    const store = open();
    const others = 4_000;
    await store.insert(Array.from({ length: others }, (_, i) => [
      ...operation(`fresh-${i}`, 0), quad(META, `did:dkg:otp:20430/${AUTHOR}/${10_000 + i}#dkg-swm-head`, `${DKG}shareOperationId`, `"fresh-${i}"`),
    ]).flat());
    for (let n = 0; n < 50; n += 1) await share(store, n, HOUR);
    const query = store.query.bind(store);
    let ms = 0;
    store.query = async (sparql, options) => {
      const start = performance.now();
      const result = await query(sparql, options);
      if (['graphScopedMetadata', 'currentHeadOwner', 'headOperations'].includes(options?.source?.split('.').pop() ?? '')) ms += performance.now() - start;
      return result;
    };
    let once = Infinity;
    for (let i = 0; i < 3; i += 1) {
      const start = performance.now();
      await query(`SELECT ?op WHERE { GRAPH <${META}> { ?op <${DKG}shareOperationId> ?id ; <${DKG}publishedAt> ?ts } }`);
      once = Math.min(once, performance.now() - start);
    }

    await expect(host(store).run()).resolves.toBe(50);

    expect(await size(store, META)).toBe(others * 4);
    // Compared with reading all shares once. It was more than fifty times that.
    expect(ms).toBeLessThan(once * 10);
  });

  it.each([
    ['still owed', [], true],
    ['given up', ['storageAckUnregisteredAt'], false],
    ['replaced', ['storageAckSupersededAt'], false],
    ['past the longest time, but seen on chain', ['storageAckRegisteredAt'], true],
    ['past the longest time, and its target on chain is not known', [], false],
  ] as const)('looks at every operation of a head: another copy is %s', async (state, stamps, stays) => {
    const store = open();
    const copy = await share(store, 6, HOUR);
    // No operation by its type, so the run does not list it itself.
    const other = `${copy.op}:signed`;
    const age = state.startsWith('past') ? 400 * 24 * HOUR : HOUR;
    await store.insert([
      quad(META, other, `${DKG}shareOperationId`, '"v2-6"'), quad(META, other, `${DKG}publishedAt`, xsdDateTimeLiteral(new Date(Date.now() - age))),
      ...storageAckLedgerEntryQuads({
        operationSubject: other, namespace: CG, metaGraph: META, contextGraphId: '55', kaUal: copy.kaUal,
        assertionVersion: 1, operation: 'publish', signedAt: new Date(Date.now() - age),
      }).filter(({ predicate }) => !state.endsWith('not known') || predicate !== `${DKG}storageAckContextGraphId`),
      ...stamps.map((stamp) => quad(STORAGE_ACK_LEDGER_GRAPH, other, `${DKG}${stamp}`, xsdDateTimeLiteral(new Date()))),
    ]);

    await expect(host(store, 'core').run()).resolves.toBe(1);

    expect(await size(store, META, copy.op)).toBe(0);
    expect(await size(store, copy.graph)).toBe(stays ? 1 : 0);
    expect(await size(store, META, copy.head) > 0).toBe(stays);
  });

  describe('a share beside which another operation of its version was stored', () => {
    const KA_UAL = `did:dkg:otp:20430/${AUTHOR}/9`;
    const content = (text: string): Quad[] => [quad('', 'urn:asset:9', 'http://schema.org/name', `"${text}"`)];

    /** Stored through the production writers, as a share, an update or a confirmation is; only a share takes the head. */
    async function store9(
      store: TripleStore, shareOperationId: string, ageMs: number,
      { version = 1, quads = content('one'), privateRoot, takesHead = false }: { version?: number; quads?: Quad[]; privateRoot?: Uint8Array; takesHead?: boolean } = {},
    ): Promise<string> {
      const operation = {
        store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal: KA_UAL, assertionVersion: String(version), shareOperationId, quads,
        publisherPeerId: 'peer', timestamp: new Date(Date.now() - ageMs),
        ...(privateRoot ? { privateMerkleRoot: privateRoot, privateTripleCount: 1 } : { privateTripleCount: 0 }),
      };
      await storeKnowledgeAssetOperationPublicQuads(operation);
      if (takesHead) {
        await storeKnowledgeAssetWorkspaceHead(operation);
        await store.insert(quads.map((entry) => ({ ...entry, graph: graph9 })));
      }
      return `urn:dkg:share:${CG}:${shareOperationId}`;
    }
    const graph9 = knowledgeAssetLayerGraphUri(CG, MemoryLayer.SharedWorkingMemory, createGraphKnowledgeAssetScope(KA_UAL, 1));
    const headOf = (store: TripleStore) =>
      resolveKnowledgeAssetWorkspaceHead({ store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal: KA_UAL });
    const gone = async (store: TripleStore) =>
      await remainsOfShare(store, { contextGraphId: CG, name: 'nine', agentAddress: AUTHOR, kaUal: KA_UAL, sharedMemoryGraph: graph9 }) === 'nothing';

    it('leaves the copy to a newer one with the same content, and goes for good when that has expired too', async () => {
      const store = open();
      const old = await store9(store, 'share', 3 * HOUR, { takesHead: true });
      await store9(store, 'older-update', HOUR);
      const update = await store9(store, 'update', HOUR / 2);

      await expect(host(store, 'edge', 2 * HOUR).run()).resolves.toBe(1);

      expect([await size(store, META, old), await size(store, graph9)]).toEqual([0, 1]);
      expect((await headOf(store))?.shareOperationIds).toEqual(['update']);
      expect(await gone(store)).toBe(false);

      await expect(host(store).run()).resolves.toBe(2);

      expect([await size(store, META, update), await size(store, graph9), await headOf(store)]).toEqual([0, 0, undefined]);
      expect(await gone(store)).toBe(true);
    });

    it('leaves the copy to one that this Core signed for and still owes, however old', async () => {
      const store = open();
      await store9(store, 'share', 2 * HOUR, { takesHead: true });
      const signed = await store9(store, 'signed', HOUR);
      await store.insert(storageAckLedgerEntryQuads({
        operationSubject: signed, namespace: CG, metaGraph: META, contextGraphId: '55', kaUal: KA_UAL,
        assertionVersion: 1, operation: 'publish', signedAt: new Date(Date.now() - HOUR),
      }));

      await expect(host(store, 'core').run()).resolves.toBe(1);

      expect(await size(store, graph9)).toBe(1);
      expect((await headOf(store))?.shareOperationIds).toEqual(['signed']);
    });

    it('takes only the expired name off a head that names others, as a queued publish counts on its own', async () => {
      const store = open();
      await store9(store, 'share', 3 * HOUR, { takesHead: true });
      await store9(store, 'queued', HOUR);
      await store9(store, 'newer', HOUR / 2);
      await store9(store, 'not-on-the-head', 0);
      await store.insert(['queued', 'newer'].map((id) => quad(META, `${KA_UAL}#dkg-swm-head`, `${DKG}shareOperationId`, `"${id}"`)));

      await expect(host(store, 'edge', 2 * HOUR).run()).resolves.toBe(1);

      expect([...(await headOf(store))!.shareOperationIds].sort()).toEqual(['newer', 'queued']);
      expect(await size(store, graph9)).toBe(1);
    });

    it('passes it on as well on a store without updates', async () => {
      const store = open();
      Object.defineProperty(store, 'update', { value: undefined });
      await store9(store, 'share', 3 * HOUR, { takesHead: true });
      await store9(store, 'update', HOUR);

      await expect(host(store, 'edge', 2 * HOUR).run()).resolves.toBe(1);

      expect((await headOf(store))?.shareOperationIds).toEqual(['update']);
    });

    it('does not leave it to one that the same run removes, as one of its two times is over', async () => {
      const store = open();
      await store9(store, 'share', 2 * HOUR, { takesHead: true });
      const copied = await store9(store, 'copied', 0);
      await store.insert([quad(META, copied, `${DKG}publishedAt`, xsdDateTimeLiteral(new Date(Date.now() - 2 * HOUR)))]);

      await expect(host(store, 'edge', HOUR).run()).resolves.toBe(2);

      expect([await size(store, META, copied), await size(store, graph9), await headOf(store)]).toEqual([0, 0, undefined]);
      expect(await gone(store)).toBe(true);
    });

    it.each([
      ['other content', { quads: content('two') }],
      ['another version', { version: 2 }],
      ['another private part', { privateRoot: new Uint8Array(32).fill(7) }],
    ])('does not leave it to one with %s', async (_what, change) => {
      const store = open();
      await store9(store, 'share', HOUR, { takesHead: true });
      const other = await store9(store, 'other', 0, change);

      await expect(host(store).run()).resolves.toBe(1);

      expect([await size(store, graph9), await size(store, META, `${KA_UAL}#dkg-swm-head`)]).toEqual([0, 0]);
      expect(await size(store, META, other)).toBeGreaterThan(1);
    });
  });

  it('lets a head go with its other operation when only one of the two times of that keeps it', async () => {
    const store = open();
    const copy = await share(store, 8, HOUR);
    const other = `${copy.op}:signed`;
    await store.insert([
      quad(META, other, RDF_TYPE, `${DKG}WorkspaceOperation`),
      quad(META, other, `${DKG}shareOperationId`, '"v2-8"'),
      ...[HOUR, 400 * 24 * HOUR].map((age) => quad(META, other, `${DKG}publishedAt`, xsdDateTimeLiteral(new Date(Date.now() - age)))),
      ...storageAckLedgerEntryQuads({
        operationSubject: other, namespace: CG, metaGraph: META, contextGraphId: '55', kaUal: copy.kaUal,
        assertionVersion: 1, operation: 'publish', signedAt: new Date(Date.now() - HOUR),
      }).filter(({ predicate }) => predicate !== `${DKG}storageAckContextGraphId`),
    ]);

    // An operation is as old as its earliest time, and this one is past what a Core keeps for the chain.
    await expect(host(store, 'core').run()).resolves.toBe(2);

    expect([await size(store, copy.graph), await size(store, META, copy.op), await size(store, META, other)]).toEqual([0, 0, 0]);
  });
});
