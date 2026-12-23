// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import { resetDormantBinding } from '../src/context-graph-subscription-policy.js';
import { afterEach, expect, it, vi } from 'vitest';
import { ContextGraphLiveAuthorityUnsupportedError, MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGAgent, createInMemoryContextGraphStorageDiscoveryStore } from '../src/index.js';
import type { ContextGraphSubscriptionRecord, SelectedVmReconcileCursorRecord } from '../src/dkg-agent-types.js';

const agents: DKGAgent[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const node of agents.splice(0)) await node.stop();
});

async function setup(selected = false, mode?: 'unsaved' | 'same-time' | 'read-only' | 'detached' | 'listed') {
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
  const boot = async (maxRehydratedContextGraphSubscriptions?: number) => {
    const node = await DKGAgent.create({
      name: 'Replacement' + agents.length, listenHost: '127.0.0.1', nodeRole: 'edge', chainAdapter: chain,
      rfc64CatalogActivation: { enabled: false }, contextGraphStorageDiscoveryStore: store,
      maxRehydratedContextGraphSubscriptions,
      contextGraphSubscriptionStore: { save, loadAll: async () => [...subscriptions.values()],
        delete: async key => { subscriptions.delete(key); } },
      selectedVmReconcileCursorStore: {
        loadSelectedVmReconcileCursor: async () => cursor,
        ...((mode === 'read-only' || mode === 'listed') && { listSelectedVmCursorIds: async () => [id] }),
        saveSelectedVmReconcileCursor: mode === 'read-only' ? undefined : async row => { cursor = row; },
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
  const range = vi.spyOn(chain, 'readContextGraphStorageRange');
  if (mode === 'detached') {
    range.mockResolvedValueOnce({ ...page, anchorBlockHash: '0x' + 'ab'.repeat(32) });
    expect(await node.readContextGraphStorageIdDetached(retired.contextGraphId)).toMatchObject({ kind: 'entry' });
  } else if (mode === 'unsaved') {
    range.mockResolvedValueOnce({ ...page, entries: [retired], anchorBlockNumber: page.anchorBlockNumber - 1 });
    expect(await node.readContextGraphStorageIdDetached(retired.contextGraphId)).toMatchObject({ kind: 'entry' });
  } else {
    range.mockResolvedValueOnce(mode === 'same-time' ? { ...page, anchorBlockHash: '0x' + 'ab'.repeat(32) } : {
      ...page, entries: [retired], anchorBlockNumber: page.anchorBlockNumber + 1,
    });
    await node.discoverContextGraphsFromStorage();
  }
  return { chain, id, node, page, retired, store, subscriptions, save, boot, cursor: () => cursor };
}

it.each(['createdAt', 'active', 'publishPolicy', 'owner', 'publishAuthority', 'accessPolicy', 'nameHash'] as const)('preserves checkpoint and cursor on a disputed %s', async field => {
  const { chain, node, page, store, retired, cursor } = await setup(true);
  const actual = page.entries[0]!;
  const mismatch = {
    createdAt: retired.createdAt + 1, active: !actual.active, publishPolicy: actual.publishPolicy === 1 ? 0 : 1,
    owner: '0x' + 'cf'.repeat(20), publishAuthority: '0x' + 'bd'.repeat(20),
    accessPolicy: actual.accessPolicy === 0 ? 1 : 0, nameHash: ethers.id('unrelated'),
  };
  expect(mismatch[field]).not.toBe(actual[field]);
  vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry').mockResolvedValueOnce({ ...actual, [field]: mismatch[field] });
  const signal = new AbortController().signal;
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0, signal });
  expect(await store.load()).toMatchObject({ entries: [{ createdAt: retired.createdAt }] });
  expect(cursor().watermark).toBe(19);
  expect(chain.readCanonicalContextGraphStorageEntry).toHaveBeenCalledWith(BigInt(retired.contextGraphId), page.anchorBlockHash, signal);
});

it.each([true, false])('defers restoring pending progress during a checkpoint outage (listed cursor %s)', async listed => {
  const { node, id, boot, save, store, cursor, page } = await setup(listed, 'listed');
  if (listed) {
    const selected = Reflect.get(node, 'config').selectedVmReconcileCursorStore;
    vi.spyOn(selected, 'saveSelectedVmReconcileCursor').mockRejectedValueOnce(new Error('offline'));
  } else {
    const sub = node.setContextGraphSubscription(id, { ...node.getSubscribedContextGraphs().get(id)!, lastReconciledOrdinal: 19 });
    await node.persistDiscoveredContextGraphSubscriptionStrict(id, sub);
    save.mockRejectedValueOnce(new Error('offline'));
  }
  await expect(node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 })).rejects.toThrow('offline');
  const outage = vi.spyOn(store, 'load').mockRejectedValue(new Error('checkpoint offline'));
  const restarted = await boot();
  if (listed) vi.spyOn(restarted, 'isRfc64SelectedVmReconcileTargetAllowed').mockReturnValue(true);
  const resolve = () => listed ? restarted.resolveSelectedVmReconcileTarget(id, () => true) : restarted.resolveVmReconcileTarget(id);
  await expect(resolve()).rejects.toThrow('checkpoint offline');
  const slot = page.entries[0]!.contextGraphId;
  await expect(restarted.resolveContextGraphOnChainIdReference('#' + slot)).resolves.toMatchObject({ kind: 'unavailable' });
  const prior = Reflect.get(restarted, 'onChainContextGraphFacts').get(slot);
  await expect(restarted.readContextGraphStorageIdDetached(slot)).resolves.toMatchObject({ kind: 'unavailable' });
  expect(Reflect.get(restarted, 'onChainContextGraphFacts').get(slot)).toBe(prior);
  outage.mockRestore();
  await expect(resolve()).rejects.toThrow();
  await restarted.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect(listed ? cursor().watermark : restarted.getSubscribedContextGraphs().get(id)?.lastReconciledOrdinal).toBe(0);
});

it('retries the subscription reset after a failed save and restart', async () => {
  const { node, id, boot, save, store, retired } = await setup();
  const sub = node.setContextGraphSubscription(id, { ...node.getSubscribedContextGraphs().get(id)!, lastReconciledOrdinal: 19 });
  await node.persistDiscoveredContextGraphSubscriptionStrict(id, sub);
  save.mockRejectedValueOnce(new Error('cursor unavailable'));
  await expect(node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 })).rejects.toThrow('cursor unavailable');
  expect(await store.load()).toMatchObject({ entries: [{ createdAt: retired.createdAt }] });
  await expect(node.resolveVmReconcileTarget(id)).rejects.toThrow();
  const restarted = await boot();
  await expect(restarted.resolveVmReconcileTarget(id)).rejects.toThrow();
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

it('continues past an unsupported pinned read and re-proves it next refresh', async () => {
  const error = new ContextGraphLiveAuthorityUnsupportedError('canonical hash selector unavailable');
  const { chain, node, page, store, retired } = await setup();
  const next = { ...page.entries[0]!, contextGraphId: '2', nameHash: ethers.id('next') };
  vi.mocked(chain.readContextGraphStorageRange).mockResolvedValueOnce({
    ...page, latestId: 2n, nextId: 3n, entries: [page.entries[0]!, next],
  });
  const pinned = vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry').mockRejectedValueOnce(error);
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect(await store.load()).toMatchObject({ entries: [
    { createdAt: retired.createdAt }, { contextGraphId: '2', nameHash: next.nameHash },
  ] });
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect(pinned).toHaveBeenCalledTimes(2);
  expect((await store.load())?.entries[0]?.createdAt).toBe(page.entries[0]!.createdAt);
});

it('does not skip transient errors from a pinned read', async () => {
  const { chain, node, store, retired } = await setup();
  vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry').mockRejectedValueOnce(new Error('transport timeout'));
  await expect(node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 })).rejects.toThrow('transport timeout');
  expect(await store.load()).toMatchObject({ entries: [{ createdAt: retired.createdAt }] });
});

