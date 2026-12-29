// SPDX-License-Identifier: Apache-2.0
/**
 * How long a core keeps a copy that it signed for. Age alone ends that only for
 * a copy whose target on chain is not known; any other copy goes when it is
 * published here, overtaken, or found absent on chain.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  MemoryLayer, contextGraphMetaUri, contextGraphSharedMemoryMetaUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import {
  STORAGE_ACK_LEDGER_GRAPH, STORAGE_ACK_LEDGER_PREDICATES as LEDGER, generateKnowledgeAssetShareMetadata, storageAckLedgerEntryQuads,
  storeKnowledgeAssetWorkspaceHead, xsdDateTimeLiteral,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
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

function cleanUp(store: TripleStore, limitDays: number, ledgerReady = true): Promise<number> {
  const agent = {
    store, config: { nodeRole: 'core', sharedMemoryTtlMs: limitDays * DAY }, log: { info() {}, warn() {} }, swmCleanupInFlight: null,
    writeLocks: new Map(), workspaceOwnedEntities: new Map(),
    ensureStorageAckLedgerReady: async () => ledgerReady, listStorageAckLedgerNamespaces: async () => [CG],
  };
  return DKGAgent.prototype.cleanupExpiredSharedMemory.call(agent as unknown as DKGAgent);
}

describe('a copy that a core signed for', () => {
  const stores: OxigraphStore[] = [];
  const open = () => { const store = new OxigraphStore(); stores.push(store); return store; };
  afterEach(async () => { await Promise.all(stores.splice(0).map(store => store.close())); });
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
    const store = open();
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
    const store = open();
    const signed = await copy(store, 3, 400 * DAY, 'with a target');
    await store.insert([quad(STORAGE_ACK_LEDGER_GRAPH, signed.op, LEDGER.absentSeenAt, xsdDateTimeLiteral(new Date()))]);

    await expect(cleanUp(store, 30)).resolves.toBe(0);
    expect(await isHere(store, signed)).toBe(true);

    await store.insert(rows(signed));
    await expect(cleanUp(store, 30)).resolves.toBe(1);
    expect(await isHere(store, signed)).toBe(false);
  });
});
