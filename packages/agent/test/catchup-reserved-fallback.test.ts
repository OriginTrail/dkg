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
  const ordinary = vi.fn(async () => ({ deferredBackpressure: 0 }));
  const logs: string[] = [];
  try {
    const durable = { deferredBackpressure: 1 };
    const result = await runCatchupPlanesWithPolicy({
      mode: 'background', includeSharedMemory: true,
      syncDurable: async () => durable,
      syncSharedMemory: ordinary,
      syncReservedSharedMemory: admission => withGlobalSyncBackpressure({
        policy, ctx, lane, label: 'small-pull', ...admission, reservedSlotOnly: true,
        logInfo: (_ctx, message) => { logs.push(message); },
      }, async () => ({ deferredBackpressure: 0 })),
    });
    expect(result).toEqual({ durable, shared: { deferredBackpressure: 0 }, skippedPlanes: {} });
    expect(ordinary).not.toHaveBeenCalled();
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

it.each([false, true])('keeps ordinary and reserved admissions separate when shared memory requested=%s', async includeSharedMemory => {
  const reserved = vi.fn(async () => ({ deferredBackpressure: 0 }));
  const ordinary = vi.fn(async () => ({ deferredBackpressure: 0 }));
  await runCatchupPlanesWithPolicy({ mode: 'background', includeSharedMemory, syncDurable: async () => ({ deferredBackpressure: 0 }), syncSharedMemory: ordinary, syncReservedSharedMemory: reserved });
  expect(ordinary).toHaveBeenCalledTimes(includeSharedMemory ? 1 : 0);
  expect(reserved).not.toHaveBeenCalled();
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
  expect(result).toMatchObject({ deferredBackpressure: 1, dataSynced: 0, sharedMemoryCompletedCleanly: true });
  expect(result.diagnostics.durable.deferredBackpressure).toBe(1);
});