it.each(['issued', 'paused'])('the replacement reset wins over an %s selected cursor write', async mode => {
  const { node, id, boot, cursor } = await setup(true);
  vi.spyOn(node, 'isRfc64SelectedVmReconcileTargetAllowed').mockReturnValue(true);
  const target = await node.resolveSelectedVmReconcileTarget(id, () => true);
  const store = Reflect.get(node, 'config').selectedVmReconcileCursorStore;
  const save = store.saveSelectedVmReconcileCursor.bind(store);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const writes: number[] = [];
  store.saveSelectedVmReconcileCursor = async (row: SelectedVmReconcileCursorRecord) => {
    if (row.watermark !== 0) { entered(); await barrier; }
    writes.push(row.watermark);
    await save(row);
  };
  const persist = () => node.persistVmReconcileWatermark(id, 23, target);
  if (mode === 'issued') {
    const pending = persist();
    await started;
    // This passes the initial target check but waits behind the issued save.
    const queued = node.persistVmReconcileWatermark(id, 24, target);
    const resetting = node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
    try {
      await vi.waitFor(() => expect(Reflect.get(node, 'selectedVmReconcileCursors').has(id)).toBe(false));
      expect(writes).toEqual([]);
    } finally { release(); }
    await Promise.all([pending, queued, resetting]);
  } else {
    const pending = barrier.then(persist);
    await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
    release();
    await pending;
  }
  expect(writes).toEqual(mode === 'issued' ? [23, 0] : [0]);
  expect(cursor().watermark).toBe(0);
  const restarted = await boot();
  vi.spyOn(restarted, 'isRfc64SelectedVmReconcileTargetAllowed').mockReturnValue(true);
  expect((await restarted.resolveSelectedVmReconcileTarget(id, () => true)).cursor.watermark).toBe(0);
  expect(restarted.getSubscribedContextGraphs().get(id)).toBeUndefined();
});

it('requires canonical proof for a taller retired fork on refresh and restart', async () => {
  const { chain, node, boot, page, retired, store } = await setup();
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  const canonical = { createdAt: page.entries[0]!.createdAt };
  const pinned = vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry');
  const stale = { ...page, entries: [retired], anchorBlockNumber: page.anchorBlockNumber + 1,
    anchorBlockHash: ethers.id('retired fork') };
  for (const previous of [node, undefined]) {
    const current = previous ?? await boot();
    // The canonical lookup uses the unmodified mock chain, not the stale range RPC.
    vi.mocked(chain.readContextGraphStorageRange).mockResolvedValueOnce(stale);
    await current.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
    expect(Reflect.get(current, 'onChainContextGraphFacts').get(retired.contextGraphId)).toMatchObject(canonical);
    expect(await store.load()).toMatchObject({ entries: [{ ...canonical, forkFenced: true }] });
  }
  expect(pinned).toHaveBeenCalledTimes(2);
});

it.each(['load', 'reset'])('rejects an overlapping resolver paused in %s', async mode => {
  const { node, id, cursor } = await setup(true);
  vi.spyOn(node, 'isRfc64SelectedVmReconcileTargetAllowed').mockReturnValue(true);
  const resolve = () => node.resolveSelectedVmReconcileTarget(id, () => true);
  const reset = () => node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  const store = Reflect.get(node, 'config').selectedVmReconcileCursorStore;
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(r => { entered = r; });
  const barrier = new Promise<void>(r => { release = r; });
  if (mode === 'reset') {
    const save = store.saveSelectedVmReconcileCursor.bind(store);
    store.saveSelectedVmReconcileCursor = async (row: SelectedVmReconcileCursorRecord) => {
      entered();
      await barrier;
      await save(row);
    };
    const pending = reset();
    await started;
    try {
      expect(cursor().watermark).toBe(19);
      await expect(resolve()).rejects.toMatchObject({ name: 'VmReconcileQueueClosedError' });
    } finally { release(); await pending; }
  } else {
    const prior = cursor();
    vi.spyOn(store, 'loadSelectedVmReconcileCursor').mockImplementationOnce(async () => {
      entered();
      await barrier;
      return prior;
    });
    const pending = resolve();
    await started;
    try { await reset(); } finally { release(); }
    await expect(pending).rejects.toMatchObject({ name: 'VmReconcileQueueClosedError' });
  }
  expect(Reflect.get(node, 'selectedVmReconcileCursors').has(id)).toBe(false);
  expect((await resolve()).watermarkBefore).toBe(0);
});

it.each([1, 2])('defers an unproven replacement at the same or a higher height (+%s)', async delta => {
  const { chain, node, id, page, store, retired, save } = await setup();
  const prior = node.setContextGraphSubscription(id, { ...node.getSubscribedContextGraphs().get(id)!, lastReconciledOrdinal: 19 });
  await node.persistDiscoveredContextGraphSubscriptionStrict(id, prior);
  const before = await store.load();
  const pinned = vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry').mockResolvedValue(retired);
  vi.mocked(chain.readContextGraphStorageRange).mockResolvedValueOnce({ ...page, anchorBlockNumber: page.anchorBlockNumber + delta });
  save.mockClear();
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  vi.mocked(chain.readContextGraphStorageRange).mockResolvedValueOnce({ ...page, anchorBlockNumber: page.anchorBlockNumber + delta });
  expect(await node.readContextGraphStorageIdDetached(retired.contextGraphId)).toMatchObject({ kind: 'unavailable' });
  expect(Reflect.get(node, 'onChainContextGraphFacts').get(retired.contextGraphId)).toMatchObject({ createdAt: retired.createdAt });
  // The detached read must also prove a stable equal-height dispute.
  expect(pinned).toHaveBeenCalledTimes(2);
  expect(save).not.toHaveBeenCalled();
  expect(node.getSubscribedContextGraphs().get(id)).toMatchObject({ onChainId: prior.onChainId, lastReconciledOrdinal: 19 });
  expect((await store.load())?.entries).toEqual(before?.entries);
});

it('retries a selected-only reset after save failure across restart', async () => {
  const { node, id, boot, store, cursor, page, retired } = await setup(true);
  const selected = Reflect.get(node, 'config').selectedVmReconcileCursorStore;
  vi.spyOn(selected, 'saveSelectedVmReconcileCursor').mockRejectedValueOnce(new Error('reset offline'));
  await expect(node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 })).rejects.toThrow('reset offline');
  expect(cursor().watermark).toBe(19);
  expect(await store.load()).toMatchObject({ entries: [{ createdAt: retired.createdAt }] });
  vi.spyOn(node, 'isRfc64SelectedVmReconcileTargetAllowed').mockReturnValue(true);
  await expect(node.resolveSelectedVmReconcileTarget(id, () => true)).rejects.toThrow();
  const restarted = await boot();
  vi.spyOn(restarted, 'isRfc64SelectedVmReconcileTargetAllowed').mockReturnValue(true);
  await expect(restarted.resolveSelectedVmReconcileTarget(id, () => true)).rejects.toThrow();
  await restarted.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect((await restarted.resolveSelectedVmReconcileTarget(id, () => true)).watermarkBefore).toBe(0);
  expect(cursor().watermark).toBe(0);
  expect(await store.load()).toMatchObject({ entries: [{ createdAt: page.entries[0]!.createdAt, forkFenced: true }] });
});

it('does not seed the new slot from a binding retired during the checkpoint read', async () => {
  const { node, id } = await setup();
  const original = node.setContextGraphSubscription(id, { ...node.getSubscribedContextGraphs().get(id)!, lastReconciledOrdinal: 80 });
  const discovery = Reflect.get(node, 'contextGraphStorageDiscovery');
  let resume!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const ready = new Promise<void>(resolve => { started = resolve; });
  vi.spyOn(discovery, 'slotForkId').mockImplementationOnce(async () => { started(); await gate; });
  const target = node.resolveVmReconcileTarget(id);
  await Promise.race([ready, target.then(() => { throw new Error('checkpoint bypassed'); })]);
  try { node.setContextGraphSubscription(id, { ...original, onChainId: '15', lastReconciledOrdinal: 0 }); }
  finally { resume(); }
  await expect(target).rejects.toMatchObject({ name: 'VmReconcileQueueClosedError' });
  expect(Reflect.get(node, 'reconcileCursors').get(id)?.watermark ?? 0).toBe(0);
});

