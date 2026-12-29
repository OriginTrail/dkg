// SPDX-License-Identifier: Apache-2.0
/**
 * Expired shares that a publish still needs stay in shared memory: while the
 * node publishes the asset, while a queued publish of the share is unfinished,
 * and while a transaction of the asset is not settled. They go once that is over.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  MemoryLayer, contextGraphSharedMemoryMetaUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import {
  TripleStoreAsyncLiftPublisher, generateKnowledgeAssetShareMetadata, storeKnowledgeAssetWorkspaceHead, xsdDateTimeLiteral,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';
import { DKGAgent } from '../src/index.js';
import { runQueuedPublish } from '../src/late-publish-record.js';

const CG = 'in-use-cg';
const META = contextGraphSharedMemoryMetaUri(CG);
const DKG = 'http://dkg.io/ontology/';
const AUTHOR = '0x1111111111111111111111111111111111111111';
const HOUR = 60 * 60_000;
const UNSETTLED = 'urn:dkg:local:unconfirmed-publishes';
const quad = (graph: string, subject: string, predicate = 'http://schema.org/name', object = '"x"'): Quad => ({ graph, subject, predicate, object });

/** One graph-scoped share with its head and its data, through the production writers. */
async function share(store: TripleStore, n: number, ageMs = HOUR) {
  const kaUal = `did:dkg:otp:20430/${AUTHOR}/${n}`;
  const shareOperationId = `share-${n}`;
  const metadata = generateKnowledgeAssetShareMetadata({
    shareOperationId, contextGraphId: CG, kaUal, assertionVersion: 1, publicTripleCount: 1, publisherPeerId: 'peer', timestamp: new Date(Date.now() - ageMs),
  }, META);
  await store.insert(metadata);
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

const unsettled = ({ kaUal }: Share): Quad[] => {
  const tx = `${UNSETTLED}:0x${'ab'.repeat(32)}`;
  const record = Buffer.from(JSON.stringify({ txHash: `0x${'ab'.repeat(32)}`, signedAtMs: Date.now(), request: { kaUal } })).toString('base64url');
  return [quad(UNSETTLED, tx, `${UNSETTLED}:ual`, `"${kaUal}"`), quad(UNSETTLED, tx, `${UNSETTLED}:record`, `"${record}"`)];
};
const enqueue = (store: TripleStore, { kaUal, shareOperationId }: Share) => new TripleStoreAsyncLiftPublisher(store).enqueueKnowledgeAssetVmPublish(
  kaVmPublishRequest({ contextGraphId: CG, kaUal, reservedUal: kaUal, shareOperationId }));

describe('an expired share that a publish needs', () => {
  const stores: OxigraphStore[] = [];
  const open = () => { const store = new OxigraphStore(); stores.push(store); return store; };
  afterEach(async () => { await Promise.all(stores.splice(0).map(store => store.close())); });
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
    ['a queued publish is unfinished', async (store, asset) => {
      const id = await enqueue(store, asset);
      return () => new TripleStoreAsyncLiftPublisher(store).cancel(id);
    }],
  ])('stays whole while %s, beside one that goes', async (_what, arrange) => {
    const store = open();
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
    const store = open();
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
    ['a publish was queued', 'graphScopedMetadata', enqueue],
    ['a publish began', 'graphScopedMetadata', async (_store, asset, agent) => { void runQueuedPublish(agent, asset.kaUal, () => new Promise(() => {})); }],
    ['a publish began', 'headOperations', async (_store, asset, agent) => { void runQueuedPublish(agent, asset.kaUal, () => new Promise(() => {})); }],
  ])('stays when %s after the run had listed it (%s)', async (_what, moment, happen) => {
    const store = open();
    const asset = await share(store, 4);
    const other = await share(store, 5);
    const before = await rowsOf(store, asset);
    const { agent, run, lines } = host(store);
    const query = store.query.bind(store);
    let happened = false;
    store.query = async (sparql, options) => {
      const result = await query(sparql, options);
      if (options?.source === `agent.swmCleanup.${moment}` && !happened) {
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

  it('counts right when the publish is over before the run lists the share again', async () => {
    const store = open();
    const asset = await share(store, 6);
    const { agent, run } = host(store);
    const query = store.query.bind(store);
    let listed = 0;
    let end = () => {};
    store.query = async (sparql, options) => {
      if (options?.source === 'agent.swmCleanup.expiredOperations' && (listed += 1) === 2) {
        end();
        await new Promise(resolve => setImmediate(resolve));
        // The filter of this listing was written while the publish ran.
        sparql = sparql.replaceAll(asset.kaUal, 'urn:none');
      }
      const result = await query(sparql, options);
      if (options?.source === 'agent.swmCleanup.graphScopedMetadata') void runQueuedPublish(agent, asset.kaUal, () => new Promise<void>(resolve => { end = resolve; }));
      return result;
    };

    await expect(run()).resolves.toBe(0);
    expect(listed).toBe(2);
    expect(await size(store, asset.graph)).toBe(1);
  });

  it('keeps an expired share without a record of its own that a queued publish names', async () => {
    const store = open();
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

  it('leaves the copy to another operation of its version that a queued publish needs', async () => {
    const store = open();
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
});
