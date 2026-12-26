// SPDX-License-Identifier: Apache-2.0
import { syncProgressUsage } from '@origintrail-official/dkg-core';
import type { RecoveryActionOutcome } from './durable-recovery-action.js';
import type { DurableRecoveryExecutionOutcome } from './durable-recovery-runner.js';

/** Graphs outside recovery of which the node remembers that sync stored something for them. */
const MAX_UNCONFIRMED_GRAPHS = 1_024;

interface TrackedGraph {
  /** An attempt runs. */
  active: boolean;
  /** Durable recovery is known to be short of the graph's terminal verified boundary. */
  recovering: boolean;
  /** Sync stored something for the graph since it last reached that boundary. */
  stored: boolean;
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
  /** The other graphs that sync stored something for since they last reached their boundary. */
  private readonly unconfirmed = new Set<string>();

  /** Sync wrote an asset with content that the node did not hold at that version. */
  assetStored(contextGraphId: string): void {
    syncProgressUsage.recordAssetStored(contextGraphId);
    const graph = this.graphs.get(contextGraphId);
    if (graph) graph.stored = true;
    else this.keepUnconfirmed(contextGraphId);
  }

  /** The runner starts an attempt of the graph; it runs one at a time for each. */
  startAttempt(contextGraphId: string): RecoveryAttemptProgress {
    const graph = this.graphs.get(contextGraphId)
      ?? { active: true, recovering: false, stored: this.unconfirmed.delete(contextGraphId) };
    graph.active = true;
    this.graphs.set(contextGraphId, graph);
    return new RecoveryAttemptProgress(contextGraphId, graph, () => this.release(contextGraphId, graph));
  }

  /**
   * How many graphs recover now: their last attempt ended short of the boundary, or a running one
   * stored assets and has not reached it. A graph that is not `inScope` any more is dropped.
   */
  recoveringGraphs(inScope: (contextGraphId: string) => boolean): number {
    let recovering = 0;
    for (const [contextGraphId, graph] of this.graphs) {
      if (!graph.recovering) continue;
      if (inScope(contextGraphId)) {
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
    if (graph.active || graph.recovering) return;
    this.graphs.delete(contextGraphId);
    if (graph.stored) this.keepUnconfirmed(contextGraphId);
  }

  private keepUnconfirmed(contextGraphId: string): void {
    const graphs = this.unconfirmed;
    // A graph synced only for single assets never reaches a boundary: the oldest makes room.
    if (!graphs.has(contextGraphId) && graphs.size >= MAX_UNCONFIRMED_GRAPHS) graphs.delete(graphs.values().next().value!);
    graphs.add(contextGraphId);
  }
}

/** What an action says of the peer it asked. Undefined: nothing. */
function verdictOn({ accounting, admission, diagnostics }: RecoveryActionOutcome): 'answered' | 'failed' | undefined {
  // A slice that threw reports no admission, but says that its peer failed.
  const asked = admission === 'work-started' || (diagnostics.failedPeers ?? 0) > 0;
  // Unchanged is no verdict: the same peer is asked again, or was not asked.
  if (!asked || accounting === 'unchanged') return undefined;
  return accounting === 'failure' ? 'failed' : 'answered';
}

/** One recovery attempt of a graph, told of each action and of its end. */
export class RecoveryAttemptProgress {
  /** What came of the last peer asked. Before one is asked, the attempt says nothing about the graph. */
  private lastPeer: 'answered' | 'failed' | undefined;
  private open = true;

  constructor(
    private readonly contextGraphId: string,
    private readonly graph: TrackedGraph,
    private readonly release: () => void,
  ) {}

  actionEnded(outcome: RecoveryActionOutcome): void {
    this.lastPeer = verdictOn(outcome) ?? this.lastPeer;
    if (outcome.next === 'terminal') {
      this.boundaryReached((outcome.diagnostics.emptyResponses ?? 0) > 0);
    } else if (this.lastPeer !== undefined && this.graph.stored) {
      // Without a stored asset, the attempt may be the check of a complete graph.
      this.graph.recovering = true;
    }
  }

  private boundaryReached(emptyAnswer: boolean): void {
    // A peer that has nothing for the graph proves nothing about one with stored assets.
    if (emptyAnswer && this.graph.stored) return;
    if (this.graph.stored) syncProgressUsage.recordGraphReached(this.contextGraphId);
    this.graph.stored = false;
    this.graph.recovering = false;
  }

  /** `undefined`: the attempt threw. Only the first call counts. */
  attemptEnded(outcome?: DurableRecoveryExecutionOutcome): void {
    if (!this.open) return;
    this.open = false;
    // A wait for a sync slot says nothing about the graph; a peer that failed right before it does.
    const short = outcome === 'deferred' ? this.lastPeer === 'failed' : this.lastPeer !== undefined;
    if (outcome !== 'terminal' && short) this.graph.recovering = true;
    this.graph.active = false;
    this.release();
  }
}

const progressByAgent = new WeakMap<object, DurableRecoveryProgress>();

/** The one instance of an agent, which its recovery runner and its store step share. */
export function durableRecoveryProgressOf(agent: object): DurableRecoveryProgress {
  let progress = progressByAgent.get(agent);
  if (!progress) {
    progress = new DurableRecoveryProgress();
    progressByAgent.set(agent, progress);
  }
  return progress;
}