it('blocks a subscription resolver and prior target while the zero save is pending', async () => {
  const { node, id, boot, save } = await setup();
  const sub = node.setContextGraphSubscription(id, { ...node.getSubscribedContextGraphs().get(id)!, lastReconciledOrdinal: 19 });
  await node.persistDiscoveredContextGraphSubscriptionStrict(id, sub);
  const target = await node.resolveVmReconcileTarget(id);
  let allow!: () => void, checking!: () => void;
  const authority = new Promise<boolean>(resolve => { allow = () => resolve(true); });
  const inFlight = new Promise<void>(resolve => { checking = resolve; });
  vi.spyOn(node, 'canReadContextGraph').mockImplementationOnce(() => { checking(); return authority; });
  const resolving = node.resolveVmReconcileTarget(id);
  await inFlight;
  let release!: () => void, entered!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const persist = save.getMockImplementation()!;
  save.mockClear().mockImplementationOnce(async row => { entered(); await barrier; await persist(row); });
  const reset = node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  await Promise.race([started, reset.then(() => { throw new Error('missing reset'); })]);
  try {
    await expect(node.resolveVmReconcileTarget(id)).rejects.toMatchObject({ name: 'VmReconcileQueueClosedError' });
    await node.persistVmReconcileWatermark(id, 26, target);
  } finally { release(); await reset; allow(); }
  await expect(resolving).rejects.toMatchObject({ name: 'VmReconcileQueueClosedError' });
  expect((await node.resolveVmReconcileTarget(id)).watermarkBefore).toBe(0);
  expect(save.mock.calls.map(([row]) => row.lastReconciledOrdinal)).toEqual([0]);
  const restarted = await boot();
  expect(restarted.getSubscribedContextGraphs().get(id)?.lastReconciledOrdinal).toBe(0);
  expect((await restarted.resolveVmReconcileTarget(id)).watermarkBefore).toBe(0);
});

it.each([false, true, 'event', 'same-name event'] as const)('preserves capped subscription intent across replacement and restart (%s)', async mode => {
  const optOut = mode === true || mode === 'event';
  const { chain, node, id, subscriptions, boot } = await setup();
  const row = node.setContextGraphSubscription(id, { ...node.getSubscribedContextGraphs().get(id)!, lastReconciledOrdinal: 19 });
  await node.persistDiscoveredContextGraphSubscriptionStrict(id, row);
  const onChainHash = ethers.id('a-first');
  const first = await chain.createOnChainContextGraph({ nameHash: onChainHash, accessPolicy: 0, publishPolicy: 1 });
  node.subscribeToContextGraph('a-first');
  const active = node.setContextGraphSubscription('a-first', {
    ...node.getSubscribedContextGraphs().get('a-first')!, onChainId: String(first.contextGraphId), onChainHash,
  });
  await node.persistDiscoveredContextGraphSubscriptionStrict('a-first', active);
  const capped = await boot(1);
  expect(capped.getSubscribedContextGraphs().get(id)).toMatchObject({ subscribed: false, lastReconciledOrdinal: 19 });
  const saved = subscriptions.get(id)!;
  expect(saved.onChainId).toBeDefined();
  if (optOut) {
    // Change the mock registry itself so the range, pinned row, authority
    // snapshot and restart all see the same canonical opt-out.
    Reflect.get(chain, 'contextGraphs').get(BigInt(saved.onChainId!)).nameHash = ethers.ZeroHash;
  }
  if (mode === 'same-name event') {
    const accessPolicy = 1;
    Reflect.get(chain, 'contextGraphs').get(BigInt(saved.onChainId!)).accessPolicy = accessPolicy;
    capped.applyOnChainContextGraphObservation({
      contextGraphId: saved.onChainId!, nameHash: ethers.id(id), observedAtBlock: 1000, accessPolicy, publishPolicy: 1,
    }, { source: 'event' });
  } else if (mode === 'event') {
    capped.applyOnChainContextGraphObservation({
      contextGraphId: saved.onChainId!, nameHash: null, observedAtBlock: 1000, accessPolicy: 0, publishPolicy: 1,
    }, { source: 'event' });
  } else await capped.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  if (typeof mode === 'string') await vi.waitFor(() => expect(subscriptions.get(id)?.lastReconciledOrdinal).toBe(0));
  await capped.enqueueContextGraphSubscriptionPersistWrite(id, async () => {});
  expect(subscriptions.get(id)).toEqual({ ...saved, lastReconciledOrdinal: 0, ...(optOut && { onChainId: undefined }) });
  if (optOut) expect(capped.getSubscribedContextGraphs().get(id)?.onChainId).toBeUndefined();
  expect(capped.getSubscribedContextGraphs().get(id)).toMatchObject({ subscribed: false, lastReconciledOrdinal: 0 });
  const restarted = await boot();
  if (optOut) {
    // No authority survives opt-out. Keep the intent dormant until it can be admitted again.
    expect(restarted.getContextGraphSubscriptionRehydrationStatus()?.dormantReasons.authorityUnavailable).toContain(id);
    expect(restarted.getSubscribedContextGraphs().get(id)?.onChainId).toBeUndefined();
    expect(subscriptions.get(id)).toMatchObject({ subscribed: true, lastReconciledOrdinal: 0 });
    expect(subscriptions.get(id)?.onChainId).toBeUndefined();
  } else if (mode === 'same-name event') {
    // The replacement is private. Preserve the saved intent without
    // reactivating a node that has no membership on the new fork.
    expect(subscriptions.get(id)).toMatchObject({ onChainId: saved.onChainId, subscribed: true, lastReconciledOrdinal: 0 });
    expect(restarted.getSubscribedContextGraphs().get(id)).toMatchObject({ subscribed: false, lastReconciledOrdinal: 0 });
  } else {
    expect(restarted.getSubscribedContextGraphs().get(id)).toMatchObject({ subscribed: true, lastReconciledOrdinal: 0 });
  }
});

it('replays the subscription save after a partial reset of a selected and subscribed graph', async () => {
  const { node, id, boot, save, subscriptions, cursor, store, page, retired } = await setup(true);
  node.subscribeToContextGraph(id);
  const row = node.setContextGraphSubscription(id, { ...node.getSubscribedContextGraphs().get(id)!,
    onChainId: retired.contextGraphId, onChainHash: retired.nameHash!, lastReconciledOrdinal: 19 });
  await node.persistDiscoveredContextGraphSubscriptionStrict(id, row);
  save.mockRejectedValueOnce(new Error('second store offline'));
  await expect(node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 })).rejects.toThrow('second store offline');
  expect(cursor().watermark).toBe(0);
  expect(subscriptions.get(id)?.lastReconciledOrdinal).toBe(19);
  expect(await store.load()).toMatchObject({ entries: [{ createdAt: retired.createdAt }] });
  const restarted = await boot();
  await restarted.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect(cursor().watermark).toBe(0);
  expect(subscriptions.get(id)?.lastReconciledOrdinal).toBe(0);
  expect(await store.load()).toMatchObject({ entries: [{ createdAt: page.entries[0]!.createdAt }] });
});

