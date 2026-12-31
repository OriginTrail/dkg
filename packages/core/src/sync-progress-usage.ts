// SPDX-License-Identifier: Apache-2.0
import { observeSafely } from './observe-safely.js';

/**
 * In-process figures of sync catch-up, read once every five minutes by the daemon's
 * `sync_progress` line (#2063): what sync stored, which graphs it completed, and what held it up.
 * Which graphs still recover is the agent's own state, and the daemon asks the agent for it.
 *
 * Progress is a Knowledge Asset that sync wrote and whose content the node did not hold at that
 * version. Reading held content again is none, so a check of a complete graph moves no figure
 * here, however many steps it takes.
 *
 * Every figure is recorded where the code already knows it, so none costs a store query, a chain
 * read or a request. Graph and peer ids are only counted, never reported, and each set of them is
 * bounded. Every recorder swallows its own failure: bookkeeping must never reach sync code.
 */

/** Distinct ids kept per bounded set: a set of this size stands for this many or more. */
export const SYNC_PROGRESS_MAX_COUNTED_IDS = 1_024;

/** Every figure covers the time since the previous {@link SyncProgressUsage.take}. */
export interface SyncProgressSnapshot {
  /** Graphs that reached their terminal verified boundary after sync had stored something for them. */
  readonly graphsReached: number;
  readonly assetsStored: number;
  readonly storedGraphs: number;
  /** Times a durable sync was put off because no local sync slot was free, and the graphs it was for. */
  readonly durableDeferrals: number;
  readonly deferredGraphs: number;
  /** Times recovery went without a peer because a failed identity probe's backoff was open, and the peers. */
  readonly peerSkips: number;
  readonly skippedPeers: number;
  /**
   * Identity probes that failed or whose proof was rejected, for recovery or not (one per probe, however many
   * callers waited for it), and the peers.
   */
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

export class SyncProgressUsage {
  private interval = emptyInterval();

  /** Sync wrote an asset with content that the node did not hold at that version. */
  recordAssetStored(contextGraphId: string): void {
    observeSafely(() => this.interval.stored.add(contextGraphId));
  }

  /** Recovery reached the graph's terminal verified boundary, after sync had stored something for it. */
  recordGraphReached(contextGraphId: string): void {
    observeSafely(() => this.interval.reached.add(contextGraphId));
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

  /** The figures since the previous call, which then start at zero. */
  take(): SyncProgressSnapshot {
    const { reached, stored, deferrals, peerSkips, probeFailures, storeBusyScans } = this.interval;
    this.interval = emptyInterval();
    return {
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
  }
}

/** The process-wide instance sync, the chain event poller and the daemon share. */
export const syncProgressUsage = new SyncProgressUsage();
