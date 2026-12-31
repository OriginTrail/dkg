// SPDX-License-Identifier: Apache-2.0
/** An update is applied, and shared memory replaced, only in the graph the chain has for its asset. */
import { describe, expect, it } from 'vitest';
import { GraphManager, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { TypedEventBus, contextGraphDataUri, encodeKAUpdateRequest } from '@origintrail-official/dkg-core';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { UpdateHandler, computeFlatKCRootV10 as computeFlatKCRoot } from '../src/index.js';

const GRAPH = 'invoices';
const GRAPH_NUMBER = '5';
const OTHER_NUMBER = 6n;
const KA_ID = 77n;
const ROOT = 'urn:invoice:1';

const quad = (predicate: string, object: string, graph = ''): Quad => ({ subject: ROOT, predicate, object, graph });
const updated = [quad('urn:p:total', '"1000000"')];

function chainWith(getKAContextGraphId: ChainAdapter['getKAContextGraphId'] | undefined): ChainAdapter {
  return {
    chainId: 'hardhat',
    verifyKAUpdate: async () => ({
      verified: true, onChainMerkleRoot: computeFlatKCRoot(updated, []), blockNumber: 250, txIndex: 1,
    }),
    getDKGKnowledgeAssetsAddress: async () => '0xKnowledgeAssets',
    ...(getKAContextGraphId ? { getKAContextGraphId } : {}),
  } as unknown as ChainAdapter;
}

async function sendOldFormatUpdate(
  chain: ChainAdapter,
  options: ConstructorParameters<typeof UpdateHandler>[3] = { resolveOnChainCgId: async () => GRAPH_NUMBER },
) {
  const store = new OxigraphStore();
  const graphs = new GraphManager(store);
  const shared = quad('urn:p:total', '"20"', `${graphs.sharedMemoryUri(GRAPH)}/alice/1`);
  await store.insert([shared]);
  await new UpdateHandler(store, chain, new TypedEventBus(), options).handle(encodeKAUpdateRequest({
    contextGraphId: GRAPH,
    batchId: KA_ID,
    nquads: new TextEncoder().encode(
      updated.map((q) => `<${q.subject}> <${q.predicate}> ${q.object} <${contextGraphDataUri(GRAPH)}> .`).join('\n'),
    ),
    manifest: [{ rootEntity: ROOT, privateTripleCount: 0 }],
    publisherPeerId: '12D3KooWPublisher',
    publisherAddress: '0xPublisher',
    txHash: '0xabc',
    blockNumber: 250n,
    newMerkleRoot: computeFlatKCRoot(updated, []),
    timestampMs: BigInt(Date.now()),
  }), '12D3KooWPublisher');
  const result = await store.query('SELECT ?g ?o WHERE { GRAPH ?g { ?s <urn:p:total> ?o } }');
  const rows = result.type === 'bindings' ? result.bindings : [];
  return { rows, untouched: [{ g: shared.graph, o: '"20"' }] };
}

describe('an update in the old format', () => {
  it.each([
    ['belongs to another graph', async () => OTHER_NUMBER],
    ['has no graph on chain', async () => 0n],
    ['cannot be looked up', async () => { throw new Error('rpc down'); }],
    ['is on a chain that cannot say', undefined],
  ])('changes nothing in the graph it names when its asset %s', async (_label, getKAContextGraphId) => {
    const { rows, untouched } = await sendOldFormatUpdate(chainWith(getKAContextGraphId));
    expect(rows).toEqual(untouched);
  });

  it('changes nothing in a graph that this node has no number for', async () => {
    const { rows, untouched } = await sendOldFormatUpdate(
      chainWith(async () => OTHER_NUMBER), { resolveOnChainCgId: async () => null },
    );
    expect(rows).toEqual(untouched);
  });

  it('is applied when the chain has the asset in that graph', async () => {
    const { rows } = await sendOldFormatUpdate(chainWith(async () => BigInt(GRAPH_NUMBER)));
    expect(new Set(rows.map((row) => row['o']))).toEqual(new Set(['"1000000"']));
  });

  it.each([
    ['says otherwise', async () => OTHER_NUMBER],
    ['cannot say', async () => { throw new Error('rpc down'); }],
  ])('is not applied from what the node has recorded when the chain %s', async (_label, getKAContextGraphId) => {
    const { rows, untouched } = await sendOldFormatUpdate(chainWith(getKAContextGraphId), {
      knownBatchContextGraphs: new Map([[String(KA_ID), GRAPH]]),
      resolveOnChainCgId: async () => GRAPH_NUMBER,
    });
    expect(rows).toEqual(untouched);
  });
});
