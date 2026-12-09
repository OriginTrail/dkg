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
  readonly deniedPeerIds = new Set<string>();
  cleanDataSynced = 0;
  cleanHeldAssets = 0;

  get planeProvenByData(): boolean { return this.cleanDataSynced > 0; }

  fold(peerId: string, shared: SharedMemorySyncResult, options: {
    /** Selected SWM can resolve historical yields without erasing diagnostic counters. */
    completedWithoutFailure?: boolean;
  } = {}): void {
    const completed = options.completedWithoutFailure
      ?? classifyDurableProgress(shared).completedWithoutFailure;
    // Keep the object identity used by the driver's diagnostic envelope.
    Object.assign(this.diagnostics, mergeFleetSharedMemoryDiagnostics(this.diagnostics, shared));
    this.tracker.recordPeerRound(peerId, shared.swmCoverage, completed);
    if (shared.deniedPhases > 0) this.deniedPeerIds.add(peerId);
    if (completed) {
      this.cleanPeerIds.add(peerId);
      this.cleanDataSynced += shared.insertedDataTriples;
      if (sharedMemoryRoundFoundNothingMissing(shared)) this.cleanHeldAssets += shared.alreadyHeldAssets ?? 0;
    }
  }
}
