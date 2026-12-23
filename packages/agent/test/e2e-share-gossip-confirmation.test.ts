import { GraphManager } from '@origintrail-official/dkg-storage';
import { TripleStoreAsyncLiftPublisher, workspaceOperationSubject, resolveKnowledgeAssetWorkspaceHead, resolveKnowledgeAssetWorkspaceHeadPublicQuads, storeKnowledgeAssetOperationPublicQuads } from '@origintrail-official/dkg-publisher';
import { describe, expect, it, vi } from 'vitest';
import { assertionLifecycleUri, contextGraphMetaUri } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { CG_ID, ENTITY_BASE, createAgent, registerGraph, processIntent, shareReady, writeDraft } from './_helpers/memory-layers.js';

describe('synchronous VM confirmation while SWM gossip is still pending', () => {
  it.each(['synchronous', 'queued'])('retires only the consumed shared pointer before the delayed stamp returns (%s)', async mode => {
    const agent = await createAgent('SyncShareGossipBot');
    await registerGraph(agent, 'Sync Share Gossip E2E');
    const name = 'sync-gossip';
    const quad = (text: string) => [{ subject: `${ENTITY_BASE}:sync-gossip`,
      predicate: 'http://schema.org/name', object: JSON.stringify(text) }];
    await writeDraft(agent, name, quad('first'));
    await shareReady(agent, name);
    const first = await agent.publishFromFinalizedAssertion(CG_ID, name);
    expect(first.status).toBe('confirmed');
    await agent.assertion.pullFrom(CG_ID, name, 'vm', { onConflict: 'replace' });
    await agent.assertion.write(CG_ID, name, quad('second'));
    await agent.assertion.finalize(CG_ID, name);
    let release!: () => void, entered!: () => void;
    const gossip = new Promise<void>(resolve => { release = resolve; });
    const blocked = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(agent as any, 'publishWorkspaceGossip').mockImplementationOnce(async () => { entered(); await gossip; });
    // Older nodes left an explicit v1 pointer even when it matched VM.
    const owner = agent.defaultAgentAddress ?? agent.peerId;
    await agent.store.insert([{ subject: assertionLifecycleUri(CG_ID, owner, name),
      predicate: 'http://dkg.io/ontology/swmCurrentAssertion', graph: contextGraphMetaUri(CG_ID),
      object: JSON.stringify(ethers.hexlify(first.seal.merkleRoot).slice(2)) }]);
    const promotion = shareReady(agent, name);
    let root: string;
    try {
      await Promise.race([blocked, promotion.then(() => { throw Error('missing gossip'); })]);
      if (mode === 'queued') {
        const queue = new TripleStoreAsyncLiftPublisher(agent.store, {
          knowledgeAssetVmPublishHandler: {
            execute: ({ request, publishOptions }) => agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions),
          },
        });
        const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
        expect((await processIntent(queue, intent)).processed?.status).toBe('finalized');
        root = intent.sealMerkleRoot.slice(2);
      } else {
        const second = await agent.publishFromFinalizedAssertion(CG_ID, name);
        expect(second.status).toBe('confirmed');
        root = ethers.hexlify(second.seal.merkleRoot).slice(2);
      }
      expect((await agent.assertion.history(CG_ID, name)).swmCurrentAssertion).toBe(root);
      expect(root).not.toBe(ethers.hexlify(first.seal.merkleRoot).slice(2));
      const pointer = () => agent.store.query('SELECT ?root WHERE { GRAPH <' + contextGraphMetaUri(CG_ID)
        + '> { <' + assertionLifecycleUri(CG_ID, owner, name) + '> <http://dkg.io/ontology/swmCurrentAssertion> ?root } }');
      expect(await pointer()).toMatchObject({ bindings: [] });
      await agent.assertion.pullFrom(CG_ID, name, 'vm', { onConflict: 'replace' });
      await agent.assertion.write(CG_ID, name, quad('third'));
      await agent.assertion.finalize(CG_ID, name);
      let resume!: () => void, ready!: () => void;
      const paused = new Promise<void>(resolve => { ready = resolve; });
      const wait = new Promise<void>(resolve => { resume = resolve; });
      vi.spyOn(agent as any, 'publishWorkspaceGossip').mockImplementationOnce(async () => { ready(); await wait; });
      const next = shareReady(agent, name);
      let before;
      try {
        await Promise.race([paused, next.then(() => { throw Error('missing replacement gossip'); })]);
        before = await pointer();
        release();
        await promotion;
        expect(await pointer()).toEqual(before);
      } finally { resume(); await next; }
      expect(await pointer()).not.toEqual(before);
      const current = await agent.assertion.history(CG_ID, name);
      expect(current.vmCurrentAssertion).toBe(root);
      expect(current.swmCurrentAssertion).not.toBe(root);
    } finally { release(); await promotion; }
  });
});

