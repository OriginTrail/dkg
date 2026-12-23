import { describe, it, expect, vi } from 'vitest';
import { recipientCleanupFor } from '../src/internal/recipient-cleanup.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertionLifecycleWriteLockKey, swmKaWriteLockKey,
  resolvePublishedKnowledgeAssetWorkspaceHead,
  resolveKnowledgeAssetOperationPublicQuads,
  FileWorkspacePublicSnapshotStore,
  TripleStoreAsyncLiftPublisher,
  type KnowledgeAssetVmPublishRequest,
} from '@origintrail-official/dkg-publisher';
import {
  GraphManager,
  PrivateContentStore,
  createManagedOxigraphSparqlStoreV1,
  deleteByPatternWithoutCount,
} from '@origintrail-official/dkg-storage';
import { startOxigraphSparqlEndpoint } from '../../storage/test/helpers/oxigraph-sparql-endpoint.js';
import {
  assertionLifecycleUri, contextGraphLayerUri,
  contextGraphMetaUri,
  createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri,
  MemoryLayer,
} from '@origintrail-official/dkg-core';
import { DKGAgent, agents, createAgent, ENTITY_BASE } from './_helpers/memory-layers.js';

describe('queued named KA UPDATE retry [GH#2482]', () => {
  type RetryCase = {
    label: string;
    accessPolicy: 'ownerOnly' | 'allowList';
    allowedPeers?: string[];
    privatePayload?: boolean;
    reopen?: boolean;
    sweep?: boolean;
  };

  const allowList = [' reader-b ', 'reader-a', 'reader-b', ''];

  async function withUpdateFixture(
    options: RetryCase,
    run: (fixture: Awaited<ReturnType<typeof prepareUpdate>>) => Promise<void>,
  ) {
    const endpoint = options.reopen ? await startOxigraphSparqlEndpoint() : undefined;
    const dataDir = options.reopen
      ? await mkdtemp(join(tmpdir(), 'dkg-queued-update-reopen-'))
      : undefined;
    const ownedAgents: DKGAgent[] = [];
    const openAgent = async () => {
      const publicSnapshotStore = dataDir
        ? new FileWorkspacePublicSnapshotStore(join(dataDir, 'snapshots'), undefined, { gc: { enabled: false } })
        : undefined;
      const agent = await createAgent(`QueuedUpdateRetry-${options.label}`, {
        ...(dataDir ? { dataDir, publicSnapshotStore } : {}),
        ...(endpoint ? {
          store: createManagedOxigraphSparqlStoreV1({
            queryEndpoint: endpoint.queryEndpoint,
            updateEndpoint: endpoint.updateEndpoint,
          }),
        } : {}),
      });
      ownedAgents.push(agent);
      return { agent, publicSnapshotStore };
    };
    try {
      await run(await prepareUpdate(options, openAgent));
    } finally {
      vi.restoreAllMocks();
      for (const agent of ownedAgents) {
        await agent.stop();
        await agent.store.close();
        const index = agents.indexOf(agent);
        if (index >= 0) agents.splice(index, 1);
      }
      await endpoint?.close();
      if (dataDir) await rm(dataDir, { recursive: true, force: true });
    }
  }

  async function prepareUpdate(
    options: RetryCase,
    openAgent: () => Promise<{
      agent: DKGAgent;
      publicSnapshotStore?: FileWorkspacePublicSnapshotStore;
    }>,
  ) {
    let { agent, publicSnapshotStore } = await openAgent();
    const cg = `queued-update-retry-${options.label}`;
    const name = 'retry-same-named-ka';
    const root = `${ENTITY_BASE}:${options.label}`;
    await agent.createContextGraph({ id: cg, name: 'Queued UPDATE retry' });
    await agent.registerContextGraph(cg);
    await agent.assertion.create(cg, name);
    await agent.assertion.write(cg, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"v1"' },
    ]);
    await agent.assertion.promote(cg, name);
    expect((await agent.publishFromFinalizedAssertion(cg, name)).status).toBe('confirmed');

    await agent.assertion.pullFrom(cg, name, 'vm', { onConflict: 'replace' });
    await agent.assertion.write(cg, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"v2"' },
    ]);
    if (options.privatePayload) {
      await agent.publisher.assertionWritePrivate(cg, name, agent.defaultAgentAddress ?? agent.peerId, [{
        subject: root,
        predicate: 'urn:private:note',
        object: '"private v2"',
        graph: '',
      }]);
    }
    await agent.assertion.finalize(cg, name);
    const promoted = await agent.assertion.promote(cg, name, {
      accessPolicy: options.accessPolicy,
      allowedPeers: options.allowedPeers,
    });
    expect(promoted.publishReady).toBe(true);
    const intent = {
      ...await agent.resolveFinalizedAssertionVmPublishIntent(cg, name),
      ...(options.sweep ? { clearSharedMemoryAfter: true } : {}),
    };
    expect(intent).toMatchObject({
      shareOperationId: promoted.shareOperationId,
      assertionVersion: '2',
      accessPolicy: options.accessPolicy,
      privateTripleCount: options.privatePayload ? 1 : 0,
    });
    expect(intent.vmCurrentAssertion).toBeDefined();

    const writeAhead = vi.fn();
    const confirmations = vi.fn();
    const makeQueue = () => new TripleStoreAsyncLiftPublisher(agent.store, {
      publicSnapshotStore,
      knowledgeAssetVmPublishHandler: {
        preflight: async ({ request }) => agent.preflightQueuedKnowledgeAssetVmPublishExecution(request),
        execute: async ({ request, publishOptions }) => agent.publishQueuedKnowledgeAssetVmPublish(request, {
          ...publishOptions,
          onBeforeBroadcast: async (record) => {
            writeAhead(record);
            await publishOptions.onBeforeBroadcast?.(record);
          },
          onPublishConfirmed: (record) => {
            confirmations(record);
            publishOptions.onPublishConfirmed?.(record);
          },
        }),
      },
    });
    let queue = makeQueue();
    const jobId = await queue.enqueueKnowledgeAssetVmPublish(intent);
    const admitted = await queue.getStatus(jobId);
    expect(admitted?.status).toBe('accepted');
    const originalRequest = structuredClone(admitted!.request);

    const readWorkspace = async (request: KnowledgeAssetVmPublishRequest = intent) => ({
      head: await resolvePublishedKnowledgeAssetWorkspaceHead({
        store: agent.store,
        graphManager: new GraphManager(agent.store),
        contextGraphId: cg,
        kaUal: request.kaUal!,
      }),
      operation: await resolveKnowledgeAssetOperationPublicQuads({
        store: agent.store,
        graphManager: new GraphManager(agent.store),
        contextGraphId: cg,
        shareOperationId: request.shareOperationId,
        kaUal: request.kaUal!,
        assertionVersion: request.assertionVersion!,
        publicSnapshotStore,
      }),
    });
    const originalWorkspace = await readWorkspace();
    expect(originalWorkspace.head).toMatchObject({
      shareOperationId: intent.shareOperationId,
      assertionVersion: intent.assertionVersion,
      access: { kind: 'persisted', accessPolicy: intent.accessPolicy },
      publicQuadsDigest: originalWorkspace.operation.publicQuadsDigest,
      publisherPeerId: originalWorkspace.operation.publisherPeerId,
    });
    expect([...(originalWorkspace.head?.access.allowedPeers ?? [])].sort()).toEqual(
      options.accessPolicy === 'allowList' ? ['reader-a', 'reader-b'] : [],
    );

    let dispatch = vi.spyOn((agent as any).chain, 'updateKnowledgeCollectionV10');
    // Both CREATE and UPDATE reach this shared settlement hook after their branch.
    let settlement = vi.spyOn(agent as any, '_stampQueuedKnowledgeAssetVmPublishedLifecycle');
    const privateReplace = vi.spyOn(PrivateContentStore.prototype, 'replaceKnowledgeAssetPrivateTriples');
    // The real queued handler and agent.update run, including the native staging
    // boundary. The author attestation already exists by design; this one-shot
    // dependency failure precedes TRANSACTION signing, write-ahead and dispatch.
    const publisherUpdate = vi.spyOn(agent.publisher, 'updateKnowledgeAssetFromStagedSharedWorkingMemoryV1')
      .mockRejectedValueOnce(new Error('controlled RPC unavailable before update transaction signing'));
    const failed = await queue.processNext('wallet-1');
    expect(failed?.jobId).toBe(jobId);
    expect(failed?.status, JSON.stringify(failed?.failure)).toBe('failed');
    expect(failed?.failure?.code).toBe('rpc_unavailable');
    expect(failed?.retries.retryCount).toBe(0);
    expect(failed?.request).toEqual(originalRequest);
    expect(failed?.broadcast).toBeUndefined();
    expect(publisherUpdate).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
    expect(writeAhead).not.toHaveBeenCalled();
    expect(confirmations).not.toHaveBeenCalled();
    expect(settlement).not.toHaveBeenCalled();
    // Before the fix this is operation B with missing access metadata, produced
    // by update itself. No test writes a fabricated mismatch into the store.
    // Keep going on the regression baseline so its SAME native job also reaches
    // retry validation and exposes the resulting terminal publish_intent_stale.
    expect.soft(await readWorkspace()).toEqual(originalWorkspace);
    expect.soft(privateReplace).not.toHaveBeenCalled();
    privateReplace.mockRestore();

    if (options.reopen) {
      const originalPeerId = agent.peerId;
      await agent.stop();
      await agent.store.close();
      publisherUpdate.mockRestore();
      dispatch.mockRestore();
      settlement.mockRestore();
      ({ agent, publicSnapshotStore } = await openAgent());
      expect(agent.peerId).toBe(originalPeerId);
      queue = makeQueue();
      dispatch = vi.spyOn((agent as any).chain, 'updateKnowledgeCollectionV10');
      settlement = vi.spyOn(agent as any, '_stampQueuedKnowledgeAssetVmPublishedLifecycle');
      // Fresh managed adapter, agent, file snapshot reader and native queue.
      // The HTTP fixture remains available: this proves client/agent reopen,
      // not backend process restart or disk crash durability.
      expect(await queue.getStatus(jobId)).toMatchObject({
        jobId,
        status: 'failed',
        request: originalRequest,
        retries: { retryCount: 0 },
      });
      expect(await readWorkspace()).toEqual(originalWorkspace);
    }

    return {
      agent, cg, name, root, intent, queue, jobId, originalRequest, originalWorkspace,
      readWorkspace, dispatch, writeAhead, confirmations, settlement,
    };
  }

  it.each(['promoted', 'sealed', 'promoting', 'interrupted', 'editing', 'restored', 'predecessor', 'same-content'])('retains a %s v3 during delayed v2 cleanup and advances VM history', async phase => {
    await withUpdateFixture({ label: 'late-v2-' + phase, accessPolicy: 'ownerOnly', sweep: true }, async (fixture) => {
      const { agent, cg, name, root, intent, queue, jobId, settlement } = fixture;
      const owner = intent.agentAddress ?? agent.defaultAgentAddress ?? agent.peerId;
      let early: KnowledgeAssetVmPublishRequest | undefined;
      const receipt = vi.spyOn(agent, '_writeQueuedKnowledgeAssetVmPublishReceipt');
      await queue.retryDetailed({ jobId });
      const cleanup = recipientCleanupFor(agent);
      const clear = cleanup.clear.bind(cleanup);
      let release: (() => void) | undefined;
      const guard = agent.publisher.withCurrentPublishedShare.bind(agent.publisher);
      const erase = vi.spyOn(agent.publisher, 'clearPublishedKnowledgeAssetSwm');
      const observe = phase === 'promoted'
        ? vi.spyOn(agent.publisher, 'withCurrentPublishedShare').mockImplementationOnce((target, run) =>
          guard(target, async alias => {
            // Real ownership was granted for v2. Start a reader before the
            // mutation so this attempt drops its locks and v3 can take over.
            release = cleanup.protectLastRead();
            await run(alias);
          }))
        : vi.spyOn(cleanup, 'clear').mockImplementationOnce(async run => {
          await new Promise<void>(resolve => { release = resolve; });
          return clear(run);
        });
      const pending = queue.processNext('wallet-1');
      try {
        await vi.waitFor(() => expect(release).toBeDefined(), { timeout: 15_000 });
        expect(receipt).toHaveBeenCalledOnce();
        await agent.assertion.pullFrom(cg, name, 'vm', { onConflict: 'replace' });
        if (phase === 'restored') {
          const scope = createGraphKnowledgeAssetScope(intent.kaUal!, 3);
          const graph = contextGraphLayerUri(cg, MemoryLayer.WorkingMemory, scope.agentAddress, BigInt(scope.kaNumber));
          await agent.store.deleteByPattern({ graph, subject: root, predicate: 'http://schema.org/name' });
        }
        await agent.assertion.write(cg, name, [
          { subject: root, predicate: 'http://schema.org/name', object: phase === 'restored' ? '"v1"' : phase === 'same-content' ? '"v2"' : '"full v3"' },
        ]);
        if (phase !== 'editing') expect((await agent.assertion.finalize(cg, name)).assertionVersion).toBe('3');
        if (phase === 'promoting') {
          // Pause before the claim exists. No ownership check can see v3 yet.
          const insert = agent.store.insert.bind(agent.store);
          const lifecycle = assertionLifecycleUri(cg, owner, name);
          const claim = vi.spyOn(agent.store, 'insert').mockImplementation(async (...args) => {
            if (release && args[0].some(q => q.subject === lifecycle
              && q.predicate === 'http://dkg.io/ontology/promoteOperationIntent')) {
              const locks = agent.publisher.writeLocks;
              const lifecycleKey = assertionLifecycleWriteLockKey(cg, name, owner);
              const assetKey = swmKaWriteLockKey(cg, undefined, intent.kaUal!);
              const promoting = locks.get(lifecycleKey);
              const assetBefore = locks.get(assetKey);
              expect(promoting).toBeDefined();
              const exact = vi.spyOn(agent.publisher, 'clearPublishedKnowledgeAssetSwm');
              try {
                release();
                release = undefined;
                await vi.waitFor(() => {
                  const queued = locks.get(lifecycleKey);
                  expect(queued).toBeDefined();
                  expect(queued).not.toBe(promoting);
                });
                // Only the lifecycle lock has been requested. The nested KA
                // lock and the head read cannot start until promotion returns.
                expect(locks.get(assetKey)).toBe(assetBefore);
                expect(exact).not.toHaveBeenCalled();
              } finally {
                exact.mockRestore();
              }
            }
            return insert(...args);
          });
          try {
            expect((await agent.assertion.promote(cg, name, { accessPolicy: 'ownerOnly' })).publishReady).toBe(true);
            expect(release).toBeUndefined();
          } finally {
            claim.mockRestore();
          }
        } else if (phase === 'interrupted') {
          const publisher = agent.publisher;
          const replace = publisher['replaceExactKnowledgeAssetGraph'].bind(publisher);
          const swm = knowledgeAssetLayerGraphUri(cg, MemoryLayer.SharedWorkingMemory,
            createGraphKnowledgeAssetScope(intent.kaUal!, 3));
          const seam = vi.spyOn(publisher as any, 'replaceExactKnowledgeAssetGraph')
            .mockImplementation(async (...args: unknown[]) => {
              await replace(...args as Parameters<typeof replace>);
              if (args[0] === swm) throw new Error('interrupted after graph replacement');
            });
          try {
            await expect(agent.assertion.promote(cg, name, { accessPolicy: 'ownerOnly' }))
              .rejects.toThrow('interrupted after graph replacement');
          } finally {
            seam.mockRestore();
          }
        } else if (phase === 'promoted' || phase === 'restored' || phase === 'predecessor' || phase === 'same-content') {
          expect((await agent.assertion.promote(cg, name, { accessPolicy: phase === 'same-content' ? 'public' : 'ownerOnly' })).publishReady).toBe(true);
          expect(await agent.publisher.hasSwmShareComplete(cg, name, owner)).toBe(true);
          if (phase === 'predecessor' || phase === 'same-content') {
            // v2 is confirmed. The name still reports v1 until the paused cleanup resumes.
            const before = await agent.assertion.history(cg, name);
            expect(before.vmCurrentAssertion).toBe(intent.vmCurrentAssertion!.replace(/^0x/, ''));
            early = await agent.resolveFinalizedAssertionVmPublishIntent(cg, name);
            if (phase === 'same-content') {
              expect(early.sealMerkleRoot).toBe(intent.sealMerkleRoot);
              expect(early.accessPolicy).toBe('public');
            }
            expect(early.vmCurrentAssertion?.replace(/^0x/, '')).toBe(intent.sealMerkleRoot.slice(2));
            await expect(agent.preflightQueuedKnowledgeAssetVmPublishExecution(early))
              .resolves.toMatchObject({ action: 'execute' });
          }
          if (phase === 'restored') {
            const replacement = await agent.assertion.history(cg, name);
            expect(replacement.swmCurrentAssertion).toBe(intent.vmCurrentAssertion!.replace(/^0x/, ''));
          }
        }
      } finally {
        release?.();
        await pending;
        if (phase === 'promoted') {
          expect(observe.mock.calls.length).toBeGreaterThanOrEqual(2);
          expect(erase).not.toHaveBeenCalled();
        }
        observe.mockRestore();
        erase.mockRestore();
      }
      expect(await pending).toMatchObject({ status: 'finalized', jobId, inclusion: expect.anything() });
      expect(settlement).toHaveBeenCalledOnce();
      const v2 = intent.sealMerkleRoot.slice(2);
      const history = await agent.assertion.history(cg, name);
      expect(history.vmCurrentAssertion).toBe(v2);
      expect(history.publishedUal).toBe(intent.kaUal);
      const lifecycle = assertionLifecycleUri(cg, owner, name);
      const v1 = intent.vmCurrentAssertion!.replace(/^0x/, '');
      if (phase === 'restored') {
        expect(history.wmCurrentAssertion).toBe(v1);
        expect(history.swmCurrentAssertion).toBe(v1);
      }
      expect(await agent.store.query(`ASK { GRAPH <${contextGraphMetaUri(cg)}> {
        <${lifecycle}> <http://www.w3.org/ns/prov#wasRevisionOf> <${lifecycle}#assertion-${v1}> .
        <${lifecycle}#assertion-${v1}> <http://dkg.io/ontology/vmCurrentAssertion> "${v1}" .
      } }`)).toMatchObject({ type: 'boolean', value: true });
      const draft = phase === 'sealed' || phase === 'interrupted' || phase === 'editing';
      expect(history.memoryLayer).toBe(draft ? MemoryLayer.WorkingMemory : MemoryLayer.SharedWorkingMemory);
      if (phase === 'editing') {
        await agent.assertion.write(cg, name, [
          { subject: root, predicate: 'http://schema.org/description', object: '"still editable"' },
        ]);
        expect((await agent.assertion.finalize(cg, name)).assertionVersion).toBe('3');
      } else {
        expect(history.wmCurrentAssertion).toBeDefined();
        if (phase !== 'same-content') expect(history.wmCurrentAssertion).not.toBe(v2);
      }
      if (phase === 'interrupted') {
        const graph = knowledgeAssetLayerGraphUri(cg, MemoryLayer.SharedWorkingMemory,
          createGraphKnowledgeAssetScope(intent.kaUal!, 3));
        expect(await agent.store.query(`ASK { GRAPH <${graph}> {
          <${root}> <http://schema.org/name> "full v3" .
        } }`)).toMatchObject({ type: 'boolean', value: true });
      }
      if (draft) {
        expect((await agent.assertion.promote(cg, name, { accessPolicy: 'ownerOnly' })).publishReady).toBe(true);
      }
      expect(await agent.publisher.hasSwmShareComplete(cg, name, owner)).toBe(true);
      const next = early ?? await agent.resolveFinalizedAssertionVmPublishIntent(cg, name);
      if (phase === 'restored') expect(next.sealMerkleRoot.replace(/^0x/, '')).toBe(v1);
      expect(next.assertionVersion).toBe('3');
      expect(next.vmCurrentAssertion?.replace(/^0x/, '')).toBe(v2);
      const nextJob = await queue.enqueueKnowledgeAssetVmPublish(next);
      const done = await queue.processNext('wallet-1');
      expect(done, JSON.stringify(done?.failure)).toMatchObject({ jobId: nextJob, status: 'finalized' });
      expect((await agent.assertion.history(cg, name)).vmCurrentAssertion).toBe(next.sealMerkleRoot.slice(2));
      expect(settlement.mock.calls.at(-1)?.[2]).toMatchObject({ priorAssertion: next.vmCurrentAssertion });
      if (phase === 'same-content') {
        // v3 is confirmed with v2's content. A delayed v2 must fail preflight.
        const execute = vi.fn(async () => { throw new Error('unexpected stale submission'); });
        const late = new TripleStoreAsyncLiftPublisher(agent.store, {
          graphUri: 'urn:test:stale-v2-job',
          knowledgeAssetVmPublishHandler: {
            preflight: ({ request }) => agent.preflightQueuedKnowledgeAssetVmPublishExecution(request),
            execute,
          },
        });
        await expect(agent.preflightQueuedKnowledgeAssetVmPublishExecution(intent)).rejects.toMatchObject({
          code: 'PUBLISH_INTENT_STALE', message: 'Queued assertion version changed.',
        });
        const lateJob = await late.enqueueKnowledgeAssetVmPublish(intent);
        expect(await late.processNext('wallet-2')).toMatchObject({
          jobId: lateJob, status: 'failed', failure: { code: 'publish_intent_stale' },
        });
        expect(execute).not.toHaveBeenCalled();
      }
      // Replaying the older stamp after v3 is confirmed must not move VM backwards.
      const stale = vi.fn(async () => {});
      await agent.publisher.stampQueuedPublication({
        contextGraphId: cg, name, agentAddress: owner,
        graphScope: createGraphKnowledgeAssetScope(intent.kaUal!, 2), shareOperationId: intent.shareOperationId,
      }, intent.sealMerkleRoot, intent.vmCurrentAssertion, stale);
      expect(stale).not.toHaveBeenCalled();
    });
  }, 60_000);

  it.each<RetryCase>([
    { label: 'owner-only', accessPolicy: 'ownerOnly' },
    { label: 'allow-list', accessPolicy: 'allowList', allowedPeers: allowList },
    { label: 'private', accessPolicy: 'ownerOnly', privatePayload: true },
    { label: 'managed-reopen', accessPolicy: 'allowList', allowedPeers: allowList, reopen: true },
  ])('retries and finalizes the same $label UPDATE job once [GH#2482]', async (options) => {
    await withUpdateFixture(options, async (fixture) => {
      const { queue, jobId, originalRequest, dispatch, writeAhead, confirmations, settlement } = fixture;
      expect(await queue.retryDetailed({ jobId })).toEqual({ retried: 1, blockedPendingRecovery: 0, skipped: 0 });
      expect(await queue.getStatus(jobId)).toMatchObject({
        jobId, status: 'accepted', request: originalRequest, retries: { retryCount: 1 },
      });
      const finalized = await queue.processNext('wallet-1');
      expect(finalized?.status, JSON.stringify(finalized?.failure)).toBe('finalized');
      expect(finalized).toMatchObject({ jobId, request: originalRequest, retries: { retryCount: 1 } });
      expect(finalized?.broadcast).toMatchObject({ operationKind: 'update', txHash: expect.any(String) });
      expect(finalized?.inclusion).toBeDefined();
      expect(dispatch).toHaveBeenCalledOnce();
      expect(writeAhead).toHaveBeenCalledOnce();
      expect(confirmations).toHaveBeenCalledOnce();
      expect(settlement).toHaveBeenCalledOnce();
      expect(writeAhead.mock.calls[0]?.[0].txHash).toBe(finalized?.broadcast?.txHash);
      expect(confirmations.mock.calls[0]?.[0].txHash).toBe(finalized?.broadcast?.txHash);
      expect(await fixture.agent.assertion.history(fixture.cg, fixture.name)).toMatchObject({
        state: 'published',
        memoryLayer: MemoryLayer.VerifiableMemory,
        vmCurrentAssertion: fixture.intent.sealMerkleRoot.slice(2),
      });
      // Successful finalization consumes the SWM head and its operation metadata;
      // the immutable queue request remains available as the completed job record.
      expect(await resolvePublishedKnowledgeAssetWorkspaceHead({
        store: fixture.agent.store,
        graphManager: new GraphManager(fixture.agent.store),
        contextGraphId: fixture.cg,
        kaUal: fixture.intent.kaUal!,
      })).toBeUndefined();
      expect(await queue.processNext('wallet-1')).toBeNull();
      expect(dispatch).toHaveBeenCalledOnce();
      expect(settlement).toHaveBeenCalledOnce();
    });
  }, 180_000);

  it.each(['content', 'access'] as const)('rejects genuine intervening %s re-promote after UPDATE failure [GH#2482]', async (change) => {
    await withUpdateFixture({ label: `stale-${change}`, accessPolicy: 'ownerOnly' }, async (fixture) => {
      const { agent, cg, name, root, queue, jobId, intent } = fixture;
      await agent.assertion.pullFrom(cg, name, 'swm', { onConflict: 'replace' });
      if (change === 'content') {
        await agent.assertion.write(cg, name, [
          { subject: root, predicate: 'http://schema.org/name', object: '"superseding caller content"' },
        ]);
      }
      await agent.assertion.finalize(cg, name);
      await agent.assertion.promote(cg, name, change === 'access'
        ? { accessPolicy: 'allowList', allowedPeers: ['new-reader'] }
        : { accessPolicy: 'ownerOnly' });
      const newerIntent = await agent.resolveFinalizedAssertionVmPublishIntent(cg, name);
      expect(newerIntent.shareOperationId).not.toBe(intent.shareOperationId);
      // GH#2958 — the superseded draft was finalized but never published; it must not burn its
      // number: the next draft is still confirmed + 1, the number `update()` will accept.
      expect(newerIntent.assertionVersion).toBe(intent.assertionVersion);
      const newerWorkspace = await fixture.readWorkspace(newerIntent);
      if (change === 'content') expect(newerIntent.sealMerkleRoot).not.toBe(intent.sealMerkleRoot);
      else expect(newerWorkspace.head).toMatchObject({
        access: { kind: 'persisted', accessPolicy: 'allowList', allowedPeers: ['new-reader'] },
      });

      expect(await queue.retryDetailed({ jobId })).toEqual({ retried: 1, blockedPendingRecovery: 0, skipped: 0 });
      const rejected = await queue.processNext('wallet-1');
      expect(rejected).toMatchObject({
        jobId,
        status: 'failed',
        request: fixture.originalRequest,
        retries: { retryCount: 1 },
        failure: { code: 'publish_intent_stale', retryable: false },
      });
      expect(fixture.dispatch).not.toHaveBeenCalled();
      expect(fixture.writeAhead).not.toHaveBeenCalled();
      expect(fixture.confirmations).not.toHaveBeenCalled();
      expect(fixture.settlement).not.toHaveBeenCalled();
      expect(await fixture.readWorkspace(newerIntent)).toEqual(newerWorkspace);
      expect((await fixture.readWorkspace()).operation).toEqual(fixture.originalWorkspace.operation);
    });
  }, 180_000);

  // GH#2958 — the whole issue on a real chain: a finalized update that is abandoned (superseded by
  // a newer edit) must not make the KA unpublishable. The superseded job is refused terminally,
  // and the newer draft - numbered confirmed + 1 again - publishes as an update.
  it('publishes the newer draft after a superseded update was abandoned [GH#2958]', async () => {
    await withUpdateFixture({ label: 'abandoned-then-newer', accessPolicy: 'ownerOnly' }, async (fixture) => {
      const { agent, cg, name, root, queue, jobId, intent, dispatch } = fixture;
      await agent.assertion.pullFrom(cg, name, 'swm', { onConflict: 'replace' });
      await agent.assertion.write(cg, name, [
        { subject: root, predicate: 'http://schema.org/name', object: '"newer than the abandoned draft"' },
      ]);
      const sealed = await agent.assertion.finalize(cg, name);
      expect(sealed.assertionVersion).toBe('2');
      await agent.assertion.promote(cg, name, { accessPolicy: 'ownerOnly' });
      const newerIntent = await agent.resolveFinalizedAssertionVmPublishIntent(cg, name);
      expect(newerIntent.assertionVersion).toBe(intent.assertionVersion);

      // The abandoned draft's job ends terminally ...
      expect(await queue.retryDetailed({ jobId })).toEqual({ retried: 1, blockedPendingRecovery: 0, skipped: 0 });
      expect(await queue.processNext('wallet-1')).toMatchObject({
        jobId,
        status: 'failed',
        failure: { code: 'publish_intent_stale', retryable: false },
      });
      expect(dispatch).not.toHaveBeenCalled();

      // ... and does not hold the KA: the newer draft is admitted and published as version 2.
      const newerJobId = await queue.enqueueKnowledgeAssetVmPublish(newerIntent);
      const finalized = await queue.processNext('wallet-1');
      expect(finalized?.jobId).toBe(newerJobId);
      expect(finalized?.status, JSON.stringify(finalized?.failure)).toBe('finalized');
      expect(finalized?.broadcast).toMatchObject({ operationKind: 'update', txHash: expect.any(String) });
      expect(dispatch).toHaveBeenCalledOnce();
      const scope = createGraphKnowledgeAssetScope(newerIntent.kaUal!, newerIntent.assertionVersion!);
      const kaId = (BigInt(scope.agentAddress) << 96n) | BigInt(scope.kaNumber);
      expect(await (agent as any).chain.getMerkleRootCount(kaId)).toBe(2n);
    });
  }, 240_000);

  // GH#2958 — the update() backstop through the real queue. The queued intent still matches the
  // live pointers and head (so the preflight lets it through), but the confirmed version moved on
  // after it was queued (another update landed or was synced). The job must end terminally, before
  // anything is staged or sent, instead of looping as a retryable `rpc_unavailable`.
  it('a queued update whose number went stale after enqueue fails terminally before anything is staged or sent [GH#2958]', async () => {
    await withUpdateFixture({ label: 'stale-number-after-enqueue', accessPolicy: 'ownerOnly' }, async (fixture) => {
      const { agent, cg, queue, jobId, intent, dispatch, writeAhead, readWorkspace, originalWorkspace } = fixture;
      const metaGraph = contextGraphMetaUri(cg);
      const assertionVersionPredicate = 'http://dkg.io/ontology/assertionVersion';
      await deleteByPatternWithoutCount(agent.store, {
        graph: metaGraph, subject: intent.kaUal!, predicate: assertionVersionPredicate,
      });
      await agent.store.insert([{
        subject: intent.kaUal!,
        predicate: assertionVersionPredicate,
        object: '"2"^^<http://www.w3.org/2001/XMLSchema#integer>',
        graph: metaGraph,
      }]);

      expect(await queue.retryDetailed({ jobId })).toEqual({ retried: 1, blockedPendingRecovery: 0, skipped: 0 });
      const refused = await queue.processNext('wallet-1');
      expect(refused).toMatchObject({
        jobId,
        status: 'failed',
        failure: { code: 'publish_intent_stale', retryable: false, failedFromState: 'validated' },
      });
      expect(refused?.failure?.message).toMatch(/numbered 2, but the next publishable version is 3/);
      expect(dispatch).not.toHaveBeenCalled();
      expect(writeAhead).not.toHaveBeenCalled();
      expect(await readWorkspace()).toEqual(originalWorkspace);
    });
  }, 180_000);

  // GH#2958 — a replacement draft reuses the abandoned draft's number, and with it the private
  // partition. The replacement must be shared, published and re-opened with ITS OWN private
  // content, and the confirmed version must stay intact until the replacement is confirmed.
  it('publishes a replacement draft with its own private payload and keeps the confirmed version intact until then [GH#2958]', async () => {
    await withUpdateFixture({ label: 'private-replacement', accessPolicy: 'ownerOnly', privatePayload: true }, async (fixture) => {
      const { agent, cg, name, root, queue, jobId, intent, dispatch } = fixture;
      const author = agent.defaultAgentAddress ?? agent.peerId;
      // The queued draft B carries "private v2". Re-open it and replace BOTH partitions with C's.
      await agent.assertion.pullFrom(cg, name, 'swm', { onConflict: 'replace' });
      await agent.assertion.discard(cg, name);
      await agent.assertion.create(cg, name);
      await agent.assertion.write(cg, name, [
        { subject: root, predicate: 'http://schema.org/name', object: '"public C"' },
      ]);
      await agent.publisher.assertionWritePrivate(cg, name, author, [
        { subject: root, predicate: 'urn:private:note', object: '"private C"', graph: '' },
      ]);
      expect((await agent.assertion.finalize(cg, name)).assertionVersion).toBe('2');
      await agent.assertion.promote(cg, name, { accessPolicy: 'ownerOnly' });
      const newerIntent = await agent.resolveFinalizedAssertionVmPublishIntent(cg, name);
      expect(newerIntent).toMatchObject({ assertionVersion: intent.assertionVersion, privateTripleCount: 1 });

      // Until the replacement is confirmed the published version still serves v1 ...
      const v1 = createGraphKnowledgeAssetScope(newerIntent.kaUal!, '1');
      const vmObjects = async () => {
        const rows = await agent.store.query(
          `SELECT ?o WHERE { GRAPH <${knowledgeAssetLayerGraphUri(cg, MemoryLayer.VerifiableMemory, v1)}> { ?s <http://schema.org/name> ?o } }`,
        );
        return rows.type === 'bindings' ? rows.bindings.map((row) => String(row['o'])) : [];
      };
      expect(await vmObjects()).toEqual(['"v1"']);

      // ... the superseded job is refused, the replacement is published.
      expect(await queue.retryDetailed({ jobId })).toEqual({ retried: 1, blockedPendingRecovery: 0, skipped: 0 });
      expect(await queue.processNext('wallet-1')).toMatchObject({ jobId, failure: { code: 'publish_intent_stale' } });
      await queue.enqueueKnowledgeAssetVmPublish(newerIntent);
      const finalized = await queue.processNext('wallet-1');
      expect(finalized?.status, JSON.stringify(finalized?.failure)).toBe('finalized');
      expect(dispatch).toHaveBeenCalledOnce();
      expect(await vmObjects()).toEqual(['"public C"']);

      // Re-opening the published version yields the replacement's private payload only.
      await agent.assertion.pullFrom(cg, name, 'vm', { onConflict: 'replace' });
      const reopened = (await agent.assertion.queryPrivate(cg, name)).map((quad) => quad.object);
      expect(reopened).toEqual(['"private C"']);
    });
  }, 240_000);
});
