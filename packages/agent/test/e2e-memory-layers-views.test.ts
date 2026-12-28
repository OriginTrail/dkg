import { describe, it, expect, vi } from 'vitest';
import {
  resolveKnowledgeAssetOperationPublicQuads,
  TripleStoreAsyncLiftPublisher,
} from '@origintrail-official/dkg-publisher';
import { GraphManager } from '@origintrail-official/dkg-storage';
import { createAgent, CG_ID, ENTITY_BASE, registerGraph, writeDraft } from './_helpers/memory-layers.js';

describe('Query views', () => {
  it('includeSharedMemory merges SWM data into query results', async () => {
    // Keep this local-only query fixture distinct from the on-chain fixtures in
    // this file: repeated registrations of CG_ID intentionally create an
    // ambiguous name hash, which is unrelated to the query-view behavior.
    const contextGraphId = 'memory-layers-query-views';
    const agent = await createAgent('ViewBot');
    await agent.createContextGraph({ id: contextGraphId, name: 'View E2E' });

    // Put data in canonical graph via publish
    await agent.publish(contextGraphId, [
      { subject: `${ENTITY_BASE}:canonical`, predicate: 'http://schema.org/name', object: '"Canonical"', graph: '' },
    ]);

    // Put data in SWM
    await agent.share(contextGraphId, [
      { subject: `${ENTITY_BASE}:shared`, predicate: 'http://schema.org/name', object: '"Shared"', graph: '' },
    ], { localOnly: true });

    // Default query (data graph only) — should see canonical
    const defaultResult = await agent.query(
      `SELECT ?s ?name WHERE { ?s <http://schema.org/name> ?name }`,
      contextGraphId,
    );
    const defaultSubjects = defaultResult.bindings.map((b: any) => b['s']);
    expect(defaultSubjects.some((s: string) => s.includes('canonical'))).toBe(true);

    // includeSharedMemory — should see both
    const mergedResult = await agent.query(
      `SELECT ?s ?name WHERE { ?s <http://schema.org/name> ?name }`,
      { contextGraphId, includeSharedMemory: true },
    );
    const mergedSubjects = mergedResult.bindings.map((b: any) => b['s']);
    expect(mergedSubjects.some((s: string) => s.includes('canonical'))).toBe(true);
    expect(mergedSubjects.some((s: string) => s.includes('shared'))).toBe(true);
  }, 15_000);


  /**
   * GH#2270 PR-3 r3 — the pre-send write-ahead must survive the REAL queued-agent handler, on
   * BOTH of its branches.
   *
   * Everything else in this chain proves the signal once it reaches `publisher.publish` /
   * `publisher.update`. Between the queue and those calls sits
   * `publishQueuedKnowledgeAssetVmPublish`, which rebuilds its option bag field by field — and a
   * field-by-field rebuild silently drops anything nobody thought to name. It HAD dropped it on
   * the update branch, so every named-KA update sent its transaction with nothing on disk
   * recording it. A stubbed handler cannot see that; this drives the real one, over a real chain,
   * and reads the persisted job.
   */
  it('records the signed nonce through the real queued handler, on create AND update [GH#2270]', async () => {
    const agent = await createAgent('WriteAheadBoundaryBot');
    await registerGraph(agent, 'Write-Ahead Boundary');

    const name = 'queued-writeahead-both-branches';
    const root = `${ENTITY_BASE}:queued-writeahead`;
    await writeDraft(agent, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"v1"' },
    ]);
    await agent.assertion.promote(CG_ID, name);

    const runQueued = async () => {
      const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
      const asyncPublisher = new TripleStoreAsyncLiftPublisher((agent as any).store, {
        knowledgeAssetVmPublishHandler: {
          preflight: async ({ request }) =>
            agent.preflightQueuedKnowledgeAssetVmPublishExecution(request),
          execute: async ({ request, publishOptions }) =>
            agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions),
        },
      });
      await asyncPublisher.enqueueKnowledgeAssetVmPublish(intent);
      return asyncPublisher.processNext('wallet-1');
    };

    // CREATE branch — no prior vmCurrentAssertion.
    const created = await runQueued();
    expect(created?.status).toBe('finalized');
    expect(created?.broadcast?.txHash).toMatch(/^0x[0-9a-f]+$/i);
    // The write-ahead fired with a REAL signed nonce, carried from the adapter through the agent.
    expect(typeof created?.broadcast?.nonce).toBe('number');
    expect(created!.broadcast!.nonce!).toBeGreaterThanOrEqual(0);
    expect((await agent.assertion.history(CG_ID, name))?.vmCurrentAssertion).toBeDefined();

    // UPDATE branch — the hop that actually dropped it. GH#2270 r4: `agent.update` stays REAL and
    // the double sits on the underlying PUBLISHER's update entry, so this row pins the whole
    // agent-side chain of custody — queued handler → the real `agent.update` preconditions → the
    // publisher — receiving the IDENTICAL callback. Prepare a real promoted UPDATE so its
    // immutable operation survives the native reuse boundary. The publisher double prevents send;
    // rejection-stops-the-send for the update path is proven at the publisher's own boundary in
    // `pre-broadcast-signal-await.test.ts`, and this row pins callback identity only.
    await agent.assertion.pullFrom(CG_ID, name, 'vm', { onConflict: 'replace' });
    await agent.assertion.write(CG_ID, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"v2"' },
    ]);
    await agent.assertion.finalize(CG_ID, name);
    await agent.assertion.promote(CG_ID, name);
    const intentForUpdate = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
    const updateSnapshot = await resolveKnowledgeAssetOperationPublicQuads({
      store: agent.store,
      graphManager: new GraphManager(agent.store),
      contextGraphId: CG_ID,
      shareOperationId: intentForUpdate.shareOperationId,
      kaUal: intentForUpdate.kaUal!,
      assertionVersion: intentForUpdate.assertionVersion!,
    });
    const realPublisher = (agent as any).publisher;
    const publisherUpdateSpy = vi.spyOn(realPublisher, 'updateKnowledgeAssetFromStagedSharedWorkingMemoryV1')
      .mockResolvedValue({ status: 'failed', kaManifest: [] } as never);
    const recorder = () => {};
    try {
      await agent.publishQueuedKnowledgeAssetVmPublish(
        intentForUpdate,
        {
          quads: updateSnapshot.quads,
          publisherPeerId: updateSnapshot.publisherPeerId,
          onBeforeBroadcast: recorder,
        } as never,
      ).catch(() => undefined);
      expect(publisherUpdateSpy).toHaveBeenCalled();
      const forwarded = (publisherUpdateSpy.mock.calls[0] as unknown[])[1] as { onBeforeBroadcast?: unknown };
      expect(forwarded.onBeforeBroadcast).toBe(recorder);
    } finally {
      publisherUpdateSpy.mockRestore();
    }
  }, 180_000);

  it('a rejecting write-ahead stops the queued publish from sending [GH#2270]', async () => {
    // Fail-closed across the same real boundary: if the durable record cannot be written, no
    // transaction may go out.
    const agent = await createAgent('WriteAheadBoundaryBot');
    await registerGraph(agent, 'Write-Ahead Boundary');

    const name = 'queued-writeahead-fail-closed';
    const root = `${ENTITY_BASE}:queued-writeahead-fail`;
    await writeDraft(agent, name, [
      { subject: root, predicate: 'http://schema.org/name', object: '"v1"' },
    ]);
    await agent.assertion.promote(CG_ID, name);
    const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);

    let signalled = 0;
    const result = await agent.publishQueuedKnowledgeAssetVmPublish(intent, {
      quads: [{ subject: root, predicate: 'http://schema.org/name', object: '"v1"', graph: '' }],
      publisherPeerId: 'queued-writeahead-fail',
      onBeforeBroadcast: () => {
        signalled += 1;
        throw new Error('could not persist the write-ahead');
      },
    } as never).catch((err: unknown) => err);

    // The handler reached the durable boundary and then refused to publish.
    expect(signalled).toBe(1);
    expect(result).toBeInstanceOf(Error);
    expect((await agent.assertion.history(CG_ID, name))?.vmCurrentAssertion).toBeUndefined();
  }, 180_000);
});