it('carries a disputed hole across restart without hydrating its unverified candidate', async () => {
  const { node, chain, store, cursor, boot, retired } = await setup(true, 'unsaved');
  const pinned = vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry').mockRejectedValueOnce(
    new ContextGraphLiveAuthorityUnsupportedError('no hash selector'));
  await node.discoverContextGraphsFromStorage();
  expect(await store.load()).toMatchObject({ entries: [], pending: [retired.contextGraphId] });
  expect(cursor().watermark).toBe(19);
  const restarted = await boot();
  await restarted.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect(pinned).toHaveBeenCalledTimes(2);
  expect(cursor().watermark).toBe(0);
  expect(await store.load()).not.toHaveProperty('pending');
});

it('checks a detached slot anchor when the first page has identical facts at a different hash', async () => {
  const { node, chain, cursor } = await setup(true, 'detached');
  const pinned = vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry');
  await node.discoverContextGraphsFromStorage();
  expect(pinned).toHaveBeenCalledOnce();
  expect(cursor().watermark).toBe(0);
});

it('uses canonical proof for a different anchor at identical height and creation timestamp', async () => {
  const { node, chain, cursor } = await setup(true, 'same-time');
  const pinned = vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry');
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect(pinned).toHaveBeenCalledOnce();
  expect(cursor().watermark).toBe(0);
});

it('recovers a newer proven slot in a detached SDK read without moving the discovery cursor', async () => {
  const { node, cursor, retired, store, boot, page } = await setup(true, 'unsaved');
  expect(await node.readContextGraphStorageIdDetached(retired.contextGraphId)).toMatchObject({ kind: 'entry' });
  expect(cursor().watermark).toBe(0);
  expect(await store.load()).toMatchObject({ nextId: '1', entries: [{ forkFenced: true }] });
  const restarted = await boot();
  const facts = () => Reflect.get(restarted, 'onChainContextGraphFacts').get(retired.contextGraphId);
  const expected = { createdAt: page.entries[0]!.createdAt };
  expect(facts()).toMatchObject(expected);
  restarted.applyOnChainContextGraphObservation({ ...retired, observedAtBlock: page.anchorBlockNumber + 1 }, { source: 'event' });
  expect(facts()).toMatchObject(expected);
});

it('resets a saved subscription missing from the live map before checkpointing a fork', async () => {
  const { node, id, subscriptions, boot } = await setup(false, 'same-time');
  const sub = node.setContextGraphSubscription(id, { ...node.getSubscribedContextGraphs().get(id)!, lastReconciledOrdinal: 19 });
  await node.persistDiscoveredContextGraphSubscriptionStrict(id, sub);
  const saved = subscriptions.get(id)!;
  // A transient boot read omitted the saved intent. It is readable again
  // during discovery, before subscription rehydration is retried.
  subscriptions.delete(id);
  const missing = await boot();
  subscriptions.set(id, saved);
  expect(missing.getSubscribedContextGraphs().has(id)).toBe(false);
  await missing.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect(subscriptions.get(id)).toEqual({ ...saved, lastReconciledOrdinal: 0 });
  expect(missing.getSubscribedContextGraphs().has(id)).toBe(false);
  expect((await boot()).getSubscribedContextGraphs().get(id)).toMatchObject({ subscribed: true, lastReconciledOrdinal: 0 });
});

it('installs the saved zero in the active subscription on a same-identity fork', async () => {
  const { node, id, subscriptions } = await setup(false, 'same-time');
  const sub = node.setContextGraphSubscription(id, { ...node.getSubscribedContextGraphs().get(id)!, lastReconciledOrdinal: 19 });
  await node.persistDiscoveredContextGraphSubscriptionStrict(id, sub);
  expect((await node.resolveVmReconcileTarget(id)).watermarkBefore).toBe(19);
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect(subscriptions.get(id)?.lastReconciledOrdinal).toBe(0);
  expect(node.getSubscribedContextGraphs().get(id)?.lastReconciledOrdinal).toBe(0);
  expect((await node.resolveVmReconcileTarget(id)).watermarkBefore).toBe(0);
});

it.each(['deferred', 'timeout', 'reset failed', 'detached timeout'])(
  'retains a competing hash past restart and a higher anchor (%s)', async failure => {
  const { node, chain, store, cursor, boot, retired } = await setup(true, 'same-time');
  const pinned = vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry');
  if (failure === 'deferred') {
    pinned.mockResolvedValueOnce(retired);
    await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  } else {
    if (failure === 'reset failed') {
      const selected = Reflect.get(node, 'config').selectedVmReconcileCursorStore;
      vi.spyOn(selected, 'saveSelectedVmReconcileCursor').mockRejectedValueOnce(new Error(failure));
    } else if (failure === 'timeout') {
      pinned.mockRejectedValueOnce(new Error(failure));
    }
    if (failure === 'detached timeout') {
      const budgets = Reflect.get(node, 'chainAuthorityReadBudgets');
      Reflect.set(node, 'chainAuthorityReadBudgets', { ...budgets, coldResolutionTimeoutMs: 100 });
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const read = chain.readCanonicalContextGraphStorageEntry.bind(chain);
      const exact = await read(BigInt(retired.contextGraphId), (await chain.readContextGraphStorageRange({
        fromId: BigInt(retired.contextGraphId), maxIds: 1,
      })).anchorBlockHash);
      pinned.mockClear().mockImplementationOnce(async () => { await gate; return exact; });
      expect(await node.readContextGraphStorageIdDetached(retired.contextGraphId)).toMatchObject({ kind: 'unavailable' });
      expect(pinned.mock.calls[0]?.[2]?.aborted).toBe(true);
      const before = await store.load();
      release();
      await new Promise(resolve => setImmediate(resolve));
      expect(await store.load()).toEqual(before);
    } else {
      await expect(node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 })).rejects.toThrow(failure);
    }
  }
  expect(await store.load()).toMatchObject({ entries: [{ contextGraphId: retired.contextGraphId }], pending: [retired.contextGraphId] });
  expect(cursor().watermark).toBe(19);
  chain.advanceBlock();
  const restarted = await boot();
  await restarted.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect(pinned).toHaveBeenCalledTimes(2);
  expect(cursor().watermark).toBe(0);
  expect(await store.load()).not.toHaveProperty('pending');
});

it('reconciles a pre-existing conflicting event at equal height via a detached proof', async () => {
  const { node, chain, page, retired, cursor } = await setup(true, 'unsaved');
  node.applyOnChainContextGraphObservation({ ...retired, observedAtBlock: page.anchorBlockNumber }, { source: 'event' });
  const pinned = vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry');
  expect(await node.readContextGraphStorageIdDetached(retired.contextGraphId)).toMatchObject({ kind: 'entry' });
  expect(pinned).toHaveBeenCalledOnce();
  expect(cursor().watermark).toBe(0);
});

it('defers a retired read-only watermark when the checkpoint cannot load and retries after recovery', async () => {
  const { node, cursor, boot, id, store } = await setup(true, 'read-only');
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect(cursor().watermark).toBe(19);
  const load = vi.spyOn(store, 'load').mockRejectedValue(new Error('checkpoint offline'));
  const reopened = await boot();
  vi.spyOn(reopened, 'isRfc64SelectedVmReconcileTargetAllowed').mockReturnValue(true);
  await expect(reopened.resolveSelectedVmReconcileTarget(id, () => true)).rejects.toThrow('checkpoint offline');
  load.mockRestore();
  expect((await reopened.resolveSelectedVmReconcileTarget(id, () => true)).watermarkBefore).toBe(0);
  expect(cursor().watermark).toBe(19);
});

it('never restores non-resettable selected progress after a replacement', async () => {
  const { node, cursor, boot, id } = await setup(true, 'read-only');
  vi.spyOn(node, 'isRfc64SelectedVmReconcileTargetAllowed').mockReturnValue(true);
  expect((await node.resolveSelectedVmReconcileTarget(id, () => true)).watermarkBefore).toBe(19);
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect(cursor().watermark).toBe(19);
  for (const agent of [node, await boot()]) {
    vi.spyOn(agent, 'isRfc64SelectedVmReconcileTargetAllowed').mockReturnValue(true);
    expect((await agent.resolveSelectedVmReconcileTarget(id, () => true)).watermarkBefore).toBe(0);
  }
});

