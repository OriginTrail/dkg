// SPDX-License-Identifier: Apache-2.0
import { syncProgressUsage } from '@origintrail-official/dkg-core';
import type { RecoveryObservation } from './durable-recovery-action.js';
import type { DurableRecoveryExecutionOutcome } from './durable-recovery-runner.js';

/** How many graphs outside the sync scope the node remembers to have stored something for, besides those with a running attempt. */
const MAX_UNCONFIRMED_GRAPHS = 1_024;

/** The graphs that a node syncs now. The list is replaced when they change, and never edited. */
export type SyncScope = () => readonly string[] | undefined;

interface TrackedGraph {
  /** Running attempts: one, or two for the moment in which an ended one gives way to the next. */
  attempts: number;
  /** Durable recovery is known to be short of the graph's terminal verified boundary. */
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
   * this for each of them. A graph the node no longer recovers leaves at every read.
   */
  private readonly graphs = new Map<string, TrackedGraph>();
  private readonly unconfirmed = new UnconfirmedGraphs();
  private scopeList: ReturnType<SyncScope>;
  private scope: ReadonlySet<string> = new Set();

  constructor(private readonly syncScope: SyncScope) {}

  /** Sync wrote an asset with content that the node did not hold at that version. */
  assetStored(contextGraphId: string): void {
    syncProgressUsage.recordAssetStored(contextGraphId);
    const graph = this.graphs.get(contextGraphId);
    if (!graph) {
      // No attempt runs: another part of sync stored it, and the graph may be complete.
      this.unconfirmed.add(contextGraphId, this.currentScope());
      return;
    }
    graph.stored = true;
    // From here on until the boundary, also while the transfer that stored it still runs.
    graph.recovering = true;
  }

  /** The runner starts an attempt of the graph. It ends each one once, with `attemptEnded`. */
  startAttempt(contextGraphId: string): RecoveryAttemptProgress {
    const graph = this.graphs.get(contextGraphId)
      ?? { attempts: 0, recovering: false, stored: this.unconfirmed.delete(contextGraphId) };
    graph.attempts += 1;
    this.graphs.set(contextGraphId, graph);
    return new RecoveryAttemptProgress(contextGraphId, graph, () => this.release(contextGraphId, graph));
  }

  /**
   * How many graphs recover now: their last attempt ended short of the boundary, or a running one
   * stored assets and has not reached it. A graph that left the sync scope is dropped.
   */
  recoveringGraphs(): number {
    const scope = this.currentScope();
    let recovering = 0;
    for (const [contextGraphId, graph] of this.graphs) {
      if (!graph.recovering) continue;
      if (scope.has(contextGraphId)) {
        recovering += 1;
        continue;
      }
      graph.recovering = false;
      this.release(contextGraphId, graph);
    }
    return recovering;
  }

  /** Keeps no more of a graph than that it has stored assets, once no attempt runs and it does not recover. */
  private release(contextGraphId: string, graph: TrackedGraph): void {
    if (graph.attempts > 0 || graph.recovering) return;
    this.graphs.delete(contextGraphId);
    if (graph.stored) this.unconfirmed.add(contextGraphId, this.currentScope());
  }

  /** The sync scope as a set. It is made anew only once per change: a write of any graph without an attempt asks for it. */
  private currentScope(): ReadonlySet<string> {
    const list = this.syncScope();
    if (list !== this.scopeList) {
      this.scopeList = list;
      this.scope = new Set(list);
      this.unconfirmed.scopeChanged(this.scope);
    }
    return this.scope;
  }
}

/** One recovery attempt of a graph, told of each action and of its end. */
export class RecoveryAttemptProgress {
  /** What came of the last peer asked. Before one is asked, the attempt says nothing about the graph. */
  private lastPeer: 'answered' | 'failed' | undefined;

  constructor(
    private readonly contextGraphId: string,
    private readonly graph: TrackedGraph,
    private readonly release: () => void,
  ) {}

  actionEnded(observation: RecoveryObservation): void {
    // A peer that has nothing for the graph proves nothing about one with stored assets.
    if (observation === 'complete' || (observation === 'empty' && !this.graph.stored)) {
      this.boundaryReached();
      return;
    }
    if (observation !== 'no-verdict') this.lastPeer = observation === 'failed' ? 'failed' : 'answered';
    // Something stored before the attempt counts from its first answer. Without any, this may be the check of a complete graph.
    if (this.lastPeer !== undefined && this.graph.stored) this.graph.recovering = true;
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
    if (outcome !== 'terminal' && short) this.graph.recovering = true;
    this.graph.attempts -= 1;
    this.release();
  }
}
