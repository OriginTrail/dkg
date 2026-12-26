import { vi } from 'vitest';
import { startContextGraphCatchupJob } from '../../src/daemon/context-graph-catchup-job.js';

/**
 * Resolves once a started catch-up job is over and what follows it has run.
 * For a test file that mocks the module of the jobs with `{ spy: true }`.
 */
export function jobSettled(jobId: string): Promise<void> {
  const started = vi.mocked(startContextGraphCatchupJob).mock.results
    .find(({ type, value }) => type === 'return' && value.job.jobId === jobId);
  if (started === undefined) throw new Error(`no catch-up job ${jobId} was started`);
  return started.value.settled;
}
