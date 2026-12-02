import { runWorkerCatchup, durableCatchupResult, sharedCatchupResult } from './helpers/catchup-runner-worker-test-harness.js';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllEnvs());

it.each([false, true])('runs reserved-only worker SWM after durable refusal, private=%s, including continuation', async isPrivateContextGraph => {
  vi.stubEnv('DKG_CATCHUP_BACKPRESSURE_MAX_WAIT_MS', '0');
  const calls: unknown[][] = [];
  const result = await runWorkerCatchup({ contextGraphId: 'reserved-cg', includeSharedMemory: true }, async (method, args) => {
    switch (method) {
      case 'prepareCatchup': return { isPrivateContextGraph, peerIds: ['peer-a'], connectedPeers: 1 };
      case 'waitForSyncProtocol': return true;
      case 'syncDurable': return { ...durableCatchupResult(), insertedDataTriples: 0, insertedTriples: 0, completedPhases: 0, complete: false, deferredBackpressure: 1 };
      case 'syncSharedMemory': {
        calls.push(args);
        const complete = calls.length === 2;
        return { ...sharedCatchupResult(), insertedDataTriples: complete ? 1 : 0, failedPhases: complete ? 0 : 1,
          swmCoverage: { contextGraphId: 'reserved-cg', peerIdSuffix: 'peer-a', snapshotsResolved: complete ? 2 : 1, snapshotsTotal: 2,
            manifestComplete: true, missingCount: complete ? 0 : 1, missingSample: [], materializationFailures: 0 } };
      }
      default: return null;
    }
  });
  expect(calls).toHaveLength(2);
  for (const args of calls) expect(args).toEqual([{ peerId: 'peer-a', contextGraphId: 'reserved-cg', priority: 2000,
    source: 'catchup-foreground', selectedScheduling: !isPrivateContextGraph, reservedSlotOnly: true }]);
  expect(result.deferredBackpressure).toBe(1);
  expect(result.diagnostics?.durable.deferredBackpressure).toBe(1);
  expect(result.sharedMemorySynced).toBe(1);
});
