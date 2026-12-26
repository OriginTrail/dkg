// SPDX-License-Identifier: Apache-2.0
import { syncProgressUsage } from '@origintrail-official/dkg-core';
import type { RecoveryObservation } from './durable-recovery-action.js';
import type { DurableRecoveryExecutionOutcome } from './durable-recovery-runner.js';

/** How many graphs outside the sync scope the node remembers to have stored something for, besides those with a running attempt. */
const MAX_UNCONFIRMED_GRAPHS = 1_024;

interface TrackedGraph {
  /** Running attempts: one, or two for the moment in which an ended one gives way to the next. */
  attempts: number;
  /** Durable recovery is known to be short of the graph's terminal verified boundary. Only ever true in the sync scope. */
  recovering: boolean;
  /** Sync stored something for the graph since it last reached that boundary. */
  stored: boolean;
}

/**
 * The graphs that sync stored something for since they last reached their boundary, while no attempt runs.
 *
 * None in the sync scope may be forgotten: its finish would go uncounted, and a peer without it would pass for
 * proof that it is complete. Of the others only the latest are kept, apart from them, so that a write never looks
 * at more than its own graph and those it displaces.
 */
class UnconfirmedGraphs {
  private readonly inScope = new Set<string>();
  /** The oldest first. */
  private readonly outside = new Set<string>();

  add(contextGraphId: string, scope: ReadonlySet<string>): void {
    if (scope.has(contextGraphId)) {
      this.inScope.add(contextGraphId);
      return;
    }
    this.outside.add(contextGraphId);
    this.forgetOldest();
  }

  delete(contextGraphId: string): boolean {
    return this.inScope.delete(contextGraphId) || this.outside.delete(contextGraphId);
  }

  scopeChanged(scope: ReadonlySet<string>): void {
    const graphs = [...this.outside, ...this.inScope];
    this.outside.clear();
    this.inScope.clear();
    for (const graph of graphs) (scope.has(graph) ? this.inScope : this.outside).add(graph);
    this.forgetOldest();
  }

  private forgetOldest(): void {
    for (const oldest of this.outside) {
      if (this.outside.size <= MAX_UNCONFIRMED_GRAPHS) return;
      this.outside.delete(oldest);
    }
  }
}

/**
 * What one agent's durable recovery knows of its graphs for the daemon's `sync_progress` line:
 * which of them it could not confirm as complete, and which finish followed stored assets. The
 * events themselves are counted in `syncProgressUsage`.
 *
 * It holds only maps in memory: nothing here reads the store or the chain, or can fail sync.
 */
export class DurableRecoveryProgress {
  /**
   * Every graph with a running attempt, and every recovering one. Not bounded: leaving some out
   * would let their number reach zero while they still recover, and the runner keeps more than
   * this for each of them.
   */
  private readonly graphs = new Map<string, TrackedGraph>();
  private readonly unconfirmed = new UnconfirmedGraphs();
  /** The graphs that the node syncs. */
  private scope: ReadonlySet<string> = new Set();

  /**
   * The node syncs these graphs from now on. One that left recovers no more, also when it comes back:
   * an attempt has to ask for it again. That something was stored for it is still known. The set is
   * kept as it is, so the caller must not change it later.
   */
  syncScopeChanged(contextGraphIds: ReadonlySet<string>): void {
    this.scope = contextGraphIds;
    this.unconfirmed.scopeChanged(this.scope);
    for (const [contextGraphId, graph] of this.graphs) {
      if (this.scope.has(contextGraphId)) continue;
      graph.recovering = false;
      this.release(contextGraphId, graph);
    }
  }

  /** Sync wrote an asset with content that the node did not hold at that version. */
  assetStored(contextGraphId: string): void {
    syncProgressUsage.recordAssetStored(contextGraphId);
    const graph = this.graphs.get(contextGraphId);
    if (!graph) {
      // No attempt runs: another part of sync stored it, and the graph may be complete.
      this.unconfirmed.add(contextGraphId, this.scope);
      return;
    }
    graph.stored = true;
    // From here on until the boundary, also while the transfer that stored it still runs.
    this.markRecovering(contextGraphId, graph);
  }

  /** The runner starts an attempt of the graph. It ends each one once, with `attemptEnded`. */
  startAttempt(contextGraphId: string): RecoveryAttemptProgress {
    const graph = this.graphs.get(contextGraphId)
      ?? { attempts: 0, recovering: false, stored: this.unconfirmed.delete(contextGraphId) };
    graph.attempts += 1;
    this.graphs.set(contextGraphId, graph);
    return new RecoveryAttemptProgress(contextGraphId, graph, {
      recovers: () => this.markRecovering(contextGraphId, graph),
      release: () => this.release(contextGraphId, graph),
    });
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

  /** Keeps no more of a graph than that it has stored assets, once no attempt runs and it does not recover. */
  private release(contextGraphId: string, graph: TrackedGraph): void {
    if (graph.attempts > 0 || graph.recovering) return;
    this.graphs.delete(contextGraphId);
    if (graph.stored) this.unconfirmed.add(contextGraphId, this.scope);
  }
}

/** One recovery attempt of a graph, told of each action and of its end. */
export class RecoveryAttemptProgress {
  /** What came of the last peer asked. Before one is asked, the attempt says nothing about the graph. */
  private lastPeer: 'answered' | 'failed' | undefined;

  constructor(
    private readonly contextGraphId: string,
    private readonly graph: TrackedGraph,
    private readonly record: { recovers(): void; release(): void },
  ) {}

  actionEnded(observation: RecoveryObservation): void {
    // A peer that has nothing for the graph proves nothing about one with stored assets.
    if (observation === 'complete' || (observation === 'empty' && !this.graph.stored)) {
      this.boundaryReached();
      return;
    }
    if (observation !== 'no-verdict') this.lastPeer = observation === 'failed' ? 'failed' : 'answered';
    // Something stored before the attempt counts from its first answer. Without any, this may be the check of a complete graph.
    if (this.lastPeer !== undefined && this.graph.stored) this.record.recovers();
  }

  private boundaryReached(): void {
    if (this.graph.stored) syncProgressUsage.recordGraphReached(this.contextGraphId);
    this.graph.stored = false;
    this.graph.recovering = false;
  }

  /** `undefined`: the attempt threw. */
  attemptEnded(outcome: DurableRecoveryExecutionOutcome | undefined): void {
    // A wait for a sync slot says nothing about the graph; a peer that failed right before it does.
    const short = outcome === 'deferred' ? this.lastPeer === 'failed' : this.lastPeer !== undefined;
    if (outcome !== 'terminal' && short) this.record.recovers();
    this.graph.attempts -= 1;
    this.record.release();
  }
}