it('pins the lifecycle operation before a synchronous mint drains equivalent workspace aliases', async () => {
  const agent = await createAgent('AliasShareBot');
  await registerGraph(agent, 'Equivalent operations');
  const name = 'alias-share';
  await writeDraft(agent, name, [{ subject: ENTITY_BASE + ':alias',
    predicate: 'http://schema.org/name', object: '"original"' }]);
  await shareReady(agent, name);
  const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
  const graphManager = new GraphManager(agent.store);
  const base = { store: agent.store, graphManager, contextGraphId: CG_ID, kaUal: intent.kaUal! };
  const head = (await resolveKnowledgeAssetWorkspaceHead(base))!;
  const { quads } = await resolveKnowledgeAssetWorkspaceHeadPublicQuads({ ...base, head });
  const alias = 'zz-ack-alias';
  await storeKnowledgeAssetOperationPublicQuads({
    ...base, shareOperationId: alias, assertionVersion: 1, quads, privateTripleCount: 0,
    publisherPeerId: head.publisherPeerId, accessPolicy: head.accessPolicy, allowedPeers: head.allowedPeers,
    agentAddress: intent.agentAddress!, timestamp: new Date(Date.now() + 1000),
  });
  await agent.store.insert([{
    subject: intent.kaUal!.toLowerCase() + '#dkg-swm-head',
    predicate: 'http://dkg.io/ontology/shareOperationId', object: JSON.stringify(alias),
    graph: graphManager.sharedMemoryMetaUri(CG_ID),
  }]);
  expect((await resolveKnowledgeAssetWorkspaceHead(base))?.shareOperationId).toBe(alias);
  const result = await agent.publishFromFinalizedAssertion(CG_ID, name);
  expect(result.status).toBe('confirmed');
  expect(await agent.publisher.hasSwmShareComplete(CG_ID, name, intent.agentAddress!)).toBe(false);
  expect(await agent.assertion.history(CG_ID, name)).toMatchObject({
    state: 'published', vmCurrentAssertion: ethers.hexlify(result.seal.merkleRoot).slice(2),
  });
});

it('lets a replacement publish after synchronous confirmation resumes its late marker cleanup', async () => {
  const agent = await createAgent('ReplacementShareBot');
  await registerGraph(agent, 'Replacement Share');
  const name = 'replacement';
  const quad = (text: string) => [{ subject: ENTITY_BASE + ':replacement',
    predicate: 'http://schema.org/name', object: JSON.stringify(text) }];
  await writeDraft(agent, name, quad('one'));
  await shareReady(agent, name);
  expect((await agent.publishFromFinalizedAssertion(CG_ID, name)).status).toBe('confirmed');
  const replace = async (text: string) => {
    await agent.assertion.pullFrom(CG_ID, name, 'vm', { onConflict: 'replace' });
    await agent.assertion.write(CG_ID, name, quad(text));
    await agent.assertion.finalize(CG_ID, name);
    await shareReady(agent, name);
  };
  await replace('two');
  const clear = agent.publisher.clearConfirmedShareMarker.bind(agent.publisher);
  let staged = false;
  const gate = vi.spyOn(agent.publisher, 'clearConfirmedShareMarker').mockImplementationOnce(async target => {
    await replace('three');
    staged = true;
    await clear(target);
  });
  const second = await agent.publishFromFinalizedAssertion(CG_ID, name);
  expect(gate).toHaveBeenCalledOnce();
  await expect(gate.mock.results[0]!.value).resolves.toBeUndefined();
  expect(staged).toBe(true);
  expect((await agent.assertion.history(CG_ID, name)).vmCurrentAssertion)
    .toBe(ethers.hexlify(second.seal.merkleRoot).slice(2));
  expect(await agent.publisher.hasSwmShareComplete(CG_ID, name, agent.defaultAgentAddress ?? agent.peerId)).toBe(true);
  const third = await agent.publishFromFinalizedAssertion(CG_ID, name);
  expect(third.status).toBe('confirmed');
  expect(String(third.seal.assertionVersion)).toBe('3');
}, 60_000);

