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

const deferred = {
  insertedTriples: 0, fetchedDataTriples: 0, insertedDataTriples: 0, bytesReceived: 0,
  completedPhases: 0, deferredBackpressure: 1,
};

async function singlePeerRun(contextGraphId: string, durable: ReturnType<typeof durableResult>[],
  shared: ReturnType<typeof sharedResult>[] = [], graphOwnedDurableRecovery = false) {
  const unexpected: string[] = [];
  const result = await runWorkerCatchup(
    { contextGraphId, includeSharedMemory: shared.length > 0, graphOwnedDurableRecovery },
    async method => {
      if (method === 'prepareCatchup') return singlePeer;
      if (method === 'waitForSyncProtocol') return true;
      if (method === 'finalizeCatchup' || method === 'logCatchupPass') return null;
      if (method === (graphOwnedDurableRecovery ? 'syncDurableRecovery' : 'syncDurable') && durable.length) return durable.shift()!;
      if (method === 'syncSharedMemory' && shared.length) return shared.shift()!;
      unexpected.push(method);
      throw new Error(`unexpected invoke: ${method}`);
    },
  );
  expect(unexpected).toEqual([]);
  expect(durable).toHaveLength(0);
  expect(shared).toHaveLength(0);
  return result;
}

describe('worker catch-up retry folding', () => {
  it('counts every deferral when a plane is admitted on the third attempt', async () => {
    const result = await singlePeerRun('cg-thrice-deferred', [
      { ...durableResult(), ...deferred }, { ...durableResult(), ...deferred }, durableResult(),
    ]);
    expect(result.diagnostics?.attemptTotals?.durable.attempts).toBe(3);
    expect(result.diagnostics?.durable.deferredBackpressure).toBe(0);
    // Two refusals happened, so two must be reported.
    expect(result.diagnostics?.attemptTotals?.durable.deferredBackpressure).toBe(2);
    // The job itself was not cut short: the latest attempt was admitted.
    expect(result.deferredBackpressure).toBe(0);
    expect(result.peersSucceeded).toBe(1);
  });

  it('keeps a peer clean when the deferred attempt failed a phase and the retry did not', async () => {
    const result = await singlePeerRun('cg-deferred-with-phase-failure', [durableResult()], [
      { ...sharedResult(), failedPhases: 1, deferredBackpressure: 1 }, sharedResult(),
    ]);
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
    const result = await singlePeerRun('cg-resolved-yield-after-retry', [durableResult()], [
      { ...sharedResult(), ...deferred },
      { ...sharedResult(), failedPhases: 1, snapshotPlaneIncomplete: 1, resolvedSnapshotPlaneIncomplete: 1 },
    ]);
    // The voluntary yield was resolved by the continuation, so the plane is
    // clean — as it is when the very same response arrives without a retry.
    expect(result.peersSucceeded).toBe(1);
    expect(result.deferredBackpressure).toBe(0);
    expect(result.diagnostics?.attemptTotals?.sharedMemory.failedPhases).toBe(1);
  });

  it('does not charge an empty graph-owned recovery while shared memory retries', async () => {
    const answer = { ...durableResult(), ...deferred, deferredBackpressure: 0, complete: false, recoveryAttempts: { attempts: 0 } };
    const result = await singlePeerRun('cg-empty', [answer], [{ ...sharedResult(), ...deferred }, sharedResult()], true);
    expect(result.diagnostics?.attemptTotals).toMatchObject({
      durable: { attempts: 0 }, sharedMemory: { attempts: 2, deferredBackpressure: 1 },
    });
  });

  it.each([0, 1])('reports combined graph-owned slices only after admission pressure (%i)', async deferredBackpressure => {
    const recoveryAttempts = { attempts: 3, insertedDataTriples: 30, bytesReceived: 300, deferredBackpressure };
    const answer = { ...durableResult(), recoveryAttempts };
    const result = await singlePeerRun('cg-recovery-in-parts', [answer], [], true);
    expect(result.peersSucceeded).toBe(1);
    expect(result.deferredBackpressure).toBe(0);
    if (deferredBackpressure) expect(result.diagnostics?.attemptTotals?.durable).toMatchObject(recoveryAttempts);
    else expect(result.diagnostics?.attemptTotals).toBeUndefined();
  });
});
