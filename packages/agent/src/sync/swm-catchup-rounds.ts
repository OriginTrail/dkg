import { addCatchupPlaneEvidence, catchupPeerPlaneEvidence, catchupPlaneProvenByData, type CatchupPlaneCompletionEvidence } from './catchup-proof.js';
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

  fold(peerId: string, shared: SharedMemorySyncResult, options: {
    /** Selected SWM can resolve historical yields without erasing diagnostic counters. */
    completedWithoutFailure?: boolean;
    fromAuthority?: boolean;
    selectedScopeProven?: boolean;
    /** The agent accepted no row of the graph from this peer during the job. */
    deliveredNoRows?: boolean;
  } = {}): CatchupPlaneCompletionEvidence {
    const completed = options.completedWithoutFailure
      ?? classifyDurableProgress(shared).completedWithoutFailure;
    // Keep the object identity used by the driver's diagnostic envelope.
    Object.assign(this.diagnostics, mergeFleetSharedMemoryDiagnostics(this.diagnostics, shared));
    this.tracker.recordPeerRound(peerId, shared.swmCoverage, completed);
    if (completed) {
      this.cleanPeerIds.add(peerId);
      this.cleanDataSynced += shared.insertedDataTriples;
      if (sharedMemoryRoundFoundNothingMissing(shared)) this.cleanHeldAssets += shared.alreadyHeldAssets ?? 0;
    }
    const evidence = catchupPeerPlaneEvidence(shared, {
      completedWithoutFailure: completed, fromAuthority: options.fromAuthority, plane: 'shared-memory',
      deliveredNoRows: options.deliveredNoRows,
    });
    if (options.selectedScopeProven) evidence.selectedScopeCompletePeers = 1;
    addCatchupPlaneEvidence(this.completion, evidence);
    return evidence;
  }
}
