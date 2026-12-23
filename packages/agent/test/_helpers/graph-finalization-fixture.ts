// SPDX-License-Identifier: Apache-2.0
/**
 * One graph-scoped Knowledge Asset in a fresh store: staged in Shared Memory as
 * version 1, with a finalization handler over a stub chain. Shared by the
 * suites that drive the handler through its public entry points.
 */
import { expect } from 'vitest';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  MemoryLayer,
  createGraphKnowledgeAssetScope,
  createOperationContext,
  knowledgeAssetLayerGraphUri,
  type FinalizationMessageMsg,
} from '@origintrail-official/dkg-core';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import {
  computeFlatKCRootV10,
  computePrivateRootV10,
  storeKnowledgeAssetOperationPublicQuads,
  storeKnowledgeAssetWorkspaceHead,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { FinalizationHandler } from '../../src/finalization-handler.js';

export const CG = 'rootless-finalization';
export const AUTHOR = '0x1111111111111111111111111111111111111111';
export const PUBLISHER = '0x2222222222222222222222222222222222222222';
export const UAL = `did:dkg:otp:20430/${AUTHOR}/7`;
export const SHARE_ID = 'graph-finalization-share';
export const VERSION = '1';
export const PACKED_KA_ID = (BigInt(AUTHOR) << 96n) | 7n;
export const RECOVERY_BLOCK_HASH = `0x${'cd'.repeat(32)}`;

export function legacyFinalizationChain(
  txIndex: number | null = 4,
  overrides: Partial<ChainAdapter> = {},
): ChainAdapter {
  const privateMerkleRoot = computePrivateRootV10([{
    subject: 'urn:asset:secret',
    predicate: 'urn:predicate:value',
    object: '"hidden"',
    graph: '',
  }]);
  const privateOnlyMerkleRoot = computePrivateRootV10([{
    subject: 'urn:asset:private-only',
    predicate: 'urn:predicate:value',
    object: '"hidden"',
    graph: '',
  }]);
  if (!privateMerkleRoot || !privateOnlyMerkleRoot) {
    throw new Error('expected test private commitments');
  }
  const standardRoot = computeFlatKCRootV10([
    { subject: 'urn:asset:one', predicate: 'urn:predicate:value', object: '"one"', graph: '' },
    { subject: 'urn:asset:two', predicate: 'urn:predicate:value', object: '"two"', graph: '' },
  ], [privateMerkleRoot]);
  const privateOnlyRoot = computeFlatKCRootV10([], [privateOnlyMerkleRoot]);
  return {
    chainId: 'legacy:1',
    isV10Ready: () => true,
    listenForEvents: async function* (filter) {
      if (
        !filter.eventTypes.includes('KCCreated')
        && !filter.eventTypes.includes('KnowledgeBatchCreated')
      ) return;
      for (const [txHash, merkleRoot] of [
        [`0x${'ab'.repeat(32)}`, standardRoot],
        [`0x${'cd'.repeat(32)}`, privateOnlyRoot],
      ] as const) {
        yield {
          blockNumber: 123,
          data: {
            txHash,
            merkleRoot,
            publisherAddress: PUBLISHER,
            startKAId: PACKED_KA_ID.toString(),
            endKAId: PACKED_KA_ID.toString(),
            author: AUTHOR,
            ...(txIndex !== null ? { txIndex } : {}),
          },
        };
      }
    },
    ...overrides,
  } as ChainAdapter;
}

export function trustedRecoveryEvidence(
  message: FinalizationMessageMsg,
  accessPolicy: 'public' | 'ownerOnly' | 'allowList' = 'ownerOnly',
  allowedPeers: string[] = [],
) {
  const txIndex = Number(message.txIndex);
  if (!Number.isSafeInteger(txIndex) || txIndex < 0) {
    throw new Error('trusted test evidence requires an exact transaction index');
  }
  return {
    assertionVersion: message.assertionVersion!,
    publicTripleCount: message.publicTripleCount!,
    ...(message.privateMerkleRoot
      ? { privateMerkleRoot: `0x${Buffer.from(message.privateMerkleRoot).toString('hex')}` }
      : {}),
    privateTripleCount: message.privateTripleCount!,
    publisherPeerId: '12D3KooWPublisher',
    publisherAddress: message.publisherAddress,
    transactionHash: message.txHash,
    blockNumber: Number(message.blockNumber),
    blockHash: RECOVERY_BLOCK_HASH,
    txIndex,
    authorAddress: AUTHOR,
    accessPolicy,
    allowedPeers,
  };
}

export type GraphReconcileInput = Parameters<FinalizationHandler['handleChainReconciledKC']>[0];

export function graphReconcileInput(
  message: FinalizationMessageMsg,
  overrides: Partial<GraphReconcileInput> = {},
): GraphReconcileInput {
  return {
    contextGraphId: CG,
    onChainCgId: '42',
    ual: UAL,
    merkleRoot: message.kcMerkleRoot,
    publisherAddress: PUBLISHER,
    kaId: PACKED_KA_ID,
    batchId: message.batchId,
    versionBlock: 123,
    authorAddress: AUTHOR,
    ...overrides,
  };
}

export function reconcileGraphScoped(
  reconcileHandler: FinalizationHandler,
  message: FinalizationMessageMsg,
  overrides: Partial<GraphReconcileInput> = {},
) {
  return reconcileHandler.handleChainReconciledKC(
    graphReconcileInput(message, overrides),
    createOperationContext('system'),
  );
}

export function createGraphFinalizationFixture() {
  const store = new OxigraphStore();
  const graphManager = new GraphManager(store);

  async function stageGraph(durableAccess?: {
    accessPolicy: 'ownerOnly' | 'allowList';
    allowedPeers?: string[];
  }, subGraphName?: string): Promise<{
    message: FinalizationMessageMsg;
    swmGraph: string;
    vmGraph: string;
  }> {
    const scope = createGraphKnowledgeAssetScope(UAL, VERSION);
    const swmGraph = knowledgeAssetLayerGraphUri(
      CG,
      MemoryLayer.SharedWorkingMemory,
      scope,
      subGraphName,
    );
    const vmGraph = knowledgeAssetLayerGraphUri(
      CG,
      MemoryLayer.VerifiableMemory,
      scope,
      subGraphName,
    );
    const publicQuads: Quad[] = [
      { subject: 'urn:asset:one', predicate: 'urn:predicate:value', object: '"one"', graph: swmGraph },
      { subject: 'urn:asset:two', predicate: 'urn:predicate:value', object: '"two"', graph: swmGraph },
    ];
    const privateQuads: Quad[] = [
      { subject: 'urn:asset:secret', predicate: 'urn:predicate:value', object: '"hidden"', graph: '' },
    ];
    const privateMerkleRoot = computePrivateRootV10(privateQuads);
    if (!privateMerkleRoot) throw new Error('expected private commitment');
    const merkleRoot = computeFlatKCRootV10(
      publicQuads.map((quad) => ({ ...quad, graph: '' })),
      [privateMerkleRoot],
    );

    await store.insert(publicQuads);
    await store.insert([{
      subject: 'urn:stale:must-be-replaced',
      predicate: 'urn:predicate:value',
      object: '"stale"',
      graph: vmGraph,
    }]);
    await storeKnowledgeAssetOperationPublicQuads({
      store,
      graphManager,
      contextGraphId: CG,
      shareOperationId: SHARE_ID,
      kaUal: scope.ual,
      assertionVersion: scope.assertionVersion,
      quads: publicQuads,
      privateMerkleRoot,
      privateTripleCount: privateQuads.length,
      publisherPeerId: '12D3KooWPublisher',
      accessPolicy: durableAccess?.accessPolicy,
      allowedPeers: durableAccess?.allowedPeers,
      subGraphName,
    });
    await storeKnowledgeAssetWorkspaceHead({
      store,
      graphManager,
      contextGraphId: CG,
      shareOperationId: SHARE_ID,
      kaUal: scope.ual,
      assertionVersion: scope.assertionVersion,
      subGraphName,
    });

    return {
      swmGraph,
      vmGraph,
      message: {
        ual: scope.ual,
        contextGraphId: CG,
        kcMerkleRoot: merkleRoot,
        txHash: `0x${'ab'.repeat(32)}`,
        blockNumber: 123,
        txIndex: 4,
        batchId: PACKED_KA_ID,
        startKAId: PACKED_KA_ID,
        endKAId: PACKED_KA_ID,
        publisherAddress: PUBLISHER,
        rootEntities: [],
        timestampMs: Date.now(),
        operationId: 'graph-finalization-op',
        targetContextGraphId: '42',
        contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
        assertionVersion: scope.assertionVersion,
        publicTripleCount: publicQuads.length,
        privateMerkleRoot,
        privateTripleCount: privateQuads.length,
        subGraphName,
      },
    };
  }

  function makeReconcileHandler(
    chainOverrides: Partial<ChainAdapter>,
  ): FinalizationHandler {
    const reconcileHandler = new FinalizationHandler(
      store,
      legacyFinalizationChain(4, chainOverrides),
    );
    const internals = reconcileHandler as unknown as {
      verifyChainCgBinding: (kaId: bigint, cgId: string) => Promise<boolean>;
    };
    internals.verifyChainCgBinding = async () => true;
    return reconcileHandler;
  }

  function makePublicReconcileHandler(
    message: FinalizationMessageMsg,
    chainOverrides: Partial<ChainAdapter> = {},
  ): FinalizationHandler {
    return makeReconcileHandler({
      isContextGraphActiveOnChain: async () => true,
      getContextGraphAccessPolicy: async () => 0,
      getMerkleRootCount: async () => 1n,
      getLatestMerkleRoot: async () => message.kcMerkleRoot,
      ...chainOverrides,
    });
  }

  async function expectGraphScopedMetadata(
    pattern: string,
    present = true,
  ): Promise<void> {
    await expect(store.query(
      `ASK { GRAPH <did:dkg:context-graph:${CG}/_meta> { <${UAL}> ${pattern} } }`,
    )).resolves.toMatchObject({ type: 'boolean', value: present });
  }

  return {
    store,
    graphManager,
    stageGraph,
    makeReconcileHandler,
    makePublicReconcileHandler,
    expectGraphScopedMetadata,
  };
}

export type GraphFinalizationFixture = ReturnType<typeof createGraphFinalizationFixture>;