it('does not merge a taller retired fork after proof, but accepts later canonical mutable facts', async () => {
  const { node, page, chain, store } = await setup(true, 'same-time');
  const refresh = () => node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  await refresh();
  const current = page.entries[0]!;
  const facts = () => Reflect.get(node, 'onChainContextGraphFacts').get(current.contextGraphId);
  expect(facts().active).toBe(true);
  vi.mocked(chain.readContextGraphStorageRange).mockResolvedValueOnce({
    ...page, anchorBlockNumber: page.anchorBlockNumber + 5, anchorBlockHash: ethers.id('stale'),
    entries: [{ ...current, active: false }],
  });
  await refresh();
  expect(facts().active).toBe(true);
  expect(await store.load()).toMatchObject({ entries: [{ forkFenced: true, active: true, observedAtBlock: page.anchorBlockNumber }] });
  Reflect.get(chain, 'contextGraphs').get(BigInt(current.contextGraphId)).active = false;
  chain.advanceBlock();
  await refresh();
  expect(facts().active).toBe(false);
  expect(await store.load()).toMatchObject({ entries: [{ forkFenced: true, active: false, observedAtBlock: page.anchorBlockNumber + 1 }] });
});

it('proves a stable lower detached conflict before serving a cached entry', async () => {
  const { node, cursor, chain, page, retired, store } = await setup(true);
  const pinned = vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry');
  expect(await node.readContextGraphStorageIdDetached(retired.contextGraphId)).toMatchObject({ kind: 'entry' });
  expect(pinned).toHaveBeenCalledWith(BigInt(retired.contextGraphId), page.anchorBlockHash, expect.any(AbortSignal));
  expect(cursor().watermark).toBe(0);
  expect(await store.load()).toMatchObject({ entries: [{ createdAt: page.entries[0]!.createdAt, forkFenced: true }] });
});

it('preserves a saved binding and progress when an orphan creation log opts out', async () => {
  const { node, chain, subscriptions, id, retired, page } = await setup();
  const row = node.setContextGraphSubscription(id, { ...node.getSubscribedContextGraphs().get(id)!, lastReconciledOrdinal: 19 });
  await node.persistDiscoveredContextGraphSubscriptionStrict(id, row);
  const read = vi.mocked(chain.readContextGraphStorageRange);
  read.mockClear().mockResolvedValueOnce({ ...page, entries: [retired], anchorBlockNumber: page.anchorBlockNumber + 1 });
  node.applyOnChainContextGraphObservation({ ...retired, nameHash: null, observedAtBlock: 1000 }, { source: 'event' });
  expect(node.getSubscribedContextGraphs().get(id)).toMatchObject({ onChainId: retired.contextGraphId, lastReconciledOrdinal: 19 });
  await vi.waitFor(() => expect(read).toHaveBeenCalled());
  await node.enqueueContextGraphSubscriptionPersistWrite(id, async () => {});
  expect(subscriptions.get(id)).toMatchObject({ onChainId: retired.contextGraphId, lastReconciledOrdinal: 19 });
});

it.each(['same', 'missing', 'not final', 'replaced'].flatMap(state => [false, true].map(pending => ({ state, pending }))))(
  'checks the saved higher anchor before a shorter fenced refresh ($state, pending: $pending)', async ({ state, pending }) => {
  const canonical = state !== 'replaced';
  const { node, chain, subscriptions, store, id, page } = await setup(false, 'same-time');
  const refresh = () => node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  await refresh();
  const row = node.setContextGraphSubscription(id, { ...node.getSubscribedContextGraphs().get(id)!, lastReconciledOrdinal: 19 });
  await node.persistDiscoveredContextGraphSubscriptionStrict(id, row);
  if (pending) {
    // A competing identity could not be proved. The next provider serves
    // the original identity at a finalized height before its active flag changed.
    vi.mocked(chain.readContextGraphStorageRange).mockResolvedValueOnce({
      ...page, entries: [{ ...page.entries[0]!, createdAt: page.entries[0]!.createdAt + 1 }],
      anchorBlockNumber: page.anchorBlockNumber + 1, anchorBlockHash: ethers.id('disputed'),
    });
    vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry')
      .mockRejectedValueOnce(new ContextGraphLiveAuthorityUnsupportedError('pending'));
    await refresh();
    expect(await store.load()).toMatchObject({ pending: [page.entries[0]!.contextGraphId] });
  }
  const lower = { ...page.entries[0]!, active: false };
  const anchorBlockHash = '0x' + 'cc'.repeat(32);
  vi.mocked(chain.readContextGraphStorageRange).mockResolvedValueOnce({
    ...page, entries: [lower], anchorBlockHash, anchorBlockNumber: page.anchorBlockNumber - 1,
  });
  vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry').mockResolvedValueOnce(lower);
  vi.spyOn(chain, 'readContextGraphBlockHash').mockResolvedValueOnce(
    state === 'same' ? page.anchorBlockHash : state === 'missing' ? null : ethers.id('confirmed different block'));
  vi.spyOn(chain, 'isReceiptBlockFinalAndCanonical').mockImplementation(async ({ blockHash }) =>
    blockHash === anchorBlockHash || state === 'replaced');
  await refresh();
  expect(subscriptions.get(id)?.lastReconciledOrdinal).toBe(canonical ? 19 : 0);
  expect(Reflect.get(node, 'onChainContextGraphFacts').get(lower.contextGraphId).active).toBe(canonical);
  expect(await store.load()).toMatchObject({ entries: [{
    active: canonical, observedAtBlock: page.anchorBlockNumber - (canonical ? 0 : 1),
  }] });
});

it('zeros both selected cursor keys on a canonical change of graph name', async () => {
  const { node, chain, id, page, boot, cursor } = await setup(true);
  const incoming = 'incoming';
  const nameHash = ethers.id(incoming);
  const rows = new Map([cursor(), { ...cursor(), contextGraphId: incoming, nameHash, watermark: 23 }]
    .map(row => [row.contextGraphId, row] as const));
  function configure(agent: DKGAgent) {
    const config = Reflect.get(agent, 'config');
    config.rfc64CatalogExecutionPlan = { ...config.rfc64CatalogExecutionPlan,
      selectedAuthority: { [id]: 'public', [incoming]: 'public' } };
    config.selectedVmReconcileCursorStore = {
      loadSelectedVmReconcileCursor: async (_deployment: string, key: string) => rows.get(key),
      saveSelectedVmReconcileCursor: async (row: SelectedVmReconcileCursorRecord) => { rows.set(row.contextGraphId, row); },
    };
    vi.spyOn(agent, 'isRfc64SelectedVmReconcileTargetAllowed').mockReturnValue(true);
  }
  configure(node);
  Reflect.get(chain, 'contextGraphs').get(BigInt(page.entries[0]!.contextGraphId)).nameHash = nameHash;
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect(rows.get(id)).toMatchObject({ watermark: 0, nameHash: ethers.id(id) });
  expect(rows.get(incoming)).toMatchObject({ watermark: 0, nameHash });
  const restarted = await boot();
  configure(restarted);
  expect((await restarted.resolveSelectedVmReconcileTarget(incoming, () => true)).watermarkBefore).toBe(0);
});

it('checks continuity on a taller identical replacement before overwriting the saved hash', async () => {
  const { node, chain, cursor, page, store } = await setup(true, 'same-time');
  chain.advanceBlock();
  const history = vi.spyOn(chain, 'readContextGraphBlockHash');
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect(history).toHaveBeenCalledWith(page.anchorBlockNumber, undefined,
    { height: page.anchorBlockNumber + 1, hash: expect.any(String) });
  expect(cursor().watermark).toBe(0);
  expect(await store.load()).toMatchObject({ entries: [{ observedAtBlock: page.anchorBlockNumber + 1, forkFenced: true }] });
});