it('retries a synchronous update with the same operation after a pre-submit failure', async () => {
  const agent = await createAgent('RetrySameShareBot');
  await registerGraph(agent, 'Retry Same Share');
  const name = 'retry-same';
  const quad = (text: string) => [{ subject: ENTITY_BASE + ':retry-same',
    predicate: 'http://schema.org/name', object: JSON.stringify(text) }];
  await writeDraft(agent, name, quad('one'));
  await shareReady(agent, name);
  await agent.publishFromFinalizedAssertion(CG_ID, name);
  await agent.assertion.pullFrom(CG_ID, name, 'vm', { onConflict: 'replace' });
  await agent.assertion.write(CG_ID, name, quad('two'));
  await agent.assertion.finalize(CG_ID, name);
  await agent.assertion.promote(CG_ID, name, { accessPolicy: 'ownerOnly' });
  const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
  const send = vi.spyOn(agent.publisher, 'updateKnowledgeAssetFromStagedSharedWorkingMemoryV1')
    .mockRejectedValueOnce(new Error('before submission'));
  await expect(agent.publishFromFinalizedAssertion(CG_ID, name)).rejects.toThrow('before submission');
  const head = await resolveKnowledgeAssetWorkspaceHead({
    store: agent.store, graphManager: new GraphManager(agent.store), contextGraphId: CG_ID, kaUal: intent.kaUal!,
  });
  expect.soft(head?.shareOperationId).toBe(intent.shareOperationId);
  expect.soft(head?.accessPolicy).toBe('ownerOnly');
  const retry = await agent.publishFromFinalizedAssertion(CG_ID, name);
  expect(retry.status).toBe('confirmed');
  expect(send).toHaveBeenCalledTimes(2);
});

it('clears the consumed full-share marker while preserving a draft opened before mint', async () => {
  const agent = await createAgent('OpenDraftBot');
  await registerGraph(agent, 'Open Draft');
  const name = 'mint-with-draft';
  const quad = { subject: ENTITY_BASE + ':open', predicate: 'http://schema.org/name', object: '"open"' };
  await writeDraft(agent, name, [quad]);
  await shareReady(agent, name);
  const publish = agent.publishFromSharedMemory.bind(agent);
  const gate = vi.spyOn(agent, 'publishFromSharedMemory').mockImplementationOnce(async (...args) => {
    await agent.assertion.pullFrom(CG_ID, name, 'swm', { onConflict: 'replace' });
    await agent.assertion.write(CG_ID, name, [{ ...quad, object: '"reopened edit"' }]);
    return publish(...args);
  });
  const result = await agent.publishFromFinalizedAssertion(CG_ID, name);
  expect(gate).toHaveBeenCalledOnce();
  expect(result.status).toBe('confirmed');
  expect(await agent.assertion.history(CG_ID, name)).toMatchObject({
    memoryLayer: 'WM', vmCurrentAssertion: ethers.hexlify(result.seal.merkleRoot).slice(2),
  });
  expect(await agent.assertion.query(CG_ID, name)).toContainEqual(expect.objectContaining({
    ...quad, object: '"reopened edit"',
  }));
  expect(await agent.publisher.hasSwmShareComplete(CG_ID, name, agent.defaultAgentAddress ?? agent.peerId)).toBe(false);
});

