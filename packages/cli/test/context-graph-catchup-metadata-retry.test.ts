// A catch-up job whose first metadata pull found no public declaration asks the
// peers connected after its run once more. The pull asks only the peers that
// are connected when it starts: on testnet, a member's relayed connection to
// the graph's curator reached its time limit in the second the pull ran, and
// reconnected a second later. The job still reported the graph synced, and
// every write to it was then refused as an unknown graph.
import { afterEach, describe, expect, it } from 'vitest';
import type { CatchupJobResult, CatchupRunner } from '../src/catchup-runner.js';
import { daemonState } from '../src/daemon/state.js';
import { startContextGraphCatchupJob } from '../src/daemon/context-graph-catchup-job.js';
import {
  CG,
  PUBLIC_UNREGISTERED,
  cleanEmptyRound,
  lossyEmptyRound,
  memberEdge,
} from './_helpers/readiness-member-edge.js';

type Member = ReturnType<typeof memberEdge>;

describe('a catch-up job whose first metadata pull found no declaration', () => {
  const previousRunner = daemonState.catchupRunner;

  afterEach(() => {
    daemonState.catchupRunner = previousRunner;
  });

  /**
   * The member's pulls answer in turn, the last answer repeating; a pull that
   * answers `fetched` installs the definition, as a peer's declaration does.
   */
  function scriptPulls(member: Member, answers: readonly string[], steps: string[]): string[] {
    const pulled: string[] = [];
    (member.agent as any).bootstrapRfc64CatalogContextGraphMetadataFromPeersV1 = async (contextGraphId: string) => {
      const answer = answers[Math.min(pulled.length, answers.length - 1)];
      pulled.push(contextGraphId);
      steps.push(`pull ${contextGraphId}: ${answer}`);
      if (answer === 'fetched') member.node.confirmedMeta = true;
      return answer;
    };
    return pulled;
  }

  function stubRunner(round: () => CatchupJobResult, steps: string[], onRun?: (contextGraphId: string) => void) {
    const runner: CatchupRunner = {
      run: async (request) => {
        steps.push(`run ${request.contextGraphId}`);
        onRun?.(request.contextGraphId);
        return round();
      },
      close: async () => {},
    };
    daemonState.catchupRunner = runner;
  }

  async function runJob(member: Member, contextGraphId: string = CG) {
    const catchupTracker = { jobs: new Map<string, any>(), latestByContextGraph: new Map<string, string>() };
    const { job, settled } = startContextGraphCatchupJob({
      agent: member.agent,
      store: member.store,
      catchupTracker,
      contextGraphId,
      includeSharedMemory: true,
      callerAgentAddress: undefined,
      admissionAuthority: PUBLIC_UNREGISTERED,
    });
    await settled;
    return job;
  }

  it('asks the peers connected after its run once more, and holds the definition before the job settles', async () => {
    const member = memberEdge();
    member.node.confirmedMeta = false;
    (member.agent as any).subscribeToContextGraph(CG);
    const steps: string[] = [];
    scriptPulls(member, ['not-found', 'fetched'], steps);
    stubRunner(cleanEmptyRound, steps);

    const job = await runJob(member);

    expect(steps).toEqual([`pull ${CG}: not-found`, `run ${CG}`, `pull ${CG}: fetched`]);
    expect(member.node.confirmedMeta).toBe(true);
    expect(job.status).toBe('done');
    expect(member.subscription()).toMatchObject({ subscribed: true, synced: true });
  });

  it('asks again when no peer was connected at its first pull', async () => {
    const member = memberEdge();
    member.node.confirmedMeta = false;
    (member.agent as any).subscribeToContextGraph(CG);
    const steps: string[] = [];
    scriptPulls(member, ['no-connected-peers', 'fetched'], steps);
    stubRunner(cleanEmptyRound, steps);

    const job = await runJob(member);

    expect(steps).toEqual([`pull ${CG}: no-connected-peers`, `run ${CG}`, `pull ${CG}: fetched`]);
    expect(job.status).toBe('done');
  });

  it('asks once more only, though the second pull finds nothing either', async () => {
    const member = memberEdge();
    (member.agent as any).subscribeToContextGraph(CG);
    const steps: string[] = [];
    scriptPulls(member, ['not-found'], steps);
    stubRunner(cleanEmptyRound, steps);

    await runJob(member);

    expect(steps).toEqual([`pull ${CG}: not-found`, `run ${CG}`, `pull ${CG}: not-found`]);
  });

  it.each([
    'fetched',
    'chain-attested',
    'already-confirmed',
    'local-author',
    'system-graph',
    'not-subscribed',
    'no-accepted-public-policy',
  ])('pulls once when its first pull answered %s', async (answer) => {
    const member = memberEdge();
    (member.agent as any).subscribeToContextGraph(CG);
    const steps: string[] = [];
    scriptPulls(member, [answer, 'fetched'], steps);
    stubRunner(cleanEmptyRound, steps);

    await runJob(member);

    expect(steps).toEqual([`pull ${CG}: ${answer}`, `run ${CG}`]);
  });

  it('pulls once when its first pull failed', async () => {
    const member = memberEdge();
    (member.agent as any).subscribeToContextGraph(CG);
    const steps: string[] = [];
    let pulls = 0;
    (member.agent as any).bootstrapRfc64CatalogContextGraphMetadataFromPeersV1 = async () => {
      pulls += 1;
      throw new Error('aborted');
    };
    stubRunner(cleanEmptyRound, steps);

    const job = await runJob(member);

    expect(pulls).toBe(1);
    expect(job.status).toBe('done');
  });

  it('leaves the second pull to the next job when local backpressure deferred this one', async () => {
    const member = memberEdge();
    (member.agent as any).subscribeToContextGraph(CG);
    const steps: string[] = [];
    scriptPulls(member, ['not-found', 'fetched'], steps);
    stubRunner(() => ({ ...lossyEmptyRound(), deferredBackpressure: 1 }), steps);

    const job = await runJob(member);

    expect(job.status).toBe('deferred');
    expect(steps).toEqual([`pull ${CG}: not-found`, `run ${CG}`]);
  });

  it('asks again under the cleartext id when the name hash resolved during the run', async () => {
    const member = memberEdge();
    const nameHash = `0x${'ab'.repeat(32)}`;
    member.restore({ subscribed: true, synced: false, syncMode: 'always-on' }, nameHash);
    const steps: string[] = [];
    const pulled = scriptPulls(member, ['not-found', 'not-found', 'fetched'], steps);
    stubRunner(cleanEmptyRound, steps, (contextGraphId) => {
      if (contextGraphId === nameHash) member.adopt(nameHash, CG);
    });

    const job = await runJob(member, nameHash);

    expect(job.resolvedContextGraphId).toBe(CG);
    expect(pulled).toEqual([nameHash, CG, CG]);
    expect(steps).toEqual([
      `pull ${nameHash}: not-found`,
      `run ${nameHash}`,
      `pull ${CG}: not-found`,
      `run ${CG}`,
      `pull ${CG}: fetched`,
    ]);
  });
});
