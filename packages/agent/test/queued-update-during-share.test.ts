/**
 * New content of an asset that is queued for publishing before its share has ended. The share is complete on this node by then, and
 * still tells the other nodes; or the node stopped while it did.
 */
import { assertionLifecycleWriteLockKey, generateSubGraphRegistration, withKeyedLocks } from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import type { DKGAgent } from '../src/dkg-agent.js';
import { contextGraphId, name, shareAndPublishFixture, wallet } from './_helpers/share-and-publish.js';

describe.each(['published', 'only shared'] as const)('new content of an asset that was %s before, queued before its share has ended,', (before) => {
  const { current, startNode, history, share, intent, edit, sharedFirst, publishedFirst, queueOf, lifecycle, bare, finalize, pointer, holdGossip } = shareAndPublishFixture();
  const isUpdate = before === 'published';
  const sentBefore = isUpdate ? 1 : 0;
  const assetBefore = isUpdate ? publishedFirst : sharedFirst;

  /** The asset has new content, whose share does not get further than the other nodes. */
  async function shareThatStillSends(agent: DKGAgent) {
    await edit(agent, 'second', isUpdate ? 'vm' : 'swm');
    const { reached, release } = holdGossip(agent);
    const shared = share(agent);
    await reached;
    return { end: async () => { release(); await shared; } };
  }
  const queueIt = async (agent: DKGAgent, request?: Awaited<ReturnType<typeof intent>>) => {
    const queue = queueOf(agent);
    await queue.enqueueKnowledgeAssetVmPublish(request ?? await intent(agent));
    return async () => { const job = await queue.processNext('wallet'); return job?.failure?.code ?? job?.status; };
  };

  it.each([[true], [false]])('is published, and the end of the share changes nothing (the record names the version shared before: %s)', async (namesOlder) => {
    const agent = await assetBefore();
    const first = (await history(agent))!.swmCurrentAssertion!;
    const sharing = await shareThatStillSends(agent);
    if (!namesOlder) await current.store.deleteByPattern({ ...lifecycle, predicate: 'http://dkg.io/ontology/swmCurrentAssertion' });
    expect(await pointer()).toEqual(namesOlder ? [`"${first}"`] : []);
    expect((await history(agent))!.swmCurrentAssertion).toBe(namesOlder || isUpdate ? first : undefined);
    const request = await intent(agent);
    const root = bare(request.sealMerkleRoot);
    // A record that names no version at all does not hold back the job.
    expect(request.swmCurrentAssertion).toBe(namesOlder || isUpdate ? root : undefined);
    expect(await pointer()).toEqual(namesOlder || isUpdate ? [`"${root}"`] : []);
    const run = await queueIt(agent, request);
    expect(await run()).toBe('finalized');
    const published = await history(agent);
    expect(published).toMatchObject({ state: 'published', memoryLayer: 'VM', vmCurrentAssertion: root, swmCurrentAssertion: root });
    await sharing.end();
    expect(await history(agent)).toEqual(published);
    expect(await pointer()).toEqual([]);
    expect(current.chain.sent).toHaveLength(sentBefore + 1);
  });

  it('is published when the share ends between the queue and its job', async () => {
    const agent = await assetBefore();
    const sharing = await shareThatStillSends(agent);
    const run = await queueIt(agent);
    await sharing.end();
    expect(await run()).toBe('finalized');
  });

  it('is published after the node stopped in that time', async () => {
    await shareThatStillSends(await assetBefore());
    const run = await queueIt(await startNode());
    expect(await run()).toBe('finalized');
  });

  it('is published when the other nodes could not be told', async () => {
    const agent = await assetBefore();
    await edit(agent, 'second', isUpdate ? 'vm' : 'swm');
    let run!: () => Promise<unknown>;
    (agent as any).publishWorkspaceGossip.mockImplementationOnce(async () => { run = await queueIt(agent); throw new Error('no peer answers'); });
    await expect(share(agent)).resolves.toMatchObject({ publishReady: true });
    expect(await run()).toBe('finalized');
  });

  it('is published once when the same share is sent a second time beside the first', async () => {
    const agent = await assetBefore();
    const sharing = await shareThatStillSends(agent);
    const run = await queueIt(agent);
    await share(agent);
    await queueIt(agent);
    expect(await run()).toBe('finalized');
    await sharing.end();
    expect(current.chain.sent).toHaveLength(sentBefore + 1);
  });

  it('gives way to a newer share, which is published instead', async () => {
    const agent = await assetBefore();
    const sharing = await shareThatStillSends(agent);
    const older = await queueIt(agent);
    await edit(agent, 'third');
    await share(agent);
    const newer = await intent(agent);
    expect(await older()).toBe('publish_intent_stale');
    const run = await queueIt(agent, newer);
    await sharing.end();
    expect(await pointer()).toEqual([`"${bare(newer.sealMerkleRoot)}"`]);
    expect(await run()).toBe('finalized');
    expect((await history(agent))!.vmCurrentAssertion).toBe(bare(newer.sealMerkleRoot));
    expect(current.chain.sent).toHaveLength(sentBefore + 1);
  });

  it('does not make a shared version of a draft that was finalized in that time', async () => {
    const agent = await assetBefore();
    await shareThatStillSends(agent);
    const run = await queueIt(agent);
    await edit(agent, 'third');
    const draft = bare(ethers.hexlify((await finalize(agent)).merkleRoot));
    const named = await pointer();
    await intent(agent).catch(() => undefined);
    expect(await pointer()).toEqual(named);
    expect(named).not.toEqual([`"${draft}"`]);
    expect(await run()).toBe('publish_intent_stale');
    expect(current.chain.sent).toHaveLength(sentBefore);
  });

  it('is published by the direct way as well, and only once', async () => {
    const agent = await assetBefore();
    const sharing = await shareThatStillSends(agent);
    const run = await queueIt(agent);
    await expect(agent.publishFromFinalizedAssertion(contextGraphId, name)).resolves.toMatchObject({ status: 'confirmed' });
    expect(await run()).toBe('finalized');
    await sharing.end();
    expect(await pointer()).toEqual([]);
    expect(current.chain.sent).toHaveLength(sentBefore + 1);
  });

  it('is not sent once its share is gone', async () => {
    const agent = await assetBefore();
    await shareThatStillSends(agent);
    const run = await queueIt(agent);
    await agent.publisher.clearSwmShareComplete(contextGraphId, name, wallet.address);
    await expect(intent(agent)).rejects.toMatchObject({ code: 'PUBLISH_NOT_FULL_SHARE' });
    expect(await run()).toBe('publish_intent_stale');
    expect(current.chain.sent).toHaveLength(sentBefore);
  });

  it('leaves the record to whoever changes the asset at that moment', async () => {
    const agent = await assetBefore();
    await shareThatStillSends(agent);
    const named = await pointer();
    const stamp = vi.spyOn(agent, '_stampPointerIfDivergedFromVm');
    await withKeyedLocks(agent['writeLocks'], [assertionLifecycleWriteLockKey(contextGraphId, name, wallet.address)], async () => {
      await expect(intent(agent)).resolves.toMatchObject({ kaUal: expect.any(String) });
    });
    expect(stamp).not.toHaveBeenCalled();
    expect(await pointer()).toEqual(named);
  });
});

