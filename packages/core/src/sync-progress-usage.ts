// SPDX-License-Identifier: Apache-2.0
import { observeSafely } from './observe-safely.js';

/**
 * In-process figures of sync catch-up, read once every five minutes by the daemon's
 * `sync_progress` line (#2063): what local pressure put off, which peers recovery went without,
 * and how many Context Graphs are still recovering.
 *
 * Every figure is recorded where the code already knows it, so none costs a store query, a chain
 * read or a request. Graph and peer ids are only counted, never reported, and each set of them is
 * bounded. All figures but `recovering` cover the time since the previous {@link SyncProgressUsage.take},
 * so only the periodic line may call it. Every recorder swallows its own failure: bookkeeping must
 * never reach sync code.
 */

/** Distinct ids kept per set. Past it the number is a lower bound and is marked as one. */
export const SYNC_PROGRESS_MAX_COUNTED_IDS = 1_024;
/** Distinct poll lanes kept; there are seven. A further one counts as `other`. */
const MAX_POLL_LANES = 16;

/** How many distinct ids were seen; `atLeast` when the bound left some out. */
export interface BoundedIdCount {
  readonly count: number;
  readonly atLeast: boolean;
}

export interface SyncProgressSnapshot {
  /** Gauge: graphs whose durable recovery ended a slice short of its terminal verified boundary and has not reached it since. */
  readonly recovering: BoundedIdCount;
  /** Graphs with a recovery slice that moved them forward: checkpoint advanced, or missing assets stored. */
  readonly advanced: BoundedIdCount;
  /** Graphs that were recovering and reached the boundary. */
  readonly reached: BoundedIdCount;
  /** Durable syncs put off because no local sync slot was free, and the graphs they were for. */
  readonly durableDeferrals: number;
  readonly deferredGraphs: BoundedIdCount;
  /** Times recovery went without a peer because a failed identity probe's backoff was open, and the peers. */
  readonly peerSkips: number;
  readonly skippedPeers: BoundedIdCount;
  /** Identity probes that failed, for recovery or not (one per probe, however many callers waited for it), and the peers. */
  readonly probeFailures: number;
  readonly probeFailedPeers: BoundedIdCount;
  /** Chain event scans that a store too busy for background work refused, by poll lane. */
  readonly storeBusyScans: Readonly<Record<string, number>>;
}

/** The owner of one node's unfinished recoveries. */
export interface RecoveringGraphsSource {
  recoveringGraphs(): BoundedIdCount;
}

class BoundedIds {
  private readonly ids = new Set<string>();
  private leftOut = false;

  add(id: string): void {
    if (this.ids.has(id)) return;
    if (this.ids.size >= SYNC_PROGRESS_MAX_COUNTED_IDS) this.leftOut = true;
    else this.ids.add(id);
  }

  count(): BoundedIdCount {
    return { count: this.ids.size, atLeast: this.leftOut };
  }
}

/** An exact number of events, and the distinct ids they were for. */
class Tally {
  events = 0;
  readonly ids = new BoundedIds();

  add(id: string): void {
    this.events += 1;
    this.ids.add(id);
  }
}

const emptyInterval = () => ({
  advanced: new BoundedIds(),
  reached: new BoundedIds(),
  deferrals: new Tally(),
  peerSkips: new Tally(),
  probeFailures: new Tally(),
  storeBusyScans: new Map<string, number>(),
});

export class SyncProgressUsage {
  private interval = emptyInterval();
  /** Held weakly: a stopped agent and its graphs must not outlive their owner here. */
  private sources: Array<WeakRef<RecoveringGraphsSource>> = [];

  /** A durable sync of the graph found no free local sync slot and was put off. */
  recordDurableDeferral(contextGraphId: string): void {
    observeSafely(() => this.interval.deferrals.add(contextGraphId));
  }

  /** Recovery left the peer out, or was refused it, inside the backoff of a failed probe. */
  recordPeerSkip(peerId: string): void {
    observeSafely(() => this.interval.peerSkips.add(peerId));
  }

  recordProbeFailure(peerId: string): void {
    observeSafely(() => this.interval.probeFailures.add(peerId));
  }

  recordStoreBusyScan(lane: string): void {
    observeSafely(() => {
      const scans = this.interval.storeBusyScans;
      const key = scans.has(lane) || scans.size < MAX_POLL_LANES ? lane : 'other';
      scans.set(key, (scans.get(key) ?? 0) + 1);
    });
  }

  recordRecoveryAdvanced(contextGraphId: string): void {
    observeSafely(() => this.interval.advanced.add(contextGraphId));
  }

  recordRecoveryReached(contextGraphId: string): void {
    observeSafely(() => this.interval.reached.add(contextGraphId));
  }

  watchRecoveringGraphs(source: RecoveringGraphsSource): void {
    observeSafely(() => {
      this.sources = [...this.sources.filter((ref) => ref.deref() !== undefined), new WeakRef(source)];
    });
  }

  /** The figures since the previous call, which then start at zero, and the graphs still recovering now. */
  take(): SyncProgressSnapshot {
    const { advanced, reached, deferrals, peerSkips, probeFailures, storeBusyScans } = this.interval;
    this.interval = emptyInterval();
    return {
      recovering: this.recovering(),
      advanced: advanced.count(),
      reached: reached.count(),
      durableDeferrals: deferrals.events,
      deferredGraphs: deferrals.ids.count(),
      peerSkips: peerSkips.events,
      skippedPeers: peerSkips.ids.count(),
      probeFailures: probeFailures.events,
      probeFailedPeers: probeFailures.ids.count(),
      storeBusyScans: Object.fromEntries(storeBusyScans),
    };
  }

  private recovering(): BoundedIdCount {
    let count = 0;
    let atLeast = false;
    for (const ref of this.sources) {
      const graphs = ref.deref()?.recoveringGraphs();
      count += graphs?.count ?? 0;
      atLeast ||= graphs?.atLeast ?? false;
    }
    return { count, atLeast };
  }

  /** Forgets everything. For tests, which share the process-wide instance. */
  reset(): void {
    this.interval = emptyInterval();
    this.sources = [];
  }
}

/** The process-wide instance sync, the chain event poller and the daemon share. */
export const syncProgressUsage = new SyncProgressUsage();
