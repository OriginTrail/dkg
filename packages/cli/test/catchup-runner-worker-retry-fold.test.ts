// Count work from all attempts. Decide peer success from the final answer.
import {
  durableCatchupResult as durableResult,
  runWorkerCatchup,
  sharedCatchupResult as sharedResult,
} from './helpers/catchup-runner-worker-test-harness.js';
import { afterAll, describe, expect, it, vi } from 'vitest';

// The foreground backpressure budget is wall-clock (default 180 s). Shrink it
// for this file — but not as far as the sibling worker suite does, because the
// three-attempt case below needs the first two backoffs (~250 ms and ~500 ms)
// to fit inside it with room to spare. As in that suite this mutates the REAL
// process env, so it is restored afterwards for any daemon a sibling shard
// spawns later.
const previousCATCHUPBACKPRESSUREMAXWAITMS = vi.hoisted(() => {
  const before = process.env.DKG_CATCHUP_BACKPRESSURE_MAX_WAIT_MS;
  process.env.DKG_CATCHUP_BACKPRESSURE_MAX_WAIT_MS = '5000';
  return before;
});

afterAll(() => {
  if (previousCATCHUPBACKPRESSUREMAXWAITMS === undefined) delete process.env.DKG_CATCHUP_BACKPRESSURE_MAX_WAIT_MS;
  else process.env.DKG_CATCHUP_BACKPRESSURE_MAX_WAIT_MS = previousCATCHUPBACKPRESSUREMAXWAITMS;
});

const singlePeer = {
  preferredPeerId: undefined,
  isPrivateContextGraph: false,
  peerIds: ['peer-1'],
  connectedPeers: 1,
};

describe('worker catch-up retry folding', () => {
  it('counts every deferral when a plane is admitted on the third attempt', async () => {
    let durableCalls = 0;

    const result = await runWorkerCatchup(
      { contextGraphId: 'cg-thrice-deferred', includeSharedMemory: false },
      async (method) => {
        switch (method) {
          case 'prepareCatchup':
            return singlePeer;
          case 'waitForSyncProtocol':
            return true;
          case 'syncDurable':
            durableCalls += 1;
            return durableCalls < 3
              ? {
                  ...durableResult(),
                  insertedTriples: 0,
                  fetchedDataTriples: 0,
                  insertedDataTriples: 0,
                  bytesReceived: 0,
                  completedPhases: 0,
                  deferredBackpressure: 1,
                }
              : durableResult();
          case 'finalizeCatchup':
            return null;
          default:
            throw new Error(`unexpected invoke: ${method}`);
        }
      },
    );

    expect(durableCalls).toBe(3);
    expect(result.diagnostics?.attemptTotals?.durable.attempts).toBe(3);
    expect(result.diagnostics?.durable.deferredBackpressure).toBe(0);
    // Two refusals happened, so two must be reported.
    expect(result.diagnostics?.attemptTotals?.durable.deferredBackpressure).toBe(2);
    // The job itself was not cut short: the latest attempt was admitted.
    expect(result.deferredBackpressure).toBe(0);
    expect(result.peersSucceeded).toBe(1);
  });

  it('keeps a peer clean when the deferred attempt failed a phase and the retry did not', async () => {
    let sharedCalls = 0;

    const result = await runWorkerCatchup(
      { contextGraphId: 'cg-deferred-with-phase-failure', includeSharedMemory: true },
      async (method) => {
        switch (method) {
          case 'prepareCatchup':
            return singlePeer;
          case 'waitForSyncProtocol':
            return true;
          case 'syncDurable':
            return durableResult();
          case 'syncSharedMemory':
            sharedCalls += 1;
            return sharedCalls === 1
              ? { ...sharedResult(), failedPhases: 1, deferredBackpressure: 1 }
              : sharedResult();
          case 'finalizeCatchup':
            return null;
          default:
            throw new Error(`unexpected invoke: ${method}`);
        }
      },
    );

    expect(sharedCalls).toBe(2);
    expect(result.peersSucceeded).toBe(1);
    expect(result.deferredBackpressure).toBe(0);
    expect(result.diagnostics?.sharedMemory.deferredBackpressure).toBe(0);
    expect(result.diagnostics?.attemptTotals).toMatchObject({
      durable: { attempts: 1, bytesReceived: 10, completedPhases: 1 },
      sharedMemory: { attempts: 2, bytesReceived: 20, completedPhases: 2, failedPhases: 1, deferredBackpressure: 1 },
    });
  });

  it('classifies a retried public CG with the same classifier as an un-retried one', async () => {
    // An explicitly subscribed PUBLIC CG uses the selected scheduling lane on
    // every candidate peer, so its plane is classified by
    // `classifySharedMemoryFreshness`, which discounts a RESOLVED voluntary
    // snapshot yield from `failedPhases`. Re-deriving the classifier from
    // `terminalBoundaryRequired` in the retry fold fell back to
    // `classifyDurableProgress` for exactly this peer — making the verdict
    // depend on whether local admission happened to defer the plane once.
    let sharedCalls = 0;

    const result = await runWorkerCatchup(
      { contextGraphId: 'cg-resolved-yield-after-retry', includeSharedMemory: true },
      async (method) => {
        switch (method) {
          case 'prepareCatchup':
            return singlePeer;
          case 'waitForSyncProtocol':
            return true;
          case 'syncDurable':
            return durableResult();
          case 'syncSharedMemory':
            sharedCalls += 1;
            return sharedCalls === 1
              ? {
                  ...sharedResult(),
                  insertedTriples: 0,
                  fetchedDataTriples: 0,
                  insertedDataTriples: 0,
                  bytesReceived: 0,
                  completedPhases: 0,
                  deferredBackpressure: 1,
                }
              : {
                  ...sharedResult(),
                  failedPhases: 1,
                  snapshotPlaneIncomplete: 1,
                  resolvedSnapshotPlaneIncomplete: 1,
                };
          case 'finalizeCatchup':
            return null;
          default:
            throw new Error(`unexpected invoke: ${method}`);
        }
      },
    );

    expect(sharedCalls).toBe(2);
    // The voluntary yield was resolved by the continuation, so the plane is
    // clean — as it is when the very same response arrives without a retry.
    expect(result.peersSucceeded).toBe(1);
    expect(result.deferredBackpressure).toBe(0);
    expect(result.diagnostics?.attemptTotals?.sharedMemory.failedPhases).toBe(1);
  });
});
