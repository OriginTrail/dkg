import { describe, expect, it, vi } from 'vitest';
import { bridgeAgent, invokeThroughBridge } from './_helpers/catchup-bridge.js';
import { PROTOCOL_NETWORK_IDENTITY, PROTOCOL_SYNC_POOLED } from '@origintrail-official/dkg-core';

vi.mock('node:worker_threads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:worker_threads')>()),
  Worker: (await import('./_helpers/catchup-worker.js')).WorkerMock,
}));

// The real admission predicate, so bridge doubles select through the agent's
// own filter rather than a test copy of it.
const { DKGAgent: RealDKGAgent, skippedDurableSync } = await import('@origintrail-official/dkg-agent');
describe('WorkerCatchupRunner agent bridge', () => {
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

  it.each([
    { graph: 'private', isPrivate: true, includeSharedMemory: true, steps: ['connect cg-owner', 'resolve'] },
    { graph: 'private', isPrivate: true, includeSharedMemory: false, steps: ['resolve'] },
    { graph: 'public', isPrivate: false, includeSharedMemory: true, steps: ['resolve'] },
  ])('connects to the owner first only for shared memory of a private graph ($graph, $includeSharedMemory)', async (input) => {
    const steps: string[] = [];
    const { agent } = bridgeAgent({
      isPrivateContextGraph: async () => input.isPrivate,
      connectPrivateGraphOwner: async (contextGraphId: string) => { steps.push(`connect ${contextGraphId}`); },
      resolveSyncPeerWithProvenance: async () => {
        steps.push('resolve');
        return { peerId: 'peer-owner', provenance: 'registry' };
      },
    });
    await invokeThroughBridge(agent, 'prepareCatchup', ['cg-owner', input.includeSharedMemory]);
    expect(steps).toEqual(input.steps);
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
    }, id => legacySyncAllowed.get(id) === true);

    const notAttempted = skippedDurableSync('catalog-authoritative');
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
    }, privateMember);

    await invokeThroughBridge(agent, 'syncDurable', ['peer-curator', 'cg-private-member']);
    const recovered = await invokeThroughBridge(
      agent, 'syncDurableRecovery', ['peer-curator', 'cg-private-member'],
    );
    expect(calls.durable).toHaveLength(1);
    expect(recoveryCalls).toHaveLength(1);
    expect(recovered.result).toEqual({ insertedTriples: 2 });

    const outsider = await invokeThroughBridge(agent, 'syncDurable', ['peer-curator', 'cg-outsider']);
    expect(outsider.result).toEqual(skippedDurableSync('catalog-authoritative'));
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
    }, admission);

    const refused = await invokeThroughBridge(agent, 'syncDurable', ['peer', 'cg-refused']);
    const refusedRecovery = await invokeThroughBridge(agent, 'syncDurableRecovery', ['peer', 'cg-refused']);
    expect(refused.result).toEqual(skippedDurableSync('catalog-authoritative'));
    expect(refusedRecovery.result).toEqual(refused.result);
    expect(calls.durable).toEqual([]);
    expect(recovery).not.toHaveBeenCalled();

    await invokeThroughBridge(agent, 'syncDurable', ['peer', 'cg-approved']);
    await invokeThroughBridge(agent, 'syncDurableRecovery', ['peer', 'cg-approved']);
    expect(calls.durable).toHaveLength(1);
    expect(recovery).toHaveBeenCalledOnce();
    expect(recovery).toHaveBeenCalledWith('cg-approved', { candidatePeerIds: ['peer'], candidatesAreSyncCapable: true, callerWaits: true });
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
