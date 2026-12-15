import { afterEach, expect, it, vi } from 'vitest';
import { createOperationContext } from '@origintrail-official/dkg-core';
import { runCatchupPlanesWithPolicy } from '../src/sync/catchup-policy.js';
import { resolveSyncGlobalBackpressure, withGlobalSyncBackpressure, syncAdmissionWouldBeRefused } from '../src/sync/backpressure.js';
import { createUnstartedAgent, emptyDetailedSync } from './_helpers/sync-on-connect-test-fixture.js';
import { emptySharedMemorySyncResult } from '../src/sync/shared-memory-diagnostics.js';

afterEach(() => vi.unstubAllEnvs());

it.each(['shared_memory', 'swm_recovery'] as const)('runs %s only in its reserve after durable deferral, preserving the deferred result', async lane => {
  const policy = resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 0 });
  const ctx = createOperationContext('sync');
  let release!: () => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const occupied = withGlobalSyncBackpressure({ policy, ctx, lane: 'durable', label: 'large-transfer' }, () => new Promise<void>(resolve => { release = resolve; started(); }));
  await ready;
  const logs: string[] = [];
  try {
    const durable = { deferredBackpressure: 1 };
    const result = await runCatchupPlanesWithPolicy({
      mode: 'background', includeSharedMemory: true,
      syncDurable: async () => durable,
      allowReservedSharedMemoryAfterDurableDeferral: true,
      syncSharedMemory: admission => withGlobalSyncBackpressure({
        policy, ctx, lane, label: 'small-pull', ...admission,
        logInfo: (_ctx, message) => { logs.push(message); },
      }, async () => ({ deferredBackpressure: 0 })),
    });
    expect(result).toEqual({ durable, shared: { deferredBackpressure: 0 }, skippedPlanes: {} });
    expect(logs).toContainEqual(expect.stringContaining('in a reserved shared-memory slot (global inflight=1/1'));
    await expect(withGlobalSyncBackpressure({ policy, ctx, lane: 'durable', label: 'another-durable' }, async () => undefined)).rejects.toMatchObject({ reason: 'queue_full' });
  } finally { release(); await occupied; }
});

it.each([0, 1])('refuses reserved-only work without a reserve, general limit=%s', async syncGlobalMaxInflight => {
  vi.stubEnv('DKG_SYNC_SHARED_MEMORY_RESERVED_INFLIGHT', '0');
  const policy = resolveSyncGlobalBackpressure({ syncGlobalMaxInflight, syncGlobalQueueLimit: 5 });
  const options = { lane: 'shared_memory' as const, reservedSlotOnly: true };
  const work = vi.fn(async () => undefined);
  expect(syncAdmissionWouldBeRefused(policy, options)).toBe(true);
  await expect(withGlobalSyncBackpressure({ policy, ctx: createOperationContext('sync'), label: 'reserve-off', ...options }, work)).rejects.toMatchObject({ reason: 'queue_full' });
  expect(work).not.toHaveBeenCalled();
  await withGlobalSyncBackpressure({ policy, ctx: createOperationContext('sync'), label: 'ordinary' }, work);
  expect(work).toHaveBeenCalledTimes(1);
});

it('refuses a reserve-less priority request without displacing an ordinary waiter', async () => {
  vi.stubEnv('DKG_SYNC_SHARED_MEMORY_RESERVED_INFLIGHT', '0');
  const policy = resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 1 });
  const ctx = createOperationContext('sync');
  let release!: () => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const occupied = withGlobalSyncBackpressure({ policy, ctx, label: 'occupied' }, () => new Promise<void>(resolve => { release = resolve; started(); }));
  await ready;
  const waiterWork = vi.fn(async () => 'ordinary-completed');
  const waiter = withGlobalSyncBackpressure({ policy, ctx, label: 'ordinary-waiter', priority: 0 }, waiterWork);
  // Observe rejection immediately even on the broken displacement path.
  const waiterOutcome = Promise.allSettled([waiter]);
  const abort = new AbortController();
  let reserved: Promise<unknown> | undefined;
  try {
    const terms = { lane: 'shared_memory' as const, reservedSlotOnly: true, priority: 2000 };
    expect(syncAdmissionWouldBeRefused(policy, terms)).toBe(true);
    const work = vi.fn(async () => undefined);
    reserved = withGlobalSyncBackpressure({ policy, ctx, label: 'reserve-off', signal: abort.signal, ...terms }, work);
    await expect(reserved).rejects.toMatchObject({ reason: 'queue_full' });
    expect(waiterWork).not.toHaveBeenCalled();
    expect(work).not.toHaveBeenCalled();
    release();
    expect(await waiterOutcome).toEqual([{ status: 'fulfilled', value: 'ordinary-completed' }]);
    expect(waiterWork).toHaveBeenCalledOnce();
  } finally {
    abort.abort(); release();
    await Promise.allSettled([occupied, waiter, ...(reserved ? [reserved] : [])]);
  }
});

