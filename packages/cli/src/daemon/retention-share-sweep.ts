/** The passive share sweep is constructed by its queue, which owns its store and admission state. */
import { ShareRetentionAdmissionUnavailableError, type ShareRetentionCounters } from '@origintrail-official/dkg-publisher';
import type { RetentionSweep, RetentionSweepContext, RetentionSweepCounters, RetentionSweepFactory } from './retention-timer.js';

/** The core's counters in the shape the periodic line reads. */
function toSweepCounters(counters: ShareRetentionCounters): RetentionSweepCounters {
  const pass = counters.lastCompletePass;
  return {
    deleted: counters.deleted, kept: counters.kept, skipped: counters.skipped, errors: counters.errors,
    lastCompletePass: pass ? { scanned: pass.scanned, wouldDelete: pass.wouldDelete, deleted: pass.deleted } : null,
  };
}

export function createShareRetentionSweep({ agent, settings, log }: RetentionSweepContext): RetentionSweep | undefined {
  const share = settings.share;
  if (share.mode === 'off') return undefined;
  const queue = agent.promoteQueue;
  if (!queue) throw new Error('the share promote queue is unavailable');
  try {
    const retention = queue.createRetention({
      mode: share.mode,
      intervalMs: share.intervalMs,
      batchSize: share.batchSize,
      succeededMaxAgeMs: share.succeededMaxAgeMs,
      benignFailedMaxAgeMs: share.benignFailedMaxAgeMs,
      rescanIntervalMs: share.rescanIntervalMs,
    });
    return {
      queue: 'share', mode: share.mode, intervalMs: share.intervalMs,
      runBatch: () => retention.runBatch(),
      counters: () => toSweepCounters(retention.counters()),
    };
  } catch (cause) {
    if (!(cause instanceof ShareRetentionAdmissionUnavailableError)) throw cause;
    log(`[error] [retention] share retention (mode=${share.mode}) was NOT started - ${cause.code}: ${cause.message}. `
      + 'The daemon keeps running with share retention off: nothing is judged or deleted. This is a wiring defect (the sweep was not created over the store object '
      + 'the promote queue was built with), not a configuration error; please report it.');
    return undefined;
  }
}

export const shareRetentionSweepFactory: RetentionSweepFactory = { queue: 'share', create: createShareRetentionSweep };
