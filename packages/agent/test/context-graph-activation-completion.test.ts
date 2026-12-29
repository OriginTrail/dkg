import { CoalescingRecurringTask } from '../src/coalescing-recurring-task.js';
import { DEFERRED_AUTHORITY_RECOVERY_RETRY_MS } from '../src/context-graph-subscription-authority-recovery.js';
// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGEvent, STORAGE_ACK_DECLINE_CODES } from '@origintrail-official/dkg-core';
import { DKGAgent } from '../src/dkg-agent.js';
import type { PersistSubscriptionActivationRepair } from '../src/context-graph-subscription-authority-recovery.js';

let agent: DKGAgent | undefined;
afterEach(async () => { vi.useRealTimers(); await agent?.stop(); vi.restoreAllMocks(); });
async function fixture() {
  agent = await DKGAgent.create({ name: 'ActivationCommit', chainAdapter: new MockChainAdapter(),
    syncReconcilerEnabled: false, vmReconcilerEnabled: false });
  const a = agent as any, id = 'commit-before-return';
  a.node = { peerId: '12D3KooWActivationCommit', libp2p: { getConnections: () => [], getPeers: () => [] } };
  const topics = new Set<string>();
  a.gossip = { subscribe(topic: string) { topics.add(topic); }, unsubscribe(topic: string) { topics.delete(topic); },
    onMessage() {}, async publish() {}, getSubscribers: () => [] };
  a.contextGraphSubscriptionDormancyById.set(id, 'activationCap');
  a.contextGraphSubscriptionRehydrationPendingIds.add(id);
  a.contextGraphSubscriptionRehydrationStatus = { persistedTotal: 1, activated: 0,
    hostedActivated: 0, hostedActivatedIds: [], rehydrationEnabled: true, activationCap: 1 };
  a.contextGraphSubscriptionRehydrationAccountedIds.add(id);
  const events: unknown[] = [], publicationWaits: Promise<unknown>[] = [];
  agent.eventBus.on(DKGEvent.CONTEXT_GRAPH_SUBSCRIPTION_ACTIVATED, () => {
    publicationWaits.push(a.contextGraphSubscriptionActivations.wait(id, new AbortController().signal).catch((error: Error) => error.message));
    events.push({
    dormant: a.contextGraphSubscriptionDormancyById.has(id), pending: a.contextGraphSubscriptionRehydrationPendingIds.has(id),
    slot: a.contextGraphSubscriptionRehydrationSlotIds.has(id), activated: a.contextGraphSubscriptionRehydrationStatus.activated,
    });
  });
  const row = { id, subscribed: true, synced: false, metaSynced: false, syncScoped: false, onChainId: '7' };
  a.contextGraphSubscriptionActivations.reset([row]);
  a.contextGraphSubscriptionDormancyById.set(id, 'activationCap');
  return { a, id, row, events, topics, publicationWaits };
}

it.each([false, true])('returns a completed activation and publishes once with rolling slot policy %s', async capped => {
  const { a, row, events, publicationWaits } = await fixture();
  a.contextGraphSubscriptionRehydrationStatus.activationCap = capped ? 1 : 0;
  const result = await a.activatePersistedContextGraphSubscriptionRecord(row);
  expect(result.subscribed).toBe(true);
  expect(await Promise.all(publicationWaits)).toEqual(['Subscription activation ownership changed']);
  expect(events).toEqual([{ dormant: false, pending: false, slot: capped, activated: 1 }]);
});

it.each(['cancelled', 'prepare', 'subscribe'] as const)('never publishes a %s activation', async failure => {
  const { a, id, row, events } = await fixture();
  if (failure === 'subscribe') vi.spyOn(a, 'installContextGraphSubscription').mockImplementation(() => { throw new Error('subscribe'); });
  await expect(a.activatePersistedContextGraphSubscriptionRecord(row, {
    prepare: async () => { if (failure === 'prepare') throw new Error('prepare'); },
    isCurrent: () => failure !== 'cancelled',
  })).rejects.toThrow(failure === 'cancelled' ? 'stale' : failure);
  expect(events).toEqual([]);
  expect(a.contextGraphSubscriptionRehydrationSlotIds.has(id)).toBe(false);
  expect(a.getSubscribedContextGraphs().get(id)?.subscribed).not.toBe(true);
});

