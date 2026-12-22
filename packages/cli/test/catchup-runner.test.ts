import { createIncompleteDurableSyncResult } from '@origintrail-official/dkg-agent/dist/sync/durable-progress.js';
import { describe, expect, it, vi } from 'vitest';
import {
  summarizeDurableLeg,
  classifyDurableCatchupRequest,
  runDurableCatchupLeg,
} from '../src/catchup-runner.js';
import { catchupPlaneCompletedWithoutFailure, catchupPeerVerdict, classifyCatchupPlane } from '../src/catchup-proof.js';

describe('catchup runner progress accounting', () => {
  it('does not count a skipped plane or leak its marker into leg diagnostics', () => {
    const skipped = { ...createIncompleteDurableSyncResult(), notAttempted: true as const };
    expect(catchupPeerVerdict(classifyCatchupPlane(skipped), undefined).responded).toBe(false);
    expect(summarizeDurableLeg(skipped).diagnostics).not.toHaveProperty('notAttempted');
  });

  it('does not count timed-out peers as success, including after partial progress', () => {
    expect(catchupPeerVerdict(classifyCatchupPlane({
      failedPeers: 0,
      timedOutPhases: 1,
      completedPhases: 0,
      checkpointAdvances: 0,
    }), undefined).succeeded).toBe(false);

    expect(catchupPeerVerdict(classifyCatchupPlane({
      failedPeers: 0,
      timedOutPhases: 1,
      completedPhases: 1,
      checkpointAdvances: 0,
      insertedTriples: 0,
    }), undefined).succeeded).toBe(false);

    expect(catchupPeerVerdict(classifyCatchupPlane({
      failedPeers: 0,
      timedOutPhases: 1,
      completedPhases: 1,
      resumedPhases: 1,
      checkpointAdvances: 0,
      insertedTriples: 0,
    }), undefined).succeeded).toBe(false);

    expect(catchupPeerVerdict(classifyCatchupPlane({
      failedPeers: 0,
      timedOutPhases: 1,
      completedPhases: 0,
      checkpointAdvances: 1,
    }), undefined).succeeded).toBe(false);

    expect(catchupPeerVerdict(classifyCatchupPlane({
      failedPeers: 0,
      timedOutPhases: 1,
      completedPhases: 0,
      checkpointAdvances: 0,
      insertedTriples: 1,
      insertedDataTriples: 1,
    }), undefined).succeeded).toBe(false);
  });

  it('does not count metadata-only delivery as peer success', () => {
    const metadataOnly = {
      failedPeers: 0,
      timedOutPhases: 0,
      completedPhases: 0,
      checkpointAdvances: 0,
      insertedTriples: 1,
      insertedDataTriples: 0,
      insertedMetaTriples: 1,
      metaOnlyResponses: 1,
    };
    expect(catchupPeerVerdict(classifyCatchupPlane(metadataOnly), undefined).responded).toBe(true);
    expect(catchupPeerVerdict(classifyCatchupPlane(metadataOnly), undefined).succeeded).toBe(false);

    expect(catchupPeerVerdict(classifyCatchupPlane({
      failedPeers: 0,
      timedOutPhases: 0,
      completedPhases: 0,
      checkpointAdvances: 0,
      insertedTriples: 0,
    }), undefined).succeeded).toBe(true);
  });

  it('tracks timeout responses separately from successful peers', () => {
    const timeoutOnly = {
      failedPeers: 0,
      timedOutPhases: 1,
      completedPhases: 0,
      checkpointAdvances: 0,
      insertedTriples: 0,
    };
    expect(catchupPeerVerdict(classifyCatchupPlane(timeoutOnly), undefined).responded).toBe(true);
    expect(catchupPeerVerdict(classifyCatchupPlane(timeoutOnly), undefined).succeeded).toBe(false);

    const transportFailure = {
      failedPeers: 1,
      timedOutPhases: 0,
      completedPhases: 0,
      checkpointAdvances: 0,
      insertedTriples: 0,
    };
    expect(catchupPeerVerdict(classifyCatchupPlane(transportFailure), undefined).responded).toBe(false);
    expect(catchupPeerVerdict(classifyCatchupPlane(transportFailure), undefined).succeeded).toBe(false);
  });

  it('counts either durable or shared-memory transport response as peer responded', () => {
    const durableAnswered = {
      failedPeers: 0,
      timedOutPhases: 0,
      completedPhases: 1,
      checkpointAdvances: 0,
      insertedTriples: 0,
    };
    const sharedTransportFailure = {
      failedPeers: 1,
      timedOutPhases: 0,
      completedPhases: 0,
      checkpointAdvances: 0,
      insertedTriples: 0,
    };
    expect(catchupPeerVerdict(classifyCatchupPlane(durableAnswered), classifyCatchupPlane(sharedTransportFailure)).responded).toBe(true);
    expect(catchupPeerVerdict(classifyCatchupPlane(durableAnswered), classifyCatchupPlane(sharedTransportFailure)).succeeded).toBe(false);

    const durableTransportFailure = {
      failedPeers: 1,
      timedOutPhases: 0,
      completedPhases: 0,
      checkpointAdvances: 0,
      insertedTriples: 0,
    };
    const sharedAnswered = {
      failedPeers: 0,
      timedOutPhases: 0,
      completedPhases: 1,
      checkpointAdvances: 0,
      insertedTriples: 0,
    };
    expect(catchupPeerVerdict(classifyCatchupPlane(durableTransportFailure), classifyCatchupPlane(sharedAnswered)).responded).toBe(true);
    expect(catchupPeerVerdict(classifyCatchupPlane(durableTransportFailure), classifyCatchupPlane(sharedAnswered)).succeeded).toBe(false);
  });

  it('does not count denied or failed peers as success', () => {
    expect(catchupPeerVerdict(classifyCatchupPlane({
      failedPeers: 0,
      failedPhases: 1,
      timedOutPhases: 0,
      completedPhases: 1,
      checkpointAdvances: 0,
    }), undefined).succeeded).toBe(false);
    expect(catchupPeerVerdict(classifyCatchupPlane({
      failedPeers: 0,
      failedPhases: 1,
    }), undefined).responded).toBe(true);

    expect(catchupPeerVerdict(classifyCatchupPlane({
      failedPeers: 0, deniedPhases: 1,
      timedOutPhases: 0,
      completedPhases: 1,
      checkpointAdvances: 0,
    }), undefined).succeeded).toBe(false);

    expect(catchupPeerVerdict(classifyCatchupPlane({
      failedPeers: 1,
      timedOutPhases: 0,
      completedPhases: 1,
      checkpointAdvances: 0,
    }), undefined).succeeded).toBe(false);

    expect(catchupPeerVerdict(classifyCatchupPlane({
      failedPeers: 0,
      timedOutPhases: 0,
      completedPhases: 1,
      checkpointAdvances: 0,
    }), classifyCatchupPlane({
      failedPeers: 1,
      timedOutPhases: 0,
      completedPhases: 0,
      checkpointAdvances: 0,
    })).succeeded).toBe(false);
  });

  it.each([
    ['rejected KCs', { rejectedKcs: 1 }],
    ['data rejected without metadata', { dataRejectedMissingMeta: 1 }],
  ])('does not treat durable integrity rejection as clean completion or peer success: %s', (_label, rejection) => {
    const durable = {
      failedPeers: 0,
      failedPhases: 0,
      timedOutPhases: 0,
      completedPhases: 1,
      checkpointAdvances: 1,
      insertedTriples: 1,
      insertedDataTriples: 1,
      deferredBackpressure: 0,
      deniedPhases: 0,
      ...rejection,
    };

    expect(catchupPeerVerdict(classifyCatchupPlane(durable), undefined).responded).toBe(true);
    expect(catchupPlaneCompletedWithoutFailure(durable)).toBe(false);
    expect(catchupPeerVerdict(classifyCatchupPlane(durable), undefined).succeeded).toBe(false);
  });

  it('treats a clean verified private-only durable response as peer progress', () => {
    const durable = {
      failedPeers: 0,
      failedPhases: 0,
      timedOutPhases: 0,
      completedPhases: 1,
      checkpointAdvances: 0,
      insertedTriples: 8,
      insertedDataTriples: 0,
      insertedMetaTriples: 8,
      metaOnlyResponses: 0,
      verifiedPrivateOnlyResponses: 1,
      rejectedKcs: 0,
      dataRejectedMissingMeta: 0,
      deferredBackpressure: 0,
      deniedPhases: 0,
    };

    expect(catchupPlaneCompletedWithoutFailure(durable)).toBe(true);
    expect(catchupPeerVerdict(classifyCatchupPlane(durable), undefined).succeeded).toBe(true);
  });

  it('classifies local scheduler deferral separately from a remote response or success', () => {
    const deferredBeforeFetch = {
      failedPeers: 0,
      failedPhases: 0,
      deferredBackpressure: 1,
      bytesReceived: 0,
      completedPhases: 0,
      emptyResponses: 0,
      insertedTriples: 0,
    };
    expect(catchupPeerVerdict(classifyCatchupPlane(deferredBeforeFetch), undefined).responded).toBe(false);
    expect(catchupPeerVerdict(classifyCatchupPlane(deferredBeforeFetch), undefined).succeeded).toBe(false);

    const partialThenDeferred = {
      ...deferredBeforeFetch,
      bytesReceived: 10,
      insertedTriples: 1,
      insertedDataTriples: 1,
    };
    expect(catchupPeerVerdict(classifyCatchupPlane(partialThenDeferred), undefined).responded).toBe(true);
    expect(catchupPeerVerdict(classifyCatchupPlane(partialThenDeferred), undefined).succeeded).toBe(false);
  });
});

