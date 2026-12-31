// A public graph whose subscribe job ends unproven gets its catch-up job again
// until it is proven synced (issue #3207 item 3; seen on Base mainnet with
// 10.0.24, where a member stayed `synced: false` for good).
//
// First: the harness mocks `node:worker_threads`, so the catch-up runner loaded
// below runs its real worker in this thread.
import './helpers/catchup-runner-worker-test-harness.js';
import { describe, expect, it, vi } from 'vitest';
import type { CatchupJobResult, CatchupRunner } from '../src/catchup-runner.js';
import {
  CG,
  PUBLIC_UNREGISTERED,
  cleanEmptyRound,
  deniedRound,
  emptyAnswer,
  lossyEmptyRound,
  memberEdge,
  resetAfterFirstPageAnswer,
  resetBeforeFirstPageAnswer,
  revokedAnswer,
  waitUntil,
  type Authority,
} from './_helpers/readiness-member-edge.js';
import { jobSettled } from './_helpers/catchup-job-settled.js';
import { readinessRepeatHarness } from './_helpers/readiness-repeat-harness.js';
import { startReadinessRoutes } from './_helpers/readiness-subscribe-routes.js';
import { recordSharedMemoryPhaseFailure } from '@origintrail-official/dkg-agent/dist/sync/shared-memory-diagnostics.js';
import { sharedMemoryPeerDeliveriesFor } from '@origintrail-official/dkg-agent';

vi.mock('../src/daemon/context-graph-catchup-job.js', { spy: true });

await import('../src/catchup-runner-worker-impl.js');
const { createCatchupRunner } = await import('../src/catchup-runner.js');
const { daemonState } = await import('../src/daemon/state.js');
const {
  CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS,
  cancelContextGraphReadinessRepeats,
} = await import('../src/daemon/context-graph-readiness-repeat.js');
const { startContextGraphCatchupJob } = await import('../src/daemon/context-graph-catchup-job.js');
const { awaitContextGraphWriteReadiness } = await import('../src/daemon/context-graph-write-readiness.js');

