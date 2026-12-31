import { describe, it, expect, vi } from 'vitest';
import { ethers } from 'ethers';
import { buildKnowledgeAssetUal } from '@origintrail-official/dkg-chain';
import { StoreSchedulerBusyError } from '@origintrail-official/dkg-storage';
import {
  assertionLifecycleUri,
  contextGraphMetaUri,
  contextGraphSharedMemoryMetaUri,
  contextGraphAssertionUri,
  contextGraphLayerUri,
  ASSERTION_PUBLISH_RECEIPT_PREDICATES,
  createGraphKnowledgeAssetScope,
  MemoryLayer,
} from '@origintrail-official/dkg-core';
import { type DKGAgent, createAgent, CG_ID, ENTITY_BASE, registerGraph, sleep, writeDraft, shareReady } from './_helpers/memory-layers.js';

const bareRoot = (sealed: { merkleRoot: Uint8Array }) => ethers.hexlify(sealed.merkleRoot).slice(2);

/** Reopens a published asset, changes it and seals the new version. Returns the root of that version. */
async function sealNextVersion(agent: DKGAgent, name: string, root: string, value: string): Promise<string> {
  await agent.assertion.pullFrom(CG_ID, name, 'vm', { onConflict: 'replace' });
  await agent.assertion.write(CG_ID, name, [
    { subject: root, predicate: 'http://schema.org/name', object: `"${value}"` },
  ]);
  return bareRoot(await agent.assertion.finalize(CG_ID, name));
}

