import {
  createOperationContext,
  Logger,
  SYNC_PROGRESS_MAX_COUNTED_IDS,
  syncProgressUsage,
  type SyncProgressSnapshot,
} from '@origintrail-official/dkg-core';

/**
 * One `sync_progress` line every five minutes while sync has something to report: is the node
 * catching up, or stuck (#2063)? Answering that took counting single log lines across a log
 * rotation. It is logfmt, like `resource_usage`, and reads only what `syncProgressUsage` counted and
 * how many graphs the agent says recover.
 *
 * Line shape (one line, wrapped here):
 *   sync_progress interval_s=300 graphs_recovering=33 graphs_reached=9 assets_stored=5210
 *     stored_graphs=21 durable_deferrals=1240 deferred_graphs=37 peer_skips=310 skipped_peers=12
 *     probe_failures=14 probe_failed_peers=12 store_busy_scans=collectionUpdates:2
 *
 * `graphs_recovering` is read when the line is written; every other figure covers the time since
 * the previous tick, and in the first interval since the start of the daemon. `graphs_recovering` is
 * exact; in another number of graphs or peers `1024+` means 1,024 or more. The node is stuck when graphs recover and two lines in a row have
 * `assets_stored=0` and `graphs_reached=0`; the limits of that rule and the fields are described in
 * docs/use-dkg/backpressure-observability.md.
 *
 * Unlike `resource_usage` the line is not written while there is nothing to say: no graph
 * recovers and nothing was counted. After a line with recovering graphs one more always follows,
 * so the log shows `graphs_recovering=0` when they are done. A line that could not be written is
 * tried again at the next tick, as it is; until it is written, what sync does goes on counting for
 * the line after it.
 */
export const SYNC_PROGRESS_LOG_INTERVAL_MS = 5 * 60_000;

/** The figures of one line. */
export interface SyncProgressSample extends SyncProgressSnapshot {
  /** Now, all of them: graphs that durable recovery could not confirm as complete. */
  readonly graphsRecovering: number;
}

/** A number of distinct graphs or peers of one interval, which are counted only up to a bound. */
function ids(count: number): string {
  return count >= SYNC_PROGRESS_MAX_COUNTED_IDS ? `${SYNC_PROGRESS_MAX_COUNTED_IDS}+` : `${count}`;
}

export function formatSyncProgressLine(intervalSeconds: number, sample: SyncProgressSample): string {
  const lanes = Object.entries(sample.storeBusyScans).sort(([a], [b]) => (a < b ? -1 : 1));
  return [
    'sync_progress',
    `interval_s=${Math.max(0, Math.round(intervalSeconds))}`,
    `graphs_recovering=${sample.graphsRecovering}`,
    `graphs_reached=${ids(sample.graphsReached)}`,
    `assets_stored=${sample.assetsStored}`,
    `stored_graphs=${ids(sample.storedGraphs)}`,
    `durable_deferrals=${sample.durableDeferrals}`,
    `deferred_graphs=${ids(sample.deferredGraphs)}`,
    `peer_skips=${sample.peerSkips}`,
    `skipped_peers=${ids(sample.skippedPeers)}`,
    `probe_failures=${sample.probeFailures}`,
    `probe_failed_peers=${ids(sample.probeFailedPeers)}`,
    `store_busy_scans=${lanes.map(([lane, scans]) => `${lane}:${scans}`).join(',') || '-'}`,
  ].join(' ');
}

function nothingToSay({ storeBusyScans, ...figures }: SyncProgressSample): boolean {
  return Object.values(figures).every((figure) => figure === 0) && Object.keys(storeBusyScans).length === 0;
}

/** Log a line every `intervalMs` in which there is something to say, until stopped. */
export function startSyncProgressLog(options: {
  /** When the counted time began, for the first line: the start of the daemon, whose sync is counted too. Default: now. */
  since?: number;
  /** How many graphs recover now, from the agent that recovers them. */
  graphsRecovering: () => number;
  emit?: (line: string) => void;
  capture?: () => SyncProgressSnapshot;
  intervalMs?: number;
  now?: () => number;
}): { stop(): void } {
  const logger = new Logger('sync');
  const emit = options.emit ?? ((line: string) => logger.info(createOperationContext('system'), line));
  const capture = options.capture ?? (() => syncProgressUsage.take());
  const now = options.now ?? (() => Date.now());
  let lastTickAt = options.since ?? now();
  let recoveringLogged = false;
  /** The line that is still to be written. Its figures are counted nowhere else any more. */
  let unwritten: { readonly line: string; readonly recovering: boolean } | undefined;
  const writeOut = (): void => {
    if (unwritten === undefined) return;
    emit(unwritten.line);
    recoveringLogged = unwritten.recovering;
    unwritten = undefined;
  };
  const write = (): void => {
    try {
      // First the line that failed before. While it fails, no other sample is taken, so there is only ever one.
      writeOut();
      const at = now();
      // The agent first: a read that fails leaves the interval, its figures and its time, for the next line.
      const sample = { graphsRecovering: options.graphsRecovering(), ...capture() };
      const intervalSeconds = (at - lastTickAt) / 1000;
      lastTickAt = at;
      if (!recoveringLogged && nothingToSay(sample)) return;
      unwritten = { line: formatSyncProgressLine(intervalSeconds, sample), recovering: sample.graphsRecovering > 0 };
      writeOut();
    } catch {
      // A sample that could not be taken or a line that could not be written: the next tick is on time.
    }
  };
  const timer = setInterval(write, options.intervalMs ?? SYNC_PROGRESS_LOG_INTERVAL_MS);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
