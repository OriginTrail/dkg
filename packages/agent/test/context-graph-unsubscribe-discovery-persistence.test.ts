import { ContextGraphPersistenceCoordinator } from '../src/context-graph-persistence-coordinator.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGAgent } from '../src/index.js';
import { isContextGraphSubscriptionPersistenceTargetCurrent } from '../src/context-graph-subscription-policy.js';
import type { ContextGraphSub, ContextGraphSubInput, ContextGraphSubscriptionRecord, ContextGraphSubscriptionStore } from '../src/dkg-agent-types.js';

const LOCAL = 'queued-unsubscribe-discovery';
const ID = '585';
const HASH = ethers.keccak256(ethers.toUtf8Bytes(LOCAL));
type Window = 'before-lane' | 'hosting-read';
interface State {
  node: unknown;
  gossip: unknown;
  config: { syncContextGraphs?: string[] };
  contextGraphPersistence: ContextGraphPersistenceCoordinator;
  subscribedContextGraphs: Map<string, ContextGraphSub>;
  setContextGraphSubscription(id: string, sub: ContextGraphSubInput, opts?: { persist?: boolean }): ContextGraphSub;
  persistContextGraphSubscription(id: string): Promise<void>;
  cancelContextGraphSubscriptionPersistRevisions(id: string): void;
  recordContextGraphSubscriptionPersistence: DKGAgent['recordContextGraphSubscriptionPersistence'];
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
const agents: DKGAgent[] = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.stop();
  vi.restoreAllMocks();
});
async function fixture(hosted = false, missingHash = false) {
  const original: ContextGraphSubscriptionRecord = {
    id: LOCAL, subscribed: true, coreHosted: hosted, synced: true,
    sharedMemorySynced: true, metaSynced: true, syncScoped: false,
    onChainId: ID, onChainHash: missingHash ? undefined : HASH, lastReconciledOrdinal: 7,
  };
  let rows = [{ ...original }];
  const save = vi.fn(async (record: ContextGraphSubscriptionRecord) => {
    rows = [...rows.filter((row) => row.id !== record.id), { ...record }];
  });
  const remove = vi.fn(async (id: string) => { rows = rows.filter((row) => row.id !== id); });
  const store: ContextGraphSubscriptionStore = {
    loadAll: async () => rows.map((row) => ({ ...row })),
    load: async (id) => rows.find((row) => row.id === id) ?? null,
    save, delete: remove,
  };
  const chain = new MockChainAdapter('mock:31337', undefined, { initialContextGraphId: 585n });
  await chain.createOnChainContextGraph({ nameHash: HASH, accessPolicy: 0, publishPolicy: 1 });
  const agent = await DKGAgent.create({
    name: 'UnsubscribeDiscovery', nodeRole: 'edge', chainAdapter: chain,
    contextGraphSubscriptionRehydrationEnabled: false,
    rfc64CatalogActivation: { enabled: false }, contextGraphSubscriptionStore: store,
  });
  agents.push(agent);
  const state = agent as unknown as State;
  state.node = { peerId: '12D3KooWUnsubscribeDiscoveryFixture', libp2p: { getPeers: () => [] } };
  // Inert transport only: native subscribe/unsubscribe, discovery, binding,
  // projection, serial queue and all durable store decisions remain real.
  state.gossip = { subscribe: vi.fn(), unsubscribe: vi.fn(), onMessage: vi.fn() };
  vi.spyOn(agent, 'queueSharedMemoryGossipSubscription').mockImplementation(() => undefined);
  vi.spyOn(agent, 'reconcileSwmHostModeSubscription').mockResolvedValue(undefined);
  if (missingHash) {
    // A native passive numeric observation has not learned the commitment yet.
    // Dormant rehydration would already derive it and conceal this transition.
    agent.recordDiscoveredContextGraph(LOCAL, { onChainId: ID });
    expect(state.subscribedContextGraphs.get(LOCAL)).toMatchObject({ onChainId: ID, subscribed: false });
    expect(state.subscribedContextGraphs.get(LOCAL)?.onChainHash).toBeUndefined();
  } else await agent.rehydrateContextGraphSubscriptions(null);
  save.mockClear(); remove.mockClear();
  const drain = () => state.contextGraphPersistence.enqueueSubscription(LOCAL, async () => undefined);
  const discover = () => agent.recordDiscoveredContextGraph(LOCAL, {
    name: 'passively enriched name', onChainId: ID, onChainHash: HASH,
    participantAgents: ['0x1111111111111111111111111111111111111111'],
  });
  return { agent, state, store, original, save, remove, drain, discover, rows: () => rows };
}
async function hold(f: Awaited<ReturnType<typeof fixture>>, window: Window) {
  const entered = deferred(); const release = deferred();
  if (window === 'before-lane') {
    void f.state.contextGraphPersistence.enqueueSubscription(LOCAL, async () => {
      entered.resolve(); await release.promise;
    });
    await entered.promise;
  } else {
    const load = f.store.load!.bind(f.store);
    vi.spyOn(f.store, 'load').mockImplementation(async (id) => {
      const row = await load(id); entered.resolve(); await release.promise; return row;
    });
  }
  return { entered, release };
}

