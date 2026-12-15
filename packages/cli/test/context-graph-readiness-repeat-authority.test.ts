// A member of a public graph that is registered on chain stayed `synced: false`
// when its catch-up job walked its peers before the node had accepted the
// graph's RFC-64 authority (issue #3281, seen on the devnet with the 10.0.25
// candidate). The graph's selected shared-memory lane was not active yet, so
// the walk asked no peer anything; the authority arrived about a second later,
// and nothing ran the job again. After a restart, the job that catches up the
// restored subscription met the same race, the authority 21 s after the walk.
// A walk that had the lane and still did not complete was not repeated either.
//
// First: the harness mocks `node:worker_threads`, so the catch-up runner loaded
// below runs its real worker, and its real wait for the selected lane, in this
// thread.
import './helpers/catchup-runner-worker-test-harness.js';
import { describe, expect, it, vi } from 'vitest';
import {
  CG,
  PEERS,
  emptyAnswer,
  memberEdge,
  revokedAnswer,
} from './_helpers/readiness-member-edge.js';
import { readinessRepeatHarness } from './_helpers/readiness-repeat-harness.js';
import { emptyCatchupTracker, nextFinishedJob, startReadinessRoutes } from './_helpers/readiness-subscribe-routes.js';

await import('../src/catchup-runner-worker-impl.js');
const { createCatchupRunner } = await import('../src/catchup-runner.js');
const { daemonState } = await import('../src/daemon/state.js');
const {
  CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS,
} = await import('../src/daemon/context-graph-readiness-repeat.js');
const { startActivationCatchups } = await import('../src/daemon/context-graph-activation-catchup.js');
const { toCatchupStatusResponse } = await import('../src/daemon/types.js');

/** Admission of a public graph registered on chain: its finalized public policy. */
const REGISTERED_PUBLIC = Object.freeze({
  outcome: 'allowed', source: 'registered-chain', reason: 'chain-public',
  metadataBootstrap: 'eligible', grantScope: 'public',
});

/** The row the agent installs when it restores a subscription whose job never proved it. */
const RESTORED_UNSYNCED = Object.freeze({
  subscribed: true, synced: false, sharedMemorySynced: false, metaSynced: true, syncMode: 'always-on',
});

