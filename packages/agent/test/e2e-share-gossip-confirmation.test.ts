import { GraphManager } from '@origintrail-official/dkg-storage';
import { resolveKnowledgeAssetWorkspaceHead, resolveKnowledgeAssetWorkspaceHeadPublicQuads, storeKnowledgeAssetOperationPublicQuads } from '@origintrail-official/dkg-publisher';
import { describe, expect, it, vi } from 'vitest';
import { assertionLifecycleUri, contextGraphMetaUri } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { CG_ID, ENTITY_BASE, createAgent, registerGraph, shareReady, writeDraft } from './_helpers/memory-layers.js';

describe('synchronous VM confirmation while SWM gossip is still pending', () => {
  it('retires only the consumed shared pointer before the delayed stamp returns', async () => {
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
      const second = await agent.publishFromFinalizedAssertion(CG_ID, name);
      expect(second.status).toBe('confirmed');
      root = ethers.hexlify(second.seal.merkleRoot).slice(2);
      expect((await agent.assertion.history(CG_ID, name)).swmCurrentAssertion).toBe(root);
      expect(root).not.toBe(ethers.hexlify(first.seal.merkleRoot).slice(2));
    } finally { release(); await promotion; }
    expect(await agent.assertion.history(CG_ID, name)).toMatchObject({
      vmCurrentAssertion: root, swmCurrentAssertion: root,
    });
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
