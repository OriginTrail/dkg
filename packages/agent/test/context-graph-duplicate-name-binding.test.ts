import { ContextGraphPersistenceCoordinator } from '../src/context-graph-persistence-coordinator.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGAgent } from '../src/index.js';
import type {
  ContextGraphSub,
  ContextGraphSubInput,
  ContextGraphSubscriptionRecord,
} from '../src/dkg-agent-types.js';
import type { ContextGraphBindingState } from '../src/context-graph-binding-state.js';
import type { OnChainContextGraphFacts } from '../src/context-graph-storage-discovery.js';
import type { CursorState } from '../src/reconcile-cursor.js';

const LOCAL_ID = 'duplicate-name-binding';
const NAME_HASH = ethers.keccak256(ethers.toUtf8Bytes(LOCAL_ID)).toLowerCase();
const OWNED_ID = '582';
const FOREIGN_ID = '323';
const OWNED_OWNER = `0x${'11'.repeat(20)}`;
const FOREIGN_OWNER = `0x${'22'.repeat(20)}`;
const TRANSFERRED_OWNER = `0x${'33'.repeat(20)}`;
const sources = ['event', 'storage', 'checkpoint'] as const;
type ObservationSource = typeof sources[number];

interface BindingInternals {
  contextGraphPersistence: ContextGraphPersistenceCoordinator;
  setContextGraphSubscription(
    id: string,
    next: ContextGraphSubInput,
    options?: { persist?: boolean },
  ): ContextGraphSub;
  bindSubscriptionOnChainId(id: string, sub: ContextGraphSub, newId: string): void;
  persistContextGraphSubscription(id: string): Promise<void>;
  scheduleRfc64CatalogResponsibilityReconciliationV1(id: string): boolean;
  reconcileSwmHostModeSubscription(...args: unknown[]): Promise<void>;
  ensureStorageAckVmPromotion(request: { contextGraphId: string; swmGraphId: string; operation: 'publish' }): Promise<{ ok: boolean }>;
  recordCoreHostedPublicCg(id: string, localId: string, options?: { nudge?: boolean }): Promise<string>;
  contextGraphBindingState: ContextGraphBindingState;
  subscribedContextGraphs: Map<string, ContextGraphSub>;
  wireIdToLocalCgId: Map<string, string>;
  reconcileCursors: Map<string, CursorState>;
  onChainContextGraphFacts: { get(id: string): OnChainContextGraphFacts | undefined };
}

const agents: DKGAgent[] = [];
afterEach(async () => {
  while (agents.length > 0) await agents.pop()!.stop();
  vi.restoreAllMocks();
});

async function fixture(hostOnly = false) {
  const chain = new MockChainAdapter('mock:31337', undefined, {
    initialContextGraphId: BigInt(OWNED_ID),
  });
  await chain.createOnChainContextGraph({
    accessPolicy: 0,
    publishPolicy: 1,
    nameHash: NAME_HASH,
  });
  const saved = new Map<string, ContextGraphSubscriptionRecord>();
  const save = vi.fn(async (record: ContextGraphSubscriptionRecord) => {
    saved.set(record.id, { ...record });
  });
  const remove = vi.fn(async (id: string) => { saved.delete(id); });
  // create() composes the native methods; this agent is never started.
  const agent = await DKGAgent.create({
    name: 'DuplicateNameBinding',
    chainAdapter: chain,
    nodeRole: hostOnly ? 'core' : 'edge',
    vmReconcilerEnabled: true,
    rfc64CatalogActivation: { enabled: false },
    contextGraphSubscriptionStore: {
      loadAll: async () => [...saved.values()],
      save,
      delete: remove,
    },
  });
  agents.push(agent);
  const internals = agent as unknown as BindingInternals;
  // Like core-fills-gap's unstarted fixture, supply the owned peer identity
  // needed by native membership persistence without starting libp2p.
  (agent as unknown as { node: unknown }).node = {
    peerId: '12D3KooWDuplicateNameBindingTestPeer',
    libp2p: { getPeers: () => [] },
  };
  // Isolate the binding from detached catalog work and network host admission.
  // The observation, binder, subscription setter, facts and persistence stay real.
  vi.spyOn(internals, 'scheduleRfc64CatalogResponsibilityReconciliationV1')
    .mockReturnValue(false);
  const hostNudge = vi.spyOn(internals, 'reconcileSwmHostModeSubscription')
    .mockResolvedValue(undefined);
  const subscription = internals.setContextGraphSubscription(LOCAL_ID, {
    subscribed: !hostOnly,
    coreHosted: hostOnly,
    syncMode: 'always-on',
    synced: true,
    metaSynced: true,
    onChainId: OWNED_ID,
    onChainHash: NAME_HASH,
    lastReconciledOrdinal: 7,
  }, { persist: false });
  const cursor: CursorState = {
    watermark: 7,
    ahead: new Map([[9, 150]]),
    scanOrdinal: 10,
  };
  internals.reconcileCursors.set(LOCAL_ID, cursor);
  const persist = vi.spyOn(internals, 'persistContextGraphSubscription');
  const reverse = vi.spyOn(chain, 'resolveContextGraphIdByNameHash');
  const query = vi.spyOn(agent.store, 'query');
  const drainPersistence = () => internals.contextGraphPersistence.enqueueSubscription(
    LOCAL_ID, async () => undefined,
  );
  return {
    agent, chain, internals, subscription, cursor, save, remove, persist,
    hostNudge, reverse, query, drainPersistence,
  };
}

