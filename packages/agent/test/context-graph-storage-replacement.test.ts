// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import { afterEach, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGAgent, createInMemoryContextGraphStorageDiscoveryStore } from '../src/index.js';
import type { ContextGraphSubscriptionRecord, SelectedVmReconcileCursorRecord } from '../src/dkg-agent-types.js';

const agents: DKGAgent[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const node of agents.splice(0)) await node.stop();
});

async function setup(selected = false) {
  const chain = new MockChainAdapter();
  const id = 'replacement';
  const nameHash = ethers.id(id);
  const store = createInMemoryContextGraphStorageDiscoveryStore();
  const { contextGraphId } = await chain.createOnChainContextGraph({ nameHash, accessPolicy: 0, publishPolicy: 1 });
  for (let n = 0; n < 610; n++) chain.advanceBlock();
  const page = await chain.readContextGraphStorageRange({ fromId: contextGraphId, maxIds: 1 });
  const retired = { ...page.entries[0]!, createdAt: page.entries[0]!.createdAt + 1 };
  const subscriptions = new Map<string, ContextGraphSubscriptionRecord>();
  const save = vi.fn(async (row: ContextGraphSubscriptionRecord) => { subscriptions.set(row.id, row); });
  let cursor: SelectedVmReconcileCursorRecord = {
    deploymentId: chain.deploymentId, contextGraphId: id, onChainContextGraphId: String(contextGraphId), nameHash, watermark: 19,
  };
  const boot = async () => {
    const node = await DKGAgent.create({
      name: 'Replacement' + agents.length, listenHost: '127.0.0.1', nodeRole: 'edge', chainAdapter: chain,
      rfc64CatalogActivation: { enabled: false }, contextGraphStorageDiscoveryStore: store,
      contextGraphSubscriptionStore: { save, loadAll: async () => [...subscriptions.values()],
        delete: async key => { subscriptions.delete(key); } },
      selectedVmReconcileCursorStore: {
        loadSelectedVmReconcileCursor: async () => cursor,
        saveSelectedVmReconcileCursor: async row => { cursor = row; },
      },
    });
    agents.push(node);
    await node.start();
    await node.awaitInitialChainPoll();
    if (selected) {
      const config = Reflect.get(node, 'config');
      config.rfc64CatalogExecutionPlan = { ...config.rfc64CatalogExecutionPlan, selectedAuthority: { [id]: 'public' } };
    }
    return node;
  };
  const node = await boot();
  if (!selected) node.subscribeToContextGraph(id);
  vi.spyOn(chain, 'readContextGraphStorageRange').mockResolvedValueOnce({
    ...page, entries: [retired], anchorBlockNumber: page.anchorBlockNumber + 1,
  });
  await node.discoverContextGraphsFromStorage();
  return { chain, id, node, page, retired, store, save, boot, cursor: () => cursor };
}

it('does not checkpoint a disputed timestamp supplied by a different backend', async () => {
  const { chain, node, page, store, retired } = await setup();
  vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry').mockResolvedValueOnce({ ...retired, createdAt: retired.createdAt + 1 });
  const signal = new AbortController().signal;
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0, signal });
  expect(await store.load()).toMatchObject({ entries: [{ createdAt: retired.createdAt }] });
  expect(chain.readCanonicalContextGraphStorageEntry).toHaveBeenCalledWith(BigInt(retired.contextGraphId), page.anchorBlockHash, signal);
});

it('retries the subscription reset after a failed save and restart', async () => {
  const { node, id, boot, save, store, retired } = await setup();
  const sub = node.setContextGraphSubscription(id, { ...node.getSubscribedContextGraphs().get(id)!, lastReconciledOrdinal: 19 });
  await node.persistDiscoveredContextGraphSubscriptionStrict(id, sub);
  save.mockRejectedValueOnce(new Error('cursor unavailable'));
  await expect(node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 })).rejects.toThrow('cursor unavailable');
  expect(await store.load()).toMatchObject({ entries: [{ createdAt: retired.createdAt }] });
  const restarted = await boot();
  await restarted.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect(restarted.getSubscribedContextGraphs().get(id)?.lastReconciledOrdinal).toBe(0);
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ id, lastReconciledOrdinal: 0 }));
});

it('resets a selected-only public graph without acquiring a subscription', async () => {
  const { node, id, boot, cursor } = await setup(true);
  expect(node.getSubscribedContextGraphs().get(id)).toBeUndefined();
  expect(cursor().watermark).toBe(19);
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  const restarted = await boot();
  const store = Reflect.get(restarted, 'config').selectedVmReconcileCursorStore;
  expect(await store.loadSelectedVmReconcileCursor()).toMatchObject({ contextGraphId: id, watermark: 0 });
  expect(restarted.getSubscribedContextGraphs().get(id)).toBeUndefined();
});
