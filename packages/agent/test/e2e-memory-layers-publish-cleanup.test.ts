import { describe, it, expect, vi } from 'vitest';
import { buildKnowledgeAssetUal } from '@origintrail-official/dkg-chain';
import { ethers } from 'ethers';
import { STORAGE_ACK_LEDGER_GRAPH, TripleStoreAsyncLiftPublisher } from '@origintrail-official/dkg-publisher';
import {
  contextGraphMetaUri,
  contextGraphLayerUri,
  createOperationContext, DKGEvent, toAgentDid, contextGraphSharedMemoryMetaUri,
  MemoryLayer,
} from '@origintrail-official/dkg-core';
import {
  createAgent,
  CG_ID,
  ENTITY_BASE,
  registerGraph,
  writeDraft,
  shareReady,
  processIntent,
  expectSharedNames,
} from './_helpers/memory-layers.js';

describe('rootless graph-scoped KA lifecycle', () => {
  it('async VM publish with clearAfter false clears published roots but leaves unrelated SWM content', async () => {
    const agent = await createAgent('QueuedAsyncVmPublishCleanupBot');
    await registerGraph(agent, 'Queued Async VM Cleanup E2E');

    const publishedName = 'queued-async-cleanup-published';
    const retainedName = 'queued-async-cleanup-retained';
    const publishedRoot = `${ENTITY_BASE}:queued-cleanup-published`;
    const retainedRoot = `${ENTITY_BASE}:queued-cleanup-retained`;
    await writeDraft(agent, publishedName, [
      { subject: publishedRoot, predicate: 'http://schema.org/name', object: '"Published root"' },
    ]);
    await shareReady(agent, publishedName);

    await writeDraft(agent, retainedName, [
      { subject: retainedRoot, predicate: 'http://schema.org/name', object: '"Retained root"' },
    ]);
    await shareReady(agent, retainedName);

    const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, publishedName, {
      clearSharedMemoryAfter: false,
    });
    const asyncPublisher = new TripleStoreAsyncLiftPublisher((agent as any).store, {
      knowledgeAssetVmPublishHandler: {
        execute: async ({ request, publishOptions }) =>
          agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions),
      },
    });
    const { processed } = await processIntent(asyncPublisher, intent);
    expect(processed?.status).toBe('finalized');

    await expectSharedNames(agent, publishedRoot, 0);

    await expectSharedNames(agent, retainedRoot, 1);
  }, 60_000);

  it('queued VM publish cleanup preserves a same-root sibling named lifecycle', async () => {
    const agent = await createAgent('QueuedScopedSameRootCleanupBot');
    await registerGraph(agent, 'Queued Scoped Same Root Cleanup E2E');

    const name = 'queued-scoped-same-root';
    const root = `${ENTITY_BASE}:queued-scoped-same-root`;
    await writeDraft(agent, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"primary"' },
    ]);
    await shareReady(agent, name);

    const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
    expect(intent.kaNumber).toBeDefined();
    const lifecycleAgent = intent.agentAddress ?? agent.defaultAgentAddress ?? agent.peerId;
    const primaryNumber = BigInt(intent.kaNumber!);
    const primaryGraph = contextGraphLayerUri(
      CG_ID,
      MemoryLayer.SharedWorkingMemory,
      lifecycleAgent.toLowerCase(),
      primaryNumber,
    );
    const siblingGraph = contextGraphLayerUri(
      CG_ID,
      MemoryLayer.SharedWorkingMemory,
      lifecycleAgent.toLowerCase(),
      primaryNumber + 1n,
    );
    await (agent as any).store.insert([{
      subject: root,
      predicate: 'http://schema.org/name',
      object: '"same-root sibling"',
      graph: siblingGraph,
    }]);

    const realPublisher = (agent as any).publisher;
    const publishSpy = vi.spyOn(realPublisher, 'publish').mockResolvedValue({
      kaId: intent.seal.reservedKaId !== undefined ? BigInt(intent.seal.reservedKaId) : 1n,
      ual: 'did:dkg:test/queued-scoped-same-root',
      merkleRoot: ethers.getBytes(intent.sealMerkleRoot),
      kaManifest: [{ tokenId: 1n, rootEntity: root, privateTripleCount: 0 }],
      status: 'confirmed',
      publicQuads: [],
    });
    try {
      const result = await agent.publishQueuedKnowledgeAssetVmPublish(intent, {
        quads: [{ subject: root, predicate: 'http://schema.org/name', object: '"primary"', graph: '' }],
        publisherPeerId: 'queued-scoped-test',
      });
      expect(result.status).toBe('confirmed');
    } finally {
      publishSpy.mockRestore();
    }

    const primary = await (agent as any).store.query(
      `ASK { GRAPH <${primaryGraph}> { <${root}> ?p ?o } }`,
    );
    const sibling = await (agent as any).store.query(
      `ASK { GRAPH <${siblingGraph}> { <${root}> ?p ?o } }`,
    );
    expect(primary).toMatchObject({ type: 'boolean', value: false });
    expect(sibling).toMatchObject({ type: 'boolean', value: true });
  }, 60_000);

  it.each(['publish', 'expiry', 'ledger failure', 'no progress'])('refreshes only after metadata removal for %s (async VM publish with clearAfter true)', async mode => {
    const agent = await createAgent('QueuedAsyncVmPublishClearAllBot', { sharedMemoryTtlMs: 86_400_000 });
    await registerGraph(agent, 'Queued Async VM Clear All E2E');

    const publishedName = 'queued-async-clearall-published';
    const retainedName = 'queued-async-clearall-retained';
    const publishedRoot = `${ENTITY_BASE}:queued-clearall-published`;
    const retainedRoot = `${ENTITY_BASE}:queued-clearall-retained`;
    await writeDraft(agent, publishedName, [
      { subject: publishedRoot, predicate: 'http://schema.org/name', object: '"Published root"' },
    ]);
    const share = await shareReady(agent, publishedName);

    await writeDraft(agent, retainedName, [
      { subject: retainedRoot, predicate: 'http://schema.org/name', object: '"Retained root"' },
    ]);
    await shareReady(agent, retainedName);

    // A peer operation in the same workspace remains visible until
    // family-wide cleanup, independently of this publisher's own KA.
    const op = 'urn:op:queued-peer';
    const dkg = 'http://dkg.io/ontology/';
    const graph = contextGraphSharedMemoryMetaUri(CG_ID);
    const fact = (predicate: string, object: string) => ({ subject: op, graph, predicate, object });
    await agent.store.insert([
      fact('http://www.w3.org/1999/02/22-rdf-syntax-ns#type', dkg + 'WorkspaceOperation'),
      fact('http://www.w3.org/ns/prov#wasAttributedTo', toAgentDid('0x' + '55'.repeat(20))),
      fact(dkg + 'publisherPeerId', '"12D3remote"'),
      fact(dkg + 'publishedAt', JSON.stringify(new Date(mode === 'publish' ? Date.now() : 0).toISOString()) + '^^<http://www.w3.org/2001/XMLSchema#dateTime>'),
      fact(dkg + 'kaUal', 'urn:ka:peer'), fact(dkg + 'assertionVersion', '"1"^^<http://www.w3.org/2001/XMLSchema#integer>'),
    ]);
    const visible = async () => (await agent.readPeerPromotions(CG_ID)).some(event => event.eventUri === op);
    expect(await visible()).toBe(true);
    const remove = agent.store.deleteByPattern.bind(agent.store);
    const observations: Promise<boolean>[] = [];
    const completed: boolean[] = [];
    const hasShare = async () => {
      const result = await agent.store.query(`ASK { GRAPH <${graph}> {
        ?s <http://dkg.io/ontology/shareOperationId> ${JSON.stringify(share.shareOperationId)}
      } }`);
      return result.type === 'boolean' ? result.value : undefined;
    };
    expect(await hasShare()).toBe(true);
    const exact: Promise<boolean | undefined>[] = [];
    const atRetirement: boolean[] = [];
    let removed = false, failed = false;
    agent.eventBus.on(DKGEvent.MEMORY_GRAPH_REFRESH, event => {
      if (event.contextGraphId !== CG_ID || event.source !== (mode === 'publish' ? 'publish' : 'cleanup')
        || !event.layers.includes('swm')) return;
      if (event.operation === 'published_twin_retired') {
        // This publication has retired its own KA. The unrelated peer
        // operation is removed by the subsequent family-wide sweep.
        atRetirement.push(removed);
        exact.push(hasShare());
        return;
      }
      completed.push(removed);
      observations.push(visible());
    });
    const deletion = vi.spyOn(agent.store, 'deleteByPattern').mockImplementation(async (...args) => {
      const [pattern] = args;
      if (mode === 'no progress' && pattern.graph === graph && pattern.subject === op) return 0;
      if (mode === 'ledger failure' && pattern.graph === STORAGE_ACK_LEDGER_GRAPH && pattern.subject === op) {
        failed = true;
        throw new Error('ACK ledger unavailable');
      }
      if (pattern.graph === graph && (mode === 'publish' ? !pattern.subject : pattern.subject === op)) {
        await new Promise<void>(resolve => setImmediate(resolve));
        const count = await remove(...args);
        removed = count > 0;
        return count;
      }
      return remove(...args);
    });
    if (mode !== 'publish') {
      try { await agent.cleanupExpiredSharedMemory(); } finally { deletion.mockRestore(); }
      if (mode === 'no progress') {
        expect(completed).toEqual([]);
        expect(await visible()).toBe(true);
        return;
      }
      expect(failed).toBe(mode === 'ledger failure');
      expect(completed).toEqual([true]);
      expect(await Promise.all(observations)).toEqual([false]);
      expect(await visible()).toBe(false);
      return;
    }
    const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, publishedName, {
      clearSharedMemoryAfter: true,
    });
    const asyncPublisher = new TripleStoreAsyncLiftPublisher((agent as any).store, {
      knowledgeAssetVmPublishHandler: {
        preflight: async ({ request }) =>
          agent.preflightQueuedKnowledgeAssetVmPublishExecution(request),
        execute: async ({ request, publishOptions }) =>
          agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions),
      },
    });
    const { processed } = await processIntent(asyncPublisher, intent);
    expect(processed?.status).toBe('finalized');

    expect(await visible()).toBe(false);
    deletion.mockRestore();
    expect(atRetirement).toEqual([false]);
    expect(await Promise.all(exact)).toEqual([false]);
    expect(completed).toEqual([true]);
    expect(await Promise.all(observations)).toEqual([false]);
    await expectSharedNames(agent, publishedRoot, 0);

    await expectSharedNames(agent, retainedRoot, 0);
  }, 60_000);

  it('async VM publish tentative private-no-acks fails without VM published metadata', async () => {
    const agent = await createAgent('QueuedAsyncVmPublishTentativeNoAcksBot');
    await registerGraph(agent, 'Queued Async VM Tentative E2E');

    const name = 'queued-async-tentative-no-acks';
    const root = `${ENTITY_BASE}:queued-tentative-no-acks`;
    await writeDraft(agent, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"Tentative no ACKs"' },
    ]);
    await shareReady(agent, name);

    const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
    const fakePublisher = {
      publish: vi.fn(async () => ({
        status: 'tentative' as const,
        localChainSkipReason: 'private-no-acks' as const,
        ual: 'did:dkg:local/private-no-acks',
        merkleRoot: ethers.getBytes(intent.sealMerkleRoot),
        kaManifest: [],
      })),
      clearPublishedSwmRoots: vi.fn(),
      clearRemainingSharedMemory: vi.fn(),
    };
    const asyncPublisher = new TripleStoreAsyncLiftPublisher((agent as any).store, {
      knowledgeAssetVmPublishHandler: {
        execute: async ({ request, publishOptions }) =>
          agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions, {
            publisherOverride: fakePublisher as any,
          }),
      },
    });
    const { processed } = await processIntent(asyncPublisher, intent);
    expect(processed?.status).toBe('failed');
    expect(fakePublisher.publish).toHaveBeenCalledOnce();
    expect(fakePublisher.clearPublishedSwmRoots).not.toHaveBeenCalled();
    expect(fakePublisher.clearRemainingSharedMemory).not.toHaveBeenCalled();

    const history = await agent.assertion.history(CG_ID, name);
    expect(history?.vmCurrentAssertion).not.toBe(intent.sealMerkleRoot.slice(2));
    expect(history?.state).not.toBe('published');
    expect(history?.memoryLayer).not.toBe(MemoryLayer.VerifiableMemory);
  }, 60_000);

  it('async VM publish updates a sub-graph KA in the sub-graph VM graph', async () => {
    const agent = await createAgent('QueuedAsyncVmSubgraphUpdateBot');
    await registerGraph(agent, 'Queued Async VM Subgraph Update E2E');
    const subGraphName = 'async-update';
    await agent.createSubGraph(CG_ID, subGraphName);

    const name = 'queued-async-subgraph-update';
    const root = `${ENTITY_BASE}:queued-subgraph-update`;
    await agent.assertion.create(CG_ID, name, { subGraphName });
    await agent.assertion.write(CG_ID, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"Subgraph v1"' },
    ], { subGraphName });
    const firstShare = await agent.assertion.promote(CG_ID, name, { subGraphName });
    expect(firstShare.publishReady).toBe(true);
    const firstPublish = await agent.publishFromFinalizedAssertion(CG_ID, name, { subGraphName });
    expect(firstPublish.status).toBe('confirmed');

    const reopened = await agent.assertion.pullFrom(CG_ID, name, 'vm', {
      subGraphName,
      onConflict: 'replace',
    });
    expect(reopened.seeded).toBe(1);
    await agent.assertion.write(CG_ID, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"Subgraph v2"' },
    ], { subGraphName });
    await agent.assertion.finalize(CG_ID, name, { subGraphName });
    const updateShare = await agent.assertion.promote(CG_ID, name, { subGraphName });
    expect(updateShare.publishReady).toBe(true);

    const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name, { subGraphName });
    expect(intent.vmCurrentAssertion).toBeDefined();
    const asyncPublisher = new TripleStoreAsyncLiftPublisher((agent as any).store, {
      knowledgeAssetVmPublishHandler: {
        execute: async ({ request, publishOptions }) =>
          agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions),
      },
    });
    const { processed } = await processIntent(asyncPublisher, intent);

    if (processed?.status !== 'finalized') {
      throw new Error(`Expected queued sub-graph update to finalize: ${JSON.stringify((processed as any)?.failure)}`);
    }
    if (
      !processed.broadcast
      || !processed.inclusion
      || processed.finalization.mode === 'local'
      || !processed.finalization.txHash
      || !processed.finalization.publisherAddress
    ) {
      throw new Error('Expected a chain-finalized queued sub-graph update');
    }

    const finalizationHandler = agent.getOrCreateFinalizationHandler();
    const reconcile = vi.spyOn(finalizationHandler, 'handleChainReconciledKC');
    const recoveryChain = (agent as any).chain;
    const recoveryReceiptUal = buildKnowledgeAssetUal(
      recoveryChain.chainId,
      await recoveryChain.getDKGKnowledgeAssetsAddress(),
      BigInt(intent.seal.reservedKaId!),
    );
    await agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish({
      walletId: 'wallet-1',
      request: intent,
      lookup: { txHash: processed.broadcast.txHash, walletId: 'wallet-1' },
      job: {
        jobId: 'subgraph-recovery-job',
        jobSlug: 'subgraph-recovery-job',
        request: { jobType: 'knowledge-asset-vm-publish', knowledgeAssetVmPublish: intent },
        status: 'broadcast',
        broadcast: processed.broadcast,
        timestamps: { acceptedAt: 1, broadcastAt: 2, updatedAt: 2 },
        retries: { retryCount: 0, maxRetries: 10 },
        controlPlane: {},
      },
      recovery: {
        inclusion: {
          ...processed.inclusion,
          blockHash: `0x${'ab'.repeat(32)}`,
        },
        finalization: {
          ...processed.finalization,
          ual: recoveryReceiptUal,
          batchId: intent.seal.reservedKaId,
          startKAId: intent.seal.reservedKaId,
          endKAId: intent.seal.reservedKaId,
        },
        publishProof: {
          merkleRoot: intent.sealMerkleRoot,
          authorAddress: intent.seal.authorAddress,
          txIndex: 4,
        },
      },
      publisher: (agent as any).publisher,
    } as any);
    expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({
      subGraphName,
      publisherAddress: processed.finalization.publisherAddress,
      authorAddress: intent.seal.authorAddress,
      versionBlock: processed.inclusion.blockNumber,
      trustedAssertionEvidence: expect.objectContaining({
        subGraphName,
        publisherAddress: processed.finalization.publisherAddress,
        authorAddress: intent.seal.authorAddress,
        blockNumber: processed.inclusion.blockNumber,
        txIndex: 4,
      }),
    }), expect.anything());
    const recoveredInput = reconcile.mock.calls.at(-1)?.[0];
    if (!recoveredInput?.trustedAssertionEvidence || !intent.kaUal) {
      throw new Error('Expected trusted named-recovery evidence');
    }
    reconcile.mockRestore();

    await expect(finalizationHandler.handleChainReconciledKC({
      ...recoveredInput,
      trustedAssertionEvidence: {
        ...recoveredInput.trustedAssertionEvidence,
        transactionHash: `0x${'cd'.repeat(32)}`,
        txIndex: 1,
      },
    }, createOperationContext('system'))).resolves.toBe('stale-target');
    const recoveredVersionSurvives = await (agent as any).store.query(
      `ASK { GRAPH <${contextGraphMetaUri(CG_ID)}> { <${intent.kaUal}> `
        + `<http://dkg.io/ontology/materializedVersion> "${processed.inclusion.blockNumber}:4" ; `
        + `<http://dkg.io/ontology/transactionHash> "${recoveredInput.trustedAssertionEvidence.transactionHash}" . } }`,
    );
    expect(recoveredVersionSurvives).toMatchObject({ type: 'boolean', value: true });

    const subgraphVm = await agent.query(
      `SELECT ?name WHERE { <${root}> <http://schema.org/name> ?name }`,
      { contextGraphId: CG_ID, subGraphName },
    );
    expect(subgraphVm.bindings.map((row) => row['name'])).toContain('"Subgraph v2"');

    const rootVm = await agent.query(
      `SELECT ?name WHERE { <${root}> <http://schema.org/name> ?name }`,
      { contextGraphId: CG_ID },
    );
    expect(rootVm.bindings.map((row) => row['name'])).not.toContain('"Subgraph v2"');

    const history = await agent.assertion.history(CG_ID, name, { subGraphName });
    expect(history?.state).toBe('published');
    expect(history?.memoryLayer).toBe(MemoryLayer.VerifiableMemory);
    expect(history?.vmCurrentAssertion).toBe(intent.sealMerkleRoot.slice(2));
  }, 120_000);

  it('synchronous VM publish updates a sub-graph KA in the sub-graph VM graph', async () => {
    const agent = await createAgent('SyncVmSubgraphUpdateBot');
    await registerGraph(agent, 'Sync VM Subgraph Update E2E');
    const subGraphName = 'sync-update';
    await agent.createSubGraph(CG_ID, subGraphName);

    const name = 'sync-subgraph-update';
    const root = `${ENTITY_BASE}:sync-subgraph-update`;
    await agent.assertion.create(CG_ID, name, { subGraphName });
    await agent.assertion.write(CG_ID, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"Sync Subgraph v1"' },
    ], { subGraphName });
    const firstShare = await agent.assertion.promote(CG_ID, name, { subGraphName });
    expect(firstShare.publishReady).toBe(true);
    const firstPublish = await agent.publishFromFinalizedAssertion(CG_ID, name, { subGraphName });
    expect(firstPublish.status).toBe('confirmed');

    const reopened = await agent.assertion.pullFrom(CG_ID, name, 'vm', {
      subGraphName,
      onConflict: 'replace',
    });
    expect(reopened.seeded).toBe(1);
    await agent.assertion.write(CG_ID, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"Sync Subgraph v2"' },
    ], { subGraphName });
    await agent.assertion.finalize(CG_ID, name, { subGraphName });
    const updateShare = await agent.assertion.promote(CG_ID, name, { subGraphName });
    expect(updateShare.publishReady).toBe(true);
    expect(updateShare.shareOperationId).not.toBe(firstShare.shareOperationId);
    const updateIntent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name, { subGraphName });
    expect(updateIntent.vmCurrentAssertion).toBeDefined();

    const secondPublish = await agent.publishFromFinalizedAssertion(CG_ID, name, { subGraphName });
    expect(secondPublish.status).toBe('confirmed');

    const subgraphVm = await agent.query(
      `SELECT ?name WHERE { <${root}> <http://schema.org/name> ?name }`,
      { contextGraphId: CG_ID, subGraphName },
    );
    expect(subgraphVm.bindings.map((row) => row['name'])).toContain('"Sync Subgraph v2"');

    const rootVm = await agent.query(
      `SELECT ?name WHERE { <${root}> <http://schema.org/name> ?name }`,
      { contextGraphId: CG_ID },
    );
    expect(rootVm.bindings.map((row) => row['name'])).not.toContain('"Sync Subgraph v2"');

    const history = await agent.assertion.history(CG_ID, name, { subGraphName });
    expect(history?.state).toBe('published');
    expect(history?.memoryLayer).toBe(MemoryLayer.VerifiableMemory);
    expect(history?.vmCurrentAssertion).toBe(updateIntent.sealMerkleRoot.slice(2));
  }, 120_000);
});