it.each(['prepare', 'subscribe'] as const)('persists repaired intent and retains waiters across %s failure, retiring the failed retry capability', async failure => {
  const { a, id, row, events } = await fixture();
  const rows = new Map([[id, row]]);
  const save = vi.fn(async (record: typeof row) => { rows.set(record.id, { ...record }); });
  a.config.contextGraphSubscriptionStore = { load: async (key: string) => rows.get(key) ?? null,
    loadAll: async () => [...rows.values()], save, delete: async (key: string) => { rows.delete(key); } };
  const wait = a.contextGraphSubscriptionActivations.wait(id, new AbortController().signal);
  let settled = false, persistRepair!: PersistSubscriptionActivationRepair;
  void wait.then(() => { settled = true; });
  if (failure === 'subscribe') vi.spyOn(a, 'installContextGraphSubscription').mockImplementationOnce(() => { throw new Error('retryable network failure'); });
  await expect(a.activatePersistedContextGraphSubscriptionRecord(row, {
    onChainId: '8',
    prepare: async (_sub: unknown, persist: PersistSubscriptionActivationRepair) => {
      persistRepair = persist;
      await persist();
      if (failure === 'prepare') throw new Error('retryable preparation failure');
    },
  })).rejects.toThrow(failure === 'prepare' ? 'retryable preparation failure' : 'retryable network failure');
  expect(rows.get(id)?.onChainId).toBe('8');
  expect(settled).toBe(false); expect(events).toEqual([]);
  const writes = save.mock.calls.length;
  await expect(persistRepair()).rejects.toThrow('ownership changed');
  expect(save).toHaveBeenCalledTimes(writes);
  await a.activatePersistedContextGraphSubscriptionRecord(rows.get(id)!, {
    prepare: async () => {
      await expect(persistRepair()).rejects.toThrow('ownership changed');
      expect(save).toHaveBeenCalledTimes(writes);
    },
  });
  await expect(wait).resolves.toMatchObject({ kind: 'committed', subscription: { onChainId: '8' } });
  expect(events).toHaveLength(1);
});

it.each(['synced', 'metaSynced'] as const)('commits a %s rewrite during preparation and returns the updated row', async field => {
  const { a, id, row, events } = await fixture();
  const waiting = a.contextGraphSubscriptionActivations.wait(id, new AbortController().signal);
  let updated: unknown;
  const activated = await a.activatePersistedContextGraphSubscriptionRecord(row, {
    prepare: async (installed: unknown) => {
      a.markContextGraphSubscriptionState(id, { [field]: true });
      updated = a.subscribedContextGraphs.get(id);
      expect(updated).not.toBe(installed);
      expect(events).toHaveLength(0);
    },
  });
  expect(events).toHaveLength(1);
  expect(a.subscribedContextGraphs.get(id)).toBe(updated);
  expect(activated).toBe(updated);
  const completion = await waiting;
  expect(completion).toMatchObject({ kind: 'committed', subscription: { [field]: true } });
  expect(completion.subscription).toBe(updated);
});

it.each(['synced', 'metaSynced'] as const)('rolls back an owned provisional row after a %s rewrite and lets the original waiter retry', async field => {
  const { a, id, row, events } = await fixture();
  const waiting = a.contextGraphSubscriptionActivations.wait(id, new AbortController().signal);
  let settled = false; void waiting.then(() => { settled = true; });
  await expect(a.activatePersistedContextGraphSubscriptionRecord(row, {
    prepare: async (installed: unknown) => {
      a.markContextGraphSubscriptionState(id, { [field]: true });
      expect(a.subscribedContextGraphs.get(id)).not.toBe(installed);
      throw new Error('preparation failed after readiness update');
    },
  })).rejects.toThrow('preparation failed after readiness update');
  expect(a.subscribedContextGraphs.has(id)).toBe(false);
  expect(a.contextGraphSubscriptionRehydrationSlotIds.has(id)).toBe(false);
  expect(events).toEqual([]); expect(settled).toBe(false);
  await a.activatePersistedContextGraphSubscriptionRecord(row);
  await expect(waiting).resolves.toMatchObject({ kind: 'committed' });
  expect(events).toHaveLength(1);
});

