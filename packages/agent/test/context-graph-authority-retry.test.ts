import { recoverDeferredContextGraphSubscriptionAuthorities } from './_helpers/deferred-authority-recovery.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  DKGEvent,
  contextGraphAppTopic,
  contextGraphFinalizationTopic,
  contextGraphPublishTopic,
  contextGraphUpdateTopic,
} from '@origintrail-official/dkg-core';
import { DKGAgent } from '../src/index.js';
import { CHAIN_POLICY_READ_TIMEOUT_MS } from '../src/dkg-agent-constants.js';
import {
  DEFERRED_AUTHORITY_RECOVERY_RETRY_MS,
  wakeDeferredContextGraphSubscriptionAuthorityRecovery,
} from
  '../src/context-graph-subscription-authority-recovery.js';
import { CoalescingRecurringTask } from '../src/coalescing-recurring-task.js';
import { RollingSubscriptionChecks } from '../src/context-graph-subscription-rolling-checks.js';
import { createTestSubscriptionActivations } from './_helpers/subscription-activation-owner.js';
import { continueContextGraphSubscriptionLine } from '../src/context-graph-subscription-policy.js';

const mockLivePolicy = (agent: DKGAgent, accessPolicy: 0 | 1) =>
  vi.spyOn(agent, 'resolveLiveOnChainAccessPolicyState').mockResolvedValue({
    kind: 'available',
    accessPolicy,
  });

class ActivationTestGossip {
  readonly subscribed = new Set<string>();

  subscribe(topic: string): void {
    this.subscribed.add(topic);
  }

  unsubscribe(topic: string): void {
    this.subscribed.delete(topic);
  }

  onMessage(): void {}

  async publish(): Promise<void> {}

  getSubscribers(): string[] {
    return [];
  }
}

