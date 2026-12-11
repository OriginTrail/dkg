import { withCatchupPreparation } from '../src/catchup-preparation.js';
import { projectRegisteredPublicMetadataAuthority } from '@origintrail-official/dkg-agent/dist/registered-public-metadata-authority.js';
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
type AdmissionAuthority = Parameters<typeof startContextGraphCatchupJob>[0]['admissionAuthority'];

/** Admission of a public graph registered on chain, as the chain proves it. */
const REGISTERED_PUBLIC = Object.freeze({
  outcome: 'allowed',
  source: 'registered-chain',
  reason: 'chain-public',
  onChainId: 7n,
  metadataAuthority: projectRegisteredPublicMetadataAuthority(CG, { kind: 'public', onChainId: 7n }),
  metadataBootstrap: 'eligible',
  grantScope: 'public',
  registration: 'registered',
} as const);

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

  function startJob(
    member: Member,
    contextGraphId: string = CG,
    admissionAuthority: AdmissionAuthority = PUBLIC_UNREGISTERED as AdmissionAuthority,
  ) {
    daemonState.catchupRunner = withCatchupPreparation(member.agent, daemonState.catchupRunner!);
    const catchupTracker = { jobs: new Map<string, any>(), latestByContextGraph: new Map<string, string>() };
    return startContextGraphCatchupJob({
      agent: member.agent,
      store: member.store,
      catchupTracker,
      contextGraphId,
      includeSharedMemory: true,
      callerAgentAddress: undefined,
      admissionAuthority,
    });
  }

  async function runJob(member: Member, contextGraphId: string = CG, admissionAuthority?: AdmissionAuthority) {
    const { job, settled } = startJob(member, contextGraphId, admissionAuthority);
    await settled;
    return job;
  }

  /** Lets the event loop turn until `condition` holds, or fails after 100 turns. */
  async function until(condition: () => boolean) {
    for (let turn = 0; turn < 100 && !condition(); turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(condition()).toBe(true);
  }

  it('asks the peers connected after its run once more', async () => {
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

  it('stays running, with nothing committed, until the second pull has answered', async () => {
    const member = memberEdge();
    member.node.confirmedMeta = false;
    (member.agent as any).subscribeToContextGraph(CG);
    const steps: string[] = [];
    let answerSecondPull!: () => void;
    const secondPullAnswered = new Promise<void>((resolve) => { answerSecondPull = resolve; });
    (member.agent as any).bootstrapRfc64CatalogContextGraphMetadataFromPeersV1 = async (contextGraphId: string) => {
      if (!steps.includes(`run ${contextGraphId}`)) {
        steps.push(`pull ${contextGraphId}: not-found`);
        return 'not-found';
      }
      steps.push(`pull ${contextGraphId}: asking`);
      await secondPullAnswered;
      member.node.confirmedMeta = true;
      steps.push(`pull ${contextGraphId}: fetched`);
      return 'fetched';
    };
    stubRunner(cleanEmptyRound, steps);

    const { job, settled } = startJob(member);
    let jobSettled = false;
    void settled.then(() => { jobSettled = true; });
    await until(() => steps.includes(`pull ${CG}: asking`));
    // Give a job that went on without the pull's answer every chance to settle.
    for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));

    expect(jobSettled).toBe(false);
    expect(job.status).toBe('running');
    expect(job.result).toBeUndefined();
    expect(member.subscription()).toMatchObject({ subscribed: true, synced: false });

    answerSecondPull();
    await settled;

    expect(steps).toEqual([`pull ${CG}: not-found`, `run ${CG}`, `pull ${CG}: asking`, `pull ${CG}: fetched`]);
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

  it('settles the job as usual when the second pull fails', async () => {
    const member = memberEdge();
    (member.agent as any).subscribeToContextGraph(CG);
    const steps: string[] = [];
    (member.agent as any).bootstrapRfc64CatalogContextGraphMetadataFromPeersV1 = async (contextGraphId: string) => {
      if (!steps.includes(`run ${contextGraphId}`)) {
        steps.push(`pull ${contextGraphId}: not-found`);
        return 'not-found';
      }
      steps.push(`pull ${contextGraphId}: failed`);
      throw new Error('stream reset');
    };
    stubRunner(cleanEmptyRound, steps);

    const job = await runJob(member);

    expect(steps).toEqual([`pull ${CG}: not-found`, `run ${CG}`, `pull ${CG}: failed`]);
    expect(job.status).toBe('done');
    expect(job.error).toBeUndefined();
  });

  it('gives the second pull the chain proof of a registered public graph too', async () => {
    const member = memberEdge();
    (member.agent as any).subscribeToContextGraph(CG);
    const pulls: unknown[][] = [];
    const answers = ['not-found', 'chain-attested'];
    (member.agent as any).bootstrapRfc64CatalogContextGraphMetadataFromPeersV1 = async (...args: unknown[]) => {
      pulls.push(args);
      return answers[pulls.length - 1];
    };
    stubRunner(cleanEmptyRound, []);

    await runJob(member, CG, REGISTERED_PUBLIC as AdmissionAuthority);

    expect(pulls).toEqual([
      [CG, expect.any(AbortSignal), REGISTERED_PUBLIC.metadataAuthority],
      [CG, expect.any(AbortSignal), REGISTERED_PUBLIC.metadataAuthority],
    ]);
    for (const pull of pulls) expect(pull[2]).toBe(REGISTERED_PUBLIC.metadataAuthority);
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