it.each([false, true])('keeps ordinary and reserved admissions separate when shared memory requested=%s', async includeSharedMemory => {
  const ordinary = vi.fn(async (_admission: unknown) => ({ deferredBackpressure: 0 }));
  await runCatchupPlanesWithPolicy({ mode: 'background', includeSharedMemory, syncDurable: async () => ({ deferredBackpressure: 0 }), syncSharedMemory: ordinary, allowReservedSharedMemoryAfterDurableDeferral: true });
  expect(ordinary).toHaveBeenCalledTimes(includeSharedMemory ? 1 : 0);
  if (includeSharedMemory) expect(ordinary.mock.calls[0]?.[0]).not.toHaveProperty('reservedSlotOnly');
});

it('keeps reserved-only admission on every foreground fallback retry', async () => {
  let now = 0;
  const admissions: unknown[] = [];
  const result = await runCatchupPlanesWithPolicy({
    mode: 'foreground', includeSharedMemory: true,
    allowReservedSharedMemoryAfterDurableDeferral: true,
    retry: { maxWaitMs: 2, baseDelayMs: 1, jitterRatio: 0 }, now: () => now,
    wait: async delay => { now += delay; },
    syncDurable: async () => ({ deferredBackpressure: 1 }),
    syncSharedMemory: async admission => {
      admissions.push(admission);
      return { deferredBackpressure: admissions.length === 1 ? 1 : 0 };
    },
  });
  expect(admissions).toHaveLength(2);
  for (const admission of admissions) expect(admission).toMatchObject({ reservedSlotOnly: true, priority: 2000, source: 'catchup-foreground' });
  expect(result).toMatchObject({ durable: { deferredBackpressure: 1 }, shared: { deferredBackpressure: 0 } });
});

it('carries reserved-only admission into inline catch-up continuations without erasing durable deferral', async () => {
  const peer = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
  const cg = 'reserved-catchup';
  const agent = await createUnstartedAgent('ReservedCatchup');
  agent.subscribedContextGraphs.set(cg, { subscribed: true, synced: false, sharedMemorySynced: false });
  agent.persistLocalNodeMembership = () => undefined;
  agent.refreshMetaSyncedFlags = async () => undefined;
  agent.waitForSyncProtocol = async () => true;
  agent.syncFromPeerDetailed = async () => emptyDetailedSync({ deferredBackpressure: 1 });
  const admissions: unknown[] = [];
  agent.syncSharedMemoryFromPeerDetailed = async (_peer, _graphs, admission) => {
    admissions.push(admission);
    const complete = admissions.length === 2;
    return {
      ...emptySharedMemorySyncResult(), fetchedMetaTriples: 2, completedPhases: complete ? 2 : 0,
      alreadyHeldAssets: complete ? 2 : 1, failedPhases: complete ? 0 : 1,
      swmCoverage: { contextGraphId: cg, peerIdSuffix: peer.slice(-8), snapshotsResolved: complete ? 2 : 1,
        snapshotsTotal: 2, manifestComplete: true, descriptorsAuthoritative: true,
        missingCount: complete ? 0 : 1, missingSample: complete ? [] : ['sha256:missing'], materializationFailures: 0 },
    };
  };
  const result = await agent.runCatchupOverPeers(cg, true, [{ toString: () => peer }], { swmCatchupPassConfig: { budgetMs: 60_000, maxPasses: 2 } });
  expect(admissions).toHaveLength(2);
  for (const admission of admissions) expect(admission).toMatchObject({ reservedSlotOnly: true, source: 'catchup-background' });
  expect(result).toMatchObject({ peersSucceeded: 0, deferredBackpressure: 1, dataSynced: 0, sharedMemoryCompletedCleanly: true });
  expect(result.diagnostics.durable.deferredBackpressure).toBe(1);
  // Feed the actual accumulator result into the post-approval caller. Even a
  // confirmed member definition must not turn deferred VM work into success.
  const broadcast = vi.fn(async () => undefined);
  const catchup = vi.fn(async () => result);
  const postApproval = Object.assign(Object.create(agent), {
    resolveApprovedMemberAcceptance: async () => ({ proof: {}, accessPolicy: 'public' }),
    networkAdmissionCoordinator: { ensureAdmitted: async () => true },
    ensurePeerConnected: async () => undefined,
    node: { libp2p: { getConnections: () => [{ remotePeer: { toString: () => peer } }] } },
    refreshMetaFromCurator: async () => true,
    hasConfirmedApprovedMemberMetaState: async () => true,
    runCatchupOverPeers: catchup,
    syncContextGraphFromConnectedPeers: broadcast,
  });
  await postApproval.runImmediatePostApprovalSync(cg, peer);
  expect(catchup).toHaveBeenCalledOnce();
  expect(broadcast).toHaveBeenCalledWith(cg, { includeSharedMemory: true });
});