it.each(['before', 'during'])('defers a verified rebind when wire activation starts %s retirement', async phase => {
  const { a, row, topics } = await fixture();
  const local = '0x' + '12'.repeat(32);
  const wire = a.contextGraphNameCommitment(local);
  const predecessor = { ...row, id: wire, onChainHash: wire, syncScoped: true };
  a.contextGraphSubscriptionActivations.reset([predecessor]);
  a.contextGraphSubscriptionDormancyById.set(wire, 'activationCap');
  a.contextGraphSubscriptionRehydrationPendingIds.add(wire);
  a.contextGraphSubscriptionRehydrationAccountedIds.add(wire);
  vi.spyOn(a, 'vmReconcileEnabled').mockReturnValue(true);
  vi.spyOn(a, 'readCoreHostedPublicCgAccessPolicy').mockResolvedValue(0);
  // The new row's shared-memory topics have a check of their own that asks the chain, sooner or later.
  vi.spyOn(a, 'reconcileSharedMemoryGossipSubscription').mockResolvedValue(undefined);
  const liveness = Promise.withResolvers<boolean>();
  const live = vi.spyOn(a, 'isCoreHostedGraphStillLive').mockReturnValue(liveness.promise);
  const lookup = vi.spyOn(a.chain, 'getContextGraphNameHash').mockResolvedValueOnce(wire)
    .mockRejectedValue(new Error('chain temporarily unavailable'));
  a.setContextGraphSubscription(local, {
    coreHosted: true, subscribed: false, synced: true, onChainId: '5', onChainHash: local, syncMode: 'always-on',
    lastReconciledOrdinal: 17,
  }, { persist: false });
  const generation = a.contextGraphBindingState.capture(local);
  const cursor = { watermark: 17, ahead: new Map([[19, 150]]), scanOrdinal: 20 };
  a.reconcileCursors.set(local, cursor);
  const gate = Promise.withResolvers<void>();
  // A retained hash-keyed row already owns the wire index before installation.
  a.setContextGraphSubscription(wire, {
    coreHosted: true, subscribed: false, synced: true, onChainId: '7', onChainHash: wire, syncMode: 'always-on',
  }, { persist: false });
  const ack = () => a.ensureStorageAckVmPromotion({ contextGraphId: '7', swmGraphId: local, operation: 'publish' });
  const pending = phase === 'during' ? ack() : undefined;
  if (pending) await vi.waitFor(() => expect(live).toHaveBeenCalledOnce());
  const activation = a.activatePersistedContextGraphSubscriptionRecord(predecessor, { prepare: () => gate.promise });
  const provisional = a.subscribedContextGraphs.get(wire);
  try {
    expect(a.contextGraphSubscriptionActivations.isInstalling(wire)).toBe(true);
    expect(a.resolveWireOnlyContextGraphSubscription(local)?.localId).toBe(wire);
    a.coreHostedDurableRecords.add(`${local}\0${'5'}`);
    await expect(a.ensureStorageAckVmPromotion({ contextGraphId: '5', swmGraphId: local, operation: 'publish' }))
      .resolves.toEqual({ ok: true });
    expect(a.subscribedContextGraphs.get(wire)).toBe(provisional);
    liveness.resolve(false);
    await expect(pending ?? ack())
      .resolves.toMatchObject({ ok: false, message: expect.stringContaining('being installed'), code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE });
    expect(a.subscribedContextGraphs.get(local)).toMatchObject({ onChainId: '5', lastReconciledOrdinal: 17 });
    expect(a.contextGraphBindingState.capture(local)).toBe(generation);
    expect(a.reconcileCursors.get(local)).toBe(cursor);
    expect(a.subscribedContextGraphs.get(wire)).toBe(provisional);
  } finally { gate.resolve(); }
  expect(await activation).toBe(a.subscribedContextGraphs.get(wire));
  expect(a.wireIdToLocalCgId.get(wire)).toBe(wire);
  const member = a.subscribedContextGraphs.get(wire);
  expect(member.subscribed).toBe(true);
  const subscribedTopics = new Set(topics);
  expect(subscribedTopics.size).toBeGreaterThan(0);
  expect(a.config.syncContextGraphs).toContain(wire);
  await expect(ack()).resolves.toMatchObject({ ok: true });
  expect(lookup).toHaveBeenCalledOnce();
  expect(a.subscribedContextGraphs.get(wire)).toBe(member);
  expect(a.wireIdToLocalCgId.get(wire)).toBe(wire);
  expect(a.config.syncContextGraphs).toContain(wire);
  expect(topics).toEqual(subscribedTopics);
  expect(a.subscribedContextGraphs.get(local)).toMatchObject({ onChainId: '7', coreHosted: true, lastReconciledOrdinal: 0 });
  expect(a.contextGraphBindingState.capture(local)).not.toBe(generation);
  expect(a.reconcileCursors.has(local)).toBe(false);
});