it('resets a deselected durable cursor before reselection without creating intent', async () => {
  const { node, boot, chain, id, subscriptions, cursor } = await setup(true);
  const config = Reflect.get(node, 'config');
  config.rfc64CatalogExecutionPlan = { ...config.rfc64CatalogExecutionPlan, selectedAuthority: {} };
  const list = vi.fn(async () => [id]);
  config.selectedVmReconcileCursorStore = { ...config.selectedVmReconcileCursorStore, listSelectedVmCursorIds: list };
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect(list).toHaveBeenCalledWith(chain.deploymentId, cursor().onChainContextGraphId);
  expect(cursor().watermark).toBe(0);
  expect(subscriptions.has(id)).toBe(false);
  const restarted = await boot();
  vi.spyOn(restarted, 'isRfc64SelectedVmReconcileTargetAllowed').mockReturnValue(true);
  expect((await restarted.resolveSelectedVmReconcileTarget(id, () => true)).watermarkBefore).toBe(0);
  expect(subscriptions.has(id)).toBe(false);
});

it('drains delayed live conflict reads and discards their results during shutdown', async () => {
  const { node, chain, page, cursor, store, retired } = await setup(true);
  const before = await store.load();
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let readSignal: AbortSignal | undefined;
  vi.mocked(chain.readContextGraphStorageRange).mockImplementationOnce(async ({ signal }) => {
    readSignal = signal;
    entered();
    await held;
    return page;
  });
  node.applyOnChainContextGraphObservation({ ...page.entries[0]!, observedAtBlock: page.anchorBlockNumber }, { source: 'event' });
  await started;
  const lifetime = Reflect.get(node, 'workLifetime');
  lifetime.close();
  expect(readSignal?.aborted).toBe(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(lifetime.physicalRuns.size).toBeGreaterThan(0);
  resume();
  await lifetime.drain();
  expect(cursor().watermark).toBe(19);
  expect(await store.load()).toEqual(before);
  expect(Reflect.get(node, 'onChainContextGraphFacts').get(retired.contextGraphId).createdAt).toBe(retired.createdAt);
});

it('refreshes a legacy range-only adapter without letting a renamed slot through', async () => {
  const { node, chain, page, store } = await setup(true, 'same-time');
  const refresh = () => node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  Object.assign(chain, { readContextGraphBlockHash: undefined, readCanonicalContextGraphStorageEntry: undefined });
  const read = vi.mocked(chain.readContextGraphStorageRange);
  const active = { ...page.entries[0]!, active: false };
  read.mockResolvedValueOnce({ ...page, entries: [active], anchorBlockNumber: page.anchorBlockNumber + 1 });
  await refresh();
  expect(await store.load()).toMatchObject({ entries: [{ active: false, observedAtBlock: page.anchorBlockNumber + 1 }] });
  read.mockResolvedValueOnce({ ...page, entries: [{ ...active, nameHash: ethers.id('different') }],
    anchorBlockHash: ethers.id('later'), anchorBlockNumber: page.anchorBlockNumber + 2 });
  await refresh();
  expect(await store.load()).toMatchObject({ entries: [{ nameHash: active.nameHash }], pending: [active.contextGraphId] });
});

it('clears a rejected fork on a confirmed exact return without resetting a healthy watermark', async () => {
  const { node, chain, page, store, cursor, retired } = await setup(true);
  const refresh = () => node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  const unsupported = vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry')
    .mockRejectedValue(new ContextGraphLiveAuthorityUnsupportedError('no canonical selector'));
  await refresh();
  expect(await store.load()).toMatchObject({ pending: [retired.contextGraphId] });
  vi.mocked(chain.readContextGraphStorageRange).mockResolvedValueOnce({
    ...page, entries: [retired], anchorBlockNumber: page.anchorBlockNumber + 1,
  });
  await refresh();
  expect(await store.load()).not.toHaveProperty('pending');
  expect(unsupported).toHaveBeenCalledTimes(1);
  expect(cursor().watermark).toBe(19);
});

it('keeps numeric resolution unavailable during a failed rename reset, without changing local lookup', async () => {
  const { node, chain, page, id, save } = await setup();
  const slot = page.entries[0]!.contextGraphId;
  const ref = '#' + slot;
  const nameHash = ethers.id('renamed');
  const before = node.lookupContextGraphOnChainIdReference(ref);
  expect(node.getSubscribedContextGraphs().has(id)).toBe(true);
  Reflect.get(chain, 'contextGraphs').get(BigInt(slot)).nameHash = nameHash;
  save.mockRejectedValueOnce(new Error('pause rename'));
  await expect(node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 })).rejects.toThrow('pause rename');
  expect(node.lookupContextGraphOnChainIdReference(ref)).toEqual(before);
  save.mockRejectedValueOnce(new Error('retry later'));
  expect(await node.resolveContextGraphOnChainIdReference(ref)).toMatchObject({ kind: 'unavailable' });
  expect(await node.resolveContextGraphOnChainIdReference(ref)).toMatchObject({ kind: 'resolved', contextGraphId: nameHash });
});

it('does not carry a retired cursor across deselection in a load/save-only SDK store', async () => {
  const { node, boot, id, cursor, store } = await setup(true);
  const config = Reflect.get(node, 'config');
  config.rfc64CatalogExecutionPlan = { ...config.rfc64CatalogExecutionPlan, selectedAuthority: {} };
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect(cursor().watermark).toBe(19);
  const reopen = async () => {
    const reopened = await boot();
    vi.spyOn(reopened, 'isRfc64SelectedVmReconcileTargetAllowed').mockReturnValue(true);
    return { reopened, target: await reopened.resolveSelectedVmReconcileTarget(id, () => true) };
  };
  const { reopened, target } = await reopen();
  expect(target.watermarkBefore).toBe(0);
  const forkId = (await store.load() as { entries: { forkId?: string }[] }).entries[0]!.forkId;
  expect(forkId).toBeTruthy();
  await reopened.persistVmReconcileWatermark(id, 6, target);
  expect(cursor()).toMatchObject({ forkId, watermark: 6 });
  await reopened.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect((await reopen()).target.watermarkBefore).toBe(6);
});

it('drains a blocked SDK proof without admitting it after shutdown', async () => {
  const { node, chain, retired, store, cursor } = await setup(true);
  const proof = vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry');
  proof.mockRejectedValueOnce(new ContextGraphLiveAuthorityUnsupportedError('pending'));
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  const pending = await store.load();
  const original = chain.readCanonicalContextGraphStorageEntry.bind(chain);
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  proof.mockImplementationOnce(async (id, hash) => { await held; return original(id, hash); });
  const result = node.resolveContextGraphOnChainIdReference('#' + retired.contextGraphId);
  const lifetime = Reflect.get(node, 'workLifetime');
  try {
    await vi.waitFor(() => expect(proof).toHaveBeenCalledTimes(2));
    lifetime.close();
    expect((await result).kind).toBe('unavailable');
    expect(lifetime.physicalRuns.size).toBeGreaterThan(0);
  } finally { resume(); await lifetime.drain(); }
  expect(await store.load()).toEqual(pending);
  expect(cursor().watermark).toBe(19);
});