describe('waking authority recovery for a row that became unavailable', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Recovery as its scheduler sees it: a pass that finds nothing to ask ends
  // idle, and nothing runs after that until someone starts it again.
  const recoveryThatFindsNothing = (pass: () => Promise<void> = async () => undefined) => {
    let passes = 0;
    const recovery = new CoalescingRecurringTask({
      retryIntervalMs: DEFERRED_AUTHORITY_RECOVERY_RETRY_MS,
      requestWhileRunning: 'drop',
      runPass: async () => {
        passes += 1;
        await pass();
        return 'idle';
      },
      onError: (error) => { throw error; },
      closingMessage: 'test recovery closing',
    });
    return { recovery, passes: () => passes };
  };

  it('starts a recovery that had stopped, one retry interval later', async () => {
    vi.useFakeTimers();
    const { recovery, passes } = recoveryThatFindsNothing();

    wakeDeferredContextGraphSubscriptionAuthorityRecovery(recovery);
    await vi.advanceTimersByTimeAsync(DEFERRED_AUTHORITY_RECOVERY_RETRY_MS - 1);
    expect(passes()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(passes()).toBe(1);

    // That pass found nothing and stopped again.
    await vi.advanceTimersByTimeAsync(10 * DEFERRED_AUTHORITY_RECOVERY_RETRY_MS);
    expect(passes()).toBe(1);
    await recovery.close();
  });

  it('leaves a recovery alone that is due sooner', async () => {
    vi.useFakeTimers();
    const { recovery, passes } = recoveryThatFindsNothing();
    recovery.schedule(1_000);

    wakeDeferredContextGraphSubscriptionAuthorityRecovery(recovery);
    wakeDeferredContextGraphSubscriptionAuthorityRecovery(recovery);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(passes()).toBe(1);
    await vi.advanceTimersByTimeAsync(10 * DEFERRED_AUTHORITY_RECOVERY_RETRY_MS);
    expect(passes()).toBe(1);
    await recovery.close();
  });

  it('starts recovery again after a pass that was already ending when the row was handed over', async () => {
    vi.useFakeTimers();
    let endPass!: () => void;
    const ending = new Promise<void>((resolve) => { endPass = resolve; });
    const { recovery, passes } = recoveryThatFindsNothing(() => ending);
    recovery.request();
    await vi.advanceTimersByTimeAsync(0);
    expect(recovery.running).toBe(true);

    // The pass has counted its rows; it cannot see this one any more.
    wakeDeferredContextGraphSubscriptionAuthorityRecovery(recovery);
    endPass();
    await vi.advanceTimersByTimeAsync(DEFERRED_AUTHORITY_RECOVERY_RETRY_MS - 1);
    expect(passes()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(passes()).toBe(2);
    await recovery.close();
  });

  it('has nothing to start before the agent has made its recovery runtime', () => {
    expect(() => wakeDeferredContextGraphSubscriptionAuthorityRecovery(undefined)).not.toThrow();
  });
});

describe('Context Graph subscription authority retry', () => {
  let agent: DKGAgent | null = null;

  afterEach(async () => {
    vi.useRealTimers();
    if (agent) await agent.stop().catch(() => undefined);
    agent = null;
  });

  it('compensates partial network activation and permits a clean later retry', async () => {
    const contextGraphId = 'persisted-partial-network-activation';
    const row = {
      id: contextGraphId,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
    };
    const subscriptions = new Map<string, any>();
    const syncScope = new Set<string>();
    const gossipHandlers = new Set<string>();
    const activations = createTestSubscriptionActivations({ subscribedContextGraphs: subscriptions,
      contextGraphSubscriptionDormancyById: new Map() });
    let failSubscribe = true;
    const ports = {
      install: () => {
        const subscription = { ...row, syncMode: 'always-on' as const };
        subscriptions.set(contextGraphId, subscription);
        return subscription;
      },
      remove: (id: string) => { subscriptions.delete(id); },
      rollbackNetworkEffects: (id: string) => {
        syncScope.delete(id);
        gossipHandlers.delete(id);
      },
      trackSync: (id: string) => { syncScope.add(id); },
      subscribe: (id: string) => {
        // Model the real activation replacing the installed record, then a
        // topic installed before a later topic subscription throws.
        const previous = subscriptions.get(id), next = { ...previous, subscribed: true };
        continueContextGraphSubscriptionLine(previous, next);
        subscriptions.set(id, next);
        gossipHandlers.add(id);
        if (failSubscribe) throw new Error('gossip topic install failed');
      },
      persistMembership: () => undefined,
      persistBinding: async () => undefined,
      commit: (id: string) => subscriptions.get(id),
    };

    await expect(activations.activate(row, ports))
      .rejects.toThrow('gossip topic install failed');
    expect([...subscriptions]).toEqual([]);
    expect([...syncScope]).toEqual([]);
    expect([...gossipHandlers]).toEqual([]);

    failSubscribe = false;
    await expect(activations.activate(row, ports))
      .resolves.toMatchObject({ id: contextGraphId, subscribed: true });
    expect(subscriptions.get(contextGraphId)).toMatchObject({ subscribed: true });
    expect([...syncScope]).toEqual([contextGraphId]);
    expect([...gossipHandlers]).toEqual([contextGraphId]);
  });

  it('rolls back real agent sync and gossip effects after post-subscribe failure', async () => {
    const contextGraphId = 'persisted-agent-network-rollback';
    const row = {
      id: contextGraphId,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
    };
    agent = await DKGAgent.create({
      name: 'PrivateReadPersistedAgentNetworkRollback',
      chainAdapter: new MockChainAdapter(),
      rfc64CatalogActivation: { enabled: false },
    });
    const gossip = new ActivationTestGossip();
    (agent as unknown as { gossip: ActivationTestGossip }).gossip = gossip;
    const topics = [
      contextGraphPublishTopic(contextGraphId),
      contextGraphAppTopic(contextGraphId),
      contextGraphUpdateTopic(contextGraphId),
      contextGraphFinalizationTopic(contextGraphId),
    ];
    let failAfterSubscribe = true;
    vi.spyOn(agent, 'persistLocalNodeMembership').mockImplementation(() => {
      if (failAfterSubscribe) {
        failAfterSubscribe = false;
        throw new Error('membership projection failed after gossip installation');
      }
    });

    await expect(agent.activatePersistedContextGraphSubscriptionRecord(row))
      .rejects.toThrow('membership projection failed after gossip installation');
    expect(agent.getSubscribedContextGraphs().has(contextGraphId)).toBe(false);
    expect(agent.getSyncContextGraphIds()).not.toContain(contextGraphId);
    expect(topics.every((topic) => !gossip.subscribed.has(topic))).toBe(true);
    expect((agent as unknown as { gossipRegistered: Set<string> })
      .gossipRegistered.has(contextGraphId)).toBe(false);

    await expect(agent.activatePersistedContextGraphSubscriptionRecord(row))
      .resolves.toMatchObject({ subscribed: true });
    expect(agent.getSubscribedContextGraphs().get(contextGraphId)).toMatchObject({
      subscribed: true,
      syncMode: 'always-on',
    });
    expect(agent.getSyncContextGraphIds()).toContain(contextGraphId);
    expect(topics.every((topic) => gossip.subscribed.has(topic))).toBe(true);
    expect((agent as unknown as { gossipRegistered: Set<string> })
      .gossipRegistered.has(contextGraphId)).toBe(true);
  });

  it('serializes authority reads while prioritizing every bound row and budgeting the cold tail', async () => {
    const rows = Array.from({ length: 6 }, (_, index) => ({
      id: `deferred-${index}`,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
      ...(index === 5 ? { onChainId: '7' } : {}),
    }));
    const loadAll = vi.fn(async () => rows.map((row) => ({ ...row })));
    const dormancyById = new Map(rows.map((row) => (
      [row.id, 'authorityUnavailable' as const]
    )));
    const status = {
      rehydrationEnabled: true,
      persistedTotal: rows.length,
      systemExcluded: 0,
      hostedActivated: 0,
      hostedActivatedIds: [],
      activated: 0,
      activationCap: 0,
      capDisabled: true,
      completedAt: 1,
      updatedAt: 1,
    };
    let activeDiscoveries = 0;
    let maxActiveDiscoveries = 0;
    const discoveryOrder: string[] = [];
    const activationOrder: string[] = [];
    const coldCursor = {};
    const resolveAuthority = vi.fn(async (row: { id: string }) => {
      discoveryOrder.push(row.id);
      activeDiscoveries += 1;
      maxActiveDiscoveries = Math.max(maxActiveDiscoveries, activeDiscoveries);
      // Distinct Context Graphs cannot share a live-authority flight. Keep the
      // call open across a turn so this test detects any sibling overlap that
      // would compete inside the background RPC governor's attempt budget.
      await new Promise<void>((resolve) => setImmediate(resolve));
      activeDiscoveries -= 1;
      return {
        outcome: 'allowed' as const,
        source: 'registered-chain' as const,
        reason: 'open-context-graph' as const,
        metadataBootstrap: 'eligible' as const,
      };
    });

    const recovery = recoverDeferredContextGraphSubscriptionAuthorities(
      new AbortController().signal,
      {
        store: {
          loadAll,
          save: async () => undefined,
          delete: async () => undefined,
        },
        dormancyById,
      transitionDormancy: (id: string, reason: any) => { if (reason === undefined) dormancyById.delete(id); else dormancyById.set(id, reason); },
        persistRevisions: new Map(),
        subscriptions: new Map(),
        coldCursor,
        getStatus: () => status,
        isCurrent: () => true,
        touchStatus: () => undefined,
        clearStatus: vi.fn(),
        resolveAuthority,
        activate: async (row) => {
          activationOrder.push(row.id);
          await Promise.resolve();
          status.activated += 1;
          dormancyById.delete(row.id);
        },
        warn: vi.fn(),
        capped: vi.fn(),
      },
    );
    await recovery;

    expect(resolveAuthority).toHaveBeenCalledTimes(2);
    expect(maxActiveDiscoveries).toBe(1);
    const boundFirstOrder = [rows[5]!.id, rows[0]!.id];
    expect(discoveryOrder).toEqual(boundFirstOrder);
    expect(activationOrder).toEqual(boundFirstOrder);
    expect(coldCursor).toEqual({ afterContextGraphId: rows[0]!.id });
    // One candidate snapshot plus one current-row recheck per attempted row.
    expect(loadAll).toHaveBeenCalledTimes(3);
  });

  it('advances the cold quota fairly across passes, deletion, insertion, and wraparound', async () => {
    const row = (id: string) => ({
      id,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
    });
    const rows = new Map(['a', 'b', 'c'].map((id) => [id, row(id)]));
    const dormancyById = new Map<string, 'authorityUnavailable'>(
      [...rows].map(([id]) => [id, 'authorityUnavailable']),
    );
    const status = {
      rehydrationEnabled: true,
      persistedTotal: 3,
      systemExcluded: 0,
      hostedActivated: 0,
      hostedActivatedIds: [],
      activated: 0,
      activationCap: 0,
      capDisabled: true,
      completedAt: 1,
      updatedAt: 1,
    };
    const coldCursor = {};
    const attempts: string[] = [];
    let active = 0;
    let maxActive = 0;
    const ports = {
      store: {
        loadAll: async () => [...rows.values()],
        load: async (id: string) => rows.get(id) ?? null,
        save: async () => undefined,
        delete: async () => undefined,
      },
      dormancyById,
      transitionDormancy: (id: string, reason: any) => { if (reason === undefined) dormancyById.delete(id); else dormancyById.set(id, reason); },
      persistRevisions: new Map(),
      subscriptions: new Map(),
      coldCursor,
      getStatus: () => status,
      isCurrent: () => true,
      touchStatus: () => undefined,
      clearStatus: vi.fn(),
      resolveAuthority: vi.fn(async (candidate: { id: string }) => {
        attempts.push(candidate.id);
        active += 1;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        active -= 1;
        return {
          outcome: 'unavailable' as const,
          source: 'registered-chain' as const,
          reason: 'temporary-authority-outage' as const,
          metadataBootstrap: 'eligible' as const,
        };
      }),
      activate: vi.fn(async () => undefined),
      warn: vi.fn(),
      capped: vi.fn(),

    };
    const runPass = () => recoverDeferredContextGraphSubscriptionAuthorities(
      new AbortController().signal,
      ports,
    );

    await runPass(); // a
    await runPass(); // b
    rows.delete('b');
    dormancyById.delete('b');
    rows.set('bb', row('bb'));
    dormancyById.set('bb', 'authorityUnavailable');
    await runPass(); // bb (first id after the deleted cursor b)
    await runPass(); // c
    await runPass(); // wrap to a

    expect(attempts).toEqual(['a', 'b', 'bb', 'c', 'a']);
    expect(maxActive).toBe(1);
    expect(coldCursor).toEqual({ afterContextGraphId: 'a' });
    expect(ports.activate).not.toHaveBeenCalled();
  });

  it('does not advance the cold cursor after cancellation retires the recovery owner', async () => {
    const contextGraphId = 'cancelled-cold-authority';
    const candidate = {
      id: contextGraphId,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
    };
    const dormancyById = new Map<string, 'authorityUnavailable'>([
      [contextGraphId, 'authorityUnavailable'],
    ]);
    const status = {
      rehydrationEnabled: true,
      persistedTotal: 1,
      systemExcluded: 0,
      hostedActivated: 0,
      hostedActivatedIds: [],
      activated: 0,
      activationCap: 0,
      capDisabled: true,
      completedAt: 1,
      updatedAt: 1,
    };
    const coldCursor = {};
    const controller = new AbortController();
    let current = true;
    let enterAuthority!: () => void;
    const authorityEntered = new Promise<void>((resolve) => { enterAuthority = resolve; });
    const recovery = recoverDeferredContextGraphSubscriptionAuthorities(
      controller.signal,
      {
        store: {
          loadAll: async () => [candidate],
          load: async () => candidate,
          save: async () => undefined,
          delete: async () => undefined,
        },
        dormancyById,
      transitionDormancy: (id: string, reason: any) => { if (reason === undefined) dormancyById.delete(id); else dormancyById.set(id, reason); },
        persistRevisions: new Map(),
        subscriptions: new Map(),
        coldCursor,
        getStatus: () => status,
        isCurrent: () => current,
        touchStatus: () => undefined,
        clearStatus: vi.fn(),
        resolveAuthority: async (_row, signal) => {
          enterAuthority();
          return await new Promise<never>((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        },
        activate: vi.fn(async () => undefined),
        warn: vi.fn(),
        capped: vi.fn(),

      },
    );

    await authorityEntered;
    current = false;
    controller.abort(new Error('recovery owner retired'));
    await expect(recovery).rejects.toThrow('recovery owner retired');
    expect(coldCursor).toEqual({});
  });

  it('skips a reclassified candidate and clears a durable row whose intent was removed', async () => {
    const reclassified = {
      id: 'reclassified-before-authority',
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
      onChainId: '7',
    };
    const noIntent = {
      id: 'intent-removed-before-authority',
      subscribed: false,
      coreHosted: false,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
      onChainId: '8',
    };
    const rows = new Map([[reclassified.id, reclassified], [noIntent.id, noIntent]]);
    const dormancyById = new Map<string, any>([
      [reclassified.id, 'authorityUnavailable'],
      [noIntent.id, 'authorityUnavailable'],
    ]);
    const clearStatus = vi.fn((contextGraphId: string) => {
      dormancyById.delete(contextGraphId);
    });
    const resolveAuthority = vi.fn();

    await recoverDeferredContextGraphSubscriptionAuthorities(
      new AbortController().signal,
      {
        store: {
          loadAll: async () => [...rows.values()],
          load: async (contextGraphId) => {
            if (contextGraphId === reclassified.id) {
              dormancyById.set(contextGraphId, 'activationCap');
            }
            return rows.get(contextGraphId) ?? null;
          },
          save: async () => undefined,
          delete: async () => undefined,
        },
        dormancyById,
      transitionDormancy: (id: string, reason: any) => { if (reason === undefined) dormancyById.delete(id); else dormancyById.set(id, reason); },
        persistRevisions: new Map(),
        subscriptions: new Map(),
        getStatus: () => ({
          rehydrationEnabled: true,
          persistedTotal: 2,
          systemExcluded: 0,
          hostedActivated: 0,
          hostedActivatedIds: [],
          activated: 0,
          activationCap: 0,
          capDisabled: true,
          completedAt: 1,
          updatedAt: 1,
        }),
        isCurrent: () => true,
        touchStatus: () => undefined,
        clearStatus,
        resolveAuthority,
        activate: vi.fn(),
        warn: vi.fn(),
        capped: vi.fn(),

      },
    );

    expect(resolveAuthority).not.toHaveBeenCalled();
    expect(dormancyById.get(reclassified.id)).toBe('activationCap');
    expect(clearStatus).toHaveBeenCalledWith(noIntent.id);
    expect(dormancyById.has(noIntent.id)).toBe(false);
  });

  it('activates a bound row before advancing to a later cold authority read', async () => {
    const bound = {
      id: 'z-bound',
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
      onChainId: '7',
    };
    const cold = {
      id: 'a-cold',
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
    };
    const rows = new Map([[bound.id, bound], [cold.id, cold]]);
    const dormancyById = new Map<string, 'authorityUnavailable'>([
      [cold.id, 'authorityUnavailable'],
      [bound.id, 'authorityUnavailable'],
    ]);
    const status = {
      rehydrationEnabled: true,
      persistedTotal: 2,
      systemExcluded: 0,
      hostedActivated: 0,
      hostedActivatedIds: [],
      activated: 0,
      activationCap: 0,
      capDisabled: true,
      completedAt: 1,
      updatedAt: 1,
    };
    let releaseCold!: () => void;
    const coldGate = new Promise<void>((resolve) => { releaseCold = resolve; });
    const activated: string[] = [];
    const resolveAuthority = vi.fn(async (row: { id: string }) => {
      if (row.id === cold.id) await coldGate;
      return {
        outcome: 'allowed' as const,
        source: 'registered-chain' as const,
        reason: 'chain-participant' as const,
        metadataBootstrap: 'eligible' as const,
        onChainId: row.id === bound.id ? 7n : 8n,
      };
    });

    const recovery = recoverDeferredContextGraphSubscriptionAuthorities(
      new AbortController().signal,
      {
        store: {
          loadAll: async () => [...rows.values()],
          load: async (id) => rows.get(id) ?? null,
          save: async () => undefined,
          delete: async () => undefined,
        },
        dormancyById,
      transitionDormancy: (id: string, reason: any) => { if (reason === undefined) dormancyById.delete(id); else dormancyById.set(id, reason); },
        persistRevisions: new Map(),
        subscriptions: new Map(),
        getStatus: () => status,
        isCurrent: () => true,
        touchStatus: () => undefined,
        clearStatus: vi.fn(),
        resolveAuthority,
        activate: async (row) => { activated.push(row.id); status.activated += 1; },
        warn: vi.fn(),
        capped: vi.fn(),
      },
    );

    await vi.waitFor(() => expect(activated).toEqual([bound.id]));
    expect(resolveAuthority.mock.calls.map(([row]) => row.id)).toEqual([
      bound.id,
      cold.id,
    ]);
    releaseCold();
    await recovery;
    expect(activated).toEqual([bound.id, cold.id]);
  });

  it.each([
    ['on-chain id changes', false, (row: any) => ({ ...row, onChainId: '8' })],
    ['name commitment changes', false, (row: any) => ({ ...row, onChainHash: `0x${'bb'.repeat(32)}` })],
    ['admitted intent is removed', true, (row: any) => ({
      ...row,
      subscribed: false,
      coreHosted: false,
    })],
    ['row identity changes', false, (row: any) => ({ ...row, id: `${row.id}-replacement` })],
  ] as const)('does not activate when %s during authority resolution', async (
    _case,
    clearsDormancy,
    mutateRow,
  ) => {
    const contextGraphId = 'binding-mutates-during-recovery';
    const row = {
      id: contextGraphId,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
      onChainId: '7',
      onChainHash: `0x${'aa'.repeat(32)}`,
    };
    const rows = new Map([[contextGraphId, row]]);
    const dormancyById = new Map<string, 'authorityUnavailable'>([
      [contextGraphId, 'authorityUnavailable'],
    ]);
    const status = {
      rehydrationEnabled: true,
      persistedTotal: 1,
      systemExcluded: 0,
      hostedActivated: 0,
      hostedActivatedIds: [],
      activated: 0,
      activationCap: 0,
      capDisabled: true,
      completedAt: 1,
      updatedAt: 1,
    };
    let releaseAuthority!: () => void;
    let enterAuthority!: () => void;
    const authorityGate = new Promise<void>((resolve) => { releaseAuthority = resolve; });
    const authorityEntered = new Promise<void>((resolve) => { enterAuthority = resolve; });
    const activate = vi.fn(async () => undefined);
    const clearStatus = vi.fn((id: string) => { dormancyById.delete(id); });
    const recovery = recoverDeferredContextGraphSubscriptionAuthorities(
      new AbortController().signal,
      {
        store: {
          loadAll: async () => [...rows.values()],
          load: async (id) => rows.get(id) ?? null,
          save: async () => undefined,
          delete: async () => undefined,
        },
        dormancyById,
      transitionDormancy: (id: string, reason: any) => { if (reason === undefined) dormancyById.delete(id); else dormancyById.set(id, reason); },
        persistRevisions: new Map(),
        subscriptions: new Map(),
        getStatus: () => status,
        isCurrent: () => true,
        touchStatus: () => undefined,
        clearStatus,
        resolveAuthority: async () => {
          enterAuthority();
          await authorityGate;
          return {
            outcome: 'allowed' as const,
            source: 'registered-chain' as const,
            reason: 'chain-participant' as const,
            metadataBootstrap: 'eligible' as const,
            onChainId: 7n,
          };
        },
        activate,
        warn: vi.fn(),
        capped: vi.fn(),
      },
    );

    await authorityEntered;
    rows.set(contextGraphId, mutateRow(row));
    releaseAuthority();
    await recovery;

    expect(activate).not.toHaveBeenCalled();
    if (clearsDormancy) {
      expect(clearStatus).toHaveBeenCalledWith(contextGraphId);
      expect(dormancyById.has(contextGraphId)).toBe(false);
    } else {
      expect(clearStatus).not.toHaveBeenCalled();
      expect(dormancyById.get(contextGraphId)).toBe('authorityUnavailable');
    }
    expect(status.activated).toBe(0);
  });

  it('retries a cold persisted binding after startup and restores the subscription', async () => {
    const contextGraphId = 'persisted-cold-binding-retry';
    const chain = new MockChainAdapter();
    const rows = new Map<string, any>([[contextGraphId, {
      id: contextGraphId,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
    }]]);
    const loadAll = vi.fn(async () => [...rows.values()]);
    const load = vi.fn(async (id: string) => rows.get(id) ?? null);
    let attempt = 0;
    let completeColdRetry!: (value: bigint | null) => void;
    const resolveByNameHash = vi.spyOn(chain, 'resolveContextGraphIdByNameHash')
      .mockImplementation((_nameHash, options) => {
        // Other startup policy probes may use the same adapter method without
        // the bounded registration resolver's signal. They are not the cold
        // binding attempts this fixture controls.
        if (!options?.signal) return Promise.resolve(null);
        attempt += 1;
        if (attempt > 1) {
          return new Promise<bigint | null>((resolve) => { completeColdRetry = resolve; });
        }
        // Keep startup deterministic: the first lookup is unavailable without
        // spending the full bootstrap scan deadline. The second lookup remains
        // open long enough to prove the background retry owns that deadline.
        return Promise.reject(new Error('temporary name-hash lookup outage'));
      });
    agent = await DKGAgent.create({
      name: 'PrivateReadColdBindingBackgroundRetry',
      chainAdapter: chain,
      contextGraphSubscriptionStore: {
        loadAll,
        load,
        save: async (row) => { rows.set(row.id, row); },
        delete: async (id) => { rows.delete(id); },
      },
      contextGraphSubscriptionRehydrationEnabled: true,
      // This fixture owns one deliberately pending name-hash lookup. Keep the
      // unrelated VM startup sweep from issuing another lookup and replacing
      // the resolver that represents the authority-recovery attempt.
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
    });
    mockLivePolicy(agent, 0);
    const retry = vi.spyOn(agent, 'retryUnavailableContextGraphSubscriptionAuthorities');
    // The daemon catches up a subscription that comes back unsynced; it learns
    // of every activation, whichever path made it, through this event.
    const activations: unknown[] = [];
    agent.eventBus.on(DKGEvent.CONTEXT_GRAPH_SUBSCRIPTION_ACTIVATED, (data) => activations.push(data));

    await agent.start();
    await vi.waitFor(() => expect(attempt).toBe(2));
    const retrySignal = [...resolveByNameHash.mock.calls]
      .reverse()
      .find(([, options]) => options?.signal)?.[1]?.signal;
    expect(retrySignal?.aborted).toBe(false);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, CHAIN_POLICY_READ_TIMEOUT_MS + 1);
    });
    expect(retrySignal?.aborted).toBe(false);
    completeColdRetry(7n);
    await vi.waitFor(
      () => expect(agent.getSubscribedContextGraphs().has(contextGraphId)).toBe(true),
      // Recovery now remains intentionally hidden until RFC-64 responsibility
      // and the healed chain binding are both durable. Under the integration
      // shard's concurrent node load that boundary can exceed the old 2s UI-
      // style polling window even though the authority retry itself completed.
      { timeout: 20_000 },
    );

    expect(retry).toHaveBeenCalledOnce();
    expect(activations).toEqual([{ contextGraphId }]);
    // Startup scans once; the serialized save also validates wire aliases.
    // Its exact-local hosting read follows the two recovery-owned point reads.
    expect(loadAll).toHaveBeenCalledTimes(2);
    expect(load.mock.calls).toEqual([[contextGraphId], [contextGraphId], [contextGraphId]]);
    expect(resolveByNameHash.mock.calls.find(([, options]) => options?.signal)?.[1]?.signal?.aborted)
      .toBe(false);
    expect(agent.getSubscribedContextGraphs().get(contextGraphId)).toMatchObject({
      subscribed: true,
      onChainId: '7',
    });
    expect(rows.get(contextGraphId)).toMatchObject({
      subscribed: true,
      onChainId: '7',
    });
    expect(rows.get(contextGraphId)?.onChainHash).toBeUndefined();
    expect(agent.readRfc64CatalogRuntimeSelectionV1()).toMatchObject({
      eligibleContextGraphs: [contextGraphId],
      selectedContextGraphs: [contextGraphId],
    });
    expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
      activated: 1,
      dormant: 0,
      dormantIds: [],
      dormantReasons: {
        authorityUnavailable: [],
      },
    });
  }, (2 * CHAIN_POLICY_READ_TIMEOUT_MS) + 24_000);

  it('rehydrates a durable numeric binding without reverse name discovery', async () => {
    const contextGraphId = 'persisted-authoritative-binding-startup';
    const chain = new MockChainAdapter();
    const rows = new Map<string, any>([[contextGraphId, {
      id: contextGraphId,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
      onChainId: '7',
    }]]);
    agent = await DKGAgent.create({
      name: 'PersistedAuthoritativeBindingStartup',
      chainAdapter: chain,
      contextGraphSubscriptionStore: {
        loadAll: async () => [...rows.values()],
        load: async (id) => rows.get(id) ?? null,
        save: async (row) => { rows.set(row.id, row); },
        delete: async (id) => { rows.delete(id); },
      },
      contextGraphSubscriptionRehydrationEnabled: true,
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
    });
    mockLivePolicy(agent, 0);
    const targetNameHash = agent.contextGraphNameCommitment(contextGraphId);
    const reverse = vi.spyOn(chain, 'resolveContextGraphIdByNameHash')
      .mockImplementation(async (nameHash) => {
        if (nameHash === targetNameHash) {
          throw new Error('durable binding must bypass reverse discovery');
        }
        return null;
      });

    await agent.start();

    expect(agent.getSubscribedContextGraphs().get(contextGraphId)).toMatchObject({
      subscribed: true,
      onChainId: '7',
    });
    expect(reverse.mock.calls.some(([nameHash]) => nameHash === targetNameHash)).toBe(false);
    expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
      activated: 1,
      dormant: 0,
    });
  });

  it('promotes a capped durable binding without reverse name discovery', async () => {
    const liveContextGraphId = '00-promotion-live-owner';
    const cappedContextGraphId = 'zz-promotion-bound-target';
    const chain = new MockChainAdapter();
    const rows = new Map<string, any>([
      [liveContextGraphId, {
        id: liveContextGraphId,
        subscribed: true,
        synced: false,
        sharedMemorySynced: false,
        metaSynced: false,
        syncScoped: true,
        onChainId: '7',
      }],
      [cappedContextGraphId, {
        id: cappedContextGraphId,
        subscribed: true,
        synced: true,
        sharedMemorySynced: true,
        metaSynced: true,
        syncScoped: true,
        onChainId: '8',
      }],
    ]);
    agent = await DKGAgent.create({
      name: 'PersistedBoundPromotion',
      chainAdapter: chain,
      contextGraphSubscriptionStore: {
        loadAll: async () => [...rows.values()],
        load: async (id) => rows.get(id) ?? null,
        save: async (row) => { rows.set(row.id, row); },
        delete: async (id) => { rows.delete(id); },
      },
      contextGraphSubscriptionRehydrationEnabled: true,
      maxRehydratedContextGraphSubscriptions: 1,
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
    });
    mockLivePolicy(agent, 0);
    const targetNameHash = agent.contextGraphNameCommitment(cappedContextGraphId);
    const reverse = vi.spyOn(chain, 'resolveContextGraphIdByNameHash')
      .mockImplementation(async (nameHash) => {
        if (nameHash === targetNameHash) {
          throw new Error('capped durable binding must bypass reverse discovery');
        }
        return null;
      });

    await agent.start();
    expect(agent.getSubscribedContextGraphs().get(cappedContextGraphId)).toMatchObject({
      onChainId: '8', onChainHash: targetNameHash,
      subscribed: false, coreHosted: false, synced: false,
      sharedMemorySynced: false, metaSynced: false,
    });
    expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
      dormantReasons: { activationCap: [cappedContextGraphId] },
    });

    agent.setContextGraphSubscription(liveContextGraphId, {
      ...agent.getSubscribedContextGraphs().get(liveContextGraphId)!,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
    });

    await vi.waitFor(
      () => expect(agent!.getSubscribedContextGraphs().get(cappedContextGraphId))
        .toMatchObject({ subscribed: true, onChainId: '8' }),
      { timeout: 10_000, interval: 10 },
    );
    expect(reverse.mock.calls.some(([nameHash]) => nameHash === targetNameHash)).toBe(false);
  }, 15_000);

  it('strictly heals a malformed capped binding before promotion side effects', async () => {
    const liveContextGraphId = '00-promotion-heal-live-owner';
    const targetNameHash = `0x${'a3'.repeat(32)}`;
    const cappedContextGraphId = targetNameHash;
    const chain = new MockChainAdapter();
    const rows = new Map<string, any>([
      [liveContextGraphId, {
        id: liveContextGraphId,
        subscribed: true,
        synced: false,
        sharedMemorySynced: false,
        metaSynced: false,
        syncScoped: true,
        onChainId: '7',
      }],
      [cappedContextGraphId, {
        id: cappedContextGraphId,
        subscribed: true,
        synced: true,
        sharedMemorySynced: true,
        metaSynced: true,
        syncScoped: true,
        onChainId: '042',
        onChainHash: targetNameHash,
      }],
    ]);
    const resolveFinalized = vi.fn(async (nameHash: string) => (
      nameHash === targetNameHash ? 8n : null
    ));
    Object.assign(chain, {
      contextGraphAuthorityIndexRevisionReader: {
        resolveFinalizedContextGraphIdByNameHash: resolveFinalized,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    agent = await DKGAgent.create({
      name: 'PersistedMalformedPromotion',
      chainAdapter: chain,
      contextGraphSubscriptionStore: {
        loadAll: async () => [...rows.values()],
        load: async (id) => rows.get(id) ?? null,
        save: async (row) => { rows.set(row.id, row); },
        delete: async (id) => { rows.delete(id); },
      },
      contextGraphSubscriptionRehydrationEnabled: true,
      maxRehydratedContextGraphSubscriptions: 1,
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
    });
    mockLivePolicy(agent, 0);
    const reverse = vi.spyOn(chain, 'resolveContextGraphIdByNameHash')
      .mockImplementation(async (nameHash) => {
        if (nameHash === targetNameHash) {
          throw new Error('capped repair must stay on the finalized index');
        }
        return null;
      });

    await agent.start();
    expect(agent.getSubscribedContextGraphs().has(cappedContextGraphId)).toBe(false);

    agent.setContextGraphSubscription(liveContextGraphId, {
      ...agent.getSubscribedContextGraphs().get(liveContextGraphId)!,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
    });

    await vi.waitFor(
      () => expect(agent!.getSubscribedContextGraphs().get(cappedContextGraphId))
        .toMatchObject({ subscribed: true, onChainId: '8' }),
      { timeout: 10_000, interval: 10 },
    );
    expect(rows.get(cappedContextGraphId)).toMatchObject({ onChainId: '8' });
    expect(resolveFinalized).toHaveBeenCalledWith(targetNameHash, expect.any(Object));
    expect(reverse.mock.calls.some(([nameHash]) => nameHash === targetNameHash)).toBe(false);
  }, 15_000);

  it.each([
    ['non-canonical', '042'],
    ['zero', '0'],
    ['uint256 overflow', (1n << 256n).toString(10)],
  ] as const)('heals a %s durable binding at startup only through the finalized index', async (
    _case,
    persistedOnChainId,
  ) => {
    const targetNameHash = `0x${'a1'.repeat(32)}`;
    const contextGraphId = targetNameHash;
    const chain = new MockChainAdapter();
    const rows = new Map<string, any>([[contextGraphId, {
      id: contextGraphId,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
      onChainId: persistedOnChainId,
      onChainHash: targetNameHash,
    }]]);
    const resolveFinalized = vi.fn(async () => 7n);
    Object.assign(chain, {
      contextGraphAuthorityIndexRevisionReader: {
        resolveFinalizedContextGraphIdByNameHash: resolveFinalized,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    agent = await DKGAgent.create({
      name: `PersistedInvalidBindingStartup-${_case}`,
      chainAdapter: chain,
      contextGraphSubscriptionStore: {
        loadAll: async () => [...rows.values()],
        load: async (id) => rows.get(id) ?? null,
        save: async (row) => { rows.set(row.id, row); },
        delete: async (id) => { rows.delete(id); },
      },
      contextGraphSubscriptionRehydrationEnabled: true,
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
    });
    mockLivePolicy(agent, 0);
    const reverse = vi.spyOn(chain, 'resolveContextGraphIdByNameHash')
      .mockImplementation(async (nameHash) => {
        if (nameHash === targetNameHash) {
          throw new Error('malformed durable binding must not use legacy reverse discovery');
        }
        return null;
      });

    await agent.start();

    expect(resolveFinalized).toHaveBeenCalledWith(targetNameHash, expect.any(Object));
    expect(reverse.mock.calls.some(([nameHash]) => nameHash === targetNameHash)).toBe(false);
    expect(agent.getSubscribedContextGraphs().get(contextGraphId)).toMatchObject({
      subscribed: true,
      onChainId: '7',
    });
    expect(rows.get(contextGraphId)).toMatchObject({
      subscribed: true,
      onChainId: '7',
    });
    expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
      activated: 1,
      dormant: 0,
      dormantReasons: { authorityUnavailable: [] },
    });
  });

  it.each([
    ['non-canonical', '042'],
    ['zero', '0'],
    ['uint256 overflow', (1n << 256n).toString(10)],
  ] as const)('retries and heals a transient %s durable binding repair', async (
    _case,
    persistedOnChainId,
  ) => {
    const targetNameHash = `0x${'a2'.repeat(32)}`;
    const contextGraphId = targetNameHash;
    const chain = new MockChainAdapter();
    const rows = new Map<string, any>([[contextGraphId, {
      id: contextGraphId,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
      onChainId: persistedOnChainId,
      onChainHash: targetNameHash,
    }]]);
    let targetAttempts = 0;
    const resolveFinalized = vi.fn(async (nameHash: string) => {
      if (nameHash !== targetNameHash) return null;
      targetAttempts += 1;
      if (targetAttempts === 1) throw new Error('transient finalized-index outage');
      return 7n;
    });
    Object.assign(chain, {
      contextGraphAuthorityIndexRevisionReader: {
        resolveFinalizedContextGraphIdByNameHash: resolveFinalized,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    agent = await DKGAgent.create({
      name: `PersistedInvalidBindingRetry-${_case}`,
      chainAdapter: chain,
      contextGraphSubscriptionStore: {
        loadAll: async () => [...rows.values()],
        load: async (id) => rows.get(id) ?? null,
        save: async (row) => { rows.set(row.id, row); },
        delete: async (id) => { rows.delete(id); },
      },
      contextGraphSubscriptionRehydrationEnabled: true,
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
    });
    mockLivePolicy(agent, 0);
    const reverse = vi.spyOn(chain, 'resolveContextGraphIdByNameHash')
      .mockImplementation(async (nameHash) => {
        if (nameHash === targetNameHash) {
          throw new Error('durable repair retry must stay on the finalized index');
        }
        return null;
      });

    await agent.start();
    await vi.waitFor(
      () => expect(agent!.getSubscribedContextGraphs().get(contextGraphId))
        .toMatchObject({ subscribed: true, onChainId: '7' }),
      { timeout: 10_000 },
    );

    expect(targetAttempts).toBeGreaterThanOrEqual(2);
    expect(reverse.mock.calls.some(([nameHash]) => nameHash === targetNameHash)).toBe(false);
    // Both follow the activation a moment later.
    await vi.waitFor(() => {
      expect(rows.get(contextGraphId)).toMatchObject({ onChainId: '7' });
      expect(agent!.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
        activated: 1,
        dormant: 0,
        dormantReasons: { authorityUnavailable: [] },
      });
    }, { timeout: 2_000 });
  }, 15_000);

  it.each([false, true])('retries a transient startup policy failure with inactive legacy rows=%s', async includeInactive => {
    const contextGraphId = 'persisted-authoritative-binding-retry';
    const chain = new MockChainAdapter();
    const rows = new Map<string, any>([[contextGraphId, {
      id: contextGraphId,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
      onChainId: '7',
    }]]);
    const inactiveId = 'inactive-legacy-row';
    if (includeInactive) rows.set(inactiveId, { id: inactiveId, subscribed: false, coreHosted: false, onChainId: '8' });
    agent = await DKGAgent.create({
      name: 'PersistedAuthoritativeBindingRetry',
      chainAdapter: chain,
      contextGraphSubscriptionStore: {
        loadAll: async () => [...rows.values()],
        load: async (id) => rows.get(id) ?? null,
        save: async (row) => { rows.set(row.id, row); },
        delete: async (id) => { rows.delete(id); },
      },
      contextGraphSubscriptionRehydrationEnabled: true,
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
    });
    let targetPolicyAttempts = 0;
    vi.spyOn(agent, 'resolveLiveOnChainAccessPolicyState')
      .mockImplementation(async (onChainId) => {
        if (onChainId !== '7') return { kind: 'available', accessPolicy: 0 };
        targetPolicyAttempts += 1;
        return targetPolicyAttempts === 1
          ? {
              kind: 'unavailable',
              reason: 'chain-access-policy-timeout',
              detail: 'transient startup policy timeout',
            }
          : { kind: 'available', accessPolicy: 0 };
      });
    const targetNameHash = agent.contextGraphNameCommitment(contextGraphId);
    const reverse = vi.spyOn(chain, 'resolveContextGraphIdByNameHash')
      .mockImplementation(async (nameHash) => {
        if (nameHash === targetNameHash) {
          throw new Error('authority retry must retain durable binding');
        }
        return null;
      });

    await agent.start();
    await vi.waitFor(
      () => expect(agent!.getSubscribedContextGraphs().get(contextGraphId))
        .toMatchObject({ subscribed: true, onChainId: '7' }),
      { timeout: 10_000 },
    );

    if (includeInactive) {
      expect(rows.get(inactiveId)).toMatchObject({ subscribed: false, coreHosted: false });
      expect(agent.getSubscribedContextGraphs().get(inactiveId)?.subscribed).not.toBe(true);
    }
    await vi.waitFor(() => expect(agent!.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
      activated: 1,
      dormant: 0,
      dormantReasons: { authorityUnavailable: [] },
    }), { timeout: 2_000 });
    expect(targetPolicyAttempts).toBe(2);
    expect(reverse.mock.calls.some(([nameHash]) => nameHash === targetNameHash)).toBe(false);
  }, 15_000);

  it.each([
    ['answers unavailable', 'decision'],
    // The resolver's own failure is caught at the call site and read as
    // retryable unavailability, never as a denial (#2834).
    ['throws', 'thrown'],
  ] as const)('retries subscription authority that %s again at the exact recurring boundary', async (_label, failure) => {
    const contextGraphId = 'persisted-recurring-authority-retry';
    const rows = new Map<string, any>([[contextGraphId, {
      id: contextGraphId,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
    }]]);
    agent = await DKGAgent.create({
      name: 'PrivateReadRecurringAuthorityRetry',
      chainAdapter: new MockChainAdapter(),
      contextGraphSubscriptionStore: {
        loadAll: async () => [...rows.values()],
        load: async (id) => rows.get(id) ?? null,
        save: async (row) => { rows.set(row.id, row); },
        delete: async (id) => { rows.delete(id); },
      },
      contextGraphSubscriptionRehydrationEnabled: true,
    });
    let authorityAvailable = false;
    const resolveAuthority = vi.spyOn(agent, 'resolveContextGraphSubscriptionBootstrapAuthority')
      .mockImplementation(async (candidateId) => {
      if (candidateId === contextGraphId && !authorityAvailable) {
        if (failure === 'thrown') throw new Error('authority read failed');
        return {
          outcome: 'unavailable',
          source: 'registered-chain',
          reason: 'temporary-authority-outage',
          metadataBootstrap: 'eligible',
        } as const;
      }
      return {
        outcome: 'allowed',
        source: 'registered-chain',
        reason: 'open-context-graph',
        metadataBootstrap: 'eligible',
        onChainId: 7n,
      } as const;
    });
    const targetAttempts = () => resolveAuthority.mock.calls
      .filter(([candidateId]) => candidateId === contextGraphId).length;
    const retry = vi.spyOn(agent, 'retryUnavailableContextGraphSubscriptionAuthorities');
    vi.useFakeTimers();

    await agent.start();
    expect(targetAttempts()).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(targetAttempts()).toBe(2);
    expect(retry).toHaveBeenCalledOnce();
    expect(agent.getSubscribedContextGraphs().get(contextGraphId)?.subscribed).not.toBe(true);
    expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
      dormantReasons: { authorityUnavailable: [contextGraphId] },
    });

    await vi.advanceTimersByTimeAsync(29_999);
    expect(targetAttempts()).toBe(2);
    expect(retry).toHaveBeenCalledOnce();
    authorityAvailable = true;
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(retry).toHaveBeenCalledTimes(2);

    expect(agent.getSubscribedContextGraphs().get(contextGraphId)).toMatchObject({
      subscribed: true,
      onChainId: '7',
    });
    expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
      activated: 1,
      dormant: 0,
      dormantReasons: { authorityUnavailable: [] },
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(retry).toHaveBeenCalledTimes(2);
  });

  it('retains one cold fairness cursor across real recurring-owner passes', async () => {
    const ids = ['a-recurring-cold', 'b-recurring-cold'];
    const rows = new Map<string, any>(ids.map((id) => [id, {
      id,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
    }]));
    agent = await DKGAgent.create({
      name: 'RecurringAuthorityFairCursor',
      chainAdapter: new MockChainAdapter(),
      contextGraphSubscriptionStore: {
        loadAll: async () => [...rows.values()],
        load: async (id) => rows.get(id) ?? null,
        save: async (row) => { rows.set(row.id, row); },
        delete: async (id) => { rows.delete(id); },
      },
      contextGraphSubscriptionRehydrationEnabled: true,
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
    });
    const attempts: string[] = [];
    vi.spyOn(agent, 'resolveContextGraphSubscriptionBootstrapAuthority')
      .mockImplementation(async (contextGraphId) => {
        if (ids.includes(contextGraphId)) attempts.push(contextGraphId);
        return {
          outcome: 'unavailable',
          source: 'registered-chain',
          reason: 'temporary-authority-outage',
          metadataBootstrap: 'eligible',
        } as const;
      });
    const retry = vi.spyOn(agent, 'retryUnavailableContextGraphSubscriptionAuthorities');
    vi.useFakeTimers();

    await agent.start();
    expect(attempts).toEqual(ids);
    attempts.length = 0;

    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toEqual([ids[0]]);
    expect(retry).toHaveBeenCalledOnce();
    const firstCursor = retry.mock.calls[0]?.[1];
    expect(firstCursor).toEqual({ afterContextGraphId: ids[0] });

    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toEqual(ids);
    expect(retry).toHaveBeenCalledTimes(2);
    expect(retry.mock.calls[1]?.[1]).toBe(firstCursor);
    expect(firstCursor).toEqual({ afterContextGraphId: ids[1] });
  });

  it('retires recurring recovery when unavailable authority becomes denied', async () => {
    const contextGraphId = 'persisted-authority-retry-denied';
    const rows = new Map<string, any>([[contextGraphId, {
      id: contextGraphId,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
    }]]);
    agent = await DKGAgent.create({
      name: 'PrivateReadAuthorityRetryDenied',
      chainAdapter: new MockChainAdapter(),
      contextGraphSubscriptionStore: {
        loadAll: async () => [...rows.values()],
        load: async (id) => rows.get(id) ?? null,
        save: async (row) => { rows.set(row.id, row); },
        delete: async (id) => { rows.delete(id); },
      },
      contextGraphSubscriptionRehydrationEnabled: true,
    });
    let attempts = 0;
    const resolveAuthority = vi.spyOn(
      agent,
      'resolveContextGraphSubscriptionBootstrapAuthority',
    ).mockImplementation(async (candidateId) => {
      if (candidateId !== contextGraphId) {
        return {
          outcome: 'unavailable',
          source: 'registered-chain',
          reason: 'unrelated-startup-probe',
          metadataBootstrap: 'eligible',
        } as const;
      }
      attempts += 1;
      return attempts === 1
        ? {
            outcome: 'unavailable',
            source: 'registered-chain',
            reason: 'temporary-authority-outage',
            metadataBootstrap: 'eligible',
          } as const
        : {
            outcome: 'denied',
            source: 'registered-chain',
            reason: 'caller-not-participant',
            metadataBootstrap: 'forbidden',
          } as const;
    });
    const subscribe = vi.spyOn(agent, 'installContextGraphSubscription');
    const persistMembership = vi.spyOn(agent, 'persistLocalNodeMembership');
    vi.useFakeTimers();

    await agent.start();
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(2);
    expect(agent.getSubscribedContextGraphs().has(contextGraphId)).toBe(false);
    expect(subscribe.mock.calls.some(([id]) => id === contextGraphId)).toBe(false);
    expect(persistMembership.mock.calls.some(([id]) => id === contextGraphId)).toBe(false);
    expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
      activated: 0,
      dormant: 1,
      dormantIds: [contextGraphId],
      dormantReasons: {
        authorityUnavailable: [],
        authorityDenied: [contextGraphId],
      },
    });

    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(2);
    expect(resolveAuthority.mock.calls.filter(([id]) => id === contextGraphId)).toHaveLength(2);
  });

  it('asks a row again that rolling activation left unavailable after recovery had gone idle', async () => {
    // One activation slot. The start-up pass reads the first two rows; the
    // other two are left to rolling activation by the cap.
    const recovered = 'a-unavailable-at-start';
    const live = 'b-live';
    const refused = 'c-capped-denied';
    const timedOut = 'd-capped-timed-out';
    const rows = new Map<string, any>([recovered, live, refused, timedOut].map((id) => [id, {
      id,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
    }]));
    agent = await DKGAgent.create({
      name: 'RollingActivationWakesAuthorityRecovery',
      chainAdapter: new MockChainAdapter(),
      contextGraphSubscriptionStore: {
        loadAll: async () => [...rows.values()],
        load: async (id) => rows.get(id) ?? null,
        save: async (row) => { rows.set(row.id, row); },
        delete: async (id) => { rows.delete(id); },
      },
      contextGraphSubscriptionRehydrationEnabled: true,
      maxRehydratedContextGraphSubscriptions: 1,
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
    });
    const allowed = {
      outcome: 'allowed',
      source: 'registered-chain',
      reason: 'open-context-graph',
      metadataBootstrap: 'not-needed',
    } as const;
    const denied = {
      outcome: 'denied',
      source: 'registered-chain',
      reason: 'caller-not-participant',
      metadataBootstrap: 'forbidden',
    } as const;
    const unavailable = (reason: string) => ({
      outcome: 'unavailable',
      source: 'registered-chain',
      reason,
      metadataBootstrap: 'eligible',
    } as const);
    const reads: string[] = [];
    vi.spyOn(agent, 'resolveContextGraphSubscriptionBootstrapAuthority')
      .mockImplementation(async (contextGraphId) => {
        reads.push(contextGraphId);
        const earlier = reads.filter((id) => id === contextGraphId).length - 1;
        if (contextGraphId === live) return allowed;
        if (contextGraphId === recovered) {
          return earlier === 0 ? unavailable('temporary-authority-outage') : denied;
        }
        if (contextGraphId === refused) return denied;
        if (contextGraphId === timedOut) {
          // The chain answers again after the one read that timed out.
          return earlier === 0 ? unavailable('chain-access-policy-timeout') : allowed;
        }
        return unavailable('unrelated-startup-probe');
      });
    vi.useFakeTimers();

    await agent.start();
    expect(reads.filter((id) => rows.has(id))).toEqual([recovered, live]);
    expect(agent.getContextGraphSubscriptionRehydrationStatus()?.dormantReasons).toMatchObject({
      authorityUnavailable: [recovered],
      activationCap: [refused, timedOut],
    });

    // Recovery reads its one row, gets a denial, and has nothing left to ask.
    await vi.advanceTimersByTimeAsync(0);
    expect(agent.getContextGraphSubscriptionRehydrationStatus()?.dormantReasons).toMatchObject({
      authorityUnavailable: [],
      authorityDenied: [recovered],
    });

    // Rolling activation starts half a minute after start: a denial, a pause,
    // then the read that times out.
    await vi.advanceTimersByTimeAsync(30_000 + 10_000);
    expect(reads.filter((id) => id === refused || id === timedOut)).toEqual([refused, timedOut]);
    expect(agent.getContextGraphSubscriptionRehydrationStatus()?.dormantReasons).toMatchObject({
      activationCap: [],
      authorityDenied: [recovered, refused],
      authorityUnavailable: [timedOut],
    });

    // Nothing but recovery asks an unavailable row again, and recovery had
    // stopped. The row starts it: one retry interval after the read that timed
    // out, not at once, and not for the denial five seconds earlier.
    await vi.advanceTimersByTimeAsync(24_000);
    expect(reads.filter((id) => id === timedOut)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reads.filter((id) => id === timedOut).length).toBeGreaterThan(1);
    expect(agent.getSubscribedContextGraphs().get(timedOut)?.subscribed).toBe(true);
    expect(agent.getContextGraphSubscriptionRehydrationStatus()?.dormantReasons).toMatchObject({
      activationCap: [],
      authorityUnavailable: [],
      authorityDenied: [recovered, refused],
    });
  });

  it('begins the report of rolling activation afresh when the same agent is started again', async () => {
    // One activation slot: the first row takes it, the cap leaves the other two.
    const live = 'b-live';
    const capped = ['c-capped-denied', 'd-capped-denied'];
    const rows = new Map<string, any>([live, ...capped].map((id) => [id, {
      id,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
    }]));
    agent = await DKGAgent.create({
      name: 'RollingActivationReportAcrossRestart',
      chainAdapter: new MockChainAdapter(),
      contextGraphSubscriptionStore: {
        loadAll: async () => [...rows.values()],
        load: async (id) => rows.get(id) ?? null,
        save: async (row) => { rows.set(row.id, row); },
        delete: async (id) => { rows.delete(id); },
      },
      contextGraphSubscriptionRehydrationEnabled: true,
      maxRehydratedContextGraphSubscriptions: 1,
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
    });
    const reads: string[] = [];
    vi.spyOn(agent, 'resolveContextGraphSubscriptionBootstrapAuthority')
      .mockImplementation(async (contextGraphId) => {
        reads.push(contextGraphId);
        return contextGraphId === live
          ? { outcome: 'allowed', source: 'registered-chain', reason: 'open-context-graph', metadataBootstrap: 'not-needed' } as const
          : { outcome: 'denied', source: 'registered-chain', reason: 'caller-not-participant', metadataBootstrap: 'forbidden' } as const;
      });
    const warn = vi.spyOn((agent as any).log, 'warn');
    const reports = (): string[] => warn.mock.calls
      .map(([, message]) => String(message))
      .filter((message) => message.startsWith('Left ') && message.includes(' pending persisted '));
    const readsOfCappedRows = (): string[] => reads.filter((id) => capped.includes(id));

    vi.useFakeTimers();
    await agent.start();
    // Rolling activation starts half a minute after start. The stop comes
    // during the pause after its first check, before the pass could report.
    await vi.advanceTimersByTimeAsync(30_000 + 1_000);
    expect(readsOfCappedRows()).toEqual([capped[0]]);
    vi.useRealTimers();
    await agent.stop();
    expect(reports()).toEqual([]);

    reads.length = 0;
    vi.useFakeTimers();
    await agent.start();
    expect(agent.getContextGraphSubscriptionRehydrationStatus()?.dormantReasons).toMatchObject({
      activationCap: capped,
      authorityDenied: [],
    });
    await vi.advanceTimersByTimeAsync(30_000 + 10_000);
    expect(readsOfCappedRows()).toEqual(capped);
    // The row the first run left dormant is counted once, by this run's check.
    expect(reports()).toEqual([
      'Left 2 pending persisted context-graph subscription(s) dormant: ' +
        '2 denied by registered-chain (caller-not-participant). 0 more wait for their check. ' +
        "Inspect 'GET /api/context-graph/subscriptions' for dormant ids.",
    ]);
  });

  for (const scenario of [
    {
      name: 'retires recurring recovery when the chain reports the graph unknown',
      id: 'persisted-authority-retry-unknown',
      reason: 'chain-access-policy-unknown',
      retired: true,
    },
    {
      name: 'keeps retrying when the authority read timed out',
      id: 'persisted-authority-retry-timeout',
      reason: 'chain-access-policy-timeout',
      retired: false,
    },
  ] as const) {
    it(scenario.name, async () => {
      const contextGraphId = scenario.id;
      const rows = new Map<string, any>([[contextGraphId, {
        id: contextGraphId,
        subscribed: true,
        synced: true,
        sharedMemorySynced: true,
        metaSynced: true,
        syncScoped: true,
        onChainId: '95',
      }]]);
      agent = await DKGAgent.create({
        name: `ReadAuthorityRetry-${scenario.reason}`,
        chainAdapter: new MockChainAdapter(),
        contextGraphSubscriptionStore: {
          loadAll: async () => [...rows.values()],
          load: async (id) => rows.get(id) ?? null,
          save: async (row) => { rows.set(row.id, row); },
          delete: async (id) => { rows.delete(id); },
        },
        contextGraphSubscriptionRehydrationEnabled: true,
      });
      let attempts = 0;
      vi.spyOn(
        agent,
        'resolveContextGraphSubscriptionBootstrapAuthority',
      ).mockImplementation(async (candidateId) => {
        if (candidateId === contextGraphId) attempts += 1;
        return {
          outcome: 'unavailable',
          source: 'registered-chain',
          reason: candidateId === contextGraphId ? scenario.reason : 'unrelated-startup-probe',
          metadataBootstrap: 'eligible',
        } as const;
      });
      const subscribe = vi.spyOn(agent, 'installContextGraphSubscription');
      vi.useFakeTimers();

      await agent.start();
      await vi.advanceTimersByTimeAsync(0);
      const afterFirstPass = attempts;
      expect(afterFirstPass).toBeGreaterThanOrEqual(1);
      expect(subscribe.mock.calls.some(([id]) => id === contextGraphId)).toBe(false);

      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(0);

      const status = agent.getContextGraphSubscriptionRehydrationStatus();
      if (scenario.retired) {
        // The row stays durable but leaves the retry set: no more reads.
        expect(attempts).toBe(afterFirstPass);
        expect(rows.has(contextGraphId)).toBe(true);
        expect(status).toMatchObject({
          dormantIds: [contextGraphId],
          dormantReasons: { authorityUnavailable: [], deactivated: [contextGraphId] },
        });
      } else {
        expect(attempts).toBeGreaterThan(afterFirstPass);
        expect(status).toMatchObject({
          dormantReasons: { authorityUnavailable: [contextGraphId], deactivated: [] },
        });
      }
      expect(agent.getSubscribedContextGraphs().get(contextGraphId)).toMatchObject({
        onChainId: '95', onChainHash: agent.contextGraphNameCommitment(contextGraphId),
        subscribed: false, coreHosted: false, synced: false,
        sharedMemorySynced: false, metaSynced: false,
      });
    });
  }

  it('checks a chain-unknown subscription again after restart and activates it once the graph is active', async () => {
    const contextGraphId = 'persisted-authority-unknown-restart';
    // The only state shared by the two processes is this durable store.
    const rows = new Map<string, any>([[contextGraphId, {
      id: contextGraphId,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
      onChainId: '95',
    }]]);
    const contextGraphSubscriptionStore = {
      loadAll: async () => [...rows.values()],
      load: async (id: string) => rows.get(id) ?? null,
      save: async (row: any) => { rows.set(row.id, row); },
      delete: async (id: string) => { rows.delete(id); },
    };
    // The chain's answer for the durable id: unknown (the id does not exist or
    // is not active) until the graph becomes active while the node is down.
    let graphActiveOnChain = false;
    const startProcess = async (name: string) => {
      const node = await DKGAgent.create({
        name,
        chainAdapter: new MockChainAdapter(),
        contextGraphSubscriptionStore,
        contextGraphSubscriptionRehydrationEnabled: true,
        syncReconcilerEnabled: false,
        vmReconcilerEnabled: false,
      });
      agent = node;
      vi.spyOn(node, 'resolveLiveOnChainAccessPolicyState')
        .mockImplementation(async (onChainId) => (
          onChainId === '95' && !graphActiveOnChain
            ? { kind: 'unavailable', reason: 'chain-access-policy-unknown' } as const
            : { kind: 'available', accessPolicy: 0 } as const
        ));
      // Pass-through spy: every decision below comes from the real resolver.
      const lookups = vi.spyOn(node, 'resolveContextGraphSubscriptionBootstrapAuthority');
      const subscribe = vi.spyOn(node, 'installContextGraphSubscription');
      vi.useFakeTimers();
      await node.start();
      return {
        node,
        subscribed: () => subscribe.mock.calls.some(([id]) => id === contextGraphId),
        decisions: () => lookups.mock.calls
          .map(([id], index) => ({ id, result: lookups.mock.settledResults[index] }))
          .filter(({ id }) => id === contextGraphId)
          .map(({ result }) => (result?.type === 'fulfilled' ? result.value : result)),
      };
    };

    const first = await startProcess('AuthorityUnknownBeforeRestart');
    await vi.advanceTimersByTimeAsync(0);
    // Startup leaves the row dormant; the first recovery pass reads it again,
    // gets the same answer, and retires it for this process.
    expect(first.decisions()).toEqual([
      expect.objectContaining({ outcome: 'unavailable', reason: 'chain-access-policy-unknown' }),
      expect.objectContaining({ outcome: 'unavailable', reason: 'chain-access-policy-unknown' }),
    ]);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.decisions()).toHaveLength(2);
    expect(first.subscribed()).toBe(false);
    expect(first.node.getSubscribedContextGraphs().get(contextGraphId)).toMatchObject({
      onChainId: '95', onChainHash: first.node.contextGraphNameCommitment(contextGraphId),
      subscribed: false, coreHosted: false, synced: false,
      sharedMemorySynced: false, metaSynced: false,
    });
    expect(first.node.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
      activated: 0,
      dormantIds: [contextGraphId],
      dormantReasons: { authorityUnavailable: [], deactivated: [contextGraphId] },
    });
    vi.useRealTimers();
    await first.node.stop();
    agent = null;
    expect(rows.get(contextGraphId)).toMatchObject({ subscribed: true, onChainId: '95' });

    graphActiveOnChain = true;
    const second = await startProcess('AuthorityUnknownAfterRestart');
    // Retirement did not outlive the process: startup looks the row up again
    // and activates it from the same durable store.
    expect(second.decisions()).toEqual([
      expect.objectContaining({ outcome: 'allowed', source: 'registered-chain', onChainId: 95n }),
    ]);
    expect(second.subscribed()).toBe(true);
    expect(second.node.getSubscribedContextGraphs().get(contextGraphId)).toMatchObject({
      subscribed: true,
      onChainId: '95',
    });
    expect(second.node.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
      activated: 1,
      dormant: 0,
      dormantIds: [],
      dormantReasons: { authorityUnavailable: [], deactivated: [] },
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(second.decisions()).toHaveLength(1);
    expect(rows.get(contextGraphId)).toMatchObject({ subscribed: true, onChainId: '95' });
  });

  it('does not resurrect a different subscription deleted during authority retry', async () => {
    const coldContextGraphId = 'persisted-cold-target';
    const liveContextGraphId = 'persisted-live-deleted';
    const rows = new Map<string, any>([
      [coldContextGraphId, {
        id: coldContextGraphId,
        subscribed: true,
        synced: true,
        sharedMemorySynced: true,
        metaSynced: true,
        syncScoped: true,
      }],
      [liveContextGraphId, {
        id: liveContextGraphId,
        subscribed: true,
        synced: true,
        sharedMemorySynced: true,
        metaSynced: true,
        syncScoped: true,
      }],
    ]);
    agent = await DKGAgent.create({
      name: 'PrivateReadScopedAuthorityRetryDeleteRace',
      chainAdapter: new MockChainAdapter(),
      contextGraphSubscriptionStore: {
        loadAll: async () => [...rows.values()],
        save: async (row) => { rows.set(row.id, row); },
        delete: async (id) => { rows.delete(id); },
      },
      contextGraphSubscriptionRehydrationEnabled: true,
    });
    let coldAttempts = 0;
    let releaseRetry!: () => void;
    let enteredRetry!: () => void;
    const retryGate = new Promise<void>((resolve) => { releaseRetry = resolve; });
    const retryStarted = new Promise<void>((resolve) => { enteredRetry = resolve; });
    vi.spyOn(agent, 'resolveContextGraphSubscriptionBootstrapAuthority')
      .mockImplementation(async (contextGraphId) => {
        if (contextGraphId === liveContextGraphId) {
          return {
            outcome: 'allowed',
            source: 'registered-chain',
            reason: 'open-context-graph',
            metadataBootstrap: 'not-needed',
          } as const;
        }
        coldAttempts += 1;
        if (coldAttempts === 1) {
          return {
            outcome: 'unavailable',
            source: 'registered-chain',
            reason: 'temporary-authority-outage',
            metadataBootstrap: 'eligible',
          } as const;
        }
        enteredRetry();
        await retryGate;
        return {
          outcome: 'allowed',
          source: 'registered-chain',
          reason: 'open-context-graph',
          metadataBootstrap: 'not-needed',
        } as const;
      });

    await agent.start();
    await retryStarted;
    agent.unsubscribeFromContextGraph(liveContextGraphId);
    await vi.waitFor(() => expect(rows.has(liveContextGraphId)).toBe(false));
    releaseRetry();

    await vi.waitFor(() => {
      expect(agent!.getSubscribedContextGraphs().has(coldContextGraphId)).toBe(true);
    });
    expect(agent.getSubscribedContextGraphs().get(liveContextGraphId)).toMatchObject({
      subscribed: false,
    });
    expect(rows.has(liveContextGraphId)).toBe(false);
  }, 15_000);

  it('keeps the recovered row dormant when binding persistence fails', async () => {
    const contextGraphId = 'persisted-cold-binding-save-failure';
    const row = {
      id: contextGraphId,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
    };
    agent = await DKGAgent.create({
      name: 'PrivateReadScopedAuthorityRetrySaveFailure',
      chainAdapter: new MockChainAdapter(),
      contextGraphSubscriptionStore: {
        loadAll: async () => [row],
        save: async () => { throw new Error('binding store unavailable'); },
        delete: async () => undefined,
      },
      contextGraphSubscriptionRehydrationEnabled: true,
    });
    let attempts = 0;
    vi.spyOn(agent, 'resolveContextGraphSubscriptionBootstrapAuthority').mockImplementation(async () => {
      attempts += 1;
      return attempts === 1
        ? {
          outcome: 'unavailable',
          source: 'registered-chain',
          reason: 'temporary-authority-outage',
          metadataBootstrap: 'eligible',
        } as const
        : {
          outcome: 'allowed',
          source: 'registered-chain',
          reason: 'open-context-graph',
          metadataBootstrap: 'eligible',
          onChainId: 7n,
        } as const;
    });

    await agent.start();
    await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(2));
    await vi.waitFor(() => expect(agent!.getSubscribedContextGraphs().has(contextGraphId))
      .toBe(false));

    expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
      activated: 0,
      dormantIds: [contextGraphId],
      dormantReasons: {
        authorityUnavailable: [contextGraphId],
      },
    });
    expect(agent.readRfc64CatalogRuntimeSelectionV1()).toMatchObject({
      eligibleContextGraphs: [],
      selectedContextGraphs: [],
    });
  }, 15_000);

  it('drains a cancelled authority retry without activating after its save settles', async () => {
    const contextGraphId = 'persisted-cold-binding-stop-during-save';
    const rows = new Map<string, any>([[contextGraphId, {
      id: contextGraphId,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
    }]]);
    let releaseSave!: () => void;
    let enteredSave!: () => void;
    const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
    const saveStarted = new Promise<void>((resolve) => { enteredSave = resolve; });
    agent = await DKGAgent.create({
      name: 'PrivateReadAuthorityRetryShutdownFence',
      chainAdapter: new MockChainAdapter(),
      contextGraphSubscriptionStore: {
        loadAll: async () => [...rows.values()],
        load: async (id) => rows.get(id) ?? null,
        save: async (row) => {
          if (row.id === contextGraphId && row.onChainId === '7') {
            enteredSave();
            await saveGate;
          }
          rows.set(row.id, row);
        },
        delete: async (id) => { rows.delete(id); },
      },
      contextGraphSubscriptionRehydrationEnabled: true,
    });
    let attempts = 0;
    let retrySignal: AbortSignal | undefined;
    vi.spyOn(agent, 'resolveContextGraphSubscriptionBootstrapAuthority')
      .mockImplementation(async (_candidateId, options) => {
        attempts += 1;
        if (attempts === 1) {
          return {
            outcome: 'unavailable',
            source: 'registered-chain',
            reason: 'temporary-authority-outage',
            metadataBootstrap: 'eligible',
          } as const;
        }
        retrySignal = options?.signal;
        return {
          outcome: 'allowed',
          source: 'registered-chain',
          reason: 'open-context-graph',
          metadataBootstrap: 'eligible',
          onChainId: 7n,
        } as const;
      });
    const subscribe = vi.spyOn(agent, 'installContextGraphSubscription');
    const persistMembership = vi.spyOn(agent, 'persistLocalNodeMembership');

    await agent.start();
    await saveStarted;
    const stopping = agent.stop();
    let stopSettled = false;
    const observedStop = stopping.then(() => { stopSettled = true; });
    await vi.waitFor(() => expect(retrySignal?.aborted).toBe(true));
    await Promise.resolve();
    expect(stopSettled).toBe(false);
    releaseSave();
    await observedStop;

    expect(agent.getSubscribedContextGraphs().has(contextGraphId)).toBe(false);
    expect(subscribe.mock.calls.some(([id]) => id === contextGraphId)).toBe(false);
    expect(persistMembership.mock.calls.some(([id]) => id === contextGraphId)).toBe(false);
  }, 15_000);

  it('does not activate the authority-retry target after it is deleted', async () => {
    const contextGraphId = 'persisted-cold-deleted-during-retry';
    const rows = new Map<string, any>([[contextGraphId, {
      id: contextGraphId,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
    }]]);
    agent = await DKGAgent.create({
      name: 'PrivateReadScopedAuthorityRetryTargetDeleteRace',
      chainAdapter: new MockChainAdapter(),
      contextGraphSubscriptionStore: {
        loadAll: async () => [...rows.values()],
        save: async (row) => { rows.set(row.id, row); },
        delete: async (id) => { rows.delete(id); },
      },
      contextGraphSubscriptionRehydrationEnabled: true,
    });
    let attempts = 0;
    let releaseRetry!: () => void;
    let enteredRetry!: () => void;
    const retryGate = new Promise<void>((resolve) => { releaseRetry = resolve; });
    const retryStarted = new Promise<void>((resolve) => { enteredRetry = resolve; });
    vi.spyOn(agent, 'resolveContextGraphSubscriptionBootstrapAuthority').mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) {
        return {
          outcome: 'unavailable',
          source: 'registered-chain',
          reason: 'temporary-authority-outage',
          metadataBootstrap: 'eligible',
        } as const;
      }
      enteredRetry();
      await retryGate;
      return {
        outcome: 'allowed',
        source: 'registered-chain',
        reason: 'open-context-graph',
        metadataBootstrap: 'not-needed',
      } as const;
    });

    await agent.start();
    await retryStarted;
    rows.delete(contextGraphId);
    releaseRetry();

    await vi.waitFor(() => expect(
      agent!.getContextGraphSubscriptionRehydrationStatus(),
    ).toMatchObject({
      activated: 0,
      persistedTotal: 0,
      dormant: 0,
      dormantIds: [],
    }));
    expect(agent.getSubscribedContextGraphs().has(contextGraphId)).toBe(false);
  }, 15_000);

  it('preserves the active row when recovered authority reaches the activation cap', async () => {
    const coldContextGraphId = 'persisted-cold-cap-target';
    const liveContextGraphId = 'persisted-live-cap-owner';
    const rows = [coldContextGraphId, liveContextGraphId].map((id) => ({
      id,
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
    }));
    agent = await DKGAgent.create({
      name: 'PrivateReadScopedAuthorityRetryCap',
      chainAdapter: new MockChainAdapter(),
      contextGraphSubscriptionStore: {
        loadAll: async () => rows,
        save: async () => undefined,
        delete: async () => undefined,
      },
      contextGraphSubscriptionRehydrationEnabled: true,
      maxRehydratedContextGraphSubscriptions: 1,
    });
    let coldAttempts = 0;
    let releaseRetry!: () => void;
    let enteredRetry!: () => void;
    const retryGate = new Promise<void>((resolve) => { releaseRetry = resolve; });
    const retryStarted = new Promise<void>((resolve) => { enteredRetry = resolve; });
    vi.spyOn(agent, 'resolveContextGraphSubscriptionBootstrapAuthority')
      .mockImplementation(async (contextGraphId) => {
        if (contextGraphId === liveContextGraphId) {
          return {
            outcome: 'allowed',
            source: 'registered-chain',
            reason: 'open-context-graph',
            metadataBootstrap: 'not-needed',
          } as const;
        }
        coldAttempts += 1;
        if (coldAttempts === 1) {
          return {
            outcome: 'unavailable',
            source: 'registered-chain',
            reason: 'temporary-authority-outage',
            metadataBootstrap: 'eligible',
          } as const;
        }
        enteredRetry();
        await retryGate;
        return {
          outcome: 'allowed',
          source: 'registered-chain',
          reason: 'open-context-graph',
          metadataBootstrap: 'not-needed',
        } as const;
      });

    const rollingPromotion = vi.spyOn(agent, 'promoteDormantContextGraphSubscriptions');
    const askedFor = vi.spyOn(RollingSubscriptionChecks.prototype, 'prefer');

    await agent.start();
    await retryStarted;
    expect(agent.getSubscribedContextGraphs().has(liveContextGraphId)).toBe(true);
    releaseRetry();

    // The cap has no room for the recovered row, so recovery leaves it to
    // rolling activation instead of activating it. Rolling activation promotes
    // it at once: the live row is already safe and holds no activation slot.
    await vi.waitFor(() => expect(
      agent!.getContextGraphSubscriptionRehydrationStatus(),
    ).toMatchObject({
      activated: 2,
      dormantReasons: {
        activationCap: [],
        authorityUnavailable: [],
      },
    }));
    expect(rollingPromotion).toHaveBeenCalled();
    // The row recovery found allowed goes ahead of rows still waiting unread.
    expect(askedFor).toHaveBeenCalledWith(coldContextGraphId);
    askedFor.mockRestore();
    expect(agent.getSubscribedContextGraphs().has(liveContextGraphId)).toBe(true);
    expect(agent.getSubscribedContextGraphs().has(coldContextGraphId)).toBe(true);
  }, 15_000);
});

