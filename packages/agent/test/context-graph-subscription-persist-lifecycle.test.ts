import { ContextGraphPersistenceCoordinator } from '../src/context-graph-persistence-coordinator.js';
import { ethers } from 'ethers';
import { createTestSubscriptionActivations } from './_helpers/subscription-activation-owner.js';
import { AgentWorkLifetime } from '../src/agent-work-lifetime.js';
import { describe, expect, it, vi } from 'vitest';
import {
  approvedJoinSubscription, JoinApprovalWithdrawnError, type ApprovedJoinSubscription,
} from '../src/context-graph-subscription-policy.js';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGAgent } from '../src/dkg-agent.js';
import { DKGAgentBase } from '../src/dkg-agent-base.js';
import { PeerSyncSession } from '../src/sync/peer-sync-session.js';
import { GossipSession } from '../src/gossip-session.js';
import { StorageACKRegistrationRuntime } from '../src/p2p/storage-ack-registration-runtime.js';
import { FinalizationRuntime } from '../src/finalization-runtime.js';
import { SelectedSwmBootstrapAdmission } from '../src/sync/selected-swm-bootstrap-admission.js';
import { Rfc64BackgroundWorkDispatcherV1 } from '../src/rfc64/background-work-dispatcher-v1.js';
import { ContextGraphBindingState } from '../src/context-graph-binding-state.js';
import {
  ContextGraphSubscriptionPersistQueueClosedError,
  ContextGraphSubscriptionPersistShutdownTimeoutError,
} from '../src/context-graph-subscription-persist-scheduler.js';
import type {
  ContextGraphMembershipRecord,
  ContextGraphSub,
  ContextGraphSubscriptionRecord,
} from '../src/dkg-agent-types.js';

function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

/** Lets a `stop()` or write that should be blocked show that it is still blocked. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 15));

/** Fails fast with a readable error where a deadlock would otherwise hang to the test timeout. */
async function withinMs<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function sub(overrides: Partial<ContextGraphSub> = {}): ContextGraphSub {
  return {
    name: 'cg',
    syncMode: 'always-on',
    subscribed: true,
    synced: false,
    sharedMemorySynced: false,
    metaSynced: false,
    ...overrides,
  };
}

/**
 * Object.create bypasses DKGAgentBase field initializers, so this carries only
 * what the persistence methods under test touch.
 */
function persistenceAgent(config: Record<string, unknown> = {}): any {
  const agent = Object.create(DKGAgent.prototype) as any;
  Object.assign(agent, {
    config,
    contextGraphBindingState: new ContextGraphBindingState(),
    contextGraphSubscriptionDormancyById: new Map(),
    contextGraphPersistence: new ContextGraphPersistenceCoordinator(id => {
      const row = agent.subscribedContextGraphs.get(id);
      return row?.subscribed === true || row?.coreHosted === true
        || agent.contextGraphSubscriptionRehydrationAccountedIds.has(id);
    }),
    contextGraphSubscriptionRehydrationAccountedIds: new Set<string>(),
    subscribedContextGraphs: new Map<string, ContextGraphSub>(),
    log: { warn: vi.fn(), info: vi.fn() },
    invalidateListContextGraphsCache: vi.fn(),
    recordContextGraphSubscriptionPersistence: vi.fn(),
  });
  agent.contextGraphSubscriptionActivations = createTestSubscriptionActivations(agent);
  return agent;
}

function revisionStateIds(agent: any): string[] {
  return [...agent.contextGraphPersistence.revisionIds()];
}

