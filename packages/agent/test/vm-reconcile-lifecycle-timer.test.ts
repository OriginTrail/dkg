import { ChainEventPoller } from '@origintrail-official/dkg-publisher';
import { readVmInventoryCount } from '../src/internal/vm-registration-inventory.js';
import { VmRegistrationHints } from '../src/internal/vm-registration-hints.js';
import { expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { createOperationContext, type OperationContext } from '@origintrail-official/dkg-core';
import { VmRefreshQueue } from '../src/vm-refresh.js';
import { DKGAgent } from '../src/index.js';
import { DKGAgentBase } from '../src/dkg-agent-base.js';
import type {
  VmReconcileSchedulingRuntime,
} from '../src/chain-reconciler.js';
import type { ContextGraphReconcileResult } from '../src/vm-reconcile-service.js';

interface TimerInternals {
  subscribedContextGraphs: Map<string, { subscribed: boolean; onChainId?: string; syncMode?: string; coreHosted?: boolean; lastReconciledOrdinal?: number }>;
  vmReconcileStartupTimer: ReturnType<typeof setTimeout> | null;
  vmReconcileTimer: ReturnType<typeof setInterval> | null;
  vmReconcileScheduling?: VmReconcileSchedulingRuntime<ContextGraphReconcileResult>;
  scheduleVmReconcileSweep(): void;
  log: { warn(ctx: OperationContext, message: string): void };
}

it.each([false, true])('runs lifecycle startup and later interval admissions with an active worker (throw=%s)', async failTick => {
  const startup = Object.getOwnPropertyDescriptor(DKGAgentBase, 'VM_RECONCILE_STARTUP_MAX_DELAY_MS')!;
  const interval = Object.getOwnPropertyDescriptor(DKGAgentBase, 'VM_RECONCILE_SWEEP_INTERVAL_MS')!;
  Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_STARTUP_MAX_DELAY_MS', { ...startup, value: 50 });
  Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_SWEEP_INTERVAL_MS', { ...interval, value: 100 });
  const agent = await DKGAgent.create({
    name: 'VmTimerWiring', listenHost: '127.0.0.1',
    chainAdapter: new MockChainAdapter(), syncReconcilerEnabled: true,
    rfc64CatalogActivation: { enabled: false },
  });
  const internals = agent as unknown as TimerInternals;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const execute = vi.spyOn(agent, 'executeVmReconcileForCg').mockImplementation(async (contextGraphId, source) => {
    await blocked;
    return {
      contextGraphId, onChainId: '1', source, status: 'current', attempted: true,
      headOrdinal: 0, watermarkBefore: 0, watermarkAfter: 0, reconciledOrdinals: 0, unresolvedOrdinals: 0,
    };
  });
  const originalEnsure = agent.ensureVmReconcileScheduling.bind(agent);
  let dispatcher: VmReconcileSchedulingRuntime<ContextGraphReconcileResult> | undefined;
  let fakeTimers = false;
  vi.spyOn(agent, 'ensureVmReconcileScheduling').mockImplementation(() => {
    dispatcher = originalEnsure();
    // Keep network startup on real timers. The final lifecycle boundary below
    // is the actual production owner that arms the startup/interval callbacks.
    if (!fakeTimers) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      fakeTimers = true;
    }
    return dispatcher;
  });
  const schedule = vi.spyOn(internals, 'scheduleVmReconcileSweep');
  const warn = vi.spyOn(internals.log, 'warn');
  try {
    expect(agent.vmReconcileEnabled()).toBe(true);
    await agent.start();
    internals.subscribedContextGraphs.clear();
    internals.subscribedContextGraphs.set('bound', { subscribed: true, onChainId: '1', syncMode: 'always-on' });
    agent.subscribeToContextGraph('ui', { syncMode: 'on-demand' });
    expect(Reflect.get(agent, 'config').syncContextGraphs).toContain('ui');
    const opened = internals.subscribedContextGraphs.get('ui')!;
    expect(opened.syncMode).toBe('on-demand');
    internals.subscribedContextGraphs.set('unbound', { subscribed: true, syncMode: 'on-demand' });
    opened.onChainId = '2';
    expect(agent.isVmReconcileTargetSelected('ui')).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(50);
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls.map(([id]) => id)).toEqual(['bound']);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(dispatcher!.snapshot()).toMatchObject({ active: 1, queued: 0 });
    if (failTick) schedule.mockImplementationOnce(() => { throw new Error('scheduler unavailable'); });
    await vi.advanceTimersByTimeAsync(100);
    if (failTick) {
      expect(warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('VM reconcile sweep failed: scheduler unavailable'));
      expect(dispatcher!.snapshot()).toMatchObject({ active: 1, queued: 0 });
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(schedule).toHaveBeenCalledTimes(failTick ? 3 : 2);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(dispatcher!.snapshot()).toMatchObject({ active: 1, queued: 1 });
  } finally {
    release();
    if (internals.vmReconcileStartupTimer) clearTimeout(internals.vmReconcileStartupTimer);
    if (internals.vmReconcileTimer) clearInterval(internals.vmReconcileTimer);
    internals.vmReconcileStartupTimer = null;
    internals.vmReconcileTimer = null;
    await dispatcher?.close();
    vi.useRealTimers();
    await agent.stop();
    Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_STARTUP_MAX_DELAY_MS', startup);
    Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_SWEEP_INTERVAL_MS', interval);
    vi.restoreAllMocks();
  }
});

it('reconciles a registration seen before binding, then advances its watermark after confirmation', async () => {
  const chain = new MockChainAdapter();
  let head = 100;
  const latest = vi.fn(async () => 0n);
  const pinned = vi.fn(async () => 1n);
  Object.assign(chain, { getBlockNumber: async () => head, getContextGraphKCCount: latest,
    getContextGraphKCCountAtBlock: pinned });
  const agent = await DKGAgent.create({ name: 'EarlyRegistration', chainAdapter: chain, rfc64CatalogActivation: { enabled: false } });
  const state = agent as unknown as TimerInternals;
  const sub = { subscribed: true, syncMode: 'on-demand' as const, synced: false, lastReconciledOrdinal: 0 };
  state.subscribedContextGraphs.clear();
  state.subscribedContextGraphs.set('ui', sub);
  vi.spyOn(agent, 'canReadContextGraph').mockResolvedValue(true);
  const ordinal = vi.spyOn(agent, 'reconcileChainOrdinal').mockResolvedValue({ status: 'reconciled', blockNumber: 100 });
  const execute = vi.spyOn(agent, 'executeVmReconcileForCg');
  const runtime = agent.ensureVmReconcileScheduling();
  const tick = async () => { state.scheduleVmReconcileSweep(); await runtime.waitForIdle(); };
  try {
    const resolve = vi.spyOn(agent, 'resolveContextGraphOnChainIdBinding')
      .mockResolvedValue({ onChainId: '42', provenance: 'authoritative' });
    await agent.handleKARegisteredNudge('42', 1n, createOperationContext('system'), undefined, 100);
    expect(resolve).not.toHaveBeenCalled();
    await tick();
    expect(resolve).toHaveBeenCalled();
    expect(state.subscribedContextGraphs.get('ui')?.onChainId).toBe('42');
    expect(ordinal).toHaveBeenCalledOnce();
    expect(await execute.mock.results[0]!.value).toMatchObject({
      unresolvedOrdinals: 0, headOrdinal: 1, watermarkAfter: 0,
    });
    head = 101;
    pinned.mockResolvedValueOnce(0n);
    await tick();
    expect(state.subscribedContextGraphs.get('ui')?.lastReconciledOrdinal).toBe(0);
    head = 105;
    await tick();
    expect(await execute.mock.results[2]!.value).toMatchObject({ watermarkBefore: 0, watermarkAfter: 1 });
    expect(pinned.mock.calls).toEqual([[42n, 100], [42n, 101], [42n, 105]]);
    expect(latest).not.toHaveBeenCalled();
    await tick();
    expect(ordinal).toHaveBeenCalledOnce();
    expect(execute.mock.calls.map(([, source]) => source)).toEqual(['live', 'live', 'live']);
  } finally { await runtime.close(); await agent.stop(); }
});

