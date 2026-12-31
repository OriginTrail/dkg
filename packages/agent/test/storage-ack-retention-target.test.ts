// SPDX-License-Identifier: Apache-2.0
/**
 * How long a core keeps a copy that it signed for. Age alone ends that only for
 * a copy whose target on chain is not known; any other copy goes when it is
 * published here, overtaken, or found absent on chain. On Oxigraph, and in the
 * Blazegraph lane there.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MemoryLayer, contextGraphMetaUri, contextGraphSharedMemoryMetaUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import {
  STORAGE_ACK_LEDGER_GRAPH, STORAGE_ACK_LEDGER_PREDICATES as LEDGER, generateKnowledgeAssetShareMetadata, storageAckLedgerEntryQuads,
  storeKnowledgeAssetWorkspaceHead, xsdDateTimeLiteral,
} from '@origintrail-official/dkg-publisher';
import {
  BlazegraphNamespaceManager, BlazegraphStore, GraphManager, OxigraphStore, blazegraphNamespaceApiUrlFromSparqlEndpoint, type Quad, type TripleStore,
} from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/index.js';

const CG = 'signed-cg';
const META = contextGraphSharedMemoryMetaUri(CG);
const DAY = 24 * 60 * 60_000;
const DKG = 'http://dkg.io/ontology/';
const quad = (graph: string, subject: string, predicate: string, object: string): Quad => ({ graph, subject, predicate, object });

type Record = 'with a target' | 'without a target' | 'none';

async function copy(store: TripleStore, n: number, ageMs: number, record: Record, prefix = 'storage-ack-') {
  const kaUal = `did:dkg:otp:20430/0x1111111111111111111111111111111111111111/${n}`;
  const shareOperationId = `${prefix}${n}`;
  const signedAt = new Date(Date.now() - ageMs);
  const metadata = generateKnowledgeAssetShareMetadata({
    shareOperationId, contextGraphId: CG, kaUal, assertionVersion: 1, publicTripleCount: 1, publisherPeerId: 'peer', timestamp: signedAt,
  }, META);
  await store.insert(metadata);
  await storeKnowledgeAssetWorkspaceHead({ store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal, assertionVersion: 1, shareOperationId });
  const graph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.SharedWorkingMemory, createGraphKnowledgeAssetScope(kaUal, 1));
  await store.insert([quad(graph, `urn:asset:${n}`, 'http://schema.org/name', '"x"')]);
  const op = metadata[0]!.subject;
  if (record !== 'none') {
    await store.insert(storageAckLedgerEntryQuads({
      operationSubject: op, namespace: CG, metaGraph: META, contextGraphId: '55', kaUal, assertionVersion: 1, operation: 'publish', signedAt,
    }).filter(({ predicate }) => record === 'with a target' || predicate !== LEDGER.contextGraphId));
  }
  return { op, kaUal, graph };
}
type Copy = Awaited<ReturnType<typeof copy>>;

function cleanUp(store: TripleStore, limitDays: number, ledgerReady = true, config: object = {}): Promise<number> {
  const agent = {
    store, config: { nodeRole: 'core', sharedMemoryTtlMs: limitDays * DAY, ...config }, log: { info() {}, warn() {} }, swmCleanupInFlight: null,
    writeLocks: new Map(), workspaceOwnedEntities: new Map(),
    ensureStorageAckLedgerReady: async () => ledgerReady, listStorageAckLedgerNamespaces: async () => [CG],
  };
  return DKGAgent.prototype.cleanupExpiredSharedMemory.call(agent as unknown as DKGAgent);
}

/** Oxigraph; in the Blazegraph lane a namespace of its own there, gone after the test. */
async function openStore(cleanups: Array<() => Promise<unknown>>): Promise<TripleStore> {
  const url = process.env['BLAZEGRAPH_TEST_URL'];
  if (process.env['DKG_REQUIRE_BLAZEGRAPH'] === '1' && !url) throw new Error('Blazegraph endpoint required');
  let store: TripleStore;
  if (url) {
    const manager = new BlazegraphNamespaceManager({ namespaceApiUrl: blazegraphNamespaceApiUrlFromSparqlEndpoint(url) });
    const handles = await manager.acquireMany([`signed-copy-${randomUUID()}`]);
    cleanups.push(() => manager.disposeAll(handles));
    store = new BlazegraphStore(handles[0]!.sparqlUrl);
  } else store = new OxigraphStore();
  cleanups.push(() => store.close());
  return store;
}