describe('contextGraphPersistence.enqueueSubscription', () => {
  it('serializes writes to one context graph in order and overlaps different ones', async () => {
    const agent = persistenceAgent();
    const held = gate();
    const order: string[] = [];
    const first = agent.contextGraphPersistence.enqueueSubscription('cg-a', async () => {
      order.push('a1:start');
      await held.promise;
      order.push('a1:end');
    });
    const second = agent.contextGraphPersistence.enqueueSubscription('cg-a', async () => { order.push('a2'); });
    const other = agent.contextGraphPersistence.enqueueSubscription('cg-b', async () => { order.push('b'); });
    await other;
    await flush();
    expect(order).toEqual(['a1:start', 'b']);
    held.open();
    await Promise.all([first, second]);
    expect(order).toEqual(['a1:start', 'b', 'a1:end', 'a2']);
  });

  it('runs every queued write for one context graph instead of coalescing', async () => {
    const agent = persistenceAgent();
    const held = gate();
    const saved: number[] = [];
    const writes = Array.from({ length: 40 }, (_, index) =>
      agent.contextGraphPersistence.enqueueSubscription('cg', async () => {
        if (index === 0) await held.promise;
        saved.push(index);
      }));
    held.open();
    await Promise.all(writes);
    expect(saved).toEqual(Array.from({ length: 40 }, (_, index) => index));
  });

  it('rejects the failing caller but does not stall or poison the next write', async () => {
    const agent = persistenceAgent();
    const boom = new Error('store down');
    const failed = agent.contextGraphPersistence.enqueueSubscription('cg', async () => { throw boom; });
    const next = agent.contextGraphPersistence.enqueueSubscription('cg', async () => undefined);
    await expect(failed).rejects.toBe(boom);
    await expect(next).resolves.toBeUndefined();
    await agent.contextGraphPersistence.enqueueSubscription('cg', async () => undefined);
  });

  it('does not raise an unhandled rejection when a caller drops a failing write', async () => {
    const agent = persistenceAgent();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      void agent.contextGraphPersistence.enqueueSubscription('cg', async () => { throw new Error('dropped'); });
      await flush();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('starts a write after the caller finishes its synchronous section', async () => {
    const agent = persistenceAgent();
    const events: string[] = [];
    const write = agent.contextGraphPersistence.enqueueSubscription('cg', async () => { events.push('write'); });
    events.push('caller-sync-done');
    await write;
    expect(events).toEqual(['caller-sync-done', 'write']);
  });

  it('clears revision bookkeeping once a failed write leaves the context graph idle', async () => {
    const agent = persistenceAgent();
    const revision = agent.contextGraphPersistence.nextRevision('cg');
    agent.contextGraphPersistence.claimRevision('cg', revision);
    expect(revisionStateIds(agent)).toContain('cg');
    await expect(agent.contextGraphPersistence.enqueueSubscription('cg', async () => {
      throw new Error('store down');
    })).rejects.toThrow('store down');
    await flush();
    expect(revisionStateIds(agent)).not.toContain('cg');
  });

  it('keeps revision bookkeeping while a later write is still queued', async () => {
    const agent = persistenceAgent();
    agent.contextGraphPersistence.nextRevision('cg');
    const held = gate();
    const first = agent.contextGraphPersistence.enqueueSubscription('cg', () => held.promise);
    const second = agent.contextGraphPersistence.enqueueSubscription('cg', () => held.promise);
    held.open();
    await first;
    // The first write left the lane busy, so idle cleanup must not run yet.
    expect(agent.contextGraphPersistence.hasRevisionState('cg')).toBe(true);
    await second;
    await flush();
    expect(agent.contextGraphPersistence.hasRevisionState('cg')).toBe(false);
  });

  it('rejects with the closed error after the subscription queue is closed', async () => {
    const agent = persistenceAgent();
    await agent.contextGraphPersistence.closeSubscriptionsAndDrain();
    await expect(agent.contextGraphPersistence.enqueueSubscription('cg', async () => undefined))
      .rejects.toBeInstanceOf(ContextGraphSubscriptionPersistQueueClosedError);
  });
});

describe('persistContextGraphSubscription revision semantics', () => {
  function withStore() {
    const saves: ContextGraphSubscriptionRecord[] = [];
    const held = gate();
    const store = {
      loadAll: async () => [],
      save: vi.fn(async (record: ContextGraphSubscriptionRecord) => {
        await held.promise;
        saves.push(record);
      }),
      delete: vi.fn(async () => undefined),
    };
    const agent = persistenceAgent({ contextGraphSubscriptionStore: store });
    agent.subscribedContextGraphs.set('cg', sub());
    return { agent, saves, held, store };
  }

  it('drops the stale revision: only the newest claimed revision updates rehydration status', async () => {
    const { agent, saves, held } = withStore();
    // Revision 2 is admitted before revision 1 settles, so revision 1 is stale
    // when its own callback claims. Every write still reaches the store.
    const newest = agent.persistContextGraphSubscription('cg', { revision: 2, updateRehydrationStatus: true });
    const stale = agent.persistContextGraphSubscription('cg', { revision: 1, updateRehydrationStatus: true });
    held.open();
    await Promise.all([newest, stale]);
    expect(saves).toHaveLength(2);
    expect(agent.recordContextGraphSubscriptionPersistence).toHaveBeenCalledTimes(1);
  });

  it('a cancel that lands before a write settles drops its callback but not the durable write', async () => {
    const { agent, saves, held } = withStore();
    const revision = agent.contextGraphPersistence.nextRevision('cg');
    const write = agent.persistContextGraphSubscription('cg', { revision, updateRehydrationStatus: true });
    agent.cancelContextGraphSubscriptionPersistRevisions('cg');
    held.open();
    await write;
    expect(saves).toHaveLength(1);
    expect(agent.recordContextGraphSubscriptionPersistence).not.toHaveBeenCalled();
  });

  it('a superseded row is cleared from revision state after its last write and pending revision', async () => {
    const { agent, held } = withStore();
    const revision = agent.contextGraphPersistence.nextRevision('cg');
    const write = agent.persistContextGraphSubscription('cg', { revision, updateRehydrationStatus: true });
    // The node stops caring about the context graph before the write settles.
    agent.subscribedContextGraphs.delete('cg');
    held.open();
    await write;
    await flush();
    expect(revisionStateIds(agent)).not.toContain('cg');
  });

  it('logs and swallows a failed store write so its fire-and-forget callers stay quiet', async () => {
    const { agent, held, store } = withStore();
    store.save.mockImplementationOnce(async () => { throw new Error('disk full'); });
    held.open();
    await expect(agent.persistContextGraphSubscription('cg', { revision: 1 })).resolves.toBeUndefined();
    expect(agent.log.warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('Failed to persist context-graph subscription for "cg": disk full'),
    );
  });
});

describe('persistJoinApprovalStateStrict nesting', () => {
  function joinAgent() {
    const membershipSaves: ContextGraphMembershipRecord[] = [];
    const subscriptionSaves: ContextGraphSubscriptionRecord[] = [];
    const agent = persistenceAgent({
      contextGraphMembershipStore: {
        loadAll: async () => [],
        upsert: async (record: ContextGraphMembershipRecord) => { membershipSaves.push(record); },
        delete: async () => undefined,
      },
      contextGraphSubscriptionStore: {
        loadAll: async () => [],
        load: async () => null,
        save: async (record: ContextGraphSubscriptionRecord) => { subscriptionSaves.push(record); },
        delete: async () => undefined,
      },
    });
    const membership: ContextGraphMembershipRecord = {
      contextGraphId: 'join-cg',
      principalType: 'node',
      principalId: 'peer-1',
      status: 'active',
    } as ContextGraphMembershipRecord;
    return { agent, membership, membershipSaves, subscriptionSaves };
  }

  it('completes a membership write that awaits a subscription write on a different key', async () => {
    const { agent, membership, membershipSaves, subscriptionSaves } = joinAgent();
    await withinMs(
      agent.persistJoinApprovalStateStrict('join-cg', membership, sub({ name: 'join-cg' })),
      2_000,
      'persistJoinApprovalStateStrict',
    );
    expect(membershipSaves).toHaveLength(1);
    expect(subscriptionSaves).toEqual([expect.objectContaining({ id: 'join-cg', subscribed: true })]);
    expect(agent.contextGraphPersistence.membershipStatus()).toMatchObject({ lanes: 0 });
    expect(agent.contextGraphPersistence.subscriptionStatus()).toMatchObject({ lanes: 0 });
  });

  type Chosen = Parameters<typeof approvedJoinSubscription>[2];
  /** The approval of a request the node sent by itself, for the subscription that `read` returns at the time. */
  const approvalFor = (read: Chosen) => approvedJoinSubscription('join-cg', 'automatic', read) as ApprovedJoinSubscription;

  it.each<[string, ReturnType<Chosen>, typeof JoinApprovalWithdrawnError | RegExp]>([
    ['left the graph', undefined, JoinApprovalWithdrawnError],
    ['subscribed it another way', { subscribed: true, syncMode: 'on-demand' }, /changed its sync mode/],
  ])('stores nothing of an approval once the user %s while it waited for its turn', async (_name, choice, refusal) => {
    const { agent, membership, membershipSaves, subscriptionSaves } = joinAgent();
    let live: ReturnType<Chosen> = { subscribed: true, syncMode: 'always-on' };
    const chosen = approvalFor(() => live);
    const held = gate();
    const earlier = agent.contextGraphPersistence.enqueueSubscription('join-cg', () => held.promise);
    const join = agent.persistJoinApprovalStateStrict(
      'join-cg', membership, sub({ name: 'join-cg', syncMode: chosen.syncMode }), chosen.assertKept,
    );
    live = choice;
    held.open();
    await expect(join).rejects.toThrow(refusal);
    await earlier;
    expect(membershipSaves).toEqual([]);
    expect(subscriptionSaves).toEqual([]);
  });

  /** The saved row's hosting counts only under the name that its hash commits to. */
  const HASH = ethers.id('join-cg');
  const hosting = { id: 'join-cg', onChainId: '5', onChainHash: HASH, coreHosted: true };
  const hostOnly = {
    ...hosting, subscribed: false, synced: false, sharedMemorySynced: false, metaSynced: false, syncScoped: false,
  };
  /** An agent whose subscription store holds `saved`, and what an approval of `syncMode` leaves there. */
  async function storedAfterApproval(
    syncMode: 'always-on' | 'on-demand', coreHosted: boolean, saved?: ContextGraphSubscriptionRecord,
    /** Stands in for a user who chooses otherwise while the approval is stored. */
    left = false,
  ) {
    const { agent, membership, membershipSaves } = joinAgent();
    const rows = new Map(saved === undefined ? [] : [[saved.id, saved]]);
    const calls: string[] = [];
    agent.config.contextGraphSubscriptionStore = {
      loadAll: async () => { calls.push('loadAll'); return [...rows.values()]; },
      load: async (id: string) => { calls.push('load'); return rows.get(id) ?? null; },
      save: async (record: ContextGraphSubscriptionRecord) => { calls.push('save'); rows.set(record.id, record); },
      delete: async (id: string) => { calls.push('delete'); rows.delete(id); },
    };
    const approved = sub({ onChainId: '5', onChainHash: HASH, syncMode, ...(coreHosted ? { coreHosted } : {}) });
    const written: unknown[] = [];
    const chosen = approvalFor(() => {
      if (!left || !calls.includes('save')) return { subscribed: true, syncMode };
      written.push(rows.get('join-cg'));
      return undefined;
    });
    const persisted = agent.persistJoinApprovalStateStrict('join-cg', membership, approved, chosen.assertKept);
    if (left) await expect(persisted).rejects.toThrow(JoinApprovalWithdrawnError);
    else await persisted;
    expect(membershipSaves).toHaveLength(1);
    return { calls, written, row: rows.get('join-cg') };
  }

  it('stores an always-on approval as a member, and keeps the hosting that only the saved row knows of', async () => {
    const member = { ...hosting, subscribed: true, syncScoped: true };
    const fresh = await storedAfterApproval('always-on', false);
    expect(fresh.row).toMatchObject({ ...member, coreHosted: undefined });
    expect((await storedAfterApproval('always-on', false, hostOnly)).row).toMatchObject(member);
  });

  it('leaves the subscription store alone for an on-demand approval, also a saved hosting', async () => {
    expect(await storedAfterApproval('on-demand', false)).toEqual({ calls: [], written: [], row: undefined });
    expect(await storedAfterApproval('on-demand', false, hostOnly)).toEqual({ calls: [], written: [], row: hostOnly });
  });

  it('stores an on-demand approval on a Core that hosts the graph as the hosting alone', async () => {
    expect((await storedAfterApproval('on-demand', true)).row).toEqual(expect.objectContaining(hostOnly));
  });

  it.each([
    ['nothing', undefined], ['the row from before', { ...hostOnly, lastReconciledOrdinal: 3 }],
  ])('takes that hosting row back when the user left meanwhile, and leaves %s', async (_name, saved) => {
    const { written, row } = await storedAfterApproval('on-demand', true, saved, true);
    expect(written).toEqual([expect.objectContaining(hostOnly)]);
    expect(row).toEqual(saved);
  });

  it('keeps a later subscription write behind the complete join transaction', async () => {
    const { agent, membership, subscriptionSaves } = joinAgent();
    const held = gate();
    const entered = gate();
    const save = agent.config.contextGraphMembershipStore.upsert;
    agent.config.contextGraphMembershipStore.upsert = async (record: ContextGraphMembershipRecord) => {
      entered.open();
      await held.promise;
      await save(record);
    };
    const join = agent.persistJoinApprovalStateStrict('join-cg', membership, sub({ name: 'join-cg' }));
    await entered.promise;
    const later = vi.fn(async () => {
      expect(subscriptionSaves).toHaveLength(1);
    });
    const write = agent.contextGraphPersistence.enqueueSubscription('join-cg', later);
    await flush();
    expect(later).not.toHaveBeenCalled();
    held.open();
    await withinMs(Promise.all([join, write]), 2_000, 'subscription behind join approval');
    expect(later).toHaveBeenCalledOnce();
  });

  it('holds same-graph writes behind an approval while another graph progresses', async () => {
    const { agent, membership, membershipSaves, subscriptionSaves } = joinAgent();
    const held = gate();
    const entered = gate();
    const upsert = agent.config.contextGraphMembershipStore.upsert;
    agent.config.contextGraphMembershipStore.upsert = async (record: ContextGraphMembershipRecord) => {
      if (record.contextGraphId === 'join-cg') { entered.open(); await held.promise; }
      await upsert(record);
    };
    const join = agent.persistJoinApprovalStateStrict('join-cg', membership, sub());
    await entered.promise;
    const later = vi.fn(async () => {});
    const sameGraph = agent.contextGraphPersistence.enqueueSubscription('join-cg', later);
    await agent.persistJoinApprovalStateStrict('other-cg', { ...membership, contextGraphId: 'other-cg' }, sub());
    expect(later).not.toHaveBeenCalled();
    expect(membershipSaves).toHaveLength(1);
    expect(subscriptionSaves).toEqual([expect.objectContaining({ id: 'other-cg' })]);
    held.open();
    await Promise.all([join, sameGraph]);
    expect(later).toHaveBeenCalledOnce();
    expect(membershipSaves).toHaveLength(2);
    expect(subscriptionSaves.map(row => row.id)).toEqual(['other-cg', 'join-cg']);
  });

  it('compensates a failed approval before a queued removal of that same member', async () => {
    const { agent, membership } = joinAgent();
    const held = gate(), entered = gate();
    const order: string[] = [];
    let present = true;
    const store = agent.config.contextGraphMembershipStore;
    const prior = { ...membership, displayName: 'prior member', role: 'reader' };
    const writes: ContextGraphMembershipRecord[] = [];
    store.loadAll = async () => [prior];
    store.upsert = async (row: ContextGraphMembershipRecord) => {
      writes.push({ ...row });
      order.push('upsert');
      present = true;
    };
    store.delete = async () => { order.push('remove'); present = false; };
    agent.scheduleRfc64CatalogResponsibilityReconciliationV1 = vi.fn();
    agent.config.contextGraphSubscriptionStore.save = async () => {
      entered.open();
      await held.promise;
      throw new Error('subscription failed');
    };
    const join = agent.persistJoinApprovalStateStrict('join-cg', membership, sub());
    await entered.promise;
    agent.deleteContextGraphMember('join-cg', 'node', 'peer-1');
    await flush();
    expect(order).toEqual(['upsert']);
    held.open();
    await expect(join).rejects.toThrow(/subscription failed/);
    await agent.contextGraphPersistence.closeMembershipAndDrain();
    expect(order).toEqual(['upsert', 'upsert', 'remove']);
    expect(writes).toHaveLength(2);
    expect(writes[0]).toMatchObject(membership);
    expect(writes[0]?.displayName).not.toBe(prior.displayName);
    expect(writes[1]).toMatchObject(prior);
    expect(present).toBe(false);
  });

  it('does not coalesce a waiting approval into a background update for the same peer', async () => {
    const { agent, membership, membershipSaves, subscriptionSaves } = joinAgent();
    const held = gate(), entered = gate();
    const blocker = agent.contextGraphPersistence.enqueueMembership({ contextGraphId: 'join-cg', principalType: 'node', principalId: 'peer-1' }, async () => {
      entered.open();
      await held.promise;
    }, { strict: true });
    await entered.promise;
    const join = agent.persistJoinApprovalStateStrict('join-cg', membership, sub());
    const update = agent.upsertContextGraphMember(membership, { reconcile: false });
    await flush();
    expect(membershipSaves).toHaveLength(0);
    const counts: number[] = [];
    const store = agent.config.contextGraphMembershipStore;
    const save = store.upsert;
    store.upsert = async (record: ContextGraphMembershipRecord) => {
      counts.push(subscriptionSaves.length);
      await save(record);
    };
    held.open();
    await Promise.all([blocker, join, update]);
    expect(counts).toEqual([0, 1]);
    expect(membershipSaves).toHaveLength(2);
    expect(subscriptionSaves).toHaveLength(1);
  });

  it('queues the nested subscription write behind an earlier subscription write for that graph', async () => {
    const { agent, membership, subscriptionSaves } = joinAgent();
    const held = gate();
    const order: string[] = [];
    const earlier = agent.contextGraphPersistence.enqueueSubscription('join-cg', async () => {
      order.push('earlier:start');
      await held.promise;
      order.push('earlier:end');
    });
    const join = agent.persistJoinApprovalStateStrict('join-cg', membership, sub({ name: 'join-cg' }));
    await flush();
    expect(subscriptionSaves).toHaveLength(0);
    held.open();
    await withinMs(Promise.all([earlier, join]), 2_000, 'join approval behind an earlier write');
    expect(order).toEqual(['earlier:start', 'earlier:end']);
    expect(subscriptionSaves).toHaveLength(1);
  });
});

function shutdownAgent(overrides: Record<string, unknown> = {}): any {
  const agent = Object.create(DKGAgent.prototype) as any;
  agent.chain = new MockChainAdapter();
  agent.workLifetime = new AgentWorkLifetime();
  agent.peerSyncSession = PeerSyncSession.stopped();
  agent.gossipSession = new GossipSession();
  agent.lastSyncDisconnectedAt = new Map();
  agent.selectedSwmBootstrapAdmission = new SelectedSwmBootstrapAdmission();
  agent.rfc64BackgroundWorkDispatcherV1 = new Rfc64BackgroundWorkDispatcherV1();
  agent.storageACKRegistrationRuntime = new StorageACKRegistrationRuntime();
  const stopNode = vi.fn(async () => {});
  const closeStore = vi.fn(async () => {});
  Object.assign(agent, {
    started: true,
    config: { coreChainCacheNetworks: [] },
    chainPoller: null,
    contextGraphPersistence: new ContextGraphPersistenceCoordinator(id => {
      const row = agent.subscribedContextGraphs.get(id);
      return row?.subscribed === true || row?.coreHosted === true
        || agent.contextGraphSubscriptionRehydrationAccountedIds.has(id);
    }),
    contextGraphSubscriptionRehydrationAccountedIds: new Set<string>(),
    subscribedContextGraphs: new Map<string, ContextGraphSub>(),
    coreHostRecordingsClosed: false,
    drainCoreHostRecordings: vi.fn(async () => {}),
    messenger: { stopOutboxDrain: vi.fn(async () => {}) },
    clearStorageACKRegistrationRetry: vi.fn(),
    storageACKRegistrationRetryInFlight: false,
    inFlightSubstrateFanOutCount: () => 0,
    router: { closePooling: vi.fn(async () => {}) },
    node: { libp2p: { getPeers: () => [] }, stop: stopNode },
    chain: { chainId: 'none' },
    finalizationRuntime: new FinalizationRuntime(),
    store: { close: closeStore },
    log: { warn: vi.fn() },
    ...overrides,
  });
  return agent;
}

describe('DKGAgent.stop() subscription persistence drain', () => {
  it('waits for an in-flight subscription write before network and store teardown', async () => {
    const agent = shutdownAgent();
    const held = gate();
    let written = false;
    const write = agent.contextGraphPersistence.enqueueSubscription('cg', async () => {
      await held.promise;
      written = true;
    });

    const stopping = agent.stop();
    await flush();
    expect(agent.node.stop).not.toHaveBeenCalled();
    expect(agent.store.close).not.toHaveBeenCalled();

    held.open();
    await Promise.all([write, stopping]);
    expect(written).toBe(true);
    expect(agent.node.stop).toHaveBeenCalledOnce();
    expect(agent.store.close).toHaveBeenCalledOnce();
    expect(agent.contextGraphPersistence.subscriptionStatus()).toEqual({
      closed: true, lanes: 0, active: 0, pending: 0,
    });
  });

  it('drains writes that were admitted but had not started when stop() was called', async () => {
    const agent = shutdownAgent();
    const held = gate();
    const saved: string[] = [];
    const active = agent.contextGraphPersistence.enqueueSubscription('cg', async () => {
      await held.promise;
      saved.push('active');
    });
    const queued = agent.contextGraphPersistence.enqueueSubscription('cg', async () => { saved.push('queued'); });

    const stopping = agent.stop();
    await flush();
    expect(agent.node.stop).not.toHaveBeenCalled();
    held.open();
    await Promise.all([active, queued, stopping]);
    expect(saved).toEqual(['active', 'queued']);
  });

  it('rejects a subscription write enqueued after stop() closed admission', async () => {
    const agent = shutdownAgent();
    await agent.stop();
    await expect(agent.contextGraphPersistence.enqueueSubscription('late', async () => undefined))
      .rejects.toBeInstanceOf(ContextGraphSubscriptionPersistQueueClosedError);
  });

  it('lets a queued membership write finish its nested subscription write during stop()', async () => {
    const agent = shutdownAgent();
    const heldMembership = gate();
    const saved: string[] = [];
    // A membership write is active and a second, join-approval-shaped one is
    // queued behind it, not yet running, when stop() is called.
    const activeMembership = agent.contextGraphPersistence.enqueueMembership(
      { contextGraphId: 'join-cg', principalType: 'node', principalId: 'peer' },
      () => heldMembership.promise,
      { strict: true },
    );
    const queuedJoin = agent.contextGraphPersistence.enqueueMembership(
      { contextGraphId: 'join-cg', principalType: 'node', principalId: 'peer' },
      () => agent.contextGraphPersistence.enqueueSubscription('join-cg', async () => { saved.push('subscription'); }),
      { strict: true },
    );

    const stopping = agent.stop();
    await flush();
    expect(agent.node.stop).not.toHaveBeenCalled();
    heldMembership.open();
    await withinMs(Promise.all([activeMembership, queuedJoin, stopping]), 2_000, 'stop() with a queued nested join write');
    expect(saved).toEqual(['subscription']);
    expect(agent.node.stop).toHaveBeenCalledOnce();
  });

  it('admits the cursor write of a sync run that stop() is still waiting for', async () => {
    const agent = shutdownAgent();
    const runGate = gate();
    const saved: string[] = [];
    let runOutcome: unknown = 'pending';
    // A graph-scoped physical run that is in flight when stop() begins persists
    // its cursor through the subscription queue after stop() has started.
    const run = (async () => {
      await runGate.promise;
      await agent.contextGraphPersistence.enqueueSubscription('cg', async () => { saved.push('cursor'); });
    })().then(() => { runOutcome = 'written'; }, (error: unknown) => { runOutcome = error; });
    agent.workLifetime.track(run);

    const stopping = agent.stop();
    await flush();
    expect(agent.node.stop).not.toHaveBeenCalled();
    runGate.open();
    await stopping;

    expect(runOutcome).toBe('written');
    expect(saved).toEqual(['cursor']);
    expect(agent.node.stop).toHaveBeenCalledOnce();
    expect(agent.contextGraphPersistence.subscriptionStatus().closed).toBe(true);
  });

  it('quarantines start and store teardown when subscription persistence does not drain in time', async () => {
    const originalTimeout = DKGAgentBase.CONTEXT_GRAPH_SUBSCRIPTION_PERSIST_SHUTDOWN_TIMEOUT_MS;
    Object.defineProperty(DKGAgentBase, 'CONTEXT_GRAPH_SUBSCRIPTION_PERSIST_SHUTDOWN_TIMEOUT_MS', {
      configurable: true,
      value: 1,
    });
    const agent = shutdownAgent();
    const held = gate();
    const stuck = agent.contextGraphPersistence.enqueueSubscription('stuck', () => held.promise);

    try {
      const timeout = await agent.stop().catch((error: unknown) => error);
      expect(timeout).toBeInstanceOf(ContextGraphSubscriptionPersistShutdownTimeoutError);
      expect(timeout).toMatchObject({ code: 'CG_SUBSCRIPTION_PERSIST_SHUTDOWN_TIMEOUT' });
      expect(agent.node.stop).not.toHaveBeenCalled();
      expect(agent.store.close).not.toHaveBeenCalled();
      expect(agent.log.warn).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('context-graph subscription persistence did not drain'),
      );
      await expect(agent.start()).rejects.toBeInstanceOf(ContextGraphSubscriptionPersistShutdownTimeoutError);

      held.open();
      await stuck;
      // The flag clears only through a successful stop() retry, not by the write settling.
      await expect(agent.start()).rejects.toBeInstanceOf(ContextGraphSubscriptionPersistShutdownTimeoutError);
      await expect(agent.stop()).resolves.toBeUndefined();
      expect(agent.node.stop).toHaveBeenCalledOnce();
      expect(agent.store.close).toHaveBeenCalledOnce();
      expect(agent.started).toBe(false);
    } finally {
      held.open();
      Object.defineProperty(DKGAgentBase, 'CONTEXT_GRAPH_SUBSCRIPTION_PERSIST_SHUTDOWN_TIMEOUT_MS', {
        configurable: true,
        value: originalTimeout,
      });
    }
  });

  it('lets a core-host recording persist its host row through the queue while stop() drains it', async () => {
    const saved: string[] = [];
    const seenAtDrain: Array<{ fenced: boolean; subscriptionClosed: boolean }> = [];
    const agent: any = shutdownAgent({
      drainCoreHostRecordings: vi.fn(async () => {
        seenAtDrain.push({
          fenced: agent.coreHostRecordingsClosed,
          subscriptionClosed: agent.contextGraphPersistence.subscriptionStatus().closed,
        });
        // The strict persist of a recording that was paused when stop() began.
        await agent.contextGraphPersistence.enqueueSubscription('hosted', async () => { saved.push('host-row'); });
      }),
    });

    await agent.stop();

    expect(seenAtDrain).toEqual([{ fenced: true, subscriptionClosed: false }]);
    expect(saved).toEqual(['host-row']);
    expect(agent.contextGraphPersistence.subscriptionStatus().closed).toBe(true);
    expect(agent.node.stop).toHaveBeenCalledOnce();
  });

  it('lets an in-flight promotion audit write through the queue before admission closes', async () => {
    const auditGate = gate();
    const saved: string[] = [];
    const agent: any = shutdownAgent();
    agent.vmPromotionAuditInFlight = (async () => {
      await auditGate.promise;
      await agent.contextGraphPersistence.enqueueSubscription('audited', async () => { saved.push('audit-row'); });
    })();

    const stopping = agent.stop();
    await flush();
    expect(agent.node.stop).not.toHaveBeenCalled();
    expect(agent.contextGraphPersistence.subscriptionStatus().closed).toBe(false);
    auditGate.open();
    await stopping;

    expect(saved).toEqual(['audit-row']);
    expect(agent.contextGraphPersistence.subscriptionStatus().closed).toBe(true);
  });
});

describe('DKGAgent restart', () => {
  async function createAgent(store: Record<string, unknown>) {
    return DKGAgent.create({
      name: 'SubscriptionPersistRestart',
      listenHost: '127.0.0.1',
      chainAdapter: new MockChainAdapter(),
      rfc64CatalogActivation: { enabled: false },
      contextGraphSubscriptionStore: store as any,
    });
  }

  it('constructs the subscription scheduler with the agent, open, so stop() and start() need no guard', async () => {
    const agent = await createAgent({
      loadAll: async () => [],
      save: async () => undefined,
      delete: async () => undefined,
    });
    expect((agent as any).contextGraphPersistence).toBeInstanceOf(ContextGraphPersistenceCoordinator);
    expect((agent as any).contextGraphPersistence.subscriptionStatus()).toEqual({
      closed: false, lanes: 0, active: 0, pending: 0,
    });
  });

  it('closes subscription admission on stop() and reopens it on the same-object restart', async () => {
    const saved = new Map<string, ContextGraphSubscriptionRecord>();
    const agent = await createAgent({
      loadAll: async () => [...saved.values()],
      save: async (record: ContextGraphSubscriptionRecord) => { saved.set(record.id, { ...record }); },
      delete: async (id: string) => { saved.delete(id); },
    });
    try {
      await agent.start();
      expect((agent as any).contextGraphPersistence.subscriptionStatus().closed).toBe(false);
      await agent.stop();
      expect((agent as any).contextGraphPersistence.subscriptionStatus()).toEqual({
        closed: true, lanes: 0, active: 0, pending: 0,
      });

      await agent.start();
      expect((agent as any).contextGraphPersistence.subscriptionStatus().closed).toBe(false);
      const before = saved.size;
      agent.setContextGraphSubscription('restart-cg', {
        name: 'restart-cg',
        subscribed: true,
        synced: false,
        sharedMemorySynced: false,
        metaSynced: false,
      });
      await vi.waitFor(() => expect(saved.size).toBe(before + 1));
      expect(saved.get('restart-cg')).toMatchObject({ id: 'restart-cg', subscribed: true });
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('starts without error when subscription writes were already in flight before the first start()', async () => {
    const held = gate();
    const saved = new Map<string, ContextGraphSubscriptionRecord>();
    const agent = await createAgent({
      loadAll: async () => [...saved.values()],
      save: async (record: ContextGraphSubscriptionRecord) => {
        if (record.id === 'pre-start-cg') await held.promise;
        saved.set(record.id, { ...record });
      },
      delete: async (id: string) => { saved.delete(id); },
    });
    try {
      (agent as any).subscribedContextGraphs.set('pre-start-cg', sub({ name: 'pre-start-cg' }));
      const pending = agent.persistContextGraphSubscription('pre-start-cg', { revision: 1 });
      await flush();
      expect((agent as any).contextGraphPersistence.hasSubscriptionLane('pre-start-cg')).toBe(true);
      // reopen() refuses while a lane exists, so start() must not call it on a
      // scheduler that was never closed.
      await withinMs(agent.start(), 20_000, 'start() with a write in flight');
      expect((agent as any).contextGraphPersistence.subscriptionStatus().closed).toBe(false);
      held.open();
      await pending;
      expect(saved.get('pre-start-cg')).toMatchObject({ id: 'pre-start-cg', subscribed: true });
    } finally {
      held.open();
      await agent.stop().catch(() => {});
    }
  }, 30_000);
});

describe('DKGAgent.stop() core-host recording drain (real agent)', () => {
  const ON_CHAIN_ID = '48';
  const HOSTED_NAMESPACE = 'hosted-cg';

  /**
   * A started agent whose recording of `ON_CHAIN_ID` pauses in the access-policy
   * read (`reached` opens once it is there, `policy.open()` lets it answer
   * public), which is before its strict subscription-store persist.
   */
  async function pausedRecording() {
    const saved = new Map<string, ContextGraphSubscriptionRecord>();
    const chain = new MockChainAdapter() as MockChainAdapter & {
      getContextGraphAccessPolicy?: (id: bigint) => Promise<number>;
    };
    const agent = await DKGAgent.create({
      name: 'CoreHostRecordingDrain',
      listenHost: '127.0.0.1',
      chainAdapter: chain,
      rfc64CatalogActivation: { enabled: false },
      contextGraphSubscriptionStore: {
        loadAll: async () => [...saved.values()],
        save: async (record: ContextGraphSubscriptionRecord) => { saved.set(record.id, { ...record }); },
        delete: async (id: string) => { saved.delete(id); },
      } as any,
    });
    const policy = gate();
    const reached = gate();
    chain.getContextGraphAccessPolicy = async () => {
      reached.open();
      await policy.promise;
      return 0;
    };
    (chain as { isContextGraphActiveOnChain?: unknown }).isContextGraphActiveOnChain = undefined;
    await agent.start();
    const internals = agent as any;
    const recording: Promise<string> = internals.awaitTrackedCoreHostRecording(
      internals.recordCoreHostedPublicCg(ON_CHAIN_ID, HOSTED_NAMESPACE, { durable: true, nudge: false }),
    );
    await withinMs(reached.promise, 5_000, 'the recording reaching its policy read');
    return { agent, internals, saved, policy, recording };
  }

  it('finishes a tracked recording paused before its strict persist: the durable host row exists when stop() returns', async () => {
    const { agent, internals, saved, policy, recording } = await pausedRecording();
    try {
      const stopping = agent.stop();
      await vi.waitFor(() => expect(internals.coreHostRecordingsClosed).toBe(true));
      await flush();
      policy.open();
      await withinMs(stopping, 20_000, 'stop()');

      expect(await recording).toBe('recorded');
      expect(saved.get(HOSTED_NAMESPACE)).toMatchObject({
        id: HOSTED_NAMESPACE,
        coreHosted: true,
        onChainId: ON_CHAIN_ID,
      });
      expect(internals.contextGraphPersistence.subscriptionStatus()).toEqual({
        closed: true, lanes: 0, active: 0, pending: 0,
      });
    } finally {
      policy.open();
      await agent.stop().catch(() => {});
    }
  }, 40_000);

  it('fences new recordings while draining, and keeps subscription admission open for the tracked one', async () => {
    const { agent, internals, saved, policy, recording } = await pausedRecording();
    try {
      const stopping = agent.stop();
      await vi.waitFor(() => expect(internals.coreHostRecordingsClosed).toBe(true));
      await flush();

      // stop() is parked on the tracked recording, which still owes a write.
      expect(internals.coreHostRecordings.size).toBe(1);
      expect(internals.contextGraphPersistence.subscriptionStatus().closed).toBe(false);
      await expect(internals.recordCoreHostedPublicCg('49', 'refused-cg', { durable: true, nudge: false }))
        .resolves.toBe('closed');
      expect(internals.coreHostRecordings.size).toBe(1);

      policy.open();
      await withinMs(stopping, 20_000, 'stop()');
      await recording;
      expect(saved.has('refused-cg')).toBe(false);
      expect(saved.has(HOSTED_NAMESPACE)).toBe(true);
    } finally {
      policy.open();
      await agent.stop().catch(() => {});
    }
  }, 40_000);

  it('abandons a recording that never finishes after the bounded drain, and still closes subscription admission', async () => {
    const originalTimeout = DKGAgentBase.CORE_HOST_RECORDING_DRAIN_TIMEOUT_MS;
    Object.defineProperty(DKGAgentBase, 'CORE_HOST_RECORDING_DRAIN_TIMEOUT_MS', {
      configurable: true,
      value: 20,
    });
    let paused: Awaited<ReturnType<typeof pausedRecording>> | undefined;
    try {
      paused = await pausedRecording();
      const { agent, internals, saved, policy, recording } = paused;
      await withinMs(agent.stop(), 20_000, 'stop() with a recording that never finishes');
      expect(internals.contextGraphPersistence.subscriptionStatus()).toEqual({
        closed: true, lanes: 0, active: 0, pending: 0,
      });

      // The abandoned recording resumes into a newer generation and writes nothing.
      policy.open();
      expect(await recording).toBe('closed');
      expect(saved.has(HOSTED_NAMESPACE)).toBe(false);
    } finally {
      paused?.policy.open();
      // Restored even when the setup above threw: the static is shared by the whole file.
      Object.defineProperty(DKGAgentBase, 'CORE_HOST_RECORDING_DRAIN_TIMEOUT_MS', {
        configurable: true,
        value: originalTimeout,
      });
      await paused?.agent.stop().catch(() => {});
    }
  }, 40_000);
});