it.each([[0, false], [1, false], [0, true], [1, true]] as const)('keeps an on-demand graph moving until confirmation (unresolved=%i, reverse=%s)', async (unresolved, reverse) => {
  const agent = await DKGAgent.create({
    name: 'Confirmation', chainAdapter: new MockChainAdapter(), syncReconcilerEnabled: true,
    rfc64CatalogActivation: { enabled: false },
  });
  const state = agent as unknown as TimerInternals;
  state.subscribedContextGraphs.clear();
  const row = { subscribed: true, synced: false, syncMode: 'on-demand' as const };
  if (reverse) {
    state.subscribedContextGraphs.set('ui', row);
    agent.bindSubscriptionReverseNameHashOnChainId('ui', row, '2', agent.contextGraphNameCommitment('ui'));
  } else state.subscribedContextGraphs.set('ui', { ...row, onChainId: '2' });
  const runtime = agent.ensureVmReconcileScheduling();
  let passes = 0;
  const execute = vi.spyOn(agent, 'executeVmReconcileForCg').mockImplementation(async (contextGraphId, source) => ({
    contextGraphId, onChainId: '2', source, status: 'current', attempted: true,
    headOrdinal: 1, watermarkBefore: 0, watermarkAfter: ++passes === 1 ? 0 : 1,
    reconciledOrdinals: 0, unresolvedOrdinals: passes === 1 ? unresolved : 0,
  }));
  try {
    runtime.triggerLive('ui');
    await runtime.waitForIdle();
    expect(passes).toBe(1);
    for (let i = 0; i < 2; i++) {
      state.scheduleVmReconcileSweep();
      await runtime.waitForIdle();
      expect(passes).toBe(2);
    }
    expect(execute.mock.calls.map(([, source]) => source)).toEqual(['live', 'live']);
  } finally { await runtime.close(); await agent.stop(); }
});

it('admits live repairs after a failure, grace and retry delay without sweeping an idle UI graph', async () => {
  const agent = await DKGAgent.create({
    name: 'LiveOnly', chainAdapter: new MockChainAdapter(), syncReconcilerEnabled: true,
    rfc64CatalogActivation: { enabled: false },
  });
  const state = agent as unknown as TimerInternals;
  const runtime = agent.ensureVmReconcileScheduling();
  const target = { localCgId: 'ui', ual: 'did:dkg:mock:31337/0xabc/1', kaId: 1n,
    merkleRoot: '0xb2', eventKind: 'legacy-block' as const, blockNumber: 150 };
  let now = 0;
  const queue = new VmRefreshQueue({ maxEntries: 2, baseBackoffMs: 50, maxBackoffMs: 100, maxAgeMs: 5000, now: () => now });
  Object.assign(agent, { vmRefreshQueue: queue });
  const execute = vi.spyOn(agent, 'executeVmReconcileForCg').mockImplementation(async (contextGraphId, source) => {
    for (const work of queue.due(contextGraphId, 1)) {
      queue.settle(work, work.failures === 0 ? { outcome: 'retry', retryReason: 'timeout' } : { outcome: 'current' });
    }
    return { contextGraphId, onChainId: '2', source, status: 'current', attempted: true,
      headOrdinal: 0, watermarkBefore: 0, watermarkAfter: 0, reconciledOrdinals: 0, unresolvedOrdinals: 0 };
  });
  const tick = async () => {
    state.scheduleVmReconcileSweep();
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  try {
    state.subscribedContextGraphs.clear();
    const row = { subscribed: true, onChainId: '2', syncMode: 'on-demand' };
    state.subscribedContextGraphs.set('ui', row);
    execute.mockRejectedValueOnce(new Error('flush failed'));
    await agent.handleKARegisteredNudge('2', 1n, {} as OperationContext);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(execute).toHaveBeenCalledTimes(1);
    await tick();
    expect(execute).toHaveBeenCalledTimes(2);
    queue.offer(target, 30);
    now = 29; await tick();
    expect(execute).toHaveBeenCalledTimes(2);
    const workers = Reflect.get(agent, 'vmRefreshWorkers');
    workers.set('ui', Promise.resolve());
    now = 30; await tick();
    expect(execute).toHaveBeenCalledTimes(2);
    workers.delete('ui');
    await tick();
    expect(execute).toHaveBeenCalledTimes(3);
    now = 79; await tick();
    expect(execute).toHaveBeenCalledTimes(3);
    now = 80; await tick();
    expect(queue.size).toBe(0);
    await tick();
    expect(execute.mock.calls.map(([, source]) => source)).toEqual(['live', 'live', 'live', 'live']);
    const gate = Promise.withResolvers<ContextGraphReconcileResult>();
    execute.mockImplementationOnce(() => gate.promise);
    let done = false;
    const explicit = agent.runVmReconcileSweep().then(() => { done = true; });
    await tick();
    expect(execute).toHaveBeenCalledTimes(5);
    expect(done).toBe(false);
    queue.offer({ ...target, blockNumber: 151 }, 0);
    await tick();
    expect(runtime.snapshot().queued).toBe(0);
    gate.resolve(await execute.mock.results[3]!.value);
    await explicit;
    expect(done).toBe(true);
    expect(execute).toHaveBeenCalledTimes(5);
    state.subscribedContextGraphs.set('ui', { ...row, coreHosted: true });
    await tick();
    expect(execute.mock.calls.at(-1)?.[1]).toBe('periodic');
    const config = Reflect.get(agent, 'config');
    config.rfc64CatalogExecutionPlan = { ...config.rfc64CatalogExecutionPlan, selectedAuthority: { ui: 'catalog' } };
    state.subscribedContextGraphs.set('ui', row);
    await tick();
    expect(execute.mock.calls.filter(([, source]) => source === 'periodic')).toHaveLength(3);
    state.subscribedContextGraphs.set('unbound', { subscribed: true, syncMode: 'on-demand' });
    await tick();
    expect(execute.mock.calls.flatMap(([id]) => id)).not.toContain('unbound');
    await agent.runVmReconcileSweep();
    expect(execute).toHaveBeenCalledWith('unbound', 'periodic');
  } finally {
    await runtime.close();
    await agent.stop();
    vi.restoreAllMocks();
  }
});

it('pairs a fresh dispatcher with startup admission after a same-instance restart', async () => {
  const startup = Object.getOwnPropertyDescriptor(DKGAgentBase, 'VM_RECONCILE_STARTUP_MAX_DELAY_MS')!;
  Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_STARTUP_MAX_DELAY_MS', { ...startup, value: 1 });
  const agent = await DKGAgent.create({
    name: 'VmTimerRestartWiring', listenHost: '127.0.0.1',
    chainAdapter: new MockChainAdapter(), syncReconcilerEnabled: true,
    rfc64CatalogActivation: { enabled: false },
  });
  const internals = agent as unknown as TimerInternals;
  const execute = vi.spyOn(agent, 'executeVmReconcileForCg').mockImplementation(async (contextGraphId, source) => ({
    contextGraphId, onChainId: '2', source, status: 'current', attempted: true,
    headOrdinal: 0, watermarkBefore: 0, watermarkAfter: 0,
    reconciledOrdinals: 0, unresolvedOrdinals: 0,
  }));
  const originalEnsure = agent.ensureVmReconcileScheduling.bind(agent);
  const runtimes: VmReconcileSchedulingRuntime<ContextGraphReconcileResult>[] = [];
  let fakeTimers = false;
  vi.spyOn(agent, 'ensureVmReconcileScheduling').mockImplementation(() => {
    const runtime = originalEnsure();
    if (!runtimes.includes(runtime)) runtimes.push(runtime);
    if (!fakeTimers) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      fakeTimers = true;
    }
    return runtime;
  });
  try {
    await agent.start();
    expect(runtimes).toHaveLength(1);
    expect(Object.hasOwn(agent, 'vmReconcileDispatcher')).toBe(false);
    await agent.stop();
    expect(runtimes[0]!.snapshot().closed).toBe(true);
    expect(internals.vmReconcileScheduling).toBeUndefined();

    vi.useRealTimers();
    fakeTimers = false;
    await agent.start();
    expect(runtimes).toHaveLength(2);
    expect(runtimes[1]).not.toBe(runtimes[0]);
    internals.subscribedContextGraphs.clear();
    internals.subscribedContextGraphs.set('restart-bound', { subscribed: true, onChainId: '2' });

    await vi.advanceTimersByTimeAsync(1);
    await runtimes[1]!.waitForIdle('restart-bound');
    expect(execute).toHaveBeenCalledWith('restart-bound', 'periodic');
  } finally {
    if (internals.vmReconcileStartupTimer) clearTimeout(internals.vmReconcileStartupTimer);
    if (internals.vmReconcileTimer) clearInterval(internals.vmReconcileTimer);
    internals.vmReconcileStartupTimer = null;
    internals.vmReconcileTimer = null;
    await runtimes.at(-1)?.close();
    vi.useRealTimers();
    await agent.stop();
    Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_STARTUP_MAX_DELAY_MS', startup);
    vi.restoreAllMocks();
  }
});