describe('new content that is queued before its share has ended, when an earlier version was only shared,', () => {
  const { current, startNode, history, share, intent, edit, sharedFirst, holdGossip, pointer, bare } = shareAndPublishFixture();

  it('is accepted after the earlier share has expired beside the draft', async () => {
    const agent = await sharedFirst();
    const first = bare((await intent(agent)).sealMerkleRoot);
    await edit(agent, 'second');
    Object.assign(agent, { workspaceOwnedEntities: new Map() });
    agent['config'].sharedMemoryTtlMs = 60_000;
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 3_600_000);
    expect(await agent.cleanupExpiredSharedMemory()).toBeGreaterThan(0);
    clock.mockRestore();
    expect(await pointer()).toEqual([`"${first}"`]);
    const { reached } = holdGossip(agent);
    void share(agent);
    await reached;
    const request = await intent(agent);
    expect(await pointer()).toEqual([`"${bare(request.sealMerkleRoot)}"`]);
    await expect(agent.preflightQueuedKnowledgeAssetVmPublishExecution(request)).resolves.toEqual({ action: 'execute' });
  });

  it('is accepted in a sub-graph, and an asset of the same name outside of it keeps its record', async () => {
    const agent = await sharedFirst();
    const outside = await history(agent);
    const subGraphName = 'notes';
    const place = { subGraphName };
    await current.store.insert(generateSubGraphRegistration({ contextGraphId, subGraphName, createdBy: wallet.address, timestamp: new Date(0) }));
    const shareThere = async (label: string) => {
      await agent.assertion.write(contextGraphId, name, { public: { '@id': 'urn:there', 'urn:label': label } } as never, place);
      return agent.assertion.promote(contextGraphId, name, { ...place, authorAgentAddress: wallet.address } as never);
    };
    await agent.assertion.create(contextGraphId, name, place);
    await shareThere('first');
    await agent.assertion.pullFrom(contextGraphId, name, 'swm', { ...place, onConflict: 'replace' });
    const { reached } = holdGossip(agent);
    void shareThere('second');
    await reached;
    const request = await agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name, place);
    expect(request.swmCurrentAssertion).toBe(bare(request.sealMerkleRoot));
    await expect(agent.preflightQueuedKnowledgeAssetVmPublishExecution(request)).resolves.toEqual({ action: 'execute' });
    expect(await history(agent)).toEqual(outside);
  });

  it('writes nothing for the first share of an asset, which names no earlier version', async () => {
    const agent = await startNode();
    await agent.assertion.create(contextGraphId, name);
    await agent.assertion.write(contextGraphId, name, { public: { '@id': 'urn:asset', 'urn:label': 'first' } } as never);
    const { reached } = holdGossip(agent);
    void share(agent);
    await reached;
    const stamp = vi.spyOn(agent, '_stampPointerIfDivergedFromVm');
    const request = await intent(agent);
    expect(stamp).not.toHaveBeenCalled();
    expect(await pointer()).toEqual([]);
    await expect(agent.preflightQueuedKnowledgeAssetVmPublishExecution(request)).resolves.toEqual({ action: 'execute' });
  });
});
