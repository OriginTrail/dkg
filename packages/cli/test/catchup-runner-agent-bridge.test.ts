import { describe, expect, it, vi } from 'vitest';
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { PROTOCOL_NETWORK_IDENTITY, PROTOCOL_SYNC_POOLED } from '@origintrail-official/dkg-core';

import { deferred, WorkerMock, withWorker } from './_helpers/catchup-worker.js';

vi.mock('node:worker_threads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:worker_threads')>()),
  Worker: WorkerMock,
}));

const { createCatchupRunner } = await import('../src/catchup-runner.js');
// The real admission predicate, so bridge doubles select through the agent's
// own filter rather than a test copy of it.
const { DKGAgent: RealDKGAgent } = await import('@origintrail-official/dkg-agent');
// The error the agent's selected-lane recovery lease throws when it is refused.
const { Rfc64SwmRecoveryTargetRevokedErrorV1 } = await import(
  '@origintrail-official/dkg-agent/dist/dkg-agent-rfc64-swm-recovery-runtime.js'
);

describe('WorkerCatchupRunner agent bridge', () => {
  function bridgeAgent(overrides: Record<string, unknown> = {}) {
    const calls: Record<string, unknown[][]> = { durable: [], shared: [], selectedShared: [] };
    let resolutionCalls = 0;
    const agent = {
      isPrivateContextGraph: async () => false,
      resolveSyncPeerWithProvenance: async () => {
        resolutionCalls += 1;
        return { peerId: 'peer-hint', provenance: 'bootstrap-hint' };
      },
      ensurePeerConnected: async () => {},
      primeCatchupConnections: async () => {},
      selectCatchupPeers: (peers: Array<{ toString(): string }>) => peers,
      listAdmittedConnectedPeers: RealDKGAgent.prototype.listAdmittedConnectedPeers,
      ensurePeerAdmittedForRecovery: async () => true,
      node: { libp2p: { getConnections: () => [] } },
      syncFromPeerDetailed: async (...args: unknown[]) => {
        calls.durable.push(args);
        return {};
      },
      syncSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        calls.shared.push(args);
        return {};
      },
      syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        calls.selectedShared.push(args);
        return { kind: 'selected-shared-memory', shared: {}, scopeComplete: true };
      },
      ...overrides,
    };
    return {
      agent: agent as unknown as DKGAgent,
      calls,
      resolutionCalls: () => resolutionCalls,
    };
  }

  /** Drive one `invoke` through the real bridge and return what it posted back. */
  async function invokeThroughBridge(agent: DKGAgent, method: string, args: unknown[]) {
    const { worker } = withWorker(() => createCatchupRunner(agent));
    return worker.invoke(1, method, args);
  }

  it('does not report a bootstrap-hint peer as the catch-up authority', async () => {
    const { agent, resolutionCalls } = bridgeAgent();
    const posted = await invokeThroughBridge(agent, 'prepareCatchup', ['cg-hint']);

    // The hint still ranks the walk…
    expect(posted.result.preferredPeerId).toBe('peer-hint');
    // …but must not be handed to the worker as an authority.
    expect(posted.result.authoritativePeerId).toBeUndefined();
    // …and both notions came from ONE resolution. The resolver reads `_meta`
    // (and may hit the agent registry), and it evicts the bootstrap hint once
    // metadata confirms a curator — so a second call is neither free nor the
    // same call.
    expect(resolutionCalls()).toBe(1);
  });

  it('reports a metadata-resolved curator as the catch-up authority', async () => {
    const { agent, resolutionCalls } = bridgeAgent({
      resolveSyncPeerWithProvenance: async () => ({
        peerId: 'peer-curator',
        provenance: 'metadata',
      }),
    });
    const posted = await invokeThroughBridge(agent, 'prepareCatchup', ['cg-meta']);

    expect(posted.result.preferredPeerId).toBe('peer-curator');
    expect(posted.result.authoritativePeerId).toBe('peer-curator');
    expect(resolutionCalls()).toBe(0);
  });

  it('falls back to ranking alone when the agent predates the provenance resolver', async () => {
    // The bridge talks to whatever agent the daemon composed; one without
    // `resolveSyncPeerWithProvenance` must still rank the walk rather than
    // throw — and must NOT infer an authority it cannot establish.
    const { agent } = bridgeAgent({
      resolveSyncPeerWithProvenance: undefined,
      resolvePreferredSyncPeerId: async () => 'peer-legacy',
    });
    const posted = await invokeThroughBridge(agent, 'prepareCatchup', ['cg-legacy']);

    expect(posted.result.preferredPeerId).toBe('peer-legacy');
    expect(posted.result.authoritativePeerId).toBeUndefined();
  });

  it('clamps an unbounded RPC source at the untrusted edge', async () => {
    // A worker RPC argument crossed a structured-clone boundary, so its
    // compile-time type guaranteed nothing. If an identifier-bearing value
    // reached the scheduler it would become a metric and log DIMENSION,
    // re-opening the correlation-identifier leak that collapsing the operation
    // label was added to close, and multiplying diagnostic cardinality.
    const { agent, calls } = bridgeAgent();

    await invokeThroughBridge(agent, 'syncDurable', ['peer-a', 'cg-x', 2000, 'durable:urn:cg:private:abc']);
    await invokeThroughBridge(agent, 'syncSharedMemory', ['peer-a', 'cg-x', 2000, { not: 'a string' }]);
    await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-swm', 'cg-x', 2000, 'durable:urn:cg:private:abc', true],
    );

    expect(calls.durable[0]!.at(-1)).toMatchObject({ source: 'unspecified' });
    expect(calls.shared[0]!.at(-1)).toMatchObject({ source: 'unspecified' });
    expect(calls.selectedShared[0]!.at(-1)).toMatchObject({
      source: 'unspecified',
      selectedSwmPriority: true,
    });
  });

  it('hands the resolved peer into selection and returns an authority-ranked list', async () => {
    // The whole load reduction depends on the walk opening with the curator,
    // and the worker only ever sees an ALREADY-ranked `peerIds`. Every
    // worker test supplies that list itself, so the handoff that produces it —
    // resolve, then rank the live connections against the resolved peer — was
    // covered nowhere. Dropping the second argument here would leave the worker
    // suite green while production opened at the full cap.
    const selectCalls: unknown[][] = [];
    const { agent } = bridgeAgent({
      resolveSyncPeerWithProvenance: async () => ({
        peerId: 'peer-curator',
        provenance: 'metadata',
      }),
      node: {
        libp2p: {
          getConnections: () => ['peer-b', 'peer-curator', 'peer-a', 'peer-b'].map(
            (id) => ({ remotePeer: { toString: () => id } }),
          ),
        },
      },
      selectCatchupPeers: (...args: unknown[]) => {
        selectCalls.push(args);
        const peers = args[0] as Array<{ toString(): string }>;
        const preferred = args[1] as string | undefined;
        // Stand in for the real ranking: preferred first, rest in order.
        return [...peers].sort((a, b) => Number(b.toString() === preferred)
          - Number(a.toString() === preferred));
      },
    });

    const posted = await invokeThroughBridge(agent, 'prepareCatchup', ['cg-rank']);

    expect(selectCalls).toHaveLength(1);
    const [candidates, preferred, isPrivate] = selectCalls[0]!;
    // Live connections are de-duplicated before ranking…
    expect((candidates as Array<{ toString(): string }>).map((p) => p.toString()))
      .toEqual(['peer-b', 'peer-curator', 'peer-a']);
    // …the RESOLVED peer is what selection ranks against…
    expect(preferred).toBe('peer-curator');
    expect(isPrivate).toBe(false);
    // …and the worker receives the ranked ids as plain strings, curator first.
    expect(posted.result.peerIds).toEqual(['peer-curator', 'peer-b', 'peer-a']);
    expect(posted.result.authoritativePeerId).toBe('peer-curator');
    expect(posted.result.connectedPeers).toBe(3);
  });

  it('keeps connected fallback peers when the preferred curator connection fails', async () => {
    const { agent } = bridgeAgent({
      resolveSyncPeerWithProvenance: async () => ({
        peerId: 'peer-stale-curator',
        provenance: 'metadata',
      }),
      ensurePeerConnected: async () => {
        throw new Error('failed to connect via relay with status NO_RESERVATION');
      },
      node: {
        libp2p: {
          getConnections: () => [{
            remotePeer: { toString: () => 'peer-connected-core' },
          }],
        },
      },
      selectCatchupPeers: (peers: Array<{ toString(): string }>) => peers,
    });

    const posted = await invokeThroughBridge(agent, 'prepareCatchup', ['cg-public-repair']);

    expect(posted.error).toBeUndefined();
    expect(posted.result).toMatchObject({
      preferredPeerId: 'peer-stale-curator',
      authoritativePeerId: 'peer-stale-curator',
      peerIds: ['peer-connected-core'],
      connectedPeers: 1,
    });
  });

  it('ranks an RFC-64 complete-SWM provider ahead of fallback peers', async () => {
    const ensured: string[] = [];
    const { agent } = bridgeAgent({
      resolveSyncPeerWithProvenance: async () => ({
        peerId: 'peer-curator',
        provenance: 'metadata',
      }),
      resolveRfc64CompleteSwmProviderPeerIdsV1: () => ['peer-swm'],
      ensurePeerConnected: async (peerId: string) => { ensured.push(peerId); },
      node: {
        libp2p: {
          getConnections: () => ['peer-a', 'peer-curator', 'peer-swm'].map(
            (id) => ({ remotePeer: { toString: () => id } }),
          ),
        },
      },
      selectCatchupPeers: (peers: Array<{ toString(): string }>) => peers,
    });

    const posted = await invokeThroughBridge(agent, 'prepareCatchup', ['cg-rfc64-swm', true]);

    expect(ensured).toEqual(['peer-curator', 'peer-swm']);
    expect(posted.result.authoritativePeerId).toBe('peer-curator');
    expect(posted.result.authoritativeSharedMemoryPeerIds).toEqual(['peer-swm']);
    expect(posted.result.peerIds).toEqual(['peer-swm', 'peer-curator', 'peer-a']);
  });

  it('does not prioritize an RFC-64 SWM provider for a VM-only catch-up', async () => {
    const ensured: string[] = [];
    const { agent } = bridgeAgent({
      resolveSyncPeerWithProvenance: async () => ({
        peerId: 'peer-curator',
        provenance: 'metadata',
      }),
      resolveRfc64CompleteSwmProviderPeerIdsV1: () => ['peer-swm'],
      ensurePeerConnected: async (peerId: string) => { ensured.push(peerId); },
      node: {
        libp2p: {
          getConnections: () => ['peer-a', 'peer-curator', 'peer-swm'].map(
            (id) => ({ remotePeer: { toString: () => id } }),
          ),
        },
      },
      selectCatchupPeers: (peers: Array<{ toString(): string }>) => peers,
    });

    const posted = await invokeThroughBridge(agent, 'prepareCatchup', ['cg-rfc64-swm', false]);

    expect(ensured).toEqual(['peer-curator']);
    expect(posted.result.authoritativeSharedMemoryPeerIds).toEqual([]);
    expect(posted.result.peerIds).toEqual(['peer-curator', 'peer-a', 'peer-swm']);
  });

  it('selects catch-up peers only from network-admitted connections', async () => {
    // 2026-09-23 Base mainnet: a subscribe fanned shared-memory sync out to
    // every live connection, including testnet relays that had failed the
    // network-identity proof. The bridge runs the agent's own predicate — the
    // real method, not a copy — which the in-process catch-up also selects from.
    const admissionChecks: string[] = [];
    const selectCalls: unknown[][] = [];
    const { agent } = bridgeAgent({
      listAdmittedConnectedPeers: RealDKGAgent.prototype.listAdmittedConnectedPeers,
      resolveSyncPeerWithProvenance: async () => ({
        peerId: 'peer-curator',
        provenance: 'metadata',
      }),
      // Even a prioritized SWM-provider slot must not smuggle it back in.
      resolveRfc64CompleteSwmProviderPeerIdsV1: () => ['peer-other-network'],
      node: {
        libp2p: {
          getConnections: () => ['peer-curator', 'peer-other-network', 'peer-a', 'peer-curator'].map(
            (id) => ({ remotePeer: { toString: () => id } }),
          ),
        },
      },
      ensurePeerAdmittedForRecovery: async (peerId: string, _ctx: unknown, label: string) => {
        admissionChecks.push(`${label}:${peerId}`);
        return peerId !== 'peer-other-network';
      },
      selectCatchupPeers: (...args: unknown[]) => {
        selectCalls.push(args);
        return args[0] as Array<{ toString(): string }>;
      },
    });

    const posted = await invokeThroughBridge(agent, 'prepareCatchup', ['cg-admission', true]);

    expect(admissionChecks).toEqual([
      'Connected catchup peer:peer-curator',
      'Connected catchup peer:peer-other-network',
      'Connected catchup peer:peer-a',
    ]);
    expect((selectCalls[0]![0] as Array<{ toString(): string }>).map(String))
      .toEqual(['peer-curator', 'peer-a']);
    expect(posted.result.peerIds).toEqual(['peer-curator', 'peer-a']);
    expect(posted.result.connectedPeers).toBe(2);
  });

  it('fails the preparation for an agent without the admission predicate', async () => {
    // No fallback filter lives in the bridge, so there is one admission rule.
    // An agent that cannot answer it must not get every live connection
    // selected unfiltered, including another network's peer.
    const selectCalls: unknown[][] = [];
    const { agent } = bridgeAgent({
      listAdmittedConnectedPeers: undefined,
      node: {
        libp2p: {
          getConnections: () => ['peer-a', 'peer-other-network'].map(
            (id) => ({ remotePeer: { toString: () => id } }),
          ),
        },
      },
      selectCatchupPeers: (...args: unknown[]) => {
        selectCalls.push(args);
        return args[0] as Array<{ toString(): string }>;
      },
    });

    const posted = await invokeThroughBridge(agent, 'prepareCatchup', ['cg-no-predicate', true]);

    expect(posted.result).toBeUndefined();
    expect(posted.error).toMatch(/listAdmittedConnectedPeers/);
    expect(selectCalls).toEqual([]);
  });

  it('forwards the admission source into both detailed sync calls', async () => {
    const { agent, calls } = bridgeAgent();

    await invokeThroughBridge(agent, 'syncDurable', ['peer-a', 'cg-x', 2000, 'catchup-foreground']);
    await invokeThroughBridge(agent, 'syncSharedMemory', ['peer-a', 'cg-x', 2000, 'catchup-foreground']);

    expect(calls.durable).toHaveLength(1);
    expect(calls.durable[0]!.at(-1)).toMatchObject({
      priority: 2000,
      source: 'catchup-foreground',
    });
    expect(calls.shared).toHaveLength(1);
    expect(calls.shared[0]!.at(-1)).toMatchObject({
      priority: 2000,
      source: 'catchup-foreground',
    });
  });

  it('routes an RFC-64 complete provider through the typed selected SWM lane', async () => {
    const { agent, calls } = bridgeAgent({
      syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        calls.selectedShared.push(args);
        const requestedScope = (args[2] as {
          requestedScope: unknown;
        }).requestedScope;
        return {
          kind: 'selected-shared-memory',
          requestedScope,
          shared: { insertedDataTriples: 7 },
          scopeComplete: true,
        };
      },
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-swm', 'cg-x', 2000, 'catchup-foreground', true],
    );

    expect(calls.shared).toEqual([]);
    expect(calls.selectedShared).toHaveLength(1);
    expect(calls.selectedShared[0]!.at(-1)).toMatchObject({
      priority: 2000,
      source: 'catchup-foreground',
      selectedSwmPriority: true,
      requestedScope: {
        kind: 'selected-public',
        targets: [{ contextGraphId: 'cg-x', lane: 'selected-public' }],
      },
    });
    expect(posted.result).toEqual({
      kind: 'selected-shared-memory',
      requestedScope: {
        kind: 'selected-public',
        targets: [{ contextGraphId: 'cg-x', lane: 'selected-public' }],
      },
      shared: { insertedDataTriples: 7 },
      scopeComplete: true,
    });
  });

  it('runs the selected SWM lane only while an accepted public policy is active', async () => {
    // The same rule the agent's recovery lease applies when the lane runs.
    const notAttempted = { kind: 'catchup-plane-not-attempted', reason: 'selected-lane-refused', selectedLaneFoundInactive: true };
    const runsSelectedLane = async (authority: unknown): Promise<boolean> => {
      const { agent, calls } = bridgeAgent({
        resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => authority,
      });
      const posted = await invokeThroughBridge(
        agent,
        'syncSharedMemory',
        ['peer-a', 'cg-lane', 2000, 'catchup-foreground', true],
      );
      if (calls.selectedShared.length === 0) expect(posted.result).toEqual(notAttempted);
      return calls.selectedShared.length === 1;
    };

    expect(await runsSelectedLane({ lane: 'selected-public', active: true })).toBe(true);
    expect(await runsSelectedLane({ lane: 'selected-public', active: false })).toBe(false);
    expect(await runsSelectedLane({ lane: 'ordinary-private', active: true })).toBe(false);
    expect(await runsSelectedLane({ lane: null, active: false })).toBe(false);

    // The ordinary lane (private curator recovery) never consults it.
    const { agent: privateAgent, calls: privateCalls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: null, active: false }),
    });
    await invokeThroughBridge(
      privateAgent,
      'syncSharedMemory',
      ['peer-a', 'cg-private', 2000, 'catchup-foreground'],
    );
    expect(privateCalls.shared).toHaveLength(1);

    // An agent without the resolver leaves the decision to the lease.
    const { agent: withoutResolver, calls: withoutResolverCalls } = bridgeAgent();
    await invokeThroughBridge(
      withoutResolver,
      'syncSharedMemory',
      ['peer-a', 'cg-lane', 2000, 'catchup-foreground', true],
    );
    expect(withoutResolverCalls.selectedShared).toHaveLength(1);
  });

  it('falls back to legacy SWM catch-up when the kill switch restores legacy transfer', async () => {
    const rawReceiverAuthority = vi.fn(() => ({ legacySyncAllowed: false }));
    const { agent, calls } = bridgeAgent({
      config: { rfc64CatalogExecutionPlan: { killSwitchActive: true } },
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: null, active: false }),
      resolveRfc64CatalogReceiverAuthorityV1: rawReceiverAuthority,
      rfc64LegacySwmGossipAllowedForContextGraph:
        RealDKGAgent.prototype.rfc64LegacySwmGossipAllowedForContextGraph,
      canUseLegacySharedMemorySyncForContextGraphV1:
        RealDKGAgent.prototype.canUseLegacySharedMemorySyncForContextGraphV1,
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-curator', 'cg-public-legacy', 2000, 'catchup-foreground', true],
    );

    expect(posted.error).toBeUndefined();
    expect(posted.result).toEqual({ kind: 'legacy-shared-memory-fallback', shared: {} });
    expect(calls.selectedShared).toEqual([]);
    expect(rawReceiverAuthority).not.toHaveBeenCalled();
    expect(calls.shared).toHaveLength(1);
    expect(calls.shared[0]).toEqual([
      'peer-curator',
      ['cg-public-legacy'],
      { priority: 2000, source: 'catchup-foreground' },
    ]);
  });

  it('recovers private root SWM only for a locally proven private member', async () => {
    const privateMember = vi.fn(async (id: string) => id === 'cg-private-member');
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: null, active: false }),
      rfc64LegacySwmGossipAllowedForContextGraph: () => false,
      canUseLegacySharedMemorySyncForContextGraphV1:
        RealDKGAgent.prototype.canUseLegacySharedMemorySyncForContextGraphV1,
      rfc64PrivateRootSwmOnLegacyLaneV1: privateMember,
    });
    const member = await invokeThroughBridge(agent, 'syncSharedMemory',
      ['peer-curator', 'cg-private-member', 2000, 'catchup-foreground', true]);
    expect(member.result).toEqual({ kind: 'legacy-shared-memory-fallback', shared: {} });
    expect(calls.shared).toHaveLength(1);
    expect(calls.selectedShared).toEqual([]);

    const outsider = await invokeThroughBridge(agent, 'syncSharedMemory',
      ['peer-curator', 'cg-outsider', 2000, 'catchup-foreground', true]);
    expect(outsider.result).toEqual({ kind: 'catchup-plane-not-attempted', reason: 'selected-lane-refused', selectedLaneFoundInactive: true });
    expect(calls.shared).toHaveLength(1);
    expect(privateMember).toHaveBeenCalledWith('cg-private-member');
    expect(privateMember).toHaveBeenCalledWith('cg-outsider');
  });

  it('does not fall back to legacy SWM when catalog authority forbids it', async () => {
    const legacyAdmission = vi.fn((_contextGraphId: string) => false);
    const privateMember = vi.fn().mockResolvedValue(false);
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: null, active: false }),
      rfc64LegacySwmGossipAllowedForContextGraph: legacyAdmission,
      canUseLegacySharedMemorySyncForContextGraphV1:
        RealDKGAgent.prototype.canUseLegacySharedMemorySyncForContextGraphV1,
      rfc64PrivateRootSwmOnLegacyLaneV1: privateMember,
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-curator', 'cg-catalog-only', 2000, 'catchup-foreground', true],
    );

    expect(posted.result).toEqual({
      kind: 'catchup-plane-not-attempted', reason: 'selected-lane-refused', selectedLaneFoundInactive: true,
    });
    expect(calls.selectedShared).toEqual([]);
    expect(calls.shared).toEqual([]);
    expect(legacyAdmission).toHaveBeenCalledWith('cg-catalog-only');
    expect(privateMember).toHaveBeenCalledWith('cg-catalog-only');
  });

  it.each([false, true])('waits for activation across the first subscribe (authority briefly active=%s)', async transient => {
    // A first subscribe: the graph's public policy is accepted and its
    // definition is in, the selection that activates the lane is committed in
    // the background a moment later, and the job asks all its peers in
    // between. Every call used to find the lane inactive and answer "not
    // attempted". The pass loop then stopped on a walk that had asked nobody,
    // and nothing ran the job again.
    let authority: { lane: string | null; active: boolean } = {
      lane: 'selected-public',
      active: false,
    };
    const permission = vi.fn(async () => false).mockResolvedValueOnce(true);
    let transientRead = transient;
    const { agent, calls } = bridgeAgent({
      ...(transient ? { canUseLegacySharedMemorySyncForContextGraphV1: permission } : {}),
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => {
        // Block legacy at its final check. The bridge must re-read before deciding to wait.
        if (transientRead && permission.mock.calls.length) {
          transientRead = false;
          return { ...authority, active: true };
        }
        return authority;
      },
      log: { info: vi.fn(), debug: vi.fn() },
    });
    // One runner, as the daemon has: the job's window is opened by its
    // preparation and shared by the calls of its walk.
    const { worker } = withWorker(() => createCatchupRunner(agent));
    const prepare = await worker.invoke(1, 'prepareCatchup', ['cg-first-subscribe', true]);
    expect(prepare.error).toBeUndefined();
    const peers = transient ? ['peer-a'] : ['peer-a', 'peer-b', 'peer-c', 'peer-d'];
    const replies = peers.map((peerId, index) =>
      worker.invoke(10 + index, 'syncSharedMemory', [
        peerId, 'cg-first-subscribe', 2000, 'catchup-foreground', true,
      ]));
    // The whole walk is under way before the authority is there. No call has
    // answered, and no peer has been asked.
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (transient) expect(permission).toHaveBeenCalledWith('cg-first-subscribe');
    expect(calls.shared).toEqual([]);
    expect(worker.posted).toHaveLength(1);
    expect(calls.selectedShared).toHaveLength(0);

    authority = { lane: 'selected-public', active: true };
    const all = await Promise.all(replies);
    expect(calls.selectedShared.map(([peerId]) => peerId).sort()).toEqual(peers);
    for (const index of peers.keys()) {
      expect(all[index]?.invokeId).toBe(10 + index);
      expect(all[index]?.result).toMatchObject({
        kind: 'selected-shared-memory',
        scopeComplete: true,
      });
    }
    // The job says once that it waited.
    const info = (agent as any).log.info as ReturnType<typeof vi.fn>;
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]![1]).toMatch(
      /^Catch-up for "cg-first-subscribe": the selected SWM lane became active after \d+ ms$/,
    );
  });

  it.each([1, 2])('limits the legacy retry after %i brief selected preemptions', async flashes => {
    const permission = vi.fn(async () => true);
    let observed = 0;
    const { agent, calls } = bridgeAgent({
      canUseLegacySharedMemorySyncForContextGraphV1: permission,
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => {
        if (observed < flashes && permission.mock.calls.length > observed) {
          observed++;
          return { lane: 'selected-public', active: true };
        }
        return { lane: null, active: false };
      },
    });
    const reply = await invokeThroughBridge(agent, 'syncSharedMemory', ['peer', 'cg', undefined, undefined, true]);
    expect(reply.result).toMatchObject(flashes === 1 ? { kind: 'legacy-shared-memory-fallback' }
      : { kind: 'catchup-plane-not-attempted', selectedLaneFoundInactive: true });
    expect(permission).toHaveBeenCalledTimes(2);
    expect(calls.shared).toHaveLength(flashes === 1 ? 1 : 0);
    expect(calls.selectedShared).toHaveLength(0);
  });

  it('ends legacy admission on explicit denial without asking again', async () => {
    const permission = vi.fn(async () => true).mockResolvedValueOnce(false);
    const { agent, calls } = bridgeAgent({
      canUseLegacySharedMemorySyncForContextGraphV1: permission,
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: null, active: false }),
    });
    const reply = await invokeThroughBridge(agent, 'syncSharedMemory', ['peer', 'cg', undefined, undefined, true]);
    expect(reply.result).toMatchObject({ kind: 'catchup-plane-not-attempted', selectedLaneFoundInactive: true });
    expect(permission).toHaveBeenCalledOnce();
    expect(calls.shared).toEqual([]);
    expect(calls.selectedShared).toEqual([]);
  });

  it.each(['stable', 'withdrawn', 'renewed', 'legacy', 'grant', 'denial'])('checks current authority after the activation poll (%s)', async mode => {
    vi.useFakeTimers();
    let active = false, observed = false;
    const selected = vi.fn(async () => {
      if (!active) throw new Error('expired activation');
      return { kind: 'selected-shared-memory', shared: {}, scopeComplete: true };
    });
    try {
      const { agent, calls } = bridgeAgent({
        canUseLegacySharedMemorySyncForContextGraphV1: async () => {
          if (observed && (mode === 'grant' || mode === 'denial')) {
            active = true;
            return mode === 'grant';
          }
          return mode === 'legacy' && observed && !active;
        },
        resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => {
          if (active && !observed) {
            observed = true;
            queueMicrotask(() => {
              if (mode !== 'stable') active = false;
              if (mode === 'renewed') active = true;
            });
          }
          return { lane: 'selected-public', active };
        },
        syncSelectedSharedMemoryFromPeerDetailed: selected,
      });
      const { worker } = withWorker(() => createCatchupRunner(agent));
      const prepared = await worker.invoke(1, 'prepareCatchup', ['cg', true]);
      expect(prepared.error).toBeUndefined();
      const result = worker.invoke(2, 'syncSharedMemory', ['peer', 'cg', undefined, undefined, true]);
      await vi.advanceTimersByTimeAsync(10);
      expect(selected).not.toHaveBeenCalled();
      active = true;
      await vi.advanceTimersByTimeAsync(50);
      expect(observed).toBe(true);
      const answer = await result;
      expect(answer.error).toBeUndefined();
      if (mode === 'legacy') {
        expect(calls.shared).toHaveLength(1);
        expect(selected).not.toHaveBeenCalled();
        expect(answer.result).toMatchObject({ kind: 'legacy-shared-memory-fallback' });
        return;
      }
      expect(calls.shared).toHaveLength(0);
      expect(selected).toHaveBeenCalledTimes(mode === 'withdrawn' ? 0 : 1);
      expect(answer.result).toMatchObject(mode === 'withdrawn'
        ? { kind: 'catchup-plane-not-attempted', selectedLaneFoundInactive: true }
        : { kind: 'selected-shared-memory', scopeComplete: true });
    } finally { vi.useRealTimers(); }
  });

  it('decides the selected SWM lane on every call, not once per job', async () => {
    // A first subscribe commits the graph's RFC-64 policy in the background
    // while the job prepares, so one call can find the lane inactive and the
    // next find it active.
    let authority: { lane: string | null; active: boolean } = { lane: null, active: false };
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => authority,
    });
    const args = ['peer-a', 'cg-commits', 2000, 'catchup-foreground', true];

    const first = await invokeThroughBridge(agent, 'syncSharedMemory', args);
    expect(first.result).toEqual({
      kind: 'catchup-plane-not-attempted',
      reason: 'selected-lane-refused',
      selectedLaneFoundInactive: true,
    });
    expect(calls.selectedShared).toHaveLength(0);

    authority = { lane: 'selected-public', active: true };
    const second = await invokeThroughBridge(agent, 'syncSharedMemory', args);
    expect(calls.selectedShared).toHaveLength(1);
    expect(second.result).toMatchObject({ kind: 'selected-shared-memory', scopeComplete: true });
  });

  it('reports a selected SWM lane refused by its recovery lease as not attempted', async () => {
    // Active when the call started, revoked before the lane ran.
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: 'selected-public', active: true }),
      syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        calls.selectedShared.push(args);
        throw new Rfc64SwmRecoveryTargetRevokedErrorV1('cg-refused');
      },
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-a', 'cg-refused', 2000, 'catchup-foreground', true],
    );

    expect(calls.selectedShared).toHaveLength(1);
    expect(posted.error).toBeUndefined();
    expect(posted.result).toEqual({
      kind: 'catchup-plane-not-attempted',
      reason: 'selected-lane-refused',
    });
  });

  it('enters legacy sync in the same turn as the final authority read', async () => {
    let permitted = false, activated = false;
    const order: string[] = [];
    const { agent, calls } = bridgeAgent({
      canUseLegacySharedMemorySyncForContextGraphV1: async () => { permitted = true; return true; },
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => {
        if (permitted && !activated) queueMicrotask(() => { activated = true; order.push('activated'); });
        return { lane: activated ? 'selected-public' : null, active: activated };
      },
      syncSharedMemoryFromPeerDetailed: async () => {
        order.push('legacy');
        return {};
      },
    });
    const posted = await invokeThroughBridge(
      agent, 'syncSharedMemory', ['peer-a', 'cg-transition', 2000, 'catchup-foreground', true],
    );
    expect(posted.result).toEqual({ kind: 'legacy-shared-memory-fallback', shared: {} });
    expect(order).toEqual(['legacy', 'activated']);
    expect(calls.selectedShared).toHaveLength(0);
  });

  it('keeps the selected lease when authority commits during legacy admission', async () => {
    let active = false;
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: 'selected-public', active }),
      canUseLegacySharedMemorySyncForContextGraphV1: async () => { active = true; return true; },
    });
    const posted = await invokeThroughBridge(
      agent, 'syncSharedMemory', ['peer-a', 'cg-transition', 2000, 'catchup-foreground', true],
    );
    expect(posted.error).toBeUndefined();
    expect(calls.selectedShared).toHaveLength(1);
    expect(calls.shared).toHaveLength(0);
  });

  it.each([false, true])('honors a commit during legacy proof (legacy=%s)', async (allowed) => {
    let active = false, current = false;
    const entered = deferred<void>();
    const proof = deferred<boolean>();
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => {
        if (active) {
          current = true;
          queueMicrotask(() => { current = false; });
        }
        return { lane: active ? 'selected-public' : null, active };
      },
      syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        if (!current) throw new Error('missed the active authority turn');
        calls.selectedShared.push(args);
        return { kind: 'selected-shared-memory', shared: {}, scopeComplete: true };
      },
      canUseLegacySharedMemorySyncForContextGraphV1: () => {
        entered.resolve();
        return proof.promise;
      },
    });
    const result = invokeThroughBridge(
      agent, 'syncSharedMemory', ['peer-a', 'cg-race', 2000, 'catchup-foreground', true],
    );
    await entered.promise;
    active = true;
    proof.resolve(allowed);
    const posted = await result;
    expect(posted.error).toBeUndefined();
    expect(posted.result).toMatchObject({ kind: 'selected-shared-memory', scopeComplete: true });
    expect(calls.selectedShared).toHaveLength(1);
    expect(calls.shared).toEqual([]);
  });

  it('does not start either transfer when the runner closes during a legacy grant', async () => {
    const entered = deferred<void>();
    const grant = deferred<boolean>();
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: null, active: false }),
      canUseLegacySharedMemorySyncForContextGraphV1: () => { entered.resolve(); return grant.promise; },
    });
    const { worker, runner } = withWorker(() => createCatchupRunner(agent));
    const reply = worker.invoke(1, 'syncSharedMemory', ['peer', 'cg', undefined, undefined, true]);
    await entered.promise;
    await runner.close();
    grant.resolve(true);
    await reply;
    expect(calls.shared).toEqual([]);
    expect(calls.selectedShared).toEqual([]);
  });

  it('rejects stale fallback after lease refusal and renewed authority', async () => {
    let active = true;
    const entered = deferred<void>();
    const permission = deferred<boolean>();
    const check = vi.fn(() => {
      entered.resolve();
      return permission.promise;
    });
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: active ? 'selected-public' : null, active }),
      canUseLegacySharedMemorySyncForContextGraphV1: check,
      syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        calls.selectedShared.push(args);
        active = false;
        throw new Rfc64SwmRecoveryTargetRevokedErrorV1('cg-transition');
      },
    });
    const result = invokeThroughBridge(
      agent, 'syncSharedMemory', ['peer-a', 'cg-transition', 2000, 'catchup-foreground', true],
    );
    await entered.promise;
    active = true;
    permission.resolve(true);
    expect(check).toHaveBeenCalledOnce();
    expect((await result).result).toEqual({ kind: 'catchup-plane-not-attempted', reason: 'selected-lane-refused' });
    expect(calls.selectedShared).toHaveLength(1);
    expect(calls.shared).toEqual([]);
  });

  it('uses legacy SWM if the kill switch revokes a selected-lane lease mid-call', async () => {
    let selectedActive = true;
    const selectedAuthority = vi.fn(() => ({
      lane: selectedActive ? 'selected-public' : null,
      active: selectedActive,
    }));
    const legacyAdmission = vi.fn((_contextGraphId: string) => true);
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: selectedAuthority,
      rfc64LegacySwmGossipAllowedForContextGraph: legacyAdmission,
      canUseLegacySharedMemorySyncForContextGraphV1:
        RealDKGAgent.prototype.canUseLegacySharedMemorySyncForContextGraphV1,
      syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        calls.selectedShared.push(args);
        expect(selectedActive).toBe(true);
        await Promise.resolve();
        expect(selectedActive).toBe(false);
        throw new Rfc64SwmRecoveryTargetRevokedErrorV1('cg-transition');
      },
    });

    const request = invokeThroughBridge(
      agent, 'syncSharedMemory', ['peer-a', 'cg-transition', 2000, 'catchup-foreground', true],
    );
    selectedActive = false;
    const posted = await request;
    expect(posted.error).toBeUndefined();
    expect(posted.result).toEqual({ kind: 'legacy-shared-memory-fallback', shared: {} });
    expect(calls.selectedShared).toHaveLength(1);
    expect(calls.shared).toHaveLength(1);
    expect(legacyAdmission).toHaveBeenCalledWith('cg-transition');
  });

  it('keeps a stale selected lease closed while selected authority remains active', async () => {
    const selectedAuthority = vi.fn(() => ({ lane: 'selected-public', active: true }));
    const legacyAdmission = vi.fn((_contextGraphId: string) => true);
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: selectedAuthority,
      rfc64LegacySwmGossipAllowedForContextGraph: legacyAdmission,
      canUseLegacySharedMemorySyncForContextGraphV1:
        RealDKGAgent.prototype.canUseLegacySharedMemorySyncForContextGraphV1,
      syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        calls.selectedShared.push(args);
        throw new Rfc64SwmRecoveryTargetRevokedErrorV1('cg-refreshed');
      },
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-a', 'cg-refreshed', 2000, 'catchup-foreground', true],
    );

    expect(posted.result).toEqual({
      kind: 'catchup-plane-not-attempted',
      reason: 'selected-lane-refused',
    });
    expect(calls.selectedShared).toHaveLength(1);
    expect(calls.shared).toEqual([]);
    expect(legacyAdmission).not.toHaveBeenCalled();
  });

  it('keeps a selected SWM transport error a failure', async () => {
    const { agent } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: 'selected-public', active: true }),
      syncSelectedSharedMemoryFromPeerDetailed: async () => {
        throw new Error('stream reset by peer');
      },
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-a', 'cg-transport', 2000, 'catchup-foreground', true],
    );

    expect(posted.result).toBeUndefined();
    expect(posted.error).toBe('stream reset by peer');
  });

  it('does not run legacy durable sync for a catalog-authoritative graph', async () => {
    const recoveryCalls: unknown[][] = [];
    const legacySyncAllowed = new Map([['cg-catalog', false], ['cg-legacy', true]]);
    const { agent, calls } = bridgeAgent({
      resolveRfc64CatalogReceiverAuthorityV1: (contextGraphId: string) => ({
        contextGraphId,
        legacySyncAllowed: legacySyncAllowed.get(contextGraphId),
      }),
      syncDurableRecoveryContextGraph: async (...args: unknown[]) => {
        recoveryCalls.push(args);
        return { result: { insertedTriples: 3 } };
      },
    });

    const notAttempted = { kind: 'catchup-plane-not-attempted', reason: 'catalog-authoritative' };
    expect((await invokeThroughBridge(agent, 'syncDurable', ['peer-a', 'cg-catalog'])).result)
      .toEqual(notAttempted);
    expect((await invokeThroughBridge(agent, 'syncDurableRecovery', ['peer-a', 'cg-catalog'])).result)
      .toEqual(notAttempted);
    expect(calls.durable).toEqual([]);
    expect(recoveryCalls).toEqual([]);

    await invokeThroughBridge(agent, 'syncDurable', ['peer-a', 'cg-legacy']);
    const recovered = await invokeThroughBridge(agent, 'syncDurableRecovery', ['peer-a', 'cg-legacy']);
    expect(calls.durable).toHaveLength(1);
    expect(recoveryCalls).toHaveLength(1);
    expect(recovered.result).toEqual({ insertedTriples: 3 });
  });

  it('runs both durable bridge paths for an approved private member on the legacy lane', async () => {
    const privateMember = vi.fn(async (id: string) => id === 'cg-private-member');
    const recoveryCalls: unknown[][] = [];
    const { agent, calls } = bridgeAgent({
      resolveRfc64CatalogReceiverAuthorityV1: () => ({ legacySyncAllowed: false }),
      rfc64PrivateRootSwmOnLegacyLaneV1: privateMember,
      syncDurableRecoveryContextGraph: async (...args: unknown[]) => {
        recoveryCalls.push(args);
        return { result: { insertedTriples: 2 } };
      },
    });

    await invokeThroughBridge(agent, 'syncDurable', ['peer-curator', 'cg-private-member']);
    const recovered = await invokeThroughBridge(
      agent, 'syncDurableRecovery', ['peer-curator', 'cg-private-member'],
    );
    expect(calls.durable).toHaveLength(1);
    expect(recoveryCalls).toHaveLength(1);
    expect(recovered.result).toEqual({ insertedTriples: 2 });

    const outsider = await invokeThroughBridge(agent, 'syncDurable', ['peer-curator', 'cg-outsider']);
    expect(outsider.result).toEqual({ kind: 'catchup-plane-not-attempted', reason: 'catalog-authoritative' });
    expect(calls.durable).toHaveLength(1);
    expect(privateMember).toHaveBeenCalledWith('cg-outsider');
  });

  it('uses the agent-owned durable admission decision for both worker paths', async () => {
    const admission = vi.fn(async (id: string) => id === 'cg-approved');
    const recovery = vi.fn(async () => ({ result: { insertedTriples: 2 } }));
    const { agent, calls } = bridgeAgent({
      canUseLegacyDurableSyncForContextGraphV1: admission,
      // A stale bridge-side projection would allow both graphs. The agent's
      // current authenticated decision must win for both worker operations.
      resolveRfc64CatalogReceiverAuthorityV1: () => ({ legacySyncAllowed: true }),
      syncDurableRecoveryContextGraph: recovery,
    });

    const refused = await invokeThroughBridge(agent, 'syncDurable', ['peer', 'cg-refused']);
    const refusedRecovery = await invokeThroughBridge(agent, 'syncDurableRecovery', ['peer', 'cg-refused']);
    expect(refused.result).toEqual({ kind: 'catchup-plane-not-attempted', reason: 'catalog-authoritative' });
    expect(refusedRecovery.result).toEqual(refused.result);
    expect(calls.durable).toEqual([]);
    expect(recovery).not.toHaveBeenCalled();

    await invokeThroughBridge(agent, 'syncDurable', ['peer', 'cg-approved']);
    await invokeThroughBridge(agent, 'syncDurableRecovery', ['peer', 'cg-approved']);
    expect(calls.durable).toHaveLength(1);
    expect(recovery).toHaveBeenCalledOnce();
    expect(admission).toHaveBeenCalledTimes(4);
  });

  it('emits worker pass diagnostics through the parent logger bridge', async () => {
    const info = vi.fn();
    const { agent } = bridgeAgent({ log: { info } });

    const posted = await invokeThroughBridge(
      agent,
      'logCatchupPass',
      ['Catch-up SWM pass 2: 2 -> 3'],
    );

    expect(posted.error).toBeUndefined();
    expect(posted.result).toBeNull();
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]?.[1]).toBe('Catch-up SWM pass 2: 2 -> 3');
  });

  it('reports a peer that advertises only the pooled sync id as sync-capable (#2822)', async () => {
    const { agent } = bridgeAgent({
      // Stale identify: the peer's later pooled pulls merged only the pooled id.
      getPeerProtocols: async () => [PROTOCOL_NETWORK_IDENTITY, PROTOCOL_SYNC_POOLED],
    });

    const posted = await invokeThroughBridge(agent, 'waitForSyncProtocol', ['peer-pooled-only']);

    expect(posted).toMatchObject({ type: 'invoke-result', invokeId: 1, result: true });
  });
});