it('records a numeric ACK while a different graph installs under its name commitment', async () => {
  const { a, row } = await fixture();
  const wire = a.contextGraphNameCommitment('7');
  const predecessor = { ...row, id: wire, onChainHash: wire, onChainId: '5' };
  a.contextGraphSubscriptionActivations.reset([predecessor]);
  a.contextGraphSubscriptionDormancyById.set(wire, 'activationCap');
  a.contextGraphSubscriptionRehydrationPendingIds.add(wire);
  a.contextGraphSubscriptionRehydrationAccountedIds.add(wire);
  vi.spyOn(a, 'vmReconcileEnabled').mockReturnValue(true);
  vi.spyOn(a, 'readCoreHostedPublicCgAccessPolicy').mockResolvedValue(0);
  a.setContextGraphSubscription(wire, {
    coreHosted: true, subscribed: false, synced: true, onChainId: '5', onChainHash: wire, syncMode: 'always-on',
  }, { persist: false });
  const gate = Promise.withResolvers<void>();
  const activation = a.activatePersistedContextGraphSubscriptionRecord(predecessor, { prepare: () => gate.promise });
  try {
    const provisional = a.subscribedContextGraphs.get(wire);
    expect(a.contextGraphSubscriptionActivations.isInstalling(wire)).toBe(true);
    expect(a.resolveWireOnlyContextGraphSubscription('7')?.localId).toBe(wire);
    await expect(a.ensureStorageAckVmPromotion({ contextGraphId: '7', operation: 'publish' }))
      .resolves.toEqual({ ok: true });
    expect(a.subscribedContextGraphs.get('7')).toMatchObject({ coreHosted: true, onChainId: '7' });
    expect(a.subscribedContextGraphs.get(wire)).toBe(provisional);
    expect(a.wireIdToLocalCgId.get(wire)).toBe(wire);
  } finally { gate.resolve(); await activation; }
  expect(a.subscribedContextGraphs.get(wire)?.onChainId).toBe('5');
  expect(a.wireIdToLocalCgId.get(wire)).toBe(wire);
});

it('keeps the public ACK binding check empty on success and explicit on refusal', async () => {
  const { a } = await fixture();
  const request = { contextGraphId: '7', operation: 'publish' as const };
  const name = vi.fn(async () => a.contextGraphNameCommitment('named-example'));
  a.chain.getContextGraphNameHash = name;
  await expect(agent!.checkStorageAckNamespaceBinding({ ...request, swmGraphId: 'named-example' })).resolves.toBeUndefined();
  await expect(agent!.checkStorageAckNamespaceBinding({ ...request, swmGraphId: 'wrong-example' })).resolves.toMatchObject({
    ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_DISABLED,
  });
  expect(name.mock.calls).toEqual([[7n], [7n]]);
  await expect(agent!.checkStorageAckNamespaceBinding({ ...request, swmGraphId: '7' })).resolves.toBeUndefined();
  await expect(agent!.checkStorageAckNamespaceBinding({ ...request, swmGraphId: '8' })).resolves.toMatchObject({
    ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_DISABLED,
  });
});

it('defers the public hosting call when activation starts during name verification', async () => {
  const { a, row, id } = await fixture();
  vi.spyOn(a, 'vmReconcileEnabled').mockReturnValue(true);
  vi.spyOn(a, 'readCoreHostedPublicCgAccessPolicy').mockResolvedValue(0);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  a.chain.getContextGraphNameHash = async () => {
    entered.resolve();
    await release.promise;
    return a.contextGraphNameCommitment(id);
  };
  const save = vi.spyOn(a, 'persistCoreHostedPublicCgStrict').mockResolvedValue('recorded');
  a.contextGraphSubscriptionDormancyById.delete(id);
  const hosting: Promise<Exclude<import('../src/core-hosted-public-cg-record-decision.js').CoreHostedPublicCgRecordOutcome, 'activating'>> =
    agent!.recordCoreHostedPublicCg('7', id, { namespaceVerified: true, durable: true, nudge: false });
  await entered.promise;
  const gate = Promise.withResolvers<void>();
  const activation = a.activatePersistedContextGraphSubscriptionRecord(row, { prepare: () => gate.promise });
  try {
    const provisional = a.subscribedContextGraphs.get(id);
    expect(provisional).toBeDefined();
    const prior = { ...provisional };
    release.resolve();
    await expect(hosting).resolves.toBe('binding-pending');
    expect(a.subscribedContextGraphs.get(id)).toBe(provisional);
    expect(provisional).toEqual(prior);
    expect(save).not.toHaveBeenCalled();
  } finally { gate.resolve(); await activation; }
});