it('bounds registration hints, refreshes duplicates and only discovers one batch per tick', () => {
  const hints = new VmRegistrationHints(2);
  for (let id = 1; id <= 512; id++) hints.observe(String(id));
  hints.observe('1');
  hints.observe('513');
  expect(hints.match('2')).toBe(false);
  expect(hints.match('1')).toBe(true);
  expect(hints.match('1')).toBe(false);
  expect(hints.discover(['a', 'b', 'c'])).toEqual(['a', 'b']);
  expect(hints.discover(['a', 'b', 'c'])).toEqual(['c']);
  expect(hints.discover(['a', 'b', 'c'])).toEqual([]);
  hints.restart();
  expect(hints.match('513')).toBe(true);
  expect(hints.discover(['a'])).toEqual(['a']);
});

it('offers the ninth unresolved graph while registrations arrive between ticks', async () => {
  const agent = await DKGAgent.create({ name: 'RegistrationRotation', chainAdapter: new MockChainAdapter(),
    rfc64CatalogActivation: { enabled: false } });
  const state = agent as unknown as TimerInternals;
  state.subscribedContextGraphs.clear();
  for (let n = 0; n < 9; n++) state.subscribedContextGraphs.set('ui-' + n, { subscribed: true, syncMode: 'on-demand' });
  const execute = vi.spyOn(agent, 'executeVmReconcileForCg').mockImplementation(async (contextGraphId, source) => ({
    contextGraphId, source, onChainId: '42', status: 'current', attempted: true,
    headOrdinal: 0, watermarkBefore: 0, watermarkAfter: 0, reconciledOrdinals: 0, unresolvedOrdinals: 0,
  }));
  const runtime = agent.ensureVmReconcileScheduling();
  try {
    for (let tick = 0; tick < 2; tick++) {
      const before = execute.mock.calls.length;
      await agent.handleKARegisteredNudge(String(100 + tick), 1n, createOperationContext('system'));
      state.scheduleVmReconcileSweep();
      await runtime.waitForIdle();
      expect(execute.mock.calls.length - before).toBeLessThanOrEqual(8);
    }
    expect(execute).toHaveBeenCalledWith('ui-8', 'live');
  } finally { await runtime.close(); await agent.stop(); }
});

it('reconciles the surviving ordinal after a later registration disappears from the old tip', async () => {
  const chain = new MockChainAdapter();
  let head = 101;
  const pinned = vi.fn(async () => head === 101 ? 2n : 1n);
  Object.assign(chain, { getBlockNumber: async () => head, getContextGraphKCCountAtBlock: pinned });
  const agent = await DKGAgent.create({ name: 'SurvivingEvent', chainAdapter: chain, rfc64CatalogActivation: { enabled: false } });
  const state = agent as unknown as TimerInternals;
  state.subscribedContextGraphs.clear();
  state.subscribedContextGraphs.set('ui', { subscribed: true, onChainId: '42', syncMode: 'on-demand', lastReconciledOrdinal: 0 });
  vi.spyOn(agent, 'canReadContextGraph').mockResolvedValue(true);
  const ordinal = vi.spyOn(agent, 'reconcileChainOrdinal').mockRejectedValue(new Error('tip unavailable'));
  const runtime = agent.ensureVmReconcileScheduling();
  try {
    await agent.handleKARegisteredNudge('42', 1n, createOperationContext('system'), undefined, 100);
    await runtime.waitForIdle();
    expect(state.subscribedContextGraphs.get('ui')?.lastReconciledOrdinal).toBe(0);
    head = 106;
    ordinal.mockClear().mockResolvedValue({ status: 'reconciled', blockNumber: 100 });
    state.scheduleVmReconcileSweep();
    await runtime.waitForIdle();
    expect(pinned.mock.calls).toEqual([[42n, 101], [42n, 106], [42n, 106, { mode: 'pinned', compareAt: 101 }]]);
    expect(ordinal).toHaveBeenCalledOnce();
    expect(state.subscribedContextGraphs.get('ui')?.lastReconciledOrdinal).toBe(1);
  } finally { await runtime.close(); await agent.stop(); }
});

