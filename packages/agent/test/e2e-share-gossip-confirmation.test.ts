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
