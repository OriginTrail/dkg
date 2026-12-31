import type { DashboardDB } from '@origintrail-official/dkg-node-ui';

/**
 * Apply node-ui.db's time-based retention every `intervalMs`. A prune runs in
 * short slices between other work and never rewrites the file. A failed prune
 * never crashes the daemon: the next interval runs it again.
 */
export function startDashboardRetentionPruner(opts: {
  dashDb: Pick<DashboardDB, 'prune'>;
  intervalMs: number;
}): ReturnType<typeof setInterval> {
  const prune = async (): Promise<void> => {
    try {
      await opts.dashDb.prune();
    } catch {
      // Never crash the daemon.
    }
  };
  const timer = setInterval(() => {
    void prune();
  }, opts.intervalMs);
  timer.unref();
  return timer;
}