it.each(['default', 'legacy', 'write failure', 'confirmation read failure'])('keeps existing VM restrictions on a %s synchronous update', async mode => {
  const agent = await createAgent('RestrictedUpdateBot');
  await registerGraph(agent, 'Restricted Update');
  const name = 'restricted';
  const quad = (object: string) => [{ subject: ENTITY_BASE + ':restricted', predicate: 'http://schema.org/name', object }];
  await writeDraft(agent, name, quad('"first"'));
  await shareReady(agent, name);
  const first = await agent.publishFromFinalizedAssertion(CG_ID, name);
  const graph = contextGraphMetaUri(CG_ID);
  const predicate = 'http://dkg.io/ontology/accessPolicy';
  const subject = first.ual;
  const policy = { graph, predicate, subject };
  await agent.store.deleteByPattern(policy);
  await agent.store.insert([{ ...policy, object: '"ownerOnly"' }]);
  await agent.assertion.pullFrom(CG_ID, name, 'vm', { onConflict: 'replace' });
  await agent.assertion.write(CG_ID, name, quad('"updated"'));
  await agent.assertion.finalize(CG_ID, name);
  await shareReady(agent, name);
  const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
  const graphManager = new GraphManager(agent.store);
  if (mode === 'legacy') {
    await agent.store.deleteByPattern({ graph: graphManager.sharedMemoryMetaUri(CG_ID), predicate,
      subject: workspaceOperationSubject(CG_ID, intent.shareOperationId) });
  }
  const head = await resolveKnowledgeAssetWorkspaceHead({
    contextGraphId: CG_ID, kaUal: intent.kaUal!, store: agent.store, graphManager,
  });
  expect(head?.access.kind).toBe(mode === 'legacy' ? 'legacy-default' : 'persisted');
  expect(head?.accessPolicy).toBe('public');
  const fail = vi.fn(async (): Promise<never> => { throw new Error(mode); });
  if (mode === 'confirmation read failure') {
    const stamp = agent.publisher.stampQueuedPublication.bind(agent.publisher);
    vi.spyOn(agent.publisher, 'stampQueuedPublication').mockImplementationOnce(async (...args) => {
      const query = agent.store.query.bind(agent.store);
      const read = vi.spyOn(agent.store, 'query').mockImplementation((sparql, options) => {
        if (options?.source === 'publisher.graphMetadata.read' && !fail.mock.calls.length) return fail();
        return query(sparql, options);
      });
      try { await stamp(...args); } finally { read.mockRestore(); }
    });
  }
  if (mode === 'write failure') {
    vi.spyOn(agent as any, 'publishedNamedKaVmLifecycleWriter').mockImplementationOnce(fail);
  }
  const result = await agent.publishFromFinalizedAssertion(CG_ID, name);
  if (mode.endsWith('failure')) expect(fail).toHaveBeenCalledOnce();
  expect(result.status).toBe('confirmed');
  expect.soft(await agent.publisher.hasSwmShareComplete(CG_ID, name, intent.agentAddress!)).toBe(false);
  expect(await agent.store.query('SELECT ?policy WHERE { GRAPH <' + graph + '> { <' + subject
    + '> <' + predicate + '> ?policy } }')).toMatchObject({ bindings: [{ policy: '"ownerOnly"' }] });
});

it('rejects stale synchronous admission before mint when the lifecycle has changed', async () => {
  const agent = await createAgent('ChangedShareBot');
  await registerGraph(agent, 'Changed Share');
  const name = 'replaced-at-admission';
  await writeDraft(agent, name, [{ subject: ENTITY_BASE + ':changed',
    predicate: 'http://schema.org/name', object: '"first"' }]);
  await shareReady(agent, name);
  const submit = vi.spyOn(agent, 'publishFromSharedMemory');
  const current = agent.publisher.withCurrentPublishedShare.bind(agent.publisher);
  const gate = vi.spyOn(agent.publisher, 'withCurrentPublishedShare').mockImplementationOnce(async (target, write) => {
    const claim = { graph: contextGraphMetaUri(CG_ID), subject: assertionLifecycleUri(CG_ID, target.agentAddress, name),
      predicate: 'http://dkg.io/ontology/shareOperationId' };
    const intent = { ...claim, predicate: 'http://dkg.io/ontology/promoteOperationIntent' };
    const replacement = { version: 1, operationId: 'different-operation', timestampMs: 1,
      confirmationRequired: true, accessPolicy: 'public', allowedPeers: [] };
    await agent.store.deleteByPattern(claim);
    await agent.store.deleteByPattern(intent);
    await agent.store.insert([
      { ...claim, object: JSON.stringify(replacement.operationId) },
      { ...intent, object: JSON.stringify(JSON.stringify(replacement)) },
    ]);
    const head = await resolveKnowledgeAssetWorkspaceHead({
      store: agent.store, graphManager: new GraphManager(agent.store), contextGraphId: CG_ID, kaUal: target.graphScope.ual,
    });
    expect(head?.shareOperationId).toBe(target.shareOperationId);
    return current(target, write);
  });
  await expect(agent.publishFromFinalizedAssertion(CG_ID, name))
    .rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
  expect(gate).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
});

