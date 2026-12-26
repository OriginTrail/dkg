import { stubSelectedSwmRetry } from './_helpers/stub-selected-swm-retry.js';
import { describe, expect, it, vi } from 'vitest';
import { PROTOCOL_SYNC } from '@origintrail-official/dkg-core';
import { PeerQueueRetries } from '../src/sync/on-connect/attempt-accounting.js';
import { asSyncOnConnectTestAgent, createSyncOnConnectPeerJobRunnerForTest } from './_helpers/sync-on-connect-test-fixture.js';
import { DKGAgent } from '../src/index.js';
import { PeerCapabilityRegistry } from '../src/p2p/peer-capability.js';
import {
  InMemoryPeerSyncLease, SyncOnConnectPostSyncError,
  runSyncOnConnect,
  runSelectedSharedMemoryRetry,
  type SyncOnConnectInput,
} from '../src/sync/on-connect/sync-on-connect.js';
import { createPeerEventFixture, deferred, flushMicrotasks } from './_helpers/peer-event-lifecycle.js';

const PROBE = { protocolsKey: null, connectionKey: null } satisfies Awaited<ReturnType<DKGAgent['getSyncReconcilerProbe']>>;

describe('peer sync session lifecycle', () => {
  it.each([
    { phase: 'durable', reject: false }, { phase: 'durable', reject: true },
    { phase: 'discovered', reject: false }, { phase: 'discovered', reject: true },
    { phase: 'ordinary', reject: false }, { phase: 'ordinary', reject: true },
    { phase: 'selected', reject: false }, { phase: 'selected', reject: true },
  ] as const)('fences real $phase transfer continuations (reject=$reject)', async ({ phase, reject }) => {
    const controller = new AbortController();
    const gate = deferred<number>();
    const entered = deferred<void>();
    const syncingPeers = new InMemoryPeerSyncLease();
    const transfer = async () => { entered.resolve(); return gate.promise; };
    let discovered = false;
    const sync = vi.fn(async (_peer: string, cgs?: string[]) => {
      if (phase === 'durable' || (phase === 'discovered' && cgs?.includes('new'))) return transfer();
      return 1;
    });
    const refresh = vi.fn(async () => {});
    const discover = vi.fn(async () => { discovered = true; return 1; });
    const ordinary = vi.fn(transfer);
    const log = vi.fn();
    const account = vi.fn();
    const context: SyncOnConnectInput = {
      signal: controller.signal, remotePeer: 'peer', syncingPeers,
      getPeerProtocols: async () => [PROTOCOL_SYNC], peerCapabilities: new PeerCapabilityRegistry(),
      getSyncContextGraphs: () => phase === 'discovered' && discovered ? ['initial', 'new'] : ['initial'],
      getDurableSyncContextGraphs: () => ['initial'], syncFromPeer: sync,
      refreshMetaSyncedFlags: refresh, discoverContextGraphsFromStore: discover,
      ordinarySharedMemoryLane: { resolveWork: () => ({ contextGraphIds: ['ordinary'], syncFromPeer: ordinary }) },
      logInfo: log, onSyncAccounting: account,
    };
    const attempt = phase === 'selected' ? runSelectedSharedMemoryRetry({
      signal: controller.signal, remotePeer: 'peer', syncingPeers,
      getPeerProtocols: context.getPeerProtocols, logInfo: log, onSyncAccounting: account,
      selectedSharedMemoryLane: { admitWork: () => ({
        contextGraphIds: ['selected'],
        syncFromPeer: async () => ({
          kind: 'selected-shared-memory',
          requestedScope: { kind: 'selected-public', targets: [{ contextGraphId: 'selected', lane: 'selected-public' }] },
          scopeComplete: true, selectedScopeComplete: true,
          targetDiagnostics: { selectedPublic: { completed: 1, total: 1 }, ordinaryPrivate: { completed: 0, total: 0 } },
          shared: {
            insertedTriples: await transfer(), fetchedMetaTriples: 0, fetchedDataTriples: 1,
            insertedMetaTriples: 0, insertedDataTriples: 1, bytesReceived: 1,
            resumedPhases: 0, timedOutPhases: 0, completedPhases: 1, checkpointAdvances: 0,
            emptyResponses: 0, droppedDataTriples: 0, failedPeers: 0, failedPhases: 0,
            deniedPhases: 0, backoffWorthyFailures: 0, deferredBackpressure: 0,
          },
        }),
      }) },
    }) : runSyncOnConnect(context);
    const settled = attempt.then(() => undefined, (error: unknown) => error);
    await entered.promise;
    expect(syncingPeers.isHeld('peer')).toBe(true);
    controller.abort();
    for (const callback of [sync, refresh, discover, ordinary, log, account]) callback.mockClear();
    if (reject) gate.reject(new Error('retired transfer failed'));
    else gate.resolve(1);
    expect(await settled).toBeInstanceOf(Error);
    for (const callback of [sync, refresh, discover, ordinary, log, account]) expect(callback).not.toHaveBeenCalled();
    expect(syncingPeers.activeCount).toBe(0);
  });

  it('keeps active-peer ownership separate when old work settles after a new lifetime starts', async () => {
    const f = await createPeerEventFixture();
    const oldGate = deferred<string[]>();
    const newGate = deferred<string[]>();
    try {
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      const protocols = vi.spyOn(f.agent, 'getPeerProtocols')
        .mockReturnValueOnce(oldGate.promise).mockReturnValueOnce(newGate.promise);
      const oldAttempt = f.agent.trySyncFromPeer(f.peerId).catch(() => undefined);
      await f.agent.stop();
      await f.agent.start();
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      const newAttempt = f.agent.trySyncFromPeer(f.peerId);
      expect(protocols).toHaveBeenCalledTimes(2);
      oldGate.resolve([]);
      await oldAttempt;
      await expect(f.agent.trySyncFromPeer(f.peerId)).resolves.toBe('already-syncing');
      expect(protocols).toHaveBeenCalledTimes(2);
      newGate.resolve([]);
      await expect(newAttempt).resolves.toBe('skipped-no-sync');
    } finally { oldGate.resolve([]); newGate.resolve([]); await f.close(); }
  });

  it('cancels queued catch-up synchronously before slow shutdown and permits a new queue after restart', async () => {
    const f = await createPeerEventFixture();
    const gate = deferred<void>();
    try {
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      vi.spyOn(f.agent, 'getSyncReconcilerProbe').mockResolvedValue(PROBE);
      const attempt = vi.spyOn(f.agent, 'trySyncFromPeer').mockResolvedValue('synced');
      vi.spyOn(f.agent, 'drainCoreHostRecordings').mockReturnValueOnce(gate.promise);
      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, () => {}, 10)).toBe(true);
      const stopping = f.agent.stop();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(attempt).not.toHaveBeenCalled();
      gate.resolve();
      await stopping;
      await f.agent.start();
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, () => {}, 0)).toBe(true);
      await vi.waitFor(() => expect(attempt).toHaveBeenCalledOnce());
    } finally { gate.resolve(); await f.close(); }
  });

  it('retires connection-close bookkeeping synchronously before slow shutdown', async () => {
    const f = await createPeerEventFixture();
    const gate = deferred<void>();
    let now = 1_000;
    try {
      vi.spyOn(f.agent.node.libp2p, 'getPeers').mockReturnValue([]);
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      f.dispatchClose();
      expect(f.state.disconnectTimestamp(f.peerId)).toBe(1_000);

      vi.spyOn(f.agent, 'drainCoreHostRecordings').mockReturnValueOnce(gate.promise);
      now = 2_000;
      const stopping = f.agent.stop();
      expect(f.state.session.isActive()).toBe(false);

      f.dispatchClose();
      expect(f.state.disconnectTimestamp(f.peerId)).toBe(1_000);

      gate.resolve();
      await stopping;
    } finally {
      gate.resolve();
      await f.close();
    }
  });

  it.each([
    { entry: 'scheduler', disposition: 'clear' },
    { entry: 'scheduler', disposition: 'retry' },
    { entry: 'peer-update', disposition: 'clear' },
    { entry: 'peer-update', disposition: 'retry' },
  ] as const)('discards late $entry $disposition accounting across node lifetimes', async ({ entry, disposition }) => {
    const f = await createPeerEventFixture();
    const gate = deferred<void>();
    const entered = deferred<void>();
    try {
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      vi.spyOn(f.agent, 'getSyncReconcilerProbe').mockResolvedValue(PROBE);
      const attempt = vi.spyOn(f.agent, 'trySyncFromPeer').mockImplementationOnce(async (_peer, account) => {
        entered.resolve();
        await gate.promise;
        account?.(disposition === 'clear'
          ? { fresh: true, progress: true, reconcilerDisposition: 'clear' }
          : { fresh: false, progress: true, reconcilerDisposition: 'retry' });
        return 'synced';
      }).mockResolvedValue('synced');
      vi.spyOn(f.agent, 'isPeerConnectedForSyncBackoff').mockReturnValue(true);
      if (entry === 'scheduler') f.agent.queueSyncFromPeerOnConnect(f.peerId, () => {}, 0);
      else { f.state.session.markSkipped(f.peerId); f.dispatchUpdate(); }
      await entered.promise;
      await f.agent.stop();
      await f.agent.start();
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      gate.resolve();
      await flushMicrotasks();
      expect(f.state.session.snapshot(f.peerId)).toMatchObject({
        lastSuccessfulSync: undefined,
        lastSyncProgress: undefined,
        backoff: undefined,
      });
      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, () => {}, 0)).toBe(true);
      await vi.waitFor(() => expect(attempt).toHaveBeenCalledTimes(2));
    } finally { gate.resolve(); await f.close(); }
  });

  it('does not mark a peer skipped when an old protocol lookup settles after restart', async () => {
    const f = await createPeerEventFixture();
    const gate = deferred<string[]>();
    try {
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      const protocols = vi.spyOn(f.agent, 'getPeerProtocols').mockReturnValueOnce(gate.promise);
      const oldAttempt = f.agent.trySyncFromPeer(f.peerId).catch(() => undefined);
      expect(protocols).toHaveBeenCalledOnce();
      await f.agent.stop();
      await f.agent.start();
      gate.resolve([]);
      await oldAttempt;
      expect(f.state.session.snapshot(f.peerId)).toMatchObject({
        skippedNoSync: false,
        lastSyncProgress: undefined,
      });
    } finally { gate.resolve([]); await f.close(); }
  });

  it('clears freshness and cooldown state for a peer absent from the stop-time connection list', async () => {
    const f = await createPeerEventFixture();
    try {
      vi.spyOn(f.agent.node.libp2p, 'getPeers').mockReturnValue([]);
      const now = Date.now();
      f.state.session.recordFreshness(f.peerId, {
        successfulAt: now,
        progressAt: now,
      });
      f.state.session.recordQueued(f.peerId, now);
      f.state.session.recordBackoff(
        f.peerId,
        { failures: 1, nextRetryAt: now + 60_000, ...PROBE },
      );
      expect(f.agent.node.libp2p.getPeers()).not.toContainEqual(f.peer);
      await f.agent.stop();
      expect(f.state.session.snapshot(f.peerId)).toMatchObject({
        lastSuccessfulSync: undefined,
        lastSyncProgress: undefined,
        lastQueued: 0,
        backoff: undefined,
      });
      expect(f.state.disconnectTimestamp(f.peerId)).toBeUndefined();
      await f.agent.start();
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, () => {}, 60_000)).toBe(true);
    } finally { await f.close(); }
  });

  it('admits one authority-scope catch-up despite freshness, cooldown, and backoff', async () => {
    const f = await createPeerEventFixture();
    try {
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      vi.spyOn(f.agent, 'getSyncReconcilerProbe').mockResolvedValue(PROBE);
      vi.spyOn(f.agent, 'trySyncFromPeer').mockResolvedValue('synced');
      const now = Date.now();
      f.state.session.recordFreshness(f.peerId, {
        successfulAt: now,
        progressAt: now,
      });
      f.state.session.recordQueued(f.peerId, now);
      f.state.session.recordBackoff(
        f.peerId,
        { failures: 3, nextRetryAt: now + 60_000, ...PROBE },
      );

      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, () => {}, 0)).toBe(false);
      expect(f.agent.queueSyncFromPeerOnConnect(
        f.peerId,
        () => {},
        0,
        { authorityCatchup: { contextGraphIds: null } },
      )).toBe(true);
      expect(f.state.session.snapshot(f.peerId).backoff).toBeUndefined();
    } finally { await f.close(); }
  });

  it('applies new authority to a covering delayed connection during backoff', async () => {
    const f = await createPeerEventFixture();
    try {
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      vi.spyOn(f.agent, 'getSyncReconcilerProbe').mockResolvedValue(PROBE);
      const sync = vi.spyOn(f.agent, 'trySyncFromPeer').mockResolvedValue('synced');
      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, vi.fn(), 20)).toBe(true);
      f.state.session.recordBackoff(f.peerId, { failures: 2, nextRetryAt: Date.now() + 60_000, ...PROBE });
      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, vi.fn(), 20,
        { authorityCatchup: { contextGraphIds: new Set(['cg-a']) } })).toBe(false);
      expect(f.state.session.snapshot(f.peerId).backoff).toBeUndefined();
      await vi.waitFor(() => expect(sync).toHaveBeenCalledOnce());
      expect(sync.mock.calls[0]?.[3]).toBeNull();
    } finally { await f.close(); }
  });

  it.each(['1', '4', 'second-failure', 'late'])('preserves retry ownership across rollover when the next graph is %s', async nextGraph => {
    const f = await createPeerEventFixture();
    try {
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      vi.spyOn(f.agent, 'isPeerConnectedForSyncBackoff').mockReturnValue(true);
      const order: string[] = [];
      // The peer reconnects between the two runners.
      vi.spyOn(f.agent, 'getSyncReconcilerProbe').mockImplementation(async () => (
        { ...PROBE, connectionKey: order.length < 3 ? 'first' : 'second' }));
      const errors = vi.fn();
      const queue = (id: string) => f.agent.queueSyncFromPeerOnConnect(f.peerId, errors, 0,
        { authorityCatchup: { contextGraphIds: new Set([id]) } });
      const plan = { kind: 'rfc64-authorized-swm-recovery-v1', providerPeerId: f.peerId,
        targets: [{ contextGraphId: 'exact', lane: 'selected-public' }] } as const;
      const admissions: boolean[] = [];
      let observedBackoff = false;
      stubSelectedSwmRetry(f.agent).mockImplementation(async (_id, account, _source, exact) => {
        if (nextGraph === 'late') admissions.push(queue('5'));
        observedBackoff = !!f.state.session.snapshot(f.peerId).backoff;
        order.push(exact?.targets[0]?.contextGraphId ?? 'unexpected');
        account?.({ reconcilerDisposition: 'clear', fresh: false, progress: false });
        return 'synced';
      });
      vi.spyOn(f.agent, 'trySyncFromPeer').mockImplementation(async (_id, account, _source, ids) => {
        order.push([...(ids ?? [])].join(','));
        if (order.length <= 3) admissions.push(queue(order.length === 3 ? nextGraph : String(order.length + 1)));
        if (order.length === 3) admissions.push(f.agent.queueSyncFromPeerOnConnect(f.peerId, errors, 0, { rfc64RecoveryPlan: plan }));
        account?.({ reconcilerDisposition: order.length === 1 || (order.length === 5 && nextGraph === 'second-failure') ? 'retry' : 'clear', fresh: false, progress: false });
        return 'synced';
      });
      expect(queue('1')).toBe(true);
      await vi.waitFor(() => expect(f.agent.getSyncOnConnectPeerScheduler().size).toBe(0));
      expect(admissions).toEqual(Array(nextGraph === 'late' ? 5 : 4).fill(true));
      expect(errors).not.toHaveBeenCalled();
      expect(observedBackoff).toBe(true);
      expect(order).toEqual(['1', '2', '3', 'exact', nextGraph === 'late' ? 'late,5' : nextGraph]);
      const retry = f.state.session.snapshot(f.peerId).backoff;
      if (nextGraph === '1') expect(retry).toBeUndefined();
      else expect(retry).toMatchObject(nextGraph === 'second-failure'
        ? { failures: 2, connectionKey: 'second' } : { failures: 1, connectionKey: 'first' });
    } finally { await f.close(); }
  });

  it('holds new connection and exact work back once a rollover has committed backoff', async () => {
    const f = await createPeerEventFixture();
    try {
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      vi.spyOn(f.agent, 'isPeerConnectedForSyncBackoff').mockReturnValue(true);
      vi.spyOn(f.agent, 'getSyncReconcilerProbe').mockResolvedValue(PROBE);
      const errors = vi.fn();
      const queue = (options: Parameters<DKGAgent['queueSyncFromPeerOnConnect']>[3]) =>
        f.agent.queueSyncFromPeerOnConnect(f.peerId, errors, 0, options);
      const authority = (id: string) => queue({ authorityCatchup: { contextGraphIds: new Set([id]) } });
      const plan = { kind: 'rfc64-authorized-swm-recovery-v1', providerPeerId: f.peerId,
        targets: [{ contextGraphId: 'exact', lane: 'selected-public' }] } as const;
      const seen: unknown[] = [];
      let during: { connect: boolean; exact: boolean; authority: boolean } | undefined;
      vi.spyOn(f.agent, 'trySyncFromPeer').mockImplementation(async (_id, account, _source, ids) => {
        seen.push(ids && [...ids].join(','));
        if (seen.length <= 3) authority(String(seen.length + 1));
        else if (!during) during = {
          connect: queue({}), exact: queue({ rfc64RecoveryPlan: plan }), authority: authority('5'),
        };
        account?.({ reconcilerDisposition: seen.length === 1 ? 'retry' : 'clear', fresh: false, progress: false });
        return 'synced';
      });
      expect(authority('1')).toBe(true);
      await vi.waitFor(() => expect(f.agent.getSyncOnConnectPeerScheduler().size).toBe(0));
      expect(during).toEqual({ connect: false, exact: false, authority: true });
      expect(seen).toEqual(['1', '2', '3', '4', '5']);
      expect(f.state.session.snapshot(f.peerId).backoff).toMatchObject({ failures: 1 });
    } finally { await f.close(); }
  });

  it('cannot upgrade an already-syncing skip to whole-peer freshness', async () => {
    const f = await createPeerEventFixture();
    try {
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      vi.spyOn(f.agent, 'getSyncReconcilerProbe').mockResolvedValue(PROBE);
      const errors = vi.fn();
      const scopes: unknown[] = [];
      vi.spyOn(f.agent, 'trySyncFromPeer').mockImplementation(async (_id, account, _source, ids) => {
        scopes.push(ids);
        if (!ids) {
          f.agent.queueSyncFromPeerOnConnect(f.peerId, errors, 0,
            { authorityCatchup: { contextGraphIds: new Set(['A']) } });
          return 'already-syncing';
        }
        account?.({ reconcilerDisposition: 'clear', fresh: true, progress: true });
        return 'synced';
      });
      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, errors, 0)).toBe(true);
      await vi.waitFor(() => expect(f.agent.getSyncOnConnectPeerScheduler().size).toBe(0));
      expect(scopes).toEqual([null, new Set(['A'])]);
      expect(errors).not.toHaveBeenCalled();
      expect(f.state.session.snapshot(f.peerId)).toMatchObject({
        lastSuccessfulSync: undefined, lastSyncProgress: undefined,
      });
    } finally { await f.close(); }
  });

  it.each([
    ['ordinary-private', 'A', false], ['ordinary-private', 'B', false], ['selected-public', 'A', false],
    ['selected-public', 'A', true], ['selected-public', 'B', true],
  ] as const)('retires only the admitted selected target on rollover to %s:%s (automatic %s)', async (lane, contextGraphId, automatic) => {
    const f = await createPeerEventFixture();
    try {
      const agent = asSyncOnConnectTestAgent(f.agent);
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      vi.spyOn(f.agent, 'isPeerConnectedForSyncBackoff').mockReturnValue(true);
      vi.spyOn(f.agent, 'getSyncReconcilerProbe').mockResolvedValue(PROBE);
      vi.spyOn(f.agent, 'getPeerProtocols').mockResolvedValue([PROTOCOL_SYNC]);
      vi.spyOn(agent.rfc64SwmRecoveryCoordinatorV1, 'revalidate').mockImplementation(plan => plan);
      if (automatic) {
        agent.config.syncOnConnectEnabled = true;
        agent.config.syncSharedMemoryOnConnect = true;
        vi.spyOn(agent, 'selectedSwmBootstrapContextGraphIdsForPeer').mockReturnValue(['A']);
        vi.spyOn(agent.rfc64SwmRecoveryCoordinatorV1, 'admitSelectedPublic').mockReturnValue(true);
        vi.spyOn(f.agent, 'trySyncFromPeer').mockResolvedValue('not-started');
      }
      const requested = { kind: 'rfc64-authorized-swm-recovery-v1', providerPeerId: f.peerId,
        targets: [{ contextGraphId: 'A', lane: 'ordinary-private' }] } as const;
      const transfer = vi.spyOn(f.agent, 'syncSelectedSharedMemoryFromPeerDetailed')
        .mockRejectedValueOnce(new Error('transfer interrupted'))
        .mockImplementation(async (_peer, _ids, options) => {
          if (options.requestedScope.kind !== 'rfc64-recovery-plan') throw new Error('Expected exact recovery');
          const active = Number(lane === 'selected-public');
          return {
            kind: 'selected-shared-memory', requestedScope: options.requestedScope,
            scopeComplete: true, selectedScopeComplete: true,
            targetDiagnostics: { selectedPublic: { completed: active, total: active }, ordinaryPrivate: { completed: 1 - active, total: 1 - active } },
            shared: {
              insertedTriples: 1, fetchedMetaTriples: 0, fetchedDataTriples: 1, insertedMetaTriples: 0,
              insertedDataTriples: 1, bytesReceived: 1, resumedPhases: 0, timedOutPhases: 0, completedPhases: 1,
              checkpointAdvances: 0, emptyResponses: 0, droppedDataTriples: 0, failedPeers: 0, failedPhases: 0,
              deniedPhases: 0, backoffWorthyFailures: 0, deferredBackpressure: 0,
            },
          };
        });
      const history = new PeerQueueRetries();
      const first = createSyncOnConnectPeerJobRunnerForTest(agent, f.peerId, undefined, history);
      await expect(automatic ? first.runAutomaticSelectedThenOrdinary() : first.runSelected(requested))
        .rejects.toThrow('transfer interrupted');
      if (automatic) expect(transfer.mock.calls[0]?.[2]?.requestedScope).toMatchObject({
        kind: 'selected-public', targets: [{ contextGraphId: 'A', lane: 'selected-public' }],
      });
      first.finish(true);
      expect(f.state.session.snapshot(f.peerId).backoff).toMatchObject({ failures: 1 });
      const next = createSyncOnConnectPeerJobRunnerForTest(agent, f.peerId, 'retained', history);
      await next.runSelected({ ...requested, targets: [{ lane, contextGraphId }] });
      next.finish();
      expect(transfer).toHaveBeenCalledTimes(2);
      expect(f.state.session.snapshot(f.peerId).backoff?.failures)
        .toBe(lane === (automatic ? 'selected-public' : 'ordinary-private') && contextGraphId === 'A' ? undefined : 1);
    } finally { await f.close(); }
  });

  it('keeps accepted authority work moving without restarting failed automatic work at rollover', async () => {
    const f = await createPeerEventFixture();
    try {
      const agent = asSyncOnConnectTestAgent(f.agent);
      agent.config.syncOnConnectEnabled = true;
      agent.config.syncSharedMemoryOnConnect = true;
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      vi.spyOn(f.agent, 'isPeerConnectedForSyncBackoff').mockReturnValue(true);
      vi.spyOn(agent, 'selectedSwmBootstrapContextGraphIdsForPeer').mockReturnValue(['A']);
      vi.spyOn(f.agent, 'getSyncReconcilerProbe').mockResolvedValue(PROBE);
      const selected = stubSelectedSwmRetry(f.agent).mockImplementation(async (_, account) => {
        account?.({ reconcilerDisposition: 'retry', fresh: false, progress: false });
        return 'synced';
      });
      const queue = (id: string) => f.agent.queueSyncFromPeerOnConnect(f.peerId, vi.fn(), 0,
        { authorityCatchup: { contextGraphIds: new Set([id]) } });
      const seen: string[] = [];
      vi.spyOn(f.agent, 'trySyncFromPeer').mockImplementation(async (_peer, account, _source, ids) => {
        seen.push(...(ids ?? []));
        if (seen.length < 5) queue(String(seen.length + 1));
        account?.({ reconcilerDisposition: 'clear', fresh: true, progress: true });
        return 'synced';
      });
      expect(queue('1')).toBe(true);
      await vi.waitFor(() => expect(f.agent.getSyncOnConnectPeerScheduler().size).toBe(0));
      expect(seen).toEqual(['1', '2', '3', '4', '5']);
      expect(selected).toHaveBeenCalledOnce();
      expect(f.state.session.snapshot(f.peerId).backoff).toMatchObject({ failures: 1 });
    } finally { await f.close(); }
  });

  it('does not publish selected progress when scoped ordinary work defers without accounting', async () => {
    const f = await createPeerEventFixture();
    try {
      const agent = asSyncOnConnectTestAgent(f.agent);
      agent.config.syncOnConnectEnabled = true;
      agent.config.syncSharedMemoryOnConnect = true;
      vi.spyOn(agent, 'selectedSwmBootstrapContextGraphIdsForPeer').mockReturnValue(['A']);
      vi.spyOn(f.agent, 'getSyncReconcilerProbe').mockResolvedValue(PROBE);
      const selected = stubSelectedSwmRetry(f.agent).mockImplementation(async (_, account) => {
        account?.({ reconcilerDisposition: 'clear', fresh: true, progress: true });
        return 'synced';
      });
      vi.spyOn(f.agent, 'trySyncFromPeer').mockResolvedValue('deferred-backpressure');
      const backoff = { failures: 2, nextRetryAt: Date.now() + 60_000, ...PROBE };
      f.state.session.recordBackoff(f.peerId, backoff);
      const runner = createSyncOnConnectPeerJobRunnerForTest(agent, f.peerId, 'retained');
      // This explicit phase remains admitted even while automatic retries cool down.
      await runner.runSelected();
      await runner.runAutomaticSelectedThenOrdinary(new Set(['B']));
      runner.finish();
      expect(selected).toHaveBeenCalledOnce();
      expect(f.state.session.snapshot(f.peerId)).toMatchObject({
        backoff,
        lastSuccessfulSync: undefined, lastSyncProgress: undefined,
      });
    } finally { await f.close(); }
  });

  it.each([false, true])('publishes whole-peer progress only after all turns succeed (failure=%s)', async fail => {
    const f = await createPeerEventFixture();
    try {
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      vi.spyOn(f.agent, 'getSyncReconcilerProbe').mockResolvedValue(PROBE);
      const errors = vi.fn();
      const snapshots: unknown[] = [];
      const sync = vi.spyOn(f.agent, 'trySyncFromPeer').mockImplementation(async (_id, account, _source, ids) => {
        const turn = sync.mock.calls.length;
        snapshots.push(f.state.session.snapshot(f.peerId));
        if (turn < 7) f.agent.queueSyncFromPeerOnConnect(f.peerId, errors, 0,
          { authorityCatchup: { contextGraphIds: new Set([String(turn)]) } });
        if (fail && turn === 4) throw new SyncOnConnectPostSyncError(f.peerId, new Error('local'), { backoffEligible: false });
        account?.(ids ? { reconcilerDisposition: 'clear', fresh: false, progress: false }
          : { reconcilerDisposition: 'clear', fresh: true, progress: true });
        return 'synced';
      });
      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, errors, 0)).toBe(true);
      await vi.waitFor(() => expect(f.agent.getSyncOnConnectPeerScheduler().size).toBe(0));
      expect(snapshots).toHaveLength(7);
      for (const snapshot of snapshots) expect(snapshot).toMatchObject({
        lastSuccessfulSync: undefined, lastSyncProgress: undefined,
      });
      expect(errors).toHaveBeenCalledTimes(fail ? 1 : 0);
      const expected = fail ? undefined : expect.any(Number);
      expect(f.state.session.snapshot(f.peerId)).toMatchObject({
        lastSuccessfulSync: expected, lastSyncProgress: expected,
      });
      if (fail) {
        expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, errors, 0, {
          authorityCatchup: { contextGraphIds: null },
        })).toBe(true);
        await vi.waitFor(() => expect(f.agent.getSyncOnConnectPeerScheduler().size).toBe(0));
        expect(sync).toHaveBeenCalledTimes(8);
        expect(f.state.session.snapshot(f.peerId)).toMatchObject({
          lastSuccessfulSync: expect.any(Number), lastSyncProgress: expect.any(Number),
        });
      }
    } finally { await f.close(); }
  });

  it('allows authority to override peer backoff for an exact plan but retains its own cooldown', async () => {
    const f = await createPeerEventFixture();
    try {
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      const plan = { kind: 'rfc64-authorized-swm-recovery-v1', providerPeerId: f.peerId,
        targets: [{ contextGraphId: 'exact', lane: 'selected-public' }] } as const;
      f.state.session.recordBackoff(f.peerId, { failures: 2, nextRetryAt: Date.now() + 60_000, ...PROBE });
      const exact = { rfc64RecoveryPlan: plan };
      const combined = { ...exact, authorityCatchup: { contextGraphIds: null } };
      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, vi.fn(), 60_000, exact)).toBe(false);
      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, vi.fn(), 60_000, combined)).toBe(true);
      expect(f.state.session.snapshot(f.peerId).backoff).toBeUndefined();
      const later = { failures: 4, nextRetryAt: Date.now() + 90_000, ...PROBE };
      f.state.session.recordBackoff(f.peerId, later);
      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, vi.fn(), 60_000, combined)).toBe(false);
      expect(f.state.session.snapshot(f.peerId).backoff).toEqual(later);
    } finally { await f.close(); }
  });

  it('runs a graph-scoped authority catch-up without holding off the next whole-scope pass', async () => {
    const f = await createPeerEventFixture();
    try {
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      vi.spyOn(f.agent, 'getSyncReconcilerProbe').mockResolvedValue(PROBE);
      const trySync = vi.spyOn(f.agent, 'trySyncFromPeer')
        .mockImplementation(async (_peerId, onSyncAccounting) => {
          onSyncAccounting?.({ reconcilerDisposition: 'clear', fresh: false, progress: false });
          return 'synced';
        });
      const changed = new Set(['cg-changed']);

      expect(f.agent.queueSyncFromPeerOnConnect(
        f.peerId,
        () => {},
        0,
        { authorityCatchup: { contextGraphIds: changed } },
      )).toBe(true);
      expect(f.state.session.snapshot(f.peerId).lastQueued).toBe(0);
      await vi.waitFor(() => expect(trySync).toHaveBeenCalledOnce());
      expect(trySync).toHaveBeenCalledWith(f.peerId, expect.any(Function), 'on-connect', changed);
      await vi.waitFor(() => expect(f.agent.getSyncOnConnectPeerScheduler().has(f.peerId)).toBe(false));

      // The graph pass did not use up the peer's on-connect cooldown.
      expect(f.agent.queueSyncFromPeerOnConnect(f.peerId, () => {}, 0)).toBe(true);
      await vi.waitFor(() => expect(trySync).toHaveBeenCalledTimes(2));
      expect(trySync).toHaveBeenLastCalledWith(f.peerId, expect.any(Function), 'on-connect', null);
    } finally { await f.close(); }
  });

});
