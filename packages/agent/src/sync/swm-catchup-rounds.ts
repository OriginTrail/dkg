import {
  addCatchupPlaneEvidence, catchupPeerPlaneEvidence, catchupPlaneProvenByData, catchupPlaneReady,
  type CatchupPlaneCompletionEvidence,
} from './catchup-proof.js';
import { SwmCatchupPassTracker } from './catchup-pass-policy.js';
import { classifyDurableProgress } from './durable-progress.js';
import {
  emptySharedMemorySyncResult, mergeFleetSharedMemoryDiagnostics,
  sharedMemoryRoundFoundNothingMissing,
  type SharedMemorySyncDiagnostics, type SharedMemorySyncResult, type SwmSnapshotCoverage,
} from './shared-memory-diagnostics.js';

/** Shared public diagnostic shape for inline and worker-backed catch-up. */
export type SwmCatchupDiagnostics = SharedMemorySyncDiagnostics & {
  snapshotPlaneIncomplete: number;
  deferredBackpressure: number;
  continuationPasses: number;
  replayPhaseBytesReceived: number;
  snapshotPhaseBytesReceived: number;
  deniedPhases?: number;
  authorityUnanswered?: boolean;
};

/** How one peer's shared-memory round counts. */
export interface SwmCatchupRoundOptions {
  /** Selected SWM can resolve historical yields without erasing diagnostic counters. */
  completedWithoutFailure?: boolean;
  fromAuthority?: boolean;
  selectedScopeProven?: boolean;
  /** The agent accepted no row of the graph from this peer during the job. */
  deliveredNoRows?: boolean;
}

/** One peer's shared-memory round, as a driver hands it over. */
export interface SwmCatchupRound {
  readonly shared: SharedMemorySyncResult;
  readonly options?: SwmCatchupRoundOptions;
}

/** One accumulator for the first walk and every continuation in either driver. */
export class SwmCatchupRounds {
  readonly diagnostics: SwmCatchupDiagnostics = emptySharedMemorySyncResult();
  readonly tracker = new SwmCatchupPassTracker<SwmSnapshotCoverage>();
  readonly cleanPeerIds = new Set<string>();
  readonly completion: CatchupPlaneCompletionEvidence = {
    verifiedDataPeers: 0, emptyPeers: 0, authorityEmptyPeers: 0,
  };
  cleanDataSynced = 0;
  cleanHeldAssets = 0;

  get planeProvenByData(): boolean { return catchupPlaneProvenByData(this.completion); }

  fold(peerId: string, shared: SharedMemorySyncResult, options: SwmCatchupRoundOptions = {}): CatchupPlaneCompletionEvidence {
    const { completed, evidence } = updateProof(this.completion, this.diagnostics, shared, options);
    this.tracker.recordPeerRound(peerId, shared.swmCoverage, completed);
    if (completed) {
      this.cleanPeerIds.add(peerId);
      this.cleanDataSynced += shared.insertedDataTriples;
      if (sharedMemoryRoundFoundNothingMissing(shared)) this.cleanHeldAssets += shared.alreadyHeldAssets ?? 0;
    }
    return evidence;
  }

  /**
   * Retain the batch API for callers of the exported SwmCatchupRounds.
   * For incremental checks, reuse one preview() across the wave.
   *
   * Would the public plane be proven with these rounds folded in too? Each
   * round counts exactly as `fold` would count it, into copies, and this
   * accumulator is left as it is. `authority` says whether the graph's plane
   * authority has answered so far, absent when the graph has none: a clean
   * round of its own among these answers for it.
   */
  provenWith(rounds: readonly SwmCatchupRound[], authority?: { readonly answered: boolean }): boolean {
    const proof = this.preview();
    for (const round of rounds) proof.add(round);
    return proof.ready(authority);
  }

  /** One wave's provisional proof. Only the final walk-order fold commits
   * diagnostics, per-peer coverage and progress to the tracker. */
  preview() {
    const completion = { ...this.completion };
    const diagnostics: SwmCatchupDiagnostics = { ...this.diagnostics };
    let authorityCompleted = false;
    return {
      add({ shared, options = {} }: SwmCatchupRound): void {
        const { completed } = updateProof(completion, diagnostics, shared, options);
        if (options.fromAuthority && completed) authorityCompleted = true;
      },
      ready(authority?: { readonly answered: boolean }): boolean {
        return catchupPlaneReady(completion, {
          ...diagnostics,
          ...(authority ? { authorityUnanswered: !authority.answered && !authorityCompleted } : {}),
        }, { isPrivate: false });
      },
    };
  }
}

/** What one round adds to the plane's evidence, the same for `fold` and `provenWith`. */
function updateProof(
  completion: CatchupPlaneCompletionEvidence, diagnostics: SwmCatchupDiagnostics,
  shared: SharedMemorySyncResult, options: SwmCatchupRoundOptions,
): {
  completed: boolean;
  evidence: CatchupPlaneCompletionEvidence;
} {
  const completed = options.completedWithoutFailure
    ?? classifyDurableProgress(shared).completedWithoutFailure;
  const evidence = catchupPeerPlaneEvidence(shared, {
    completedWithoutFailure: completed, fromAuthority: options.fromAuthority, plane: 'shared-memory',
    deliveredNoRows: options.deliveredNoRows,
  });
  if (options.selectedScopeProven) evidence.selectedScopeCompletePeers = 1;
  // The driver's diagnostic envelope retains this object.
  Object.assign(diagnostics, mergeFleetSharedMemoryDiagnostics(diagnostics, shared));
  addCatchupPlaneEvidence(completion, evidence);
  return { completed, evidence };
}
