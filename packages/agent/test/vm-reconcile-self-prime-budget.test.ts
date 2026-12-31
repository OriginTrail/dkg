import { AgentWorkLifetime } from '../src/agent-work-lifetime.js';
import { afterEach, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { createOperationContext, SYSTEM_CONTEXT_GRAPHS } from '@origintrail-official/dkg-core';
import { DKGAgent } from '../src/index.js';
import { DKGAgentBase } from '../src/dkg-agent-base.js';
import { VmReconcileShutdownTimeoutError } from '../src/vm-reconcile-service.js';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import {
  VmReconcileSchedulingRuntime,
} from '../src/chain-reconciler.js';

type Subscription = { subscribed: boolean; coreHosted?: boolean; onChainId?: string };
interface Internals {
  subscribedContextGraphs: Map<string, Subscription>;
  contextGraphRegistrationsInFlight: Set<string>;
  localContextGraphProvenance: { recordLocalCreate(id: string): void };
  node: unknown;
  vmReconcileScheduling: VmReconcileSchedulingRuntime<boolean>;
  workLifetime: AgentWorkLifetime;
  resolveVmReconcileTarget(cg: string, isCurrent?: () => boolean, signal?: AbortSignal): Promise<unknown>;
  runVmReconcileSweep(): Promise<void>;
  scheduleVmReconcileSweep(): void;
  handleKARegisteredNudge(id: string, ka: bigint, context: ReturnType<typeof createOperationContext>): Promise<string | null>;
  openVmReconcileRotationState(): void;
  closeVmReconcileRotationState(): void;
  log: { warn(ctx: unknown, message: string): void };
  resolveContextGraphOnChainIdBinding(id: string): Promise<{ onChainId: string; provenance: 'ontology' } | null>;
}
const agents: DKGAgent[] = [];
const dispatchers: VmReconcileSchedulingRuntime<boolean>[] = [];
function installVmReconcileScheduling(
  internals: Internals,
  scheduling: VmReconcileSchedulingRuntime<boolean>,
): VmReconcileSchedulingRuntime<boolean> {
  internals.vmReconcileScheduling = scheduling;
  return scheduling;
}
afterEach(async () => {
  for (const dispatcher of dispatchers.splice(0)) await dispatcher.close();
  for (const agent of agents.splice(0)) await agent.stop();
  vi.restoreAllMocks();
});
async function fixture(unbound: number, maxPending = 64) {
  const agent = await DKGAgent.create({ name: 'BoundedSelfPrime', chainAdapter: new MockChainAdapter() });
  agents.push(agent);
  const internals = agent as unknown as Internals;
  internals.node = { peerId: '12D3KooWSelfPrimeBudget', libp2p: { getPeers: () => [] } };
  internals.workLifetime.open(); internals.openVmReconcileRotationState();
  for (let i = 0; i < unbound; i++) internals.subscribedContextGraphs.set(`cg-${i}`, { subscribed: true });
  const order: string[] = [];
  const canRead = vi.spyOn(agent, 'canReadContextGraph').mockResolvedValue(true);
  const resolve = vi.spyOn(internals, 'resolveContextGraphOnChainIdBinding').mockImplementation(async (id) => {
    order.push(`resolve:${id}`); return null;
  });
  const installDispatcher = () => {
    const signal = internals.workLifetime.signal;
    const dispatcher = installVmReconcileScheduling(internals, new VmReconcileSchedulingRuntime(async (cg) => {
      order.push(`dispatch:${cg}`);
      await internals.resolveVmReconcileTarget(cg, () => !signal.aborted, signal);
      return true;
    }, () => undefined, { concurrency: 1, maxPending }));
    dispatchers.push(dispatcher);
    return dispatcher;
  };
  installDispatcher();
  const triggerLive = vi.spyOn(internals.vmReconcileScheduling, 'triggerLive');
  return { agent, internals, resolve, canRead, order, triggerLive, installDispatcher };
}

it('answers selected membership for subscribed, hosted, discovery and catalog targets without admitting work', async () => {
  const { agent, internals, resolve, canRead, order } = await fixture(2);
  internals.subscribedContextGraphs.set('bound', { subscribed: true, onChainId: '31' });
  internals.subscribedContextGraphs.set('local-bound', { subscribed: true, onChainId: '34' });
  internals.localContextGraphProvenance.recordLocalCreate('local-bound');
  internals.subscribedContextGraphs.set('hosted', { subscribed: false, coreHosted: true, onChainId: '32' });
  internals.subscribedContextGraphs.set('hosted-unbound', { subscribed: false, coreHosted: true });
  internals.subscribedContextGraphs.set('inactive', { subscribed: false, onChainId: '33' });
  internals.subscribedContextGraphs.set(SYSTEM_CONTEXT_GRAPHS.AGENTS, { subscribed: true });
  internals.subscribedContextGraphs.set(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY, { subscribed: true });
  internals.subscribedContextGraphs.set('local-unregistered', { subscribed: true });
  internals.localContextGraphProvenance.recordLocalCreate('local-unregistered');
  internals.subscribedContextGraphs.set('registering', { subscribed: true });
  internals.contextGraphRegistrationsInFlight.add('registering');
  internals.localContextGraphProvenance.recordLocalCreate('catalog-local');
  vi.spyOn(agent, 'rfc64SelectedVmReconcileTargetIds')
    .mockReturnValue(['catalog', 'catalog-local', 'cg-0']);
  for (const key of ['bound', 'local-bound', 'hosted', 'catalog', 'cg-0', 'cg-1']) {
    expect(agent.isVmReconcileTargetSelected(key)).toBe(true);
  }
  for (const key of [
    'hosted-unbound',
    'inactive',
    'missing',
    'local-unregistered',
    'catalog-local',
    'registering',
    SYSTEM_CONTEXT_GRAPHS.AGENTS,
    SYSTEM_CONTEXT_GRAPHS.ONTOLOGY,
  ]) {
    expect(agent.isVmReconcileTargetSelected(key)).toBe(false);
  }
  expect(resolve).not.toHaveBeenCalled();
  expect(canRead).not.toHaveBeenCalled();
  expect(order).toEqual([]);
  const schedule = vi.spyOn(internals.vmReconcileScheduling, 'scheduleSweep').mockImplementation(() => {});
  internals.scheduleVmReconcileSweep();
  expect(schedule).toHaveBeenCalledWith(
    ['bound', 'local-bound', 'hosted', 'catalog', 'cg-0'],
    ['cg-1'],
    expect.any(Function),
  );
  internals.subscribedContextGraphs.delete('bound');
  expect(agent.isVmReconcileTargetSelected('bound')).toBe(false);
});

it('rejects system, local-unregistered and actively-registering graphs at the VM execution boundary without chain reads', async () => {
  const { internals, resolve, canRead } = await fixture(0);
  internals.subscribedContextGraphs.set(SYSTEM_CONTEXT_GRAPHS.AGENTS, { subscribed: true });
  internals.subscribedContextGraphs.set('local-unregistered', { subscribed: true });
  internals.localContextGraphProvenance.recordLocalCreate('local-unregistered');
  internals.subscribedContextGraphs.set('registering', { subscribed: true });
  internals.contextGraphRegistrationsInFlight.add('registering');

  await expect(internals.resolveVmReconcileTarget(SYSTEM_CONTEXT_GRAPHS.AGENTS))
    .rejects.toMatchObject({ code: 'ContextGraphNotFound' });
  await expect(internals.resolveVmReconcileTarget('local-unregistered'))
    .rejects.toMatchObject({ code: 'ContextGraphNotFound' });
  await expect(internals.resolveVmReconcileTarget('registering'))
    .rejects.toMatchObject({ name: 'VmReconcileQueueClosedError' });
  expect(resolve).not.toHaveBeenCalled();
  expect(canRead).not.toHaveBeenCalled();
});

it('performs zero unbound resolution calls for a burst of unmatched live events', async () => {
  const { internals, resolve, canRead, triggerLive } = await fixture(50);
  for (let event = 0; event < 100; event++) {
    expect(await internals.handleKARegisteredNudge(String(1_000 + event), BigInt(event), createOperationContext('system'))).toBeNull();
  }
  expect(resolve.mock.calls.length).toBe(0);
  expect(canRead.mock.calls.length).toBe(0);
  expect(triggerLive).not.toHaveBeenCalled();
});

it('enforces the production unbound batch size through the agent-owned runtime', async () => {
  const count = DKGAgentBase.VM_RECONCILE_UNBOUND_BATCH_SIZE + 5;
  const agent = await DKGAgent.create({
    name: 'ProductionBoundedSelfPrime',
    chainAdapter: new MockChainAdapter(),
    syncReconcilerEnabled: true,
  });
  agents.push(agent);
  const internals = agent as unknown as Internals;
  internals.node = {
    peerId: '12D3KooWProductionSelfPrimeBudget',
    libp2p: { getPeers: () => [] },
  };
  internals.workLifetime.open(); internals.openVmReconcileRotationState();
  for (let i = 0; i < count; i++) {
    internals.subscribedContextGraphs.set(`production-cg-${i}`, { subscribed: true });
  }
  const canRead = vi.spyOn(agent, 'canReadContextGraph').mockResolvedValue(false);
  const scheduling = agent.ensureVmReconcileScheduling();

  internals.scheduleVmReconcileSweep();
  await scheduling.waitForIdle();

  expect(canRead).toHaveBeenCalledTimes(DKGAgentBase.VM_RECONCILE_UNBOUND_BATCH_SIZE);
});

it('forwards the configured periodic bound cap through the production runtime factory', async () => {
  const configuration = DKGAgentBase as unknown as { VM_RECONCILE_PERIODIC_BOUND_BATCH_SIZE: number };
  const original = configuration.VM_RECONCILE_PERIODIC_BOUND_BATCH_SIZE;
  configuration.VM_RECONCILE_PERIODIC_BOUND_BATCH_SIZE = 2;
  try {
    const agent = await DKGAgent.create({
      name: 'ProductionBoundTimerCap',
      chainAdapter: new MockChainAdapter(),
      syncReconcilerEnabled: true,
    });
    agents.push(agent);
    const internals = agent as unknown as Internals;
    internals.node = {
      peerId: '12D3KooWProductionBoundTimerCap',
      libp2p: { getPeers: () => [] },
    };
    internals.workLifetime.open(); internals.openVmReconcileRotationState();
    for (let i = 0; i < 5; i++) {
      internals.subscribedContextGraphs.set(`bound-cg-${i}`, {
        subscribed: true,
        onChainId: String(i + 1),
      });
    }
    const run = vi.spyOn(agent, 'executeVmReconcileForCg').mockResolvedValue({} as never);
    agent.ensureVmReconcileScheduling();
    internals.scheduleVmReconcileSweep();
    await internals.vmReconcileScheduling.waitForIdle();
    expect(run).toHaveBeenCalledTimes(2);
    expect(new Set(run.mock.calls.map(([id]) => id)).size).toBe(2);
  } finally {
    configuration.VM_RECONCILE_PERIODIC_BOUND_BATCH_SIZE = original;
  }
});

it('runs one live pass of a registered graph after its subscription, and none for a graph the sweep would not take as bound', async () => {
  const agent = await DKGAgent.create({ name: 'PassAfterSubscribe', chainAdapter: new MockChainAdapter() });
  agents.push(agent);
  const internals = agent as unknown as Internals;
  internals.node = { peerId: '12D3KooWPassAfterSubscribe', libp2p: { getPeers: () => [] } };
  internals.workLifetime.open(); internals.openVmReconcileRotationState();
  internals.subscribedContextGraphs.set('registered', { subscribed: true, onChainId: '7' });
  internals.subscribedContextGraphs.set('not-registered', { subscribed: true });
  internals.subscribedContextGraphs.set('left', { subscribed: false, onChainId: '8' });
  internals.subscribedContextGraphs.set(SYSTEM_CONTEXT_GRAPHS.AGENTS, { subscribed: true, onChainId: '9' });
  const run = vi.spyOn(agent, 'executeVmReconcileForCg').mockResolvedValue({} as never);
  // Nothing is queued before the node has started its reconciler.
  expect(agent.requestVmReconcilePassAfterSubscribe('registered')).toBe(false);

  const scheduling = agent.ensureVmReconcileScheduling();
  expect(agent.requestVmReconcilePassAfterSubscribe('registered')).toBe(true);
  for (const id of ['not-registered', 'left', 'unknown', SYSTEM_CONTEXT_GRAPHS.AGENTS]) {
    expect(agent.requestVmReconcilePassAfterSubscribe(id)).toBe(false);
  }
  await scheduling.waitForIdle();
  expect(run.mock.calls).toEqual([['registered', 'live']]);
});

it('runs one pass for a new asset that is due, under the same conditions, and never throws', async () => {
  const { agent, internals, triggerLive } = await fixture(0);
  const continueLive = vi.spyOn(internals.vmReconcileScheduling, 'continueLive');
  internals.subscribedContextGraphs.set('registered', { subscribed: true, onChainId: '7' });
  internals.subscribedContextGraphs.set('not-registered', { subscribed: true });
  expect(agent.requestVmReconcilePassForNewAsset('registered')).toBe(true);
  expect(agent.requestVmReconcilePassForNewAsset('not-registered')).toBe(false);
  // No news of the graph: the pass may take the asset count that the node knows.
  expect(triggerLive).not.toHaveBeenCalled();
  expect(continueLive.mock.calls).toEqual([['registered', 'new-asset']]);

  vi.spyOn(internals.log, 'warn');
  vi.spyOn(agent, 'vmReconcileEnabled').mockImplementationOnce(() => { throw new Error('no settings'); });
  expect(agent.requestVmReconcilePassForNewAsset('registered')).toBe(false);
});

it('queues no pass after a subscription while the VM reconciler is off', async () => {
  const { agent, internals, order, triggerLive } = await fixture(0);
  internals.subscribedContextGraphs.set('registered', { subscribed: true, onChainId: '7' });
  const enabled = vi.spyOn(agent, 'vmReconcileEnabled').mockReturnValue(false);
  expect(agent.requestVmReconcilePassAfterSubscribe('registered')).toBe(false);
  expect(triggerLive).not.toHaveBeenCalled();
  expect(order).toEqual([]);

  enabled.mockReturnValue(true);
  expect(agent.requestVmReconcilePassAfterSubscribe('registered')).toBe(true);
});

it('leaves the graph to the sweep and says so when its pass cannot be prepared after a subscription', async () => {
  const { agent, internals, triggerLive } = await fixture(0);
  internals.subscribedContextGraphs.set('registered', { subscribed: true, onChainId: '7' });
  const warn = vi.spyOn(internals.log, 'warn');
  vi.spyOn(agent, 'vmReconcileEnabled').mockImplementationOnce(() => { throw new Error('no settings'); });
  expect(agent.requestVmReconcilePassAfterSubscribe('registered')).toBe(false);
  expect(triggerLive).not.toHaveBeenCalled();
  expect(warn.mock.calls.map(([, message]) => message))
    .toEqual(['VM reconcile for "registered" waits for the periodic sweep: no settings']);

  expect(agent.requestVmReconcilePassAfterSubscribe('registered')).toBe(true);
  expect(warn).toHaveBeenCalledTimes(1);
});

it('keeps many subscriptions in a row within the queue and leaves the rest to the sweep', async () => {
  const { agent, internals } = await fixture(0);
  const graphs = Array.from({ length: 6 }, (_, i) => `subscribed-${i}`);
  for (const [i, id] of graphs.entries()) internals.subscribedContextGraphs.set(id, { subscribed: true, onChainId: String(i + 1) });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const ran: string[] = [];
  const dispatcher = installVmReconcileScheduling(internals, new VmReconcileSchedulingRuntime(async key => {
    ran.push(key); await held; return true;
  }, () => {}, { concurrency: 1, maxPending: 3 }));
  dispatchers.push(dispatcher);
  try {
    // One runs, three wait, and the queue takes no more.
    expect(graphs.map(id => agent.requestVmReconcilePassAfterSubscribe(id))).toEqual([true, true, true, true, false, false]);
    expect(dispatcher.snapshot()).toMatchObject({ active: 1, queued: 3 });
  } finally { release(); }
  await dispatcher.waitForIdle();
  expect(ran).toEqual(graphs.slice(0, 4));
  await internals.runVmReconcileSweep();
  expect(ran).toEqual(expect.arrayContaining(graphs));
});

it('caps discovery attempts through the production runtime factory', async () => {
  const agent = await DKGAgent.create({ name: 'ProductionSelfPrimeBudget', chainAdapter: new MockChainAdapter() });
  agents.push(agent);
  const internals = agent as unknown as Internals;
  internals.node = { peerId: '12D3KooWSelfPrimeBudget', libp2p: { getPeers: () => [] } };
  internals.workLifetime.open(); internals.openVmReconcileRotationState();
  const budget = DKGAgentBase.VM_RECONCILE_UNBOUND_BATCH_SIZE;
  expect(budget).toBe(8);
  for (let i = 0; i < budget * 3 + 3; i++) {
    internals.subscribedContextGraphs.set(`production-cg-${i}`, { subscribed: true });
  }
  const canRead = vi.spyOn(agent, 'canReadContextGraph').mockResolvedValue(true);
  const resolve = vi.spyOn(internals, 'resolveContextGraphOnChainIdBinding').mockResolvedValue(null);
  // Keep the runtime created by the production factory, including its budget
  // argument and real executeVmReconcileForCg callback.
  const runtime = agent.ensureVmReconcileScheduling();
  await agent.runVmReconcileSweep();
  expect(agent.ensureVmReconcileScheduling()).toBe(runtime);
  expect(resolve).toHaveBeenCalledTimes(budget);
  expect(canRead).toHaveBeenCalledTimes(budget);
  expect(new Set(resolve.mock.calls.map(([id]) => id)).size).toBe(budget);
});

it.each([3, 8, 16, 26])('covers %i stable unbound subscriptions fairly with at most eight lookups per sweep', async (count) => {
  const { internals, resolve } = await fixture(count);
  // A tail of bound rows must not create an empty sweep at the iterator wrap.
  for (let i = 0; i < 20; i++) internals.subscribedContextGraphs.set(`bound-${i}`, { subscribed: true, onChainId: String(i + 1) });
  const rounds = Math.ceil(count / 8);
  for (let cycle = 0; cycle < 2; cycle++) {
    const seen = new Set<string>();
    for (let round = 0; round < rounds; round++) {
      resolve.mockClear();
      internals.scheduleVmReconcileSweep();
      await internals.vmReconcileScheduling.waitForIdle();
      expect(resolve.mock.calls.length).toBeLessThanOrEqual(8);
      const ids = resolve.mock.calls.map(([id]) => id);
      expect(new Set(ids).size).toBe(ids.length);
      ids.forEach((id) => seen.add(id));
    }
    expect([...seen].sort()).toEqual(Array.from({ length: count }, (_, i) => `cg-${i}`).sort());
  }
});

it('admits already-bound reconciliation before unbound resolution work', async () => {
  const { internals, order } = await fixture(30);
  internals.subscribedContextGraphs.set('bound', { subscribed: true, onChainId: '31' });
  internals.scheduleVmReconcileSweep();
  await internals.vmReconcileScheduling.waitForIdle();
  expect(order[0]).toBe('dispatch:bound');
});

it('counts denied read-authority checks against the unbound attempt budget', async () => {
  const { internals, canRead, resolve } = await fixture(30);
  canRead.mockResolvedValue(false);
  internals.scheduleVmReconcileSweep();
  await internals.vmReconcileScheduling.waitForIdle();
  expect(canRead).toHaveBeenCalledTimes(8);
  expect(resolve).not.toHaveBeenCalled();
});

it('handles deletion, binding, replacement and appended subscriptions without skipping surviving candidates', async () => {
  const { internals, resolve } = await fixture(20);
  internals.scheduleVmReconcileSweep();
  await internals.vmReconcileScheduling.waitForIdle();
  internals.subscribedContextGraphs.delete('cg-8');
  internals.subscribedContextGraphs.set('cg-9', { subscribed: true });
  internals.subscribedContextGraphs.set('cg-10', { subscribed: true, onChainId: '110' });
  for (let i = 20; i < 23; i++) internals.subscribedContextGraphs.set(`cg-${i}`, { subscribed: true });
  resolve.mockClear();
  internals.scheduleVmReconcileSweep();
  await internals.vmReconcileScheduling.waitForIdle();
  internals.scheduleVmReconcileSweep();
  await internals.vmReconcileScheduling.waitForIdle();
  const ids = resolve.mock.calls.map(([id]) => id);
  expect(ids).not.toContain('cg-8');
  expect(ids).not.toContain('cg-10');
  for (const id of ['cg-9', ...Array.from({ length: 12 }, (_, i) => `cg-${i + 11}`)]) expect(ids).toContain(id);
});

it('fences a subscription replaced during its read-authority lookup', async () => {
  const { internals, canRead, resolve } = await fixture(1);
  canRead.mockImplementation(async () => {
    internals.subscribedContextGraphs.set('cg-0', { subscribed: false });
    return true;
  });
  internals.scheduleVmReconcileSweep();
  await internals.vmReconcileScheduling.waitForIdle();
  expect(resolve).not.toHaveBeenCalled();
});

it.each(['binding', 'read-authority'])('stops during %s lookup and starts a new cursor when reopened', async (stage) => {
  const { internals, resolve, canRead, installDispatcher } = await fixture(20);
  let release!: () => void;
  const pending = new Promise<void>((done) => { release = done; });
  const blocked = stage === 'binding' ? resolve : canRead;
  if (stage === 'binding') resolve.mockReturnValueOnce(pending.then(() => null));
  else canRead.mockReturnValueOnce(pending.then(() => true));
  try {
    internals.scheduleVmReconcileSweep();
    await vi.waitFor(() => expect(blocked.mock.calls.length).toBe(1));
    internals.workLifetime.close(); internals.closeVmReconcileRotationState();
    await internals.vmReconcileScheduling.close();
    expect(resolve.mock.calls.length).toBe(stage === 'binding' ? 1 : 0);
    internals.workLifetime.open(); internals.openVmReconcileRotationState();
    installDispatcher();
    resolve.mockClear();
    internals.scheduleVmReconcileSweep();
    await internals.vmReconcileScheduling.waitForIdle();
    expect(resolve.mock.calls.map(([id]) => id)).toEqual(Array.from({ length: 8 }, (_, i) => `cg-${i}`));
  } finally { release(); }
});

it.each(['bound', 'cg-0'])('keeps bounded discovery progressing while %s reconciliation never settles', async (blockedId) => {
  const { internals, canRead, resolve, order } = await fixture(24);
  internals.subscribedContextGraphs.set('bound', { subscribed: true, onChainId: '42' });
  let release!: () => void;
  const pending = new Promise<void>((done) => { release = done; });
  const targetResolver = internals as unknown as { resolveVmReconcileTarget(id: string): Promise<unknown> };
  resolve.mockImplementation(async (id) => {
    order.push(`resolve:${id}`);
    return id === 'cg-0' ? { onChainId: '43', provenance: 'ontology' } : null;
  });
  const dispatcher = installVmReconcileScheduling(internals, new VmReconcileSchedulingRuntime(async (id) => {
    await targetResolver.resolveVmReconcileTarget(id);
    if (id === blockedId) await pending;
    return true;
  }, () => undefined, { concurrency: 2, maxPending: 32 }));
  internals.scheduleVmReconcileSweep();
  try {
    await vi.waitFor(() => expect(new Set(resolve.mock.calls.map(([id]) => id)).size).toBe(8), { timeout: 300 });
    expect(canRead.mock.calls.filter(([id]) => id === 'cg-0')).toHaveLength(1);
    resolve.mockClear();
    internals.scheduleVmReconcileSweep();
    await vi.waitFor(() => expect(new Set(resolve.mock.calls.map(([id]) => id)).size).toBe(8), { timeout: 300 });
    expect(resolve.mock.calls.map(([id]) => id)).toEqual(Array.from({ length: 8 }, (_, i) => `cg-${i + 8}`));
  } finally {
    release();
    await dispatcher.close();
  }
});

it('keeps discovery fair when the bound set exceeds queue capacity', async () => {
  const { internals, resolve, order } = await fixture(20, 3);
  for (let i = 0; i < 100; i++) internals.subscribedContextGraphs.set(`bound-${i}`, { subscribed: true, onChainId: String(i + 1) });
  const seen = new Set<string>();
  for (let sweep = 0; sweep < 10; sweep++) {
    resolve.mockClear();
    internals.scheduleVmReconcileSweep();
    expect(internals.vmReconcileScheduling.snapshot().queued).toBeLessThanOrEqual(3);
    await internals.vmReconcileScheduling.waitForIdle();
    expect(resolve.mock.calls.length).toBeLessThanOrEqual(8);
    for (const [id] of resolve.mock.calls) seen.add(id);
  }
  expect(order[0]).toBe('dispatch:bound-0');
  expect(seen).toEqual(new Set(Array.from({ length: 20 }, (_, i) => `cg-${i}`)));
});

it('advances discovery under a sustained bound backlog without waiting for idle', async () => {
  const { internals, resolve } = await fixture(20, 3);
  for (let i = 0; i < 100; i++) internals.subscribedContextGraphs.set(`bound-${i}`, { subscribed: true, onChainId: String(i + 1) });
  const releases: Array<() => void> = [];
  const started: string[] = [];
  let paused = true;
  const dispatcher = installVmReconcileScheduling(internals, new VmReconcileSchedulingRuntime(async (id) => {
    started.push(id);
    try { await internals.resolveVmReconcileTarget(id); }
    finally { if (paused) await new Promise<void>(done => releases.push(done)); }
    return true;
  }, () => undefined, { concurrency: 1, maxPending: 3 }));
  try {
    for (let tick = 0; tick < 100; tick++) {
      internals.scheduleVmReconcileSweep();
      await vi.waitFor(() => expect(releases).toHaveLength(1));
      releases.shift()!(); // Exactly one completion; the queue stays backlogged.
      if (new Set(resolve.mock.calls.map(([id]) => id)).size === 20) break;
    }
    expect(started[0]).toBe('bound-0');
    expect(new Set(resolve.mock.calls.map(([id]) => id))).toEqual(new Set(Array.from({ length: 20 }, (_, i) => `cg-${i}`)));
    expect(new Set(started.filter(id => id.startsWith('bound-'))).size).toBeGreaterThan(1);
  } finally {
    paused = false;
    for (const release of releases.splice(0)) release();
    await dispatcher.close();
  }
});

it.each([1, 3])('reserves foreground admission with maxPending=%i while the sweep is backlogged', async (maxPending) => {
  const { internals } = await fixture(20, maxPending);
  for (let i = 0; i < 100; i++) internals.subscribedContextGraphs.set(`bound-${i}`, { subscribed: true, onChainId: String(i + 1) });
  const releases: Array<() => void> = [];
  const started: string[] = [];
  let paused = true;
  const dispatcher = installVmReconcileScheduling(internals, new VmReconcileSchedulingRuntime(async (id) => {
    started.push(id);
    if (paused) await new Promise<void>(done => releases.push(done));
    return true;
  }, () => undefined, { concurrency: 1, maxPending }));
  try {
    internals.scheduleVmReconcileSweep();
    const failures: unknown[] = [];
    const foreground = dispatcher.triggerManual('foreground').catch(error => { failures.push(error); });
    for (let tick = 0; tick < 4 && !started.includes('foreground'); tick++) {
      await vi.waitFor(() => expect(releases).toHaveLength(1));
      releases.shift()!();
      internals.scheduleVmReconcileSweep();
    }
    expect(failures).toEqual([]);
    expect(started).toContain('foreground');
    paused = false;
    for (const release of releases.splice(0)) release();
    await foreground;
  } finally {
    paused = false;
    for (const release of releases.splice(0)) release();
    await dispatcher.close();
  }
});

it('keeps the public sweep completion pending until its admitted work finishes', async () => {
  const { internals, canRead, resolve } = await fixture(1);
  let release!: () => void;
  const authority = new Promise<boolean>(done => { release = () => done(true); });
  canRead.mockReturnValueOnce(authority);
  let completed = false;
  const sweep = internals.runVmReconcileSweep().then(() => { completed = true; });
  try {
    await vi.waitFor(() => expect(canRead).toHaveBeenCalledOnce());
    expect(completed).toBe(false);
    expect(resolve).not.toHaveBeenCalled();
    release();
    await sweep;
    expect(resolve).toHaveBeenCalledOnce();
    expect(internals.vmReconcileScheduling.snapshot()).toMatchObject({ active: 0, queued: 0 });
  } finally { release(); await sweep; }
});

it('keeps a non-cooperative authority lookup in physical shutdown retirement', async () => {
  const agent = await DKGAgent.create({ name: 'AuthorityRetirement', chainAdapter: new MockChainAdapter() });
  agents.push(agent);
  await agent.start();
  const internals = agent as unknown as Internals & { store: TripleStore; node: { stop(): Promise<void> } };
  internals.subscribedContextGraphs.set('authority-pending', { subscribed: true, onChainId: '42' });
  let release!: () => void;
  const authority = new Promise<boolean>(done => { release = () => done(true); });
  const canRead = vi.spyOn(agent, 'canReadContextGraph').mockReturnValue(authority);
  const closeStore = vi.spyOn(internals.store, 'close');
  const stopNode = vi.spyOn(internals.node, 'stop');
  const originalTimeout = DKGAgentBase.VM_RECONCILE_SHUTDOWN_TIMEOUT_MS;
  Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_SHUTDOWN_TIMEOUT_MS', { configurable: true, value: 20 });
  const sweep = internals.runVmReconcileSweep();
  try {
    await vi.waitFor(() => expect(canRead).toHaveBeenCalled());
    await expect(agent.stop()).rejects.toBeInstanceOf(VmReconcileShutdownTimeoutError);
    expect(closeStore).not.toHaveBeenCalled();
    expect(stopNode).not.toHaveBeenCalled();
    await expect(agent.start()).rejects.toBeInstanceOf(VmReconcileShutdownTimeoutError);
    release();
    await sweep;
    await agent.stop();
    expect(closeStore).toHaveBeenCalledOnce();
    expect(stopNode).toHaveBeenCalledOnce();
  } finally {
    release();
    await sweep;
    Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_SHUTDOWN_TIMEOUT_MS', { configurable: true, value: originalTimeout });
    await agent.stop();
  }
});


it('completes every selected bound target when capacity is smaller than the sweep', async () => {
  const { internals, order } = await fixture(0, 1);
  for (let i = 0; i < 5; i++) internals.subscribedContextGraphs.set(`bound-${i}`, { subscribed: true, onChainId: String(i + 1) });
  await internals.runVmReconcileSweep();
  expect(order.filter(id => id.startsWith('dispatch:'))).toEqual(Array.from({ length: 5 }, (_, i) => `dispatch:bound-${i}`));
});

it('completes an empty sweep without waiting for unrelated manual work', async () => {
  const { internals } = await fixture(0);
  let release!: () => void;
  const blocked = new Promise<void>(done => { release = done; });
  const dispatcher = installVmReconcileScheduling(internals, new VmReconcileSchedulingRuntime(
    async () => { await blocked; return true; },
    () => undefined,
  ));
  const manual = dispatcher.triggerManual('unrelated');
  let completed = false;
  const sweep = internals.runVmReconcileSweep().then(() => { completed = true; });
  try {
    await vi.waitFor(() => expect(completed).toBe(true), { timeout: 100 });
    expect(dispatcher.isInFlight('unrelated')).toBe(true);
  } finally { release(); await manual; await sweep; await dispatcher.close(); }
});

it.each(['fulfilled', 'rejected'])('retires a %s authority read before shutdown', async outcome => {
  const { internals, canRead } = await fixture(1);
  let fulfill!: (value: boolean) => void;
  let reject!: (reason: Error) => void;
  const authority = new Promise<boolean>((yes, no) => { fulfill = yes; reject = no; });
  canRead.mockReturnValueOnce(authority);
  const run = internals.resolveVmReconcileTarget('cg-0').catch(() => undefined);
  try {
    await vi.waitFor(() => expect(canRead).toHaveBeenCalledOnce());
    // The whole check is held, whichever reads it takes.
    expect(internals.workLifetime.physicalRuns.size).toBe(1);
    if (outcome === 'fulfilled') fulfill(true);
    else reject(new Error('authority unavailable'));
    await run;
    expect(internals.workLifetime.physicalRuns.size).toBe(0);
  } finally { fulfill(false); await run; }
});

it.each([500n, 501n])('preserves the public bigint target argument %s and binds only a matching ID', async target => {
  const { internals, resolve } = await fixture(1);
  resolve.mockResolvedValue({ onChainId: '500', provenance: 'ontology' });
  const agent = internals as unknown as DKGAgent;
  const sub = internals.subscribedContextGraphs.get('cg-0')!;
  await expect(agent.selfPrimeSubscriptionOnChainId('cg-0', sub as Parameters<DKGAgent['selfPrimeSubscriptionOnChainId']>[1], target)).resolves.toBe(target === 500n ? '500' : null);
  expect(sub.onChainId).toBe(target === 500n ? '500' : undefined);
});


it('finishes its admitted targets while an unrelated concurrent manual task remains active', async () => {
  const { internals } = await fixture(0);
  internals.subscribedContextGraphs.set('bound', { subscribed: true, onChainId: '1' });
  let release!: () => void;
  const blocked = new Promise<void>(done => { release = done; });
  const ran: string[] = [];
  const dispatcher = installVmReconcileScheduling(internals, new VmReconcileSchedulingRuntime(async key => {
    ran.push(key);
    if (key === 'unrelated') await blocked;
    return true;
  }, () => undefined, { concurrency: 2 }));
  const manual = dispatcher.triggerManual('unrelated');
  let completed = false;
  const sweep = internals.runVmReconcileSweep().then(() => { completed = true; });
  try {
    await vi.waitFor(() => expect(completed).toBe(true), { timeout: 200 });
    expect(ran).toContain('bound');
    expect(dispatcher.isInFlight('unrelated')).toBe(true);
  } finally { release(); await manual; await sweep; await dispatcher.close(); }
});

it('completes one bounded discovery allowance despite a one-slot queue', async () => {
  const { internals, resolve } = await fixture(20, 1);
  await internals.runVmReconcileSweep();
  expect(resolve.mock.calls.map(([key]) => key)).toEqual(Array.from({ length: 8 }, (_, i) => `cg-${i}`));
  resolve.mockClear();
  await internals.runVmReconcileSweep();
  expect(resolve.mock.calls.map(([key]) => key)).toEqual(Array.from({ length: 8 }, (_, i) => `cg-${i + 8}`));
});

it('releases a capacity-waiting sweep on lifecycle closure without admitting its remaining keys', async () => {
  const { internals, canRead, order } = await fixture(0, 1);
  for (let i = 0; i < 3; i++) internals.subscribedContextGraphs.set(`bound-${i}`, { subscribed: true, onChainId: String(i + 1) });
  let release!: () => void;
  canRead.mockReturnValueOnce(new Promise<boolean>(done => { release = () => done(true); }));
  const sweep = internals.runVmReconcileSweep();
  try {
    await vi.waitFor(() => expect(canRead).toHaveBeenCalledOnce());
    internals.workLifetime.close(); internals.closeVmReconcileRotationState();
    await internals.vmReconcileScheduling.close();
    await sweep;
    expect(order.filter(key => key.startsWith('dispatch:'))).toEqual(['dispatch:bound-0']);
  } finally { release(); await sweep; }
});

it('waits for relevant trailing capacity without spinning when another worker is free', async () => {
  const { internals } = await fixture(0);
  internals.subscribedContextGraphs.set('B', { subscribed: true, onChainId: '2' });
  const gates = new Map<string, () => void>();
  const runs = new Map<string, number>();
  const dispatcher = installVmReconcileScheduling(internals, new VmReconcileSchedulingRuntime(async key => {
    const count = (runs.get(key) ?? 0) + 1; runs.set(key, count);
    if (count === 1) await new Promise<void>(resolve => { gates.set(key, resolve); });
    return true;
  }, () => undefined, { concurrency: 3, maxPending: 2 }));
  dispatchers.push(dispatcher);
  for (const key of ['A', 'B', 'C']) dispatcher.triggerLive(key);
  await vi.waitFor(() => expect(gates.size).toBe(3));
  dispatcher.triggerLive('A');
  gates.get('C')!(); await dispatcher.waitForIdle('C');
  expect(dispatcher.snapshot()).toMatchObject({ active: 2, queued: 1 });
  let failure: unknown;
  const sweep = internals.runVmReconcileSweep().catch(error => { failure = error; });
  try {
    // The event-loop heartbeat proves rejected admission sleeps on the private
    // runtime capacity signal instead of retrying synchronously.
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(failure).toBeUndefined();
    expect(runs.get('B')).toBe(1);
    expect(dispatcher.snapshot()).toMatchObject({ active: 2, queued: 1 });
  } finally {
    gates.get('A')!(); gates.get('B')!();
    await sweep;
    await dispatcher.waitForIdle();
  }
  expect(runs.get('B')).toBe(2);
});

it.each(['pending', 'active'] as const)('awaits the exact %s coalesced or trailing target completion', async state => {
  const { internals } = await fixture(0);
  internals.subscribedContextGraphs.set('selected', { subscribed: true, onChainId: '2' });
  const releases: Array<() => void> = [];
  const sources: string[] = [];
  const dispatcher = installVmReconcileScheduling(internals, new VmReconcileSchedulingRuntime(async (key, source) => {
    sources.push(`${key}:${source}`);
    await new Promise<void>(resolve => { releases.push(resolve); });
    return true;
  }, () => undefined, { concurrency: 1, maxPending: 4 }));
  dispatchers.push(dispatcher);
  if (state === 'pending') dispatcher.triggerLive('blocker');
  dispatcher.triggerLive('selected');
  await vi.waitFor(() => expect(releases).toHaveLength(1));
  let settled = false;
  const sweep = internals.runVmReconcileSweep().then(() => { settled = true; });
  try {
    await Promise.resolve(); expect(settled).toBe(false);
    releases[0]!();
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    expect(settled).toBe(false);
    releases[1]!(); await sweep;
    expect(sources).toEqual(state === 'pending'
      ? ['blocker:live', 'selected:live'] : ['selected:live', 'selected:periodic']);
  } finally {
    for (const release of releases) release();
    await sweep;
  }
});

it('joins the leading admission of a timer turn resumed by a public sweep', async () => {
  const { internals } = await fixture(1);
  internals.subscribedContextGraphs.set('A', { subscribed: true, onChainId: '1' });
  internals.subscribedContextGraphs.set('B', { subscribed: true, onChainId: '2' });
  let releaseX!: () => void;
  let releaseA!: () => void;
  const x = new Promise<void>(resolve => { releaseX = resolve; });
  const a = new Promise<void>(resolve => { releaseA = resolve; });
  const ran: string[] = [];
  const dispatcher = installVmReconcileScheduling(internals, new VmReconcileSchedulingRuntime(async key => {
    ran.push(key);
    if (key === 'X') await x;
    if (key === 'A') await a;
    return true;
  }, () => {}, { concurrency: 2, maxPending: 1 }));
  dispatchers.push(dispatcher);
  const unrelated = dispatcher.triggerManual('X');
  internals.scheduleVmReconcileSweep();
  let settled = false;
  const sweep = internals.runVmReconcileSweep().then(() => { settled = true; });
  try {
    await vi.waitFor(() => expect(ran).toEqual(['X', 'A']));
    internals.scheduleVmReconcileSweep();
    releaseX(); await unrelated;
    await vi.waitFor(() => expect(ran).toContain('B'));
    await dispatcher.waitForIdle('B');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(ran).toContain('cg-0');
    expect(settled).toBe(false);
    expect(dispatcher.isInFlight('A')).toBe(true);
    releaseA(); await sweep;
  } finally { releaseX(); releaseA(); await sweep; }
});

it('gives overlapping public sweeps their own admitted completion boundaries', async () => {
  const { internals } = await fixture(1);
  internals.subscribedContextGraphs.set('A', { subscribed: true, onChainId: '1' });
  const release: Array<() => void> = [];
  const ran: string[] = [];
  let draining = false;
  const dispatcher = installVmReconcileScheduling(internals, new VmReconcileSchedulingRuntime(async key => {
    ran.push(key);
    if (key === 'A' && !draining) await new Promise<void>(resolve => { release.push(resolve); });
    return true;
  }, () => {}, { concurrency: 1, maxPending: 4 }));
  dispatchers.push(dispatcher);
  let firstSettled = false, secondSettled = false;
  const first = internals.runVmReconcileSweep().then(() => { firstSettled = true; });
  const second = internals.runVmReconcileSweep().then(() => { secondSettled = true; });
  try {
    await vi.waitFor(() => expect(release).toHaveLength(1));
    expect(firstSettled).toBe(false); expect(secondSettled).toBe(false);
    release[0]!();
    await vi.waitFor(() => expect(release).toHaveLength(2));
    await vi.waitFor(() => expect(firstSettled).toBe(true), { timeout: 300 });
    expect(secondSettled).toBe(false);
    expect(ran).toEqual(['A', 'cg-0', 'A']);
    release[1]!(); await second;
  } finally {
    draining = true;
    for (const done of release) done();
    await Promise.all([first, second]);
  }
});

it('joins overlapping public calls and timer ticks on one retained one-slot admission turn', async () => {
  const { internals } = await fixture(1);
  internals.subscribedContextGraphs.set('A', { subscribed: true, onChainId: '1' });
  let releaseA!: () => void, releaseU!: () => void;
  const a = new Promise<void>(resolve => { releaseA = resolve; });
  const u = new Promise<void>(resolve => { releaseU = resolve; });
  const ran: string[] = [];
  const dispatcher = installVmReconcileScheduling(internals, new VmReconcileSchedulingRuntime(async key => {
    ran.push(key); await (key === 'A' ? a : u); return true;
  }, () => {}, { concurrency: 1, maxPending: 1 }));
  dispatchers.push(dispatcher);
  let completed = 0;
  const first = internals.runVmReconcileSweep().then(() => { completed++; });
  const second = internals.runVmReconcileSweep().then(() => { completed++; });
  internals.scheduleVmReconcileSweep();
  try {
    await vi.waitFor(() => expect(ran).toEqual(['A']));
    releaseA();
    await vi.waitFor(() => expect(ran).toEqual(['A', 'cg-0']));
    expect(completed).toBe(0);
    releaseU(); await Promise.all([first, second]);
    expect(completed).toBe(2);
    expect(ran).toEqual(['A', 'cg-0']);
  } finally { releaseA(); releaseU(); await Promise.all([first, second]); }
});