describe('a registered public graph whose catch-up ran before its authority was accepted is caught up again', () => {
  const { servers, runners, stops, armed, fire } = readinessRepeatHarness();

  /**
   * A member Edge of the registered graph, with the real catch-up runner. The
   * node has not accepted the graph's RFC-64 authority yet: the graph has no
   * selected shared-memory lane, so the runner's wait for the lane has nothing
   * to wait for, and the walk asks no peer anything.
   */
  function registeredMember() {
    const member = memberEdge();
    member.node.authority = REGISTERED_PUBLIC;
    let accepted = false;
    const asked: string[] = [];
    const agent = member.agent as any;
    agent.resolveRfc64SwmRecoveryRuntimeAuthorityV1 = (contextGraphId: string) => ({
      kind: 'rfc64-swm-recovery-runtime-authority-v1',
      contextGraphId,
      lane: accepted ? 'selected-public' : null,
      active: accepted,
    });
    agent.syncSelectedSharedMemoryFromPeerDetailed = async (peerId: string) => {
      asked.push(peerId);
      return member.node.answer(peerId);
    };
    const runner = createCatchupRunner(member.agent);
    runners.push(runner);
    daemonState.catchupRunner = runner;
    return {
      member,
      runner,
      asked,
      /** The node accepts the graph's authority and activates its lane. */
      acceptAuthority: () => { accepted = true; },
    };
  }

  const startRoutes = (member: ReturnType<typeof memberEdge>) => startReadinessRoutes(member, servers);

  it('keeps inactivity on its own run result across later active and durable-only runs', async () => {
    const { runner, member, acceptAuthority } = registeredMember();
    member.node.answer = () => emptyAnswer();
    const first = await runner.run({ contextGraphId: CG, includeSharedMemory: true });
    acceptAuthority();
    const [active, durable] = await Promise.all([
      runner.run({ contextGraphId: CG, includeSharedMemory: true }),
      runner.run({ contextGraphId: CG, includeSharedMemory: false }),
    ]);
    expect(first).toMatchObject({ selectedLaneFoundInactive: true });
    expect(active).not.toHaveProperty('selectedLaneFoundInactive');
    expect(durable).not.toHaveProperty('selectedLaneFoundInactive');
  });

  it('keeps inactivity on a run that is still finishing while an active run starts and completes', async () => {
    const { runner, member, acceptAuthority } = registeredMember();
    member.node.answer = () => emptyAnswer();
    // Hold the inactive run in its finalization, after its lane check and before it returns.
    let reachedFinalization!: () => void;
    const inactiveFinalizing = new Promise<void>((resolve) => { reachedFinalization = resolve; });
    let releaseInactive!: () => void;
    const inactiveReleased = new Promise<void>((resolve) => { releaseInactive = resolve; });
    let holdNextFinalization = true;
    (member.agent as any).refreshMetaSyncedFlags = async () => {
      if (!holdNextFinalization) return;
      holdNextFinalization = false;
      reachedFinalization();
      await inactiveReleased;
    };

    const inactive = runner.run({ contextGraphId: CG, includeSharedMemory: true });
    await inactiveFinalizing;
    acceptAuthority();
    const active = await runner.run({ contextGraphId: CG, includeSharedMemory: true });
    releaseInactive();

    expect(await inactive).toMatchObject({ selectedLaneFoundInactive: true });
    expect(active).not.toHaveProperty('selectedLaneFoundInactive');
  });

  it('repeats the subscribe job once the authority is in place, and the member is proven synced', async () => {
    const { member, asked, acceptAuthority } = registeredMember();
    const api = await startRoutes(member);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const first = await api.subscribe();

    // The walk ran before the authority: no peer was asked for the graph's
    // shared memory, and the subscription stays unsynced.
    expect(asked).toEqual([]);
    expect(member.subscription()).toMatchObject({ subscribed: true, synced: false });
    // Before the fix a registered graph was never repeated: synced stayed
    // false until the next restart.
    expect(armed().map((timer) => timer.delayMs)).toEqual([CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS[0]]);
    expect(first.selectedLaneFoundInactive).toBe(true);
    // Inactivity is job state: the stored run result and the status view keep their shape.
    expect(first.result).toBeDefined();
    expect(first.result).not.toHaveProperty('selectedLaneFoundInactive');
    expect(toCatchupStatusResponse(first).result).not.toHaveProperty('selectedLaneFoundInactive');

    // The authority is accepted a second later; the repeat comes due after it.
    acceptAuthority();
    fire(armed()[0]);
    const repeat = await nextFinishedJob(api.catchupTracker, first.jobId);

    expect([...asked].sort()).toEqual([...PEERS].sort());
    expect(repeat.selectedLaneFoundInactive).toBeUndefined();
    expect(repeat.result?.cleanPlaneCompletions?.sharedMemory).toMatchObject({ emptyPeers: PEERS.length });
    expect(member.subscription()).toMatchObject({ subscribed: true, synced: true, sharedMemorySynced: true });
    expect(member.readiness()).toMatchObject({ sharedMemoryVerified: true });
    expect(armed()).toEqual([]);
    expect(log.mock.calls.flat().join('\n')).toContain(
      `[catchup] repeating the catch-up of "${CG}" (1 of ${CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS.length}): `
        + 'the graph is not proven synced yet; the last attempt ran before its RFC-64 authority was in place',
    );
  });

  it('repeats the job that catches up a restored subscription, while the authority is still on its way', async () => {
    const { member, asked, acceptAuthority } = registeredMember();
    member.restore({ ...RESTORED_UNSYNCED });
    const catchupTracker = emptyCatchupTracker();
    stops.push(startActivationCatchups({
      agent: member.agent, store: member.store, catchupTracker, log: () => {},
    }));

    const restored = await nextFinishedJob(catchupTracker);
    expect(member.subscription()).toMatchObject({ subscribed: true, synced: false });
    expect(armed().map((timer) => timer.delayMs)).toEqual([CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS[0]]);
    expect(restored.selectedLaneFoundInactive).toBe(true);

    // The first repeat comes due while the authority is still on its way (it
    // took 21 s on the devnet): that walk asks nobody either, and the next
    // repeat is armed.
    fire(armed()[0]);
    const early = await nextFinishedJob(catchupTracker, restored.jobId);
    expect(early.selectedLaneFoundInactive).toBe(true);
    expect(asked).toEqual([]);
    expect(member.subscription()).toMatchObject({ subscribed: true, synced: false });
    expect(armed().map((timer) => timer.delayMs)).toEqual([CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS[1]]);

    acceptAuthority();
    fire(armed()[0]);
    await nextFinishedJob(catchupTracker, early.jobId);

    expect([...asked].sort()).toEqual([...PEERS].sort());
    expect(member.subscription()).toMatchObject({ subscribed: true, synced: true, sharedMemorySynced: true });
    expect(armed()).toEqual([]);
  });

  it('repeats a registered graph whose walk had its lane and still did not complete', async () => {
    // The walk had the lane, and a revoked sync left the round incomplete, as
    // when the job's own metadata pull installs the graph's definition from
    // the chain and the lane's activation revokes the walk's recovery leases.
    // Before the fix a registered graph was not repeated for it, and stayed
    // unsynced for good.
    const { member, asked, acceptAuthority } = registeredMember();
    acceptAuthority();
    member.node.answer = (peerId) => (peerId === 'peer-1' ? revokedAnswer() : emptyAnswer(peerId));
    const api = await startRoutes(member);

    const job = await api.subscribe();

    expect(asked).toHaveLength(PEERS.length);
    expect(job.selectedLaneFoundInactive).toBeUndefined();
    expect(member.subscription()).toMatchObject({ subscribed: true, synced: false });
    expect(armed().map((timer) => timer.delayMs)).toEqual([CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS[0]]);

    // The revocation is over when the repeat comes due: every peer answers empty.
    member.node.answer = (peerId) => emptyAnswer(peerId);
    fire(armed()[0]);
    const repeat = await nextFinishedJob(api.catchupTracker, job.jobId);

    expect(repeat.result?.cleanPlaneCompletions?.sharedMemory).toMatchObject({ emptyPeers: PEERS.length });
    expect(member.subscription()).toMatchObject({ subscribed: true, synced: true, sharedMemorySynced: true });
    expect(armed()).toEqual([]);
  });

  it('records nothing for a job that did not ask for shared memory', async () => {
    // The first call's walk found the lane not active. A later call without
    // shared memory walks no lane, so the earlier job's finding is not its own.
    const { member } = registeredMember();
    const api = await startRoutes(member);
    expect((await api.subscribe()).selectedLaneFoundInactive).toBe(true);

    const durableOnly = await api.subscribe(false);

    expect(durableOnly.selectedLaneFoundInactive).toBeUndefined();
    expect(armed()).toEqual([]);
  });

  it('does not repeat a subscription known only by its on-chain name hash', async () => {
    // Nothing under a name-hash id can be proven: holders key the graph by its
    // cleartext id. Its job records nothing to repeat for.
    const { member } = registeredMember();
    (member.agent as any).describeContextGraphIdentity = () => ({
      state: 'name-hash-only', message: 'known only by its on-chain name hash',
    });
    const api = await startRoutes(member);

    const job = await api.subscribe();

    expect(job.status).toBe('unreachable');
    expect(job.selectedLaneFoundInactive).toBeUndefined();
    expect(armed()).toEqual([]);
  });
});
