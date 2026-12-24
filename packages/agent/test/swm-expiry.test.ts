// SPDX-License-Identifier: Apache-2.0
/**
 * What one run of the shared-memory expiry asks of the store, and what it
 * leaves alone: it looks up where expired roots are instead of trying every
 * graph, spares the current copy of a graph-scoped share, keeps an old share
 * that may be the only copy of a published asset, and removes a bounded number
 * of operations per run.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  MemoryLayer, WORKSPACE_OWNER_PREDICATE, contextGraphSharedMemoryMetaUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import {
  STORAGE_ACK_LEDGER_GRAPH, generateKnowledgeAssetShareMetadata, storageAckLedgerEntryQuads, storeKnowledgeAssetWorkspaceHead,
  xsdDateTimeLiteral,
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
const child = (root: string) => `${root}/.well-known/genid/b0`;
const assetGraph = (n: number) => `${DATA}/0x2222222222222222222222222222222222222222/${n}`;
/** The graph of the asset's published copy. */
const published = (n: number) => assetGraph(n).replace('/_shared_memory/', '/_verifiable_memory/');
const quad = (graph: string, subject: string, predicate = 'http://schema.org/name', object = '"x"'): Quad => ({ graph, subject, predicate, object });

function operation(id: string, ageMs: number, roots: readonly string[] = []): Quad[] {
  const subject = `urn:dkg:share:${CG}:${id}`;
  return [
    quad(META, subject, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', `${DKG}WorkspaceOperation`),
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
function host(store: TripleStore, nodeRole: 'edge' | 'core' = 'edge') {
  const lines: string[] = [];
  const log = (_ctx: unknown, message: string) => { lines.push(message); };
  const owned = new Map<string, Map<string, string>>();
  const agent = {
    store, config: { nodeRole, sharedMemoryTtlMs: 60_000 }, log: { info: log, warn: log }, swmCleanupInFlight: null,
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
      ...roots.flatMap((root, i) => [assetGraph(i % 2), published(i % 2)].flatMap((graph) => [quad(graph, root), quad(graph, child(root))])),
      ...Array.from({ length: 300 }, (_, n) => quad(assetGraph(n), `urn:neighbour:${n}`)),
      ...[0, 1].map((n) => quad(published(n), `urn:neighbour:${n}`)),
      quad(META, roots[7]!, WORKSPACE_OWNER_PREDICATE, '"peer"'),
      quad(META, 'urn:neighbour:0', WORKSPACE_OWNER_PREDICATE, '"peer"'),
      quad(META, roots[7]!, 'urn:another:row'),
    ]);
    const { store, calls } = counted(inner);
    const { run, lines, owned } = host(store);
    owned.set(CG, new Map([[roots[3]!, 'peer'], ['urn:neighbour:0', 'peer']]));

    await expect(run()).resolves.toBe(1);

    for (let n = 0; n < 300; n += 1) expect(await size(inner, assetGraph(n))).toBe(1);
    for (const n of [0, 1]) expect(await size(inner, published(n))).toBe(101);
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
    await store.insert([...operation('old', HOUR, [root]), quad(DATA, root), quad(assetGraph(9), root), quad(published(9), root)]);

    await expect(host(store).run()).resolves.toBe(1);

    expect(await size(store, fresh.graph)).toBe(2);
    expect(await size(store, META, fresh.op)).toBeGreaterThan(0);
    expect(await size(store, META, fresh.head)).toBeGreaterThan(0);
    expect(await size(store, DATA)).toBe(0);
    expect(await size(store, assetGraph(9))).toBe(0);
  });

  it('keeps an old share with its operation unless the published copy of its asset is here', async () => {
    const inner = open();
    const [only, both] = ['urn:only:here', 'urn:published:too'];
    await inner.insert([
      ...operation('only', HOUR, [only, 'urn:shared:entity']), ...operation('both', HOUR, [both]),
      ...[only, child(only), 'urn:shared:entity'].map((subject) => quad(assetGraph(1), subject)),
      ...[assetGraph(2), published(2)].flatMap((graph) => [both, child(both), 'urn:shared:entity'].map((subject) => quad(graph, subject))),
      ...[only, both].map((root) => quad(META, root, WORKSPACE_OWNER_PREDICATE, '"peer"')),
    ]);
    const record = await size(inner, META, `urn:dkg:share:${CG}:only`);
    const { store, calls } = counted(inner);
    const { run, lines, owned } = host(store);
    owned.set(CG, new Map([[only, 'peer'], [both, 'peer']]));

    await expect(run()).resolves.toBe(1);

    expect(await size(inner, assetGraph(1))).toBe(3);
    expect(await size(inner, META, `urn:dkg:share:${CG}:only`)).toBe(record);
    expect(await size(inner, META, only)).toBe(1);
    expect(await size(inner, META, `urn:dkg:share:${CG}:both`)).toBe(0);
    expect(await size(inner, assetGraph(2), both) + await size(inner, assetGraph(2), child(both)) + await size(inner, META, both)).toBe(0);
    expect(await size(inner, published(2))).toBe(3);
    expect([...owned.get(CG)!.keys()]).toEqual([only]);
    expect(lines).toEqual([`SWM cleanup for "${CG}": evicted 1 expired operation(s)`]);

    // The next run does not look at it again, and still finds nothing to remove.
    calls.length = 0;
    await expect(run()).resolves.toBe(0);
    expect(calls.filter(({ source }) => source?.startsWith('agent.swmCleanup.')).map(({ source }) => source))
      .toEqual(['agent.swmCleanup.expiredOperations']);
    expect(await size(inner, assetGraph(1))).toBe(3);

    // The mark goes with the operation.
    expect(await size(inner, STORAGE_ACK_LEDGER_GRAPH)).toBe(2);
    await inner.update!(storageAckLedgerOrphansDeleteUpdate());
    expect(await size(inner, STORAGE_ACK_LEDGER_GRAPH)).toBe(2);
    await inner.deleteByPattern({ graph: META, subject: `urn:dkg:share:${CG}:only` });
    await inner.update!(storageAckLedgerOrphansDeleteUpdate());
    expect(await size(inner, STORAGE_ACK_LEDGER_GRAPH)).toBe(0);
  });

  it('keeps an old share whole when the published copy here lacks a row of it', async () => {
    const store = open();
    const roots = [1, 2, 3].map((n) => `urn:old:${n}`);
    await store.insert(roots.flatMap((root, i) => [
      ...operation(`old-${i}`, HOUR, [root]), quad(assetGraph(i), root), quad(assetGraph(i), child(root)), quad(published(i), root),
    ]));
    await store.insert([
      quad(published(1), child(roots[1]!)), quad(published(1), 'urn:more'),
      quad(published(2), child(roots[2]!), 'http://schema.org/name', '"another value"'),
    ]);

    await expect(host(store).run()).resolves.toBe(1);

    expect(await Promise.all([0, 1, 2].map((n) => size(store, assetGraph(n))))).toEqual([2, 0, 2]);
    expect(await Promise.all([0, 1, 2].map((n) => size(store, published(n))))).toEqual([1, 3, 2]);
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

  it('finds the published copy of an asset under the other spelling of its author, and in the sub-graph of the share', async () => {
    const store = open();
    const author = '0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD';
    const inSubGraph = `did:dkg:context-graph:${CG}/notes`;
    const subMeta = `${inSubGraph}/_shared_memory_meta`;
    const shares = [
      { meta: META, base: `did:dkg:context-graph:${CG}`, n: 1, copy: `did:dkg:context-graph:${CG}` },
      { meta: subMeta, base: inSubGraph, n: 2, copy: inSubGraph },
      { meta: subMeta, base: inSubGraph, n: 3, copy: `did:dkg:context-graph:${CG}` },
      { meta: subMeta, base: inSubGraph, n: 4, copy: undefined },
    ];
    for (const { meta, base, n, copy } of shares) {
      await store.insert([
        ...operation(`old-${n}`, HOUR, [`urn:old:${n}`]).map((row) => ({ ...row, graph: meta })),
        quad(`${base}/_shared_memory/${author}/${n}`, `urn:old:${n}`),
        ...(copy ? [quad(`${copy}/_verifiable_memory/${author.toLowerCase()}/${n}`, `urn:old:${n}`)] : []),
      ]);
    }

    await expect(host(store).run()).resolves.toBe(3);

    for (const { base, n, copy } of shares) expect(await size(store, `${base}/_shared_memory/${author}/${n}`)).toBe(copy ? 0 : 1);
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
});
