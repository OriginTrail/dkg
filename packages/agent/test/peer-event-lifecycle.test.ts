import { stubSelectedSwmRetry } from './_helpers/stub-selected-swm-retry.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PeerSyncSession } from '../src/sync/peer-sync-session.js';
import { describe, expect, it, vi } from 'vitest';
import { createOperationContext, PROTOCOL_NETWORK_IDENTITY, PROTOCOL_STORAGE_ACK, PROTOCOL_SYNC, PROTOCOL_SYNC_POOLED } from '@origintrail-official/dkg-core';
import { NetworkAdmissionCoordinator } from '../src/p2p/network-admission-coordinator.js';
import { DKGAgent } from '../src/index.js';
import { activeRpcRequestAbortSignal, MockChainAdapter } from '@origintrail-official/dkg-chain';
import { asSyncOnConnectTestAgent, allowAllNetworkAdmission } from './_helpers/sync-on-connect-test-fixture.js';
import { createPeerEventFixture, deferred, flushMicrotasks } from './_helpers/peer-event-lifecycle.js';

const PROBE = { protocolsKey: null, connectionKey: null } satisfies Awaited<ReturnType<DKGAgent['getSyncReconcilerProbe']>>;

/** A sync queued by RFC-64 work fetches its pages from a timer, in that work's RPC context. */
async function fetchMetaPageFromRfc64Work(f: Awaited<ReturnType<typeof createPeerEventFixture>>) {
  const page = deferred<Awaited<ReturnType<DKGAgent['fetchSyncPages']>>>();
  await f.dispatcher.runAwaited(async () => {
    setTimeout(() => {
      f.agent.fetchSyncPages(
        createOperationContext('sync'), f.peerId, 'shutdown-cg', false, 'meta',
        'did:dkg:context-graph:shutdown-cg/_meta', Date.now() + 30_000,
      ).then(page.resolve, page.reject);
    }, 0);
  });
  return { page: page.promise };
}