it.each([true, false])('retries uncovered legacy inventory through the real timer (reverse=%s)', async reverse => {
  const chain = new MockChainAdapter();
  let present = reverse;
  let inventory = 0n;
  const count = vi.fn(async () => inventory);
  const read = vi.fn(async (names: readonly string[]) => present ? new Map([[names[0]!, {
    contextGraphId: '42', nameHash: names[0]!, active: true, accessPolicy: 0,
    sourceBlockNumber: '90', sourceBlockHash: '0xabc',
  }]]) : new Map());
  Object.assign(chain, {
    getBlockNumber: async () => 110, getContextGraphKCCount: count, getContextGraphKCCountAtBlock: undefined,
    getContextGraphKCAt: async () => 7n, contextGraphAuthorityIndexRevisionReader: reverse ? undefined : {
      whenIdle: async () => {}, resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: read,
    },
  });
  const agent = await DKGAgent.create({ name: 'LegacyDiscovery', chainAdapter: chain, rfc64CatalogActivation: { enabled: false } });
  const state = agent as unknown as TimerInternals;
  const revalidate = vi.spyOn(agent, 'resolveCurrentNameHashContextGraphBinding').mockResolvedValue({
    provenance: 'reverse-name-hash', onChainId: '42', nameHash: agent.contextGraphNameCommitment('ui'),
  });
  const lookup = reverse ? revalidate : read;
  const row = { subscribed: true, syncMode: 'on-demand' as const, synced: false, lastReconciledOrdinal: 0 };
  state.subscribedContextGraphs.clear();
  state.subscribedContextGraphs.set('ui', row);
  if (reverse) agent.bindSubscriptionReverseNameHashOnChainId('ui', row, '42', agent.contextGraphNameCommitment('ui'));
  vi.spyOn(agent, 'canReadContextGraph').mockResolvedValue(true);
  const ordinal = vi.spyOn(agent, 'reconcileChainOrdinal').mockResolvedValue({ status: 'reconciled', blockNumber: 100 });
  vi.useFakeTimers({ toFake: ['Date'] });
  const runtime = agent.ensureVmReconcileScheduling();
  const tick = async () => {
    vi.setSystemTime(Date.now() + 86_400_000);
    state.scheduleVmReconcileSweep();
    await runtime.waitForIdle();
  };
  try {
    await agent.handleKARegisteredNudge('42', 7n, createOperationContext('system'), undefined, 100);
    if (reverse) await runtime.waitForIdle();
    else await tick();
    expect(lookup).toHaveBeenCalledOnce();
    expect(count).toHaveBeenCalledTimes(reverse ? 1 : 0);
    expect(ordinal).not.toHaveBeenCalled();
    present = true;
    inventory = 1n;
    await tick();
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(ordinal).toHaveBeenCalledOnce();
    expect(state.subscribedContextGraphs.get('ui')?.lastReconciledOrdinal).toBe(reverse ? 0 : 1);
    await tick();
    expect(count).toHaveBeenCalledTimes(reverse ? 2 : 1);
  } finally { vi.useRealTimers(); await runtime.close(); await agent.stop(); }
});

it('reconciles the surviving asset after confirmation when a newer registration disappears', async () => {
  const chain = new MockChainAdapter();
  let head = 101;
  const count = vi.fn(async (_id: bigint, _height: number, proof?: { mode: string }) => {
    if (proof?.mode !== 'allow-confirmed-replacement') throw new Error('registration block not confirmed');
    return 1n;
  });
  Object.assign(chain, { getBlockNumber: async () => head, getContextGraphKCCountAtBlock: count });
  const agent = await DKGAgent.create({ name: 'Orphan', chainAdapter: chain, rfc64CatalogActivation: { enabled: false } });
  const state = agent as unknown as TimerInternals;
  state.subscribedContextGraphs.clear();
  state.subscribedContextGraphs.set('ui', { subscribed: true, syncMode: 'on-demand', onChainId: '42', lastReconciledOrdinal: 0 });
  vi.spyOn(agent, 'canReadContextGraph').mockResolvedValue(true);
  const ordinal = vi.spyOn(agent, 'reconcileChainOrdinal').mockResolvedValue({ status: 'reconciled', blockNumber: 100 });
  const runtime = agent.ensureVmReconcileScheduling();
  try {
    await agent.handleKARegisteredNudge('42', 7n, createOperationContext('system'), undefined, 100, '0xaaa');
    await agent.handleKARegisteredNudge('42', 8n, createOperationContext('system'), undefined, 101, '0xbbb');
    await runtime.waitForIdle();
    expect(ordinal).not.toHaveBeenCalled();
    head = 120;
    state.scheduleVmReconcileSweep();
    await runtime.waitForIdle();
    expect(count).toHaveBeenLastCalledWith(42n, head, { height: 101, hash: '0xbbb', mode: 'allow-confirmed-replacement' });
    expect(ordinal).toHaveBeenCalledOnce();
    expect(state.subscribedContextGraphs.get('ui')?.lastReconciledOrdinal).toBe(1);
  } finally { await runtime.close(); await agent.stop(); }
});

it.each([false, true])('only retires a covered finalized miss (direct reverse nudge=%s)', async reverse => {
  const chain = new MockChainAdapter();
  let through = 99;
  const read = vi.fn(async () => ({ snapshots: new Map(), throughBlock: through }));
  Object.assign(chain, { contextGraphAuthorityIndexRevisionReader: {
    whenIdle: async () => {}, readFinalizedNameBatch: read,
    resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: async () => new Map(),
  } });
  const agent = await DKGAgent.create({ name: 'FinalizedDiscovery', chainAdapter: chain, rfc64CatalogActivation: { enabled: false } });
  const state = agent as unknown as TimerInternals;
  state.subscribedContextGraphs.clear();
  const unbound = { subscribed: true, syncMode: 'on-demand' as const, synced: false };
  state.subscribedContextGraphs.set('ui', unbound);
  vi.spyOn(agent, 'canReadContextGraph').mockResolvedValue(true);
  vi.useFakeTimers({ toFake: ['Date'] });
  const runtime = agent.ensureVmReconcileScheduling();
  const tick = async () => {
    vi.setSystemTime(Date.now() + 86_400_000);
    state.scheduleVmReconcileSweep();
    await runtime.waitForIdle();
  };
  try {
    if (reverse) {
      agent.bindSubscriptionReverseNameHashOnChainId('ui', unbound,
        '42', agent.contextGraphNameCommitment('ui'));
    }
    await agent.handleKARegisteredNudge('42', 1n, createOperationContext('system'), undefined, 100);
    if (reverse) await runtime.waitForIdle();
    else await tick();
    expect(read).toHaveBeenCalledOnce();
    through = 100;
    await tick();
    expect(read).toHaveBeenCalledTimes(2);
    await tick();
    expect(read).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); await runtime.close(); await agent.stop(); }
});