describe('route-level durable catchup orchestration', () => {
  it('adapts a detailed incomplete result and preserves its retry reason', async () => {
    const syncFromPeerDetailed = vi.fn(async () => ({
      insertedTriples: 0,
      complete: false,
      fetchedMetaTriples: 0,
      fetchedDataTriples: 0,
      insertedMetaTriples: 0,
      insertedDataTriples: 0,
      bytesReceived: 0,
      resumedPhases: 0,
      timedOutPhases: 0,
      completedPhases: 0,
      checkpointAdvances: 0,
      emptyResponses: 0,
      metaOnlyResponses: 0,
      verifiedPrivateOnlyResponses: 0,
      dataRejectedMissingMeta: 0,
      rejectedKcs: 0,
      failedPeers: 0,
      failedPhases: 0,
      deniedPhases: 0,
      backoffWorthyFailures: 0,
      deferredBackpressure: 0,
    }));

    const result = await runDurableCatchupLeg(
      { syncFromPeerDetailed },
      'peer-a',
      'cg-a',
      1234,
    );

    expect(result).toMatchObject({
      insertedTriples: 0,
      state: 'failed',
      complete: false,
      failureReasons: [{ code: 'incompleteWithoutProgress', count: 1 }],
    });
    expect(syncFromPeerDetailed).toHaveBeenCalledWith(
      'peer-a',
      ['cg-a'],
      undefined,
      undefined,
      undefined,
      {
        onAtomicCommitStarted: expect.any(Function),
        totalTimeoutMs: 1_000,
        signal: expect.any(AbortSignal),
      },
    );
  });

  it('aborts authentication at the whole-operation deadline after a near-exhausted fetch', async () => {
    vi.useFakeTimers();
    let authenticationStarted = false;
    let committed = false;
    const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const syncFromPeerDetailed = vi.fn(async (
      _peerId: string,
      _contextGraphIds: string[],
      _onPhase: undefined,
      _onAccessDenied: undefined,
      _sinceBatchIdFor: undefined,
      options: {
        signal: AbortSignal;
        onAtomicCommitStarted: (contextGraphId: string, ual: string) => void;
      },
    ) => {
      await wait(900, options.signal);
      authenticationStarted = true;
      await wait(200, options.signal);
      committed = true;
      return {
        insertedTriples: 1,
        complete: true,
      } as any;
    });

    try {
      const pending = runDurableCatchupLeg(
        { syncFromPeerDetailed: syncFromPeerDetailed as any },
        'peer-near-deadline',
        'cg-near-deadline',
        1_000,
      );
      await vi.advanceTimersByTimeAsync(900);
      expect(authenticationStarted).toBe(true);
      await vi.advanceTimersByTimeAsync(100);

      await expect(pending).resolves.toMatchObject({
        insertedTriples: 0,
        state: 'failed',
        complete: false,
        failureReasons: [{
          code: 'exception',
          message: 'Durable catchup from peer-near-deadline for cg-near-deadline timed out after 1000ms',
        }],
      });
      expect(committed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('awaits an in-flight non-cancellable commit and reports its actual outcome', async () => {
    vi.useFakeTimers();
    let commitStarted = false;
    let operationSignal: AbortSignal | undefined;
    let resolveCommit!: () => void;
    let settled = false;
    const syncFromPeerDetailed = vi.fn(async (
      _peerId: string,
      _contextGraphIds: string[],
      _onPhase: undefined,
      _onAccessDenied: undefined,
      _sinceBatchIdFor: undefined,
      options: {
        signal: AbortSignal;
        onAtomicCommitStarted: (contextGraphId: string, ual: string) => void;
      },
    ) => {
      operationSignal = options.signal;
      await new Promise<void>((resolve) => setTimeout(resolve, 900));
      options.onAtomicCommitStarted('cg-commit-boundary', 'did:dkg:test/commit');
      commitStarted = true;
      await new Promise<void>((resolve) => {
        resolveCommit = resolve;
      });
      return {
        insertedTriples: 1,
        insertedDataTriples: 1,
        complete: true,
      } as any;
    });

    try {
      const pending = runDurableCatchupLeg(
        { syncFromPeerDetailed: syncFromPeerDetailed as any },
        'peer-commit-boundary',
        'cg-commit-boundary',
        1_000,
      ).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(900);
      expect(commitStarted).toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(operationSignal?.aborted).toBe(true);
      expect(settled).toBe(false);

      resolveCommit();
      await expect(pending).resolves.toMatchObject({
        insertedTriples: 1,
        state: 'complete',
        complete: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('hard-bounds a detailed adapter before atomic commit without a phase-string side channel', async () => {
    vi.useFakeTimers();
    const syncFromPeerDetailed = vi.fn(async (
      _peerId: string,
      _contextGraphIds: string[],
      onPhase: undefined,
      _onAccessDenied: undefined,
      _sinceBatchIdFor: undefined,
      _options: {
        signal: AbortSignal;
        onAtomicCommitStarted: (contextGraphId: string, ual: string) => void;
      },
    ) => {
      expect(onPhase).toBeUndefined();
      return new Promise<never>(() => {});
    });

    try {
      const pending = runDurableCatchupLeg(
        { syncFromPeerDetailed: syncFromPeerDetailed as any },
        'peer-detailed-precommit-hung',
        'cg-detailed-precommit-hung',
        1_000,
      );
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(pending).resolves.toMatchObject({
        insertedTriples: 0,
        state: 'failed',
        complete: false,
        failureReasons: [{
          code: 'exception',
          message: 'Durable catchup from peer-detailed-precommit-hung for cg-detailed-precommit-hung timed out after 1000ms',
        }],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns indeterminate when an in-flight commit exceeds settlement grace', async () => {
    vi.useFakeTimers();
    let commitStarted = false;
    const syncFromPeerDetailed = vi.fn(async (
      _peerId: string,
      _contextGraphIds: string[],
      _onPhase: undefined,
      _onAccessDenied: undefined,
      _sinceBatchIdFor: undefined,
      options: {
        onAtomicCommitStarted: (contextGraphId: string, ual: string) => void;
      },
    ) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 900));
      options.onAtomicCommitStarted('cg-commit-indeterminate', 'did:dkg:test/commit');
      commitStarted = true;
      return new Promise<never>(() => {});
    });

    try {
      const pending = runDurableCatchupLeg(
        { syncFromPeerDetailed: syncFromPeerDetailed as any },
        'peer-commit-indeterminate',
        'cg-commit-indeterminate',
        1_000,
      );
      await vi.advanceTimersByTimeAsync(900);
      expect(commitStarted).toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(30_000);

      await expect(pending).resolves.toMatchObject({
        insertedTriples: 0,
        state: 'indeterminate',
        complete: false,
        failureReasons: [{
          code: 'indeterminateSettlement',
          count: 1,
        }],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('hard-bounds a legacy durable adapter that ignores cancellation', async () => {
    vi.useFakeTimers();
    const syncFromPeer = vi.fn(async () => new Promise<number>(() => {}));

    try {
      const pending = runDurableCatchupLeg(
        { syncFromPeer: syncFromPeer as any },
        'peer-legacy-hung',
        'cg-legacy-hung',
        1_000,
      );
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(pending).resolves.toMatchObject({
        insertedTriples: 0,
        state: 'failed',
        complete: false,
        failureReasons: [{
          code: 'exception',
          message: 'Durable catchup from peer-legacy-hung for cg-legacy-hung timed out after 1000ms',
        }],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('ANDs completion across requested CGs and classifies partial progress', () => {
    const outcome = classifyDurableCatchupRequest([
      [{ durableComplete: true }],
      [{ durableComplete: false }],
    ], true, false);

    expect(outcome).toMatchObject({
      perContextGraphCompletion: [true, false],
      complete: false,
      allPeersFailed: false,
      incomplete: true,
      responseStatus: 200,
      errorBody: { errorCode: 'DURABLE_CATCHUP_INCOMPLETE', retryable: true },
    });
  });

  it('classifies indeterminate settlement as retryable incomplete progress', () => {
    const outcome = classifyDurableCatchupRequest([
      [{
        durableState: 'indeterminate',
        durableComplete: false,
        durableError: 'Durable sync did not complete (indeterminateSettlement=1)',
      }],
    ], true, false);

    expect(outcome).toMatchObject({
      complete: false,
      allPeersFailed: false,
      incomplete: true,
      responseStatus: 200,
      errorBody: { errorCode: 'DURABLE_CATCHUP_INCOMPLETE', retryable: true },
    });
  });

  it('keeps a CG complete when any redundant peer completed cleanly', () => {
    const outcome = classifyDurableCatchupRequest([
      [
        { durableState: 'complete', durableComplete: true },
        {
          durableState: 'failed',
          durableComplete: false,
          durableError: 'Durable sync did not complete (failedPhases=1)',
        },
      ],
    ], true, false);

    expect(outcome).toMatchObject({
      perContextGraphCompletion: [true],
      complete: true,
      allPeersFailed: false,
      incomplete: false,
      responseStatus: 200,
    });
    expect(outcome.errorBody).toBeUndefined();
  });

  it('fails retryably when a durable-only request has no eligible attempt', () => {
    const outcome = classifyDurableCatchupRequest([[]], true, false);

    expect(outcome).toMatchObject({
      perContextGraphCompletion: [undefined],
      complete: false,
      allPeersFailed: false,
      noEligibleAttempts: true,
      incomplete: true,
      responseStatus: 503,
      errorBody: { errorCode: 'DURABLE_CATCHUP_NO_ELIGIBLE_PEERS', retryable: true },
    });
  });

  it('keeps a complete subset retryable when another requested CG has no attempt', () => {
    const outcome = classifyDurableCatchupRequest([
      [{ durableComplete: true }],
      [],
    ], true, false);

    expect(outcome).toMatchObject({
      perContextGraphCompletion: [true, undefined],
      complete: false,
      allPeersFailed: false,
      noEligibleAttempts: false,
      incomplete: true,
      responseStatus: 200,
      errorBody: { errorCode: 'DURABLE_CATCHUP_INCOMPLETE', retryable: true },
    });
  });

  it('preserves unknown completion for a real legacy durable attempt', () => {
    const outcome = classifyDurableCatchupRequest([[{}]], true, false);

    expect(outcome).toMatchObject({
      perContextGraphCompletion: [undefined],
      allPeersFailed: false,
      noEligibleAttempts: false,
      incomplete: false,
      responseStatus: 200,
    });
    expect(outcome.complete).toBeUndefined();
    expect(outcome.errorBody).toBeUndefined();
  });

  it('classifies all-peer failure from typed state without parsing display text', () => {
    const outcome = classifyDurableCatchupRequest([
      [{ durableState: 'failed', durableComplete: false }],
    ], true, false);

    expect(outcome).toMatchObject({
      complete: false,
      allPeersFailed: true,
      incomplete: false,
      responseStatus: 503,
      errorBody: { errorCode: 'DURABLE_CATCHUP_ALL_PEERS_FAILED' },
    });
  });
});

// Issue #2006. On the wire, a peer that hosts an empty Context Graph and a peer
// that has never heard of it are byte-identical: an unknown CG has no access
// policy, so the responder authorizes the request and its CG-scoped queries
// simply return zero rows. The requester emits `emptyResponses` only when BOTH
// phase payloads are empty, so an empty response can never carry hosting
// evidence. Emptiness is therefore only provable as a whole-round verdict.
describe('catch-up peer accounting with a skipped plane', () => {
  const cleanShared = {
    insertedTriples: 3,
    insertedDataTriples: 3,
    completedPhases: 1,
    bytesReceived: 30,
  };

  it('does not read a skipped durable plane as a peer response', () => {
    // The walk omits the durable plane for peers contacted purely as a
    // shared-memory fallback. An absent plane is not a silent one: it must not
    // manufacture a response for a peer whose only requested plane failed.
    expect(catchupPeerVerdict(undefined, classifyCatchupPlane({ failedPeers: 1 })).responded).toBe(false);
    expect(catchupPeerVerdict(undefined, undefined).responded).toBe(false);
    expect(catchupPeerVerdict(undefined, classifyCatchupPlane(cleanShared)).responded).toBe(true);
  });

  it('judges a skipped durable plane purely on the shared-memory outcome', () => {
    expect(catchupPeerVerdict(undefined, classifyCatchupPlane(cleanShared)).succeeded).toBe(true);
    expect(catchupPeerVerdict(undefined, classifyCatchupPlane({ ...cleanShared, timedOutPhases: 1 })).succeeded).toBe(false);
    expect(catchupPeerVerdict(undefined, classifyCatchupPlane({ failedPeers: 1 })).succeeded).toBe(false);
  });
});
