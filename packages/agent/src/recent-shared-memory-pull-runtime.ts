// SPDX-License-Identifier: Apache-2.0

/**
 * Runs the safety-net pull of recently active public graphs on an Edge
 * (#3251); see `sync/recent-shared-memory-pulls.ts` for why and its bounds.
 *
 * A pull of one graph from one peer is the graph's ordinary shared-memory
 * sync from that peer, which carries its named sub-graphs (and the root while
 * the graph is not catalog-owned), plus, for a catalog-owned graph, a head
 * replay of the graph's catalog from the connected peers, which carries the
 * root scope.
 *
 * The owner of a graph pulls it too. A member that reaches the graph only
 * through Cores (a relay-only Edge) shares into it through them, and the
 * owner holds such a share only once it fetched it from one of them.
 *
 * A member of a curated public graph keeps the graph in use (#3421): one of
 * its agents is on the graph's allowlist, and the graph is not its own. When
 * no owner is connected, pulls reuse the bounded owner discovery and
 * connection route, without waiting for a share protocol or adding followers.
 */

import {
  createOperationContext,
  DKGEvent,
  SYSTEM_CONTEXT_GRAPHS,
  type OperationContext,
} from '@origintrail-official/dkg-core';
import type { ContextGraphSub, DKGAgentConfig, SharedMemorySyncResult } from './dkg-agent-types.js';
import { resolveBoundedCuratorSyncPeer } from './dkg-agent-cg-resolve.js';
import type { DKGAgent } from './dkg-agent.js';
import { durableSyncEnabled, syncOnConnectEnabled } from './internal/lifecycle-sync-policy.js';
import { listsLocalAllowedAgent } from './internal/local-private-member.js';
import { connectToGraphOwner, type GraphOwnerConnectionPorts } from './swm/relay-only-share-routes.js';
import { mapWithConcurrency } from './map-with-concurrency.js';
import type { SyncAdmissionSource } from './sync/policy.js';
import {
  RECENT_SHARED_MEMORY_MAX_GRAPHS,
  RECENT_SHARED_MEMORY_PULL_TICK_MS,
  RecentSharedMemoryPulls,
  type RecentSharedMemoryPullOptions,
} from './sync/recent-shared-memory-pulls.js';
import { resolveBooleanSwitch } from './sync/sync-switches.js';

/** How long a resolved owner peer is reused before it is looked up again. */
export const RECENT_SHARED_MEMORY_OWNER_TTL_MS = 5 * 60_000;
/** Bound membership reads while preserving subscription order and the member ceiling. */
export const RECENT_SHARED_MEMORY_MEMBERSHIP_CONCURRENCY = 4;

/** The agent registry and the ontology have their own sync and no owner. */
const SYSTEM_CONTEXT_GRAPH_IDS: ReadonlySet<string> = new Set(Object.values(SYSTEM_CONTEXT_GRAPHS));

/** What the safety-net pull uses of the agent. */
interface RecentSharedMemoryPullAgent {
  readonly config: DKGAgentConfig;
  readonly peerId: string;
  readonly node: {
    readonly libp2p: { getPeers(): ReadonlyArray<{ toString(): string }> };
  };
  readonly subscribedContextGraphs: ReadonlyMap<string, ContextGraphSub>;
  readonly preferredSyncPeers: Map<string, string>;
  readonly networkAdmissionCoordinator: { isAcceptedPeer(peerId: string): boolean };
  readonly eventBus: {
    on(event: string, handler: (data: unknown) => void): void;
    off(event: string, handler: (data: unknown) => void): void;
  };
  readonly log: { debug(ctx: OperationContext, message: string): void };
  readonly localAgents: ReadonlyMap<string, unknown>;
  isPrivateContextGraph(contextGraphId: string): Promise<boolean>;
  isCuratorOf(contextGraphId: string): Promise<boolean>;
  getCgMeta(contextGraphId: string): Promise<Parameters<typeof listsLocalAllowedAgent>[0]>;
  graphOwnerConnectionPortsV1(): GraphOwnerConnectionPorts;
  canUseSharedMemoryForContextGraph(contextGraphId: string): Promise<boolean>;
  selectCatchupPeers(peers: Array<{ toString(): string }>): Array<{ toString(): string }>;
  rfc64LegacySwmGossipAllowedForContextGraph(contextGraphId: string): boolean;
  syncSharedMemoryFromPeerDetailed(
    remotePeerId: string,
    contextGraphIds: string[],
    options?: { source?: SyncAdmissionSource; reservedSlotOnly?: boolean },
  ): Promise<SharedMemorySyncResult>;
  requestRfc64CatalogHeadReplaysFromConnectedPeersV1(
    contextGraphId: string,
    signal?: AbortSignal,
  ): Promise<Readonly<{ requested: number; failed: number }>>;
}