describe('a public graph that its subscribe job left unproven is caught up again', () => {
  const { timers, servers, runners, armed, fire } = readinessRepeatHarness();

  async function startRoutes(member: ReturnType<typeof memberEdge>) {
    const api = await startReadinessRoutes(member, servers);
    return { ...api, subscribe: api.beginSubscribe };
  }

  function stubRunner(rounds: Array<() => CatchupJobResult>) {
    const runs: string[] = [];
    const runner: CatchupRunner = {
      run: async (request) => {
        runs.push(request.contextGraphId);
        const next = rounds[Math.min(runs.length, rounds.length) - 1];
        return next();
      },
      close: async () => {},
    };
    daemonState.catchupRunner = runner;
    return { runner, runs };
  }

  it('proves an empty graph after a first round in which this node revoked three of its own syncs', async () => {
    // Base mainnet, 10.0.24: the owner Edge created a public graph that is
    // not registered on chain, and a member subscribed while it was empty.
    const member = memberEdge();
    const revokedMidRound = new Set(['peer-2', 'peer-5', 'peer-8']);
    member.node.answer = (peerId) => (revokedMidRound.has(peerId) ? revokedAnswer() : emptyAnswer(peerId));
    const runner = createCatchupRunner(member.agent);
    runners.push(runner);
    daemonState.catchupRunner = runner;
    const api = await startRoutes(member);

    const firstJobId = await api.subscribe();
    const first = await api.finished(firstJobId);

    // The failed round on the empty graph. Five peers answered empty, three
    // answered and then failed, so "nobody has anything" is not established.
    expect(first.status).toBe('unreachable');
    expect(first.result.cleanPlaneCompletions.sharedMemory).toMatchObject({
      verifiedDataPeers: 0, emptyPeers: 5, incompleteResponders: 3,
    });
    expect(first.result.diagnostics.sharedMemory).toMatchObject({ failedPeers: 0, failedPhases: 3 });
    expect(member.subscription()).toMatchObject({ subscribed: true, synced: false });
    expect(member.readiness()).toMatchObject({ version: 1, sharedMemoryVerified: false });
    // Before the fix nothing ran the job again. Now the job arms one repeat.
    expect(armed().map((timer) => timer.delayMs)).toEqual([CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS[0]]);

    // Meanwhile root-scope shares reach the member on the catalog lane. That
    // lane writes no readiness, and the graph's shared-memory lane carries no
    // root-scope content, so the peers still answer both phases empty. The
    // revocation is over.
    member.node.answer = (peerId) => emptyAnswer(peerId);
    fire(armed()[0]);
    const repeatJobId = await waitUntil(() => {
      const latest = api.latestJobId();
      return latest !== firstJobId ? latest : undefined;
    }, 'the repeated job');
    const repeat = await api.finished(repeatJobId);

    expect(repeat.status).toBe('done');
    expect(repeat.result.cleanPlaneCompletions.sharedMemory).toMatchObject({ emptyPeers: 8 });
    expect(member.subscription()).toMatchObject({ subscribed: true, synced: true, sharedMemorySynced: true });
    expect(member.readiness()).toMatchObject({ version: 1, sharedMemoryVerified: true });
    // A proven graph arms nothing further.
    expect(armed()).toEqual([]);
  });

  it('proves an empty graph, and lets its first write through, when one peer resets its stream before its first page', async () => {
    // Testnet, 10.1.3: a relay-only peer on an older build opened the
    // shared-memory fetch on every round and reset it before the first page,
    // while every other peer answered empty. The job ended unproven every time,
    // the repeats ran, and the node refused its own writes into the new graph
    // as "still catching it up" until another member wrote.
    const member = memberEdge();
    member.node.answer = (peerId) => (
      peerId === 'peer-8' ? resetBeforeFirstPageAnswer() : emptyAnswer(peerId)
    );
    const runner = createCatchupRunner(member.agent);
    runners.push(runner);
    daemonState.catchupRunner = runner;
    const api = await startRoutes(member);

    const job = await api.finished(await api.subscribe());

    // That peer is a transport failure, the same as a peer never reached: it
    // stands aside from the round instead of voiding it.
    expect(job.result.cleanPlaneCompletions.sharedMemory).toMatchObject({ verifiedDataPeers: 0, emptyPeers: 7 });
    expect(job.result.cleanPlaneCompletions.sharedMemory.incompleteResponders).toBeUndefined();
    expect(job.result.diagnostics.sharedMemory).toMatchObject({ failedPeers: 1, failedPhases: 0, timedOutPhases: 0 });
    expect(job.status).toBe('done');
    expect(member.subscription()).toMatchObject({ subscribed: true, synced: true, sharedMemorySynced: true });
    expect(member.readiness()).toMatchObject({ version: 1, sharedMemoryVerified: true });
    expect(armed()).toEqual([]);
    // The write preflight finds the graph writable at once.
    await expect(awaitContextGraphWriteReadiness(member.agent, CG)).resolves.toBe('ready');
  });

  it('keeps an empty graph unproven, and repeats its job, when that peer\'s page carried rows before its stream reset', async () => {
    const member = memberEdge();
    member.node.answer = (peerId) => {
      if (peerId !== 'peer-8') return emptyAnswer(peerId);
      // The agent notes the rows it accepted from the peer's page.
      sharedMemoryPeerDeliveriesFor(member.agent).record(peerId, CG, 12);
      return resetAfterFirstPageAnswer();
    };
    const runner = createCatchupRunner(member.agent);
    runners.push(runner);
    daemonState.catchupRunner = runner;
    const api = await startRoutes(member);

    const job = await api.finished(await api.subscribe());

    // A peer that delivered rows and then failed may hold what the others do
    // not, so "nobody has anything" is not established.
    expect(job.result.cleanPlaneCompletions.sharedMemory).toMatchObject({ emptyPeers: 7, incompleteResponders: 1 });
    expect(job.result.diagnostics.sharedMemory).toMatchObject({ failedPeers: 0, failedPhases: 1 });
    expect(job.status).toBe('unreachable');
    expect(member.subscription()).toMatchObject({ subscribed: true, synced: false });
    expect(member.readiness()).toMatchObject({ version: 1, sharedMemoryVerified: false });
    expect(armed().map((timer) => timer.delayMs)).toEqual([CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS[0]]);
  });

  it('proves an empty graph after one short retry when that peer\'s page carried no row before its stream reset', async () => {
    const member = memberEdge();
    let asked = 0;
    member.node.answer = (peerId) => {
      if (peerId !== 'peer-8') return emptyAnswer(peerId);
      asked += 1;
      return resetAfterFirstPageAnswer();
    };
    const runner = createCatchupRunner(member.agent);
    runners.push(runner);
    daemonState.catchupRunner = runner;
    const api = await startRoutes(member);

    const job = await api.finished(await api.subscribe());

    // Nothing it delivered is missing here. It was asked once more, broke off
    // the same way, and stands aside from the round.
    expect(asked).toBe(2);
    expect(job.result.cleanPlaneCompletions.sharedMemory).toMatchObject({ emptyPeers: 7, brokeOffWithoutRowsPeers: 2 });
    expect(job.result.cleanPlaneCompletions.sharedMemory.incompleteResponders).toBeUndefined();
    expect(job.result.diagnostics.sharedMemory).toMatchObject({
      failedPeers: 0, failedPhases: 2, interruptedAnswerPhases: 2,
    });
    expect(job.status).toBe('done');
    expect(member.subscription()).toMatchObject({ subscribed: true, synced: true, sharedMemorySynced: true });
    expect(member.readiness()).toMatchObject({ version: 1, sharedMemoryVerified: true });
    expect(armed()).toEqual([]);
    await expect(awaitContextGraphWriteReadiness(member.agent, CG)).resolves.toBe('ready');
  });

  it('arms no repeat for a graph the job proved, a private graph, a denial or a job without shared memory', async () => {
    const cases: Array<{
      name: string;
      round: () => CatchupJobResult;
      authority?: Authority;
      includeSharedMemory?: boolean;
    }> = [
      { name: 'proven', round: cleanEmptyRound },
      {
        name: 'private',
        round: lossyEmptyRound,
        authority: { ...PUBLIC_UNREGISTERED, source: 'rfc64-private', reason: 'roster-member', grantScope: 'caller' },
      },
      { name: 'denied', round: deniedRound },
      { name: 'durable only', round: lossyEmptyRound, includeSharedMemory: false },
    ];
    for (const testCase of cases) {
      const member = memberEdge();
      if (testCase.authority) member.node.authority = testCase.authority;
      stubRunner([testCase.round]);
      const api = await startRoutes(member);
      const job = await api.finished(await api.subscribe(
        testCase.includeSharedMemory === false ? { includeSharedMemory: false } : {},
      ));
      expect({ name: testCase.name, status: job.status, armed: armed().length })
        .toMatchObject({ name: testCase.name, armed: 0 });
      if (testCase.name === 'denied') expect(job.status).toBe('denied');
    }
  });

  it.each([
    { name: 'proved the graph', status: 'done', repeats: false, round: cleanEmptyRound },
    { name: 'left it unproven', status: 'unreachable', repeats: true, round: lossyEmptyRound },
    { name: 'was put off', status: 'deferred', repeats: true, round: () => ({ ...lossyEmptyRound(), deferredBackpressure: 1 }) },
    { name: 'failed', status: 'failed', repeats: true, round: (): CatchupJobResult => { throw new Error('no peer answered'); } },
    { name: 'ran in the worker', status: 'done', repeats: false, round: undefined },
  ])('asks once for the published assets, after the job of a subscribe call that $name', async ({ status, repeats, round }) => {
    const member = memberEdge();
    if (round) stubRunner([round, cleanEmptyRound]);
    else {
      const runner = createCatchupRunner(member.agent);
      runners.push(runner);
      daemonState.catchupRunner = runner;
    }
    const api = await startRoutes(member);
    const asked: Array<{ contextGraphId: string; jobStatus: string | undefined; finished: boolean }> = [];
    member.agent.requestVmReconcilePassAfterSubscribe = (contextGraphId) => {
      const job = api.job(api.latestJobId()!);
      asked.push({ contextGraphId, jobStatus: job?.status, finished: job?.finishedAt !== undefined });
      return true;
    };

    const firstJobId = await api.subscribe();
    await jobSettled(firstJobId);

    // The job was over by then, with all it writes after its status. A repeat of it asks for nothing more.
    expect(asked).toEqual([{ contextGraphId: CG, jobStatus: status, finished: true }]);
    expect(armed()).toHaveLength(repeats ? 1 : 0);
    if (repeats) {
      fire(armed()[0]);
      const repeatJobId = await waitUntil(() => {
        const latest = api.latestJobId();
        return latest !== firstJobId ? latest : undefined;
      }, 'the repeated job');
      await jobSettled(repeatJobId);
    }
    expect(asked).toHaveLength(1);
  });

  it('asks for the published assets at the subscribe too, while its job still runs', async () => {
    const member = memberEdge();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    daemonState.catchupRunner = { run: async () => { await held; return cleanEmptyRound(); }, close: async () => undefined } as never;
    const asked: unknown[] = [];
    const ask = (when: string) => (contextGraphId: string) => {
      asked.push([when, contextGraphId, member.subscription()?.subscribed]);
      return true;
    };
    member.agent.requestVmReconcilePassAtSubscribe = ask('at the subscribe');
    member.agent.requestVmReconcilePassAfterSubscribe = ask('after the job');
    const api = await startRoutes(member);
    const jobId = await api.subscribe();
    expect(asked).toEqual([['at the subscribe', CG, true]]);
    release();
    await jobSettled(jobId);
    expect(asked).toEqual([['at the subscribe', CG, true], ['after the job', CG, true]]);
  });

  it.each([
    { name: 'its id', named: CG },
    { name: 'the name it got while its job ran', named: '0x1111111111111111111111111111111111111111/named-meanwhile' },
  ])('asks once for a registered graph under $name, with its on-chain id in the subscription', async ({ named }) => {
    const member = memberEdge();
    member.node.authority = {
      ...PUBLIC_UNREGISTERED,
      source: 'registered-chain', reason: 'chain-public', registration: 'registered', onChainId: 7n,
    };
    // A job whose graph gets its name goes on with a round under that name.
    stubRunner([() => { if (named !== CG) member.adopt(CG, named); return cleanEmptyRound(); }, cleanEmptyRound]);
    const asked: unknown[] = [];
    // The reconciler takes a graph by this row, so it has to be bound when the route asks.
    member.agent.requestVmReconcilePassAfterSubscribe = (contextGraphId) => {
      asked.push([contextGraphId, { ...member.agent.getSubscribedContextGraphs().get(contextGraphId) }]);
      return true;
    };
    const api = await startRoutes(member);
    await jobSettled(await api.subscribe());
    expect(asked).toEqual([[named, expect.objectContaining({ subscribed: true, onChainId: '7' })]]);
  });

  it('stops when the graph is unsubscribed, the daemon stops taking jobs or ends every repeat, or its runner was replaced', async () => {
    const stops: Array<{
      name: string;
      stop: (member: ReturnType<typeof memberEdge>) => string[] | undefined;
    }> = [
      { name: 'unsubscribed', stop: (member) => { member.unsubscribe(); return undefined; } },
      { name: 'shutting down', stop: () => { daemonState.catchupAcceptingJobs = false; return undefined; } },
      // What the daemon does when its shutdown begins.
      { name: 'every repeat ended', stop: () => { cancelContextGraphReadinessRepeats(); return undefined; } },
      { name: 'runner replaced', stop: () => stubRunner([cleanEmptyRound]).runs },
    ];
    for (const { name, stop } of stops) {
      const member = memberEdge();
      const { runs } = stubRunner([lossyEmptyRound, cleanEmptyRound]);
      const api = await startRoutes(member);
      await api.finished(await api.subscribe());
      const timer = armed()[0];
      expect({ name, delayMs: timer?.delayMs }).toEqual({ name, delayMs: CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS[0] });

      const replacementRuns = stop(member) ?? [];
      fire(timer);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect({ name, runs: runs.length + replacementRuns.length, armed: armed().length })
        .toEqual({ name, runs: 1, armed: 0 });
      daemonState.catchupAcceptingJobs = true;
    }
  });

  it('lets a newer subscribe call end the older chain; the newer job arms a first repeat of its own', async () => {
    const member = memberEdge();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const runs: string[] = [];
    daemonState.catchupRunner = {
      run: async (request) => {
        runs.push(request.contextGraphId);
        if (runs.length === 2) await held;
        return lossyEmptyRound();
      },
      close: async () => {},
    };
    const api = await startRoutes(member);
    await api.finished(await api.subscribe());
    const firstTimer = armed()[0];

    // The second call's job starts a chain of its own and clears the first
    // chain's repeat. A timer that fires anyway starts nothing.
    const secondJobId = await api.subscribe();
    await waitUntil(() => (runs.length === 2 ? true : undefined), 'the second job to run');
    expect(firstTimer.cleared).toBe(true);
    fire(firstTimer);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runs).toHaveLength(2);

    release();
    await api.finished(secondJobId);
    expect(armed().map((timer) => timer.delayMs)).toEqual([CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS[0]]);
  });

  it('ends the chain when a newer subscribe call does not ask for shared memory', async () => {
    const member = memberEdge();
    const { runs } = stubRunner([lossyEmptyRound]);
    const api = await startRoutes(member);
    await api.finished(await api.subscribe());
    const firstTimer = armed()[0];

    await api.finished(await api.subscribe({ includeSharedMemory: false }));

    expect(firstTimer.cleared).toBe(true);
    expect(armed()).toEqual([]);
    expect(runs).toHaveLength(2);
  });

  it('starts and arms nothing when a newer subscribe call arrives while a repeat reads admission', async () => {
    // The older repeat's admission read comes back either way: allowed, or
    // unavailable (which would otherwise arm that chain's next repeat).
    for (const answer of ['allowed', 'unavailable'] as const) {
      const member = memberEdge();
      const { runs } = stubRunner([lossyEmptyRound]);
      const api = await startRoutes(member);
      await api.finished(await api.subscribe());

      let releaseAdmission!: () => void;
      const admissionHeld = new Promise<void>((resolve) => { releaseAdmission = resolve; });
      let holdNext = true;
      member.node.authority = () => {
        if (!holdNext) return PUBLIC_UNREGISTERED;
        holdNext = false;
        return admissionHeld.then(() => {
          if (answer === 'unavailable') throw new Error('authority read timed out');
          return PUBLIC_UNREGISTERED;
        }) as unknown as Authority;
      };
      fire(armed()[0]);
      await waitUntil(() => (holdNext ? undefined : true), `${answer}: the repeat to read admission`);

      // The newer call's job runs, ends unproven and arms a first repeat of
      // its own chain; then the older repeat's admission read returns.
      await api.finished(await api.subscribe());
      const newerTimer = armed()[0];
      releaseAdmission();
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect({ answer, runs: runs.length, cleared: newerTimer?.cleared, armed: armed().length })
        .toEqual({ answer, runs: 2, cleared: false, armed: 1 });
      expect(armed()[0]).toBe(newerTimer);
      cancelContextGraphReadinessRepeats();
      timers.length = 0;
    }
  });

  it('checks again after its admission read: a daemon that stopped taking jobs meanwhile gets none', async () => {
    const member = memberEdge();
    const { runs } = stubRunner([lossyEmptyRound]);
    const api = await startRoutes(member);
    await api.finished(await api.subscribe());

    member.node.authority = () => {
      daemonState.catchupAcceptingJobs = false;
      return PUBLIC_UNREGISTERED;
    };
    fire(armed()[0]);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(runs).toHaveLength(1);
    expect(armed()).toEqual([]);
  });

  it('starts nothing while another job for the graph is in flight', async () => {
    const member = memberEdge();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const runs: string[] = [];
    daemonState.catchupRunner = {
      run: async (request) => {
        runs.push(request.contextGraphId);
        if (runs.length === 2) await held;
        return lossyEmptyRound();
      },
      close: async () => {},
    };
    const api = await startRoutes(member);
    await api.finished(await api.subscribe());

    // A job started on its own, without a subscribe call, is in flight when
    // the repeat comes due; the repeat leaves it alone.
    const { settled } = startContextGraphCatchupJob({
      agent: member.agent,
      store: member.store,
      catchupTracker: api.catchupTracker,
      contextGraphId: CG,
      includeSharedMemory: true,
      callerAgentAddress: undefined,
      admissionAuthority: PUBLIC_UNREGISTERED,
    });
    await waitUntil(() => (runs.length === 2 ? true : undefined), 'the other job to run');
    fire(armed()[0]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runs).toHaveLength(2);

    release();
    await settled;
    expect(armed()).toEqual([]);
  });

  it('counts a repeat whose admission read failed and stops when the graph is no longer public', async () => {
    const member = memberEdge();
    const { runs } = stubRunner([lossyEmptyRound]);
    const api = await startRoutes(member);
    await api.finished(await api.subscribe());

    // Authority could not answer when the first repeat came due: no job, and
    // the second repeat is armed with the second delay.
    member.node.authority = () => { throw new Error('authority read timed out'); };
    fire(armed()[0]);
    await waitUntil(() => (armed().length === 1 ? true : undefined), 'the next repeat');
    expect(runs).toHaveLength(1);
    expect(armed()[0].delayMs).toBe(CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS[1]);

    // The graph's admission is now a member grant, not a public one: stop.
    member.node.authority = { ...PUBLIC_UNREGISTERED, grantScope: 'caller' };
    fire(armed()[0]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runs).toHaveLength(1);
    expect(armed()).toEqual([]);
  });

  it('runs every repeat while the graph stays unproven, then stops and says so', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const member = memberEdge();
    const { runs } = stubRunner([lossyEmptyRound]);
    const api = await startRoutes(member);
    await api.finished(await api.subscribe());

    const delays: number[] = [];
    for (let repeat = 1; repeat <= CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS.length; repeat += 1) {
      const timer = armed()[0];
      delays.push(timer.delayMs);
      fire(timer);
      await waitUntil(() => (runs.length === repeat + 1 ? true : undefined), `repeat ${repeat}`);
      await api.finished(api.latestJobId()!);
    }

    expect(delays).toEqual([...CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS]);
    expect(armed()).toEqual([]);
    expect(member.subscription()).toMatchObject({ synced: false });
    expect(log.mock.calls.flat().join('\n')).toContain(
      `"${CG}" is still not proven synced after ${CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS.length} repeated catch-up job(s)`,
    );
  });
  /**
   * An unproven round whose shared-memory walk stopped making progress. The
   * coverage diagnostic describes one peer (`resolved` of 40); `inserted` is
   * the new data the job wrote from all of its peers; `fetchedMeta` is the
   * metadata peers served it, none when no peer was reached.
   */
  function stalledRound(resolved: number, inserted = 0, fetchedMeta = 27): () => CatchupJobResult {
    const total = 40;
    return () => {
      const round = lossyEmptyRound();
      return {
        ...round,
        diagnostics: {
          ...round.diagnostics!,
          sharedMemory: {
            ...round.diagnostics!.sharedMemory,
            // A clean walk: every round answered without a failure.
            failedPhases: 0,
            failedPeers: 0,
            timedOutPhases: 0,
            fetchedMetaTriples: fetchedMeta,
            insertedDataTriples: inserted,
            continuationStopReason: 'coverage-stalled',
            swmCoverage: {
              contextGraphId: CG,
              peerIdSuffix: 'peer0001',
              snapshotsResolved: resolved,
              snapshotsTotal: total,
              manifestComplete: true,
              descriptorsAuthoritative: true,
              missingCount: total - resolved,
              missingSample: [],
              materializationFailures: 0,
            },
          },
        },
      };
    };
  }

  it.each(['prepare', 'commit'] as const)('keeps retries armed after two readiness %s failures despite clean stalled diagnostics', async phase => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const member = memberEdge();
    const { runs } = stubRunner([stalledRound(12), stalledRound(12), cleanEmptyRound]);
    if (phase === 'prepare') {
      vi.spyOn(member.agent, 'prepareContextGraphReadinessWithPrivateEmptyVmV1')
        .mockRejectedValueOnce(new Error('readiness prepare failed'))
        .mockRejectedValueOnce(new Error('readiness prepare failed'));
    } else {
      vi.spyOn(member.store, 'setContextGraphReadinessProvenance')
        .mockImplementationOnce(() => { throw new Error('readiness commit failed'); })
        .mockImplementationOnce(() => { throw new Error('readiness commit failed'); });
    }
    const api = await startRoutes(member);
    expect(await api.finished(await api.subscribe())).toMatchObject({ status: 'failed' });
    fire(await waitUntil(() => armed()[0], 'first retry armed'));
    await waitUntil(() => runs.length === 2 ? true : undefined, 'first retry');
    expect(await api.finished(api.latestJobId()!)).toMatchObject({ status: 'failed' });
    fire(await waitUntil(() => armed()[0], 'second retry remains armed'));
    await waitUntil(() => runs.length === 3 ? true : undefined, 'second retry');
    await api.finished(api.latestJobId()!);
    expect(member.subscription()).toMatchObject({ synced: true });
    expect(armed()).toEqual([]);
  });

  it('ends the chain after two jobs in a row that stalled without writing anything new', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const member = memberEdge();
    const { runs } = stubRunner([stalledRound(12), stalledRound(12)]);
    const api = await startRoutes(member);
    await api.finished(await api.subscribe());

    // One stalled attempt is not enough: what stopped it may have passed.
    fire(await waitUntil(() => armed()[0], 'the first repeat armed'));
    await waitUntil(() => (runs.length === 2 ? true : undefined), 'the first repeat');
    await api.finished(api.latestJobId()!);
    await waitUntil(
      () => (log.mock.calls.flat().join('\n').includes('not repeating') ? true : undefined),
      'the line that ends the chain',
    );

    expect(log.mock.calls.flat().join('\n')).toContain(
      `not repeating the catch-up of "${CG}": two jobs in a row walked its peers until no pass made progress `
        + 'and wrote nothing new',
    );
    expect(armed()).toEqual([]);
    expect(runs).toHaveLength(2);
    expect(member.subscription()).toMatchObject({ synced: false });
  });

  it('keeps repeating while no peer served the graph or the work was deferred, and proves it once a peer answers', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const member = memberEdge();
    const noPeer = stalledRound(0, 0, 0);
    const deferred = () => ({ ...stalledRound(12)(), deferredBackpressure: 1 });
    // A continuation pass that was deferred shows only in the shared-memory diagnostic.
    const continuationDeferred = () => {
      const round = stalledRound(12)();
      return {
        ...round,
        diagnostics: { ...round.diagnostics!, sharedMemory: { ...round.diagnostics!.sharedMemory, deferredBackpressure: 2 } },
      };
    };
    const { runs } = stubRunner([
      noPeer, noPeer, deferred, deferred, continuationDeferred, continuationDeferred, cleanEmptyRound,
    ]);
    const api = await startRoutes(member);
    await api.finished(await api.subscribe());

    for (let repeat = 1; repeat <= 6; repeat += 1) {
      fire(await waitUntil(() => armed()[0], `repeat ${repeat} armed`));
      await waitUntil(() => (runs.length === repeat + 1 ? true : undefined), `repeat ${repeat}`);
      await api.finished(api.latestJobId()!);
    }

    expect(runs).toHaveLength(7);
    expect(member.subscription()).toMatchObject({ synced: true });
    expect(armed()).toEqual([]);
  });

  it('keeps repeating while any peer still delivers, though the coverage diagnostic stays the same', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const member = memberEdge();
    // The diagnostic peer stays at 12 of 40 throughout; the second job wrote new data from another peer.
    const { runs } = stubRunner([stalledRound(12), stalledRound(12, 4), stalledRound(12), stalledRound(12)]);
    const api = await startRoutes(member);
    await api.finished(await api.subscribe());

    for (let repeat = 1; repeat <= 3; repeat += 1) {
      fire(await waitUntil(() => armed()[0], `repeat ${repeat} armed`));
      await waitUntil(() => (runs.length === repeat + 1 ? true : undefined), `repeat ${repeat}`);
      await api.finished(api.latestJobId()!);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Stalled without progress in jobs 3 and 4 only: the chain ends after them.
    expect(armed()).toEqual([]);
    expect(runs).toHaveLength(4);
  });

  /**
   * A peer's answer for a graph whose manifest lists 40 snapshots, 12 of them
   * written here: its metadata arrived, nothing new did. `fault` is what went
   * wrong in the round, if anything.
   */
  function stalledAnswer(peerId: string, fault?: 'snapshot-timeout' | 'materialization' | 'local-yield') {
    const answer = emptyAnswer(peerId);
    const shared = {
      ...answer.shared,
      emptyResponses: 0,
      fetchedMetaTriples: 27,
      swmCoverage: { ...answer.shared.swmCoverage, snapshotsResolved: 12, snapshotsTotal: 40, missingCount: 28 },
    };
    if (fault === 'snapshot-timeout') {
      shared.timedOutPhases = 1;
      recordSharedMemoryPhaseFailure(shared, 'transport');
    } else if (fault === 'materialization') {
      shared.swmCoverage.materializationFailures = 1;
      recordSharedMemoryPhaseFailure(shared, 'materialization');
    } else if (fault === 'local-yield') {
      recordSharedMemoryPhaseFailure(shared, 'local-budget');
    }
    return { ...answer, shared };
  }

  function useRealRunner(member: ReturnType<typeof memberEdge>): void {
    const runner = createCatchupRunner(member.agent);
    runners.push(runner);
    daemonState.catchupRunner = runner;
  }

  it('ends the chain after two clean walks that stall at the same coverage', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const member = memberEdge();
    member.node.answer = (peerId) => stalledAnswer(peerId);
    useRealRunner(member);
    const api = await startRoutes(member);
    const first = await api.finished(await api.subscribe());
    expect(first.result.diagnostics.sharedMemory).toMatchObject({
      continuationStopReason: 'coverage-stalled', failedPhases: 0,
    });

    fire(await waitUntil(() => armed()[0], 'the first repeat armed'));
    const repeatJobId = await waitUntil(() => {
      const latest = api.latestJobId();
      return latest !== first.jobId ? latest : undefined;
    }, 'the repeat');
    await api.finished(repeatJobId);
    await waitUntil(
      () => (log.mock.calls.flat().join('\n').includes('not repeating') ? true : undefined),
      'the line that ends the chain',
    );

    expect(armed()).toEqual([]);
    expect(member.subscription()).toMatchObject({ subscribed: true, synced: false });
  });

  it.each(['snapshot-timeout', 'materialization', 'local-yield'] as const)(
    'keeps repeating after walks stalled by a %s, and proves the graph once it has cleared',
    async (fault) => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const member = memberEdge();
      member.node.answer = (peerId) => stalledAnswer(peerId, fault);
      useRealRunner(member);
      const api = await startRoutes(member);
      let jobId = await api.subscribe();
      await api.finished(jobId);
      const next = async (what: string): Promise<void> => {
        fire(await waitUntil(() => armed()[0], `${what} armed`));
        const previous = jobId;
        jobId = await waitUntil(() => {
          const latest = api.latestJobId();
          return latest !== previous ? latest : undefined;
        }, what);
        await api.finished(jobId);
      };

      // The fault lasts through the first repeat as well.
      await next('the first repeat');
      // Two walks that failed are no evidence of a stall: another repeat is
      // armed, and it proves the graph once the fault has cleared.
      member.node.answer = (peerId) => emptyAnswer(peerId);
      await next('the second repeat');

      expect(member.subscription()).toMatchObject({ subscribed: true, synced: true, sharedMemorySynced: true });
      expect(armed()).toEqual([]);
    },
  );

  it('keeps the newest job of a graph when the full job list drops an older one of the same graph', async () => {
    stubRunner([cleanEmptyRound]);
    const api = await startRoutes(memberEdge());
    // The list holds 100 jobs; the oldest of them is an earlier job of this graph.
    for (let n = 0; n < 100; n += 1) {
      const contextGraphId = n === 0 ? CG : `other-${n}`;
      api.catchupTracker.jobs.set(`job-${n}`, {
        jobId: `job-${n}`, contextGraphId, includeWorkspace: true, status: 'failed', queuedAt: n + 1, finishedAt: n + 1,
      });
      api.catchupTracker.latestByContextGraph.set(contextGraphId, `job-${n}`);
    }

    const newest = await api.subscribe();
    await api.finished(newest);

    expect(api.job('job-0')).toBeUndefined();
    expect(api.catchupTracker.jobs.size).toBe(100);
    expect(api.latestJobId()).toBe(newest);
  });

  it('repeats a job that local backpressure deferred, also when the metadata pull failed', async () => {
    const member = memberEdge();
    (member.agent as any).bootstrapRfc64CatalogContextGraphMetadataFromPeersV1 = async () => {
      throw new Error('no connected peer served the declaration');
    };
    const { runs } = stubRunner([() => ({ ...lossyEmptyRound(), deferredBackpressure: 1 }), cleanEmptyRound]);
    const api = await startRoutes(member);
    const firstJobId = await api.subscribe();
    const first = await api.finished(firstJobId);
    expect(first.status).toBe('deferred');

    fire(armed()[0]);
    const repeatJobId = await waitUntil(() => {
      const latest = api.latestJobId();
      return latest !== firstJobId ? latest : undefined;
    }, 'the repeated job');
    expect((await api.finished(repeatJobId)).status).toBe('done');
    expect(runs).toHaveLength(2);
    expect(member.subscription()).toMatchObject({ synced: true });
  });

  it('logs a repeat that throws and starts nothing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const member = memberEdge();
    const { runs } = stubRunner([lossyEmptyRound]);
    const api = await startRoutes(member);
    await api.finished(await api.subscribe());

    (member.agent as any).getSubscribedContextGraphs = () => {
      throw new Error('subscription store closed');
    };
    fire(armed()[0]);
    await waitUntil(() => (error.mock.calls.length > 0 ? true : undefined), 'the error line');

    expect(String(error.mock.calls[0]?.[0])).toContain(
      `readiness repeat for "${CG}" failed: subscription store closed`,
    );
    expect(runs).toHaveLength(1);
    expect(armed()).toEqual([]);
  });

  it('keeps the job tracker to a hundred jobs, dropping the oldest', async () => {
    const member = memberEdge();
    stubRunner([cleanEmptyRound]);
    (member.agent as any).subscribeToContextGraph(CG);
    const catchupTracker = { jobs: new Map<string, any>(), latestByContextGraph: new Map<string, string>() };
    for (let i = 0; i < 100; i += 1) {
      catchupTracker.jobs.set(`old-${i}`, {
        jobId: `old-${i}`, contextGraphId: `old-graph-${i}`, includeWorkspace: true, status: 'done', queuedAt: i,
      });
      catchupTracker.latestByContextGraph.set(`old-graph-${i}`, `old-${i}`);
    }

    const { job, settled } = startContextGraphCatchupJob({
      agent: member.agent,
      store: member.store,
      catchupTracker,
      contextGraphId: CG,
      includeSharedMemory: true,
      callerAgentAddress: undefined,
      admissionAuthority: PUBLIC_UNREGISTERED,
    });

    expect(catchupTracker.jobs.size).toBe(100);
    expect(catchupTracker.jobs.has('old-0')).toBe(false);
    expect(catchupTracker.latestByContextGraph.has('old-graph-0')).toBe(false);
    expect(catchupTracker.latestByContextGraph.get(CG)).toBe(job.jobId);
    await settled;
    expect(job.finishedAt).toEqual(expect.any(Number));
    expect(job.status).toBe('done');
    // A job started on its own is followed by nothing.
    expect(armed()).toEqual([]);
  });
});