describe('Context Graph subscription rehydration startup authority budget (#2815)', () => {
  let agent: DKGAgent | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (agent) await agent.stop().catch(() => undefined);
    agent = null;
  });

  const persistedRow = (id: string, onChainId: string) => ({
    id,
    subscribed: true,
    synced: true,
    sharedMemorySynced: true,
    metaSynced: true,
    syncScoped: true,
    onChainId,
  });
  const storeOf = (rows: Map<string, any>) => ({
    loadAll: async () => [...rows.values()],
    load: async (id: string) => rows.get(id) ?? null,
    save: async (row: any) => { rows.set(row.id, row); },
    delete: async (id: string) => { rows.delete(id); },
  });
  const allowed = (onChainId: string) => ({
    outcome: 'allowed',
    source: 'registered-chain',
    reason: 'open-context-graph',
    metadataBootstrap: 'eligible',
    onChainId: BigInt(onChainId),
  } as const);

  it('finishes starting at the budget and activates the unresolved rows from background recovery', async () => {
    const rows = new Map<string, any>([
      ['a-quick', persistedRow('a-quick', '11')],
      ['b-unanswered', persistedRow('b-unanswered', '12')],
      ['c-unread', persistedRow('c-unread', '13')],
    ]);
    agent = await DKGAgent.create({
      name: 'RehydrationStartupAuthorityBudget',
      chainAdapter: new MockChainAdapter(),
      contextGraphSubscriptionStore: storeOf(rows),
      contextGraphSubscriptionRehydrationEnabled: true,
      contextGraphSubscriptionRehydrationAuthorityBudgetMs: 200,
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
    });
    const startupReads: string[] = [];
    let starting = true;
    vi.spyOn(agent, 'resolveContextGraphSubscriptionBootstrapAuthority')
      .mockImplementation(async (contextGraphId) => {
        if (starting) {
          startupReads.push(contextGraphId);
          // Without the budget this read would hold start() forever.
          if (contextGraphId === 'b-unanswered') return new Promise(() => {});
        }
        return allowed(rows.get(contextGraphId).onChainId);
      });

    await agent.start();
    starting = false;

    // The row after the spent budget is never read during startup.
    expect(startupReads).toEqual(['a-quick', 'b-unanswered']);
    expect(agent.getSubscribedContextGraphs().get('a-quick')).toMatchObject({ subscribed: true });
    for (const [id, onChainId] of [['b-unanswered', '12'], ['c-unread', '13']]) {
      expect(agent.getSubscribedContextGraphs().get(id)).toMatchObject({
        onChainId, onChainHash: agent.contextGraphNameCommitment(id),
        subscribed: false, coreHosted: false, synced: false,
        sharedMemorySynced: false, metaSynced: false,
      });
    }
    expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
      activated: 1,
      dormantReasons: { authorityUnavailable: ['b-unanswered', 'c-unread'] },
    });

    // Background recovery reads both again and activates them only as allowed.
    await vi.waitFor(() => {
      expect(agent!.getSubscribedContextGraphs().get('b-unanswered')).toMatchObject({
        subscribed: true,
        onChainId: '12',
      });
      expect(agent!.getSubscribedContextGraphs().get('c-unread')).toMatchObject({
        subscribed: true,
        onChainId: '13',
      });
      expect(agent!.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
        dormant: 0,
        dormantReasons: { authorityUnavailable: [] },
      });
    }, { timeout: 10_000, interval: 50 });
  }, 20_000);

  it('waits for every row during startup when the budget is 0', async () => {
    const rows = new Map<string, any>([['a-slow', persistedRow('a-slow', '21')]]);
    agent = await DKGAgent.create({
      name: 'RehydrationStartupAuthorityBudgetOff',
      chainAdapter: new MockChainAdapter(),
      contextGraphSubscriptionStore: storeOf(rows),
      contextGraphSubscriptionRehydrationEnabled: true,
      contextGraphSubscriptionRehydrationAuthorityBudgetMs: 0,
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
    });
    vi.spyOn(agent, 'resolveContextGraphSubscriptionBootstrapAuthority')
      .mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return allowed('21');
      });

    await agent.start();

    expect(agent.getSubscribedContextGraphs().get('a-slow')).toMatchObject({
      subscribed: true,
      onChainId: '21',
    });
    expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
      activated: 1,
      dormant: 0,
    });
  }, 20_000);

  it('past the budget, leaves user rows beyond the cap to rolling activation unread', async () => {
    const rows = new Map<string, any>([
      ['a-unanswered', persistedRow('a-unanswered', '41')],
      ['b-room-left', persistedRow('b-room-left', '42')],
      ['c-over-cap', persistedRow('c-over-cap', '43')],
      ['d-over-cap', persistedRow('d-over-cap', '44')],
    ]);
    agent = await DKGAgent.create({
      name: 'RehydrationStartupAuthorityBudgetCap',
      chainAdapter: new MockChainAdapter(),
      contextGraphSubscriptionStore: storeOf(rows),
      contextGraphSubscriptionRehydrationEnabled: true,
      contextGraphSubscriptionRehydrationAuthorityBudgetMs: 100,
      maxRehydratedContextGraphSubscriptions: 2,
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
    });
    const startupReads: string[] = [];
    let starting = true;
    vi.spyOn(agent, 'resolveContextGraphSubscriptionBootstrapAuthority')
      .mockImplementation(async (contextGraphId) => {
        if (starting) {
          startupReads.push(contextGraphId);
          if (contextGraphId === 'a-unanswered') return new Promise(() => {});
        }
        return allowed(rows.get(contextGraphId).onChainId);
      });

    await agent.start();
    starting = false;

    // The cap (2) has room for the unanswered row and one more; the rest wait
    // for rolling activation, as rows beyond the cap always have.
    expect(startupReads).toEqual(['a-unanswered']);
    expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
      dormantReasons: {
        authorityUnavailable: ['a-unanswered', 'b-room-left'],
        activationCap: ['c-over-cap', 'd-over-cap'],
      },
    });
    expect([...(agent as any).contextGraphSubscriptionRehydrationPendingIds].sort())
      .toEqual(['c-over-cap', 'd-over-cap']);
    await vi.waitFor(() => {
      expect(agent!.getSubscribedContextGraphs().get('a-unanswered')).toMatchObject({ subscribed: true });
      expect(agent!.getSubscribedContextGraphs().get('b-room-left')).toMatchObject({ subscribed: true });
    }, { timeout: 10_000, interval: 50 });
  }, 20_000);

  it('hands a row the cap has no room for to rolling activation during recovery', async () => {
    const row = persistedRow('capped-in-recovery', '51');
    const dormancyById = new Map<string, any>([[row.id, 'authorityUnavailable']]);
    const status = {
      rehydrationEnabled: true,
      persistedTotal: 2,
      systemExcluded: 0,
      hostedActivated: 0,
      hostedActivatedIds: [],
      activated: 1,
      activationCap: 1,
      capDisabled: false,
      completedAt: 1,
      updatedAt: 1,
    };
    const capped = vi.fn();
    const subscriptions = new Map([['already-active', { subscribed: true, synced: true, syncMode: 'always-on' }]]);
    const owner = createTestSubscriptionActivations({ subscribedContextGraphs: subscriptions,
      contextGraphSubscriptionDormancyById: dormancyById, contextGraphSubscriptionRehydrationStatus: status,
      contextGraphSubscriptionRehydrationAccountedIds: new Set([row.id, 'already-active']) });
    const install = vi.fn(() => { throw new Error('A capped row must not be installed'); });
    const activate = vi.fn(async () => { await owner.activate(row, {
      install, remove: vi.fn(), rollbackNetworkEffects: vi.fn(), trackSync: vi.fn(), subscribe: vi.fn(),
      persistMembership: vi.fn(), persistBinding: async () => undefined, commit: vi.fn(),
    }, { respectActivationCap: true }); });

    await recoverDeferredContextGraphSubscriptionAuthorities(new AbortController().signal, {
      store: {
        loadAll: async () => [row],
        load: async (id) => (id === row.id ? row : null),
        save: async () => undefined,
        delete: async () => undefined,
      },
      dormancyById,
      transitionDormancy: (id: string, reason: any) => { if (reason === undefined) dormancyById.delete(id); else dormancyById.set(id, reason); },
      persistRevisions: new Map(),
      subscriptions,
      getStatus: () => status,
      isCurrent: () => true,
      touchStatus: () => undefined,
      clearStatus: vi.fn(),
      resolveAuthority: async () => allowed('51'),
      activate,
      warn: vi.fn(),

      capped,
    });

    expect(activate).toHaveBeenCalledTimes(1);
    expect(install).not.toHaveBeenCalled();
    expect(dormancyById.get(row.id)).toBe('activationCap');
    expect(capped).toHaveBeenCalledWith(row.id);
  });

  it('retires a denied row and a chain-unknown row for the process, and keeps asking for the rest', async () => {
    const rows = ['denied', 'timed-out', 'unknown'].map((id, i) => persistedRow(id, String(61 + i)));
    const dormancyById = new Map<string, any>(rows.map((row) => [row.id, 'authorityUnavailable']));
    const unavailable = (reason: string) => ({
      outcome: 'unavailable',
      source: 'registered-chain',
      reason,
      metadataBootstrap: 'forbidden',
      dependency: 'chain',
    } as const);
    const answers: Record<string, any> = {
      denied: {
        outcome: 'denied',
        source: 'registered-chain',
        reason: 'agent-not-in-chain-roster',
        metadataBootstrap: 'forbidden',
      },
      'timed-out': unavailable('chain-access-policy-timeout'),
      unknown: unavailable('chain-access-policy-unknown'),
    };
    let reading = '';
    const touchedAfter: string[] = [];

    await recoverDeferredContextGraphSubscriptionAuthorities(new AbortController().signal, {
      store: {
        loadAll: async () => rows,
        load: async (id) => rows.find((row) => row.id === id) ?? null,
        save: async () => undefined,
        delete: async () => undefined,
      },
      dormancyById,
      transitionDormancy: (id: string, reason: any) => { if (reason === undefined) dormancyById.delete(id); else dormancyById.set(id, reason); },
      persistRevisions: new Map(),
      subscriptions: new Map(),
      getStatus: () => ({
        rehydrationEnabled: true,
        persistedTotal: 3,
        systemExcluded: 0,
        hostedActivated: 0,
        hostedActivatedIds: [],
        activated: 0,
        activationCap: 64,
        capDisabled: false,
        completedAt: 1,
        updatedAt: 1,
      }),
      isCurrent: () => true,
      touchStatus: () => { touchedAfter.push(reading); },
      clearStatus: vi.fn(),
      resolveAuthority: async (row) => {
        reading = row.id;
        return answers[row.id];
      },
      activate: vi.fn(),
      warn: vi.fn(),

      capped: vi.fn(),
    });

    expect(Object.fromEntries(dormancyById)).toEqual({
      denied: 'authorityDenied',
      'timed-out': 'authorityUnavailable',
      unknown: 'deactivated',
    });
    // Only a row whose dormancy changed moves the status timestamp.
    expect(touchedAfter).toEqual(['denied', 'unknown']);
  });

  it('still waits for a join-approved row past the budget and defers the rows after it unread', async () => {
    const rows = new Map<string, any>();
    agent = await DKGAgent.create({
      name: 'RehydrationStartupAuthorityBudgetApproval',
      chainAdapter: new MockChainAdapter(),
      contextGraphSubscriptionStore: storeOf(rows),
      contextGraphSubscriptionRehydrationEnabled: true,
      contextGraphSubscriptionRehydrationAuthorityBudgetMs: 100,
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
    });
    await agent.start();
    rows.set('a-approved', persistedRow('a-approved', '31'));
    rows.set('b-after-budget', persistedRow('b-after-budget', '32'));
    // A durable join approval keeps the restricted pending-metadata bootstrap,
    // which only the synchronous startup path can restore.
    (agent as any).localApprovedAgentByCG.set('a-approved', '0x00000000000000000000000000000000000000aa');
    const reads: string[] = [];
    vi.spyOn(agent, 'resolveContextGraphSubscriptionBootstrapAuthority')
      .mockImplementation(async (contextGraphId) => {
        reads.push(contextGraphId);
        if (contextGraphId === 'a-approved') {
          await new Promise((resolve) => setTimeout(resolve, 300));
          return {
            outcome: 'denied',
            source: 'registered-chain',
            reason: 'not-a-member',
            metadataBootstrap: 'forbidden',
          } as const;
        }
        return allowed('32');
      });

    await agent.rehydrateContextGraphSubscriptions(null);

    expect(reads).toEqual(['a-approved']);
    expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
      dormantReasons: {
        authorityDenied: ['a-approved'],
        authorityUnavailable: ['b-after-budget'],
      },
    });
  }, 20_000);
});