it('clears a rejected conflict on a later proven continuation without discarding progress', async () => {
  const { node, chain, page, store, cursor, retired, id } = await setup(true);
  const refresh = () => node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  const unsupported = vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry')
    .mockRejectedValue(new ContextGraphLiveAuthorityUnsupportedError('no pinned read'));
  await refresh();
  expect(await store.load()).toMatchObject({ pending: [retired.contextGraphId] });
  const later = { ...page, entries: [retired], anchorBlockNumber: page.anchorBlockNumber + 2, anchorBlockHash: ethers.id('later') };
  vi.mocked(chain.readContextGraphStorageRange).mockResolvedValue(later);
  const proof = vi.spyOn(chain, 'readContextGraphBlockHash').mockResolvedValueOnce(null).mockResolvedValue(page.anchorBlockHash);
  await refresh();
  expect(await store.load()).toMatchObject({ pending: [retired.contextGraphId], entries: [{ observedAtHash: page.anchorBlockHash }] });
  expect(await node.resolveContextGraphOnChainIdReference('#' + retired.contextGraphId)).toMatchObject({ kind: 'resolved' });
  expect(proof).toHaveBeenCalledTimes(2);
  expect(await store.load()).not.toHaveProperty('pending');
  expect(unsupported).toHaveBeenCalledTimes(1);
  vi.spyOn(node, 'isRfc64SelectedVmReconcileTargetAllowed').mockReturnValue(true);
  expect((await node.resolveSelectedVmReconcileTarget(id, () => true)).watermarkBefore).toBe(19);
  expect(cursor().watermark).toBe(19);
});

it.each([0, 2])('reopens only the saved row after a transient range-only conflict (+%s)', async delta => {
  const { node, chain, page, retired, store, cursor } = await setup(true);
  const slot = retired.contextGraphId;
  const refresh = () => node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  Object.assign(chain, { readContextGraphBlockHash: undefined, readCanonicalContextGraphStorageEntry: undefined,
    getContextGraphAuthoritySnapshot: undefined, isReceiptBlockFinalAndCanonical: undefined });
  const before = (await store.load())!.entries;
  await refresh();
  expect(await store.load()).toMatchObject({ pending: [slot], entries: before });
  node.subscribeToContextGraph(slot, { syncMode: 'on-demand' });
  await expect(node.resolveContextGraphOnChainIdReference(slot)).resolves.toEqual({ kind: 'as-given' });
  await expect(node.resolveContextGraphOnChainIdReference('#' + slot)).resolves.toMatchObject({ kind: 'unavailable' });
  expect(node.getSubscribedContextGraphs().get(slot)?.onChainId).toBeUndefined();
  const restored = { ...page, entries: [retired], anchorBlockNumber: page.anchorBlockNumber + 1 + delta,
    anchorBlockHash: delta ? ethers.id('later') : page.anchorBlockHash };
  vi.mocked(chain.readContextGraphStorageRange)
    .mockResolvedValueOnce({ ...restored, entries: [{ ...retired, active: false }] })
    .mockResolvedValue(restored);
  await refresh();
  expect(await store.load()).toMatchObject({ pending: [slot], entries: before });
  await refresh();
  expect(await store.load()).not.toHaveProperty('pending');
  expect((await store.load())!.entries).toEqual(before);
  await expect(node.resolveContextGraphOnChainIdReference('#' + slot)).resolves.toMatchObject({ kind: 'resolved' });
  expect(cursor().watermark).toBe(19);
});

it('requires a matching hash-pinned row before a continuation can change disputed facts', async () => {
  const { node, chain, page, retired, store, cursor } = await setup(true);
  const refresh = () => node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  const pin = vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry').mockResolvedValue(retired);
  await refresh();
  const anchorBlockHash = ethers.id('later');
  const inactive = { ...retired, active: false };
  vi.mocked(chain.readContextGraphStorageRange).mockResolvedValue({
    ...page, entries: [inactive], anchorBlockNumber: page.anchorBlockNumber + 2, anchorBlockHash,
  });
  vi.spyOn(chain, 'readContextGraphBlockHash').mockResolvedValue(page.anchorBlockHash);
  vi.spyOn(chain, 'isReceiptBlockFinalAndCanonical').mockResolvedValue(true);
  await refresh();
  expect(pin.mock.calls.at(-1)?.[1]).toBe(anchorBlockHash);
  expect(await store.load()).toMatchObject({ pending: [retired.contextGraphId], entries: [{ active: true }] });
  pin.mockResolvedValue(inactive);
  await node.refreshContextGraphsFromStorage();
  expect(await store.load()).not.toHaveProperty('pending');
  expect(await store.load()).toMatchObject({ entries: [{ active: false, observedAtHash: anchorBlockHash }] });
  expect(cursor().watermark).toBe(19);
});

it.each(['unsubscribe', 'rebind'])('queues a single dormant reset behind a concurrent %s', async action => {
  const { node, id, subscriptions, save } = await setup();
  const row = node.getSubscribedContextGraphs().get(id)!;
  await node.persistDiscoveredContextGraphSubscriptionStrict(id, row);
  const saved = subscriptions.get(id)!;
  expect(saved.onChainId).toBeDefined();
  const load = vi.fn(async (key: string) => subscriptions.get(key) ?? null);
  const store = { save, load, loadAll: vi.fn(async () => [...subscriptions.values()]), delete: async () => {} };
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const prior = node.enqueueContextGraphSubscriptionPersistWrite(id, async () => {
    await hold;
    if (action === 'unsubscribe') subscriptions.delete(id);
    else subscriptions.set(id, { ...saved, onChainId: '77', lastReconciledOrdinal: 9 });
  });
  const reset = resetDormantBinding(node, store, id, saved.onChainId, true);
  save.mockClear();
  release();
  await Promise.all([prior, reset]);
  expect(load).toHaveBeenCalledExactlyOnceWith(id);
  expect(store.loadAll).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  if (action === 'unsubscribe') expect(subscriptions.has(id)).toBe(false);
  else expect(subscriptions.get(id)).toMatchObject({ onChainId: '77', lastReconciledOrdinal: 9 });
});

it('blocks an existing reconcile target while the canonical proof is pending', async () => {
  const { node, chain, id, save, page } = await setup(false, 'same-time');
  const target = await node.resolveVmReconcileTarget(id);
  let release!: () => void, enter!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const pending = new Promise<void>(resolve => { enter = resolve; });
  vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry').mockImplementationOnce(async () => {
    enter(); await gate; return page.entries[0];
  });
  const refresh = node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  try {
    await Promise.race([pending, refresh.then(() => { throw new Error('no proof read'); })]);
    save.mockClear();
    await node.persistVmReconcileWatermark(id, 26, target);
    expect(save).not.toHaveBeenCalled();
  } finally { release(); await refresh; }
});

it.each(['ordinary', 'strict', 'queued', 'opt-out'])('preserves a durable reset during %s saves between two subscription writes', async mode => {
  const { node, page, id, save, subscriptions, boot, chain } = await setup();
  const slot = page.entries[0]!.contextGraphId;
  const bind = async (local: string) => {
    const row = node.setContextGraphSubscription(local, { ...node.getSubscribedContextGraphs().get(id)!,
      onChainId: slot, subscribed: true, lastReconciledOrdinal: 19 });
    await node.persistDiscoveredContextGraphSubscriptionStrict(local, row);
  };
  await bind(id);
  await bind('second');
  const optOut = mode === 'opt-out';
  if (optOut) Reflect.get(chain, 'contextGraphs').get(BigInt(slot)).nameHash = ethers.ZeroHash;
  const verify = (row: { subscribed?: boolean; onChainId?: string; lastReconciledOrdinal?: number } | undefined) => {
    expect(row).toMatchObject({ subscribed: true, lastReconciledOrdinal: 0 });
    expect(row?.onChainId).toBe(optOut ? undefined : slot);
  };
  const original = save.getMockImplementation()!;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const second = new Promise<void>(resolve => { entered = resolve; });
  save.mockImplementation(async row => {
    if (row.id === 'second' && row.lastReconciledOrdinal === 0) { entered(); await gate; }
    await original(row);
  });
  const pass = node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  try {
    await Promise.race([second, pass.then(() => { throw new Error('no second reset'); })]);
    expect(subscriptions.get(id)?.lastReconciledOrdinal).toBe(0);
    if (mode === 'queued') {
      let unblock!: () => void;
      const hold = new Promise<void>(resolve => { unblock = resolve; });
      const barrier = node.enqueueContextGraphSubscriptionPersistWrite(id, () => hold);
      const queued = [barrier, node.persistContextGraphSubscriptionState(id), node.persistContextGraphSubscriptionState(id)];
      try { release(); await pass; } finally { unblock(); }
      await Promise.all(queued);
    } else if (mode === 'strict') await node.persistDiscoveredContextGraphSubscriptionStrict(id, node.getSubscribedContextGraphs().get(id)!);
    else await node.persistContextGraphSubscriptionState(id);
    verify(subscriptions.get(id));
  } finally { release(); await pass; }
  verify(subscriptions.get(id));
  verify(subscriptions.get('second'));
  const restored = await boot();
  verify(subscriptions.get(id));
  if (optOut) {
    // The saved intent survives restart but no live authority remains.
    expect(restored.getContextGraphSubscriptionRehydrationStatus()?.dormantReasons.authorityUnavailable).toContain(id);
    expect(restored.getSubscribedContextGraphs().has(id)).toBe(false);
  } else verify(restored.getSubscribedContextGraphs().get(id));
});

