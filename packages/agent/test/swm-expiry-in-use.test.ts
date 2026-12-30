// SPDX-License-Identifier: Apache-2.0
/**
 * Expired shares that a publish still needs stay in shared memory: while the
 * node publishes the asset, while a queued publish of the share is unfinished,
 * and while a transaction of the asset is not settled. They go once that is over.
 * On Oxigraph, and in the Blazegraph lane there.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MemoryLayer, contextGraphSharedMemoryMetaUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import {
  TripleStoreAsyncLiftPublisher, generateKnowledgeAssetShareMetadata, storeKnowledgeAssetWorkspaceHead, swmKaWriteLockKey, withKeyedLocks,
  xsdDateTimeLiteral,
} from '@origintrail-official/dkg-publisher';
import {
  BlazegraphNamespaceManager, BlazegraphStore, GraphManager, OxigraphStore, blazegraphNamespaceApiUrlFromSparqlEndpoint, type Quad, type QueryResult, type TripleStore,
} from '@origintrail-official/dkg-storage';
import { kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';
import { DKGAgent } from '../src/index.js';
import { runQueuedPublish } from '../src/late-publish-record.js';
import { dropFromMemory, keepTransactionInMemory } from '../src/late-publish-store.js';

const CG = 'in-use-cg';
const META = contextGraphSharedMemoryMetaUri(CG);
const DKG = 'http://dkg.io/ontology/';
const AUTHOR = '0x1111111111111111111111111111111111111111';
const HOUR = 60 * 60_000;
const UNSETTLED = 'urn:dkg:local:unconfirmed-publishes';
const quad = (graph: string, subject: string, predicate = 'http://schema.org/name', object = '"x"'): Quad => ({ graph, subject, predicate, object });

/** One graph-scoped share with its head and its data, through the production writers. */
async function share(store: TripleStore, n: number, ageMs = HOUR, now = Date.now(), halfWay = async () => {}) {
  const kaUal = `did:dkg:otp:20430/${AUTHOR}/${n}`;
  const shareOperationId = `share-${n}`;
  const metadata = generateKnowledgeAssetShareMetadata({
    shareOperationId, contextGraphId: CG, kaUal, assertionVersion: 1, publicTripleCount: 1, publisherPeerId: 'peer', timestamp: new Date(now - ageMs),
  }, META);
  await store.insert(metadata);
  await halfWay();
  await storeKnowledgeAssetWorkspaceHead({ store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal, assertionVersion: 1, shareOperationId });
  const graph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.SharedWorkingMemory, createGraphKnowledgeAssetScope(kaUal, 1));
  await store.insert([quad(graph, `urn:asset:${n}`)]);
  return { op: metadata[0]!.subject, graph, head: `${kaUal}#dkg-swm-head`, kaUal, shareOperationId };
}
type Share = Awaited<ReturnType<typeof share>>;

/** The agent's own method over a bare store: no node, no chain. */
function host(store: TripleStore) {
  const lines: string[] = [];
  const log = (_ctx: unknown, message: string) => { lines.push(message); };
  const agent = {
    store, config: { nodeRole: 'edge', sharedMemoryTtlMs: 60_000 }, log: { info: log, warn: log }, swmCleanupInFlight: null,
    writeLocks: new Map<string, Promise<void>>(), workspaceOwnedEntities: new Map(),
    ensureStorageAckLedgerReady: async () => true, listStorageAckLedgerNamespaces: async () => [CG],
  } as unknown as DKGAgent;
  return { agent, lines, run: () => DKGAgent.prototype.cleanupExpiredSharedMemory.call(agent) };
}

const unsettled = ({ kaUal }: Share, n = 1): Quad[] => {
  const txHash = `0x${n.toString(16).padStart(64, '0')}`;
  const tx = `${UNSETTLED}:${txHash}`;
  const record = Buffer.from(JSON.stringify({ txHash, signedAtMs: Date.now(), request: { kaUal } })).toString('base64url');
  return [quad(UNSETTLED, tx, `${UNSETTLED}:ual`, `"${kaUal}"`), quad(UNSETTLED, tx, `${UNSETTLED}:record`, `"${record}"`)];
};
const enqueue = (store: TripleStore, { kaUal, shareOperationId }: Share, name = 'albums') => new TripleStoreAsyncLiftPublisher(store).enqueueKnowledgeAssetVmPublish(
  kaVmPublishRequest({ contextGraphId: CG, name, kaUal, reservedUal: kaUal, shareOperationId }));