describe('DKGAgent peer lifecycle integration', () => {
  it('accepts bootstrap-authorized recovery before listener registration with ordinary sync and retries disabled', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'dkg-early-bootstrap-session-'));
    const agent = await DKGAgent.create({
      name: 'EarlyBootstrapPeerSession',
      listenHost: '127.0.0.1',
      chainAdapter: new MockChainAdapter(),
      dataDir,
      syncOnConnectEnabled: false,
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
      rfc64PublicCatalogBootstrap: { retryIntervalMs: 0, acceptedPublicPolicies: [] },
    });
    const internal = asSyncOnConnectTestAgent(agent);
    const plan = {
      kind: 'rfc64-authorized-swm-recovery-v1' as const,
      providerPeerId: '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M',
      targets: [{ contextGraphId: 'selected-cg', lane: 'selected-public' as const }],
    };
    const selected = stubSelectedSwmRetry(agent).mockResolvedValue('not-started');
    const ordinary = vi.spyOn(agent, 'trySyncFromPeer').mockResolvedValue('not-started');
    vi.spyOn(agent, 'getSyncReconcilerProbe').mockResolvedValue(PROBE);
    const errors = vi.fn();
    let admitted: boolean | undefined;
    let producerSession: PeerSyncSession | undefined;
    vi.spyOn(agent, 'startRfc64CatalogRuntimeV1').mockImplementation(() => {
      // A fast catalog bootstrap produces an already-authorized plan at this
      // real startup position, before the later connection listeners are installed.
      allowAllNetworkAdmission(internal);
      producerSession = internal.peerSyncSession;
      admitted = agent.queueAuthorizedRfc64SwmRecoveryPlanFromPeerOnConnect(plan, errors, 0);
    });
    try {
      await agent.start();
      expect(admitted).toBe(true);
      expect(internal.peerSyncSession).toBe(producerSession);
      await vi.waitFor(() => expect(selected).toHaveBeenCalledExactlyOnceWith(
        plan.providerPeerId, expect.any(Function), 'on-connect', plan,
      ));
      expect(ordinary).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      await agent.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('rejects direct scheduler admission while stopped and opens a fresh scheduler at restart', async () => {
    const f = await createPeerEventFixture();
    try {
      await f.agent.stop();
      const closed = f.agent.getSyncOnConnectPeerScheduler();
      expect(closed.enqueueOrdinary(f.peerId, () => {}, 0)).toBe(false);
      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, () => {}, 0)).toBe(false);
      await f.agent.start();
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      expect(f.agent.getSyncOnConnectPeerScheduler()).not.toBe(closed);
      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, () => {}, 60_000)).toBe(true);
    } finally { await f.close(); }
  });

  it.each(['live', 'late success', 'late failure'] as const)('owns already-connected startup admission: %s', async (outcome) => {
    const f = await createPeerEventFixture();
    const gate = deferred<boolean>();
    try {
      await f.agent.stop();
      const startNode = f.agent.node.start.bind(f.agent.node);
      let startupPeerPresent = true;
      vi.spyOn(f.agent.node, 'start').mockImplementation(async (...args) => {
        await startNode(...args);
        if (startupPeerPresent) vi.spyOn(f.agent.node.libp2p, 'getPeers').mockReturnValue([f.peer]);
      });
      const admission = vi.spyOn(NetworkAdmissionCoordinator.prototype, 'ensureAdmitted').mockReturnValue(gate.promise);
      const queue = vi.spyOn(f.agent, 'queueSyncFromPeerOnConnect').mockReturnValue(true);
      const warn = vi.spyOn(f.state.log, 'warn').mockImplementation(() => {});
      await f.agent.start();
      expect(admission).toHaveBeenCalledOnce();
      if (outcome !== 'live') {
        startupPeerPresent = false;
        vi.spyOn(f.agent.node.libp2p, 'getPeers').mockReturnValue([]);
        await f.agent.stop();
        await f.agent.start();
      }
      queue.mockClear(); warn.mockClear();
      if (outcome === 'late failure') gate.reject(new Error('old startup admission failure'));
      else gate.resolve(true);
      await flushMicrotasks();
      if (outcome === 'live') expect(queue).toHaveBeenCalledExactlyOnceWith(f.peerId, expect.any(Function));
      else expect(queue).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(f.state.session.snapshot(f.peerId).lastQueued).toBe(0);
      expect(admission).toHaveBeenCalledWith(f.peerId, expect.anything(), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    } finally { gate.resolve(false); await f.close(); }
  });

  it.each([
    { phase: 'probe', reject: false }, { phase: 'probe', reject: true },
    { phase: 'admission', reject: false }, { phase: 'admission', reject: true },
  ] as const)('retires periodic reconciliation at $phase (reject=$reject)', async ({ phase, reject }) => {
    const f = await createPeerEventFixture();
    const probeGate = deferred<typeof PROBE>();
    const admissionGate = deferred<boolean>();
    try {
      const peers = vi.spyOn(f.agent.node.libp2p, 'getPeers').mockReturnValue([f.peer]);
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(false);
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isRejectedPeer').mockReturnValue(false);
      const probe = vi.spyOn(f.agent, 'getSyncReconcilerProbe')
        .mockImplementation(() => phase === 'probe' ? probeGate.promise : Promise.resolve(PROBE));
      const admission = vi.spyOn(f.agent.networkAdmissionCoordinator, 'ensureAdmitted').mockReturnValue(admissionGate.promise);
      const attempt = vi.spyOn(f.agent, 'attemptSyncFromPeerWithReconcilerAccounting').mockResolvedValue('not-started');
      const warn = vi.spyOn(f.state.log, 'warn').mockImplementation(() => {});
      const pass = f.agent.reconcileSyncFromConnectedPeers();
      // Observe a rejection immediately even when the old implementation leaks it.
      const settled = pass.then(() => undefined, (error: unknown) => error);
      await vi.waitFor(() => expect(phase === 'probe' ? probe : admission).toHaveBeenCalledOnce());
      peers.mockReturnValue([]);
      await f.agent.stop();
      await f.agent.start();
      const marker = { failures: 3, nextRetryAt: Date.now() + 60_000, ...PROBE };
      f.state.session.recordBackoff(f.peerId, marker);
      warn.mockClear();
      if (phase === 'probe') {
        if (reject) probeGate.reject(new Error('old reconciler probe failure'));
        else probeGate.resolve(PROBE);
      } else if (reject) admissionGate.reject(new Error('old reconciler admission failure'));
      else admissionGate.resolve(true);
      expect(await settled).toBeUndefined();
      expect(attempt).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(f.state.session.snapshot(f.peerId)).toMatchObject({
        backoff: marker,
        lastSuccessfulSync: undefined,
        lastSyncProgress: undefined,
      });
    } finally { probeGate.resolve(PROBE); admissionGate.resolve(false); await f.close(); }
  });

  it('records the offline boundary so a same-instance restart immediately queues catch-up', async () => {
    const f = await createPeerEventFixture();
    try {
      f.state.session.recordFreshness(f.peerId, {
        successfulAt: Date.now() - 1_000,
        progressAt: Date.now() - 750,
      });
      f.state.session.recordQueued(f.peerId, Date.now() - 500);
      const peers = vi.spyOn(f.agent.node.libp2p, 'getPeers').mockReturnValue([f.peer]);
      await f.agent.stop();
      expect(f.state.session.snapshot(f.peerId)).toMatchObject({
        lastSuccessfulSync: undefined,
        lastSyncProgress: undefined,
        lastQueued: 0,
      });
      peers.mockRestore();
      const disconnected = f.state.disconnectTimestamp(f.peerId);
      expect(disconnected).toBeTypeOf('number');
      await f.agent.start();
      // Stay within ordinary connection flap grace: a node lifetime is different.
      expect(Date.now() - disconnected!).toBeLessThan(15_000);
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, () => {}, 60_000)).toBe(true);
    } finally { await f.close(); }
  });

  it('retires peer-update admission synchronously when stop() begins', async () => {
    const f = await createPeerEventFixture();
    try {
      const update = vi.spyOn(f.agent, 'handlePeerUpdateForSyncRetry');
      f.dispatchUpdate([PROTOCOL_STORAGE_ACK]);
      expect(update).toHaveBeenCalledOnce();
      expect(f.state.knownCorePeerIds.has(f.peerId)).toBe(true);
      update.mockClear().mockImplementation(() => {});
      const stopping = f.agent.stop();
      f.dispatchUpdate();
      await stopping;
      f.dispatchUpdate();
      expect(update).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  // The daemon calls beginShutdown() first and stop() only after its HTTP and
  // publisher drains; the network stays up in between.
  it('starts no sync between beginShutdown() and stop(), and syncs again after a restart', async () => {
    const f = await createPeerEventFixture();
    const admitPeer = () => {
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'ensureAdmitted').mockResolvedValue(true);
    };
    try {
      admitPeer();
      vi.spyOn(f.agent, 'getSyncReconcilerProbe').mockResolvedValue(PROBE);
      const sync = vi.spyOn(f.agent, 'trySyncFromPeer').mockResolvedValue('not-started');
      const queue = vi.spyOn(f.agent, 'queueSyncFromPeerOnConnect');
      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, () => {}, 0)).toBe(true);
      queue.mockClear();

      f.agent.beginShutdown();
      f.state.session.markSkipped(f.peerId);
      f.dispatchUpdate();
      f.openConnection();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(f.agent.node.isStarted).toBe(true);
      expect(sync).not.toHaveBeenCalled();
      expect(queue).not.toHaveBeenCalled();
      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, () => {}, 0)).toBe(false);
      await f.agent.reconcileSyncFromConnectedPeers();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sync).not.toHaveBeenCalled();

      await f.agent.stop();
      await f.agent.start();
      admitPeer();
      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, () => {}, 0)).toBe(true);
      await vi.waitFor(() => expect(sync).toHaveBeenCalledOnce());
    } finally { await f.close(); }
  });

  it('keeps ACK candidates current between beginShutdown() and stop()', async () => {
    const f = await createPeerEventFixture();
    try {
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'verifiedSameNetworkPeerIds').mockReturnValue(new Set([f.peerId]));
      f.dispatchUpdate([PROTOCOL_STORAGE_ACK]);
      f.agent.beginShutdown();
      expect(f.agent.getACKCandidatePeers()).toContain(f.peerId);
      f.dispatchUpdate([PROTOCOL_SYNC]);
      expect(f.agent.getACKCandidatePeers()).not.toContain(f.peerId);
      f.dispatchUpdate([PROTOCOL_STORAGE_ACK]);
      expect(f.agent.getACKCandidatePeers()).toContain(f.peerId);
      // A later connection of this peer starts without the evidence of the closed one.
      vi.spyOn(f.agent.node.libp2p, 'getPeers').mockReturnValue([]);
      f.dispatchClose();
      expect(f.state.knownCorePeerIds.has(f.peerId)).toBe(false);
    } finally { await f.close(); }
  });

  it('starts no shared-memory phase of a running sync once shutdown begins', async () => {
    const f = await createPeerEventFixture();
    const discovery = deferred<number>();
    try {
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      vi.spyOn(f.agent, 'getPeerProtocols').mockResolvedValue([PROTOCOL_SYNC]);
      const discover = vi.spyOn(f.agent, 'discoverContextGraphsFromStore').mockReturnValue(discovery.promise);
      const sharedMemory = vi.spyOn(f.agent, 'planSharedMemorySyncContextGraphs');
      const settled = f.agent.trySyncFromPeer(f.peerId).then(() => 'synced', () => 'ended');
      await vi.waitFor(() => expect(discover).toHaveBeenCalledOnce());
      f.agent.beginShutdown();
      discovery.resolve(0);
      expect(await settled).toBe('ended');
      expect(sharedMemory).not.toHaveBeenCalled();
    } finally { discovery.resolve(0); await f.close(); }
  });

  it('does not retry a sync page whose request can no longer be built at shutdown', async () => {
    const f = await createPeerEventFixture();
    try {
      // The EVM adapter checks its caller's signal like this before it reads.
      const identity = vi.spyOn(f.chain, 'getIdentityId').mockImplementation(async () => {
        activeRpcRequestAbortSignal()?.throwIfAborted();
        return 0n;
      });
      const send = vi.spyOn(f.agent.messenger, 'sendToPeer');
      const { page } = await fetchMetaPageFromRfc64Work(f);
      f.agent.beginShutdown();
      await expect(page).rejects.toMatchObject({
        name: 'AbortError', message: 'RFC-64 background dispatcher is closing',
      });
      expect(identity).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  it('still retries a sync page lost at shutdown while its request can be built', async () => {
    const f = await createPeerEventFixture();
    const firstSend = deferred<Uint8Array>();
    try {
      vi.spyOn(f.agent, 'buildSyncRequest').mockResolvedValue(new Uint8Array([1]));
      const rpcContextEnded: Array<boolean | undefined> = [];
      const send = vi.spyOn(f.agent.messenger, 'sendToPeer').mockImplementation(() => {
        rpcContextEnded.push(activeRpcRequestAbortSignal()?.aborted);
        return rpcContextEnded.length === 1 ? firstSend.promise : Promise.resolve(new Uint8Array());
      });
      const { page } = await fetchMetaPageFromRfc64Work(f);
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      f.agent.beginShutdown();
      firstSend.reject(new Error('stream reset'));
      await expect(page).resolves.toMatchObject({ completed: true });
      expect(rpcContextEnded).toEqual([false, true]);
    } finally { firstSend.resolve(new Uint8Array()); await f.close(); }
  });

  it('retains core evidence across one close, then evicts it on the last close', async () => {
    const f = await createPeerEventFixture();
    try {
      f.dispatchUpdate([PROTOCOL_STORAGE_ACK]);
      expect(f.state.knownCorePeerIds.has(f.peerId)).toBe(true);
      const peers = vi.spyOn(f.agent.node.libp2p, 'getPeers');
      f.dispatchClose();
      expect(f.state.knownCorePeerIds.has(f.peerId)).toBe(true);
      peers.mockReturnValue([]);
      f.dispatchClose();
      expect(f.state.knownCorePeerIds.has(f.peerId)).toBe(false);
      f.dispatchUpdate([PROTOCOL_STORAGE_ACK]);
      expect(f.state.knownCorePeerIds.has(f.peerId)).toBe(false);
      peers.mockReturnValue([f.peer]);
      f.dispatchUpdate([PROTOCOL_SYNC]);
      expect(f.agent.getACKCandidatePeers()).not.toContain(f.peerId);
    } finally { await f.close(); }
  });

  it('observes identify and retries sync for a peer visible only through a live connection', async () => {
    const f = await createPeerEventFixture();
    try {
      vi.spyOn(f.agent.node.libp2p, 'getPeers').mockReturnValue([]);
      const connections = vi.spyOn(f.agent.node.libp2p, 'getConnections').mockReturnValue(
        [{ remotePeer: f.peer }] as unknown as ReturnType<typeof f.agent.node.libp2p.getConnections>,
      );
      vi.spyOn(f.agent, 'ensurePeerAdmittedForRecovery').mockResolvedValue(true);
      vi.spyOn(f.agent, 'getSyncReconcilerProbe').mockResolvedValue(PROBE);
      const attempt = vi.spyOn(f.agent, 'attemptSyncFromPeerWithReconcilerAccounting')
        .mockResolvedValue('not-started');
      f.state.session.markSkipped(f.peerId);

      f.dispatchUpdate([PROTOCOL_STORAGE_ACK, PROTOCOL_SYNC]);
      await vi.waitFor(() => expect(attempt).toHaveBeenCalledOnce());
      expect(f.state.knownCorePeerIds.has(f.peerId)).toBe(true);
      expect(attempt).toHaveBeenCalledWith(f.peerId, PROBE, 'on-connect');

      connections.mockReturnValue([]);
      f.dispatchClose();
      f.dispatchUpdate([PROTOCOL_STORAGE_ACK, PROTOCOL_SYNC]);
      expect(f.state.knownCorePeerIds.has(f.peerId)).toBe(false);
    } finally { await f.close(); }
  });

  it('retries sync once when peer:update adds only the pooled sync id (#2822)', async () => {
    const f = await createPeerEventFixture();
    try {
      vi.spyOn(f.agent, 'ensurePeerAdmittedForRecovery').mockResolvedValue(true);
      vi.spyOn(f.agent, 'getSyncReconcilerProbe').mockResolvedValue(PROBE);
      const attempt = vi.spyOn(f.agent, 'attemptSyncFromPeerWithReconcilerAccounting')
        .mockResolvedValue('not-started');
      f.state.session.markSkipped(f.peerId);

      // Stale identify: inbound pooled pulls merge only the pooled id.
      f.dispatchUpdate([PROTOCOL_NETWORK_IDENTITY, PROTOCOL_SYNC_POOLED]);
      await vi.waitFor(() => expect(attempt).toHaveBeenCalledOnce());
      expect(attempt).toHaveBeenCalledWith(f.peerId, PROBE, 'on-connect');
      expect(f.state.session.isSkipped(f.peerId)).toBe(false);

      // The retry consumed the skip marker, so a repeat update is a no-op.
      f.dispatchUpdate([PROTOCOL_NETWORK_IDENTITY, PROTOCOL_SYNC_POOLED]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await flushMicrotasks();
      expect(attempt).toHaveBeenCalledOnce();
    } finally { await f.close(); }
  });

  it.each([
    { name: 'admission', gate: 'admission', reject: false },
    { name: 'admission abort', gate: 'admission', reject: true },
    { name: 'timer', gate: 'timer', reject: false },
    { name: 'probe', gate: 'probe', reject: false },
    { name: 'probe abort', gate: 'probe', reject: true },
  ] as const)('does not resume peer-update work after shutdown at $name', async (scenario) => {
    const f = await createPeerEventFixture();
    const admissionGate = deferred<boolean>();
    const probeGate = deferred<typeof PROBE>();
    try {
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(false);
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isRejectedPeer').mockReturnValue(false);
      const admission = vi.spyOn(f.agent.networkAdmissionCoordinator, 'ensureAdmitted')
        .mockImplementation((_peer, _ctx, options) => {
          if (scenario.gate === 'admission' && scenario.reject) {
            options?.signal?.addEventListener('abort', () => admissionGate.reject(new Error('admission cancelled')), { once: true });
          }
          return scenario.gate === 'admission' ? admissionGate.promise : Promise.resolve(true);
        });
      const probe = vi.spyOn(f.agent, 'getSyncReconcilerProbe').mockReturnValue(probeGate.promise);
      const attempt = vi.spyOn(f.agent, 'attemptSyncFromPeerWithReconcilerAccounting').mockResolvedValue('not-started');
      f.state.session.markSkipped(f.peerId);
      f.dispatchUpdate();
      await flushMicrotasks();
      expect(admission).toHaveBeenCalledOnce();
      if (scenario.gate === 'probe') await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
      const stopping = f.agent.stop();
      admissionGate.resolve(true);
      if (scenario.gate === 'probe' && scenario.reject) probeGate.reject(new Error('probe cancelled'));
      else probeGate.resolve(PROBE);
      await stopping;
      await new Promise((resolve) => setTimeout(resolve, 0));
      await flushMicrotasks();
      expect(attempt).not.toHaveBeenCalled();
      if (scenario.gate !== 'probe') expect(probe).not.toHaveBeenCalled();
      expect(admission.mock.calls[0][2]?.signal?.aborted).toBe(true);
    } finally {
      admissionGate.resolve(false);
      probeGate.resolve(PROBE);
      await f.close();
    }
  });

  it.each(['admission', 'probe'] as const)('reports an unexpected peer-update %s failure without attempting sync', async (stage) => {
    const f = await createPeerEventFixture();
    try {
      const failure = new Error(`${stage} fixture failure`);
      const admission = vi.spyOn(f.agent, 'ensurePeerAdmittedForRecovery');
      if (stage === 'admission') admission.mockRejectedValue(failure);
      else admission.mockResolvedValue(true);
      const probe = vi.spyOn(f.agent, 'getSyncReconcilerProbe').mockRejectedValue(failure);
      const attempt = vi.spyOn(f.agent, 'attemptSyncFromPeerWithReconcilerAccounting').mockResolvedValue('not-started');
      const warn = vi.spyOn(f.state.log, 'warn').mockImplementation(() => {});
      f.state.session.markSkipped(f.peerId);
      f.dispatchUpdate();
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(
        expect.anything(), `Sync retry after peer:update failed for ${f.peerId.slice(-8)}: ${failure.message}`,
      ));
      expect(attempt).not.toHaveBeenCalled();
      expect(f.state.session.isSkipped(f.peerId)).toBe(stage === 'admission');
      if (stage === 'admission') expect(probe).not.toHaveBeenCalled();
      else expect(probe).toHaveBeenCalledOnce();
    } finally { await f.close(); }
  });
});