const windows: Window[] = ['before-lane', 'hosting-read'];
describe('passive discovery while explicit unsubscribe is queued', () => {

  const enrichmentCases = windows.flatMap((window) => [false, true].map((hosted) => ({ window, hosted })));
  it.each(enrichmentCases)('finishes unsubscribe through verified missing-hash enrichment $window savedHosting=$hosted', async ({ window, hosted }) => {
    const f = await fixture(hosted, true); const gate = await hold(f, window);
    f.agent.unsubscribeFromContextGraph(LOCAL);
    const captured = { ...f.state.subscribedContextGraphs.get(LOCAL)! };
    expect(captured.onChainHash).toBeUndefined();
    try {
      if (window === 'hosting-read') await gate.entered.promise;
      const pointer = f.state.subscribedContextGraphs.get(LOCAL)!;
      const revision = f.state.contextGraphPersistence.revision(LOCAL);
      expect(f.state.contextGraphPersistence.hasSubscriptionLane(LOCAL)).toBe(true);
      expect(f.state.contextGraphPersistence.pendingSubscriptionRevisions(LOCAL)).toEqual([revision]);
      f.discover();
      expect(f.state.subscribedContextGraphs.get(LOCAL)).not.toBe(pointer);
      expect(f.state.subscribedContextGraphs.get(LOCAL)).toMatchObject({ onChainId: ID, onChainHash: HASH, subscribed: false });
      expect(f.state.contextGraphPersistence.revision(LOCAL)).toBe(revision);
      expect(f.state.contextGraphPersistence.pendingSubscriptionRevisions(LOCAL)).toEqual([revision]);
    } finally { gate.release.resolve(); }
    await f.drain();
    if (hosted) {
      expect(f.rows()).toEqual([expect.objectContaining({
        subscribed: false, coreHosted: true, onChainId: ID, onChainHash: undefined,
        synced: captured.synced, sharedMemorySynced: captured.sharedMemorySynced,
        metaSynced: captured.metaSynced, lastReconciledOrdinal: captured.lastReconciledOrdinal,
      })]);
      expect(f.save).toHaveBeenCalledTimes(1); expect(f.remove).not.toHaveBeenCalled();
    } else {
      expect(f.rows()).toEqual([]);
      expect(f.remove).toHaveBeenCalledTimes(1); expect(f.save).not.toHaveBeenCalled();
    }
  });
  const conflictCases = windows.flatMap((window) => [false, true].map((missingHash) => ({ window, missingHash })));
  it.each(conflictCases)('fences a different commitment $window previouslyMissing=$missingHash', async ({ window, missingHash }) => {
    const f = await fixture(true, missingHash); const gate = await hold(f, window);
    f.agent.unsubscribeFromContextGraph(LOCAL);
    const otherHash = ethers.keccak256(ethers.toUtf8Bytes('another-context-graph'));
    try {
      if (window === 'hosting-read') await gate.entered.promise;
      f.agent.recordDiscoveredContextGraph(LOCAL, { onChainId: ID, onChainHash: otherHash });
      expect(f.state.subscribedContextGraphs.get(LOCAL)).toMatchObject({ onChainId: ID, onChainHash: otherHash });
    } finally { gate.release.resolve(); }
    await f.drain();
    expect(f.rows()).toEqual([f.original]);
    expect(f.save).not.toHaveBeenCalled(); expect(f.remove).not.toHaveBeenCalled();
  });
  it.each(windows)('fences a newer native resubscription after verified hash enrichment %s', async (window) => {
    const f = await fixture(true, true); const gate = await hold(f, window);
    f.agent.unsubscribeFromContextGraph(LOCAL);
    try {
      if (window === 'hosting-read') await gate.entered.promise;
      f.discover();
      f.agent.subscribeToContextGraph(LOCAL, { persist: false, deferSharedMemoryGossipSubscribe: true });
      expect(f.state.subscribedContextGraphs.get(LOCAL)).toMatchObject({ subscribed: true, onChainHash: HASH });
    } finally { gate.release.resolve(); }
    await f.drain();
    expect(f.rows()).toEqual([f.original]);
    expect(f.save).not.toHaveBeenCalled(); expect(f.remove).not.toHaveBeenCalled();
  });
  it.each(windows)('fences numeric rebinding after verified hash enrichment %s', async (window) => {
    const f = await fixture(true, true); const gate = await hold(f, window);
    f.agent.unsubscribeFromContextGraph(LOCAL);
    try {
      if (window === 'hosting-read') await gate.entered.promise;
      f.discover();
      f.agent.bindSubscriptionOnChainId(LOCAL, f.state.subscribedContextGraphs.get(LOCAL)!, '586');
    } finally { gate.release.resolve(); }
    await f.drain();
    expect(f.rows()).toEqual([f.original]);
    expect(f.save).not.toHaveBeenCalled(); expect(f.remove).not.toHaveBeenCalled();
  });

  const readinessChanges: { field: string; patch: Partial<ContextGraphSub> }[] = [
    { field: 'synced', patch: { synced: true } },
    { field: 'sharedMemorySynced', patch: { sharedMemorySynced: true } },
    { field: 'metaSynced', patch: { metaSynced: true } },
    { field: 'lastReconciledOrdinal', patch: { lastReconciledOrdinal: 19 } },
  ];
  const readinessCases = windows.flatMap((window) => [false, true].flatMap((hosted) => (
    readinessChanges.map((change) => ({ window, hosted, ...change }))
  )));
  it.each(readinessCases)('finishes unsubscribe through late inactive $field $window savedHosting=$hosted', async ({ window, hosted, patch }) => {
    const f = await fixture(hosted); const gate = await hold(f, window);
    f.agent.unsubscribeFromContextGraph(LOCAL);
    const captured = { ...f.state.subscribedContextGraphs.get(LOCAL)! };
    try {
      if (window === 'hosting-read') await gate.entered.promise;
      const pointer = f.state.subscribedContextGraphs.get(LOCAL)!;
      expect(pointer).toEqual(captured);
      const revision = f.state.contextGraphPersistence.revision(LOCAL);
      expect(f.state.contextGraphPersistence.hasSubscriptionLane(LOCAL)).toBe(true);
      expect(f.state.contextGraphPersistence.pendingSubscriptionRevisions(LOCAL)).toEqual([revision]);
      f.agent.markContextGraphSubscriptionState(LOCAL, patch);
      expect(f.state.subscribedContextGraphs.get(LOCAL)).not.toBe(pointer);
      expect(f.state.subscribedContextGraphs.get(LOCAL)).toMatchObject(patch);
      expect(f.state.contextGraphPersistence.revision(LOCAL)).toBe(revision);
      expect(f.state.contextGraphPersistence.pendingSubscriptionRevisions(LOCAL)).toEqual([revision]);
    } finally { gate.release.resolve(); }
    await f.drain();
    if (hosted) {
      expect(f.rows()).toEqual([expect.objectContaining({
        subscribed: false, coreHosted: true, onChainId: ID, onChainHash: HASH,
        synced: captured.synced, sharedMemorySynced: captured.sharedMemorySynced,
        metaSynced: captured.metaSynced, lastReconciledOrdinal: captured.lastReconciledOrdinal,
      })]);
      expect(f.save).toHaveBeenCalledTimes(1); expect(f.remove).not.toHaveBeenCalled();
    } else {
      expect(f.rows()).toEqual([]);
      expect(f.remove).toHaveBeenCalledTimes(1); expect(f.save).not.toHaveBeenCalled();
    }
    expect(f.state.subscribedContextGraphs.get(LOCAL)).toMatchObject({
      subscribed: false, coreHosted: false, onChainId: ID, onChainHash: HASH, ...patch,
    });
  });
  const intentCases = windows.flatMap((window) => (['sync-mode', 'sync-scope'] as const).map((intent) => ({ window, intent })));
  it.each(intentCases)('fences unqueued changed $intent intent during unsubscribe $window', async ({ window, intent }) => {
    const f = await fixture(); const gate = await hold(f, window);
    f.agent.unsubscribeFromContextGraph(LOCAL);
    try {
      if (window === 'hosting-read') await gate.entered.promise;
      if (intent === 'sync-mode') f.agent.markContextGraphSubscriptionState(LOCAL, { syncMode: 'on-demand' });
      else {
        f.state.config.syncContextGraphs = [LOCAL];
        f.agent.markContextGraphSubscriptionState(LOCAL, { synced: true });
      }
    } finally { gate.release.resolve(); }
    await f.drain();
    expect(f.rows()).toEqual([f.original]);
    expect(f.save).not.toHaveBeenCalled(); expect(f.remove).not.toHaveBeenCalled();
  });
  it.each(windows)('finishes a member-only unsubscribe through same-slot discovery %s', async (window) => {
    const f = await fixture(); const gate = await hold(f, window);
    f.agent.unsubscribeFromContextGraph(LOCAL);
    try {
      if (window === 'hosting-read') await gate.entered.promise;
      const captured = f.state.subscribedContextGraphs.get(LOCAL)!;
      f.discover();
      expect(f.state.subscribedContextGraphs.get(LOCAL)).not.toBe(captured);
    } finally { gate.release.resolve(); }
    await f.drain();
    expect(f.rows()).toEqual([]);
    expect(f.remove).toHaveBeenCalledTimes(1);
    expect(f.save).not.toHaveBeenCalled();
    expect(f.state.subscribedContextGraphs.get(LOCAL)).toMatchObject({
      subscribed: false, coreHosted: false, onChainId: ID, onChainHash: HASH,
      lastReconciledOrdinal: 7, name: 'passively enriched name',
    });
  });
  it.each(windows)('persists only genuine saved Core hosting after member unsubscribe %s', async (window) => {
    const f = await fixture(true); const gate = await hold(f, window);
    f.agent.unsubscribeFromContextGraph(LOCAL);
    try { if (window === 'hosting-read') await gate.entered.promise; f.discover(); }
    finally { gate.release.resolve(); }
    await f.drain();
    expect(f.rows()).toEqual([expect.objectContaining({
      subscribed: false, coreHosted: true, synced: false, metaSynced: false,
      onChainId: ID, onChainHash: HASH, lastReconciledOrdinal: 7,
    })]);
    expect(f.save).toHaveBeenCalledTimes(1);
    expect(f.remove).not.toHaveBeenCalled();
    expect(f.state.subscribedContextGraphs.get(LOCAL)).toMatchObject({ subscribed: false, coreHosted: false });
  });
  it.each(windows)('fences an in-place genuine numeric rebind %s', async (window) => {
    const f = await fixture(true); const gate = await hold(f, window);
    f.agent.unsubscribeFromContextGraph(LOCAL);
    try {
      if (window === 'hosting-read') await gate.entered.promise;
      const current = f.state.subscribedContextGraphs.get(LOCAL)!;
      f.agent.bindSubscriptionOnChainId(LOCAL, current, '586');
    } finally { gate.release.resolve(); }
    await f.drain();
    expect(f.rows()).toEqual([f.original]);
    expect(f.save).not.toHaveBeenCalled(); expect(f.remove).not.toHaveBeenCalled();
  });
  it.each(windows)('retains a newer native resubscription %s', async (window) => {
    const f = await fixture(); const gate = await hold(f, window);
    f.agent.unsubscribeFromContextGraph(LOCAL);
    try {
      if (window === 'hosting-read') await gate.entered.promise;
      f.agent.subscribeToContextGraph(LOCAL, { persist: false, deferSharedMemoryGossipSubscribe: true });
    } finally { gate.release.resolve(); }
    await f.drain();
    expect(f.rows()).toEqual([expect.objectContaining({ subscribed: true, onChainId: ID })]);
    expect(f.remove).not.toHaveBeenCalled();
  });
  it('keeps active pointer ownership for a queued member snapshot', async () => {
    const f = await fixture(); const gate = await hold(f, 'before-lane');
    const active = f.state.setContextGraphSubscription(LOCAL, {
      ...f.state.subscribedContextGraphs.get(LOCAL)!, subscribed: true, metaSynced: true,
    }, { persist: false });
    const write = f.state.persistContextGraphSubscription(LOCAL);
    try {
      f.agent.recordDiscoveredContextGraph(LOCAL, { name: 'new metadata' }, { persist: false });
      expect(f.state.subscribedContextGraphs.get(LOCAL)).not.toBe(active);
    } finally { gate.release.resolve(); }
    await write; await f.drain();
    expect(f.rows()).toEqual([f.original]);
    expect(f.save).not.toHaveBeenCalled(); expect(f.remove).not.toHaveBeenCalled();
  });
  it('serializes queued member/readiness intents before the final unsubscribe', async () => {
    const f = await fixture(); const gate = await hold(f, 'before-lane');
    f.agent.unsubscribeFromContextGraph(LOCAL);
    f.agent.subscribeToContextGraph(LOCAL, { deferSharedMemoryGossipSubscribe: true });
    f.agent.markContextGraphSubscriptionState(LOCAL, { metaSynced: true });
    f.agent.unsubscribeFromContextGraph(LOCAL);
    f.discover();
    gate.release.resolve(); await f.drain();
    expect(f.rows()).toEqual([]);
    expect(f.remove).toHaveBeenCalledTimes(2);
    expect(f.save).toHaveBeenCalledTimes(2);
  });
  it.each(windows.flatMap((window) => [false, true].map((hosted) => ({ window, hosted }))))(
    'finishes an unsubscribe that an on-demand subscription follows $window savedHosting=$hosted', async ({ window, hosted }) => {
      const f = await fixture(hosted); const gate = await hold(f, window);
      f.agent.unsubscribeFromContextGraph(LOCAL);
      try {
        if (window === 'hosting-read') await gate.entered.promise;
        // The row such a subscription installs; this fixture's dormant intent would make a native one always-on.
        f.state.setContextGraphSubscription(LOCAL, {
          ...f.state.subscribedContextGraphs.get(LOCAL)!, subscribed: true, syncMode: 'on-demand',
        });
      } finally { gate.release.resolve(); }
      await f.drain();
      // It stores nothing itself, so a row left behind would subscribe the graph for good at the next start.
      expect(f.rows()).toEqual(hosted ? [expect.objectContaining({ subscribed: false, coreHosted: true, onChainId: ID })] : []);
      expect(f.state.subscribedContextGraphs.get(LOCAL)).toMatchObject({
        subscribed: true, syncMode: 'on-demand', coreHosted: false,
      });
    },
  );
  it('lets a queued native resubscription win after the earlier unsubscribe', async () => {
    const f = await fixture(); const gate = await hold(f, 'before-lane');
    f.agent.unsubscribeFromContextGraph(LOCAL);
    f.agent.subscribeToContextGraph(LOCAL, { deferSharedMemoryGossipSubscribe: true });
    gate.release.resolve(); await f.drain();
    expect(f.rows()).toEqual([expect.objectContaining({ subscribed: true, onChainId: ID })]);
    expect(f.remove).toHaveBeenCalledTimes(1); expect(f.save).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])('preserves ordered immutable snapshots when newer save failure is %s', async (failLatest) => {
    const f = await fixture();
    const entered = deferred(); const release = deferred();
    const write = f.save.getMockImplementation()!;
    f.save.mockImplementationOnce(async (record) => {
      entered.resolve(); await release.promise; await write(record);
    }).mockImplementationOnce(async (record) => {
      if (failLatest) throw new Error('owned newest save failed');
      await write(record);
    });
    f.state.setContextGraphSubscription(LOCAL, {
      ...f.state.subscribedContextGraphs.get(LOCAL)!, subscribed: true, synced: false,
    });
    f.agent.markContextGraphSubscriptionState(LOCAL, { synced: true });
    try {
      await entered.promise;
      expect(f.save.mock.calls[0][0].synced).toBe(false);
    } finally { release.resolve(); }
    await f.drain();
    expect(f.save).toHaveBeenCalledTimes(2);
    expect(f.save.mock.calls.map(([row]) => row.synced)).toEqual([false, true]);
    expect(f.rows()).toEqual([expect.objectContaining({ subscribed: true, synced: !failLatest })]);
  });
  it('keeps both queued durable snapshots when only their status callbacks are canceled', async () => {
    const f = await fixture(); const gate = await hold(f, 'before-lane');
    const status = vi.spyOn(f.state, 'recordContextGraphSubscriptionPersistence');
    f.state.setContextGraphSubscription(LOCAL, {
      ...f.state.subscribedContextGraphs.get(LOCAL)!, subscribed: true, synced: false,
    });
    f.agent.markContextGraphSubscriptionState(LOCAL, { synced: true });
    f.state.cancelContextGraphSubscriptionPersistRevisions(LOCAL);
    gate.release.resolve(); await f.drain();
    expect(f.save.mock.calls.map(([row]) => row.synced)).toEqual([false, true]);
    expect(f.rows()).toEqual([expect.objectContaining({ subscribed: true, synced: true })]);
    expect(status).not.toHaveBeenCalled();
  });
});