function observation(id: string, owner: string, block: number) {
  return {
    contextGraphId: id,
    nameHash: NAME_HASH,
    owner,
    accessPolicy: 1,
    publishPolicy: 0,
    publishAuthority: owner,
    active: true,
    createdAt: 1_790_000_000,
    observedAtBlock: block,
  };
}

const conflictCases = sources.flatMap((source) => [
  { source, order: 'owned then foreign', ids: [OWNED_ID, FOREIGN_ID] },
  { source, order: 'foreign then owned', ids: [FOREIGN_ID, OWNED_ID] },
]);

describe('duplicate Context Graph name hash observations', () => {
  it.each(conflictCases)(
    'preserves exact authority through $source observations: $order',
    async ({ source, ids }) => {
      const f = await fixture();
      const generation = f.internals.contextGraphBindingState.capture(LOCAL_ID);
      for (const id of [...ids, FOREIGN_ID]) {
        f.persist.mockClear();
        f.save.mockClear();
        f.remove.mockClear();
        f.hostNudge.mockClear();
        f.agent.applyOnChainContextGraphObservation(
          // A newer observation of another slot still cannot own this namespace.
          observation(id, id === OWNED_ID ? OWNED_OWNER : FOREIGN_OWNER,
            id === OWNED_ID ? 100 : 200),
          { source },
        );
        await f.drainPersistence();

        // On the unfixed source this fails with received323, not a harness error.
        await expect(f.agent.getContextGraphOnChainId(LOCAL_ID)).resolves.toBe(OWNED_ID);
        expect(f.internals.wireIdToLocalCgId.get(NAME_HASH)).toBe(LOCAL_ID);
        expect(f.internals.subscribedContextGraphs.get(LOCAL_ID)).toMatchObject({
          onChainId: OWNED_ID, onChainHash: NAME_HASH, lastReconciledOrdinal: 7,
        });
        expect(f.internals.reconcileCursors.get(LOCAL_ID)).toBe(f.cursor);
        expect(f.cursor).toEqual({
          watermark: 7, ahead: new Map([[9, 150]]), scanOrdinal: 10,
        });
        expect(f.internals.contextGraphBindingState.capture(LOCAL_ID)).toBe(generation);
        if (id === FOREIGN_ID) {
          expect(f.persist).not.toHaveBeenCalled();
          expect(f.save).not.toHaveBeenCalled();
          expect(f.remove).not.toHaveBeenCalled();
          expect(f.hostNudge).not.toHaveBeenCalled();
          expect(f.internals.onChainContextGraphFacts.get(FOREIGN_ID)).toMatchObject({
            onChainId: FOREIGN_ID, nameHash: NAME_HASH,
            owner: FOREIGN_OWNER, observedAtBlock: 200,
          });
        }
      }
      expect(f.reverse).not.toHaveBeenCalled();
      expect(f.query).not.toHaveBeenCalled();
    },
  );

  it.each(sources)(
    'accepts a same-slot owner transfer from %s without losing reconcile progress',
    async (source: ObservationSource) => {
      const f = await fixture();
      const generation = f.internals.contextGraphBindingState.capture(LOCAL_ID);
      f.agent.applyOnChainContextGraphObservation(
        observation(OWNED_ID, OWNED_OWNER, 100), { source },
      );
      f.agent.applyOnChainContextGraphObservation(
        observation(OWNED_ID, TRANSFERRED_OWNER, 101), { source },
      );
      await f.drainPersistence();

      await expect(f.agent.getContextGraphOnChainId(LOCAL_ID)).resolves.toBe(OWNED_ID);
      expect(f.internals.onChainContextGraphFacts.get(OWNED_ID)).toMatchObject({
        onChainId: OWNED_ID, owner: TRANSFERRED_OWNER, observedAtBlock: 101,
      });
      expect(f.internals.subscribedContextGraphs.get(LOCAL_ID)?.lastReconciledOrdinal).toBe(7);
      expect(f.internals.reconcileCursors.get(LOCAL_ID)).toBe(f.cursor);
      expect(f.internals.contextGraphBindingState.capture(LOCAL_ID)).toBe(generation);
      expect(f.reverse).not.toHaveBeenCalled();
    },
  );

  it('does not let a conflicting checkpoint replace a host-only exact binding', async () => {
    const f = await fixture(true);
    const generation = f.internals.contextGraphBindingState.capture(LOCAL_ID);
    f.agent.applyOnChainContextGraphObservation(
      observation(FOREIGN_ID, FOREIGN_OWNER, 200), { source: 'checkpoint' },
    );
    await f.drainPersistence();

    await expect(f.agent.getContextGraphOnChainId(LOCAL_ID)).resolves.toBe(OWNED_ID);
    expect(f.internals.subscribedContextGraphs.get(LOCAL_ID)).toBe(f.subscription);
    expect(f.subscription).toMatchObject({
      subscribed: false, coreHosted: true, onChainId: OWNED_ID,
      lastReconciledOrdinal: 7,
    });
    expect(f.internals.reconcileCursors.get(LOCAL_ID)).toBe(f.cursor);
    expect(f.internals.contextGraphBindingState.capture(LOCAL_ID)).toBe(generation);
    expect(f.persist).not.toHaveBeenCalled();
    expect(f.save).not.toHaveBeenCalled();
    expect(f.hostNudge).not.toHaveBeenCalled();
    expect(f.internals.onChainContextGraphFacts.get(FOREIGN_ID)?.owner).toBe(FOREIGN_OWNER);
  });

  it.each(['metadata', 'member', 'host', 'recorded', 'reinstalled', 'recreated'] as const)(
    'checks the current %s row after a suspended retired-host liveness read', async (change) => {
      const f = await fixture(true);
      const target = await f.chain.createOnChainContextGraph({ accessPolicy: 0, publishPolicy: 1, nameHash: NAME_HASH });
      const id = target.contextGraphId.toString();
      let release!: (live: boolean) => void;
      const retirement = new Promise<boolean>((resolve) => { release = resolve; });
      const active = vi.spyOn(f.chain, 'isContextGraphActiveOnChain').mockImplementation(async (value) =>
        value === BigInt(OWNED_ID) ? retirement : true);
      const attempt = f.internals.recordCoreHostedPublicCg(id, LOCAL_ID, { nudge: false });
      await vi.waitFor(() => expect(active).toHaveBeenCalledWith(BigInt(OWNED_ID)));
      const generation = f.internals.contextGraphBindingState.capture(LOCAL_ID);
      if (change === 'recreated') f.internals.subscribedContextGraphs.delete(LOCAL_ID);
      if (change === 'reinstalled') {
        const other = { ...f.subscription };
        f.internals.bindSubscriptionOnChainId(LOCAL_ID, other, '978');
        f.internals.setContextGraphSubscription(LOCAL_ID, other);
        const restored = { ...other };
        f.internals.bindSubscriptionOnChainId(LOCAL_ID, restored, OWNED_ID);
        f.internals.setContextGraphSubscription(LOCAL_ID, restored);
      }
      const row = f.internals.setContextGraphSubscription(LOCAL_ID, {
        ...f.subscription, name: 'New display name', subscribed: change === 'member',
        onChainId: change === 'metadata' || change === 'reinstalled' || change === 'recreated' ? OWNED_ID : change === 'recorded' ? id : '978',
      });
      await f.drainPersistence();
      const saves = f.save.mock.calls.length;
      expect(saves).toBeGreaterThan(0);
      const cursor = { ...f.cursor };
      f.internals.reconcileCursors.set(LOCAL_ID, cursor);
      if (change === 'recreated') {
        expect(row.onChainId).toBe(OWNED_ID);
        expect(f.internals.contextGraphBindingState.capture(LOCAL_ID)).toBe(generation);
      }
      release(false);
      const outcome = await attempt;
      await f.drainPersistence();
      if (change === 'metadata') {
        expect(outcome).toBe('recorded');
        expect(f.internals.subscribedContextGraphs.get(LOCAL_ID)).toMatchObject({
          onChainId: id, name: 'New display name', lastReconciledOrdinal: 0,
        });
        expect(row.onChainId).toBe(OWNED_ID);
        expect(f.internals.reconcileCursors.has(LOCAL_ID)).toBe(false);
        expect(f.save).toHaveBeenLastCalledWith(expect.objectContaining({ onChainId: id, name: 'New display name' }));
      } else {
        expect(outcome).toBe({ member: 'namespace-conflict', reinstalled: 'binding-pending', recreated: 'binding-pending', host: 'binding-pending', recorded: 'already-recorded' }[change]);
        expect(f.internals.subscribedContextGraphs.get(LOCAL_ID)).toBe(row);
        expect(f.internals.reconcileCursors.get(LOCAL_ID)).toBe(cursor);
        expect(f.save).toHaveBeenCalledTimes(saves);
        expect(f.save).toHaveBeenLastCalledWith(expect.objectContaining({ onChainId: row.onChainId }));
      }
    },
  );

  it('waits for a winning replacement to persist when another writer wins during retirement', async () => {
    const f = await fixture(true);
    const retirement = Promise.withResolvers<boolean>();
    const write = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    vi.spyOn(f.chain, 'getContextGraphNameHash').mockResolvedValue(NAME_HASH);
    vi.spyOn(f.chain, 'getContextGraphAccessPolicy').mockResolvedValue(0);
    const live = vi.spyOn(f.chain, 'isContextGraphActiveOnChain')
      .mockImplementation(async id => id === BigInt(OWNED_ID) ? retirement.promise : true);
    let settled = false;
    const ack = f.agent.ensureStorageAckVmPromotion({
      contextGraphId: FOREIGN_ID, swmGraphId: LOCAL_ID, operation: 'publish',
    }).finally(() => { settled = true; });
    try {
      await vi.waitFor(() => expect(live).toHaveBeenCalledWith(BigInt(OWNED_ID)));
      const save = f.save.getMockImplementation()!;
      f.save.mockImplementationOnce(async row => { entered.resolve(); await write.promise; await save(row); });
      f.internals.setContextGraphSubscription(LOCAL_ID, { ...f.subscription, onChainId: FOREIGN_ID }, { persist: false });
      retirement.resolve(false);
      await entered.promise;
      expect(f.save).toHaveBeenCalledWith(expect.objectContaining({ id: LOCAL_ID, onChainId: FOREIGN_ID }));
      await new Promise(resolve => setImmediate(resolve));
      expect(settled).toBe(false);
    } finally { retirement.resolve(false); write.resolve(); }
    await expect(ack).resolves.toEqual({ ok: true });
  });

  it('accepts caller-verified membership on a lookup outage while network ACKs wait', async () => {
    const f = await fixture(true);
    f.internals.setContextGraphSubscription(LOCAL_ID, {
      ...f.subscription, onChainId: undefined, onChainHash: undefined, subscribed: true, coreHosted: false,
    }, { persist: false });
    vi.spyOn(f.chain, 'getContextGraphAccessPolicy').mockResolvedValue(0);
    vi.spyOn(f.chain, 'isContextGraphActiveOnChain').mockResolvedValue(true);
    vi.spyOn(f.chain, 'getContextGraphNameHash').mockRejectedValue(new Error('unavailable'));
    await expect(f.agent.ensureStorageAckVmPromotion({
      contextGraphId: FOREIGN_ID, swmGraphId: LOCAL_ID, operation: 'publish',
    })).resolves.toMatchObject({ ok: false });
    expect(f.save).not.toHaveBeenCalled();
    await expect(f.agent.recordCoreHostedPublicCg(FOREIGN_ID, LOCAL_ID, {
      durable: true, namespaceVerified: true, nudge: false,
    })).resolves.toBe('recorded');
    expect(f.save).toHaveBeenCalledWith(expect.objectContaining({ id: LOCAL_ID, subscribed: true, onChainId: FOREIGN_ID }));
  });

  it.each([LOCAL_ID, '99'])('checks the positional namespace %s before binding an unbound member', async local => {
    const f = await fixture(true);
    const row = f.internals.setContextGraphSubscription(local, {
      ...f.subscription, onChainId: undefined, onChainHash: undefined, subscribed: true, coreHosted: false,
    }, { persist: false });
    vi.spyOn(f.chain, 'getContextGraphAccessPolicy').mockResolvedValue(0);
    vi.spyOn(f.chain, 'isContextGraphActiveOnChain').mockResolvedValue(true);
    const read = vi.spyOn(f.chain, 'getContextGraphNameHash').mockResolvedValueOnce(ethers.id('different'))
      .mockResolvedValue(ethers.id(local));
    const record = () => f.agent.recordCoreHostedPublicCg(FOREIGN_ID, local, {
      durable: true, namespaceVerified: true, nudge: false,
    });
    await expect(record()).resolves.toBe('binding-pending');
    expect(f.internals.subscribedContextGraphs.get(local)).toBe(row);
    expect(row).toMatchObject({ coreHosted: false, subscribed: true });
    expect(row.onChainId).toBeUndefined();
    expect(f.save).not.toHaveBeenCalled();
    expect(f.remove).not.toHaveBeenCalled();
    await expect(record()).resolves.toBe('recorded');
    expect(read).toHaveBeenCalledWith(BigInt(FOREIGN_ID));
    expect(f.save).toHaveBeenCalledWith(expect.objectContaining({ id: local, subscribed: true, onChainId: FOREIGN_ID }));
  });

  it('keeps both rows if the target acquires a conflicting name during retirement', async () => {
    const f = await fixture(true);
    const retirement = Promise.withResolvers<boolean>();
    const active = vi.spyOn(f.chain, 'isContextGraphActiveOnChain').mockImplementation(async id =>
      id === BigInt(OWNED_ID) ? retirement.promise : true);
    vi.spyOn(f.agent, 'readCoreHostedPublicCgAccessPolicy').mockResolvedValue(0);
    const pending = f.internals.recordCoreHostedPublicCg(FOREIGN_ID, LOCAL_ID, { nudge: false });
    const other = 'another-name';
    let mapped: ContextGraphSub;
    try {
      await vi.waitFor(() => expect(active).toHaveBeenCalledWith(BigInt(OWNED_ID)));
      mapped = f.internals.setContextGraphSubscription(other, {
        ...f.subscription, onChainId: FOREIGN_ID, onChainHash: ethers.id(other),
      }, { persist: false });
    } finally { retirement.resolve(false); }
    await expect(pending).resolves.toBe('namespace-conflict');
    await f.drainPersistence();
    expect(f.internals.subscribedContextGraphs.get(LOCAL_ID)).toBe(f.subscription);
    expect(f.internals.subscribedContextGraphs.get(other)).toBe(mapped);
    expect(f.internals.reconcileCursors.get(LOCAL_ID)).toBe(f.cursor);
    expect(f.save).not.toHaveBeenCalled();
  });

  it('keeps successful fallback lookup local across the policy read and retry', async () => {
    const f = await fixture(true);
    f.internals.subscribedContextGraphs.delete(LOCAL_ID);
    const nameRead = vi.spyOn(f.chain, 'getContextGraphNameHash').mockResolvedValue(null);
    const lookup = Promise.withResolvers<string>();
    const readLocal = vi.spyOn(f.agent, 'getContextGraphOnChainId').mockReturnValue(lookup.promise);
    const policy = Promise.withResolvers<0>();
    const gate = vi.spyOn(f.agent, 'readCoreHostedPublicCgAccessPolicy').mockReturnValue(policy.promise);
    const ack = () => f.internals.ensureStorageAckVmPromotion({
      contextGraphId: FOREIGN_ID, swmGraphId: LOCAL_ID, operation: 'publish',
    });
    const pending = ack();
    let restored: ContextGraphSub;
    try {
      await vi.waitFor(() => expect(readLocal).toHaveBeenCalledOnce());
      lookup.resolve(FOREIGN_ID);
      await vi.waitFor(() => expect(gate).toHaveBeenCalledOnce());
      restored = f.internals.setContextGraphSubscription(LOCAL_ID, {
        ...f.subscription, onChainHash: undefined,
      }, { persist: false });
    } finally { lookup.resolve(FOREIGN_ID); policy.resolve(0); }
    await expect(pending).resolves.toMatchObject({ ok: false, message: expect.stringContaining('no on-chain binding') });
    await expect(ack()).resolves.toMatchObject({ ok: false });
    await f.drainPersistence();
    expect(nameRead).toHaveBeenCalledTimes(2);
    expect(f.internals.subscribedContextGraphs.get(LOCAL_ID)).toBe(restored);
    expect(restored.onChainId).toBe(OWNED_ID);
    expect(f.save).not.toHaveBeenCalled();
  });

  it('does not promote a local ACK binding into on-chain evidence across an awaited policy read', async () => {
    const f = await fixture(true);
    vi.spyOn(f.chain, 'isContextGraphActiveOnChain').mockImplementation(async id => id !== BigInt(OWNED_ID));
    const initial = f.internals.setContextGraphSubscription(LOCAL_ID, {
      ...f.subscription, subscribed: true, coreHosted: false, onChainId: FOREIGN_ID,
    }, { persist: false });
    const policy = Promise.withResolvers<0>();
    const gate = vi.spyOn(f.internals as BindingInternals & { readCoreHostedPublicCgAccessPolicy(id: string): Promise<0> },
      'readCoreHostedPublicCgAccessPolicy').mockReturnValue(policy.promise);
    const pending = f.internals.ensureStorageAckVmPromotion({ contextGraphId: FOREIGN_ID, swmGraphId: LOCAL_ID, operation: 'publish' });
    try {
      await vi.waitFor(() => expect(gate).toHaveBeenCalled());
      expect(f.internals.subscribedContextGraphs.get(LOCAL_ID)).toBe(initial);
      f.internals.setContextGraphSubscription(LOCAL_ID, { ...f.subscription, onChainHash: undefined }, { persist: false });
    } finally { policy.resolve(0); }
    await expect(pending).resolves.toMatchObject({ ok: false, message: expect.stringContaining('no on-chain binding') });
    expect(f.internals.subscribedContextGraphs.get(LOCAL_ID)?.onChainId).toBe(OWNED_ID);
    expect(f.save).not.toHaveBeenCalled();
    const nameRead = vi.spyOn(f.chain, 'getContextGraphNameHash').mockResolvedValue(null);
    await expect(f.internals.ensureStorageAckVmPromotion({ contextGraphId: FOREIGN_ID, swmGraphId: LOCAL_ID, operation: 'publish' }))
      .resolves.toMatchObject({ ok: false });
    expect(nameRead).toHaveBeenCalled();
  });

  it('admits chain evidence independently of a pending local recording and shares equivalent ACKs', async () => {
    const f = await fixture(true);
    f.internals.setContextGraphSubscription(LOCAL_ID, {
      ...f.subscription, subscribed: true, coreHosted: false, onChainId: FOREIGN_ID,
    }, { persist: false });
    const policy = Promise.withResolvers<0>();
    const gate = vi.spyOn(f.internals as BindingInternals & { readCoreHostedPublicCgAccessPolicy(id: string): Promise<0> },
      'readCoreHostedPublicCgAccessPolicy').mockReturnValue(policy.promise);
    const ack = () => f.internals.ensureStorageAckVmPromotion({ contextGraphId: FOREIGN_ID, swmGraphId: LOCAL_ID, operation: 'publish' });
    const local = ack();
    try {
      await vi.waitFor(() => expect(gate).toHaveBeenCalledOnce());
      f.internals.setContextGraphSubscription(LOCAL_ID, { ...f.subscription, onChainHash: undefined }, { persist: false });
      vi.spyOn(f.chain, 'getContextGraphNameHash').mockResolvedValue(NAME_HASH);
      vi.spyOn(f.chain, 'isContextGraphActiveOnChain').mockImplementation(async id => id !== BigInt(OWNED_ID));
      const verified = Promise.all([ack(), ack()]);
      await vi.waitFor(() => expect(gate).toHaveBeenCalledTimes(2));
      policy.resolve(0);
      await expect(local).resolves.toMatchObject({ ok: false, message: expect.stringContaining('no on-chain binding') });
      for (const result of await verified) expect(result.ok).toBe(true);
      expect(gate).toHaveBeenCalledTimes(2);
      expect(f.internals.subscribedContextGraphs.get(LOCAL_ID)?.onChainId).toBe(FOREIGN_ID);
    } finally { policy.resolve(0); }
  });

  it.each([false, true])('handles stale wire IDs during unverified retirement (numeric=%s)', async numeric => {
    const f = await fixture(true);
    const local = numeric ? FOREIGN_ID : LOCAL_ID;
    const stale = '0x' + '97'.repeat(32);
    const old = f.internals.setContextGraphSubscription(local, { ...f.subscription, onChainHash: stale }, { persist: false });
    vi.spyOn(f.chain, 'isContextGraphActiveOnChain').mockImplementation(async id => id !== BigInt(OWNED_ID));
    vi.spyOn(f.chain, 'getContextGraphAccessPolicy').mockResolvedValue(0);
    const result = await f.internals.recordCoreHostedPublicCg(FOREIGN_ID, local, { nudge: false });
    await f.internals.enqueueContextGraphSubscriptionPersistWrite(local, async () => undefined);
    expect(result).toBe(numeric ? 'recorded' : 'binding-pending');
    if (numeric) {
      expect(f.internals.subscribedContextGraphs.get(local)?.onChainHash).toBeUndefined();
      expect(f.save.mock.calls.at(-1)?.[0]).toMatchObject({ id: local, onChainId: FOREIGN_ID });
      expect(f.save.mock.calls.at(-1)?.[0].onChainHash).toBeUndefined();
      expect(f.internals.wireIdToLocalCgId.has(stale)).toBe(false);
      expect(f.internals.wireIdToLocalCgId.get(ethers.keccak256(ethers.toUtf8Bytes(local)))).toBe(local);
    } else {
      expect(f.internals.subscribedContextGraphs.get(local)).toBe(old);
      expect(f.internals.reconcileCursors.get(local)).toBe(f.cursor);
      expect(f.internals.wireIdToLocalCgId.get(stale)).toBe(local);
      expect(f.save).not.toHaveBeenCalled();
    }
  });

  it('keeps a different admitted graph’s wire route on numeric rebind', async () => {
    const f = await fixture(true);
    const fallback = ethers.id(FOREIGN_ID);
    const stale = '0x' + '97'.repeat(32);
    f.internals.setContextGraphSubscription(FOREIGN_ID, { ...f.subscription, onChainHash: stale }, { persist: false });
    f.internals.setContextGraphSubscription('already-live', {
      ...f.subscription, onChainId: '111', onChainHash: fallback, subscribed: true,
    }, { persist: false });
    expect(f.internals.wireIdToLocalCgId.get(fallback)).toBe('already-live');
    vi.spyOn(f.chain, 'isContextGraphActiveOnChain').mockImplementation(async id => id !== BigInt(OWNED_ID));
    vi.spyOn(f.chain, 'getContextGraphAccessPolicy').mockResolvedValue(0);
    await expect(f.internals.ensureStorageAckVmPromotion({
      contextGraphId: FOREIGN_ID, swmGraphId: FOREIGN_ID, operation: 'publish',
    })).resolves.toMatchObject({ ok: true });
    expect(f.internals.subscribedContextGraphs.get(FOREIGN_ID)?.onChainId).toBe(FOREIGN_ID);
    expect(f.internals.wireIdToLocalCgId.get(fallback)).toBe('already-live');
    expect(f.internals.wireIdToLocalCgId.has(stale)).toBe(false);
    const rebound = f.internals.subscribedContextGraphs.get(FOREIGN_ID)!;
    f.internals.setContextGraphSubscription(FOREIGN_ID, { ...rebound, metaSynced: !rebound.metaSynced });
    expect(f.internals.wireIdToLocalCgId.get(fallback)).toBe('already-live');
  });

  it('uses the verified target commitment when the retired host repairs its hash during the ACK', async () => {
    const f = await fixture(true);
    const local = NAME_HASH;
    const targetHash = ethers.keccak256(ethers.toUtf8Bytes(local));
    const target = await f.chain.createOnChainContextGraph({ accessPolicy: 0, publishPolicy: 1, nameHash: targetHash });
    const id = target.contextGraphId.toString();
    f.internals.subscribedContextGraphs.delete(LOCAL_ID);
    const oldRow = f.internals.setContextGraphSubscription(local, {
      ...f.subscription, onChainHash: undefined,
    }, { persist: false });
    const retirement = Promise.withResolvers<boolean>();
    const active = vi.spyOn(f.chain, 'isContextGraphActiveOnChain').mockImplementation(async value =>
      value === BigInt(OWNED_ID) ? retirement.promise : true);
    const ack = f.internals.ensureStorageAckVmPromotion({ contextGraphId: id, swmGraphId: local, operation: 'publish' });
    try {
      await vi.waitFor(() => expect(active).toHaveBeenCalledWith(BigInt(OWNED_ID)));
      f.internals.setContextGraphSubscription(local, { ...oldRow, name: 'Repaired', onChainHash: NAME_HASH });
    } finally { retirement.resolve(false); }
    await expect(ack).resolves.toEqual({ ok: true });
    await f.drainPersistence();
    const expected = { name: 'Repaired', onChainId: id, onChainHash: targetHash };
    expect(f.internals.subscribedContextGraphs.get(local)).toMatchObject(expected);
    expect(f.save).toHaveBeenLastCalledWith(expect.objectContaining(expected));
    expect(f.internals.wireIdToLocalCgId.get(targetHash)).toBe(local);
  });

  it('allows the native verified retired-host rebind and resets old progress', async () => {
    const f = await fixture(true);
    const generation = f.internals.contextGraphBindingState.capture(LOCAL_ID);
    // This separate owner permits a new binding only after checking old liveness.
    f.chain.getContextGraph(BigInt(OWNED_ID))!.active = false;
    const replacement = await f.chain.createOnChainContextGraph({
      accessPolicy: 0, publishPolicy: 1, nameHash: NAME_HASH,
    });
    const replacementId = replacement.contextGraphId.toString();
    const before = f.internals.subscribedContextGraphs.get(LOCAL_ID)!;
    const snapshot = { ...before };
    // The mock point-read checks only map membership; model the fixture's
    // retired flag explicitly, as core-fills-gap's verified-rebind control does.
    const active = vi.spyOn(f.chain, 'isContextGraphActiveOnChain')
      .mockImplementation(async (id) => f.chain.getContextGraph(id)?.active === true);

    await expect(f.internals.recordCoreHostedPublicCg(replacementId, LOCAL_ID, { nudge: false }))
      .resolves.toBe('recorded');
    await f.drainPersistence();

    expect(active).toHaveBeenCalledWith(BigInt(OWNED_ID));
    expect(before).toEqual(snapshot);
    expect(f.internals.subscribedContextGraphs.get(LOCAL_ID)).not.toBe(before);
    expect(f.internals.subscribedContextGraphs.get(LOCAL_ID)).toMatchObject({
      subscribed: false, coreHosted: true, onChainId: replacementId,
      lastReconciledOrdinal: 0,
    });
    expect(f.internals.reconcileCursors.has(LOCAL_ID)).toBe(false);
    expect(f.internals.contextGraphBindingState.capture(LOCAL_ID)).toBeGreaterThan(generation);
    expect(f.save).toHaveBeenCalledWith(expect.objectContaining({
      id: LOCAL_ID, onChainId: replacementId, lastReconciledOrdinal: 0,
    }));
  });
});
