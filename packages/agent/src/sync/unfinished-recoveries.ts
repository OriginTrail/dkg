// SPDX-License-Identifier: Apache-2.0
import {
  observeSafely, syncProgressUsage, SYNC_PROGRESS_MAX_COUNTED_IDS, type BoundedIdCount,
} from '@origintrail-official/dkg-core';

/**
 * The graphs of one node whose durable recovery is unfinished, for the
 * `sync_progress` line (#2063): a slice ran, or found no free sync slot, and
 * the graph has not reached its terminal verified boundary since. A graph
 * whose first slice reaches the boundary, as a check of a complete graph
 * does, is never one of them.
 */
export class UnfinishedRecoveries {
  /** Graph -> whether the node still recovers it. A graph that left the sync scope is dropped when next counted. */
  private readonly graphs = new Map<string, (() => boolean) | undefined>();

  /** A graph was once left out at the bound, and nothing here learns when it finishes: the number stays a lower bound. */
  private leftOut = false;

  constructor() {
    syncProgressUsage.watchRecoveringGraphs(this);
  }

  /**
   * A slice ended short of the boundary, or was deferred. `advanced`: it moved the graph forward.
   * `inScope` is kept until the graph is done, so it must not hold on to its round's state.
   */
  sliceEnded(contextGraphId: string, advanced: boolean, inScope?: () => boolean): void {
    observeSafely(() => {
      if (advanced) syncProgressUsage.recordRecoveryAdvanced(contextGraphId);
      if (this.graphs.has(contextGraphId) || this.graphs.size < SYNC_PROGRESS_MAX_COUNTED_IDS) {
        this.graphs.set(contextGraphId, inScope);
      } else this.leftOut = true;
    });
  }

  reachedBoundary(contextGraphId: string): void {
    if (this.graphs.delete(contextGraphId)) syncProgressUsage.recordRecoveryReached(contextGraphId);
  }

  recoveringGraphs(): BoundedIdCount {
    for (const [contextGraphId, inScope] of this.graphs) {
      observeSafely(() => { if (inScope?.() === false) this.graphs.delete(contextGraphId); });
    }
    return { count: this.graphs.size, atLeast: this.leftOut };
  }
}
