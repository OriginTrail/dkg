import { withCatalogVmRead } from '../src/internal/catalog-vm-read.js';
import { GraphManager, OxigraphStore, PrivateContentStore } from '@origintrail-official/dkg-storage';
import { HARDHAT_KEYS } from '../../chain/test/evm-test-context.js';
import { computeFlatKCRootV10, swmKaWriteLockKey, withKeyedLocks, withMaterializationLock } from '@origintrail-official/dkg-publisher';
import { AUTHOR_SCHEME_VERSION_V1, buildUpdateAuthorAttestationTypedData, createGraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';
import { describe, it, expect, vi } from 'vitest';
import { applyPublishedNamedKaVmLifecycle, type PublishedNamedKaVmLifecycleInput } from '../src/named-ka-vm-lifecycle.js';
import { recoverQueuedPredecessors, rememberQueuedPredecessor } from '../src/internal/staged-update-retirement.js';
import { recipientCleanupFor } from '../src/internal/recipient-cleanup.js';
import { buildKnowledgeAssetUal } from '@origintrail-official/dkg-chain';
import { ethers } from 'ethers';
import { TripleStoreAsyncLiftPublisher } from '@origintrail-official/dkg-publisher';
import {
  assertionLifecycleUri, contextGraphAssertionUri, contextGraphPrivateUri,
  contextGraphMetaUri,
  contextGraphLayerUri,
  createOperationContext,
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

async function replayConfirmed(
  agent: Awaited<ReturnType<typeof createAgent>>,
  intent: Parameters<typeof processIntent>[1],
  processed: Awaited<ReturnType<typeof processIntent>>['processed'],
) {
  if (processed?.status !== 'finalized' || !processed.broadcast || !processed.inclusion
    || processed.finalization.mode === 'local' || !processed.finalization.txHash) throw new Error('Missing publish proof');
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
      jobId: 'queued-recovery-job',
      jobSlug: 'queued-recovery-job',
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
}

describe('rootless graph-scoped KA lifecycle', () => {
  it.each(['draft', 'consumed'])('reconciles inherited SWM during current-confirmation recovery (%s)', async mode => {
    const agent = await createAgent('CurrentConfirmationInheritanceBot');
    await registerGraph(agent, 'Current confirmation SWM inheritance');
    const name = 'current-inheritance';
    const quad = { subject: `${ENTITY_BASE}:current`, predicate: 'http://schema.org/name', object: '"v1"' };
    await writeDraft(agent, name, [quad]);
    await shareReady(agent, name);
    const queue = new TripleStoreAsyncLiftPublisher(agent.store, {
      knowledgeAssetVmPublishHandler: {
        execute: ({ request, publishOptions }) => agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions),
      },
    });
    const first = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
    expect((await processIntent(queue, first)).processed?.status).toBe('finalized');
    await agent.assertion.pullFrom(CG_ID, name, 'vm', { onConflict: 'replace' });
    await agent.assertion.write(CG_ID, name, [{ ...quad, object: '"v2"' }]);
    await shareReady(agent, name);
    const second = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
    const skip = vi.spyOn(agent.publisher, 'stampQueuedPublication').mockResolvedValueOnce(undefined);
    const { processed } = await processIntent(queue, second);
    expect(skip).toHaveBeenCalledOnce();
    skip.mockRestore();
    // Model the crash snapshot directly. A public pull refuses an incomplete
    // lifecycle until the named confirmation has been repaired.
    const owner = second.agentAddress ?? agent.defaultAgentAddress ?? agent.peerId;
    const row = { graph: contextGraphMetaUri(CG_ID), subject: assertionLifecycleUri(CG_ID, owner, name) };
    const draft = 'cb'.repeat(32);
    const pred = 'http://dkg.io/ontology/';
    if (mode === 'consumed') {
      // The named share was committed, but gossip never stamped its SWM pointer.
      await agent.store.deleteByPattern({ ...row, predicate: pred + 'swmCurrentAssertion' });
      expect(await agent.assertion.history(CG_ID, name)).toMatchObject({
        memoryLayer: MemoryLayer.SharedWorkingMemory, currentShareOperationId: second.shareOperationId,
        wmCurrentAssertion: second.sealMerkleRoot.slice(2), swmCurrentAssertion: first.sealMerkleRoot.slice(2),
      });
      await replayConfirmed(agent, second, processed);
      const current = second.sealMerkleRoot.slice(2);
      expect(await agent.assertion.history(CG_ID, name)).toMatchObject({
        memoryLayer: MemoryLayer.VerifiableMemory, wmCurrentAssertion: current, swmCurrentAssertion: current,
        vmCurrentAssertion: current,
      });
      return;
    }
    for (const key of ['wmCurrentAssertion', 'swmCurrentAssertion', 'memoryLayer']) {
      await agent.store.deleteByPattern({ ...row, predicate: pred + key });
    }
    await agent.store.insert([
      { ...row, predicate: pred + 'wmCurrentAssertion', object: JSON.stringify(draft) },
      { ...row, predicate: pred + 'memoryLayer', object: '"WM"' },
    ]);
    expect((await agent.assertion.history(CG_ID, name)).swmCurrentAssertion).toBe(first.sealMerkleRoot.slice(2));
    await replayConfirmed(agent, second, processed);
    expect(await agent.assertion.history(CG_ID, name)).toMatchObject({
      wmCurrentAssertion: draft, swmCurrentAssertion: first.sealMerkleRoot.slice(2),
      vmCurrentAssertion: second.sealMerkleRoot.slice(2), memoryLayer: MemoryLayer.WorkingMemory,
    });
  });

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
    // Park catalog placement after VM confirmation, before the live executor stamps the name.
    let release!: () => void;
    const signing = new Promise<void>(resolve => { release = resolve; });
    let catalog: Promise<void> | undefined;
    const stamp = agent.publisher.stampQueuedPublication.bind(agent.publisher);
    const spy = vi.spyOn(agent.publisher, 'stampQueuedPublication').mockImplementationOnce((...args) => {
      catalog = withCatalogVmRead(agent.store, contextGraphMetaUri(CG_ID), intent.kaUal!, () => signing);
      return stamp(...args);
    });
    const job = processIntent(asyncPublisher, intent);
    let settled = false;
    try {
      await vi.waitFor(() => expect(spy).toHaveBeenCalledOnce(), { timeout: 10_000 });
      const completed = job.then(() => { settled = true; });
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 3_000 });
      await completed;
      expect((await agent.assertion.history(CG_ID, publishedName)).state).toBe('published');
    } finally {
      release();
      await Promise.all([catalog, job]);
      spy.mockRestore();
    }
    const { processed } = await job;
    expect(processed?.status).toBe('finalized');

    await expectSharedNames(agent, publishedRoot, 0);

    await expectSharedNames(agent, retainedRoot, 1);
  }, 60_000);

  it.each(['confirmed', 'rejected', 'retry', 'pending gossip', 'confirmed during pending gossip'])('keeps the live named root when a direct update overtakes synchronous confirmation (%s)', async mode => {
    const agent = await createAgent('DirectOvertake');
    await registerGraph(agent, 'Overtaken creation');
    const name = 'direct-after-initial';
    const quad = { subject: `${ENTITY_BASE}:direct`, predicate: 'http://schema.org/name', object: '"initial"' };
    await writeDraft(agent, name, [quad]);
    let release!: () => void, entered!: () => void;
    const gossip = new Promise<void>(resolve => { release = resolve; });
    const blocked = new Promise<void>(resolve => { entered = resolve; });
    const confirmed = mode.startsWith('confirmed');
    const delayed = mode.endsWith('pending gossip');
    if (delayed) {
      vi.spyOn(agent as any, 'publishWorkspaceGossip').mockImplementationOnce(async () => { entered(); await gossip; });
    }
    const promotion = shareReady(agent, name);
    try {
      if (delayed) {
        await Promise.race([blocked, promotion.then(() => { throw Error('missing gossip'); })]);
      } else await promotion;
      const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
      const payload = [{ ...quad, object: '"direct"', graph: '' }];
      const expectedNewMerkleRoot = computeFlatKCRootV10(payload, []);
      const liveRoot = ethers.hexlify(expectedNewMerkleRoot).slice(2);
      const scope = createGraphKnowledgeAssetScope(intent.kaUal!, 1);
      const kaId = (BigInt(scope.agentAddress) << 96n) | BigInt(scope.kaNumber);
      const signer = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
      const chain = (agent as any).chain;
      const typed = buildUpdateAuthorAttestationTypedData({
        chainId: await chain.getEvmChainId(), kav10Address: await chain.getKnowledgeAssetsLifecycleAddress(),
        kaId, newMerkleRoot: expectedNewMerkleRoot, authorAddress: signer.address, schemeVersion: AUTHOR_SCHEME_VERSION_V1,
      });
      const sig = ethers.Signature.from(await signer.signTypedData(typed.domain, typed.types, typed.message));
      const attempt = () => agent.update(kaId, CG_ID, payload, undefined, {
        precomputedUpdateAttestation: {
          expectedNewMerkleRoot, authorAddress: signer.address, schemeVersion: AUTHOR_SCHEME_VERSION_V1,
          signature: { r: ethers.getBytes(sig.r), vs: ethers.getBytes(sig.yParityAndS) },
        },
      });

      const stamp = agent.publisher.stampQueuedPublication.bind(agent.publisher);
      const barrier = vi.spyOn(agent.publisher, 'stampQueuedPublication').mockImplementationOnce(async (...args) => {
        if (confirmed) expect((await attempt()).status).toBe('confirmed');
        else {
          vi.spyOn(agent.publisher, 'updateKnowledgeAssetFromStagedSharedWorkingMemoryV1')
            .mockRejectedValueOnce(new Error('direct update rejected before broadcast'));
          await expect(attempt()).rejects.toThrow('direct update rejected before broadcast');
        }
        return stamp(...args);
      });
      const first = await agent.publishFromFinalizedAssertion(CG_ID, name);
      expect(first.status).toBe('confirmed');
      expect(barrier).toHaveBeenCalledOnce();
      await expect(barrier.mock.results[0]!.value).resolves.toBeUndefined();
      if (confirmed && delayed) {
        expect((await agent.assertion.history(CG_ID, name)).memoryLayer).toBe(MemoryLayer.VerifiableMemory);
        expect(await agent.publisher.hasSwmShareComplete(CG_ID, name, agent.defaultAgentAddress ?? agent.peerId)).toBe(false);
        release();
        await promotion;
      }
      if (!confirmed) {
        expect((await agent.assertion.history(CG_ID, name)).vmCurrentAssertion).toBe(ethers.hexlify(first.seal.merkleRoot).slice(2));
        expect(await agent.store.query('ASK { GRAPH <urn:dkg:publisher:pending-retirement> { ?s ?p ?o } }')).toMatchObject({ value: true });
        if (mode !== 'retry') {
          await agent.assertion.pullFrom(CG_ID, name, 'vm', { onConflict: 'replace' });
          expect((await agent.assertion.history(CG_ID, name)).memoryLayer).toBe(MemoryLayer.WorkingMemory);
          return;
        }
        expect((await attempt()).status).toBe('confirmed');
      }
      expect(await agent.assertion.history(CG_ID, name)).toMatchObject({
        memoryLayer: MemoryLayer.VerifiableMemory, publishedUal: intent.kaUal,
        vmCurrentAssertion: liveRoot, wmCurrentAssertion: liveRoot, swmCurrentAssertion: liveRoot,
      });
      expect(await agent.publisher.hasSwmShareComplete(CG_ID, name, agent.defaultAgentAddress ?? agent.peerId)).toBe(false);
    } finally { release(); await promotion; }
  });

  it.each(['initial', 'alternate-private', 'settled-update', 'alternate-live', 'update', 'policy-only', 'restore', 'replay', 'missing-layer', 'partial', 'signature', 'staged', 'restart', 'restart-torn', 'restart-ack', 'restart-drained', 'restart-ambiguous', 'archive-failure', 'rejected', 'early-rejection', 'settled', 'settled-missing', 'draft-recovery', 'draft-recovery-ordered', 'lagging', 'lagging-draft', 'duplicate'])('publishes the next named update after direct confirmation overtakes %s', async mode => {
    const agent = await createAgent('DirectOvertake');
    await registerGraph(agent, 'Overtaken creation');
    const name = 'direct-after-initial';
    const quad = { subject: `${ENTITY_BASE}:direct`, predicate: 'http://schema.org/name', object: '"initial"' };
    await writeDraft(agent, name, [quad]);
    if (mode === 'alternate-private') {
      await agent.publisher.assertionWritePrivate(CG_ID, name, agent.defaultAgentAddress ?? agent.peerId,
        [{ ...quad, object: '"original secret"', graph: '' }]);
    }
    await shareReady(agent, name);
    let intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
    const queue = new TripleStoreAsyncLiftPublisher(agent.store, {
      resolvedSliceOverrides: mode === 'restart' || mode.startsWith('alternate-') ? { targetMetaGraphUri: 'urn:test:alternate-create' } : undefined,
      knowledgeAssetVmPublishHandler: {
        execute: ({ request, publishOptions }) => agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions),
      },
    });
    const lagging = mode === 'lagging' || mode === 'lagging-draft';
    const isUpdate = mode === 'missing-layer' || mode === 'settled-update' || mode === 'policy-only' || mode === 'update' || mode === 'restore' || mode.startsWith('draft-recovery');
    const initialRoot = intent.sealMerkleRoot.replace(/^0x/, '');
    if (isUpdate) {
      expect((await processIntent(queue, intent)).processed?.status).toBe('finalized');
      await agent.assertion.pullFrom(CG_ID, name, 'vm', { onConflict: 'replace' });
      await agent.assertion.write(CG_ID, name, [{ ...quad, object: mode === 'policy-only' ? quad.object : '"queued"' }]);
      await agent.assertion.finalize(CG_ID, name);
      if (mode === 'policy-only') {
        expect((await agent.assertion.promote(CG_ID, name, { accessPolicy: 'public' })).publishReady).toBe(true);
      } else await shareReady(agent, name);
      intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
      expect(intent.assertionVersion).toBe('2');
      expect(intent.vmCurrentAssertion?.replace(/^0x/, '')).toBe(initialRoot);
    }
    const cleanup = recipientCleanupFor(agent);
    const clear = cleanup.clear.bind(cleanup);
    let release: (() => void) | undefined;
    const delay = vi.spyOn(cleanup, 'clear').mockImplementationOnce(async run => {
      await new Promise<void>(resolve => { release = resolve; });
      return clear(run);
    });
    const owner = intent.agentAddress ?? agent.defaultAgentAddress ?? agent.peerId;
    const subject = contextGraphAssertionUri(CG_ID, owner, name);
    const hasSeal = (graph: string, uri: string) => agent.store.query(
      `ASK { GRAPH <${graph}> { <${uri}> <http://dkg.io/ontology/assertionMerkleRoot> ?v } }`);
    let interrupted = false;
    const remove = agent.store.delete.bind(agent.store);
    const replay = mode === 'replay' || mode === 'partial' || mode === 'signature';
    const missingLayer = mode === 'missing-layer';
    const tornRestart = mode === 'restart-torn';
    const lostAck = mode === 'restart-drained' || mode === 'restart-ack' || mode === 'restart-ambiguous';
    const interrupt = lostAck ? vi.spyOn(agent.store, 'delete').mockImplementation(async rows => {
      if (rows.some(row => row.graph === 'urn:dkg:publisher:pending-retirement')) {
        interrupted = true;
        throw new Error('interrupted before acknowledging completed retirement');
      }
      return remove(rows);
    }) : replay || tornRestart ? vi.spyOn(agent.store, 'delete').mockImplementation(async rows => {
      if (!interrupted && rows.some(row => row.subject === subject && row.predicate.endsWith('assertionVersion'))) {
        interrupted = true;
        if (mode === 'partial') await remove(rows.filter(row => row.predicate.endsWith('assertionVersion')));
        if (mode === 'signature' || tornRestart) {
          // Delete exactly one field. The archived copy still has the entire signed record.
          const fragment = rows.filter(row => row.predicate.endsWith('authorAttestationR'));
          expect(fragment).toHaveLength(1);
          await remove(fragment);
        }
        throw new Error('interrupted seal retirement');
      }
      return remove(rows);
    }) : undefined;
    const skipStamp = mode.startsWith('draft-recovery') || mode === 'settled-missing' || mode === 'settled-update';
    const unstamped = skipStamp
      ? vi.spyOn(agent.publisher, 'stampQueuedPublication').mockResolvedValueOnce(undefined) : undefined;
    const originalInsert = agent.store.insert.bind(agent.store);
    const layerFault = missingLayer ? vi.spyOn(agent.store, 'insert').mockImplementation(async (rows, ...args) => {
      if (!interrupted && rows.some(row => row.subject === assertionLifecycleUri(CG_ID, owner, name)
        && row.predicate === 'http://dkg.io/ontology/memoryLayer' && row.object === JSON.stringify(MemoryLayer.VerifiableMemory))) {
        interrupted = true;
        throw new Error('stopped after deleting the previous layer');
      }
      return originalInsert(rows, ...args);
    }) : undefined;
    if (missingLayer) (agent as any).publishedNamedKaVmLifecycleWriter = (input: PublishedNamedKaVmLifecycleInput) =>
      applyPublishedNamedKaVmLifecycle(agent.store, input);
    const pending = processIntent(queue, intent);
    const payload = [{ ...quad, object: mode === 'restore' ? quad.object : '"direct"', graph: '' }];
    const expectedNewMerkleRoot = computeFlatKCRootV10(payload, []);
    const liveRoot = ethers.hexlify(expectedNewMerkleRoot).slice(2);
    const sendUpdate = agent.publisher.updateKnowledgeAssetFromStagedSharedWorkingMemoryV1.bind(agent.publisher);
    const rejected = mode === 'rejected' || mode === 'early-rejection';
    const recoverPending = () => recoverQueuedPredecessors({
      store: agent.store, publisher: agent.publisher, write: (value) => applyPublishedNamedKaVmLifecycle(agent.store, value),
      warn: message => { throw new Error(message); },
    });
    const marker = () => agent.store.query('ASK { GRAPH <urn:dkg:publisher:pending-retirement> { ?s ?p ?o } }');
    const deferred = mode === 'staged' || mode.startsWith('restart') || mode === 'archive-failure';
    const archive = agent.store.insert.bind(agent.store);
    let failedArchive = false;
    const rejectArchive = mode === 'archive-failure' || mode === 'restart' ? vi.spyOn(agent.store, 'insert').mockImplementation(async (rows, ...args) => {
      if (rows.some(row => row.subject === subject + '/_recovery_seal')) {
        failedArchive = true;
        throw new Error('failed archive write');
      }
      return archive(rows, ...args);
    }) : undefined;
    const staged = deferred || rejected
      ? vi.spyOn(agent.publisher, 'updateKnowledgeAssetFromStagedSharedWorkingMemoryV1')
        .mockImplementationOnce(async (...args) => {
          if (mode === 'early-rejection') throw new Error('direct update rejected before broadcast');
          // The graph is already staged. Let the older queue job finish before confirmation.
          release?.();
          expect((await pending).processed?.status).toBe('finalized');
          if (mode === 'restart') {
            await recoverPending();
            expect(await marker()).toMatchObject({ value: true });
          }
          if (mode === 'rejected') throw new Error('direct update rejected before broadcast');
          return sendUpdate(...args);
        })
      : undefined;
    try {
      await vi.waitFor(() => expect(release).toBeDefined(), { timeout: 15000 });
      if (mode === 'alternate-private') {
        const store = new PrivateContentStore(agent.store, new GraphManager(agent.store));
        const v1 = () => store.getKnowledgeAssetPrivateTriples(CG_ID, createGraphKnowledgeAssetScope(intent.kaUal!, 1));
        const old = await v1();
        expect(old.map(q => q.object)).toContain('"original secret"');
        await agent.assertion.pullFrom(CG_ID, name, 'swm', { onConflict: 'replace' });
        await agent.publisher.assertionWritePrivate(CG_ID, name, owner, [{ ...quad, object: '"new secret"', graph: '' }]);
        await expect(agent.assertion.finalize(CG_ID, name)).rejects.toMatchObject({ code: 'KA_VM_CONFIRMATION_PENDING' });
        expect(await v1()).toEqual(old);
        return;
      }
      if (mode === 'restart' || mode === 'alternate-live') {
        // A direct update requires local materialization. Simulate sync of
        // v1 into canonical VM while its queued create still targets the
        // alternate graph. Only canonical VM will receive v2.
        const confirmed = await agent.store.query(
          `CONSTRUCT { <${intent.kaUal}> ?p ?o } WHERE { GRAPH <urn:test:alternate-create> { <${intent.kaUal}> ?p ?o } }`);
        if (confirmed.type !== 'quads' || !confirmed.quads.length) throw new Error('Expected alternate v1');
        await agent.store.insert(confirmed.quads.map(row => ({ ...row, graph: contextGraphMetaUri(CG_ID) })));
      }
      if (mode === 'policy-only') {
        expect(intent.sealMerkleRoot.replace(/^0x/, '')).toBe(initialRoot);
        for (const pointer of ['wmCurrentAssertion', 'swmCurrentAssertion']) {
          await agent.store.deleteByPattern({ graph: contextGraphMetaUri(CG_ID),
            subject: assertionLifecycleUri(CG_ID, owner, name), predicate: 'http://dkg.io/ontology/' + pointer });
        }
      }
      if (mode === 'settled' || skipStamp || lagging) {
        // In the second case the draft opens during the paused confirmation,
        // then the queued tail stops before writing its named VM pointer.
        if (mode === 'settled' || lagging) {
          release?.();
          expect((await pending).processed?.status).toBe('finalized');
        }
        await agent.assertion.pullFrom(CG_ID, name, 'vm', { onConflict: 'replace' });
        await agent.assertion.write(CG_ID, name, [{ ...quad, object: '"edited before direct update"' }]);
        if (skipStamp) {
          release?.();
          expect((await pending).processed?.status).toBe('finalized');
          unstamped?.mockRestore();
        }
      }
      if (mode === 'duplicate') {
        // Stop at entry to the create path. No second transaction is sent.
        const create = vi.spyOn(agent, 'publishFromSharedMemory').mockRejectedValueOnce(new Error('entered create path'));
        try {
          const pendingConfirmation = { code: 'KA_VM_CONFIRMATION_PENDING', retryable: true };
          await expect(agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name)).rejects.toMatchObject(pendingConfirmation);
          await expect(agent.publishFromFinalizedAssertion(CG_ID, name)).rejects.toMatchObject(pendingConfirmation);
          const graph = contextGraphMetaUri(CG_ID);
          // An independent worker with its own queue and the same VM.
          const worker = new TripleStoreAsyncLiftPublisher(agent.store, {
            graphUri: 'urn:test:duplicate-publication-jobs',
            knowledgeAssetVmPublishHandler: {
              preflight: ({ request, targetMetaGraphUri }) =>
                agent.preflightQueuedKnowledgeAssetVmPublishExecution(request, { targetMetaGraphUri }),
              execute: ({ request, publishOptions }) => agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions),
            },
          });
          const jobId = await worker.enqueueKnowledgeAssetVmPublish(intent);
          expect(await worker.processNext('wallet-2')).toMatchObject({ jobId, status: 'failed' });
          const failed = await worker.getStatus(jobId);
          expect(failed?.failure).toMatchObject({ code: 'workspace_unavailable', retryable: true });
          expect(failed?.broadcast).toBeUndefined();
          const targetMetaGraphUri = 'urn:test:queued-confirmation';
          const rows = await agent.store.query(
            `CONSTRUCT { <${intent.kaUal}> ?p ?o } WHERE { GRAPH <${graph}> { <${intent.kaUal}> ?p ?o } }`);
          if (rows.type !== 'quads' || !rows.quads.length) throw new Error('missing confirmation');
          // Only the worker sees the target graph. Its guard must check both locations.
          await agent.store.insert(rows.quads.map(row => ({ ...row, graph: targetMetaGraphUri })));
          await agent.store.deleteByPattern({ graph, subject: intent.kaUal! });
          try {
            await expect(agent.publishQueuedKnowledgeAssetVmPublish(intent, {
              quads: [{ ...quad, graph: '' }], publisherPeerId: 'queued-duplicate', targetMetaGraphUri,
            })).rejects.toMatchObject(pendingConfirmation);
          } finally {
            await agent.store.insert(rows.quads.map(row => ({ ...row, graph })));
            await agent.store.deleteByPattern({ graph: targetMetaGraphUri });
          }
          expect(create).not.toHaveBeenCalled();
          release?.();
          expect((await pending).processed?.status).toBe('finalized');
          expect(await worker.retryDetailed()).toMatchObject({ retried: 1 });
          expect(await worker.processNext('wallet-2')).toMatchObject({ jobId, status: 'finalized', finalization: { mode: 'noop' } });
          expect((await worker.getStatus(jobId))?.broadcast).toBeUndefined();
          expect(create).not.toHaveBeenCalled();
        } finally {
          create.mockRestore();
        }
        return;
      }
      const scope = createGraphKnowledgeAssetScope(intent.kaUal!, 1);
      const kaId = (BigInt(scope.agentAddress) << 96n) | BigInt(scope.kaNumber);
      const signer = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
      const chain = (agent as any).chain;
      const typed = buildUpdateAuthorAttestationTypedData({
        chainId: await chain.getEvmChainId(), kav10Address: await chain.getKnowledgeAssetsLifecycleAddress(),
        kaId, newMerkleRoot: expectedNewMerkleRoot, authorAddress: signer.address, schemeVersion: AUTHOR_SCHEME_VERSION_V1,
      });
      const sig = ethers.Signature.from(await signer.signTypedData(typed.domain, typed.types, typed.message));
      const attempt = () => agent.update(kaId, CG_ID, payload, undefined, {
        precomputedUpdateAttestation: {
          expectedNewMerkleRoot, authorAddress: signer.address, schemeVersion: AUTHOR_SCHEME_VERSION_V1,
          signature: { r: ethers.getBytes(sig.r), vs: ethers.getBytes(sig.yParityAndS) },
        },
      });
      if (mode.startsWith('settled')) {
        // Confirm v2 after v1 reconciliation, before its final lifecycle check.
        const receipt = agent._writeQueuedKnowledgeAssetVmPublishReceipt.bind(agent);
        const barrier = vi.spyOn(agent, '_writeQueuedKnowledgeAssetVmPublishReceipt').mockImplementationOnce(async (...args) => {
          await receipt(...args);
          expect((await attempt()).status).toBe('confirmed');
        });
        const stamp = vi.spyOn(agent, '_stampQueuedKnowledgeAssetVmPublishedLifecycle');
        try {
          const recovery = replayConfirmed(agent, intent, (await pending).processed);
          // A stale pointer needs the same superseded replay as a missing one.
          await expect(recovery).rejects.toThrow('newer confirmation');
          expect(barrier).toHaveBeenCalledOnce();
          expect(stamp).not.toHaveBeenCalled();
        } finally {
          barrier.mockRestore();
          stamp.mockRestore();
        }
      }
      const updateAttempt = mode.startsWith('settled') ? undefined : attempt();
      if (rejected) {
        await expect(updateAttempt).rejects.toThrow('direct update rejected before broadcast');
        release?.();
        expect((await pending).processed?.status).toBe('finalized');
        expect((await agent.assertion.history(CG_ID, name)).vmCurrentAssertion).toBe(initialRoot);
        expect(await hasSeal(contextGraphMetaUri(CG_ID), subject)).toMatchObject({ value: true });
        expect(await agent.publisher.hasSwmShareComplete(CG_ID, name, owner)).toBe(true);
        expect((await attempt()).status).toBe('confirmed');
        expect.soft((await agent.assertion.history(CG_ID, name)).vmCurrentAssertion).toBe(liveRoot);
        expect.soft(await hasSeal(contextGraphMetaUri(CG_ID), subject)).toMatchObject({ value: false });
        expect(await agent.publisher.hasSwmShareComplete(CG_ID, name, owner)).toBe(false);
        return;
      }
      if (updateAttempt) expect((await updateAttempt).status).toBe('confirmed');
      if (staged) expect(staged).toHaveBeenCalledOnce();
    } finally {
      rejectArchive?.mockRestore();
      staged?.mockRestore();
      delay.mockRestore();
      release?.();
      await pending;
    }
    layerFault?.mockRestore();
    interrupt?.mockRestore();
    const { processed } = await pending;
    if (mode === 'settled' || skipStamp || lagging) {
      if (mode === 'settled' || skipStamp) {
        const lifecycle = assertionLifecycleUri(CG_ID, owner, name);
        if (isUpdate) {
          for (const pointer of ['wmCurrentAssertion', 'swmCurrentAssertion']) {
            await agent.store.deleteByPattern({ graph: contextGraphMetaUri(CG_ID), subject: lifecycle,
              predicate: 'http://dkg.io/ontology/' + pointer });
          }
          if (mode === 'draft-recovery') {
            await agent.store.insert([{ graph: contextGraphMetaUri(CG_ID), subject: lifecycle,
              predicate: 'http://dkg.io/ontology/wmCurrentAssertion', object: JSON.stringify('cb'.repeat(32)) }]);
          }
          if (mode === 'draft-recovery-ordered') {
            (agent as any).publishedNamedKaVmLifecycleWriter = (input: PublishedNamedKaVmLifecycleInput) =>
              applyPublishedNamedKaVmLifecycle(agent.store, input);
            // Stop between the two pins while SWM still inherits the old VM.
            let attemptedPin = false;
            const stop = vi.spyOn(agent.store, 'insert').mockImplementation(async (rows, ...args) => {
              if (rows.some(row => row.subject === lifecycle && row.predicate.endsWith('/swmCurrentAssertion'))) {
                attemptedPin = true;
                throw new Error('interrupted SWM pin');
              }
              return archive(rows, ...args);
            });
            try {
              await expect(replayConfirmed(agent, intent, processed)).rejects.toThrow();
              const partial = await agent.assertion.history(CG_ID, name);
              expect(partial.wmCurrentAssertion).toBe(initialRoot);
              expect(attemptedPin).toBe(true);
              expect(partial.swmCurrentAssertion).toBe(initialRoot);
              expect(await agent.store.query(`ASK { GRAPH <${contextGraphMetaUri(CG_ID)}> {
                <${lifecycle}> <http://dkg.io/ontology/swmCurrentAssertion> ?v } }`)).toMatchObject({ value: false });
              expect(partial.vmCurrentAssertion).toBe(initialRoot);
              expect(partial.memoryLayer).toBe(MemoryLayer.WorkingMemory);
            } finally {
              stop.mockRestore();
            }
          }
        }
        await replayConfirmed(agent, intent, processed);
        const after = await agent.assertion.history(CG_ID, name);
        if (isUpdate) {
          expect(after.wmCurrentAssertion).toBe(mode === 'draft-recovery' ? 'cb'.repeat(32) : initialRoot);
          expect(after.swmCurrentAssertion).toBe(initialRoot);
          await agent.assertion.write(CG_ID, name, [{ ...quad, object: '"still editable"' }]);
        }
        expect(after.memoryLayer).toBe(MemoryLayer.WorkingMemory);
        expect(after.vmCurrentAssertion).toBe(liveRoot);
      }
      const expectedVersion = isUpdate ? '4' : '3';
      expect((await agent.assertion.finalize(CG_ID, name)).assertionVersion).toBe(expectedVersion);
      await shareReady(agent, name);
      const successor = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
      expect(successor.assertionVersion).toBe(expectedVersion);
      expect(successor.vmCurrentAssertion?.replace(/^0x/, '')).toBe(liveRoot);
      const openDraft = mode === 'lagging-draft' ? vi.spyOn(cleanup, 'clear').mockImplementationOnce(async run => {
        // The v3 transaction is confirmed, but its queued cleanup has not begun.
        await agent.assertion.pullFrom(CG_ID, name, 'swm', { onConflict: 'replace' });
        await agent.assertion.write(CG_ID, name, [{ ...quad, object: '"draft after v3"' }]);
        return clear(run);
      }) : undefined;
      const stop = lagging
        ? vi.spyOn(agent.publisher, 'stampQueuedPublication').mockResolvedValueOnce(undefined) : undefined;
      const job = await processIntent(queue, successor);
      expect(job.processed?.status).toBe('finalized');
      if (stop) {
        expect(stop).toHaveBeenCalledOnce();
        stop.mockRestore();
        expect((await agent.assertion.history(CG_ID, name)).vmCurrentAssertion).toBe(initialRoot);
        await replayConfirmed(agent, successor, job.processed);
        if (openDraft) {
          expect(openDraft).toHaveBeenCalledOnce();
          openDraft.mockRestore();
          expect((await agent.assertion.history(CG_ID, name)).memoryLayer).toBe(MemoryLayer.WorkingMemory);
          expect((await agent.assertion.finalize(CG_ID, name)).assertionVersion).toBe('4');
        }
      }
      expect((await agent.assertion.history(CG_ID, name)).vmCurrentAssertion).toBe(successor.sealMerkleRoot.slice(2));
      return;
    }
    if (replay || missingLayer) {
      expect(interrupted).toBe(true);
      expect((await agent.assertion.history(CG_ID, name)).vmCurrentAssertion).toBe(liveRoot);
      expect(await hasSeal(contextGraphMetaUri(CG_ID), subject)).toMatchObject({ value: true });
      expect(await hasSeal(contextGraphPrivateUri(CG_ID), subject + '/_recovery_seal')).toMatchObject({ value: true });
      if (mode === 'replay') {
        await withMaterializationLock(contextGraphMetaUri(CG_ID), intent.kaUal!, async () => {
          await expect(replayConfirmed(agent, intent, processed)).rejects.toThrow('writer is busy');
          expect(await hasSeal(contextGraphMetaUri(CG_ID), subject)).toMatchObject({ value: true });
        });
        const key = swmKaWriteLockKey(CG_ID, undefined, intent.kaUal!);
        await withKeyedLocks(agent.publisher.writeLocks, [key], async () => {
          await expect(replayConfirmed(agent, intent, processed)).rejects.toThrow('writer is busy');
          expect(await hasSeal(contextGraphMetaUri(CG_ID), subject)).toMatchObject({ value: true });
        });
      }
      await replayConfirmed(agent, intent, processed);
      expect(await agent.publisher.hasSwmShareComplete(CG_ID, name, owner)).toBe(false);
      expect(await hasSeal(contextGraphMetaUri(CG_ID), subject)).toMatchObject({ value: false });
      expect(await hasSeal(contextGraphPrivateUri(CG_ID), subject + '/_recovery_seal')).toMatchObject({ value: true });
    } else expect(processed?.status).toBe('finalized');
    if (mode.startsWith('restart')) {
      // Recreate the store with only persisted quads. No publisher, queue or
      // agent identity from the failed process is available to startup repair.
      if (tornRestart) {
        expect(interrupted).toBe(true);
        expect(await hasSeal(contextGraphMetaUri(CG_ID), subject)).toMatchObject({ value: true });
        expect(await hasSeal(contextGraphPrivateUri(CG_ID), subject + '/_recovery_seal')).toMatchObject({ value: true });
        expect(await agent.store.query(`ASK { GRAPH <${contextGraphMetaUri(CG_ID)}> {
          <${subject}> <http://dkg.io/ontology/authorAttestationR> ?r } }`)).toMatchObject({ value: false });
      } else if (lostAck) {
        expect(interrupted).toBe(true);
        expect(await hasSeal(contextGraphMetaUri(CG_ID), subject)).toMatchObject({ value: false });
        expect(await agent.publisher.hasSwmShareComplete(CG_ID, name, owner)).toBe(false);
      } else expect(failedArchive).toBe(true);
      expect(await marker()).toMatchObject({ value: true });
      let expectedRoot = liveRoot;
      if (mode === 'restart-drained') {
        // A direct update has no named seal to pull. Replace the draft in full.
        await writeDraft(agent, name, [{ ...quad, object: '"newer named version"' }]);
        await shareReady(agent, name);
        const third = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
        expect(third.assertionVersion).toBe('3');
        expect((await processIntent(queue, third)).processed?.status).toBe('finalized');
        expectedRoot = third.sealMerkleRoot.replace(/^0x/, '');
        expect((await agent.assertion.history(CG_ID, name)).vmCurrentAssertion).toBe(expectedRoot);
        expect(await marker()).toMatchObject({ value: true });
      }
      const store = new OxigraphStore();
      for (const graph of await agent.store.listGraphs()) {
        const data = await agent.store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
        if (data.type !== 'quads') throw new Error('Expected graph contents');
        await store.insert(data.quads.map(q => ({ ...q, graph })));
      }
      const pendingRecords = async () => {
        const result = await store.query('SELECT ?s ?o WHERE { GRAPH <urn:dkg:publisher:pending-retirement> { ?s ?p ?o } }');
        if (result.type !== 'bindings') throw new Error('Expected retirement records');
        return result.bindings;
      };
      const original = await pendingRecords();
      expect(original).toHaveLength(1);
      if (tornRestart) {
        // Same asset, different obligation. Confirmed v2 can retire v1 but
        // must leave the second record intact until v3 is confirmed.
        await rememberQueuedPredecessor(store, {
          target: { contextGraphId: CG_ID, name, agentAddress: owner, shareOperationId: 'pending-v2',
            graphScope: createGraphKnowledgeAssetScope(intent.kaUal!, 2) },
          publishedUal: intent.kaUal!, root: liveRoot, prior: initialRoot,
        });
      }
      const remaining = (await pendingRecords()).filter(row => row.o !== original[0].o);
      expect(remaining).toHaveLength(tornRestart ? 1 : 0);
      if (tornRestart) expect(remaining[0].s).toBe(original[0].s);
      if (mode === 'restart-ambiguous') {
        // A lone root cannot establish ownership, even if it matches the archive.
        await store.insert([{ graph: contextGraphMetaUri(CG_ID), subject,
          predicate: 'http://dkg.io/ontology/assertionMerkleRoot', object: JSON.stringify(initialRoot) }]);
      }
      const sealRoots = () => store.query(`SELECT ?root WHERE { GRAPH <${contextGraphMetaUri(CG_ID)}> {
        <${subject}> <http://dkg.io/ontology/assertionMerkleRoot> ?root } }`);
      const beforeRestart = await sealRoots();
      const restarted = await createAgent('RestartedPublisher', { store });
      if (mode === 'restart-ambiguous') {
        expect(await pendingRecords()).toEqual(original);
        expect(await store.query(`ASK { GRAPH <${contextGraphMetaUri(CG_ID)}> {
          <${subject}> <http://dkg.io/ontology/assertionMerkleRoot> ?v } }`)).toMatchObject({ value: true });
        return;
      }
      expect(await pendingRecords()).toEqual(remaining);
      if (mode === 'restart-drained') {
        // The third publication has its own seal. The obsolete v1 record
        // may be forgotten, but that newer seal must survive unchanged.
        expect(beforeRestart).toMatchObject({ bindings: [{ root: expect.stringContaining(expectedRoot) }] });
        expect(await sealRoots()).toEqual(beforeRestart);
      } else expect(await sealRoots()).toMatchObject({ bindings: [] });
      expect((await restarted.assertion.history(CG_ID, name, { agentAddress: owner })).vmCurrentAssertion).toBe(expectedRoot);
      expect(await restarted.publisher.hasSwmShareComplete(CG_ID, name, owner)).toBe(false);
      return;
    }
    if (mode === 'archive-failure') {
      expect(failedArchive).toBe(true);
      expect(await marker()).toMatchObject({ value: true });
      expect(await hasSeal(contextGraphMetaUri(CG_ID), subject)).toMatchObject({ value: true });
      // Direct v3 is staged, but v2 is still the confirmed version. A
      // rejected v3 can roll the workspace back, so v1 still needs repair.
      const publisher = agent.publisher as any;
      const readState = publisher.withPublishedShareState.bind(publisher);
      const stagedHead = vi.spyOn(publisher, 'withPublishedShareState').mockImplementationOnce(
        (target, run: any, recovery) => readState(target, (preserve: boolean, corrupt: unknown, alias?: string) =>
          run(preserve, corrupt, alias, '3'), recovery));
      try {
        await recoverPending();
        expect(stagedHead).toHaveBeenCalledOnce();
        expect(await marker()).toMatchObject({ value: true });
        expect(await hasSeal(contextGraphMetaUri(CG_ID), subject)).toMatchObject({ value: true });
      } finally { stagedHead.mockRestore(); }
      await recoverPending();
      await recoverPending();
    }
    const history = await agent.assertion.history(CG_ID, name);
    if (deferred) {
      expect(await marker()).toMatchObject({ value: false });
      expect.soft(await hasSeal(contextGraphMetaUri(CG_ID), subject)).toMatchObject({ value: false });
      expect.soft(await agent.publisher.hasSwmShareComplete(CG_ID, name, owner)).toBe(false);
    }
    expect(history.vmCurrentAssertion).toBe(liveRoot);
    if (mode === 'policy-only' || mode === 'alternate-live') {
      expect(await hasSeal(contextGraphMetaUri(CG_ID), subject)).toMatchObject({ value: false });
      expect(await agent.publisher.hasSwmShareComplete(CG_ID, name, owner)).toBe(false);
    }
    if (mode === 'initial' || mode === 'update' || mode === 'policy-only') {
      expect.soft(history.wmCurrentAssertion).toBe(liveRoot);
      expect.soft(history.swmCurrentAssertion).toBe(liveRoot);
    }
    if (isUpdate) {
      expect(liveRoot === initialRoot).toBe(mode === 'restore');
      const lifecycle = assertionLifecycleUri(CG_ID, history.agentAddress, name);
      expect(await agent.store.query(`ASK { GRAPH <${contextGraphMetaUri(CG_ID)}> {
        <${lifecycle}> <http://www.w3.org/ns/prov#wasRevisionOf> <${lifecycle}#assertion-${initialRoot}> .
        <${lifecycle}#assertion-${initialRoot}> <http://dkg.io/ontology/vmCurrentAssertion> "${initialRoot}" .
      } }`)).toMatchObject({ type: 'boolean', value: true });
    }
    expect(history.publishedUal).toBe(intent.kaUal);
    expect(history.memoryLayer).toBe(MemoryLayer.VerifiableMemory);
    // A direct UAL update carries no named author seal. Start a full replacement.
    await writeDraft(agent, name, [{ ...quad, object: '"third"' }]);
    await shareReady(agent, name);
    const next = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
    expect(next.assertionVersion).toBe(isUpdate ? '4' : '3');
    expect(next.vmCurrentAssertion?.replace(/^0x/, '')).toBe(liveRoot);
    const update = await processIntent(queue, next);
    expect(update.processed?.status).toBe('finalized');
    expect(update.processed?.broadcast?.operationKind).toBe('update');
  }, 60_000);

  it.each(['live', 'recovered', 'editing'])('keeps confirmed private v1 immutable and publishes v2 after delayed %s cleanup', async mode => {
    const agent = await createAgent('QueuedV1Replacement');
    await registerGraph(agent, 'Queued initial confirmation');
    const name = 'delayed-initial';
    const root = `${ENTITY_BASE}:delayed-initial`;
    const quad = { subject: root, predicate: 'http://schema.org/name', object: '"first"' };
    await writeDraft(agent, name, [quad]);
    const attachment = (label: string) => ({private: {'@id': root, 'http://schema.org/description': label}});
    await agent.assertion.write(CG_ID, name, attachment('first-private'));
    const store = new PrivateContentStore(agent.store, new GraphManager(agent.store));
    await shareReady(agent, name);
    const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name, { clearSharedMemoryAfter: true });
    const queue = new TripleStoreAsyncLiftPublisher(agent.store, {
      knowledgeAssetVmPublishHandler: {
        execute: ({ request, publishOptions }) => agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions),
      },
    });
    const cleanup = recipientCleanupFor(agent);
    const clear = cleanup.clear.bind(cleanup);
    let release: (() => void) | undefined;
    const intercept = vi.spyOn(cleanup, 'clear').mockImplementationOnce(async run => {
      // Hold this specific clear until the replacement exists, even on a slow runner.
      await new Promise<void>(resolve => { release = resolve; });
      return clear(run);
    });
    // Stop the live tail at its last write. Replay the chain proof over the durable replacement.
    const skip = mode !== 'live' ? vi.spyOn(agent.publisher, 'stampQueuedPublication').mockResolvedValueOnce(undefined) : undefined;
    const pending = processIntent(queue, intent);
    let replacement: string | undefined;
    try {
      await vi.waitFor(() => expect(release).toBeDefined(), { timeout: 15_000 });
      const readOriginal = () => store.getKnowledgeAssetPrivateTriples(CG_ID, createGraphKnowledgeAssetScope(intent.kaUal!, '1'));
      const before = await readOriginal();
      expect(before.some(row => row.object.includes('first-private'))).toBe(true);
      await agent.assertion.pullFrom(CG_ID, name, 'swm', { onConflict: 'replace' });
      await agent.assertion.write(CG_ID, name, [{ ...quad, object: '"second"' }]);
      await agent.assertion.write(CG_ID, name, attachment('second-private'));
      if (mode !== 'editing') {
        const sealed = await agent.assertion.finalize(CG_ID, name);
        expect(sealed.assertionVersion).toBe('2');
        expect(await readOriginal()).toEqual(before);
        replacement = (await shareReady(agent, name)).shareOperationId;
        expect(replacement).not.toBe(intent.shareOperationId);
        if (mode === 'live') {
          const pending = { code: 'KA_VM_CONFIRMATION_PENDING', retryable: true };
          await expect(agent.publishFromFinalizedAssertion(CG_ID, name)).rejects.toMatchObject(pending);
          await expect(agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name)).rejects.toMatchObject(pending);
        }
      }
    } finally {
      intercept.mockRestore();
      release?.();
      await pending;
    }
    const { processed } = await pending;
    expect(processed?.status).toBe('finalized');
    if (skip) {
      expect(skip).toHaveBeenCalledOnce();
      skip.mockRestore();
      expect((await agent.assertion.history(CG_ID, name)).vmCurrentAssertion).toBeFalsy();
      await replayConfirmed(agent, intent, processed);
    }
    expect((await agent.assertion.history(CG_ID, name)).vmCurrentAssertion?.replace(/^0x/, ''))
      .toBe(intent.sealMerkleRoot.replace(/^0x/, ''));
    const owner = intent.agentAddress ?? agent.defaultAgentAddress ?? agent.peerId;
    if (mode === 'editing') {
      expect((await agent.assertion.history(CG_ID, name)).memoryLayer).toBe(MemoryLayer.WorkingMemory);
      await agent.assertion.write(CG_ID, name, [{ ...quad, object: '"second-edited"' }]);
      expect((await agent.assertion.finalize(CG_ID, name)).assertionVersion).toBe('2');
      replacement = (await shareReady(agent, name)).shareOperationId;
    }
    expect(await agent.publisher.hasSwmShareComplete(CG_ID, name, owner)).toBe(true);
    expect((await agent.assertion.history(CG_ID, name)).currentShareOperationId).toBe(replacement);
    const data = await agent.query(`SELECT ?name WHERE { <${root}> <http://schema.org/name> ?name }`,
      { contextGraphId: CG_ID, graphSuffix: '_shared_memory' });
    expect(data.bindings.some(row => row.name?.includes('second'))).toBe(true);
    const next = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
    expect(next.assertionVersion).toBe('2');
    const result = await processIntent(queue, next);
    expect(result.processed?.broadcast?.operationKind).toBe('update');
    expect(result.processed?.status, JSON.stringify(result.processed?.failure)).toBe('finalized');
    const v1 = await store.getKnowledgeAssetPrivateTriples(CG_ID, createGraphKnowledgeAssetScope(intent.kaUal!, '1'));
    expect(v1.map(row => row.object)).toEqual(['"first-private"']);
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

  it('async VM publish with clearAfter true clears the remaining SWM scope', async () => {
    const agent = await createAgent('QueuedAsyncVmPublishClearAllBot');
    await registerGraph(agent, 'Queued Async VM Clear All E2E');

    const publishedName = 'queued-async-clearall-published';
    const retainedName = 'queued-async-clearall-retained';
    const publishedRoot = `${ENTITY_BASE}:queued-clearall-published`;
    const retainedRoot = `${ENTITY_BASE}:queued-clearall-retained`;
    await writeDraft(agent, publishedName, [
      { subject: publishedRoot, predicate: 'http://schema.org/name', object: '"Published root"' },
    ]);
    await shareReady(agent, publishedName);

    await writeDraft(agent, retainedName, [
      { subject: retainedRoot, predicate: 'http://schema.org/name', object: '"Retained root"' },
    ]);
    await shareReady(agent, retainedName);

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
    await replayConfirmed(agent, intent, processed);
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