it('defers StorageACK hosting until the persisted activation releases its row', async () => {
  const { a, row, id, events } = await fixture();
  vi.spyOn(a, 'vmReconcileEnabled').mockReturnValue(true);
  vi.spyOn(a, 'readCoreHostedPublicCgAccessPolicy').mockResolvedValue(0);
  const gate = Promise.withResolvers<void>();
  const activation = a.activatePersistedContextGraphSubscriptionRecord(row, { prepare: () => gate.promise });
  const waiting = a.contextGraphSubscriptionActivations.wait(id, new AbortController().signal);
  const provisional = a.subscribedContextGraphs.get(id);
  const ack = () => a.recordCoreHostedPublicCg('7', id, { nudge: false });
  await expect(ack()).resolves.toBe('binding-pending');
  expect(a.subscribedContextGraphs.get(id)).toBe(provisional);
  gate.resolve();
  const committed = await activation;
  await expect(waiting).resolves.toEqual({ kind: 'committed', subscription: committed });
  expect(events).toHaveLength(1);
  expect(a.contextGraphSubscriptionDormancyById.has(id)).toBe(false);
  await expect(ack()).resolves.toBe('recorded');
  expect(a.subscribedContextGraphs.get(id)).toMatchObject({ subscribed: true, coreHosted: true, onChainId: '7' });
  expect(committed.coreHosted).not.toBe(true);
});

it.each(['in-flight', 'hosted', 'rollback', 'fresh'])('defers an ACK during installation after dormancy expiry (%s)', async mode => {
  const inFlight = mode === 'in-flight';
  const { a, row, id } = await fixture();
  vi.spyOn(a, 'vmReconcileEnabled').mockReturnValue(true);
  vi.spyOn(a, 'resolveStorageAckRecording').mockResolvedValue({
    contextGraphId: '7', localCgId: id, durable: true, nudge: true, evidence: { source: 'local' },
  });
  const save = vi.spyOn(a, 'persistCoreHostedPublicCgStrict').mockResolvedValue('already-recorded');
  const entered = Promise.withResolvers<void>(), policy = Promise.withResolvers<number>();
  vi.spyOn(a, 'readCoreHostedPublicCgAccessPolicy').mockImplementation(() => {
    entered.resolve();
    return policy.promise;
  });
  const ack = () => a.ensureStorageAckVmPromotion({ contextGraphId: '7', swmGraphId: id, operation: 'publish' });
  if (mode === 'hosted') Object.assign(row, { coreHosted: true, subscribed: false });
  a.storageAckDormantSince.set(id, 1);
  if (inFlight) a.contextGraphSubscriptionDormancyById.delete(id);
  const pending = inFlight ? ack() : undefined;
  if (inFlight) await entered.promise;
  a.contextGraphSubscriptionDormancyById.set(id, 'activationCap');
  const gate = Promise.withResolvers<void>();
  const activation = a.activatePersistedContextGraphSubscriptionRecord(row, { prepare: () => gate.promise });
  const provisional = a.subscribedContextGraphs.get(id);
  policy.resolve(0);
  try {
    await expect(pending ?? ack()).resolves.toMatchObject({
      ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE,
    });
    expect(a.subscribedContextGraphs.get(id)).toBe(provisional);
    expect(provisional.coreHosted === true).toBe(mode === 'hosted');
    expect(save).not.toHaveBeenCalled();
  } finally {
    if (mode === 'rollback') {
      gate.reject(new Error('preparation failed'));
      await expect(activation).rejects.toThrow('preparation failed');
    } else {
      gate.resolve();
      await activation;
    }
  }
  if (mode === 'rollback') {
    await expect(ack()).resolves.toMatchObject({
      ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_DISABLED, message: expect.stringContaining('dormant'),
    });
    expect(save).not.toHaveBeenCalled();
    return;
  }
  await expect(ack()).resolves.toEqual({ ok: true });
  expect(save).toHaveBeenCalledOnce();
});