export interface RecentSharedMemoryPullRuntime {
  /** The graph is in use here (a subscribe, a local write): keep pulling it for a while. */
  noteActivity(contextGraphId: string): void;
  /** One tick now; the timer runs them otherwise. */
  tick(): Promise<number>;
  /** Fence new pulls before shutdown; resolves once the running tick returned. */
  close(): Promise<void>;
}

/**
 * On for Edges whose sync of shared memory is on: sync on connect, durable
 * sync and shared memory on connect. The periodic peer reconciler is not one
 * of them: a node that runs without it (so that it does not compete with a
 * large transfer for a single sync slot) has nothing else that pulls a graph
 * it already synced, and the pull runs in a reserved shared-memory slot, not
 * a general one. Cores host every public graph and receive its writes as
 * hosts, so they do not run it.
 * Env DKG_RECENT_SHARED_MEMORY_PULL_ENABLED=0 turns it off.
 */
export function recentSharedMemoryPullsEnabled(config: DKGAgentConfig): boolean {
  return (config.nodeRole ?? 'edge') === 'edge'
    && syncOnConnectEnabled(config)
    && durableSyncEnabled(config)
    && (config.syncSharedMemoryOnConnect ?? true)
    && resolveBooleanSwitch(undefined, 'DKG_RECENT_SHARED_MEMORY_PULL_ENABLED', true);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Start the safety net next to the peer reconciler when
 * {@link recentSharedMemoryPullsEnabled}: the reconciler re-pulls a synced
 * peer only every 10 to 15 min, and not at all where it is switched off.
 * Returns null when it does not run.
 */
export function startRecentSharedMemoryPullsIfEnabled(
  agentObject: DKGAgent | object,
): RecentSharedMemoryPullRuntime | null {
  const agent = agentObject as RecentSharedMemoryPullAgent & {
    readonly node: { readonly stopSignal?: AbortSignal | null };
  };
  if (!recentSharedMemoryPullsEnabled(agent.config)) return null;
  return startRecentSharedMemoryPulls(agentObject, { signal: agent.node.stopSignal ?? undefined });
}

export function startRecentSharedMemoryPulls(
  agentObject: DKGAgent | object,
  options: RecentSharedMemoryPullOptions & {
    readonly tickMs?: number;
    readonly ownerTtlMs?: number;
    readonly signal?: AbortSignal;
  } = {},
): RecentSharedMemoryPullRuntime {
  const agent = agentObject as RecentSharedMemoryPullAgent;
  const ctx = createOperationContext('sync');
  const now = options.now ?? Date.now;
  const ownerTtlMs = options.ownerTtlMs ?? RECENT_SHARED_MEMORY_OWNER_TTL_MS;
  const owners = new Map<string, { readonly peerId?: string; readonly at: number }>();
  let closing = false;

  // Where to pull from is a routing preference and may come from weak hints.
  const ownerPeerOf = async (contextGraphId: string): Promise<string | undefined> => {
    const cached = owners.get(contextGraphId);
    if (cached !== undefined && now() - cached.at < ownerTtlMs) return cached.peerId;
    const resolution = await resolveBoundedCuratorSyncPeer(
      agentObject as DKGAgent,
      agent.preferredSyncPeers,
      contextGraphId,
      { signal: options.signal },
    );
    owners.set(contextGraphId, { peerId: resolution.peerId, at: now() });
    return resolution.peerId;
  };

  const subscribedAlwaysOn = (contextGraphId: string): boolean => {
    const subscription = agent.subscribedContextGraphs.get(contextGraphId);
    return !SYSTEM_CONTEXT_GRAPH_IDS.has(contextGraphId)
      && subscription?.subscribed === true && subscription.syncMode === 'always-on';
  };
  // A member of a public graph, not its owner: one of this node's agents is on its allowlist.
  const isMember = async (contextGraphId: string): Promise<boolean> => (
    !(await agent.isPrivateContextGraph(contextGraphId))
    && listsLocalAllowedAgent(await agent.getCgMeta(contextGraphId), [...agent.localAgents.keys()])
    && !(await agent.isCuratorOf(contextGraphId))
  );

  const pulls = new RecentSharedMemoryPulls({
    eligible: async (contextGraphId) => {
      if (!subscribedAlwaysOn(contextGraphId)) return false;
      // The graph's owner as well: see the module comment.
      return !(await agent.isPrivateContextGraph(contextGraphId));
    },
    memberGraphs: async () => {
      const members: string[] = [];
      const candidates = [...agent.subscribedContextGraphs.keys()].filter(subscribedAlwaysOn);
      for (let offset = 0; offset < candidates.length && members.length < RECENT_SHARED_MEMORY_MAX_GRAPHS;) {
        if (closing || options.signal?.aborted) break;
        const batch = candidates.slice(offset, offset + Math.min(RECENT_SHARED_MEMORY_MEMBERSHIP_CONCURRENCY,
          RECENT_SHARED_MEMORY_MAX_GRAPHS - members.length));
        offset += batch.length;
        const eligible = await mapWithConcurrency(batch, RECENT_SHARED_MEMORY_MEMBERSHIP_CONCURRENCY,
          async id => subscribedAlwaysOn(id) && await isMember(id).catch(() => false));
        members.push(...batch.filter((_, index) => eligible[index]));
      }
      return members;
    },
    connectOwner: async (contextGraphId) => connectToGraphOwner(agent.graphOwnerConnectionPortsV1(), contextGraphId),
    sources: async (contextGraphId) => {
      // Authority not confirmed yet: the sync would only be refused. Next interval.
      if (!(await agent.canUseSharedMemoryForContextGraph(contextGraphId))) return null;
      const owner = await ownerPeerOf(contextGraphId);
      const connected = agent.selectCatchupPeers([...agent.node.libp2p.getPeers()])
        .map((peer) => peer.toString())
        .filter((peerId) => agent.networkAdmissionCoordinator.isAcceptedPeer(peerId));
      return {
        owners: connected.filter((peerId) => peerId === owner),
        others: connected.filter((peerId) => peerId !== owner),
      };
    },
    pull: async (contextGraphId, peerId) => {
      // A pull reads the graph's whole shared memory from the peer. On a node
      // with one general sync slot and no queue, that slot is for the large
      // transfers: holding it would refuse each of them for the whole pull.
      // A pull that gets no reserved slot within 60 s waits for the next interval.
      const shared = await agent.syncSharedMemoryFromPeerDetailed(peerId, [contextGraphId], {
        source: 'reconcile',
        reservedSlotOnly: true,
      });
      if (!agent.rfc64LegacySwmGossipAllowedForContextGraph(contextGraphId)) {
        // The catalog owns this graph's root scope: replay its heads.
        await agent.requestRfc64CatalogHeadReplaysFromConnectedPeersV1(contextGraphId, options.signal);
      }
      // New data keeps the graph in use; metadata a sync stores again does not.
      return shared.insertedDataTriples;
    },
    onPulled: (contextGraphId, peerId, stored) => agent.log.debug(
      ctx,
      `Safety-net shared-memory pull of "${contextGraphId}" from ${peerId.slice(-8)}: ${stored} data triple(s) stored`,
    ),
    onError: (contextGraphId, error) => agent.log.debug(
      ctx,
      `Safety-net shared-memory pull of "${contextGraphId}" did not run: ${errorMessage(error)}`,
    ),
  }, options);

  // A shared-memory write that reached this node means the graph is in use.
  const onMemoryGraphChanged = (data: unknown): void => {
    const event = data as { contextGraphId?: unknown; layers?: unknown; operation?: unknown } | null;
    // A poll can replay metadata. Never let its own refresh extend the activity window.
    if (event?.operation === 'shared_memory_sync') return;
    if (typeof event?.contextGraphId !== 'string') return;
    if (!Array.isArray(event.layers) || !event.layers.includes('swm')) return;
    pulls.noteActivity(event.contextGraphId);
  };
  agent.eventBus.on(DKGEvent.MEMORY_GRAPH_CHANGED, onMemoryGraphChanged);

  const tick = () => pulls.tick().catch((error: unknown) => {
    agent.log.debug(ctx, `Safety-net shared-memory pull tick failed: ${errorMessage(error)}`);
    return 0;
  });
  const timer = setInterval(() => { void tick(); }, options.tickMs ?? RECENT_SHARED_MEMORY_PULL_TICK_MS);
  timer.unref?.();
  return {
    noteActivity: (contextGraphId) => pulls.noteActivity(contextGraphId),
    tick,
    close: () => {
      closing = true;
      clearInterval(timer);
      agent.eventBus.off(DKGEvent.MEMORY_GRAPH_CHANGED, onMemoryGraphChanged);
      return pulls.close();
    },
  };
}