/** Oxigraph; in the Blazegraph lane a namespace of its own there, gone after the test. */
async function openStore(cleanups: Array<() => Promise<unknown>>): Promise<TripleStore> {
  const url = process.env['BLAZEGRAPH_TEST_URL'];
  if (process.env['DKG_REQUIRE_BLAZEGRAPH'] === '1' && !url) throw new Error('Blazegraph endpoint required');
  let store: TripleStore;
  if (url) {
    const manager = new BlazegraphNamespaceManager({ namespaceApiUrl: blazegraphNamespaceApiUrlFromSparqlEndpoint(url) });
    const handles = await manager.acquireMany([`open-publish-${randomUUID()}`]);
    cleanups.push(() => manager.disposeAll(handles));
    store = new BlazegraphStore(handles[0]!.sparqlUrl);
  } else store = new OxigraphStore();
  cleanups.push(() => store.close());
  return store;
}

describe('an expired share that a publish needs', () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  const open = () => openStore(cleanups);
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
  const size = async (store: TripleStore, graph: string, subject?: string) => {
    const result = await store.query(`SELECT ?p WHERE { GRAPH <${graph}> { ${subject ? `<${subject}>` : '?s'} ?p ?o } }`);
    return result.type === 'bindings' ? result.bindings.length : -1;
  };
  const rowsOf = async (store: TripleStore, of: Share) => [await size(store, of.graph), await size(store, META, of.op), await size(store, META, of.head)];

  it.each<[string, (store: TripleStore, asset: Share) => Promise<() => Promise<unknown>>]>([
    ['a transaction is not settled', async (store, asset) => {
      await store.insert(unsettled(asset));
      return () => store.dropGraph(UNSETTLED);
    }],
    ['a transaction that the store did not take is not settled', async (store, { kaUal }) => {
      const txHash = `0x${'ab'.repeat(32)}`;
      keepTransactionInMemory(store, { txHash, signedAtMs: Date.now(), request: { kaUal } as never });
      return async () => dropFromMemory(store, txHash);
    }],
    ['a queued publish is unfinished', async (store, asset) => {
      const id = await enqueue(store, asset);
      return () => new TripleStoreAsyncLiftPublisher(store).cancel(id);
    }],
  ])('stays whole while %s, beside one that goes', async (_what, arrange) => {
    const store = await open();
    const needed = await share(store, 1);
    const other = await share(store, 2);
    const before = await rowsOf(store, needed);
    const end = await arrange(store, needed);
    const { run, lines } = host(store);

    await expect(run()).resolves.toBe(1);
    expect(await rowsOf(store, needed)).toEqual(before);
    expect(await rowsOf(store, other)).toEqual([0, 0, 0]);
    expect(lines).toEqual([`SWM cleanup for "${CG}": evicted 1 expired operation(s)`]);
    await expect(run()).resolves.toBe(0);

    await end();
    await expect(run()).resolves.toBe(1);
    expect(await rowsOf(store, needed)).toEqual([0, 0, 0]);
  });

  it('stays while this node publishes the asset', async () => {
    const store = await open();
    const asset = await share(store, 3);
    const before = await rowsOf(store, asset);
    const { agent, run, lines } = host(store);

    await expect(runQueuedPublish(agent, asset.kaUal, run)).resolves.toBe(0);
    expect(await rowsOf(store, asset)).toEqual(before);
    expect(lines).toEqual([]);

    await expect(run()).resolves.toBe(1);
    expect(await rowsOf(store, asset)).toEqual([0, 0, 0]);
  });

  it.each<[string, string, (store: TripleStore, asset: Share, agent: DKGAgent) => Promise<unknown>]>([
    ['a transaction was sent', 'graphScopedMetadata', (store, asset) => store.insert(unsettled(asset))],
    ['a publish was queued', 'graphScopedMetadata', (store, asset) => enqueue(store, asset)],
    ['a publish began', 'graphScopedMetadata', async (_store, asset, agent) => { void runQueuedPublish(agent, asset.kaUal, () => new Promise(() => {})); }],
    ['a publish began', 'headOperations', async (_store, asset, agent) => { void runQueuedPublish(agent, asset.kaUal, () => new Promise(() => {})); }],
    ['a publish began and left a transaction', 'currentHeadOwner', (store, asset, agent) => runQueuedPublish(agent, asset.kaUal, () => store.insert(unsettled(asset)))],
    ['a publish began and left a transaction', 'headOperations', (store, asset, agent) => runQueuedPublish(agent, asset.kaUal, () => store.insert(unsettled(asset)))],
  ])('stays when %s after the run had listed it (%s)', async (_what, moment, happen) => {
    const store = await open();
    const asset = await share(store, 4);
    const other = await share(store, 5);
    const before = await rowsOf(store, asset);
    const { agent, run, lines } = host(store);
    const query = store.query.bind(store);
    let happened = false;
    store.query = async (sparql, options) => {
      const result = await query(sparql, options);
      // Where the shares are asked for one by one: right after the question about this one.
      if (options?.source === `agent.swmCleanup.${moment}` && (moment === 'graphScopedMetadata' || sparql.includes(asset.op)) && !happened) {
        happened = true;
        await happen(store, asset, agent);
      }
      return result;
    };

    await expect(run()).resolves.toBe(1);

    expect(happened).toBe(true);
    expect(await rowsOf(store, asset)).toEqual(before);
    expect(await rowsOf(store, other)).toEqual([0, 0, 0]);
    expect(lines).toEqual([`SWM cleanup for "${CG}": evicted 1 expired operation(s)`]);
  });

  it('stays when a publish that was running leaves a transaction between the two last looks', async () => {
    const store = await open();
    const asset = await share(store, 14);
    const before = await rowsOf(store, asset);
    const { agent, run } = host(store);
    const query = store.query.bind(store);
    let publish: Promise<unknown> | undefined;
    let end = () => {};
    store.query = async (sparql, options) => {
      const result = await query(sparql, options);
      if (options?.source === 'agent.swmCleanup.graphScopedMetadata') {
        publish ??= runQueuedPublish(agent, asset.kaUal, () => new Promise<void>(resolve => { end = resolve; }).then(() => store.insert(unsettled(asset))));
      }
      if (options?.source === 'agent.swmCleanup.currentHeadOwner') {
        end();
        await publish;
      }
      return result;
    };

    await expect(run()).resolves.toBe(0);
    expect(await rowsOf(store, asset)).toEqual(before);
  });

  it('leaves a share alone for the rest of the run when its publish is over before the next listing', async () => {
    const store = await open();
    const asset = await share(store, 6);
    const { agent, run, lines } = host(store);
    const query = store.query.bind(store);
    let publish: Promise<unknown> | undefined;
    let end = () => {};
    let listed = 0;
    store.query = async (sparql, options) => {
      if (options?.source === 'agent.swmCleanup.expiredOperations' && (listed += 1) === 2) {
        end();
        await publish;
      }
      const result = await query(sparql, options);
      if (options?.source === 'agent.swmCleanup.graphScopedMetadata') {
        publish ??= runQueuedPublish(agent, asset.kaUal, () => new Promise<void>(resolve => { end = resolve; }));
      }
      return result;
    };

    await expect(run()).resolves.toBe(0);
    expect([listed, await size(store, asset.graph), lines]).toEqual([2, 1, []]);
    await expect(run()).resolves.toBe(1);
  });

  it('gets to the shares behind more than a batch of those in use, and names them in blocks', async () => {
    const store = await open();
    const inUse = 260; // more than one listing holds, and more than one request names
    for (let n = 100; n < 100 + inUse; n += 1) {
      const asset = await share(store, n);
      if (n % 2 === 0) await enqueue(store, asset, `asset-${n}`);
      else await store.insert(unsettled(asset, n));
    }
    const free = await share(store, 9);
    const asked: string[] = [];
    const query = store.query.bind(store);
    store.query = async (sparql, options) => { asked.push(options?.source ?? ''); return query(sparql, options); };

    await expect(host(store).run()).resolves.toBe(1);

    expect(await rowsOf(store, free)).toEqual([0, 0, 0]);
    expect(asked.filter(source => source === 'agent.openPublishes.expiredShares')).toHaveLength(2);
    const left = await store.query(`SELECT DISTINCT ?op WHERE { GRAPH <${META}> { ?op <${DKG}publishedAt> ?ts } }`);
    expect(left.type === 'bindings' ? left.bindings.length : -1).toBe(inUse);
  }, 120_000); // 260 shares through the production writers take about half a minute on Blazegraph.

  it('takes no longer for each share when thousands of publishes are queued', async () => {
    const store = await open();
    const due = 60;
    for (let n = 400; n < 400 + due; n += 1) await share(store, n);
    const [queue, C] = ['urn:dkg:publisher:control-plane', 'urn:dkg:publisher:'];
    await store.insert(Array.from({ length: 3_000 }, (_, n) => [
      quad(queue, `${C}lift-job:${n}`, `${C}hasRequest`, `${C}lift-request:${n}`), quad(queue, `${C}lift-job:${n}`, `${C}status`, '"accepted"'),
      quad(queue, `${C}lift-request:${n}`, `${C}shareOperationId`, `"another-${n}"`),
    ]).flat());

    await expect(host(store).run()).resolves.toBe(due);
  }, 30_000);

  it('gets to the free share also behind thousands of shares in use', async () => {
    const store = await open();
    const [queue, C, inUse] = ['urn:dkg:publisher:control-plane', 'urn:dkg:publisher:', 3_000];
    const old = new Date(Date.now() - HOUR);
    await store.insert(Array.from({ length: inUse }, (_, n) => [
      ...generateKnowledgeAssetShareMetadata({ shareOperationId: `queued-${n}`, contextGraphId: CG, kaUal: `did:dkg:otp:20430/${AUTHOR}/${1_000 + n}`,
        assertionVersion: 1, publicTripleCount: 1, publisherPeerId: 'peer', timestamp: old }, META),
      quad(queue, `${C}lift-job:${n}`, `${C}hasRequest`, `${C}lift-request:${n}`), quad(queue, `${C}lift-job:${n}`, `${C}status`, '"accepted"'),
      quad(queue, `${C}lift-request:${n}`, `${C}shareOperationId`, `"queued-${n}"`),
    ]).flat());
    const free = await share(store, 9);
    const { run, lines } = host(store);

    await expect(run()).resolves.toBe(1);
    await expect(run()).resolves.toBe(0);

    expect(await rowsOf(store, free)).toEqual([0, 0, 0]);
    expect(lines).toEqual([`SWM cleanup for "${CG}": evicted 1 expired operation(s)`]);
    const left = await store.query(`SELECT DISTINCT ?op WHERE { GRAPH <${META}> { ?op <${DKG}publishedAt> ?ts } }`);
    expect(left.type === 'bindings' ? left.bindings.length : -1).toBe(inUse);
  }, 30_000);

  it.each([
    'publisher.asyncLift.unfinishedShares', 'agent.openPublishes.transactions', 'agent.openPublishes.expiredShares',
  ])('removes nothing while the open publishes cannot be read (%s)', async (source) => {
    const store = await open();
    const asset = await share(store, 10);
    const before = await rowsOf(store, asset);
    const needed = await share(store, 11);
    await store.insert(unsettled(needed));
    const { run, lines } = host(store);
    const query = store.query.bind(store);
    let busy = true;
    store.query = async (sparql, options) => {
      if (busy && options?.source === source) throw new Error('the store is busy');
      return query(sparql, options);
    };

    await expect(run()).resolves.toBe(0);
    expect(await rowsOf(store, asset)).toEqual(before);
    expect(lines).toEqual(['SWM cleanup failed after removing 0 expired operation(s): the store is busy']);

    busy = false;
    await expect(run()).resolves.toBe(1);
    expect(await rowsOf(store, asset)).toEqual([0, 0, 0]);
  });

  it('asks only for the open publishes and the expired shares when nothing is due', async () => {
    const store = await open();
    await share(store, 12, 0);
    const asked: string[] = [];
    const query = store.query.bind(store);
    store.query = async (sparql, options) => { asked.push(options?.source ?? ''); return query(sparql, options); };

    await expect(host(store).run()).resolves.toBe(0);

    expect(asked.filter(source => /^(agent\.(swmCleanup|openPublishes)|publisher\.asyncLift)\./.test(source)))
      .toEqual(['publisher.asyncLift.unfinishedShares', 'agent.openPublishes.transactions', 'agent.swmCleanup.expiredOperations']);
  });

  it('keeps an expired share without a record of its own that a queued publish names', async () => {
    const store = await open();
    const old = (id: string) => [
      quad(META, `urn:dkg:share:${CG}:${id}`, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', `${DKG}WorkspaceOperation`),
      quad(META, `urn:dkg:share:${CG}:${id}`, `${DKG}shareOperationId`, `"${id}"`),
      quad(META, `urn:dkg:share:${CG}:${id}`, `${DKG}publishedAt`, xsdDateTimeLiteral(new Date(Date.now() - HOUR))),
      quad(META, `urn:dkg:share:${CG}:${id}`, `${DKG}rootEntity`, `urn:${id}`), quad(`did:dkg:context-graph:${CG}/_shared_memory`, `urn:${id}`),
    ];
    await store.insert([...old('queued'), ...old('free')]);
    await enqueue(store, { shareOperationId: 'queued', kaUal: `did:dkg:otp:20430/${AUTHOR}/7` } as Share);

    await expect(host(store).run()).resolves.toBe(1);

    expect(await size(store, `did:dkg:context-graph:${CG}/_shared_memory`, 'urn:queued')).toBe(1);
    expect(await size(store, `did:dkg:context-graph:${CG}/_shared_memory`, 'urn:free')).toBe(0);
  });

  it('keeps such a share also when the publish is queued after the run had listed it', async () => {
    const store = await open();
    const [op, data] = [`urn:dkg:share:${CG}:late`, `did:dkg:context-graph:${CG}/_shared_memory`];
    await store.insert([
      quad(META, op, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', `${DKG}WorkspaceOperation`), quad(META, op, `${DKG}shareOperationId`, '"late"'),
      quad(META, op, `${DKG}publishedAt`, xsdDateTimeLiteral(new Date(Date.now() - HOUR))), quad(META, op, `${DKG}rootEntity`, 'urn:late'), quad(data, 'urn:late'),
    ]);
    const query = store.query.bind(store);
    store.query = async (sparql, options) => {
      const result = await query(sparql, options);
      if (options?.source === 'agent.swmCleanup.graphScopedMetadata') {
        await enqueue(store, { shareOperationId: 'late', kaUal: `did:dkg:otp:20430/${AUTHOR}/13` } as Share);
      }
      return result;
    };

    await expect(host(store).run()).resolves.toBe(0);

    expect([await size(store, data, 'urn:late'), await size(store, META, op)]).toEqual([1, 4]);
  });

  it('leaves the copy to another operation of its version that a queued publish needs', async () => {
    const store = await open();
    const asset = await share(store, 8);
    const queued = generateKnowledgeAssetShareMetadata({
      shareOperationId: 'queued-8', contextGraphId: CG, kaUal: asset.kaUal, assertionVersion: 1, publicTripleCount: 1, publisherPeerId: 'peer',
      timestamp: new Date(Date.now() - HOUR),
    }, META);
    await store.insert([...queued, quad(META, asset.head, `${DKG}shareOperationId`, '"queued-8"')]);
    await enqueue(store, { ...asset, shareOperationId: 'queued-8' });

    await expect(host(store).run()).resolves.toBe(1);

    expect(await size(store, META, asset.op)).toBe(0);
    expect(await size(store, asset.graph)).toBe(1);
    expect(await size(store, META, queued[0]!.subject)).toBeGreaterThan(0);
    const ids = await store.query(`SELECT ?id WHERE { GRAPH <${META}> { <${asset.head}> <${DKG}shareOperationId> ?id } }`);
    expect(ids).toMatchObject({ bindings: [{ id: '"queued-8"' }] });
  });

  it('gives the copy to no operation that has had its turn in this run', async () => {
    const store = await open();
    const asset = await share(store, 15);
    const other = generateKnowledgeAssetShareMetadata({
      shareOperationId: 'other-15', contextGraphId: CG, kaUal: asset.kaUal, assertionVersion: 1, publicTripleCount: 1, publisherPeerId: 'peer',
      timestamp: new Date(Date.now() - HOUR),
    }, META);
    const op = other[0]!.subject;
    await store.insert([...other, ...[op, asset.op].map(subject => quad(META, subject, `${DKG}publicQuadsDigest`, '"0xcd"'))]);
    const query = store.query.bind(store);
    let turns = 0;
    store.query = async (sparql, options) => {
      const result = await query(sparql, options);
      // The one that the head does not name goes first, and a publish of it is queued after that.
      if (options?.source === 'agent.swmCleanup.graphScopedMetadata' && result.type === 'bindings') {
        return { ...result, bindings: [...result.bindings].sort((a, b) => Number(b['op'] === op) - Number(a['op'] === op)) };
      }
      if (options?.source === 'agent.swmCleanup.currentHeadOwner' && (turns += 1) === 2) await enqueue(store, { ...asset, shareOperationId: 'other-15' });
      return result;
    };

    await expect(host(store).run()).resolves.toBe(2);

    expect([turns, await rowsOf(store, asset), await size(store, META, op)]).toEqual([2, [0, 0, 0], 0]);
  });

  it.each<[string, string, (answer: QueryResult) => QueryResult]>([
    ['another kind', 'graphScopedMetadata', () => ({ type: 'boolean', value: false })],
    ['no rows', 'graphScopedMetadata', () => ({ type: 'bindings', bindings: [] })],
    ['another kind', 'currentHeadOwner', () => ({ type: 'boolean', value: false })],
    ['another kind', 'headOperations', () => ({ type: 'boolean', value: false })],
    ['no rows', 'headOperations', () => ({ type: 'bindings', bindings: [] })],
  ])('stays whole after an answer with %s about it (%s), and goes later', async (_what, question, wrong) => {
    const store = await open();
    const asset = await share(store, 16);
    const before = await rowsOf(store, asset);
    const { run } = host(store);
    const query = store.query.bind(store);
    let isWrong = true;
    store.query = async (sparql, options) => {
      const result = await query(sparql, options);
      return isWrong && options?.source === `agent.swmCleanup.${question}` ? wrong(result) : result;
    };

    await expect(run()).resolves.toBe(0);
    expect(await rowsOf(store, asset)).toEqual(before);

    isWrong = false;
    await expect(run()).resolves.toBe(1);
    expect(await rowsOf(store, asset)).toEqual([0, 0, 0]);
  });

  it.each<[string, string, QueryResult]>([
    ['another kind', 'rootGraphs', { type: 'boolean', value: false }],
    ['another kind', 'otherOperations', { type: 'boolean', value: false }],
    ['no rows', 'rootGraphs', { type: 'bindings', bindings: [] }],
    ['no rows', 'otherOperations', { type: 'bindings', bindings: [] }],
  ])('leaves the entities of older shares in place after an answer of %s (%s)', async (_what, question, wrong) => {
    const store = await open();
    const data = `did:dkg:context-graph:${CG}/_shared_memory`;
    const older = (id: string, ageMs: number, ...entities: string[]) => [
      quad(META, `urn:dkg:share:${CG}:${id}`, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', `${DKG}WorkspaceOperation`),
      quad(META, `urn:dkg:share:${CG}:${id}`, `${DKG}publishedAt`, xsdDateTimeLiteral(new Date(Date.now() - ageMs))),
      ...entities.map(entity => quad(META, `urn:dkg:share:${CG}:${id}`, `${DKG}rootEntity`, entity)),
    ];
    await store.insert([...older('expired', HOUR, 'urn:own', 'urn:both'), ...older('young', 0, 'urn:both'), quad(data, 'urn:own'), quad(data, 'urn:both')]);
    const query = store.query.bind(store);
    let isWrong = true;
    store.query = async (sparql, options) => isWrong && options?.source === `agent.swmCleanup.${question}`
      ? wrong : query(sparql, options);
    const { run } = host(store);
    const left = async () => [await size(store, META, `urn:dkg:share:${CG}:expired`), await size(store, data, 'urn:own'), await size(store, data, 'urn:both')];

    await expect(run()).resolves.toBe(0);
    expect(await left()).toEqual([4, 1, 1]);

    isWrong = false;
    await expect(run()).resolves.toBe(1);
    expect(await left()).toEqual([0, 0, 1]);
  });

  it('stays whole when it is stored again with its old time after its copy had gone', async () => {
    const store = await open();
    const now = Date.now();
    const asset = await share(store, 17, HOUR, now);
    const gone = await share(store, 18);
    const before = await rowsOf(store, asset);
    const { agent, run } = host(store);
    const { writeLocks } = agent as unknown as { writeLocks: Map<string, Promise<void>> };
    const update = store.update!.bind(store);
    let anew: Promise<unknown> | undefined;
    store.update = async (sparql, options) => {
      if (options?.source !== 'agent.swmCleanup.metadata' || !sparql.includes(asset.op) || anew) return update(sparql, options);
      let isDeleted = () => {};
      const deleted = new Promise<void>((resolve) => { isDeleted = resolve; });
      await new Promise<void>((resolve) => {
        anew = withKeyedLocks(writeLocks, [swmKaWriteLockKey(CG, undefined, asset.kaUal)], () => share(store, 17, HOUR, now, () => (resolve(), deleted)));
        setTimeout(resolve, 20);
      });
      await update(sparql, options);
      isDeleted();
    };

    await run();
    await anew;
    expect([await rowsOf(store, asset), await rowsOf(store, gone)]).toEqual([before, [0, 0, 0]]);

    await expect(run()).resolves.toBe(1);
    expect(await rowsOf(store, asset)).toEqual([0, 0, 0]);
  });

  it.each([
    ['in one step', Infinity, [0, 0, 0], []],
    ['one after the other', 1, [1, 0, 5], ['other-20']],
  ] as const)('leaves no share without its copy when a transaction comes while the two shares of an asset go %s', async (_how, atOnce, copy, left) => {
    const store = await open();
    const asset = await share(store, 20);
    const other = generateKnowledgeAssetShareMetadata({
      shareOperationId: 'other-20', contextGraphId: CG, kaUal: asset.kaUal, assertionVersion: 1, publicTripleCount: 1, publisherPeerId: 'peer',
      timestamp: new Date(Date.now() - HOUR),
    }, META);
    const op = other[0]!.subject;
    await store.insert([...other, ...[op, asset.op].map(subject => quad(META, subject, `${DKG}publicQuadsDigest`, '"0xcd"'))]);
    const { query, update, dropGraph } = { query: store.query.bind(store), update: store.update!.bind(store), dropGraph: store.dropGraph.bind(store) };
    let hasCome = false;
    const comes = async () => {
      if (hasCome) return;
      hasCome = true;
      await store.insert(unsettled(asset));
    };
    store.query = async (sparql, options) => {
      const result = await query(sparql, options);
      const part = { 'agent.swmCleanup.expiredOperations': atOnce, 'agent.swmCleanup.graphScopedMetadata': Infinity }[options?.source ?? ''];
      return part && result.type === 'bindings'
        // The one that the head names goes first.
        ? { ...result, bindings: [...result.bindings].sort((a, b) => Number(b['op'] === asset.op) - Number(a['op'] === asset.op)).slice(0, part) }
        : result;
    };
    store.update = async (sparql, options) => { await comes(); return update(sparql, options); };
    store.dropGraph = async (graph) => { await comes(); return dropGraph(graph); };

    await expect(host(store).run()).resolves.toBe(2 - left.length);

    const ids = await query(`SELECT ?id WHERE { GRAPH <${META}> { ?op a <${DKG}WorkspaceOperation> ; <${DKG}kaUal> <${asset.kaUal}> ; <${DKG}shareOperationId> ?id } }`);
    expect(ids.type === 'bindings' && ids.bindings.map(row => row['id'])).toEqual(left.map(id => `"${id}"`));
    expect(await rowsOf(store, asset)).toEqual(copy);
  });

  it('keeps the snapshot when the same share is stored anew as soon as its asset is free', async () => {
    const store = await open();
    const asset = await share(store, 19);
    const snapshot = `did:dkg:context-graph:${CG}/_shared_memory_snapshots/share-19`;
    const rows = [quad(META, asset.op, `${DKG}publicSnapshotGraph`, snapshot), quad(snapshot, 'urn:asset:19')];
    await store.insert(rows);
    const { agent, run } = host(store);
    const { writeLocks } = agent as unknown as { writeLocks: Map<string, Promise<void>> };
    const lock = swmKaWriteLockKey(CG, undefined, asset.kaUal);
    const drop = store.dropGraph.bind(store);
    let anew: Promise<void> | undefined;
    store.dropGraph = async (graph) => {
      if (graph === snapshot && !anew) {
        const isFree = !writeLocks.has(lock);
        anew = withKeyedLocks(writeLocks, [lock], async () => {
          await store.deleteByPattern({ graph: META, subject: asset.op });
          await share(store, 19, 0);
          await store.insert(rows);
        });
        if (isFree) await anew;
      }
      return drop(graph);
    };

    await run();
    await anew;

    expect([await size(store, snapshot), await size(store, asset.graph), (await rowsOf(store, asset))[2]! > 0]).toEqual([1, 1, true]);
    expect(await size(store, META, asset.op)).toBeGreaterThan(0);
  });
});