it('keeps an already installing ledger namespace eligible after rollback', async () => {
  const { a, row, id } = await fixture();
  vi.spyOn(a, 'vmReconcileEnabled').mockReturnValue(true);
  vi.spyOn(a, 'queryStorageAckLedgerNamespaces').mockResolvedValue({ namespaces: [id] });
  vi.spyOn(agent!, 'resolveStorageAckNamespaceTargets').mockResolvedValue(new Map([[id, '7']]));
  vi.spyOn(a, 'readCoreHostedPublicCgAccessPolicy').mockResolvedValue(0);
  const gate = Promise.withResolvers<void>();
  const installing = a.activatePersistedContextGraphSubscriptionRecord(row, { prepare: () => gate.promise });
  const pass = (now: number) => a.backfillCoreHostedStorageAckGraphs(now, () => true);
  try {
    expect(a.contextGraphSubscriptionActivations.isInstalling(id)).toBe(true);
    await expect(pass(1)).resolves.toMatchObject({ unresolved: 1, pending: 1 });
    expect(a.vmPromotionBackfillSettled.has(id)).toBe(false);
  } finally {
    gate.reject(new Error('rolled back'));
    await expect(installing).rejects.toThrow('rolled back');
  }
  await expect(pass(1_000_000)).resolves.toMatchObject({ pending: 1 });
  expect(a.vmPromotionBackfillSettled.has(id)).toBe(false);
});

it('backs off a ledger namespace that starts installing after backfill selection', async () => {
  const { a, row, id } = await fixture();
  vi.spyOn(a, 'vmReconcileEnabled').mockReturnValue(true);
  vi.spyOn(a, 'queryStorageAckLedgerNamespaces').mockResolvedValue({ namespaces: [id] });
  const gate = Promise.withResolvers<void>();
  let activation: Promise<unknown> | undefined;
  vi.spyOn(agent!, 'resolveStorageAckNamespaceTargets').mockImplementation(async ids => {
    if (ids.length) {
      activation = a.activatePersistedContextGraphSubscriptionRecord(row, { prepare: () => gate.promise });
    }
    return new Map([[id, '7']]);
  });
  const record = vi.spyOn(a, 'recordResolvedCoreHosting');
  try {
    const pass = (now: number) => a.backfillCoreHostedStorageAckGraphs(now, () => true);
    await expect(pass(1000)).resolves.toMatchObject({ recorded: 0, unresolved: 1, pending: 1 });
    await expect(pass(1001)).resolves.toMatchObject({ recorded: 0, unresolved: 1, pending: 0 });
    expect(record).toHaveBeenCalledOnce();
    expect(a.vmPromotionBackfillSettled.has(id)).toBe(false);
  } finally { gate.resolve(); await activation; }
});

it('preserves an installing activation across an ordinary no-op persistence acknowledgement', async () => {
  const { a, id, row, events } = await fixture();
  const gate = Promise.withResolvers<void>();
  const activation = a.activatePersistedContextGraphSubscriptionRecord(row, { prepare: () => gate.promise });
  const waiting = a.contextGraphSubscriptionActivations.wait(id, new AbortController().signal);
  const provisional = a.subscribedContextGraphs.get(id);
  a.recordContextGraphSubscriptionPersistence(id, row);
  expect(a.contextGraphSubscriptionDormancyById.get(id)).toBe('activationCap');
  expect(a.getContextGraphSubscriptionRehydrationStatus().activated).toBe(0);
  expect(events).toEqual([]);
  gate.resolve();
  const committed = await activation;
  expect(committed).toBe(provisional);
  expect(a.subscribedContextGraphs.get(id)).toBe(committed);
  await expect(waiting).resolves.toEqual({ kind: 'committed', subscription: committed });
  expect(events).toEqual([{ dormant: false, pending: false, slot: true, activated: 1 }]);
});

it('rejects an overlapping retry without replacing the installing owner', async () => {
  const { a, id, row, events } = await fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = a.activatePersistedContextGraphSubscriptionRecord(row, { prepare: () => gate });
  const wait = a.contextGraphSubscriptionActivations.wait(id, new AbortController().signal);
  try {
    await expect(a.activatePersistedContextGraphSubscriptionRecord(row)).rejects.toThrow('ownership changed');
    expect(events).toEqual([]);
  } finally { release(); }
  const committed = await first;
  await expect(wait).resolves.toEqual({ kind: 'committed', subscription: committed });
  expect(events).toHaveLength(1);
});

