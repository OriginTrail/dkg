// SPDX-License-Identifier: Apache-2.0
/**
 * Blazegraph gives some values back in its own spelling. The workspace head of a
 * share from a peer keeps the fingerprint of the values as they came, so on such
 * a node it fits nothing. `test/public-content-by-chain-root.test.ts` imitates
 * that with an in-memory store; here the store does it itself.
 */
import { randomUUID } from 'node:crypto';
import {
  createGraphKnowledgeAssetScope,
  createOperationContext,
  type FinalizationMessageMsg,
} from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10 } from '@origintrail-official/dkg-publisher';
import {
  BlazegraphNamespaceManager,
  BlazegraphStore,
  blazegraphNamespaceApiUrlFromSparqlEndpoint,
} from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FinalizationHandler } from '../src/finalization-handler.js';
import {
  AUTHOR,
  CG,
  PACKED_KA_ID,
  PUBLISHER,
  UAL,
  graphReconcileInput,
  legacyFinalizationChain,
} from '../test/_helpers/graph-finalization-fixture.js';
import {
  knowledgeAssetSharedMemoryGraph,
  knowledgeAssetVerifiedMemoryGraph,
  stageKnowledgeAssetInSharedMemory,
} from '../test/_helpers/staged-knowledge-asset.js';
import { storeKnowledgeAssetThroughSync } from '../test/_helpers/synced-knowledge-asset.js';

const DATE_TIME = 'http://www.w3.org/2001/XMLSchema#dateTime';
const SCOPE = createGraphKnowledgeAssetScope(UAL, '1');
const SWM_GRAPH = knowledgeAssetSharedMemoryGraph(CG, SCOPE);
const VM_GRAPH = knowledgeAssetVerifiedMemoryGraph(CG, SCOPE);
const event = (name: string, object: string) => ({ subject: `urn:event:${name}`, predicate: 'urn:predicate:value', object });
const SHARED = [
  event('one', `"2026-07-20T16:18:24Z"^^<${DATE_TIME}>`),
  event('two', `"2026-07-20T18:18:24+02:00"^^<${DATE_TIME}>`),
  event('three', '"plain"'),
];
const MERKLE_ROOT = computeFlatKCRootV10(SHARED.map((row) => ({ ...row, graph: '' })), []);
const HEAD = 500;

describe('a public share whose dates Blazegraph spells in its own way', () => {
  let manager: BlazegraphNamespaceManager;
  let handles: Awaited<ReturnType<BlazegraphNamespaceManager['acquireMany']>> = [];
  let store: BlazegraphStore;

  beforeAll(async () => {
    const endpoint = process.env.BLAZEGRAPH_TEST_URL;
    if (!endpoint) throw new Error('BLAZEGRAPH_TEST_URL is required for the live Blazegraph suite');
    manager = new BlazegraphNamespaceManager({
      namespaceApiUrl: blazegraphNamespaceApiUrlFromSparqlEndpoint(endpoint), requestTimeoutMs: 10_000,
    });
    handles = await manager.acquireMany([`agent-content-by-root-${randomUUID()}`]);
    store = new BlazegraphStore(handles[0]!.sparqlUrl);
  });

  afterAll(async () => {
    try { await store?.close(); } finally { if (handles.length) await manager.disposeAll(handles); }
  });

  async function rows(graph?: string): Promise<string[]> {
    const result = await store.query(
      `SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } ${graph ? `FILTER(?g = <${graph}>)` : ''} }`,
    );
    if (result.type !== 'bindings') throw new Error('Expected bindings');
    return result.bindings.map((row) => [graph ? '' : row['g'], row['s'], row['p'], row['o']].join(' ')).sort();
  }

  it('becomes the confirmed copy, and settles again in later passes', async () => {
    await store.insert([{
      subject: `did:dkg:context-graph:${CG}`,
      predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
      object: 'https://dkg.network/ontology#ContextGraph',
      graph: `did:dkg:context-graph:${CG}/_meta`,
    }]);
    await stageKnowledgeAssetInSharedMemory({
      store, contextGraphId: CG, scope: SCOPE, triples: SHARED, shareOperationId: 'share-from-a-peer', accessPolicy: 'public',
    });
    const shared = await rows(SWM_GRAPH);
    expect(shared).toHaveLength(SHARED.length);
    expect(shared.filter((row) => row.includes('"2026-07-20T16:18:24.000Z"'))).toHaveLength(2);

    const getContextGraphAccessPolicy = vi.fn(async () => 0);
    const handler = new FinalizationHandler(store, legacyFinalizationChain(4, {
      getKAContextGraphId: async () => 42n,
      isContextGraphActiveOnChain: async () => true,
      getContextGraphAccessPolicy,
      getMerkleRootCount: async () => 1n,
      getLatestMerkleRoot: async () => MERKLE_ROOT,
      getLatestMerkleRootAuthor: async () => AUTHOR,
      readKnowledgeAssetVersionSnapshot: async () => ({
        latestRoot: ethers.hexlify(MERKLE_ROOT), rootCount: 1n, latestAuthor: AUTHOR, latestPublisher: PUBLISHER, blockNumber: HEAD,
      }),
    }));
    const message = { kcMerkleRoot: MERKLE_ROOT, batchId: PACKED_KA_ID } as FinalizationMessageMsg;
    const reconcile = () => handler.handleChainReconciledKC(
      graphReconcileInput(message, { versionBlock: HEAD, minFinalizedBlock: HEAD }),
      createOperationContext('system'),
    );

    await expect(reconcile()).resolves.toBe('promoted');
    expect(await rows(VM_GRAPH)).toEqual(shared);

    const promoted = await rows();
    await expect(reconcile()).resolves.toBe('already-confirmed');
    expect(await rows()).toEqual(promoted);

    // A copy that sync wrote settles the asset by itself: the chain is not asked about the graph.
    await storeKnowledgeAssetThroughSync({ store, contextGraphId: CG, scope: SCOPE, triples: SHARED });
    const synced = await rows();
    getContextGraphAccessPolicy.mockClear();
    await expect(reconcile()).resolves.toBe('already-confirmed');
    expect(getContextGraphAccessPolicy).not.toHaveBeenCalled();
    expect(await rows()).toEqual(synced);
  });
});
