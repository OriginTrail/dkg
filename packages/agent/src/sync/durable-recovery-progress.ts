// SPDX-License-Identifier: Apache-2.0
import { syncProgressUsage } from '@origintrail-official/dkg-core';
import type { RecoveryObservation } from './durable-recovery-action.js';
import type { DurableRecoveryExecutionOutcome } from './durable-recovery-runner.js';

/** How many graphs outside the sync scope, without a running attempt, the node remembers to have stored something for. */
const MAX_REMEMBERED_OUTSIDE = 1_024;

interface TrackedGraph {
  /** Running attempts: one, or two for the moment in which an ended one gives way to the next. */
  attempts: number;
  /** Durable recovery is known to be short of the graph's terminal verified boundary. Only ever true in the sync scope. */
  recovering: boolean;
  /** Sync stored something for the graph since it last reached that boundary. */
  stored: boolean;
}

/** The graphs that the node syncs, as their owner shows them. */
export interface SyncScope {
  has(contextGraphId: string): boolean;
  /** Tells `follower` of each graph that joins or leaves from now on, once `has` answers accordingly. */
  follow(follower: SyncScopeFollower): void;
}

export interface SyncScopeFollower {
  joined(contextGraphId: string): void;
  left(contextGraphId: string): void;
}

/** One recovery attempt of a graph, told of each action and of its end. */
export interface RecoveryAttempt {
  actionEnded(observation: RecoveryObservation): void;
  /** `undefined`: the attempt threw. */
  attemptEnded(outcome: DurableRecoveryExecutionOutcome | undefined): void;
}

/**
 * What one agent's durable recovery knows of its graphs for the daemon's `sync_progress` line:
 * which of them it could not confirm as complete, and which finish followed stored assets. The
 * events themselves are counted in `syncProgressUsage`.
 *
 * It holds only a map and a set in memory: nothing here reads the store or the chain, or can fail sync.
 */
export class DurableRecoveryProgress {
  /**
   * Every graph with a running attempt, and every one in the sync scope that recovers or that sync
   * stored something for. None of these may be forgotten: the number that recover could reach zero
   * while some still do, a finish would go uncounted, and a peer without the graph would pass for
   * proof that it is complete. So there is no limit, but the node keeps more than this for each.
   */
  private readonly graphs = new Map<string, TrackedGraph>();
  /**
   * The other graphs that sync stored something for: outside the sync scope and without a running
   * attempt. Only the latest are kept, the oldest first.
   */
  private readonly storedOutside = new Set<string>();

  constructor(private readonly scope: SyncScope, private readonly maxRememberedOutside = MAX_REMEMBERED_OUTSIDE) {
    scope.follow({
      joined: (contextGraphId) => {
        if (!this.storedOutside.delete(contextGraphId)) return;
        this.graphs.set(contextGraphId, { attempts: 0, recovering: false, stored: true });
      },
      // It recovers no more, also when it comes back: an attempt has to ask for it again. That
      // something was stored for it is still known.
      left: (contextGraphId) => {
        const graph = this.graphs.get(contextGraphId);
        if (graph === undefined) return;
        graph.recovering = false;
        this.keep(contextGraphId, graph);
      },
    });
  }

  /** Sync wrote an asset with content that the node did not hold at that version. */
  assetStored(contextGraphId: string): void {
    syncProgressUsage.recordAssetStored(contextGraphId);
    const graph = this.graphs.get(contextGraphId) ?? { attempts: 0, recovering: false, stored: false };
    graph.stored = true;
    // From here on until the boundary, also while the transfer that stored it still runs. Without a
    // running attempt another part of sync stored it, and the graph may be complete.
    if (graph.attempts > 0) this.markRecovering(contextGraphId, graph);
    this.keep(contextGraphId, graph);
  }

  /** The runner starts an attempt of the graph. It ends each one once, with `attemptEnded`. */
  startAttempt(contextGraphId: string): RecoveryAttempt {
    const graph = this.graphs.get(contextGraphId)
      ?? { attempts: 0, recovering: false, stored: this.storedOutside.delete(contextGraphId) };
    graph.attempts += 1;
    this.keep(contextGraphId, graph);
    // What came of the last peer asked. Before one is asked, the attempt says nothing about the graph.
    let lastPeer: 'answered' | 'failed' | undefined;
    return {
      actionEnded: (observation) => {
        // A peer that has nothing for the graph proves nothing about one with stored assets.
        if (observation === 'complete' || (observation === 'empty' && !graph.stored)) {
          this.boundaryReached(contextGraphId, graph);
          return;
        }
        if (observation !== 'no-verdict') lastPeer = observation === 'failed' ? 'failed' : 'answered';
        // Something stored before the attempt counts from its first answer. Without any, this may be the check of a complete graph.
        if (lastPeer !== undefined && graph.stored) this.markRecovering(contextGraphId, graph);
      },
      attemptEnded: (outcome) => {
        if (outcome === 'deferred' && lastPeer === 'answered') {
          // A wait for a sync slot says nothing about the graph, and the peer asked right before it served
          // the graph. So an earlier failure counts no longer, and only assets stored since the boundary do.
          graph.recovering &&= graph.stored;
        } else if (outcome !== 'terminal' && lastPeer !== undefined) {
          this.markRecovering(contextGraphId, graph);
        }
        graph.attempts -= 1;
        this.keep(contextGraphId, graph);
      },
    };
  }

  /**
   * How many graphs recover now: their last attempt ended short of the boundary, or a running one
   * stored assets and has not reached it. Reading it changes nothing.
   */
  recoveringGraphs(): number {
    let recovering = 0;
    for (const graph of this.graphs.values()) if (graph.recovering) recovering += 1;
    return recovering;
  }

  /** The one place that marks a graph. One outside the sync scope is not marked: no change of the scope would clear it. */
  private markRecovering(contextGraphId: string, graph: TrackedGraph): void {
    if (this.scope.has(contextGraphId)) graph.recovering = true;
  }

  private boundaryReached(contextGraphId: string, graph: TrackedGraph): void {
    if (graph.stored) syncProgressUsage.recordGraphReached(contextGraphId);
    graph.stored = false;
    graph.recovering = false;
  }

  /** The one place that says how much of a graph is kept, and where. Told of each change that may end or start it. */
  private keep(contextGraphId: string, graph: TrackedGraph): void {
    if (graph.attempts > 0 || graph.recovering || (graph.stored && this.scope.has(contextGraphId))) {
      this.graphs.set(contextGraphId, graph);
      return;
    }
    this.graphs.delete(contextGraphId);
    if (!graph.stored) return;
    this.storedOutside.add(contextGraphId);
    for (const oldest of this.storedOutside) {
      if (this.storedOutside.size <= this.maxRememberedOutside) return;
      this.storedOutside.delete(oldest);
    }
  }
}