it('joins overlapping live hints and an SDK lookup when only a subscription survived', async () => {
  const { node, id, page, chain, subscriptions, store, boot } = await setup();
  await node.persistDiscoveredContextGraphSubscriptionStrict(id, node.getSubscribedContextGraphs().get(id)!);
  await node.stop();
  // This RPC serves no historical creation logs on restart. The first
  // available event arrives after the saved subscriptions are installed.
  await store.save(undefined);
  Reflect.set(chain, 'events', []);
  const restored = await boot();
  const slot = page.entries[0]!.contextGraphId;
  expect(restored.getSubscribedContextGraphs().get(id)?.onChainId).toBe(slot);
  expect(Reflect.get(restored, 'onChainContextGraphFacts').has(slot)).toBe(false);
  const nameHash = ethers.id('renamed');
  Reflect.get(chain, 'contextGraphs').get(BigInt(slot)).nameHash = nameHash;
  const reloaded = await chain.readContextGraphStorageRange({ fromId: BigInt(slot), maxIds: 1 });
  // The default mock implements a canonical read by invoking range again.
  // Keep the two RPC boundaries independent so we count only discovery reads.
  const pin = vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry').mockImplementation(async (id, hash) =>
    String(id) === slot && hash === reloaded.anchorBlockHash ? reloaded.entries[0] : undefined);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const read = vi.mocked(chain.readContextGraphStorageRange).mockClear().mockImplementation(async () => {
    await gate;
    return reloaded;
  });
  for (let i = 0; i < 3; i++) restored.applyOnChainContextGraphObservation({
    ...reloaded.entries[0]!, observedAtBlock: reloaded.anchorBlockNumber,
  }, { source: 'event' });
  expect(read).toHaveBeenCalledOnce();
  const lookup = restored.resolveContextGraphOnChainIdReference('#' + slot);
  try {
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    expect(subscriptions.get(id)?.onChainId).toBe(slot);
    expect(pin).not.toHaveBeenCalled();
  } finally { release(); }
  await expect(lookup).resolves.toMatchObject({ kind: 'resolved', contextGraphId: nameHash });
  expect(read).toHaveBeenCalledOnce();
  expect(pin).toHaveBeenCalledOnce();
  expect(subscriptions.get(id)?.onChainId).toBeUndefined();
});

it('refreshes later rows even when the first historical block is unavailable', async () => {
  const { node, chain, page, retired, store } = await setup(true);
  const next = { ...page.entries[0]!, contextGraphId: '2', nameHash: ethers.id('later') };
  const read = vi.mocked(chain.readContextGraphStorageRange).mockClear().mockResolvedValue({
    ...page, entries: [retired, next], latestId: 2n, nextId: 3n,
    anchorBlockNumber: page.anchorBlockNumber + 2, anchorBlockHash: ethers.id('later-block'),
  });
  const proof = vi.spyOn(chain, 'readContextGraphBlockHash').mockRejectedValue(new Error('pruned'));
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect(await store.load()).toMatchObject({ entries: [
    { observedAtBlock: page.anchorBlockNumber + 1 }, { contextGraphId: '2', nameHash: next.nameHash },
  ] });
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 60_000 });
  expect(read).toHaveBeenCalledTimes(2);
  expect(proof).toHaveBeenCalledTimes(2);
});

it.each(['unproved', 'proved', 'legacy'])('checks a cold opt-out before unbinding a saved subscription (%s)', async mode => {
  const { node, id, page, chain, subscriptions, store, boot } = await setup();
  const row = node.setContextGraphSubscription(id, { ...node.getSubscribedContextGraphs().get(id)!,
    onChainHash: mode === 'legacy' ? undefined : ethers.id(id), lastReconciledOrdinal: 19 });
  await node.persistDiscoveredContextGraphSubscriptionStrict(id, row);
  await node.stop();
  await store.save(undefined);
  Reflect.set(chain, 'events', []);
  const restored = await boot();
  const slot = page.entries[0]!.contextGraphId;
  expect(Reflect.get(restored, 'onChainContextGraphFacts').has(slot)).toBe(false);
  // An admitted opt-out needs both the pinned row and the authority view.
  if (mode === 'proved') Reflect.get(chain, 'contextGraphs').get(BigInt(slot)).nameHash = ethers.ZeroHash;
  const entry = { ...page.entries[0]!, nameHash: null };
  vi.mocked(chain.readContextGraphStorageRange).mockResolvedValue({ ...page, entries: [entry] });
  const pin = vi.spyOn(chain, 'readCanonicalContextGraphStorageEntry').mockResolvedValue(
    mode === 'proved' ? entry : page.entries[0]);
  await restored.discoverContextGraphsFromStorage();
  expect(pin).toHaveBeenCalledTimes(mode === 'legacy' ? 0 : 1);
  const expected = mode === 'proved' ? undefined : slot;
  expect(subscriptions.get(id)?.onChainId).toBe(expected);
  expect(restored.getSubscribedContextGraphs().get(id)?.onChainId).toBe(expected);
  expect(subscriptions.get(id)?.lastReconciledOrdinal).toBe(mode === 'proved' ? 0 : 19);
});

it('retries an unavailable historical hash before the generation interval expires', async () => {
  const { node, chain, page, retired } = await setup(true);
  const read = vi.mocked(chain.readContextGraphStorageRange).mockClear().mockResolvedValue({
    ...page, entries: [retired], anchorBlockNumber: page.anchorBlockNumber + 2, anchorBlockHash: ethers.id('later'),
  });
  vi.spyOn(chain, 'readContextGraphBlockHash').mockRejectedValueOnce(new Error('RPC busy')).mockResolvedValue(page.anchorBlockHash);
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 60_000 });
  expect(read).toHaveBeenCalledTimes(2);
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 60_000 });
  expect(read).toHaveBeenCalledTimes(2);
});

it('resets all saved local identities of exactly one deployment and slot', async () => {
  const { node, chain, id, cursor } = await setup(true);
  const config = Reflect.get(node, 'config');
  const slot = cursor().onChainContextGraphId;
  const rows = [cursor(), { ...cursor(), contextGraphId: 'second' }, { ...cursor(), deploymentId: 'other' },
    { ...cursor(), onChainContextGraphId: '999' }];
  const key = (row: SelectedVmReconcileCursorRecord) => JSON.stringify([row.deploymentId, row.onChainContextGraphId, row.contextGraphId]);
  const saved = new Map(rows.map(row => [key(row), row.watermark]));
  const list = vi.fn(async () => [id, 'second']);
  config.selectedVmReconcileCursorStore = { listSelectedVmCursorIds: list,
    saveSelectedVmReconcileCursor: async (row: SelectedVmReconcileCursorRecord) => { saved.set(key(row), row.watermark); } };
  await node.refreshContextGraphsFromStorage({ minimumIntervalMs: 0 });
  expect(list).toHaveBeenCalledWith(chain.deploymentId, slot);
  expect([...saved.values()]).toEqual([0, 0, 19, 19]);
});