describe('a copy that a core signed for', () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  const open = () => openStore(cleanups);
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
  const isHere = async (store: TripleStore, { graph, op }: Copy) => {
    const has = async (pattern: string) => {
      const result = await store.query(`ASK { ${pattern} }`);
      return result.type === 'boolean' && result.value;
    };
    const both = [await has(`GRAPH <${graph}> { ?s ?p ?o }`), await has(`GRAPH <${META}> { <${op}> ?p ?o }`)];
    expect(both[0]).toBe(both[1]);
    return both[0]!;
  };

  it.each<[Record, number, number, boolean, boolean]>([
    // record, limit in days, age in days, ledger ready, stays
    ['with a target', 30, 31, true, true],
    ['with a target', 30, 400, true, true],
    ['with a target', 180, 181, true, true],
    ['without a target', 30, 31, true, true],
    ['without a target', 30, 91, true, false],
    ['without a target', 180, 181, true, false],
    ['none', 30, 31, true, false],
    ['none', 30, 31, false, true],
    ['none', 30, 400, false, true],
    ['none', 180, 181, false, true],
  ])('record %s, limit %i days, age %i days, ledger ready %s: stays %s', async (record, limit, age, ready, stays) => {
    const store = await open();
    const signed = await copy(store, 1, age * DAY, record);
    const other = await copy(store, 2, age * DAY, 'none', 'share-');

    await expect(cleanUp(store, limit, ready)).resolves.toBe(stays ? 1 : 2);

    expect([await isHere(store, signed), await isHere(store, other)]).toEqual([stays, false]);
  });

  it.each<[string, (signed: Copy) => Quad[]]>([
    ['found absent on chain', ({ op }) => [quad(STORAGE_ACK_LEDGER_GRAPH, op, LEDGER.unregisteredAt, xsdDateTimeLiteral(new Date()))]],
    ['overtaken', ({ op }) => [quad(STORAGE_ACK_LEDGER_GRAPH, op, LEDGER.supersededAt, xsdDateTimeLiteral(new Date()))]],
    ['published here', ({ kaUal }) => [
      quad(contextGraphMetaUri(CG), kaUal, `${DKG}status`, '"confirmed"'),
      quad(contextGraphMetaUri(CG), kaUal, `${DKG}assertionVersion`, '"1"^^<http://www.w3.org/2001/XMLSchema#integer>'),
    ]],
  ])('goes once it is %s, and not after a first look that found it absent', async (_what, rows) => {
    const store = await open();
    const signed = await copy(store, 3, 400 * DAY, 'with a target');
    await store.insert([quad(STORAGE_ACK_LEDGER_GRAPH, signed.op, LEDGER.absentSeenAt, xsdDateTimeLiteral(new Date()))]);

    await expect(cleanUp(store, 30)).resolves.toBe(0);
    expect(await isHere(store, signed)).toBe(true);

    await store.insert(rows(signed));
    await expect(cleanUp(store, 30)).resolves.toBe(1);
    expect(await isHere(store, signed)).toBe(false);
  });

  // The question about a copy also asks for open publishes. On Blazegraph the version that was published is only
  // found with these beside the conditions of the retention: a union around them loses it.
  it('goes once it is published here, also while publishes of other assets are open, and one still owed stays', async () => {
    const store = await open();
    const published = await copy(store, 7, 400 * DAY, 'with a target');
    const owed = await copy(store, 8, 400 * DAY, 'with a target');
    const unsettled = await copy(store, 9, 400 * DAY, 'with a target');
    const confirmed = [published, unsettled].flatMap(({ kaUal }) => [
      quad(contextGraphMetaUri(CG), kaUal, `${DKG}status`, '"confirmed"'),
      quad(contextGraphMetaUri(CG), kaUal, `${DKG}assertionVersion`, '"1"^^<http://www.w3.org/2001/XMLSchema#integer>'),
    ]);
    const transactions = 'urn:dkg:local:unconfirmed-publishes';
    await store.insert([...confirmed, quad(transactions, `${transactions}:0x9`, `${transactions}:ual`, `"${unsettled.kaUal}"`)]);

    await expect(cleanUp(store, 30)).resolves.toBe(1);

    expect([await isHere(store, published), await isHere(store, owed), await isHere(store, unsettled)]).toEqual([false, true, true]);
  });

  it.each<[string, object]>([
    ['runs as an Edge', { nodeRole: 'edge' }],
    ['has the VM reconciler switched off', { vmReconcilerEnabled: false }],
  ])('has the ceiling with a known target, too, on a node that %s: nothing there asks the chain about it', async (_what, config) => {
    const store = await open();
    const old = await copy(store, 4, 91 * DAY, 'with a target');
    const younger = await copy(store, 5, 31 * DAY, 'with a target');
    const registered = await copy(store, 6, 400 * DAY, 'with a target');
    await store.insert([quad(STORAGE_ACK_LEDGER_GRAPH, registered.op, LEDGER.registeredAt, xsdDateTimeLiteral(new Date()))]);

    await expect(cleanUp(store, 30, true, config)).resolves.toBe(1);

    expect([await isHere(store, old), await isHere(store, younger), await isHere(store, registered)]).toEqual([false, true, true]);
  });
});
