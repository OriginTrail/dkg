import { describe, it, expect, vi } from 'vitest';
import { GraphManager } from '@origintrail-official/dkg-storage';
import { SWM_CURRENT_ASSERTION_PRED, TripleStoreAsyncLiftPublisher, resolveKnowledgeAssetWorkspaceHead,
  workspaceKnowledgeAssetHeadSubject, workspaceOperationSubject } from '@origintrail-official/dkg-publisher';
import {
  assertionLifecycleUri,
  contextGraphMetaUri,
  contextGraphSharedMemoryMetaUri,
  createGraphKnowledgeAssetScope,
  createOperationContext,
  knowledgeAssetLayerGraphUri,
  MemoryLayer,
} from '@origintrail-official/dkg-core';
import { makeSwmSyncHarness } from './_helpers/swm-sync-harness.js';
import { createAgent, CG_ID, ENTITY_BASE, registerGraph, writeDraft, shareReady } from './_helpers/memory-layers.js';

describe('rootless graph-scoped KA lifecycle', () => {
  it('async VM publish no-ops when the queued seal is already current in VM', async () => {
    const agent = await createAgent('QueuedAsyncVmAlreadyPublishedBot');
    await registerGraph(agent, 'Queued Async VM Already Published E2E');

    const name = 'queued-async-already-published';
    const root = `${ENTITY_BASE}:queued-async-already-published`;
    await writeDraft(agent, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"Already Published"' },
    ]);
    await shareReady(agent, name);

    const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
    const executor = vi.fn(async () => {
      throw new Error('executor should not run for already-published queued intent');
    });
    const preflight = vi.fn(async ({ request }) =>
      agent.preflightQueuedKnowledgeAssetVmPublishExecution(request),
    );
    const asyncPublisher = new TripleStoreAsyncLiftPublisher((agent as any).store, {
      knowledgeAssetVmPublishHandler: { preflight, execute: executor },
    });
    const jobId = await asyncPublisher.enqueueKnowledgeAssetVmPublish(intent);

    const syncPublish = await agent.publishFromFinalizedAssertion(CG_ID, name);
    expect(syncPublish.status).toBe('confirmed');

    const processed = await asyncPublisher.processNext('wallet-1');
    expect(processed?.jobId).toBe(jobId);
    expect(processed?.status, JSON.stringify((processed as any)?.failure)).toBe('finalized');
    expect(processed?.finalization?.mode).toBe('noop');
    expect(preflight).toHaveBeenCalled();
    expect(executor).not.toHaveBeenCalled();
  }, 60_000);

  it('queued async VM preflight accepts an exact durable SWM head when its best-effort lifecycle pointer is absent', async () => {
    const agent = await createAgent('QueuedAsyncVmMissingSwmPointerBot');
    await registerGraph(agent, 'Queued Async VM Missing SWM Pointer E2E');

    const name = 'queued-async-missing-swm-pointer';
    const root = `${ENTITY_BASE}:queued-async-missing-swm-pointer`;
    await writeDraft(agent, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"Missing SWM Pointer"' },
    ]);
    await shareReady(agent, name);
    const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);

    // Reproduce the exact managed-store interruption seen by the local matrix:
    // promotion, its complete-share marker and immutable graph head committed,
    // but the explicitly best-effort lifecycle projection did not.
    const agentAddress = agent.defaultAgentAddress ?? agent.peerId;
    await (agent as any).store.deleteByPattern({
      subject: assertionLifecycleUri(CG_ID, agentAddress, name),
      predicate: SWM_CURRENT_ASSERTION_PRED,
      graph: contextGraphMetaUri(CG_ID),
    });
    const incompleteProjection = await agent.assertion.history(CG_ID, name);
    expect(incompleteProjection?.swmCurrentAssertion).toBeUndefined();
    expect(incompleteProjection?.currentShareOperationId).toBe(intent.shareOperationId);
    await expect(agent.preflightQueuedKnowledgeAssetVmPublishExecution({
      ...intent, shareOperationId: ' ' + intent.shareOperationId + ' ',
    })).resolves.toEqual({ action: 'execute' });
    await expect(agent.preflightQueuedKnowledgeAssetVmPublishExecution({
      ...intent, shareOperationId: intent.shareOperationId + '-other',
    })).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });

    await expect(agent.preflightQueuedKnowledgeAssetVmPublishExecution(intent))
      .resolves.toEqual({ action: 'execute' });

    // Change only the physical head and its referenced operation. Keep the
    // queued ID, history and access policy fixed so the earlier checks pass.
    const graph = contextGraphSharedMemoryMetaUri(CG_ID);
    const before = intent.shareOperationId;
    const after = before + '-replacement';
    const op = workspaceOperationSubject(CG_ID, before);
    const head = workspaceKnowledgeAssetHeadSubject(intent.kaUal!);
    const store = agent.store;
    const rows = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${graph}> {
      VALUES ?s { <${head}> <${op}> } ?s ?p ?o } }`);
    if (rows.type !== 'bindings') throw new Error('Expected workspace rows');
    const prior = rows.bindings.map(row => ({ graph, subject: row.s!, predicate: row.p!, object: row.o! }));
    await store.delete(prior);
    await store.insert(prior.map(q => ({ ...q, subject: q.subject.replace(before, after), object: q.object.replace(before, after) })));
    const current = await resolveKnowledgeAssetWorkspaceHead({
      store, graphManager: new GraphManager(store), contextGraphId: CG_ID, kaUal: intent.kaUal!,
    });
    expect(current?.shareOperationIds).toEqual([after]);
    expect(current?.access.accessPolicy).toBe(intent.accessPolicy);
    expect((await agent.assertion.history(CG_ID, name))?.currentShareOperationId).toBe(before);
    await expect(agent.preflightQueuedKnowledgeAssetVmPublishExecution(intent))
      .rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE', message: expect.stringContaining('access envelope') });
  }, 60_000);

  it('queued async VM preflight rejects a present SWM lifecycle pointer that mismatches the queued seal', async () => {
    const agent = await createAgent('QueuedAsyncVmMismatchedSwmPointerBot');
    await registerGraph(agent, 'Queued Async VM Mismatched SWM Pointer E2E');

    const name = 'queued-async-mismatched-swm-pointer';
    const root = `${ENTITY_BASE}:queued-async-mismatched-swm-pointer`;
    await writeDraft(agent, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"Mismatched SWM Pointer"' },
    ]);
    await shareReady(agent, name);
    const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);

    const queuedSealBare = intent.sealMerkleRoot.replace(/^0x/, '');
    const mismatchedSwmRoot = `${queuedSealBare[0] === '0' ? '1' : '0'}${queuedSealBare.slice(1)}`;
    const agentAddress = agent.defaultAgentAddress ?? agent.peerId;
    const lifecycleUri = assertionLifecycleUri(CG_ID, agentAddress, name);
    const metaGraph = contextGraphMetaUri(CG_ID);
    await (agent as any).store.deleteByPattern({
      subject: lifecycleUri,
      predicate: SWM_CURRENT_ASSERTION_PRED,
      graph: metaGraph,
    });
    await (agent as any).store.insert([{
      subject: lifecycleUri,
      predicate: SWM_CURRENT_ASSERTION_PRED,
      object: `"${mismatchedSwmRoot}"`,
      graph: metaGraph,
    }]);

    const contradictoryProjection = await agent.assertion.history(CG_ID, name);
    expect(contradictoryProjection?.swmCurrentAssertion).toBe(mismatchedSwmRoot);
    expect(contradictoryProjection?.currentShareOperationId).toBe(intent.shareOperationId);
    await expect(agent.preflightQueuedKnowledgeAssetVmPublishExecution(intent))
      .rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
  }, 60_000);

  it('async VM publish fails stale when the named KA is shared again before execution', async () => {
    const agent = await createAgent('QueuedAsyncVmStaleAfterReshareBot');
    await registerGraph(agent, 'Queued Async VM Stale After Reshare E2E');

    const name = 'queued-async-stale-after-reshare';
    const root = `${ENTITY_BASE}:queued-async-stale-after-reshare`;
    await writeDraft(agent, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"Stale v1"' },
    ]);
    const firstShare = await shareReady(agent, name);
    const staleIntent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);

    const executor = vi.fn(async () => {
      throw new Error('executor should not run for stale queued intent');
    });
    const preflight = vi.fn(async ({ request }) =>
      agent.preflightQueuedKnowledgeAssetVmPublishExecution(request),
    );
    const asyncPublisher = new TripleStoreAsyncLiftPublisher((agent as any).store, {
      knowledgeAssetVmPublishHandler: { preflight, execute: executor },
    });
    const jobId = await asyncPublisher.enqueueKnowledgeAssetVmPublish(staleIntent);

    const firstPublish = await agent.publishFromFinalizedAssertion(CG_ID, name);
    expect(firstPublish.status).toBe('confirmed');
    await agent.assertion.pullFrom(CG_ID, name, 'vm', { onConflict: 'replace' });
    await agent.assertion.write(CG_ID, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"Stale v2"' },
    ]);
    await agent.assertion.finalize(CG_ID, name);
    const secondShare = await shareReady(agent, name);
    expect(secondShare.shareOperationId).not.toBe(firstShare.shareOperationId);

    const processed = await asyncPublisher.processNext('wallet-1');
    expect(processed?.jobId).toBe(jobId);
    expect(processed?.status, JSON.stringify((processed as any)?.failure)).toBe('failed');
    expect(processed?.failure?.failedFromState, JSON.stringify((processed as any)?.failure)).toBe('claimed');
    expect(processed?.failure?.code).toBe('publish_intent_stale');
    expect(preflight).toHaveBeenCalled();
    expect(executor).not.toHaveBeenCalled();
  }, 60_000);

  it('queued async VM publish preflight survives catch-up offering an equivalent operation id (GH#2273)', async () => {
    // GH#2273 end-to-end: a queued VM-publish intent freezes the SWM head's
    // shareOperationId at admission; a restart-time catch-up round then offers
    // the SAME share under a peer's deterministic storage-ACK-style id. Pre-fix
    // the round's bulk meta union made the head two-valued and the next round's
    // repair rotated it to the remote identity, after which THIS preflight
    // failed the queued job terminally as publish_intent_stale for content that
    // never changed. Post-fix the equivalent remote identity must neither
    // rewrite nor stack onto the head, and the REAL preflight — the same call
    // the async publisher's claim path makes — must still authorize execution.
    const agent = await createAgent('QueuedAsyncVmCatchupIdentityBot');
    await registerGraph(agent, 'Queued Async VM Catch-up Identity E2E');

    const name = 'queued-async-catchup-identity';
    const root = `${ENTITY_BASE}:queued-async-catchup-identity`;
    await writeDraft(agent, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"Catch-up Identity"' },
    ]);
    await shareReady(agent, name);
    const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
    const localOpId = intent.shareOperationId;

    // Build the peer's batch by READING this node's own durable rows back and
    // re-labeling them under a foreign operation id — byte-equivalence with the
    // local operation is then guaranteed by construction, not by a parallel
    // fixture that could drift from the real share flow.
    const store = (agent as any).store;
    const metaGraph = contextGraphSharedMemoryMetaUri(CG_ID);
    const scope = createGraphKnowledgeAssetScope(intent.kaUal, intent.assertionVersion);
    const headSubject = `${scope.ual}#dkg-swm-head`;
    const localOpSubject = `urn:dkg:share:${CG_ID}:${localOpId}`;
    const remoteOpId = `storage-ack-${'2273'.repeat(2)}`;
    const remoteOpSubject = `urn:dkg:share:${CG_ID}:${remoteOpId}`;
    const DKG_NS = 'http://dkg.io/ontology/';
    const readRows = async (subject: string) => {
      const result = await store.query(
        `SELECT ?p ?o WHERE { GRAPH <${metaGraph}> { <${subject}> ?p ?o } }`,
      );
      if (result.type !== 'bindings') throw new Error('expected bindings');
      return result.bindings.map((row: Record<string, string>) => ({
        subject,
        predicate: String(row['p'] ?? ''),
        object: String(row['o'] ?? ''),
        graph: metaGraph,
      }));
    };
    const localOpRows = await readRows(localOpSubject);
    const localHeadRows = await readRows(headSubject);
    expect(localOpRows.length).toBeGreaterThan(0);
    const digestRow = localOpRows.find((q: { predicate: string }) => q.predicate === `${DKG_NS}publicQuadsDigest`);
    expect(digestRow).toBeDefined();
    const digest = String(digestRow!.object).replace(/^"|"$/g, '');
    // The real share flow persisted a node-local snapshot GRAPH whose IRI
    // embeds the LOCAL operation id; carrying that row over verbatim would
    // make the relabeled descriptor fail parsing (snapshot graph mismatch)
    // and the whole round silently no-op — a vacuous pass. The peer shape for
    // a snapshot-backed share is a publicSnapshotRef instead.
    const remoteOpRows = localOpRows
      .filter((q: { predicate: string }) => q.predicate !== `${DKG_NS}publicSnapshotGraph`
        && q.predicate !== `${DKG_NS}publicSnapshotRef`)
      .map((q: { predicate: string; object: string }) => ({
        ...q,
        subject: remoteOpSubject,
        object: q.predicate === `${DKG_NS}shareOperationId` ? JSON.stringify(remoteOpId)
          : q.predicate === `${DKG_NS}publishedAt` ? `"2026-08-16T23:59:59.000Z"^^<http://www.w3.org/2001/XMLSchema#dateTime>`
          : q.object,
      }));
    remoteOpRows.push({ subject: remoteOpSubject, predicate: `${DKG_NS}publicSnapshotRef`, object: `"${digest}"`, graph: metaGraph });
    const remoteHeadRows = localHeadRows.map((q: { predicate: string; object: string }) => ({
      ...q,
      object: q.predicate === `${DKG_NS}shareOperationId` ? JSON.stringify(remoteOpId) : q.object,
    }));
    const peerMeta = [...remoteHeadRows, ...remoteOpRows];

    const contentResult = await store.query(
      `SELECT ?s ?p ?o WHERE { GRAPH <${knowledgeAssetLayerGraphUri(CG_ID, MemoryLayer.SharedWorkingMemory, scope)}> { ?s ?p ?o } }`,
    );
    if (contentResult.type !== 'bindings') throw new Error('expected content bindings');
    const contentQuads = contentResult.bindings.map((row: Record<string, string>) => ({
      subject: String(row['s'] ?? ''), predicate: String(row['p'] ?? ''), object: String(row['o'] ?? ''), graph: '',
    }));

    const summary = await makeSwmSyncHarness({
      ctx: createOperationContext('sync'),
      contextGraphId: CG_ID,
      store,
      served: { digest, payload: contentQuads, meta: peerMeta },
    }).run();
    // Anti-vacuity: the round must actually have processed the descriptor —
    // the remote operation subject lands as immutable history. A parse-time
    // rejection would leave zero meta writes and prove nothing.
    expect(summary.insertedMetaTriples).toBeGreaterThan(0);

    // The head still certifies the ADMISSION-TIME identity, single-valued.
    const headIds = await store.query(
      `SELECT DISTINCT ?op WHERE { GRAPH <${metaGraph}> { <${headSubject}> <${DKG_NS}shareOperationId> ?op } }`,
    );
    if (headIds.type !== 'bindings') throw new Error('expected bindings');
    expect(headIds.bindings.map((row: Record<string, string>) => String(row['op']))).toEqual([`"${localOpId}"`]);

    // And the REAL queued-execution preflight authorizes the same intent.
    await expect(agent.preflightQueuedKnowledgeAssetVmPublishExecution(intent))
      .resolves.toMatchObject({ action: 'execute' });
  }, 60_000);

  it('queued async VM publish rejects chain-bound seal mismatches before publisher invocation', async () => {
    const agent = await createAgent('QueuedAsyncVmPublishChainGuardBot');
    await agent.createContextGraph({ id: CG_ID, name: 'Queued Async VM Publish Chain Guard E2E' });

    const cases = [
      {
        name: 'queued-async-chain-mismatch',
        root: `${ENTITY_BASE}:queued-chain-mismatch`,
        mutate: (intent: Awaited<ReturnType<typeof agent.resolveFinalizedAssertionVmPublishIntent>>) => ({
          ...intent,
          sealChainId: (BigInt(intent.sealChainId) + 1n).toString() as `${bigint}`,
        }),
        message: /seal binds chainId=/,
      },
      {
        name: 'queued-async-kav10-mismatch',
        root: `${ENTITY_BASE}:queued-kav10-mismatch`,
        mutate: (intent: Awaited<ReturnType<typeof agent.resolveFinalizedAssertionVmPublishIntent>>) => ({
          ...intent,
          sealKav10Address: `0x${'33'.repeat(20)}` as `0x${string}`,
        }),
        message: /seal binds KAv10=/,
      },
    ];

    for (const testCase of cases) {
      await agent.assertion.create(CG_ID, testCase.name);
      await agent.assertion.write(CG_ID, testCase.name, [
        { subject: testCase.root, predicate: 'http://schema.org/name', object: `"${testCase.name}"` },
      ]);
      await agent.assertion.promote(CG_ID, testCase.name);
      const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, testCase.name);
      const badIntent = testCase.mutate(intent);
      const fakePublisher = {
        publish: vi.fn(),
        clearPublishedSwmRoots: vi.fn(),
        clearRemainingSharedMemory: vi.fn(),
      };

      await expect(
        agent.publishQueuedKnowledgeAssetVmPublish(
          badIntent,
          {
            quads: [
              { subject: testCase.root, predicate: 'http://schema.org/name', object: `"${testCase.name}"`, graph: '' },
            ],
            publisherPeerId: 'peer-1',
          },
          { publisherOverride: fakePublisher as any },
        ),
      ).rejects.toThrow(testCase.message);
      expect(fakePublisher.publish).not.toHaveBeenCalled();
      expect(fakePublisher.clearPublishedSwmRoots).not.toHaveBeenCalled();
      expect(fakePublisher.clearRemainingSharedMemory).not.toHaveBeenCalled();
    }
  }, 60_000);

  it('no-op SWM share after VM publish does not re-arm async publish intent', async () => {
    const agent = await createAgent('NoopShareDoesNotRearmAsyncIntentBot');
    await registerGraph(agent, 'No-op Share Async Intent E2E');

    const name = 'noop-share-after-publish';
    const root = `${ENTITY_BASE}:noop-share-after-publish`;
    await writeDraft(agent, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"No-op Share After Publish"' },
    ]);
    const share = await shareReady(agent, name);

    const publish = await agent.publishFromFinalizedAssertion(CG_ID, name);
    expect(publish.status).toBe('confirmed');

    const author = agent.defaultAgentAddress ?? agent.peerId;
    const noopShare = await (agent as any).publisher.assertionPromote(CG_ID, name, author);
    expect(noopShare.promotedCount).toBe(0);
    expect(noopShare.promotedAllRoots).toBe(false);
    expect(noopShare.shareOperationId).toBeUndefined();

    const history = await agent.assertion.history(CG_ID, name);
    // VM retries are non-mutating and retain the original durable operation
    // identity for audit/replay; they do not create a new SWM operation.
    expect(history?.currentShareOperationId).toBe(share.shareOperationId);
    await expect(
      agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name),
    ).rejects.toMatchObject({ code: 'PUBLISH_NOT_FULL_SHARE' });
  }, 60_000);
});
