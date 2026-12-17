// The author of a public graph registered on chain writes into it while its
// node catches the graph up, and one remote peer straggles: it answers nothing
// for as long as its round lasts, while every other peer answers empty at once.
// A write waits for the catch-up to prove the graph writable
// (`context-graph-write-readiness.ts`). The catch-up used to wait for the
// straggler's whole round, so the write was refused as not writable yet. It
// now settles a short grace after the other peers proved the graph empty, and
// the write goes through while the straggler still answers.
//
// The author's node is the member-edge double with the real catch-up runner
// (its worker runs in this thread), the real activation catch-up, the agent's
// own write-preflight probe over an in-memory store that holds the author's
// declaration of the graph and nothing else, and the real write preflight that
// every write route runs.
//
// First: the harness mocks `node:worker_threads`, so the catch-up runner loaded
// below runs its real worker here.
import './helpers/catchup-runner-worker-test-harness.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ServerResponse } from 'node:http';
import { DKGAgent, sharedMemoryPeerDeliveriesFor } from '@origintrail-official/dkg-agent';
import { LocalContextGraphProvenance } from '../../agent/src/local-context-graph-provenance.js';
import { DKG_ONTOLOGY, contextGraphDataGraphUri, contextGraphMetaGraphUri } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import type { CatchupRunner } from '../src/catchup-runner.js';
import { CG, PEERS, emptyAnswer, memberEdge, resetBeforeFirstPageAnswer } from './_helpers/readiness-member-edge.js';
import { emptyCatchupTracker } from './_helpers/readiness-subscribe-routes.js';

await import('../src/catchup-runner-worker-impl.js');
const { createCatchupRunner } = await import('../src/catchup-runner.js');
const { daemonState } = await import('../src/daemon/state.js');
const { readinessRepeatTimers, cancelContextGraphReadinessRepeats } = await import(
  '../src/daemon/context-graph-readiness-repeat.js'
);
const { startActivationCatchups } = await import('../src/daemon/context-graph-activation-catchup.js');
const { writeReadinessWait } = await import('../src/daemon/context-graph-write-readiness.js');
const { startContextGraphCatchupProgress } = await import('../src/daemon/context-graph-catchup-progress-sources.js');
const { resolveRequiredWriteContextGraphId } = await import('../src/daemon/http-utils.js');

/** The author's agent: the curator its graph ids are scoped to. */
const AUTHOR = '0x1111111111111111111111111111111111111111';
/** The peer that straggles. */
const STRAGGLER = PEERS[5]!;

/** Admission of a public graph registered on chain: its finalized public policy. */
const REGISTERED_PUBLIC = Object.freeze({
  outcome: 'allowed', source: 'registered-chain', reason: 'chain-public',
  metadataBootstrap: 'eligible', grantScope: 'public',
});

/** The subscription as the node holds it until a catch-up proves the graph. */
const SUBSCRIBED_UNSYNCED = Object.freeze({
  subscribed: true, synced: false, sharedMemorySynced: false, metaSynced: true, syncMode: 'always-on',
});

interface WriteAnswer {
  status?: number;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
}