it('preserves a replacement subscription and gossip when preparation resumes without an optional fence', async () => {
  const { a, id, row, events, topics } = await fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const activation = a.activatePersistedContextGraphSubscriptionRecord(row, { prepare: () => gate });
  const rejection = expect(activation).rejects.toThrow('ownership changed');
  a.unsubscribeFromContextGraph(id, { persist: false });
  a.subscribeToContextGraph(id, { persist: false, deferSharedMemoryGossipSubscribe: true });
  const replacement = a.subscribedContextGraphs.get(id), replacementTopics = new Set(topics);
  expect(replacement.subscribed).toBe(true); expect(topics.size).toBeGreaterThan(0);
  const subscribe = vi.spyOn(a, 'installContextGraphSubscription'), unsubscribe = vi.spyOn(a, 'endContextGraphSubscription');
  release(); await rejection;
  expect(a.subscribedContextGraphs.get(id)).toBe(replacement);
  expect(topics).toEqual(replacementTopics);
  expect(subscribe).not.toHaveBeenCalled(); expect(unsubscribe).not.toHaveBeenCalled();
  expect(events).toEqual([]);
});


it('rejects a queued replacement after activation before the snapshot reads inventory', async () => {
  const { a, id, row, topics } = await fixture();
  a.started = true;
  a.node.stop = async () => {};
  a.contextGraphSubscriptionDormancyById.set(id, 'authorityUnavailable');
  const send = vi.fn(async () => Buffer.from('{"unavailable":true}'));
  a.router = { send };
  let replacement: unknown, replacementTopics: Set<string>;
  a.eventBus.on(DKGEvent.CONTEXT_GRAPH_SUBSCRIPTION_ACTIVATED, () => {
    queueMicrotask(() => {
      a.unsubscribeFromContextGraph(id, { persist: false });
      a.subscribeToContextGraph(id, { persist: false, deferSharedMemoryGossipSubscribe: true });
      replacement = a.subscribedContextGraphs.get(id);
      replacementTopics = new Set(topics);
    });
  });
  const pending = a.syncPublicGraphSnapshot({ contextGraphId: id, onChainId: '7',
    mode: 'core-cache', trustedCorePeerIds: ['core'] });
  const rejected = expect(pending).rejects.toThrow('Snapshot job ownership changed');
  await a.activatePersistedContextGraphSubscriptionRecord(row);
  await rejected;
  expect(send).not.toHaveBeenCalled();
  expect(replacement).toBeDefined();
  expect(a.subscribedContextGraphs.get(id)).toBe(replacement);
  expect(topics).toEqual(replacementTopics!);
  expect(a.workLifetime.physicalRuns.size).toBe(0);
});

it.each([false, true])('explicit subscription retires dormant activation before persistence (persist=%s)', async persist => {
  const { a, id } = await fixture();
  a.contextGraphSubscriptionDormancyById.set(id, 'authorityUnavailable');
  const old = a.contextGraphSubscriptionActivations.wait(id, new AbortController().signal);
  const pendingSave = Promise.withResolvers<void>();
  const save = vi.fn(() => pendingSave.promise);
  a.config.contextGraphSubscriptionStore = { save, load: async () => null, loadAll: async () => [], delete: async () => undefined };
  try {
  a.subscribeToContextGraph(id, { persist });
  await expect(old).resolves.toEqual({ kind: 'cancelled' });
  expect(a.contextGraphSubscriptionDormancyById.has(id)).toBe(false);
  expect(a.contextGraphSubscriptionRehydrationPendingIds.has(id)).toBe(false);
  expect(a.waitForContextGraphSubscriptionActivation(id, new AbortController().signal)).toBeUndefined();
  expect(a.getSubscribedContextGraphs().get(id)?.subscribed).toBe(true);
  } finally { pendingSave.resolve(); }
});


it('preserves explicit custody of the same provisional row after paused preparation resumes', async () => {
  const { a, id, row, topics, events } = await fixture();
  const gate = Promise.withResolvers<void>();
  const activation = a.activatePersistedContextGraphSubscriptionRecord(row, { prepare: () => gate.promise });
  const rejected = expect(activation).rejects.toThrow('ownership changed');
  const provisional = a.subscribedContextGraphs.get(id);
  a.subscribeToContextGraph(id, { persist: false, deferSharedMemoryGossipSubscribe: true });
  expect(a.subscribedContextGraphs.get(id)).toBe(provisional);
  const ownedTopics = new Set(topics);
  expect(ownedTopics.size).toBeGreaterThan(0);
  gate.resolve(); await rejected;
  expect(a.subscribedContextGraphs.get(id)).toBe(provisional);
  expect(provisional.subscribed).toBe(true);
  expect(topics).toEqual(ownedTopics);
  expect(events).toEqual([]);
});

