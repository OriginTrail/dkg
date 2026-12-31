// A catch-up job for a public graph that is not registered on chain makes the
// selection that activates the graph's shared-memory lane at its start, beside
// its first steps, and again as its last step. The job's outcome does not
// depend on the first of the two.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CatchupRunner } from '../src/catchup-runner.js';
import { startContextGraphCatchupJob } from '../src/daemon/context-graph-catchup-job.js';
import { daemonState } from '../src/daemon/state.js';
import { CG, PUBLIC_UNREGISTERED, cleanEmptyRound, memberEdge } from './_helpers/readiness-member-edge.js';

type AdmissionAuthority = Parameters<typeof startContextGraphCatchupJob>[0]['admissionAuthority'];

interface JobOptions {
  /** Whether the lane is active before the job starts. */
  readonly active?: boolean;
  /** Whether the node accepted the owner's settings of a public graph without a registration. */
  readonly unregistered?: boolean;
  readonly includeSharedMemory?: boolean;
  /** What the first selection does. */
  readonly first?: () => Promise<void>;
  readonly advance?: (ms: number) => void;
  /** The lane a graph has: a private one has none of its own here. */
  readonly lane?: 'selected-public' | 'ordinary-private';
  /** The id the graph gets while the job runs. */
  readonly resolvesTo?: string;
}

vi.mock('../src/daemon/state.js', async (original) => ({
  ...await original<typeof import('../src/daemon/state.js')>(), DEBUG_SYNC_TRACE: true,
}));

describe('the start of a catch-up job', () => {
  const previousRunner = daemonState.catchupRunner;
  afterEach(() => { daemonState.catchupRunner = previousRunner; });

  async function runJob(options: JobOptions = {}) {
    const { active = false, unregistered = true, includeSharedMemory = true, lane = 'selected-public' } = options;
    const member = memberEdge();
    const agent = member.agent as any;
    agent.subscribeToContextGraph(CG);
    const lanes = new Set<string>(active ? [CG] : []);
    const steps: string[] = [];
    let selections = 0;
    agent.resolveRfc64SwmRecoveryRuntimeAuthorityV1 = (id: string) => ({ lane, active: lanes.has(id) });
    agent.hasAcceptedRfc64PublicUnregisteredAuthorityV1 = () => unregistered;
    agent.scheduleRfc64CatalogResponsibilityReconciliationV1 = (id: string) => { steps.push(`schedule ${id}`); return true; };
    agent.reconcileRfc64CatalogResponsibilityV1 = async (id: string) => {
      selections += 1;
      steps.push(`select ${id}`);
      if (selections === 1 && options.first !== undefined) await options.first();
      lanes.add(id);
    };
    agent.bootstrapRfc64CatalogContextGraphMetadataFromPeersV1 = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      options.advance?.(30);
      steps.push('pull');
      return 'already-confirmed';
    };
    const activeAtRun: boolean[] = [];
    daemonState.catchupRunner = {
      run: async ({ contextGraphId }) => {
        options.advance?.(50);
        steps.push(`run ${contextGraphId}`);
        activeAtRun.push(lanes.has(contextGraphId));
        if (options.resolvesTo !== undefined) member.node.aliases.set(CG, options.resolvesTo);
        return cleanEmptyRound();
      },
      close: async () => {},
    } satisfies CatchupRunner;
    const { job, settled } = startContextGraphCatchupJob({
      agent: member.agent, store: member.store,
      catchupTracker: { jobs: new Map(), latestByContextGraph: new Map() },
      contextGraphId: CG, includeSharedMemory, callerAgentAddress: undefined,
      admissionAuthority: PUBLIC_UNREGISTERED as AdmissionAuthority,
    });
    await settled;
    return { job, steps, activeAtRun, subscription: member.subscription() };
  }

  const outcome = ({ job, subscription }: Awaited<ReturnType<typeof runJob>>) => ({
    status: job.status, error: job.error, result: job.result, durablePlane: job.durablePlane,
    inactive: job.selectedLaneFoundInactive, subscription,
  });

  it('times receiver selection separately from metadata and the first peer walk', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    let now = 100;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const { job } = await runJob({
        first: async () => { await Promise.resolve(); now += 10; },
        advance: ms => { now += ms; },
      });
      // The first ten milliseconds of metadata overlap the receiver selection.
      for (const [stage, ms] of [['receiver-selection', 10], ['metadata', 40], ['first-walk', 50]]) {
        expect(log).toHaveBeenCalledWith(`[catchup] job=${job.jobId} contextGraph=${CG} stage=${stage} tookMs=${ms}`);
      }
    } finally {
      clock.mockRestore();
      log.mockRestore();
    }
  });

  it('activates the lane before the job asks its first peer', async () => {
    const { steps, activeAtRun, job } = await runJob();

    expect(steps).toEqual([`select ${CG}`, 'pull', `run ${CG}`, `select ${CG}`]);
    expect(activeAtRun).toEqual([true]);
    expect(job.status).toBe('done');
  });

  it('ends the same way when the selection at the start fails, and the graph goes back into the batch', async () => {
    const failed = await runJob({ first: async () => { throw new Error('the store is busy'); } });

    expect(failed.steps).toEqual([`select ${CG}`, `schedule ${CG}`, 'pull', `run ${CG}`, `select ${CG}`]);
    expect(outcome(failed)).toEqual(outcome(await runJob()));
  });

  it('ends the same way, and as soon, when the selection at the start takes longer than the job', async () => {
    const slow = await runJob({ first: () => new Promise(() => undefined) });

    expect(slow.steps).toEqual([`select ${CG}`, 'pull', `run ${CG}`, `select ${CG}`]);
    expect(outcome(slow)).toEqual(outcome(await runJob()));
  });

  it('activates the lane of the id that the graph got while the job ran', async () => {
    const resolved = `${CG}-named`;
    const { steps, activeAtRun } = await runJob({ resolvesTo: resolved });

    expect(steps.slice(3, 6)).toEqual([`select ${resolved}`, 'pull', `run ${resolved}`]);
    expect(activeAtRun).toEqual([true, true]);
  });

  it.each([
    ['whose lane is active', { active: true }],
    ['that is registered on chain', { unregistered: false }],
    ['that is private', { lane: 'ordinary-private' }],
    ['whose shared memory is not asked for', { includeSharedMemory: false }],
  ] as const)('leaves the selection of a graph %s to the last step', async (_name, options) => {
    const { steps } = await runJob(options);

    expect(steps.filter((step) => step.startsWith('select'))).toHaveLength(1);
    expect(steps.at(-1)).toBe(`select ${CG}`);
  });
});