it.each<{ name: string; queued?: Partial<ContextGraphSub>; follows?: Partial<ContextGraphSub>; written: boolean }>([
  { name: 'an unsubscribe before an on-demand subscription', written: true },
  { name: 'an unsubscribe before an always-on one', follows: { syncMode: 'always-on' }, written: false },
  { name: 'an unsubscribe before an on-demand one on a Core that hosts the graph', follows: { coreHosted: true }, written: false },
  { name: 'an always-on subscription before an on-demand one', queued: { subscribed: true }, written: false },
])('decides whether a queued write still applies: $name', ({ queued, follows, written }) => {
  const captured: ContextGraphSub = {
    subscribed: false, coreHosted: false, synced: false, syncMode: 'always-on', onChainId: ID, onChainHash: HASH, ...queued,
  };
  expect(isContextGraphSubscriptionPersistenceTargetCurrent(
    captured, { contextGraphId: LOCAL, subscription: { ...captured }, syncScoped: false },
    { ...captured, subscribed: true, syncMode: 'on-demand', ...follows },
    { revision: 1, pendingRevisions: new Set([1]), syncScoped: false },
  )).toBe(written);
});

describe('canonical commitment ownership for queued subscription intent', () => {
  function target(local: string, id: string | undefined, oldHash: string | undefined, newHash: string | undefined) {
    const captured: ContextGraphSub = {
      subscribed: false, coreHosted: false, synced: false, syncMode: 'always-on',
      onChainId: id, onChainHash: oldHash,
    };
    return isContextGraphSubscriptionPersistenceTargetCurrent(captured, {
      contextGraphId: local, subscription: { ...captured }, syncScoped: false,
    }, { ...captured, onChainHash: newHash }, {
      revision: 1, pendingRevisions: new Set([1]), syncScoped: false,
    });
  }
  it('retains a known same-byte commitment through case normalization', () => {
    expect(target(LOCAL, ID, HASH.toUpperCase().replace('0X', '0x'), HASH)).toBe(true);
    expect(target(LOCAL, ID, HASH, HASH.toUpperCase().replace('0X', '0x'))).toBe(true);
  });
  it.each([undefined, '0', '0585', (ethers.MaxUint256 + 1n).toString()])('refuses missing-hash enrichment without canonical numeric ownership %s', (id) => {
    expect(target(LOCAL, id, undefined, HASH)).toBe(false);
  });
  it.each(['not-a-hash', '0x1234'])('refuses malformed commitment enrichment %s', (hash) => {
    expect(target(LOCAL, ID, undefined, hash)).toBe(false);
  });
  it('hashes a wire-shaped literal local name instead of borrowing its spelling', () => {
    const literal = HASH;
    const literalCommitment = ethers.keccak256(ethers.toUtf8Bytes(literal));
    expect(target(literal, ID, undefined, literalCommitment)).toBe(true);
    expect(target(literal, ID, undefined, literal)).toBe(false);
  });
  it.each(['../bad', 'x'.repeat(257)])('refuses an invalid or unbounded local name before commitment verification %s', (local) => {
    const hash = ethers.keccak256(ethers.toUtf8Bytes(local));
    expect(target(local, ID, undefined, hash)).toBe(false);
  });
});