it('owns capped-to-unavailable scheduling and terminal accounting before notifying waiters', async () => {
  const { a, id } = await fixture();
  a.transitionContextGraphSubscriptionDormancy(id, 'activationCap');
  expect(a.contextGraphSubscriptionRehydrationPendingIds.has(id)).toBe(true);
  a.transitionContextGraphSubscriptionDormancy(id, 'authorityUnavailable');
  expect(a.contextGraphSubscriptionRehydrationPendingIds.has(id)).toBe(false);
  const observations: unknown[] = [];
  const wait = a.contextGraphSubscriptionActivations.wait(id, new AbortController().signal).then(() => {
    observations.push({ pending: a.contextGraphSubscriptionRehydrationPendingIds.has(id),
      slot: a.contextGraphSubscriptionRehydrationSlotIds.has(id),
      dormant: a.contextGraphSubscriptionDormancyById.get(id),
      activated: a.contextGraphSubscriptionRehydrationStatus.activated });
  });
  a.recordContextGraphSubscriptionClear([], [id]);
  await wait;
  expect(observations).toEqual([{ pending: false, slot: false, dormant: 'deactivated', activated: 0 }]);
});

it('automatically retries a failed first-start binding save and resolves the activation waiter', async () => {
  const { a, id } = await fixture();
  a.contextGraphSubscriptionRehydrationStatus = null;
  a.contextGraphSubscriptionRehydrationAccountedIds.clear();
  a.config.contextGraphSubscriptionRehydrationEnabled = true;
  const row = { id, subscribed: true, synced: false, metaSynced: false, syncScoped: false };
  const rows = new Map<string, any>([[id, row]]);
  const save = vi.fn(async (saved: any) => { rows.set(saved.id, { ...saved }); });
  save.mockRejectedValueOnce(new Error('transient startup binding save failure'));
  a.config.contextGraphSubscriptionStore = { loadAll: async () => [...rows.values()],
    load: async (key: string) => rows.get(key) ?? null, save, delete: async (key: string) => { rows.delete(key); } };
  vi.spyOn(a, 'resolveContextGraphSubscriptionBootstrapAuthority').mockResolvedValue({
    outcome: 'allowed', source: 'registered-chain', reason: 'open-context-graph',
    metadataBootstrap: 'eligible', onChainId: 7n,
  });
  a.started = true; a.node.stop = async () => {};
  const errors: unknown[] = [];
  vi.useFakeTimers();
  const recovery = new CoalescingRecurringTask({ retryIntervalMs: DEFERRED_AUTHORITY_RECOVERY_RETRY_MS,
    runPass: async signal => { await a.retryUnavailableContextGraphSubscriptionAuthorities(signal); return 'idle'; },
    onError: error => errors.push(error), closingMessage: 'startup retry test',
  });
  a.contextGraphSubscriptionAuthorityRecoveryRuntime = recovery;
  try {
    await a.rehydrateContextGraphSubscriptions(null);
    expect(save).toHaveBeenCalledOnce();
    expect(a.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({ persistedTotal: 1, activated: 0,
      dormantReasons: { authorityUnavailable: [id] } });
    const waiting = a.contextGraphSubscriptionActivations.wait(id, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(DEFERRED_AUTHORITY_RECOVERY_RETRY_MS);
    await recovery.whenIdle();
    await expect(waiting).resolves.toMatchObject({ kind: 'committed', subscription: { subscribed: true, onChainId: '7' } });
    expect(rows.get(id)).toMatchObject({ subscribed: true, onChainId: '7' });
    expect(a.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({ activated: 1, dormant: 0 });
    expect(errors).toEqual([]);
  } finally { await recovery.close(); a.started = false; }
});

it.each([false, true])('indexes a hash-shaped literal name separately from the matching wire key (reverse %s)', async reverse => {
  const { a } = await fixture();
  const id = 'two distinct graphs', wire = a.contextGraphNameCommitment(id), literal = a.contextGraphNameCommitment(wire);
  const rows = [{ id, onChainHash: wire, onChainId: '11' }, { id: wire, onChainHash: literal, onChainId: '12' }]
    .map(row => ({ ...row, subscribed: true, synced: false, metaSynced: false, syncScoped: false }));
  a.config.contextGraphSubscriptionRehydrationEnabled = false;
  a.config.contextGraphSubscriptionStore = { loadAll: async () => reverse ? rows.reverse() : rows };
  await a.rehydrateContextGraphSubscriptions(null);
  expect(a.wireIdToLocalCgId.get(wire)).toBe(id);
  expect(a.wireIdToLocalCgId.get(literal)).toBe(wire);
});
