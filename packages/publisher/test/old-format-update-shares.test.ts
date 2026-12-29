// SPDX-License-Identifier: Apache-2.0
/** An update in the old format clears the shared copy of its own content, and only when it was applied. */
import { describe, expect, it } from 'vitest';
import { GraphManager, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, TypedEventBus, createGraphKnowledgeAssetScope,
  encodeKAUpdateRequest, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { UpdateHandler, computeFlatKCRootV10 } from '../src/index.js';

const CG = 'invoices';
const AUTHOR = '0x1111111111111111111111111111111111111111';
const UAL = `did:dkg:otp:20430/${AUTHOR}/7`;
const KA_ID = (BigInt(AUTHOR) << 96n) | 7n;
const META = `did:dkg:context-graph:${CG}/_meta`;
const DKG = 'http://dkg.io/ontology/';
const INT = 'http://www.w3.org/2001/XMLSchema#integer';
const scope = createGraphKnowledgeAssetScope(UAL, '1');
const own = (object: string, graph = ''): Quad => ({ subject: 'urn:invoice:1', predicate: 'urn:p:total', object, graph });

const chain = {
  chainId: 'otp:20430',
  verifyKAUpdate: async () => ({
    verified: true, onChainMerkleRoot: computeFlatKCRootV10([own('"2"')], []), blockNumber: 20, txIndex: 1, merkleRootCount: 2n,
  }),
  getDKGKnowledgeAssetsAddress: async () => '0x2222222222222222222222222222222222222222',
  getKAContextGraphId: async () => 5n,
} as unknown as ChainAdapter;

async function send(store: OxigraphStore, roots: string[]) {
  await new UpdateHandler(store, chain, new TypedEventBus(), {
    resolveOnChainCgId: async (name) => name === CG ? '5' : null,
  }).handle(encodeKAUpdateRequest({
    contextGraphId: CG, batchId: KA_ID,
    nquads: new TextEncoder().encode('<urn:invoice:1> <urn:p:total> "2" .'),
    manifest: roots.map((rootEntity) => ({ rootEntity, privateTripleCount: 0 })),
    publisherPeerId: 'peer-of-the-owner', publisherAddress: AUTHOR, txHash: '0xabc', blockNumber: 20n,
    newMerkleRoot: computeFlatKCRootV10([own('"2"')], []), timestampMs: 1n,
  }), 'any-peer');
}
const values = async (store: OxigraphStore, graph: string) => {
  const found = await store.query(`SELECT ?o WHERE { GRAPH <${graph}> { ?s <urn:p:total> ?o } }`);
  return found.type === 'bindings' ? found.bindings.map((row) => row['o']) : [];
};

describe('an old-format update in the graph of its asset', () => {
  it('clears the shared copy of what it contains', async () => {
    const store = new OxigraphStore();
    const mine = `${new GraphManager(store).sharedMemoryUri(CG)}/${AUTHOR}/7`;
    await store.insert([own('"1"', mine)]);
    await send(store, ['urn:invoice:1']);
    expect(await values(store, mine)).toEqual([]);
  });

  it('leaves the shared content of an entity that it does not contain', async () => {
    const store = new OxigraphStore();
    const other = `${new GraphManager(store).sharedMemoryUri(CG)}/0x3333333333333333333333333333333333333333/1`;
    await store.insert([{ subject: 'urn:invoice:2', predicate: 'urn:p:total', object: '"20"', graph: other }]);
    await send(store, ['urn:invoice:1', 'urn:invoice:2']);
    expect(await values(store, other)).toEqual(['"20"']);
  });

  it('leaves the shared content of an asset that this node has in the graph-scoped format in a newer version', async () => {
    const store = new OxigraphStore();
    const vm = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, scope);
    const swm = knowledgeAssetLayerGraphUri(CG, MemoryLayer.SharedWorkingMemory, scope);
    await store.insert([
      own('"3"', vm), own('"4"', swm),
      { subject: UAL, predicate: `${DKG}contentScopeVersion`, object: `"${GRAPH_KA_CONTENT_SCOPE_VERSION}"^^<${INT}>`, graph: META },
      { subject: UAL, predicate: `${DKG}assertionVersion`, object: `"3"^^<${INT}>`, graph: META },
      { subject: UAL, predicate: `${DKG}batchId`, object: `"${KA_ID}"^^<${INT}>`, graph: META },
      { subject: UAL, predicate: `${DKG}materializedVersion`, object: '"30:0"', graph: META },
    ]);
    await send(store, ['urn:invoice:1']);
    expect(await values(store, vm)).toEqual(['"3"']);
    expect(await values(store, swm)).toEqual(['"4"']);
  });

  it('leaves the shared content of a root-scoped asset that this node has in a newer version', async () => {
    const store = new OxigraphStore();
    const mine = `${new GraphManager(store).sharedMemoryUri(CG)}/${AUTHOR}/7`;
    await store.insert([
      own('"4"', mine),
      { subject: UAL, predicate: `${DKG}batchId`, object: `"${KA_ID}"^^<${INT}>`, graph: META },
      { subject: UAL, predicate: `${DKG}materializedVersion`, object: '"30:0"', graph: META },
    ]);
    await send(store, ['urn:invoice:1']);
    expect(await values(store, mine)).toEqual(['"4"']);
  });

  it('leaves the shared content of an asset whose metadata this node keeps, as the node that published it', async () => {
    const store = new OxigraphStore();
    const mine = `${new GraphManager(store).sharedMemoryUri(CG)}/${AUTHOR}/7`;
    await store.insert([
      own('"4"', mine),
      { subject: UAL, predicate: `${DKG}batchId`, object: `"${KA_ID}"^^<${INT}>`, graph: META },
      { subject: UAL, predicate: `${DKG}accessPolicy`, object: '"ownerOnly"', graph: META },
      { subject: UAL, predicate: `${DKG}rootEntity`, object: 'urn:invoice:1', graph: META },
      { subject: UAL, predicate: `${DKG}privateTripleCount`, object: `"1"^^<${INT}>`, graph: META },
      { subject: 'urn:invoice:1', predicate: 'urn:p:note', object: '"private"', graph: `did:dkg:context-graph:${CG}/_private` },
    ]);
    await send(store, ['urn:invoice:1']);
    expect(await values(store, mine)).toEqual(['"4"']);
  });
});
