// Keeps the `settled` promise of each catch-up job a suite starts, in order, for
// what must be checked once everything that follows a job has run. Import it
// before the modules that start jobs.
import { vi } from 'vitest';

export const jobsSettled: Array<Promise<void>> = [];

vi.mock('../../src/daemon/context-graph-catchup-job.js', async (importOriginal) => {
  const jobs = await importOriginal<typeof import('../../src/daemon/context-graph-catchup-job.js')>();
  return {
    ...jobs,
    startContextGraphCatchupJob: (...args: Parameters<typeof jobs.startContextGraphCatchupJob>) => {
      const started = jobs.startContextGraphCatchupJob(...args);
      jobsSettled.push(started.settled);
      return started;
    },
  };
});