it('accepts a surviving registration after the old tip loses a later one to a reorg', async () => {
  const hints = new VmRegistrationHints(1);
  hints.observe('42', 100, 'ui');
  const pinned = vi.fn().mockResolvedValueOnce(2n).mockResolvedValueOnce(1n).mockRejectedValueOnce(new Error('fell behind'))
    .mockResolvedValueOnce(1n).mockResolvedValueOnce(1n);
  let tip = 101;
  const chain = { getContextGraphKCCountAtBlock: pinned, getBlockNumber: async () => tip };
  const read = () => readVmInventoryCount(42n, chain, hints.lookup(42n), 5, chain.getBlockNumber);
  const first = await read();
  hints.recordCount(42n, hints.lookup(42n), first.count, first.block);
  tip = 106;
  await expect(read()).rejects.toThrow('fell behind');
  await expect(read()).resolves.toEqual({ count: 1, block: 106, covered: true });
  expect(pinned.mock.calls.map(([, block]) => block)).toEqual([101, 106, 106, 106, 106]);
  expect(pinned).toHaveBeenLastCalledWith(42n, 106, { mode: 'pinned', compareAt: 101 });
});

it('keeps newer registration evidence across an older pinned read and a failed provider', async () => {
  const hints = new VmRegistrationHints(1);
  const pending = Promise.withResolvers<bigint>();
  const pinned = vi.fn().mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('tip behind')).mockResolvedValue(2n);
  const chain = { getContextGraphKCCountAtBlock: pinned, getContextGraphKCCount: async () => 3n, getBlockNumber: async () => 103 };
  hints.observe('42', 101);
  expect(hints.match('42')).toBe(true);
  expect(hints.match('42')).toBe(false);
  const observed = hints.lookup(42n);
  const count = async () => (await readVmInventoryCount(42n, chain, hints.lookup(42n), 5, chain.getBlockNumber)).count;
  const first = count();
  hints.observe('42', 105);
  hints.observe('42', 102);
  pending.resolve(1n);
  expect(await first).toBe(1);
  hints.acknowledge(42n, observed);
  await expect(count()).rejects.toThrow('tip behind');
  expect(await count()).toBe(2);
  hints.recordCount(42n, hints.lookup(42n), 2, 105);
  expect(pinned.mock.calls).toEqual([[42n, 103], [42n, 105], [42n, 105]]);
  pinned.mockResolvedValueOnce(1n);
  await expect(count()).rejects.toThrow('fell behind an unfinished registration');
  hints.acknowledge(42n, hints.lookup(42n));
  expect(await count()).toBe(3);
});

it.each([7n, 8n])('only accepts a confirmed lower replay for asset 7 (replay %s)', async replayId => {
  const hints = new VmRegistrationHints(1);
  hints.observe('42', 101, 'ui', { kaId: 7n, blockHash: '0xaaa' });
  hints.observe('42', 100, 'ui', { kaId: replayId, blockHash: '0xbbb' });
  let head = 105;
  const count = vi.fn(async (_id: bigint, _height: number, anchor?: { replay?: { height: number; hash: string } }) => {
    if (anchor?.replay?.hash !== '0xbbb') throw new Error('unconfirmed');
    return 6n;
  });
  const read = () => readVmInventoryCount(42n, { getContextGraphKCCountAtBlock: count }, hints.lookup(42n), 5, async () => head);
  await expect(read()).rejects.toThrow('unconfirmed');
  expect(hints.lookup(42n)?.block).toBe(101);
  head++;
  if (replayId !== 7n) {
    await expect(read()).rejects.toThrow('unconfirmed');
    expect(count).toHaveBeenLastCalledWith(42n, 106, { mode: 'allow-confirmed-replacement', height: 101, hash: '0xaaa' });
    return;
  }
  expect((await read()).count).toBe(6);
  expect(count).toHaveBeenLastCalledWith(42n, 106, { mode: 'allow-confirmed-replacement', height: 101, hash: '0xaaa', replay: { height: 100, hash: '0xbbb' } });
});

it('rechecks held ordinals when a replacement registers a different asset at the same count', async () => {
  const chain = new MockChainAdapter();
  let head = 100;
  let asset = 17n;
  Object.assign(chain, {
    getBlockNumber: async () => head,
    getContextGraphKCCountAtBlock: async () => 2n,
    getContextGraphKCAt: async () => asset,
  });
  const agent = await DKGAgent.create({ name: 'SameCount', chainAdapter: chain, rfc64CatalogActivation: { enabled: false } });
  const state = agent as unknown as TimerInternals;
  state.subscribedContextGraphs.clear();
  const sub = { subscribed: true, syncMode: 'on-demand', onChainId: '42', lastReconciledOrdinal: 1 };
  state.subscribedContextGraphs.set('ui', sub);
  vi.spyOn(agent, 'canReadContextGraph').mockResolvedValue(true);
  const materialized: bigint[] = [];
  vi.spyOn(agent, 'reconcileChainOrdinal').mockImplementation(async (_key, id, ordinal) => {
    expect(ordinal).toBe(1);
    expect(sub.lastReconciledOrdinal).toBe(1);
    materialized.push(await chain.getContextGraphKCAt(id, BigInt(ordinal)));
    return { status: 'reconciled', blockNumber: 100 };
  });
  const runtime = agent.ensureVmReconcileScheduling();
  try {
    await agent.handleKARegisteredNudge('42', asset, createOperationContext('system'), undefined, 100, '0xaaa');
    await runtime.waitForIdle();
    expect(materialized).toEqual([17n]);
    expect(sub.lastReconciledOrdinal).toBe(1);
    head = 106;
    asset = 18n;
    await agent.handleKARegisteredNudge('42', asset, createOperationContext('system'), undefined, 100, '0xbbb');
    await runtime.waitForIdle();
    expect(materialized).toEqual([17n, 18n]);
    expect(sub.lastReconciledOrdinal).toBe(2);
  } finally { vi.restoreAllMocks(); await runtime.close(); await agent.stop(); }
});