describe('rootless graph-scoped KA lifecycle', () => {
  it('repairs a named lifecycle after its async publish transaction confirmed during downtime', async () => {
    // This row drives the durable queue-recovery entry point explicitly. Keep
    // the independent VM reconciliation worker disabled so it cannot consume
    // the same confirmed chain event and repair/retire the fixture first.
    const agent = await createAgent('QueuedAsyncVmRecoveryBot', {
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
    });
    await registerGraph(agent, 'Queued Async VM Recovery E2E');

    const name = 'queued-async-recovery';
    const root = `${ENTITY_BASE}:queued-async-recovery`;
    await writeDraft(agent, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"Recovered Async VM"' },
    ]);
    await shareReady(agent, name);

    const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
    const confirmed = await agent.publishFromFinalizedAssertion(CG_ID, name);
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.onChainResult).toBeDefined();

    // Model the advertised downtime before recreating the stale local state.
    // Otherwise the live chain poller can race this test and legitimately
    // retire the finalized SWM twin under its own `system` operation.
    const chainPoller = (agent as any).chainPoller;
    await chainPoller?.stop();
    if ((agent as any).chainPoller === chainPoller) (agent as any).chainPoller = null;

    const lifecycleAgent = intent.agentAddress ?? agent.defaultAgentAddress ?? agent.peerId;
    const lifecycleUri = assertionLifecycleUri(CG_ID, lifecycleAgent, name);
    const assertionUri = contextGraphAssertionUri(CG_ID, lifecycleAgent, name);
    const metaGraph = contextGraphMetaUri(CG_ID);
    const store = (agent as any).store;
    const DKG = 'http://dkg.io/ontology/';

    // Recreate the exact #1669 post-restart split-brain: chain/VM data exists,
    // while the named descriptor and receipt still look merely promoted.
    for (const predicate of [
      `${DKG}vmCurrentAssertion`,
      `${DKG}publishedUal`,
      `${DKG}assertionGraph`,
      `${DKG}memoryLayer`,
      `${DKG}state`,
    ]) {
      await store.deleteByPattern({ subject: lifecycleUri, predicate, graph: metaGraph });
    }
    await store.deleteByPattern({ subject: assertionUri, predicate: `${DKG}memoryLayer`, graph: metaGraph });
    for (const predicate of Object.values(ASSERTION_PUBLISH_RECEIPT_PREDICATES)) {
      await store.deleteByPattern({ subject: assertionUri, predicate, graph: metaGraph });
    }
    await store.insert([
      { subject: lifecycleUri, predicate: `${DKG}state`, object: '"promoted"', graph: metaGraph },
      { subject: lifecycleUri, predicate: `${DKG}memoryLayer`, object: `"${MemoryLayer.SharedWorkingMemory}"`, graph: metaGraph },
      { subject: assertionUri, predicate: `${DKG}memoryLayer`, object: `"${MemoryLayer.SharedWorkingMemory}"`, graph: metaGraph },
    ]);

    const onChain = confirmed.onChainResult!;
    const kaId = BigInt(intent.seal.reservedKaId!);
    const txHash = onChain.txHash as `0x${string}`;
    const recoveryChain = (agent as unknown as { chain: {
      chainId: string;
      getDKGKnowledgeAssetsAddress(): Promise<string>;
    } }).chain;
    const knowledgeAssetsContract = onChain.knowledgeAssetsContract
      ?? await recoveryChain.getDKGKnowledgeAssetsAddress();
    const receiptUal = buildKnowledgeAssetUal(
      recoveryChain.chainId,
      knowledgeAssetsContract,
      kaId,
    );
    expect(receiptUal).not.toBe(intent.kaUal);
    const recoveryPublisher = (agent as any).publisher;
    const recoveryCleanup = vi.spyOn(recoveryPublisher, 'clearPublishedKnowledgeAssetSwm');
    const recoveryRequest = { ...intent, clearSharedMemoryAfter: true } as const;
    const recoveryInput = {
      walletId: 'wallet-1',
      request: recoveryRequest,
      // GH#2270 PR-3 r3 — the typed transaction facts the finalizer reads; `job.broadcast`
      // stays only as the optional merkle-root cross-check carrier.
      lookup: { txHash, walletId: 'wallet-1' },
      job: {
        jobId: 'recovery-job',
        jobSlug: 'recovery-job',
        request: { jobType: 'knowledge-asset-vm-publish', knowledgeAssetVmPublish: recoveryRequest },
        status: 'broadcast',
        broadcast: {
          txHash,
          walletId: 'wallet-1',
          merkleRoot: intent.sealMerkleRoot,
        },
        timestamps: { acceptedAt: 1, broadcastAt: 2, updatedAt: 2 },
        retries: { retryCount: 0, maxRetries: 10 },
        controlPlane: {},
      },
      recovery: {
        inclusion: {
          txHash,
          blockNumber: onChain.blockNumber,
          blockHash: `0x${'ab'.repeat(32)}`,
          blockTimestamp: onChain.blockTimestamp,
        },
        finalization: {
          mode: 'published',
          txHash,
          // GH#1966: for graph-scoped named KAs the production CLI recovery
          // resolver overrides finalization.ual with the graph-local queued UAL
          // (author + low-96 KA number) — the same identity a normal publish
          // records — NOT the contract/packed-id receipt form. Recovery must
          // accept it; the finalizer keeps using intent.kaUal for the local graph.
          ual: intent.kaUal,
          batchId: kaId.toString(),
          startKAId: kaId.toString(),
          endKAId: kaId.toString(),
          publisherAddress: onChain.publisherAddress as `0x${string}`,
        },
        publishProof: {
          merkleRoot: intent.sealMerkleRoot,
          authorAddress: intent.seal.authorAddress,
          txIndex: 4,
        },
      },
      publisher: recoveryPublisher,
    } as const;

    for (const invalidReceiptUal of [
      buildKnowledgeAssetUal(
        recoveryChain.chainId,
        '0x0000000000000000000000000000000000000001',
        kaId,
      ),
      buildKnowledgeAssetUal('evm:1', knowledgeAssetsContract, kaId),
      buildKnowledgeAssetUal(recoveryChain.chainId, knowledgeAssetsContract, kaId + 1n),
    ]) {
      await expect(agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish({
        ...recoveryInput,
        recovery: {
          ...recoveryInput.recovery,
          finalization: {
            ...recoveryInput.recovery.finalization,
            ual: invalidReceiptUal,
          },
        },
      } as any)).rejects.toMatchObject({ code: 'KA_VM_RECOVERY_INCONSISTENT' });
    }
    const queuedScope = createGraphKnowledgeAssetScope(
      intent.kaUal!,
      intent.assertionVersion!,
    );
    const wrongLocalChain = queuedScope.chainId === 'evm:1' ? 'evm:2' : 'evm:1';
    for (const invalidGraphUal of [
      `did:dkg:${wrongLocalChain}/${queuedScope.agentAddress}/${queuedScope.kaNumber}`,
      `did:dkg:${queuedScope.chainId}/0x0000000000000000000000000000000000000001/${queuedScope.kaNumber}`,
      `did:dkg:${queuedScope.chainId}/${queuedScope.agentAddress}/${BigInt(queuedScope.kaNumber) + 1n}`,
    ]) {
      await expect(agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish({
        ...recoveryInput,
        request: { ...recoveryInput.request, kaUal: invalidGraphUal },
      } as any)).rejects.toMatchObject({ code: 'KA_VM_RECOVERY_INCONSISTENT' });
    }

    await expect(agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish({
      ...recoveryInput,
      request: {
        ...recoveryInput.request,
        publicTripleCount: recoveryInput.request.publicTripleCount! + 1,
      },
    } as any)).rejects.toMatchObject({ code: 'KA_VM_RECOVERY_INCONSISTENT' });

    await expect(agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish({
      ...recoveryInput,
      recovery: {
        ...recoveryInput.recovery,
        finalization: {
          ...recoveryInput.recovery.finalization,
          endKAId: (kaId + 1n).toString(),
        },
      },
    } as any)).rejects.toMatchObject({ code: 'KA_VM_RECOVERY_INCONSISTENT' });
    expect((await agent.assertion.history(CG_ID, name))?.state).toBe('promoted');

    await expect(agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish({
      ...recoveryInput,
      recovery: {
        ...recoveryInput.recovery,
        publishProof: {
          ...recoveryInput.recovery.publishProof,
          merkleRoot: `0x${'ff'.repeat(32)}`,
        },
      },
    } as any)).rejects.toMatchObject({ code: 'KA_VM_RECOVERY_INCONSISTENT' });
    expect((await agent.assertion.history(CG_ID, name))?.state).toBe('promoted');

    await expect(agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish({
      ...recoveryInput,
      recovery: {
        ...recoveryInput.recovery,
        publishProof: {
          ...recoveryInput.recovery.publishProof,
          authorAddress: '0x0000000000000000000000000000000000000001',
        },
      },
    } as any)).rejects.toMatchObject({ code: 'KA_VM_RECOVERY_INCONSISTENT' });
    expect((await agent.assertion.history(CG_ID, name))?.state).toBe('promoted');

    const snapshotOutage = new Error('operation snapshot store unavailable');
    const originalQuery = store.query.bind(store);
    const snapshotQuery = vi.spyOn(store, 'query').mockImplementation(
      async (sparql: string, ...args: unknown[]) => {
        if (sparql.includes('publicSnapshotRef')) throw snapshotOutage;
        return originalQuery(sparql, ...args);
      },
    );
    await expect(
      agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish(recoveryInput as any),
    ).rejects.toBe(snapshotOutage);
    snapshotQuery.mockRestore();

    const operationSubject = `urn:dkg:share:${CG_ID}:${intent.shareOperationId}`;
    await store.deleteByPattern({
      graph: contextGraphSharedMemoryMetaUri(CG_ID),
      subject: operationSubject,
    });

    // r29 (🔴 3822354184 / 🔴 3822354192) — the deadline at the REAL mutation boundary, on the
    // CURRENT-version path. The previous row stopped inside the read-only normalizer, which cannot
    // mutate anything, so it could not see that the r28 guard sat inside the superseded branch
    // while `handleChainReconciledKC` on this path ran unguarded. An expired pass must not begin
    // lifecycle materialization while it still holds the claim lock.
    //
    // The abort is armed BEFORE the call, so the deadline is already reached by the time the reads
    // finish and the mutation would start. The spy is the observable: the finalization handler is
    // the mutating collaborator, and it must never be entered.
    // r29 (🔴 3822354184 / 🔴 3822354192) — the deadline at the REAL mutation boundary. The
    // previous row stopped inside the read-only normalizer, which cannot mutate anything, so it
    // could not see that the r28 guard sat inside the superseded branch while the current-version
    // materialization ran unguarded.
    //
    // The observable is the ERROR IDENTITY, not a spy on the finalization handler: that handler is
    // shared with the SWM host reconcile lane, which touches this same asset, so a call count
    // there answers a question about someone else's work (it counted 1 even when the guard was
    // correct). Error identity is specific by construction.
    //
    // The argument the row rests on: the abort is fired from inside a LATE read — the context
    // graph id lookup, which runs after the normalizer has finished all of its own deadline
    // checks. So the deadline cannot be reached by any guard before that point. If the call then
    // rejects with the recovery deadline error, the only guard that can have raised it is one
    // AFTER the reads, i.e. a mutation boundary. That is exactly what must exist.
    {
      const expired = new AbortController();
      const realCgId = agent.getContextGraphOnChainId.bind(agent);
      agent.getContextGraphOnChainId = (async (...args: unknown[]) => {
        const value = await realCgId(...(args as Parameters<typeof realCgId>));
        expired.abort();
        return value;
      }) as typeof agent.getContextGraphOnChainId;

      try {
        await expect(agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish({
          ...recoveryInput,
          signal: expired.signal,
        } as any)).rejects.toMatchObject({ name: 'RecoveryDeadlineReachedError' });
      } finally {
        agent.getContextGraphOnChainId = realCgId;
      }
    }

    // Confirmed publishes always remove their exact SWM operation metadata;
    // `clearSharedMemoryAfter=false` only preserves OTHER unpublished content.
    // Recovery must therefore accept the immutable seal envelope after strict
    // chain proof even when the operator did not request a family-wide clear.
    await agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish({
      ...recoveryInput,
      request: { ...recoveryInput.request, clearSharedMemoryAfter: false },
    } as any);
    const recoveredRfc64Confirmation = vi.spyOn(agent, 'observeRfc64ConfirmedVmV1')
      .mockResolvedValue(undefined);
    await agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish(recoveryInput as any);
    expect(recoveredRfc64Confirmation).toHaveBeenCalledTimes(1);
    expect(recoveredRfc64Confirmation).toHaveBeenCalledWith(expect.objectContaining({
      contextGraphId: CG_ID,
      assertionCoordinate: name,
      shareOperationId: intent.shareOperationId,
      assertionUri,
      publicationLabel: 'queued publish',
      seal: expect.objectContaining({
        kaUal: intent.kaUal,
        assertionVersion: intent.assertionVersion,
        authorAddress: intent.seal.authorAddress,
      }),
    }));
    recoveredRfc64Confirmation.mockRestore();
    // RFC-64 catalog retirement may independently clear this exact published
    // scope under a system operation while the recovery pass is running. Keep
    // this assertion scoped to the recovery lane so unrelated, valid cleanup
    // cannot make the row flaky.
    expect(recoveryCleanup.mock.calls.filter((call) => (
      call[3]?.operationName === 'publishFromSWM'
    ))).toHaveLength(0);

    // PR #2300 r1 (🟡 3809054841) — the record shape item 5 exists for: a persisted FAILED job
    // held on the recovery carrier alone (`recovery.txHashChecked`, NO `broadcast`). The REAL
    // finalizer must complete lifecycle materialization from `lookup.txHash`; a regression that
    // reads `job.broadcast.txHash` anywhere on this path throws on this input and fails the row.
    // PR #2300 r5 (3812275752) — reset the lifecycle to its PRE-recovery state first. Without
    // this the assertions below describe what the earlier invocation already produced, so a
    // carrier-only call that silently did nothing would still leave the row green.
    for (const predicate of [
      `${DKG}publishedUal`,
      `${DKG}vmCurrentAssertion`,
      `${DKG}assertionGraph`,
      `${DKG}memoryLayer`,
      `${DKG}state`,
    ]) {
      await store.deleteByPattern({ subject: lifecycleUri, predicate, graph: metaGraph });
    }
    await store.deleteByPattern({ subject: assertionUri, predicate: `${DKG}memoryLayer`, graph: metaGraph });
    for (const predicate of Object.values(ASSERTION_PUBLISH_RECEIPT_PREDICATES)) {
      await store.deleteByPattern({ subject: assertionUri, predicate, graph: metaGraph });
    }
    await store.insert([
      { subject: lifecycleUri, predicate: `${DKG}state`, object: '"promoted"', graph: metaGraph },
      { subject: lifecycleUri, predicate: `${DKG}memoryLayer`, object: `"${MemoryLayer.SharedWorkingMemory}"`, graph: metaGraph },
      { subject: assertionUri, predicate: `${DKG}memoryLayer`, object: `"${MemoryLayer.SharedWorkingMemory}"`, graph: metaGraph },
    ]);
    // The premise: the lifecycle really is un-published again, so anything asserted after the
    // carrier-only call is that call's own work.
    expect((await agent.assertion.history(CG_ID, name))?.status).not.toBe('vm-confirmed');

    await agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish({
      ...recoveryInput,
      job: {
        jobId: 'carrier-only-recovery-job',
        jobSlug: 'carrier-only-recovery-job',
        request: { jobType: 'knowledge-asset-vm-publish', knowledgeAssetVmPublish: recoveryRequest },
        status: 'failed',
        failure: {
          failedFromState: 'claimed',
          code: 'workspace_unavailable',
          retryable: true,
          resolution: 'reset_to_accepted',
          message: 'held on the recovery carrier alone',
          errorPayloadRef: 'urn:dkg:test:error:carrier-only',
          occurredAt: 3,
        },
        recovery: { action: 'reset_to_accepted', recoveredFromStatus: 'broadcast', txHashChecked: txHash },
        timestamps: { acceptedAt: 1, failedAt: 3, updatedAt: 3 },
        retries: { retryCount: 0, maxRetries: 10 },
        controlPlane: {},
      },
    } as any);
    expect((await agent.assertion.history(CG_ID, name))?.status).toBe('vm-confirmed');

    const history = await agent.assertion.history(CG_ID, name);
    expect(history?.state).toBe('published');
    expect(history?.memoryLayer).toBe(MemoryLayer.VerifiableMemory);
    expect(history?.status).toBe('vm-confirmed');
    expect(history?.vmCurrentAssertion).toBe(intent.sealMerkleRoot.slice(2));
    // GH#1966: recovery stamps the graph-local UAL the resolver returned, matching
    // what a normal named-KA publish records (not the contract/packed receipt form).
    expect(history?.publishedUal).toBe(intent.kaUal);
    expect(history?.assertionGraph).toBe(contextGraphLayerUri(
      CG_ID,
      MemoryLayer.VerifiableMemory,
      queuedScope.agentAddress,
      BigInt(queuedScope.kaNumber),
    ));
    expect(intent.accessPolicy).toBe('public');
    const recoveredAccessPolicy = await store.query(`ASK { GRAPH <${metaGraph}> {
      <${intent.kaUal}> <${DKG}accessPolicy> "public" .
    } }`);
    expect(recoveredAccessPolicy).toMatchObject({ type: 'boolean', value: true });

    const receipt = await store.query(`ASK { GRAPH <${metaGraph}> {
      <${assertionUri}> <${ASSERTION_PUBLISH_RECEIPT_PREDICATES.PUBLISHED_AT_TX}> "${txHash}" .
      <${assertionUri}> <${ASSERTION_PUBLISH_RECEIPT_PREDICATES.PUBLISHED_AT_BLOCK}> ?block .
    } }`);
    expect(receipt).toMatchObject({ type: 'boolean', value: true });
    await expect(agent.preflightQueuedKnowledgeAssetVmPublishExecution(intent)).resolves.toMatchObject({
      action: 'noop',
      reason: 'already-published',
    });

    // A later update must not invalidate recovery of the original confirmed
    // transaction, and replaying that recovery must not regress the VM pointer.
    await agent.assertion.pullFrom(CG_ID, name, 'vm', { onConflict: 'replace' });
    await agent.assertion.write(CG_ID, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"Recovered Async VM v2"' },
    ]);
    await agent.assertion.finalize(CG_ID, name);
    await agent.assertion.promote(CG_ID, name);
    const updateIntent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
    expect(updateIntent.sealMerkleRoot).not.toBe(intent.sealMerkleRoot);

    // The v1 chain transaction remains recoverable after an unpublished v2
    // advances the mutable workspace head. Recovery stamps its lost receipt
    // without regressing the current v2 SWM lifecycle back to published v1.
    for (const predicate of Object.values(ASSERTION_PUBLISH_RECEIPT_PREDICATES)) {
      await store.deleteByPattern({ subject: assertionUri, predicate, graph: metaGraph });
    }
    const beforeStagedRecovery = await agent.assertion.history(CG_ID, name);
    expect(beforeStagedRecovery?.state).toBe('promoted');
    expect(beforeStagedRecovery?.swmCurrentAssertion).toBe(updateIntent.sealMerkleRoot.slice(2));
    expect(beforeStagedRecovery?.vmCurrentAssertion).toBe(intent.sealMerkleRoot.slice(2));

    // Simulate a crash between the workspace-head delete and insert. The named
    // lifecycle has already advanced to v2, so v1 recovery must use that
    // independent signal and refuse to stamp the lifecycle backward.
    const sharedMetaGraph = contextGraphSharedMemoryMetaUri(CG_ID);
    const workspaceHeadSubject = `${intent.kaUal}#dkg-swm-head`;
    const workspaceHeadRows = await store.query(
      `CONSTRUCT { <${workspaceHeadSubject}> ?p ?o } WHERE { GRAPH <${sharedMetaGraph}> {
        <${workspaceHeadSubject}> ?p ?o
      } }`,
    );
    if (workspaceHeadRows.type !== 'quads' || workspaceHeadRows.quads.length === 0) {
      throw new Error('expected staged v2 workspace head');
    }
    await store.deleteByPattern({ graph: sharedMetaGraph, subject: workspaceHeadSubject });

    await agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish(recoveryInput as any);

    const afterStagedRecovery = await agent.assertion.history(CG_ID, name);
    expect(afterStagedRecovery?.state).toBe('promoted');
    expect(afterStagedRecovery?.swmCurrentAssertion).toBe(updateIntent.sealMerkleRoot.slice(2));
    expect(afterStagedRecovery?.vmCurrentAssertion).toBe(intent.sealMerkleRoot.slice(2));
    const recoveredStagedReceipt = await store.query(`ASK { GRAPH <${metaGraph}> {
      <${assertionUri}> <${ASSERTION_PUBLISH_RECEIPT_PREDICATES.PUBLISHED_AT_TX}> "${txHash}" .
      <${assertionUri}> <${ASSERTION_PUBLISH_RECEIPT_PREDICATES.PUBLISHED_AT_BLOCK}> ?block .
    } }`);
    expect(recoveredStagedReceipt).toMatchObject({ type: 'boolean', value: true });

    await store.insert(workspaceHeadRows.quads);

    const updated = await agent.publishFromFinalizedAssertion(CG_ID, name);
    expect(updated.status).toBe('confirmed');

    const actualContextGraphId = BigInt((await agent.getContextGraphOnChainId(CG_ID))!);
    const contextGraphBinding = vi.spyOn((agent as any).chain, 'getKAContextGraphId')
      .mockResolvedValueOnce(actualContextGraphId + 1n);
    await expect(
      agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish(recoveryInput as any),
    ).rejects.toMatchObject({ code: 'KA_VM_RECOVERY_INCONSISTENT' });
    contextGraphBinding.mockRestore();

    const currentFinalizer = agent.getOrCreateFinalizationHandler();
    const supersededReconcile = vi.spyOn(currentFinalizer, 'handleChainReconciledKC');
    const supersededRfc64Confirmation = vi.spyOn(agent, 'observeRfc64ConfirmedVmV1')
      .mockResolvedValue(undefined);
    await agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish(recoveryInput as any);
    expect(supersededReconcile).not.toHaveBeenCalled();
    expect(supersededRfc64Confirmation).toHaveBeenCalledOnce();
    expect(supersededRfc64Confirmation).toHaveBeenCalledWith(expect.objectContaining({
      contextGraphId: CG_ID,
      assertionCoordinate: name,
      seal: expect.objectContaining({ assertionVersion: intent.assertionVersion }),
    }));
    supersededRfc64Confirmation.mockRestore();
    supersededReconcile.mockRestore();
    const afterSupersededRecovery = await agent.assertion.history(CG_ID, name);
    expect(afterSupersededRecovery?.vmCurrentAssertion).toBe(updateIntent.sealMerkleRoot.slice(2));
  }, 90_000);

  it('marks a confirmed publish as published after the store refused that as busy', async () => {
    const agent = await createAgent('BusyRecordStampBot');
    await registerGraph(agent, 'Busy record stamp E2E');
    const name = 'busy-record-stamp';
    const root = `${ENTITY_BASE}:${name}`;
    await writeDraft(agent, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"v1"' },
    ]);
    await shareReady(agent, name);
    const busy = new StoreSchedulerBusyError('queue_wait_timeout', 'normal', 'agent.publish.namedKaVmLifecycle');
    const stamp = vi.spyOn(agent as any, 'publishedNamedKaVmLifecycleWriter')
      .mockRejectedValueOnce(busy)
      .mockRejectedValueOnce(busy);

    const published = await agent.publishFromFinalizedAssertion(CG_ID, name);

    expect(published.status).toBe('confirmed');
    await expect(agent.assertion.history(CG_ID, name)).resolves.toMatchObject({
      state: 'published',
      memoryLayer: MemoryLayer.VerifiableMemory,
      publishedUal: published.ual,
    });
    expect(stamp).toHaveBeenCalledTimes(3);

    // The next version needs that record: it is published as an update of the same asset. Its own
    // record is refused once too, and must then name the new version and the one it revises.
    const v1 = bareRoot(published);
    const v2 = await sealNextVersion(agent, name, root, 'v2');
    await shareReady(agent, name);
    stamp.mockRejectedValueOnce(busy);
    await expect(agent.publishFromFinalizedAssertion(CG_ID, name)).resolves.toMatchObject({
      status: 'confirmed', ual: published.ual,
    });
    expect(stamp).toHaveBeenCalledTimes(5);
    await expect(agent.assertion.history(CG_ID, name)).resolves.toMatchObject({
      state: 'published', memoryLayer: MemoryLayer.VerifiableMemory, vmCurrentAssertion: v2,
    });
    const lifecycle = assertionLifecycleUri(CG_ID, agent.defaultAgentAddress!, name);
    expect(await (agent as any).store.query(`ASK { GRAPH <${contextGraphMetaUri(CG_ID)}> {
      <${lifecycle}> <http://www.w3.org/ns/prov#wasRevisionOf> <${lifecycle}#assertion-${v1}> .
      <${lifecycle}#assertion-${v1}> <http://dkg.io/ontology/vmCurrentAssertion> "${v1}" .
    } }`)).toMatchObject({ value: true });
  }, 60_000);

  // Until a confirmed publish is recorded, the node refuses to reopen the asset and asks for the share to be run again.
  // If the store kept the shared copy too, that works, and a late record would then remove the pointer of the version
  // that the other caller sealed.
  it.each([
    { copy: 'gone', copyLeft: false },
    { copy: 'left', copyLeft: true },
  ])('holds another caller back until the refused record is written (shared copy $copy)', async ({ copy, copyLeft }) => {
    const agent = await createAgent(`BusyRecordStampReopenBot-${copy}`);
    await registerGraph(agent, 'Busy record stamp reopen E2E');
    const name = `busy-record-stamp-reopen-${copy}`;
    const root = `${ENTITY_BASE}:${name}`;
    await writeDraft(agent, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"v1"' },
    ]);
    await shareReady(agent, name);
    await agent.publishFromFinalizedAssertion(CG_ID, name);
    const v2 = await sealNextVersion(agent, name, root, 'v2');
    await shareReady(agent, name);
    const busy = new StoreSchedulerBusyError('queue_wait_timeout', 'normal', 'agent.publish.namedKaVmLifecycle');
    if (copyLeft) vi.spyOn((agent as any).publisher, 'clearPublishedKnowledgeAssetSwm').mockRejectedValueOnce(busy);

    // The store refuses the record of v2 once, and another caller seals and shares v3 right then. The second
    // attempt gives that caller time to finish first, which it can only do if nothing holds it back.
    const writeRecord = (agent as any).publishedNamedKaVmLifecycleWriter;
    const shareNextVersion = async () => {
      if (copyLeft) await agent.assertion.promote(CG_ID, name);
      const sealed = await sealNextVersion(agent, name, root, 'v3');
      await shareReady(agent, name);
      return sealed;
    };
    let nextVersion: Promise<string> | undefined;
    vi.spyOn(agent as any, 'publishedNamedKaVmLifecycleWriter')
      .mockImplementationOnce(async () => {
        nextVersion = shareNextVersion();
        throw busy;
      })
      .mockImplementationOnce(async input => {
        await Promise.race([nextVersion, sleep(2_000)]);
        await writeRecord(input);
      });

    await expect(agent.publishFromFinalizedAssertion(CG_ID, name)).resolves.toMatchObject({ status: 'confirmed' });
    const v3 = await nextVersion;
    await expect(agent.assertion.history(CG_ID, name)).resolves.toMatchObject({
      state: 'promoted', vmCurrentAssertion: v2, wmCurrentAssertion: v3, swmCurrentAssertion: v3,
    });
    await expect(agent.publishFromFinalizedAssertion(CG_ID, name)).resolves.toMatchObject({ status: 'confirmed' });
    await expect(agent.assertion.history(CG_ID, name)).resolves.toMatchObject({
      state: 'published', vmCurrentAssertion: v3,
    });
  }, 60_000);
});
