// SPDX-License-Identifier: Apache-2.0
import { BoundedLruCache, syncProgressUsage } from '@origintrail-official/dkg-core';
import type { SyncScope, SyncScopeChange } from '../agent-config-owner.js';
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

/** One recovery attempt of a graph, told of each action and of its end. */
export interface RecoveryAttempt {
  actionEnded(observation: RecoveryObservation): void;
  /** `undefined`: the attempt threw. */
  attemptEnded(outcome: DurableRecoveryExecutionOutcome | undefined): void;
}

/** Hears of each recovery attempt of a graph, of each time that a graph waiting for a sync slot is put off again, and of each peer skipped. */
export interface RecoveryAttemptObserver {
  /** The attempt starts. The runner ends each one once, with `attemptEnded`. */
  startAttempt(contextGraphId: string): RecoveryAttempt;
  /** See the constructor of `DurableRecoveryTurns` for when it does, and for the refusal that the admission counts itself. */
  putOffAgain(contextGraphId: string): void;
  /** The peer was not asked, because its last admission probe failed a short while ago. */
  peerSkipped(peerId: string): void;
}

/**
 * What one agent's durable recovery knows of its graphs for the daemon's `sync_progress` line:
 * which of them it could not confirm as complete, and which finish followed stored assets. The
 * events themselves are counted in `syncProgressUsage`.
 *
 * It holds only a map and a small cache in memory: nothing here reads the store or the chain, or can fail sync.
 */
export class DurableRecoveryProgress implements RecoveryAttemptObserver {
  /**
   * Every graph with a running attempt, and every one in the sync scope that recovers or that sync
   * stored something for. None of these may be forgotten: the number that recover could reach zero
   * while some still do, a finish would go uncounted, and a peer without the graph would pass for
   * proof that it is complete. So there is no limit, but the node keeps more than this for each.
   */
  private readonly graphs = new Map<string, TrackedGraph>();
  /**
   * The other graphs that sync stored something for: outside the sync scope and without a running
   * attempt. Only the latest are kept: a graph that something is stored for again is the latest once more.
   */
  private readonly storedOutside: BoundedLruCache<string, true>;

  constructor(private readonly scope: SyncScope, maxRememberedOutside = MAX_REMEMBERED_OUTSIDE) {
    this.storedOutside = new BoundedLruCache(maxRememberedOutside);
    scope.follow((change) => this.scopeChanged(change));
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

  putOffAgain(contextGraphId: string): void { syncProgressUsage.recordDurableDeferral(contextGraphId); }

  peerSkipped(peerId: string): void { syncProgressUsage.recordPeerSkip(peerId); }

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
        if (observation === 'unconfirmed') {
          // Nothing is known to be missing, so neither this end nor an earlier failure counts. Only assets
          // stored since the boundary do: whether the graph is complete with them was not confirmed yet.
          graph.recovering &&= graph.stored;
          lastPeer = undefined;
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

  private scopeChanged({ joined, left }: SyncScopeChange): void {
    // First those that joined: one that left may take the place of the oldest in `storedOutside`.
    for (const contextGraphId of joined) {
      if (!this.storedOutside.delete(contextGraphId)) continue;
      this.graphs.set(contextGraphId, { attempts: 0, recovering: false, stored: true });
    }
    // These recover no more, also when they come back: an attempt has to ask for them again. That
    // something was stored for them is still known.
    for (const contextGraphId of left) {
      const graph = this.graphs.get(contextGraphId);
      if (graph === undefined) continue;
      graph.recovering = false;
      this.keep(contextGraphId, graph);
    }
  }

  /** The one place that says how much of a graph is kept, and where. Told of each change that may end or start it. */
  private keep(contextGraphId: string, graph: TrackedGraph): void {
    if (graph.attempts > 0 || graph.recovering || (graph.stored && this.scope.has(contextGraphId))) {
      this.graphs.set(contextGraphId, graph);
      return;
    }
    this.graphs.delete(contextGraphId);
    if (graph.stored) this.storedOutside.set(contextGraphId, true);
  }
}