it('keeps an observed registration when an equal-height provider is on another fork', async () => {
  const chain = new MockChainAdapter();
  let canonical = false;
  const pinned = vi.fn(async (_id: bigint, _height: number, registration?: { height: number; hash: string }) => {
    if (registration?.hash !== (canonical ? '0xaaa' : '0xbbb')) throw new Error('fork has not converged');
    return canonical ? 5n : 4n;
  });
  Object.assign(chain, { getBlockNumber: async () => 106, getContextGraphKCCountAtBlock: pinned });
  const agent = await DKGAgent.create({ name: 'Forked', chainAdapter: chain, rfc64CatalogActivation: { enabled: false } });
  const state = agent as unknown as TimerInternals;
  const sub = { subscribed: true, syncMode: 'on-demand', onChainId: '42', lastReconciledOrdinal: 4 };
  state.subscribedContextGraphs.clear();
  state.subscribedContextGraphs.set('ui', sub);
  vi.spyOn(agent, 'canReadContextGraph').mockResolvedValue(true);
  const ordinal = vi.spyOn(agent, 'reconcileChainOrdinal').mockResolvedValue({ status: 'reconciled', blockNumber: 100 });
  const runtime = agent.ensureVmReconcileScheduling();
  try {
    await agent.handleKARegisteredNudge('42', 99n, createOperationContext('system'), undefined, 100, '0xaaa');
    await runtime.waitForIdle();
    expect(ordinal).not.toHaveBeenCalled();
    expect(sub.lastReconciledOrdinal).toBe(4);
    canonical = true;
    state.scheduleVmReconcileSweep();
    await runtime.waitForIdle();
    expect(pinned.mock.calls).toEqual(Array(2).fill([42n, 106, { mode: 'allow-confirmed-replacement', height: 100, hash: '0xaaa' }]));
    expect(ordinal).toHaveBeenCalledOnce();
    expect(sub.lastReconciledOrdinal).toBe(5);
  } finally { await runtime.close(); await agent.stop(); }
});

it.each([0n, 1n])('retries a stale count %s at or below the watermark until covered', async stale => {
  const chain = new MockChainAdapter();
  let head = 99, observed = stale;
  const count = vi.fn(async () => observed);
  // Exercise the fallback for adapters that have no block-pinned count method.
  Object.assign(chain, { getBlockNumber: async () => head, getContextGraphKCCount: count,
    getContextGraphKCCountAtBlock: undefined, getContextGraphKCAt: async (_id: bigint, index: bigint) => index === 1n ? 99n : 1n });
  const agent = await DKGAgent.create({ name: 'LaggedTip', chainAdapter: chain, rfc64CatalogActivation: { enabled: false } });
  const state = agent as unknown as TimerInternals;
  const sub = { subscribed: true, syncMode: 'on-demand' as const, synced: false, lastReconciledOrdinal: 1, onChainId: '42' };
  state.subscribedContextGraphs.clear();
  state.subscribedContextGraphs.set('ui', sub);
  vi.spyOn(agent, 'canReadContextGraph').mockResolvedValue(true);
  const ordinal = vi.spyOn(agent, 'reconcileChainOrdinal').mockResolvedValue({ status: 'reconciled', blockNumber: 100 });
  const runtime = agent.ensureVmReconcileScheduling();
  try {
    await agent.handleKARegisteredNudge('42', 99n, createOperationContext('system'), undefined, 100);
    await runtime.waitForIdle();
    expect(count).toHaveBeenCalledOnce();
    expect(ordinal).not.toHaveBeenCalled();
    head = 110;
    state.scheduleVmReconcileSweep();
    await runtime.waitForIdle();
    expect(count).toHaveBeenCalledTimes(2);
    expect(ordinal).not.toHaveBeenCalled();
    state.scheduleVmReconcileSweep();
    await runtime.waitForIdle();
    expect(count).toHaveBeenCalledTimes(3);
    // The independent head is current, while the count endpoint still lags.
    observed = 2n;
    state.scheduleVmReconcileSweep();
    await runtime.waitForIdle();
    expect(sub.lastReconciledOrdinal).toBe(2);
    expect(ordinal).toHaveBeenCalledOnce();
    state.scheduleVmReconcileSweep();
    await runtime.waitForIdle();
    expect(count).toHaveBeenCalledTimes(4);
  } finally { await runtime.close(); await agent.stop(); }
});

it.each([true, false])('retains registrations through same-instance startup (already bound=%s)', async bound => {
  const chain = new MockChainAdapter();
  // The synthetic registration below emits only an event. Model its inventory
  // at the same boundary used by the production scheduler.
  const pinned = vi.spyOn(chain, 'getContextGraphKCCountAtBlock').mockResolvedValue(1n);
  const agent = await DKGAgent.create({ name: 'EarlyPoll', listenHost: '127.0.0.1', chainAdapter: chain,
    rfc64CatalogActivation: { enabled: false } });
  const state = agent as unknown as TimerInternals;
  const gate = Promise.withResolvers<void>();
  try {
    await agent.start();
    await agent.stop();
    state.subscribedContextGraphs.clear();
    const row = { subscribed: true, syncMode: 'on-demand', synced: false, onChainId: bound ? '42' : undefined, lastReconciledOrdinal: 0 };
    if (!bound) vi.spyOn(agent, 'resolveContextGraphOnChainIdBinding')
      .mockResolvedValue({ onChainId: '42', provenance: 'authoritative' });
    state.subscribedContextGraphs.set('ui', row);
    chain.__emitKARegisteredToContextGraph(42n, 3n);
    const start = ChainEventPoller.prototype.start;
    vi.spyOn(ChainEventPoller.prototype, 'start').mockImplementationOnce(async function (this: ChainEventPoller) {
      await start.call(this);
      await gate.promise;
    });
    vi.spyOn(agent, 'canReadContextGraph').mockResolvedValue(true);
    const ordinal = vi.spyOn(agent, 'reconcileChainOrdinal').mockResolvedValue({ status: 'reconciled', blockNumber: 1 });
    const intake = vi.spyOn(agent, 'handleKARegisteredNudge');
    const starting = agent.start();
    try {
      await vi.waitFor(() => expect(intake).toHaveBeenCalledOnce(), { timeout: 5000 });
      expect(state.vmReconcileScheduling).toBeUndefined();
      if (bound) {
        for (let i = 0; i < 513; i++) {
          await agent.handleKARegisteredNudge(String(5000 + i), 3n, createOperationContext('system'), undefined, 101);
        }
      }
      expect(ordinal).not.toHaveBeenCalled();
    } finally { gate.resolve(); await starting; }
    state.scheduleVmReconcileSweep();
    await state.vmReconcileScheduling!.waitForIdle('ui');
    expect(ordinal).toHaveBeenCalledOnce();
    const eventBlock = intake.mock.calls[0]![4];
    expect(eventBlock).toEqual(expect.any(Number));
    expect(pinned.mock.calls[0]![1]).toBeGreaterThanOrEqual(eventBlock!);
    expect(row.onChainId).toBe('42');
    expect(row.lastReconciledOrdinal).toBe(1);
  } finally { vi.restoreAllMocks(); await agent.stop(); }
}, 30_000);