it.each(['missing', 'corrupt'])('validates an equivalent update when the preferred snapshot is %s', async mode => {
  const agent = await createAgent('AliasUpdateBot');
  await registerGraph(agent, 'Equivalent update');
  const name = 'alias-update';
  const quad = (object: string) => [{ subject: ENTITY_BASE + ':alias-update', predicate: 'http://schema.org/name', object }];
  await writeDraft(agent, name, quad('"first"'));
  await shareReady(agent, name);
  expect((await agent.publishFromFinalizedAssertion(CG_ID, name)).status).toBe('confirmed');
  await agent.assertion.pullFrom(CG_ID, name, 'vm', { onConflict: 'replace' });
  await agent.assertion.write(CG_ID, name, quad('"second"'));
  await agent.assertion.finalize(CG_ID, name);
  await shareReady(agent, name);
  const intent = await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name);
  const graphManager = new GraphManager(agent.store);
  const base = { store: agent.store, graphManager, contextGraphId: CG_ID, kaUal: intent.kaUal! };
  const head = (await resolveKnowledgeAssetWorkspaceHead(base))!;
  const { quads } = await resolveKnowledgeAssetWorkspaceHeadPublicQuads({ ...base, head });
  const alias = 'zz-update-ack-alias';
  await storeKnowledgeAssetOperationPublicQuads({
    ...base, shareOperationId: alias, assertionVersion: 2, quads, privateTripleCount: 0,
    publisherPeerId: head.publisherPeerId, accessPolicy: head.accessPolicy, allowedPeers: head.allowedPeers,
    agentAddress: intent.agentAddress!, timestamp: new Date(Date.now() + 1000),
  });
  await agent.store.insert([{
    subject: intent.kaUal!.toLowerCase() + '#dkg-swm-head',
    predicate: 'http://dkg.io/ontology/shareOperationId', object: JSON.stringify(alias),
    graph: graphManager.sharedMemoryMetaUri(CG_ID),
  }]);
  expect((await resolveKnowledgeAssetWorkspaceHead(base))?.shareOperationId).toBe(alias);
  const preferred = (await resolveKnowledgeAssetWorkspaceHead(base))!.operationAliases[0].snapshotLocator;
  if (preferred.kind !== 'graph') throw new Error('Expected graph fixture');
  await agent.store.deleteByPattern({ graph: preferred.graph });
  if (mode === 'corrupt') {
    await agent.store.insert([{ ...quads[0]!, object: '"different"', graph: preferred.graph }]);
    await expect(agent.publishFromFinalizedAssertion(CG_ID, name)).rejects.toThrow(/snapshot/i);
    expect(await agent.publisher.hasSwmShareComplete(CG_ID, name, intent.agentAddress!)).toBe(true);
    return;
  }
  const stage = vi.spyOn(agent.publisher, 'stageKnowledgeAssetSharedWorkingMemoryV1');
  const result = await agent.publishFromFinalizedAssertion(CG_ID, name);
  expect(result.status).toBe('confirmed');
  expect((await stage.mock.results[0]!.value).shareOperationId).toBe(intent.shareOperationId);
  expect(await agent.publisher.hasSwmShareComplete(CG_ID, name, intent.agentAddress!)).toBe(false);
});
