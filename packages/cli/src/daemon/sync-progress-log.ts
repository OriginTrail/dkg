import {
  createOperationContext,
  Logger,
  syncProgressUsage,
  type BoundedIdCount,
  type SyncProgressSnapshot,
} from '@origintrail-official/dkg-core';

/**
 * One `sync_progress` line every five minutes while sync is catching up: is the node getting
 * there, or stuck (#2063)? Answering that took counting single log lines across a log rotation.
 * It is logfmt, like `resource_usage`, and reads only what `syncProgressUsage` counted.
 *
 * Line shape (one line, wrapped here):
 *   sync_progress interval_s=300 graphs_recovering=9 graphs_advanced=4 graphs_reached=3
 *     durable_deferrals=1240 deferred_graphs=37 peer_skips=310 skipped_peers=12
 *     probe_failures=14 probe_failed_peers=12 store_busy_scans=collectionUpdates:2
 *
 * `graphs_recovering` is read when the line is written; every other figure covers the time since
 * the previous tick. `256+` is a lower bound. The fields are described in
 * docs/use-dkg/backpressure-observability.md.
 *
 * Unlike `resource_usage` the line is not written while there is nothing to say: no graph
 * recovers and nothing was counted. After a line with recovering graphs one more always follows,
 * so the log shows `graphs_recovering=0` when catch-up ends.
 */
export const SYNC_PROGRESS_LOG_INTERVAL_MS = 5 * 60_000;

function ids({ count, atLeast }: BoundedIdCount): string {
  return atLeast ? `${count}+` : `${count}`;
}

export function formatSyncProgressLine(intervalSeconds: number, sample: SyncProgressSnapshot): string {
  const lanes = Object.entries(sample.storeBusyScans).sort(([a], [b]) => (a < b ? -1 : 1));
  return [
    'sync_progress',
    `interval_s=${Math.max(0, Math.round(intervalSeconds))}`,
    `graphs_recovering=${ids(sample.recovering)}`,
    `graphs_advanced=${ids(sample.advanced)}`,
    `graphs_reached=${ids(sample.reached)}`,
    `durable_deferrals=${sample.durableDeferrals}`,
    `deferred_graphs=${ids(sample.deferredGraphs)}`,
    `peer_skips=${sample.peerSkips}`,
    `skipped_peers=${ids(sample.skippedPeers)}`,
    `probe_failures=${sample.probeFailures}`,
    `probe_failed_peers=${ids(sample.probeFailedPeers)}`,
    `store_busy_scans=${lanes.map(([lane, scans]) => `${lane.replace(/\W/g, '_')}:${scans}`).join(',') || '-'}`,
  ].join(' ');
}

function nothingHappened(sample: SyncProgressSnapshot): boolean {
  return sample.recovering.count === 0 && sample.advanced.count === 0 && sample.reached.count === 0
    && sample.durableDeferrals === 0 && sample.peerSkips === 0 && sample.probeFailures === 0
    && Object.keys(sample.storeBusyScans).length === 0;
}

/** Log a line every `intervalMs` in which there is something to say, until stopped. */
export function startSyncProgressLog(options: {
  emit?: (line: string) => void;
  capture?: () => SyncProgressSnapshot;
  intervalMs?: number;
  now?: () => number;
} = {}): { stop(): void } {
  const logger = new Logger('sync');
  const emit = options.emit ?? ((line: string) => logger.info(createOperationContext('system'), line));
  const capture = options.capture ?? (() => syncProgressUsage.take());
  const now = options.now ?? (() => Date.now());
  let lastTickAt = now();
  let recoveringLogged = false;
  const write = (): void => {
    try {
      const at = now();
      const intervalSeconds = (at - lastTickAt) / 1000;
      lastTickAt = at;
      const sample = capture();
      if (!recoveringLogged && nothingHappened(sample)) return;
      emit(formatSyncProgressLine(intervalSeconds, sample));
      recoveringLogged = sample.recovering.count > 0;
    } catch {
      // A failed sample is skipped; the next one is taken on time.
    }
  };
  const timer = setInterval(write, options.intervalMs ?? SYNC_PROGRESS_LOG_INTERVAL_MS);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