it('reconciles an on-demand registration replacing an already scanned live block', async () => {
  const chain = new MockChainAdapter();
  let head = 10;
  Object.assign(chain, { getBlockNumber: async () => head });
  const count = vi.spyOn(chain, 'getContextGraphKCCountAtBlock')
    .mockRejectedValueOnce(new Error('registration block changed')).mockResolvedValue(1n);
  const agent = await DKGAgent.create({ name: 'Replacement', listenHost: '127.0.0.1', chainAdapter: chain,
    rfc64CatalogActivation: { enabled: false } });
  const state = agent as unknown as TimerInternals & { chainPoller: { waitForCurrentPoll(): Promise<void>; poll(): Promise<void> } };
  const sub = { subscribed: true, syncMode: 'on-demand', synced: false, onChainId: '42', lastReconciledOrdinal: 0 };
  state.subscribedContextGraphs.set('replaced', sub);
  vi.spyOn(agent, 'canReadContextGraph').mockResolvedValue(true);
  const ordinal = vi.spyOn(agent, 'reconcileChainOrdinal').mockResolvedValue({ status: 'reconciled', blockNumber: 1 });
  const intake = vi.spyOn(agent, 'handleKARegisteredNudge');
  try {
    await agent.start();
    await state.chainPoller.waitForCurrentPoll();
    expect(count).not.toHaveBeenCalled();
    chain.__emitKARegisteredToContextGraph(42n, 3n, '0xABC');
    head++;
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
    try { await state.chainPoller.poll(); } finally { clock.mockRestore(); }
    await state.vmReconcileScheduling!.waitForIdle();
    expect(intake).toHaveBeenCalledOnce();
    expect(intake.mock.calls[0]![4]).toBeLessThanOrEqual(10);
    expect(count).toHaveBeenCalledWith(42n, head, { mode: 'allow-confirmed-replacement', height: intake.mock.calls[0]![4], hash: '0xabc' });
    expect(ordinal).not.toHaveBeenCalled();
    expect(sub.lastReconciledOrdinal).toBe(0);
    state.scheduleVmReconcileSweep();
    await state.vmReconcileScheduling!.waitForIdle();
    expect(ordinal).toHaveBeenCalledOnce();
    expect(sub.lastReconciledOrdinal).toBe(1);
  } finally { await agent.stop(); vi.restoreAllMocks(); }
}, 15_000);

it('resumes a manual pending ordinal on startup without a registration or an idle graph scan', async () => {
  const chain = new MockChainAdapter();
  let height = 100;
  const count = vi.fn(async (id: bigint) => id === 42n ? 1n : 0n);
  Object.assign(chain, { getBlockNumber: async () => height, getContextGraphKCCount: count });
  const agent = await DKGAgent.create({ name: 'ManualRestart', listenHost: '127.0.0.1', chainAdapter: chain,
    syncReconcilerEnabled: false, rfc64CatalogActivation: { enabled: false } });
  const state = agent as unknown as TimerInternals;
  const startup = Object.getOwnPropertyDescriptor(DKGAgentBase, 'VM_RECONCILE_STARTUP_MAX_DELAY_MS')!;
  Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_STARTUP_MAX_DELAY_MS', { ...startup, value: 1 });
  try {
    const sub = { subscribed: true, syncMode: 'on-demand', onChainId: '42', lastReconciledOrdinal: 0 };
    state.subscribedContextGraphs.set('manual', sub);
    state.subscribedContextGraphs.set('idle', { ...sub, onChainId: '43' });
    vi.spyOn(agent, 'canReadContextGraph').mockResolvedValue(true);
    const intake = vi.spyOn(agent, 'handleKARegisteredNudge');
    vi.spyOn(agent, 'reconcileChainOrdinal').mockResolvedValue({ status: 'reconciled', blockNumber: 100 });
    await agent.start();
    const runtime = agent.ensureVmReconcileScheduling();
    const first = await runtime.triggerManual('manual');
    expect(first).toMatchObject({ headOrdinal: 1, watermarkAfter: 0 });
    await runtime.waitForIdle();
    await agent.stop();
    height = 110;
    count.mockClear();
    await agent.start();
    await vi.waitFor(() => expect(state.subscribedContextGraphs.get('manual')?.lastReconciledOrdinal).toBe(1), { timeout: 5000 });
    expect(count).toHaveBeenCalledWith(42n);
    expect(count).not.toHaveBeenCalledWith(43n);
    expect(intake).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_STARTUP_MAX_DELAY_MS', startup);
    await agent.stop();
    vi.restoreAllMocks();
  }
}, 30_000);

it.each(['inventory', 'flush'])('restores a checkpointed registration after a failed %s', async failure => {
  const chain = new MockChainAdapter();
  const count = vi.spyOn(chain, 'getContextGraphKCCountAtBlock').mockResolvedValue(1n);
  if (failure === 'inventory') count.mockRejectedValue(new Error('node lagging'));
  const cursors = new Map<string, number>();
  // The checkpoint is past the replay window. Recovery must use the retained intent.
  Object.assign(chain, { getBlockNumber: async () => 100 });
  const agent = await DKGAgent.create({ name: 'Checkpoint', listenHost: '127.0.0.1', chainAdapter: chain,
    chainEventCursorStore: {
      loadLane: async lane => cursors.get(lane),
      saveLane: async (lane, block) => { cursors.set(lane, block); },
    },
    rfc64CatalogActivation: { enabled: false } });
  const state = agent as unknown as TimerInternals;
  const startup = Object.getOwnPropertyDescriptor(DKGAgentBase, 'VM_RECONCILE_STARTUP_MAX_DELAY_MS')!;
  Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_STARTUP_MAX_DELAY_MS', { ...startup, value: 1 });
  try {
    const sub = { subscribed: true, syncMode: 'on-demand', synced: false, onChainId: '42', lastReconciledOrdinal: 0 };
    state.subscribedContextGraphs.set('checkpoint', sub);
    const store = (agent as unknown as { store: { flush?: (options?: { source?: string }) => Promise<void> } }).store;
    const original = store.flush?.bind(store);
    let flushFailures = 0, recovered = false;
    store.flush = async options => {
      if (options?.source === 'agent.vmReconcile.materialization.flush' && failure === 'flush' && !recovered) {
        flushFailures++;
        throw new Error('materialization flush failed');
      }
      await original?.(options);
    };
    vi.spyOn(agent, 'canReadContextGraph').mockResolvedValue(true);
    const ordinal = vi.spyOn(agent, 'reconcileChainOrdinal').mockResolvedValue({ status: 'reconciled', blockNumber: 1 });
    const intake = vi.spyOn(agent, 'handleKARegisteredNudge');
    chain.__emitKARegisteredToContextGraph(42n, 3n);
    await agent.start();
    await vi.waitFor(() => expect(count).toHaveBeenCalled(), { timeout: 5000 });
    await state.vmReconcileScheduling!.waitForIdle();
    expect(intake).toHaveBeenCalledOnce();
    // A concurrent startup sweep may also retry before stop. Fail every
    // materialization flush until the graph has actually been restarted.
    expect(flushFailures > 0).toBe(failure === 'flush');
    expect(ordinal).toHaveBeenCalledTimes(flushFailures);
    expect(sub.lastReconciledOrdinal).toBe(0);
    expect(cursors.get('vmReconcile')).toBeGreaterThanOrEqual(intake.mock.calls[0]![4]!);
    await agent.stop();
    recovered = true;
    count.mockClear().mockResolvedValue(1n);
    await agent.start();
    await vi.waitFor(() => expect(sub.lastReconciledOrdinal).toBe(1), { timeout: 5000 });
    expect(count).toHaveBeenCalled();
    expect(ordinal).toHaveBeenCalledTimes(flushFailures + 1);
    expect(intake).toHaveBeenCalledOnce();
  } finally {
    Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_STARTUP_MAX_DELAY_MS', startup);
    vi.restoreAllMocks();
    await agent.stop();
  }
}, 30_000);

