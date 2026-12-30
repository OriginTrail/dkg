/**
 * An update that is queued for publishing before its share has ended. The share is complete on this node by then, and
 * still tells the other nodes; or the node stopped while it did.
 */
import { assertionLifecycleWriteLockKey, withKeyedLocks } from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import type { DKGAgent } from '../src/dkg-agent.js';
import { contextGraphId, name, shareAndPublishFixture, wallet } from './_helpers/share-and-publish.js';

describe('an update that is queued before its share has ended', () => {
  const { current, startNode, history, share, intent, edit, publishedFirst, queueOf, lifecycle, bare, finalize, pointer, holdGossip } = shareAndPublishFixture();

  /** The published asset has new content, whose share does not get further than the other nodes. */
  async function shareThatStillSends(agent: DKGAgent) {
    await edit(agent, 'second', 'vm');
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
    const agent = await publishedFirst();
    const first = (await history(agent))!.vmCurrentAssertion!;
    const sharing = await shareThatStillSends(agent);
    if (!namesOlder) await current.store.deleteByPattern({ ...lifecycle, predicate: 'http://dkg.io/ontology/swmCurrentAssertion' });
    expect(await pointer()).toEqual(namesOlder ? [`"${first}"`] : []);
    expect((await history(agent))!.swmCurrentAssertion).toBe(first);
    const request = await intent(agent);
    const root = bare(request.sealMerkleRoot);
    expect(request.swmCurrentAssertion).toBe(root);
    expect(await pointer()).toEqual([`"${root}"`]);
    const run = await queueIt(agent, request);
    expect(await run()).toBe('finalized');
    const published = await history(agent);
    expect(published).toMatchObject({ state: 'published', memoryLayer: 'VM', vmCurrentAssertion: root, swmCurrentAssertion: root });
    await sharing.end();
    expect(await history(agent)).toEqual(published);
    expect(await pointer()).toEqual([]);
    expect(current.chain.sent).toHaveLength(2);
  });

  it('is published when the share ends between the queue and its job', async () => {
    const agent = await publishedFirst();
    const sharing = await shareThatStillSends(agent);
    const run = await queueIt(agent);
    await sharing.end();
    expect(await run()).toBe('finalized');
  });

  it('is published after the node stopped in that time', async () => {
    await shareThatStillSends(await publishedFirst());
    const run = await queueIt(await startNode());
    expect(await run()).toBe('finalized');
  });

  it('is published when the other nodes could not be told', async () => {
    const agent = await publishedFirst();
    await edit(agent, 'second', 'vm');
    let run!: () => Promise<unknown>;
    (agent as any).publishWorkspaceGossip.mockImplementationOnce(async () => { run = await queueIt(agent); throw new Error('no peer answers'); });
    await expect(share(agent)).resolves.toMatchObject({ publishReady: true });
    expect(await run()).toBe('finalized');
  });

  it('is published once when the same share is sent a second time beside the first', async () => {
    const agent = await publishedFirst();
    const sharing = await shareThatStillSends(agent);
    const run = await queueIt(agent);
    await share(agent);
    await queueIt(agent);
    expect(await run()).toBe('finalized');
    await sharing.end();
    expect(current.chain.sent).toHaveLength(2);
  });

  it('gives way to a newer share, which is published instead', async () => {
    const agent = await publishedFirst();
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
    expect(current.chain.sent).toHaveLength(2);
  });

  it('does not make a shared version of a draft that was finalized in that time', async () => {
    const agent = await publishedFirst();
    await shareThatStillSends(agent);
    const run = await queueIt(agent);
    await edit(agent, 'third');
    const draft = bare(ethers.hexlify((await finalize(agent)).merkleRoot));
    const named = await pointer();
    await intent(agent).catch(() => undefined);
    expect(await pointer()).toEqual(named);
    expect(named).not.toEqual([`"${draft}"`]);
    expect(await run()).toBe('publish_intent_stale');
    expect(current.chain.sent).toHaveLength(1);
  });

  it('is published by the direct way as well, and only once', async () => {
    const agent = await publishedFirst();
    const sharing = await shareThatStillSends(agent);
    const run = await queueIt(agent);
    await expect(agent.publishFromFinalizedAssertion(contextGraphId, name)).resolves.toMatchObject({ status: 'confirmed' });
    expect(await run()).toBe('finalized');
    await sharing.end();
    expect(await pointer()).toEqual([]);
    expect(current.chain.sent).toHaveLength(2);
  });

  it('is not sent once its share is gone', async () => {
    const agent = await publishedFirst();
    await shareThatStillSends(agent);
    const run = await queueIt(agent);
    await agent.publisher.clearSwmShareComplete(contextGraphId, name, wallet.address);
    await expect(intent(agent)).rejects.toMatchObject({ code: 'PUBLISH_NOT_FULL_SHARE' });
    expect(await run()).toBe('publish_intent_stale');
    expect(current.chain.sent).toHaveLength(1);
  });

  it('leaves the record to whoever changes the asset at that moment', async () => {
    const agent = await publishedFirst();
    await shareThatStillSends(agent);
    const before = await pointer();
    const stamp = vi.spyOn(agent, '_stampPointerIfDivergedFromVm');
    await withKeyedLocks(agent['writeLocks'], [assertionLifecycleWriteLockKey(contextGraphId, name, wallet.address)], async () => {
      await expect(intent(agent)).resolves.toMatchObject({ kaUal: expect.any(String) });
    });
    expect(stamp).not.toHaveBeenCalled();
    expect(await pointer()).toEqual(before);
  });
});
