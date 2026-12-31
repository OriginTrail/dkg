// SPDX-License-Identifier: Apache-2.0

/** The clean-up keeps an expired share while a transaction of its asset is noted that this version cannot read. */
import { expect, it } from 'vitest';
import { MemoryLayer, contextGraphSharedMemoryMetaUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { generateKnowledgeAssetShareMetadata, storeKnowledgeAssetWorkspaceHead } from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/index.js';

const CG = 'unread-transaction';
const NOTED = 'urn:dkg:local:unconfirmed-publishes';

it('an expired share stays while a transaction of its asset is noted that cannot be read, beside one that goes', async () => {
  const store = new OxigraphStore();
  const share = async (n: number) => {
    const kaUal = `did:dkg:otp:20430/0x1111111111111111111111111111111111111111/${n}`, shareOperationId = `share-${n}`;
    await store.insert(generateKnowledgeAssetShareMetadata({
      shareOperationId, contextGraphId: CG, kaUal, assertionVersion: 1, publicTripleCount: 1, publisherPeerId: 'peer', timestamp: new Date(Date.now() - 60 * 60_000),
    }, contextGraphSharedMemoryMetaUri(CG)));
    await storeKnowledgeAssetWorkspaceHead({ store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal, assertionVersion: 1, shareOperationId });
    const graph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.SharedWorkingMemory, createGraphKnowledgeAssetScope(kaUal, 1));
    await store.insert([{ graph, subject: `urn:asset:${n}`, predicate: 'urn:says', object: '"x"' }]);
    return { kaUal, isHere: () => store.hasGraph(graph) };
  };
  const [needed, other] = [await share(1), await share(2)];
  await store.insert([{ graph: NOTED, subject: `${NOTED}:0x01`, predicate: `${NOTED}:ual`, object: `"${needed.kaUal}"` }]);
  const agent = {
    store, config: { nodeRole: 'edge', sharedMemoryTtlMs: 60_000 }, log: { info: () => {}, warn: () => {} }, swmCleanupInFlight: null,
    writeLocks: new Map(), workspaceOwnedEntities: new Map(), ensureStorageAckLedgerReady: async () => true, listStorageAckLedgerNamespaces: async () => [CG],
  } as unknown as DKGAgent;
  await DKGAgent.prototype.cleanupExpiredSharedMemory.call(agent);
  expect([await needed.isHere(), await other.isHere()]).toEqual([true, false]);
  await store.close();
});