it('keeps a newer registration received while the first inventory read is running', async () => {
  const chain = new MockChainAdapter();
  let head = 110;
  const gate = Promise.withResolvers<bigint>();
  const pinned = vi.spyOn(chain, 'getContextGraphKCCountAtBlock').mockReturnValueOnce(gate.promise).mockResolvedValue(2n);
  Object.assign(chain, { getBlockNumber: async () => head });
  const agent = await DKGAgent.create({ name: 'RunningRegistration', chainAdapter: chain, rfc64CatalogActivation: { enabled: false } });
  const state = agent as unknown as TimerInternals;
  const sub = { subscribed: true, syncMode: 'on-demand' as const, synced: false, lastReconciledOrdinal: 0, onChainId: '42' };
  state.subscribedContextGraphs.clear();
  state.subscribedContextGraphs.set('ui', sub);
  vi.spyOn(agent, 'canReadContextGraph').mockResolvedValue(true);
  const ordinal = vi.spyOn(agent, 'reconcileChainOrdinal').mockResolvedValue({ status: 'reconciled', blockNumber: 100 });
  const runtime = agent.ensureVmReconcileScheduling();
  try {
    await agent.handleKARegisteredNudge('42', 17n, createOperationContext('system'), undefined, 100);
    await vi.waitFor(() => expect(pinned).toHaveBeenCalledOnce());
    head = 125;
    await agent.handleKARegisteredNudge('42', 18n, createOperationContext('system'), undefined, 120);
    gate.resolve(1n);
    await runtime.waitForIdle();
    state.scheduleVmReconcileSweep();
    await runtime.waitForIdle();
    expect(pinned.mock.calls).toEqual([[42n, 110], [42n, 125]]);
    expect(sub.lastReconciledOrdinal).toBe(2);
    expect(ordinal).toHaveBeenCalledTimes(2);
    state.scheduleVmReconcileSweep();
    await runtime.waitForIdle();
    expect(pinned).toHaveBeenCalledTimes(2);
  } finally { gate.resolve(1n); await runtime.close(); await agent.stop(); }
});

it.each(['lag', 'append', 'flush', 'host'] as const)('keeps live registration progress safe through %s', async scenario => {
  const chain = new MockChainAdapter();
  let head = scenario === 'lag' ? 95 : scenario === 'append' ? 100 : 110;
  Object.assign(chain, {
    getBlockNumber: async () => head,
    getContextGraphKCCountAtBlock: async (_id: bigint, height: number) =>
      scenario === 'append' ? BigInt(1 + Math.floor((height - 100) / 4)) : 1n,
  });
  const agent = await DKGAgent.create({ name: 'LiveInventory', chainAdapter: chain, rfc64CatalogActivation: { enabled: false } });
  const state = agent as unknown as TimerInternals;
  const sub = { subscribed: true, syncMode: 'on-demand' as const, synced: false, lastReconciledOrdinal: 0 };
  state.subscribedContextGraphs.clear();
  state.subscribedContextGraphs.set('ui', sub);
  if (scenario === 'host') {
    state.subscribedContextGraphs.set('42', { subscribed: false, coreHosted: true, onChainId: '42', lastReconciledOrdinal: 0 });
    vi.spyOn(agent, 'resolveCurrentNameHashContextGraphBinding').mockResolvedValue({
      provenance: 'reverse-name-hash', onChainId: '42', nameHash: agent.contextGraphNameCommitment('ui'),
    });
    agent.bindSubscriptionReverseNameHashOnChainId('ui', sub, '42', agent.contextGraphNameCommitment('ui'));
  } else Object.assign(sub, { onChainId: '42' });
  vi.spyOn(agent, 'canReadContextGraph').mockResolvedValue(true);
  const ordinals: string[] = [];
  vi.spyOn(agent, 'reconcileChainOrdinal').mockImplementation(async (local, _id, ordinal, block) => {
    ordinals.push(local + '/' + ordinal);
    return { status: 'reconciled', blockNumber: scenario === 'flush' || scenario === 'host' ? 100 : block! };
  });
  const runtime = agent.ensureVmReconcileScheduling();
  const nudge = (height: number, hash: string) => agent.handleKARegisteredNudge(
    '42', BigInt(height), createOperationContext('system'), undefined, height, hash);
  const tick = async () => { state.scheduleVmReconcileSweep(); await runtime.waitForIdle(); };
  const gate = Promise.withResolvers<void>();
  try {
    if (scenario === 'flush') {
      const store = (agent as unknown as { store: { flush?: (options?: { source?: string }) => Promise<void> } }).store;
      const original = store.flush?.bind(store);
      const started = Promise.withResolvers<void>();
      let held = true;
      store.flush = async options => {
        if (held && options?.source === 'agent.vmReconcile.materialization.flush') {
          started.resolve();
          await gate.promise;
          held = false;
        }
        await original?.(options);
      };
      await nudge(100, '0xaaa');
      await started.promise;
      const hints = (agent as unknown as { vmRegistrationHints: VmRegistrationHints }).vmRegistrationHints;
      hints.observe('42', 100, 'ui', { kaId: 101n, blockHash: '0xbbb' });
      gate.resolve();
      await runtime.waitForIdle();
      expect(sub.lastReconciledOrdinal).toBe(0);
      expect(ordinals).toEqual(['ui/0']);
      await tick();
      expect(ordinals).toEqual(['ui/0', 'ui/0']);
      expect(sub.lastReconciledOrdinal).toBe(1);
      return;
    }
    await nudge(100, '0xaaa');
    await runtime.waitForIdle();
    if (scenario === 'host') {
      expect(new Set(ordinals)).toEqual(new Set(['ui/0', '42/0']));
      return;
    }
    expect(sub.lastReconciledOrdinal).toBe(0);
    if (scenario === 'lag') {
      head = 100;
      await tick();
      expect(sub.lastReconciledOrdinal).toBe(0);
      head = 105;
      await tick();
      expect(ordinals).toEqual(['ui/0']);
    } else {
      for (head of [104, 108]) {
        await nudge(head, '0x' + head);
        await runtime.waitForIdle();
      }
      expect(ordinals).toEqual(['ui/0', 'ui/1', 'ui/2']);
    }
    expect(sub.lastReconciledOrdinal).toBe(1);
  } finally { gate.resolve(); vi.restoreAllMocks(); await runtime.close(); await agent.stop(); }
});