describe('a write into a public graph whose catch-up meets a straggler', () => {
  const previousRunner = daemonState.catchupRunner;
  const previousGrace = process.env.DKG_CATCHUP_STRAGGLER_GRACE_MS;
  const originalTimers = { set: readinessRepeatTimers.set, clear: readinessRepeatTimers.clear };
  const originalWait = { ...writeReadinessWait };
  const runners: CatchupRunner[] = [];
  const stores: OxigraphStore[] = [];
  const stops: Array<() => void> = [];
  const releases: Array<() => void> = [];

  beforeEach(() => {
    // As the daemon does when its catch-up runner starts.
    stops.push(startContextGraphCatchupProgress());
    // Repeats are armed on timers that never fire here.
    readinessRepeatTimers.set = () => ({});
    readinessRepeatTimers.clear = () => {};
    writeReadinessWait.timeoutMs = 3_000;
    writeReadinessWait.pollMs = 5;
  });

  afterEach(async () => {
    // The straggler's round ends, and with it the job, before the runner closes.
    for (const release of releases.splice(0)) release();
    for (const stop of stops.splice(0)) stop();
    cancelContextGraphReadinessRepeats();
    readinessRepeatTimers.set = originalTimers.set;
    readinessRepeatTimers.clear = originalTimers.clear;
    Object.assign(writeReadinessWait, originalWait);
    daemonState.catchupRunner = previousRunner;
    daemonState.catchupAcceptingJobs = true;
    if (previousGrace === undefined) delete process.env.DKG_CATCHUP_STRAGGLER_GRACE_MS;
    else process.env.DKG_CATCHUP_STRAGGLER_GRACE_MS = previousGrace;
    for (const runner of runners.splice(0)) await runner.close();
    for (const store of stores.splice(0)) await store.close();
  });

  /** The author's node, catching its graph up past a straggler that answers once released. */
  async function authorNode() {
    const member = memberEdge();
    member.node.authority = REGISTERED_PUBLIC;
    member.node.localAgents = [AUTHOR];
    member.node.namedAgent = AUTHOR;
    const asked: string[] = [];
    let stragglerAnswered = false;
    const straggling = new Promise<void>((resolve) => { releases.push(resolve); });
    member.node.answer = async (peerId: string) => {
      asked.push(peerId);
      if (peerId !== STRAGGLER) return emptyAnswer(peerId);
      // The straggler has the request, and leaves it unanswered.
      const answered = sharedMemoryPeerDeliveriesFor(member.agent).asking(STRAGGLER, CG);
      try {
        await straggling;
      } finally {
        answered();
      }
      stragglerAnswered = true;
      return resetBeforeFirstPageAnswer();
    };
    const store = new OxigraphStore();
    stores.push(store);
    // The author's declaration of its graph, in the graph's `_meta`.
    const subject = contextGraphDataGraphUri(CG);
    const graph = contextGraphMetaGraphUri(CG);
    await store.insert([
      { subject, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph },
      { subject, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: '"public"', graph },
      { subject, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: `did:dkg:agent:${AUTHOR}`, graph },
    ]);
    Object.assign(member.agent, {
      // The agent's own write-preflight probe, over the author's store.
      store,
      localContextGraphProvenance: new LocalContextGraphProvenance(),
      probeContextGraphWritePreflight: DKGAgent.prototype.probeContextGraphWritePreflight,
      contextGraphExists: DKGAgent.prototype.contextGraphExists,
      contextGraphHasLocalContent: DKGAgent.prototype.contextGraphHasLocalContent,
      curatorDidMatchesChecksumAgent: DKGAgent.prototype.curatorDidMatchesChecksumAgent,
      callerIsAllowlistedAgentParticipant: async () => false,
      listContextGraphs: async () => [],
    });
    const runner = createCatchupRunner(member.agent);
    runners.push(runner);
    daemonState.catchupRunner = runner;

    /** The node holds the subscription unsynced, and catches the graph up. */
    const catchUp = () => {
      member.restore({ ...SUBSCRIBED_UNSYNCED });
      stops.push(startActivationCatchups({
        agent: member.agent, store: member.store, catchupTracker: emptyCatchupTracker(), log: () => {},
      }));
    };

    /** One write by the author, through the preflight that every write route runs first. */
    const write = async () => {
      const answer: WriteAnswer = {};
      const res = {
        writeHead(status: number, headers?: Record<string, string>) {
          answer.status = status;
          answer.headers = headers;
          return res;
        },
        end(body?: string) {
          if (body) answer.body = JSON.parse(body);
        },
      } as unknown as ServerResponse;
      const startedAt = Date.now();
      const accepted = await resolveRequiredWriteContextGraphId(member.agent, CG, res, {
        callerAgentAddress: AUTHOR,
        allowLocalExactFallback: false,
      });
      return { accepted, answer, elapsedMs: Date.now() - startedAt };
    };

    return { member, asked, catchUp, write, stragglerAnswered: () => stragglerAnswered };
  }

  it('goes through a short grace after the other peers proved the graph, while the straggler still answers', async () => {
    process.env.DKG_CATCHUP_STRAGGLER_GRACE_MS = '200';
    const author = await authorNode();
    author.catchUp();

    const { accepted, answer, elapsedMs } = await author.write();

    expect(accepted).toBe(CG);
    expect(answer).toEqual({});
    expect(elapsedMs).toBeLessThan(writeReadinessWait.timeoutMs);
    expect(author.member.subscription()).toMatchObject({ subscribed: true, synced: true, sharedMemorySynced: true });
    expect([...author.asked].sort()).toEqual([...PEERS].sort());
    expect(author.stragglerAnswered()).toBe(false);
  });

  it('is refused as not writable yet, as before, when DKG_CATCHUP_STRAGGLER_GRACE_MS=off', async () => {
    process.env.DKG_CATCHUP_STRAGGLER_GRACE_MS = 'off';
    writeReadinessWait.timeoutMs = 500;
    const author = await authorNode();
    author.catchUp();

    const { accepted, answer, elapsedMs } = await author.write();

    expect(accepted).toBeNull();
    expect(elapsedMs).toBeGreaterThanOrEqual(500);
    expect(answer).toMatchObject({ status: 503, body: { code: 'CONTEXT_GRAPH_NOT_WRITABLE', retryable: true } });
    expect(author.member.subscription()).toMatchObject({ synced: false });
    expect(author.stragglerAnswered()).toBe(false);
  });
});
