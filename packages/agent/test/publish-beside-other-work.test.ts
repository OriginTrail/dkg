/** Publishes and updates of an asset beside other work on it, and what is left when one does not get through. */
import { withMaterializationLock, resolveKnowledgeAssetWorkspaceHead } from '@origintrail-official/dkg-publisher';
import { GraphManager } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { contextGraphId, hashOf, name, shareAndPublishFixture, wallet } from './_helpers/share-and-publish.js';

describe('a publish beside other work on the asset', () => {
  const { current, history, share, intent, edit, publishedFirst, directUpdate, queueOf, lifecycle, bare, kaIdOf, finalize } = shareAndPublishFixture();
  const D = 'http://dkg.io/ontology/';

  it('is recorded by the queue while something else holds the published copy, as the signing of the catalog does', async () => {
    const agent = await publishedFirst();
    await edit(agent, 'second', 'vm');
    await share(agent);
    const request = await intent(agent);
    const queue = queueOf(agent);
    await queue.enqueueKnowledgeAssetVmPublish(request);
    let release!: () => void;
    const signing = new Promise<void>(resolve => { release = resolve; });
    let held: Promise<void> | undefined;
    const write = (agent as any)._writeQueuedKnowledgeAssetVmPublishReceipt.bind(agent);
    (agent as any)._writeQueuedKnowledgeAssetVmPublishReceipt = async (...args: unknown[]) => {
      held = withMaterializationLock(lifecycle.graph, request.kaUal!, () => signing);
      return write(...args);
    };
    const job = queue.processNext('wallet');
    try {
      await vi.waitFor(async () => expect(await history(agent)).toMatchObject({ state: 'published', vmCurrentAssertion: bare(request.sealMerkleRoot) }), { timeout: 5_000 });
      expect(held).toBeDefined();
    } finally { release(); }
    await held;
    expect((await job)?.status).toBe('finalized');
  });

  it('that lands beside a finalized draft leaves the draft and the version that was shared before', async () => {
    const agent = await publishedFirst();
    const first = (await history(agent))!.vmCurrentAssertion!;
    await edit(agent, 'draft', 'vm');
    const draft = bare(ethers.hexlify((await finalize(agent)).merkleRoot));
    await expect(directUpdate(agent, await kaIdOf(agent), 'sent')).resolves.toMatchObject({ status: 'confirmed' });
    expect(await history(agent)).toMatchObject({ memoryLayer: 'WM', wmCurrentAssertion: draft, swmCurrentAssertion: first });
  });

  it('that is refused before it is sent keeps its share and the access of it, and goes through the next time', async () => {
    const agent = await publishedFirst();
    await edit(agent, 'second', 'vm');
    await agent.assertion.promote(contextGraphId, name, { authorAgentAddress: wallet.address, accessPolicy: 'ownerOnly' } as never);
    const request = await intent(agent);
    const send = vi.spyOn(current.chain, 'send').mockRejectedValueOnce(new Error('before submission'));
    await expect(agent.publishFromFinalizedAssertion(contextGraphId, name)).rejects.toThrow('before submission');
    expect(await resolveKnowledgeAssetWorkspaceHead({ store: current.store, graphManager: new GraphManager(current.store), contextGraphId, kaUal: request.kaUal! }))
      .toMatchObject({ shareOperationId: request.shareOperationId, accessPolicy: 'ownerOnly' });
    await expect(agent.publishFromFinalizedAssertion(contextGraphId, name)).resolves.toMatchObject({ status: 'confirmed' });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each(['by name', 'by the queue'])('%s holds back a direct update until its last step, and a direct update that failed does not hold back the next versions', async (way) => {
    const agent = await publishedFirst();
    await edit(agent, 'second', 'vm');
    await share(agent);
    const kaId = await kaIdOf(agent);
    const request = await intent(agent);
    const record = (agent as any).publishedNamedKaVmLifecycleWriter;
    let beside: unknown;
    (agent as any).publishedNamedKaVmLifecycleWriter = async (input: unknown) => {
      beside ??= await directUpdate(agent, kaId, 'direct').catch(error => error);
      return record(input);
    };
    if (way === 'by name') await expect(agent.publishFromFinalizedAssertion(contextGraphId, name)).resolves.toMatchObject({ status: 'confirmed' });
    else {
      const queue = queueOf(agent);
      await queue.enqueueKnowledgeAssetVmPublish(request);
      expect((await queue.processNext('wallet'))?.status).toBe('finalized');
    }
    expect(beside).toMatchObject({ code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS' });

    current.chain.has(ethers.getBytes(request.sealMerkleRoot), 2n);
    vi.spyOn(current.chain, 'send').mockRejectedValueOnce(new Error('rejected before broadcast'));
    await expect(directUpdate(agent, kaId, 'direct')).rejects.toThrow('rejected before broadcast');
    await edit(agent, 'third', 'vm');
    await expect(directUpdate(agent, kaId, 'direct')).resolves.toMatchObject({ status: 'confirmed' });
    await share(agent);
    expect(await intent(agent)).toMatchObject({ assertionVersion: '4' });
    await expect(agent.publishFromFinalizedAssertion(contextGraphId, name)).resolves.toMatchObject({ status: 'confirmed' });
  });

  it('whose last step is made up for after a stop leaves a draft opened since then in its place', async () => {
    const agent = await publishedFirst();
    await edit(agent, 'second', 'vm');
    await share(agent);
    const request = await intent(agent);
    const kaId = await kaIdOf(agent);
    const queue = queueOf(agent);
    await queue.enqueueKnowledgeAssetVmPublish(request);
    (agent as any)._stampQueuedKnowledgeAssetVmPublishedLifecycle = async () => { throw new Error('stopped'); };
    await queue.processNext('wallet');
    delete (agent as any)._stampQueuedKnowledgeAssetVmPublishedLifecycle;
    const draft = 'cb'.repeat(32);
    for (const field of ['wmCurrentAssertion', 'swmCurrentAssertion', 'memoryLayer']) await current.store.deleteByPattern({ ...lifecycle, predicate: D + field });
    await current.store.insert([
      { ...lifecycle, predicate: `${D}wmCurrentAssertion`, object: `"${draft}"` }, { ...lifecycle, predicate: `${D}memoryLayer`, object: '"WM"' }]);
    current.chain.has(ethers.getBytes(request.sealMerkleRoot), 2n);
    const txHash = hashOf(2);
    const block = { blockNumber: 7, blockHash: `0x${'cd'.repeat(32)}` };
    const ids = { batchId: kaId, startKAId: kaId, endKAId: kaId };
    current.chain.receipts.set(txHash, { txHash, ...block, txIndex: 0, merkleRoot: ethers.getBytes(request.sealMerkleRoot),
      publisherAddress: wallet.address, authorAddress: wallet.address, kaId, ...ids, assertionVersion: 2n } as never);
    await agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish({
      walletId: 'wallet', request, job: { jobId: 'job', status: 'broadcast' }, lookup: { operationKind: 'update', txHash },
      recovery: {
        inclusion: { txHash, ...block },
        finalization: { mode: 'published', txHash, ual: request.kaUal, batchId: `${kaId}`, startKAId: `${kaId}`, endKAId: `${kaId}`, publisherAddress: wallet.address },
        publishProof: { merkleRoot: request.sealMerkleRoot, authorAddress: wallet.address, txIndex: 0, operationKind: 'update', merkleRootCount: '2' },
      },
    } as never);
    expect(await history(agent)).toMatchObject({ memoryLayer: 'WM', wmCurrentAssertion: draft, vmCurrentAssertion: bare(request.sealMerkleRoot) });
  });
});
