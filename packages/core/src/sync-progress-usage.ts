// SPDX-License-Identifier: Apache-2.0
import { observeSafely } from './observe-safely.js';

/**
 * In-process figures of sync catch-up, read once every five minutes by the daemon's
 * `sync_progress` line (#2063): what sync stored, which graphs it still tries to complete, and
 * what held it up.
 *
 * Progress is a Knowledge Asset that sync wrote and the node did not hold at that version.
 * Reading held content again is none, so a check of a complete graph moves no figure here,
 * however many steps it takes.
 *
 * Every figure is recorded where the code already knows it, so none costs a store query, a chain
 * read or a request. Graph and peer ids are only counted, never reported, and each set of them is
 * bounded, except the graphs that recover: leaving some out would let the number reach zero while
 * they still do. Every recorder swallows its own failure: bookkeeping must never reach sync code.
 */

/** Distinct ids kept per bounded set: a set of this size stands for this many or more. */
export const SYNC_PROGRESS_MAX_COUNTED_IDS = 1_024;

/** All figures but `graphsRecovering` cover the time since the previous {@link SyncProgressUsage.take}. */
export interface SyncProgressSnapshot {
  /** Now, all of them: graphs whose last recovery attempt ended short of their terminal verified boundary, or that stored assets and have not reached it. */
  readonly graphsRecovering: number;
  /** Graphs that reached that boundary after sync had stored something for them. */
  readonly graphsReached: number;
  readonly assetsStored: number;
  readonly storedGraphs: number;
  /** Times a durable sync was put off because no local sync slot was free, and the graphs it was for. */
  readonly durableDeferrals: number;
  readonly deferredGraphs: number;
  /** Times recovery went without a peer because a failed identity probe's backoff was open, and the peers. */
  readonly peerSkips: number;
  readonly skippedPeers: number;
  /** Identity probes that failed, for recovery or not (one per probe, however many callers waited for it), and the peers. */
  readonly probeFailures: number;
  readonly probeFailedPeers: number;
  /** Chain event scans that a store too busy for background work refused, by poll lane. */
  readonly storeBusyScans: Readonly<Record<string, number>>;
}

/** An exact number of events, and the distinct ids they were for. */
class Tally {
  events = 0;
  readonly ids = new Set<string>();

  add(id: string): void {
    this.events += 1;
    if (this.ids.size < SYNC_PROGRESS_MAX_COUNTED_IDS) this.ids.add(id);
  }
}

const emptyInterval = () => ({
  reached: new Tally(),
  stored: new Tally(),
  deferrals: new Tally(),
  peerSkips: new Tally(),
  probeFailures: new Tally(),
  storeBusyScans: new Map<string, number>(),
});

interface RecoveringGraph {
  /** Whether the node still recovers the graph. */
  inScope?: () => boolean;
  /** Sync stored something for the graph since it last reached its boundary. */
  stored: boolean;
}

export class SyncProgressUsage {
  private interval = emptyInterval();
  /**
   * Not bounded here. These are graphs that the node's own recovery runner attempted, and the runner
   * keeps more than this for each of them; the ones the node no longer recovers leave at every sample.
   */
  private readonly recovering = new Map<string, RecoveringGraph>();
  /** The other graphs that sync stored something for since they last reached their boundary. */
  private readonly unconfirmed = new Set<string>();

  /** Sync wrote an asset of the graph that the node did not hold at that version. */
  recordAssetStored(contextGraphId: string): void {
    observeSafely(() => {
      this.interval.stored.add(contextGraphId);
      const graph = this.recovering.get(contextGraphId);
      if (graph) graph.stored = true;
      else this.keepUnconfirmed(contextGraphId);
    });
  }

  private keepUnconfirmed(contextGraphId: string): void {
    const graphs = this.unconfirmed;
    // A graph synced only for single assets never reaches a boundary: the oldest makes room.
    if (!graphs.has(contextGraphId) && graphs.size >= SYNC_PROGRESS_MAX_COUNTED_IDS) graphs.delete(graphs.values().next().value!);
    graphs.add(contextGraphId);
  }

  /**
   * Durable recovery is short of the graph's terminal verified boundary. While the attempt still
   * runs that may be the check of a complete graph, so it counts only once something was stored.
   * `inScope` is kept until the graph is done: it must not hold on to the attempt's state.
   */
  recordRecoveryShort(contextGraphId: string, attemptEnded: boolean, inScope?: () => boolean): void {
    observeSafely(() => {
      const graph = this.recovering.get(contextGraphId);
      if (graph) graph.inScope = inScope;
      else if (attemptEnded || this.unconfirmed.has(contextGraphId)) {
        this.recovering.set(contextGraphId, { inScope, stored: this.unconfirmed.delete(contextGraphId) });
      }
    });
  }

  /** An attempt reached the boundary. One reached by a peer's empty answer proves nothing about a graph with stored assets. */
  recordRecoveryReached(contextGraphId: string, emptyAnswer = false): void {
    observeSafely(() => {
      const stored = this.recovering.get(contextGraphId)?.stored ?? this.unconfirmed.has(contextGraphId);
      if (emptyAnswer && stored) return;
      this.recovering.delete(contextGraphId);
      this.unconfirmed.delete(contextGraphId);
      if (stored) this.interval.reached.add(contextGraphId);
    });
  }

  recordDurableDeferral(contextGraphId: string): void {
    observeSafely(() => this.interval.deferrals.add(contextGraphId));
  }

  /** Recovery left the peer out of a slice, or was refused it, inside the backoff of a failed probe. */
  recordPeerSkip(peerId: string): void {
    observeSafely(() => this.interval.peerSkips.add(peerId));
  }

  recordProbeFailure(peerId: string): void {
    observeSafely(() => this.interval.probeFailures.add(peerId));
  }

  recordStoreBusyScan(lane: string): void {
    observeSafely(() => {
      const scans = this.interval.storeBusyScans;
      scans.set(lane, (scans.get(lane) ?? 0) + 1);
    });
  }

  /** The figures since the previous call, which then start at zero, and the graphs still recovering now. */
  take(): SyncProgressSnapshot {
    for (const [contextGraphId, { inScope, stored }] of this.recovering) {
      if (inScope?.() !== false) continue;
      this.recovering.delete(contextGraphId);
      if (stored) this.keepUnconfirmed(contextGraphId);
    }
    const { reached, stored, deferrals, peerSkips, probeFailures, storeBusyScans } = this.interval;
    this.interval = emptyInterval();
    return {
      graphsRecovering: this.recovering.size,
      graphsReached: reached.ids.size,
      assetsStored: stored.events,
      storedGraphs: stored.ids.size,
      durableDeferrals: deferrals.events,
      deferredGraphs: deferrals.ids.size,
      peerSkips: peerSkips.events,
      skippedPeers: peerSkips.ids.size,
      probeFailures: probeFailures.events,
      probeFailedPeers: probeFailures.ids.size,
      storeBusyScans: Object.fromEntries(storeBusyScans),
    };
  }

  /** Forgets everything. For tests, which share the process-wide instance. */
  reset(): void {
    this.interval = emptyInterval();
    this.recovering.clear();
    this.unconfirmed.clear();
  }
}

/** The process-wide instance sync, the chain event poller and the daemon share. */
export const syncProgressUsage = new SyncProgressUsage();
