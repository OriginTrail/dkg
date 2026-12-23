import { ConfirmedCatalogObligationErrorV1 } from '../src/confirmed-catalog-obligation-error.js';
import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProvider, HARDHAT_KEYS } from '../../chain/test/evm-test-context.js';
import { ethers } from 'ethers';
import {
  readConfirmedGraphKnowledgeAssetMetadataEnvelope, readMaterializedVersion, writeMaterializedVersion,
  FileWorkspacePublicSnapshotStore,
  TripleStoreAsyncLiftPublisher,
  type AsyncKnowledgeAssetVmPublishRecoveryEvidence,
} from '@origintrail-official/dkg-publisher';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import {
  assertionLifecycleUri,
  contextGraphMetaUri,
  createOperationContext,
  MemoryLayer,
} from '@origintrail-official/dkg-core';
import { createChainProofResolver } from '../../cli/src/publisher-chain-proof.js';
import type {
  Rfc64FinalizedPrivatePlacementRepairStoreV1,
} from '../src/rfc64/finalized-private-placement-repair-store-v1.js';
import {
  agents,
  createAgent,
  CG_ID,
  ENTITY_BASE,
  registerGraph,
  writeDraft,
  shareReady,
  processIntent,
} from './_helpers/memory-layers.js';

describe('rootless graph-scoped KA lifecycle', () => {
  it('full share seals and publishes; skipSeal is rejected before SWM mutation', async () => {
    const agent = await createAgent('SealDefaultBot');
    await registerGraph(agent, 'Seal Default E2E');

    // --- Full share: seals by default ---
    await agent.assertion.create(CG_ID, 'sealed-share');
    await agent.assertion.write(CG_ID, 'sealed-share', [
      { subject: `${ENTITY_BASE}:sealed`, predicate: 'http://schema.org/name', object: '"Sealed Share"' },
    ]);
    const fullShare = await agent.assertion.promote(CG_ID, 'sealed-share');
    expect(fullShare.sealed).toBe(true);
    expect(fullShare.publishReady).toBe(true);

    // A sealed full share is publishable from the finalized assertion.
    const pub = await agent.publishFromFinalizedAssertion(CG_ID, 'sealed-share');
    expect(pub.status).toBe('confirmed');
    expect(pub.ual).toBeDefined();
    expect(pub.seal).toBeDefined();

    // A new graph-scoped KA may not enter SWM without its v2 seal. The old
    // skipSeal staging path depended on root/member metadata and is read-only.
    await agent.assertion.create(CG_ID, 'unsealed-share');
    await agent.assertion.write(CG_ID, 'unsealed-share', [
      { subject: `${ENTITY_BASE}:unsealed`, predicate: 'http://schema.org/name', object: '"Unsealed Share"' },
    ]);
    await expect(
      agent.assertion.promote(CG_ID, 'unsealed-share', { skipSeal: true }),
    ).rejects.toMatchObject({ code: 'UNSEALED_SHARE_BLOCKED' });
    expect(await agent.assertion.query(CG_ID, 'unsealed-share')).toHaveLength(1);
  }, 30_000);

  it('async publish intent is graph-scoped when provenance events are disabled', async () => {
    const agent = await createAgent('LiteProvenanceAsyncIntentBot', { metadataProvenanceEvents: false });
    await registerGraph(agent, 'Lite Provenance Async Intent E2E');

    const name = 'lite-provenance-async';
    const root = `${ENTITY_BASE}:lite-provenance`;
    await writeDraft(agent, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"Lite Provenance Async"' },
    ]);
    const share = await agent.assertion.promote(CG_ID, name);
    expect(share.sealed).toBe(true);
    expect(share.publishReady).toBe(true);

    const history = await agent.assertion.history(CG_ID, name);
    expect(history?.events).toEqual([]);
    expect(history?.currentShareOperationId).toBe(share.shareOperationId);

    const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
    expect(intent.shareOperationId).toBe(share.shareOperationId);
    expect(intent.roots).toEqual([]);
    expect(intent.sealMerkleRoot).toMatch(/^0x[0-9a-f]+$/);
  }, 30_000);

  it('forwards onPublishConfirmed through the real queued rails on create and update [GH#2359 r2 3877540365]', async () => {
    // The production glue this pins: the async publisher injects its receipt hook into the
    // execution input, the REAL handler hands publishOptions to
    // publishQueuedKnowledgeAssetVmPublish, the agent's one-object executionHooks spread
    // forwards it, and DKGPublisher fires it at receipt time. The spies wrap (never stub) the
    // underlying publisher entry points to prove the SAME callback arrived and fires — for the
    // create branch and the update branch. Dropping the field at any reconstruction turns the
    // captured hook undefined and this row red.
    const agent = await createAgent('QueuedConfirmForwardBot');
    await registerGraph(agent, 'Queued Confirm Forward E2E');

    const name = 'queued-confirm-forward';
    const root = `${ENTITY_BASE}:queued-confirm-forward`;
    await writeDraft(agent, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"Confirm Forward v1"' },
    ]);
    await agent.assertion.promote(CG_ID, name);
    const createIntent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);

    const underlying = (agent as any).publisher;
    // r5 (3877726512) - IDENTITY, not just presence: the hook captured at the real handler
    // boundary must be the SAME reference that reaches each underlying publisher entry point,
    // so a substitution anywhere in the agent's option reconstructions cannot pass.
    const handlerHooks: unknown[] = [];
    let createHookForwarded: unknown = 'unset';
    const createFired: string[] = [];
    const realPublish = underlying.publish.bind(underlying);
    underlying.publish = async (options: any) => {
      const original = options.onPublishConfirmed;
      createHookForwarded = original;
      return realPublish({
        ...options,
        onPublishConfirmed: (confirmation: { txHash: string }) => {
          createFired.push(confirmation.txHash);
          return original?.(confirmation);
        },
      });
    };

    const asyncPublisher = new TripleStoreAsyncLiftPublisher((agent as any).store, {
      knowledgeAssetVmPublishHandler: {
        preflight: ({ request }) => agent.preflightQueuedKnowledgeAssetVmPublishExecution(request),
        execute: async ({ request, publishOptions }) => {
          handlerHooks.push(publishOptions.onPublishConfirmed);
          return agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions);
        },
      },
    });
    const createJob = await asyncPublisher.enqueueKnowledgeAssetVmPublish(createIntent);
    const createProcessed = await asyncPublisher.processNext('wallet-1');
    expect(createProcessed?.jobId).toBe(createJob);
    expect(createProcessed?.status).toBe('finalized');
    // The async publisher's injected hook survived every option reconstruction to the
    // underlying publisher AS THE SAME REFERENCE, and fired with the receipt hash.
    expect(typeof handlerHooks[0]).toBe('function');
    expect(createHookForwarded).toBe(handlerHooks[0]);
    expect(createFired).toHaveLength(1);
    expect(createFired[0]).toMatch(/^0x[0-9a-f]+$/i);

    // UPDATE branch: reopen the published assertion, revise, promote - the second intent
    // resolves to the update rails.
    const reopened = await agent.assertion.pullFrom(CG_ID, name, 'vm', { onConflict: 'replace' });
    expect(reopened.seeded).toBe(1);
    await agent.assertion.write(CG_ID, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"Confirm Forward v2"' },
    ]);
    await agent.assertion.finalize(CG_ID, name);
    await agent.assertion.promote(CG_ID, name);
    const updateIntent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);

    let updateHookForwarded: unknown = 'unset';
    const updateFired: string[] = [];
    const realUpdate = underlying.updateKnowledgeAssetFromStagedSharedWorkingMemoryV1.bind(underlying);
    underlying.updateKnowledgeAssetFromStagedSharedWorkingMemoryV1 = async (kaId: bigint, options: any) => {
      const original = options.onPublishConfirmed;
      updateHookForwarded = original;
      return realUpdate(kaId, {
        ...options,
        onPublishConfirmed: (confirmation: { txHash: string }) => {
          updateFired.push(confirmation.txHash);
          return original?.(confirmation);
        },
      });
    };

    const updateJob = await asyncPublisher.enqueueKnowledgeAssetVmPublish(updateIntent);
    const updateProcessed = await asyncPublisher.processNext('wallet-1');
    expect(updateProcessed?.jobId).toBe(updateJob);
    expect(updateProcessed?.status).toBe('finalized');
    expect(typeof handlerHooks[1]).toBe('function');
    expect(updateHookForwarded).toBe(handlerHooks[1]);
    expect(updateFired).toHaveLength(1);
    expect(updateFired[0]).toMatch(/^0x[0-9a-f]+$/i);
  }, 90_000);

  it('async VM publish executes the queued share snapshot after live SWM is drained', async () => {
    const agent = await createAgent('QueuedAsyncVmPublishBot');
    await registerGraph(agent, 'Queued Async VM Publish E2E');

    const name = 'queued-async-vm';
    const root = `${ENTITY_BASE}:queued-async`;
    await writeDraft(agent, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"Queued Async VM"' },
    ]);
    const share = await shareReady(agent, name);

    const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
    expect(intent.shareOperationId).toBe(share.shareOperationId);

    // Rootless metadata trimming consumes the lifecycle-level operation row
    // once the immutable SWM snapshot and head are durable. The promoted
    // event remains the canonical lifecycle reference. Revalidation must read
    // that same shape instead of rejecting an otherwise unchanged queued job.
    const author = agent.defaultAgentAddress ?? agent.peerId;
    await (agent as any).store.deleteByPattern({
      graph: contextGraphMetaUri(CG_ID),
      subject: assertionLifecycleUri(CG_ID, author, name),
      predicate: 'http://dkg.io/ontology/shareOperationId',
    });
    const trimmedHistory = await agent.assertion.history(CG_ID, name);
    expect(trimmedHistory?.currentShareOperationId).toBeUndefined();
    expect(trimmedHistory?.events.find((event) => event.type === 'promoted')?.shareOperationId)
      .toBe(share.shareOperationId);

    await (agent as any).publisher.clearPublishedSwmRoots(
      CG_ID,
      [...intent.roots],
      undefined,
      createOperationContext('publishFromSWM'),
    );

    const preflight = vi.fn(async ({ request }) =>
      agent.preflightQueuedKnowledgeAssetVmPublishExecution(request),
    );
    const asyncPublisher = new TripleStoreAsyncLiftPublisher((agent as any).store, {
      knowledgeAssetVmPublishHandler: {
        preflight,
        execute: async ({ request, publishOptions }) =>
          agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions),
      },
    });
    const { processed } = await processIntent(asyncPublisher, intent);
    expect(processed?.status).toBe('finalized');
    expect(processed?.broadcast?.txHash).toMatch(/^0x[0-9a-f]+$/i);
    expect(processed?.inclusion?.blockNumber).toBeGreaterThan(0);
    expect(processed?.finalization?.mode).not.toBe('local');
    expect(preflight).toHaveBeenCalled();

    const history = await agent.assertion.history(CG_ID, name);
    expect(history?.vmCurrentAssertion).toBe(intent.sealMerkleRoot.slice(2));
    expect(history?.state).toBe('published');
    expect(history?.memoryLayer).toBe(MemoryLayer.VerifiableMemory);

    const vmRows = await agent.query(
      `SELECT ?name WHERE { <${root}> <http://schema.org/name> ?name }`,
      { contextGraphId: CG_ID },
    );
    expect(vmRows.bindings.map((row) => row['name'])).toContain('"Queued Async VM"');
  }, 60_000);

  it.each(['catalog journal refusal', 'same-content policy update', 'later sweep', 'later transaction in the same block', 'lost VM content'])('recovers a real confirmed queued transaction after %s without another submission', async scenario => {
    const update = scenario !== 'catalog journal refusal';
    const dataDir = await mkdtemp(join(tmpdir(), 'dkg-confirmed-catalog-obligation-'));
    const publicSnapshotStore = new FileWorkspacePublicSnapshotStore(join(dataDir, 'snapshots'), undefined,
      { gc: { enabled: false } });
    const agent = await createAgent('ConfirmedCatalogObligation', {
      dataDir,
      store: new OxigraphStore(join(dataDir, 'store.nq')),
      publicSnapshotStore,
      rfc64CatalogActivation: undefined,
      rfc64PublicCatalogAutoPublish: {
        peers: [], catalogIssuerDelegationExpiresAt: '1893456000000',
      },
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
    });
    try {
      await agent.createContextGraph({ id: CG_ID, name: 'Confirmed catalog obligation' });
      await agent.registerContextGraph(CG_ID);
      const name = 'confirmed-catalog-obligation';
      await agent.assertion.create(CG_ID, name);
      await agent.assertion.write(CG_ID, name, [
        { subject: 'urn:confirmed:catalog', predicate: 'http://schema.org/name', object: '"Confirmed"' },
      ]);
      await agent.assertion.promote(CG_ID, name, { accessPolicy: 'ownerOnly' });
      const first = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
      if (update) {
        expect(first.accessPolicy).toBe('ownerOnly');
        expect((await agent.publishQueuedKnowledgeAssetVmPublish(first, {
          quads: [{ subject: 'urn:confirmed:catalog', predicate: 'http://schema.org/name', object: '"Confirmed"', graph: '' }],
          publisherPeerId: agent.peerId, accessPolicy: first.accessPolicy,
        })).status).toBe('confirmed');
        await agent.assertion.pullFrom(CG_ID, name, 'vm', { onConflict: 'replace' });
        await agent.assertion.write(CG_ID, name, [
          { subject: 'urn:confirmed:catalog', predicate: 'http://schema.org/name', object: '"Confirmed"' },
        ]);
        await agent.assertion.finalize(CG_ID, name);
        await agent.assertion.promote(CG_ID, name, { accessPolicy: 'public' });
      }
      const request = update ? await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name) : first;
      expect(request.sealMerkleRoot).toBe(first.sealMerkleRoot);
      const host = agent as unknown as {
        chain: import('@origintrail-official/dkg-chain').ChainAdapter;
        rfc64PersistenceV1: { finalizedPrivatePlacementRepairs: Rfc64FinalizedPrivatePlacementRepairStoreV1 };
        resolveRfc64CatalogAuthoringLaneV1: (cg: string, sg?: string | null) => unknown;
      };
      const repairs = host.rfc64PersistenceV1.finalizedPrivatePlacementRepairs;
      const put = repairs.put.bind(repairs);
      let refusing = !update;
      if (update) {
        const submit = host.chain.updateKnowledgeCollectionV10!.bind(host.chain);
        vi.spyOn(host.chain, 'updateKnowledgeCollectionV10').mockImplementationOnce(async input => {
          await submit(input);
          throw new Error('worker interrupted before local update materialization');
        });
      }
      host.rfc64PersistenceV1.finalizedPrivatePlacementRepairs = Object.freeze({
        list: () => repairs.list(),
        delete: (repair) => repairs.delete(repair),
        put: async (repair) => {
          if (refusing) throw new Error('injected confirmed journal write refusal');
          await put(repair);
        },
      });
      // Authority readiness is independent of recording the chain-confirmed obligation.
      vi.spyOn(host, 'resolveRfc64CatalogAuthoringLaneV1').mockImplementation(() => null);
      let mismatch = scenario === 'same-content policy update';
      const walletId = new ethers.Wallet(HARDHAT_KEYS.CORE_OP).address;
      const adapters = new Map([[walletId, host.chain]]);
      const execute = vi.fn(({ request, publishOptions }) =>
        agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions));
      const publisher = new TripleStoreAsyncLiftPublisher(agent.store, {
        publicSnapshotStore,
        chainProofResolver: createChainProofResolver(adapters),
        knowledgeAssetVmPublishRecoveryResolver: async (_job, lookup) => {
          const resolution = await host.chain.resolveCanonicalFinalizationReceipt!(lookup.txHash, { includeKnowledgeAssetUpdates: update });
          if (resolution.status !== 'confirmed') return null;
          const receipt = resolution.receipt;
          const recovery: AsyncKnowledgeAssetVmPublishRecoveryEvidence = {
            inclusion: { txHash: receipt.txHash as `0x${string}`, blockNumber: receipt.blockNumber,
              blockHash: receipt.blockHash as `0x${string}` },
            finalization: { mode: 'published', txHash: receipt.txHash as `0x${string}`,
              ual: request.kaUal!, batchId: receipt.batchId.toString() as `${bigint}`,
              startKAId: receipt.startKAId.toString() as `${bigint}`,
              endKAId: receipt.endKAId.toString() as `${bigint}`,
              publisherAddress: receipt.publisherAddress as `0x${string}` },
            publishProof: { merkleRoot: ethers.hexlify(receipt.merkleRoot) as `0x${string}`,
              authorAddress: receipt.authorAddress as `0x${string}`, txIndex: receipt.txIndex,
              operationKind: update ? 'update' : 'create', merkleRootCount: receipt.assertionVersion?.toString() },
          };
          return recovery;
        },
        knowledgeAssetVmPublishHandler: {
          preflight: ({ request }) => agent.preflightQueuedKnowledgeAssetVmPublishExecution(request),
          execute,
          finalizeRecovered: (input) => agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish(mismatch
            ? { ...input, request: { ...input.request, assertionVersion: '3', shareOperationId: 'missing-v3-snapshot' } }
            : input),
        },
      });
      const jobId = await publisher.enqueueKnowledgeAssetVmPublish(request);
      await publisher.processNext(walletId);
      const held = await publisher.getStatus(jobId);
      expect(held?.status).not.toBe('finalized');
      const txHash = held?.broadcast?.txHash ?? held?.recovery?.txHashChecked;
      if (txHash === undefined) throw new Error(JSON.stringify(held));
      expect(txHash).toMatch(/^0x[0-9a-f]{64}$/i);
      const canonical = await host.chain.resolveCanonicalFinalizationReceipt!(txHash!, { includeKnowledgeAssetUpdates: update });
      expect(canonical.status).toBe('confirmed');
      if (canonical.status !== 'confirmed') throw new Error('expected real confirmed receipt');
      expect(canonical.receipt.kaId.toString()).toBe(request.seal.reservedKaId);
      if (update) {
        const metadata = () => readConfirmedGraphKnowledgeAssetMetadataEnvelope(agent.store,
          { contextGraphId: CG_ID, ual: request.kaUal! });
        const policy = () => agent.store.query(`SELECT ?policy WHERE { GRAPH <${contextGraphMetaUri(CG_ID)}> {
          <${request.kaUal}> <http://dkg.io/ontology/accessPolicy> ?policy } }`);
        expect(await metadata()).toMatchObject({ state: 'confirmed', envelope: { assertionVersion: '1' } });
        expect(await policy()).toMatchObject({ bindings: [{ policy: '"ownerOnly"' }] });
        expect(canonical.receipt.assertionVersion).toBe(2n);
        const initial = await metadata();
        if (initial.state !== 'confirmed') throw new Error('Expected v1');
        const graph = initial.envelope.assertionGraph;
        const content = () => agent.store.query(`ASK { GRAPH <${graph}> {
          <urn:confirmed:catalog> <http://schema.org/name> "Confirmed" } }`);
        const later = { blockNumber: Number(canonical.receipt.blockNumber) + 5, txIndex: 0 };
        if (scenario === 'later transaction in the same block') {
          // A higher index within the same block is a later transaction,
          // not a sweep. Even a current pinned view cannot reorder it.
          const sameBlock = { blockNumber: Number(canonical.receipt.blockNumber), txIndex: 999 };
          await writeMaterializedVersion(agent.store, contextGraphMetaUri(CG_ID), request.kaUal!, sameBlock);
          // Receipt recovery can finish without rewriting newer local evidence.
          expect(await publisher.recover()).toBe(1);
          expect(await metadata()).toEqual(initial);
          expect(await policy()).toMatchObject({ bindings: [{ policy: '"ownerOnly"' }] });
          expect(await readMaterializedVersion(agent.store, contextGraphMetaUri(CG_ID), request.kaUal!)).toEqual(sameBlock);
          expect(execute).toHaveBeenCalledOnce();
          expect(host.chain.updateKnowledgeCollectionV10).toHaveBeenCalledOnce();
          return;
        }
        if (scenario === 'later sweep') {
          await writeMaterializedVersion(agent.store, contextGraphMetaUri(CG_ID), request.kaUal!, later);
          // A recovery pinned below the sweep cannot attest that public v2
          // remained current there. Retry after a fresh view reaches the sweep.
          const snapshot = await host.chain.readKnowledgeAssetVersionSnapshot!(canonical.receipt.kaId);
          if (!snapshot) throw new Error('Missing pinned view');
          const observe = vi.spyOn(host.chain, 'readKnowledgeAssetVersionSnapshot')
            .mockResolvedValueOnce({ ...snapshot, blockNumber: later.blockNumber - 1 });
          expect(await publisher.recover()).toBe(0);
          expect(await policy()).toMatchObject({ bindings: [{ policy: '"ownerOnly"' }] });
          expect(await metadata()).toMatchObject({ state: 'confirmed', envelope: { assertionVersion: '1' } });
          expect(await readMaterializedVersion(agent.store, contextGraphMetaUri(CG_ID), request.kaUal!)).toEqual(later);
          observe.mockRestore();
          await createProvider().send('hardhat_mine', ['0x6']);
        } else if (mismatch) {
          // A v3 request cannot use the independently verified v2 receipt.
          const handler = agent.getOrCreateFinalizationHandler();
          const checked = vi.spyOn(handler, 'handleChainReconciledKC');
          expect(await publisher.recover()).toBe(0);
          expect(checked).toHaveBeenCalledWith(expect.objectContaining({
            trustedAssertionEvidence: expect.objectContaining({ assertionVersion: '3', receiptPosition: '2' }),
          }), expect.anything());
          checked.mockRestore();
          expect((await publisher.getStatus(jobId))?.status).not.toBe('finalized');
          expect(await metadata()).toMatchObject({ state: 'confirmed', envelope: { assertionVersion: '1' } });
          expect(await policy()).toMatchObject({ bindings: [{ policy: '"ownerOnly"' }] });
          mismatch = false;
        } else {
          await agent.store.deleteByPattern({ graph });
          expect(await content()).toMatchObject({ value: false });
        }
        expect(await publisher.recover()).toBe(1);
        expect(await content()).toMatchObject({ value: true });
        expect((await publisher.getStatus(jobId))?.status).toBe('finalized');
        expect(await metadata()).toMatchObject({ state: 'confirmed', envelope: { assertionVersion: '2' } });
        expect(await policy()).toMatchObject({ bindings: [{ policy: '"public"' }] });
        if (scenario === 'later sweep') {
          expect(await readMaterializedVersion(agent.store, contextGraphMetaUri(CG_ID), request.kaUal!)).toEqual(later);
        }
        expect(execute).toHaveBeenCalledOnce();
        expect(host.chain.updateKnowledgeCollectionV10).toHaveBeenCalledOnce();
        return;
      }
      expect(repairs.list()).toEqual([]);
      const provider = createProvider();
      const signed = await provider.getTransaction(txHash!);
      const nonceAfterConfirmation = await provider.getTransactionCount(signed!.from);
      expect(await publisher.recover()).toBe(0);
      expect((await publisher.getStatus(jobId))?.status).not.toBe('finalized');
      refusing = false;
      expect(await publisher.recover()).toBe(1);
      expect((await publisher.getStatus(jobId))?.status).toBe('finalized');
      expect(repairs.list()).toHaveLength(1);
      expect(repairs.list()[0]).toMatchObject({ version: 2, inventoryScope: null, kaUal: request.kaUal });
      expect(await publisher.processNext(walletId)).toBeNull();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(await provider.getTransactionCount(signed!.from)).toBe(nonceAfterConfirmation);

      // Standalone sync has no queue journal: it returns immutable confirmed evidence
      // for an observer-only retry, rather than reporting success or sending again.
      const syncName = 'sync-catalog-obligation';
      await agent.assertion.create(CG_ID, syncName);
      await agent.assertion.write(CG_ID, syncName, [
        { subject: 'urn:confirmed:sync-catalog', predicate: 'http://schema.org/name', object: '"Sync"' },
      ]);
      await agent.assertion.promote(CG_ID, syncName);
      refusing = true;
      let pending: ConfirmedCatalogObligationErrorV1 | undefined;
      try { await agent.publishFromFinalizedAssertion(CG_ID, syncName); }
      catch (error) { if (!(error instanceof ConfirmedCatalogObligationErrorV1)) throw error; pending = error; }
      if (pending?.transaction === undefined) throw new Error('confirmed synchronous evidence was lost');
      expect((await host.chain.resolveCanonicalFinalizationReceipt!(pending.transaction.txHash)).status)
        .toBe('confirmed');
      expect(pending.retryInput.assertionCoordinate).toBe(syncName);
      expect(Object.isFrozen(pending.seal)).toBe(true);
      const syncNonce = await provider.getTransactionCount(signed!.from);
      refusing = false;
      await agent.observeRfc64ConfirmedVmV1(pending.retryInput);
      expect(repairs.list()).toHaveLength(2);
      expect(await provider.getTransactionCount(signed!.from)).toBe(syncNonce);
    } finally {
      vi.restoreAllMocks();
      await agent.stop();
      await agent.store.close();
      agents.splice(agents.indexOf(agent), 1);
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 120_000);
});
