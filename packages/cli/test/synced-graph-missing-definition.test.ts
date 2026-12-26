// SPDX-License-Identifier: Apache-2.0
//
// A subscription that counts as synced, whose node never got the graph's
// definition: a public graph with a plain name, subscribed before the
// definition could come from the chain. Nothing fetched it, so the graph
// could not be written to. The catch-up that runs at the node's start now
// fetches it, and stays small on a node with hundreds of graphs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerResponse } from 'node:http';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGEvent } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { DKGAgent } from '../../agent/src/index.js';
import {
  ACTIVATION_ADMISSION_RETRY_DELAYS_MS,
  DEFINITION_LOOKUP_TIMEOUT_MS,
  DEFINITION_LOOKUPS_PER_START,
  startActivationCatchups,
} from '../src/daemon/context-graph-activation-catchup.js';
import { CONTEXT_GRAPH_READINESS_VERSION } from '../src/context-graph-readiness.js';
import { ContextGraphCatchupCoordinator } from '../src/daemon/context-graph-catchup-coordinator.js';
import { cancelContextGraphReadinessRepeats, readinessRepeatTimers } from '../src/daemon/context-graph-readiness-repeat.js';
import { resolveRequiredWriteContextGraphId } from '../src/daemon/http-utils.js';
import { daemonState } from '../src/daemon/state.js';
import { CG, cleanEmptyRound, memberEdge, waitUntil } from './_helpers/readiness-member-edge.js';

// Use one agent module graph when CLI helpers import its public entry point.
vi.mock('@origintrail-official/dkg-agent', () => import('../../agent/src/index.js'));

const ON_CHAIN_ID = '41';
const SYNCED = Object.freeze({
  subscribed: true, synced: true, sharedMemorySynced: true, metaSynced: true, syncMode: 'always-on', onChainId: ON_CHAIN_ID,
});
const REGISTERED_PUBLIC = Object.freeze({
  outcome: 'allowed', source: 'registered-chain', reason: 'chain-public', metadataBootstrap: 'eligible',
  grantScope: 'public', onChainId: BigInt(ON_CHAIN_ID),
});

describe('the definition of a graph that counts as synced', () => {
  const previousRunner = daemonState.catchupRunner;
  const previousCoordinator = daemonState.backgroundCatchups;
  const originalTimers = { set: readinessRepeatTimers.set, clear: readinessRepeatTimers.clear };
  let armed: Array<{ callback: () => void; delayMs: number }> = [];
  let runs: string[] = [];
  let stop = () => {};
  let logs: string[] = [];

  beforeEach(() => {
    armed = []; runs = []; logs = [];
    daemonState.backgroundCatchups = new ContextGraphCatchupCoordinator();
    daemonState.catchupRunner = {
      run: async (request) => { runs.push(request.contextGraphId); return cleanEmptyRound(); },
      close: async () => {},
    };
    readinessRepeatTimers.set = (callback: () => void, delayMs: number) => {
      const timer = { callback, delayMs };
      armed.push(timer);
      return timer;
    };
    readinessRepeatTimers.clear = (handle: unknown) => { armed = armed.filter((timer) => timer !== handle); };
  });

  afterEach(() => {
    stop();
    cancelContextGraphReadinessRepeats();
    daemonState.backgroundCatchups.dispose();
    daemonState.backgroundCatchups = previousCoordinator;
    daemonState.catchupRunner = previousRunner;
    readinessRepeatTimers.set = originalTimers.set;
    readinessRepeatTimers.clear = originalTimers.clear;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Every row carries its readiness record: the daemon migrates the older ones before it starts the catch-ups. */
  const store = {
    getContextGraphReadinessProvenance: () => ({
      version: CONTEXT_GRAPH_READINESS_VERSION, durableVerified: true, sharedMemoryVerified: true, updatedAt: 0,
    }),
    setContextGraphReadinessProvenance: () => {},
  };
  const start = (agent: DKGAgent) => {
    stop = startActivationCatchups({
      agent: agent as never, store, log: (line) => logs.push(line),
      catchupTracker: { jobs: new Map(), latestByContextGraph: new Map() },
    });
  };

  /** A member node (agent double) that holds the definitions of `described` only. */
  function node(described: Iterable<string> = []) {
    const member = memberEdge();
    // Each start begins at a random graph; here at the first one, unless a test says otherwise.
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const held = new Set(described);
    const pulls: string[] = [];
    const reads: string[] = [];
    const state = { outcome: 'chain-attested', pull: undefined as undefined | ((signal: AbortSignal) => Promise<string>) };
    member.node.authority = REGISTERED_PUBLIC;
    Object.assign(member.agent, {
      getExplicitAccessPolicy: async (id: string) => { reads.push(id); return held.has(id) ? 'public' : null; },
      bootstrapRfc64CatalogContextGraphMetadataFromPeersV1: async (id: string, signal: AbortSignal, proof: unknown) => {
        expect(proof).toEqual({ contextGraphId: id, onChainId: ON_CHAIN_ID });
        pulls.push(id);
        const outcome = state.pull ? await state.pull(signal) : state.outcome;
        if (outcome === 'chain-attested') held.add(id);
        return outcome;
      },
    });
    return { ...member, pulls, reads, state };
  }
  const settled = () => new Promise((resolve) => setTimeout(resolve, 30));

  it('comes from the chain at the start of the node, and the graph can then be written to', async () => {
    // A real agent, created and never started, over the mock chain: its
    // admission read, its chain proof, its store and its write probe.
    const name = 'city-bike-stations';
    const chain = new MockChainAdapter('mock:31337', undefined, { initialContextGraphId: BigInt(ON_CHAIN_ID) });
    await chain.createOnChainContextGraph({
      accessPolicy: 0, publishPolicy: 1, nameHash: ethers.keccak256(ethers.toUtf8Bytes(name)).toLowerCase(),
    } as never);
    const agent = await DKGAgent.create({ name: 'SyncedWithoutDefinition', chainAdapter: chain });
    const internals = agent as DKGAgent & Record<string, any>;
    internals.node = { peerId: '12D3KooWSyncedWithoutDefinition', libp2p: { getPeers: () => [], getConnections: () => [] } };
    internals.gossip = {
      subscribe() {}, unsubscribe() {}, onMessage() {}, offMessage() {}, async publish() {}, getSubscribers: () => [], subscribedTopics: [],
    };
    const write = async () => {
      let status = 200;
      const res = { writeHead(code: number) { status = code; return res; }, end() {} } as unknown as ServerResponse;
      const accepted = await resolveRequiredWriteContextGraphId(agent as never, name, res, { allowLocalExactFallback: true });
      return accepted ?? status;
    };
    try {
      agent.subscribeToContextGraph(name, { onChainId: ON_CHAIN_ID });
      agent.markContextGraphSubscriptionState(name, { synced: true, sharedMemorySynced: true });
      expect(await write()).toBe(400);

      start(agent);
      await waitUntil(() => (logs.some((line) => line.includes('chain-attested')) ? true : undefined), 'the definition');

      expect(await write()).toBe(name);
      expect(agent.getSubscribedContextGraphs().get(name)).toMatchObject({ subscribed: true, synced: true });
      // Its content counts as synced: no catch-up job walked the peers again.
      expect(runs).toEqual([]);
    } finally {
      await agent.stop().catch(() => undefined);
    }
  });

  it('costs a graph that has one a single local read, and no chain read', async () => {
    const ids = Array.from({ length: 300 }, (_, index) => `${CG}-${index}`);
    const member = node(ids);
    for (const id of ids) member.restore({ ...SYNCED }, id);
    start(member.agent);
    await waitUntil(() => (member.reads.length === ids.length ? true : undefined), 'every graph to be looked at');
    await settled();

    expect(member.reads).toEqual(ids);
    expect({ admissions: member.node.admissionCallers, pulls: member.pulls, runs, armed, logs })
      .toEqual({ admissions: [], pulls: [], runs: [], armed: [], logs: [] });
  });

  it('is looked up for a bounded number of graphs per start, one at a time', async () => {
    const ids = Array.from({ length: DEFINITION_LOOKUPS_PER_START + 25 }, (_, index) => `${CG}-${index}`);
    const member = node();
    let running = 0;
    let most = 0;
    member.state.pull = async () => {
      running += 1;
      most = Math.max(most, running);
      await Promise.resolve();
      running -= 1;
      return 'chain-attested';
    };
    for (const id of ids) member.restore({ ...SYNCED }, id);
    start(member.agent);
    await waitUntil(() => (member.reads.length === ids.length ? true : undefined), 'every graph to be looked at');
    await settled();

    expect(member.pulls).toEqual(ids.slice(0, DEFINITION_LOOKUPS_PER_START));
    expect(member.node.admissionCallers).toHaveLength(DEFINITION_LOOKUPS_PER_START);
    expect(most).toBe(1);
    expect(runs).toEqual([]);
    expect(logs.filter((line) => line.includes('the next start begins at another graph'))).toHaveLength(1);

    // The next start finds the first ones defined, and looks up the rest.
    stop();
    member.pulls.length = 0;
    start(member.agent);
    await waitUntil(() => (member.pulls.length === 25 ? true : undefined), 'the others');
    expect(member.pulls).toEqual(ids.slice(DEFINITION_LOOKUPS_PER_START));
  });

  it('is looked up for other graphs at another start, when the first ones never get one', async () => {
    const ids = Array.from({ length: DEFINITION_LOOKUPS_PER_START + 25 }, (_, index) => `${CG}-${index}`);
    const member = node();
    member.state.outcome = 'no-accepted-public-policy';
    for (const id of ids) member.restore({ ...SYNCED }, id);
    const lookedUp = async () => {
      member.reads.length = 0;
      member.pulls.length = 0;
      start(member.agent);
      await waitUntil(() => (member.reads.length === ids.length ? true : undefined), 'every graph to be looked at');
      await settled();
      stop();
      return [...member.pulls];
    };

    expect(await lookedUp()).toEqual(ids.slice(0, DEFINITION_LOOKUPS_PER_START));
    vi.mocked(Math.random).mockReturnValue(0.9);
    const from = Math.floor(0.9 * ids.length);
    expect(await lookedUp()).toEqual([...ids.slice(from), ...ids.slice(0, from)].slice(0, DEFINITION_LOOKUPS_PER_START));
  });

  it.each(['fetch', 'admission read'] as const)('holds up the next graph for 30 seconds at most when its %s never answers', async (stuck) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const member = node();
    let answer!: () => void;
    const late = new Promise<void>((resolve) => { answer = resolve; });
    let first = true;
    /** Holds the first call until `answer`, and ignores its signal, as a fetch does that waits for one of the agent's own. */
    const hold = async <T>(value: T): Promise<T> => {
      if (first) { first = false; await late; }
      return value;
    };
    if (stuck === 'fetch') member.state.pull = () => hold('chain-attested');
    else member.node.authority = () => hold(REGISTERED_PUBLIC);
    member.restore({ ...SYNCED });
    member.restore({ ...SYNCED }, `${CG}-next`);
    const before = stuck === 'fetch' ? [CG] : [];
    start(member.agent);

    expect(DEFINITION_LOOKUP_TIMEOUT_MS).toBe(30_000);
    await vi.advanceTimersByTimeAsync(DEFINITION_LOOKUP_TIMEOUT_MS - 1);
    expect({ pulls: member.pulls, armed: armed.length }).toEqual({ pulls: before, armed: 0 });
    await vi.advanceTimersByTimeAsync(1);
    expect(member.pulls).toEqual([...before, `${CG}-next`]);
    // It is asked for again later; an answer that comes after the time changes nothing.
    expect(armed.map((timer) => timer.delayMs)).toEqual([ACTIVATION_ADMISSION_RETRY_DELAYS_MS[0]]);
    const said = [...logs];
    answer();
    await vi.advanceTimersByTimeAsync(10);
    expect(member.pulls).toEqual([...before, `${CG}-next`]);
    expect(logs).toEqual(said);
  });

  it('is looked for again when the store could not say whether it is there', async () => {
    const member = node();
    const readStore = vi.spyOn(member.agent as any, 'getExplicitAccessPolicy')
      .mockRejectedValueOnce(new Error('store query timed out'));
    member.restore({ ...SYNCED });

    start(member.agent);
    await waitUntil(() => (armed.length === 1 ? true : undefined), 'the next look');

    expect(member.pulls).toEqual([]);
    expect(armed[0]!.delayMs).toBe(ACTIVATION_ADMISSION_RETRY_DELAYS_MS[0]);
    expect(logs.some((line) => line.includes(CG) && line.includes('store query timed out'))).toBe(true);

    armed.shift()!.callback();
    await waitUntil(() => (member.pulls.length === 1 ? true : undefined), 'the definition');
    await settled();
    expect(readStore).toHaveBeenCalledTimes(2);
    expect(armed).toEqual([]);
  });

  it('is given up after the last repeat, and the log says what brings it', async () => {
    const member = node();
    member.state.outcome = 'not-found';
    member.restore({ ...SYNCED });
    start(member.agent);
    for (const _delay of ACTIVATION_ADMISSION_RETRY_DELAYS_MS) {
      await waitUntil(() => (armed.length === 1 ? true : undefined), 'the next repeat');
      armed.shift()!.callback();
    }
    await waitUntil(() => (logs.at(-1)?.includes('9 times') ? true : undefined), 'the last answer');

    expect(armed).toEqual([]);
    expect(logs.at(-1)).toContain('subscribe again with "forceCatchup": true (dkg subscribe <context-graph> --repair) to get it');
  });

  it('waits until every unsynced subscription had its turn', async () => {
    const member = node();
    member.restore({ ...SYNCED }, `${CG}-synced`);
    member.restore({ ...SYNCED, synced: false, sharedMemorySynced: false }, CG);
    const order: string[] = [];
    daemonState.catchupRunner = {
      run: async (request) => { order.push(`job ${request.contextGraphId}`); return cleanEmptyRound(); }, close: async () => {},
    };
    // The job of the unsynced graph asks for its definition as well.
    member.state.pull = async () => { order.push('definition'); return 'already-confirmed'; };
    start(member.agent);
    await waitUntil(() => (member.pulls.includes(`${CG}-synced`) ? true : undefined), 'the synced graph');

    expect(member.pulls).toEqual([CG, `${CG}-synced`]);
    expect(order).toEqual(['definition', `job ${CG}`, 'definition']);
  });

  it('is asked for again when the chain does not confirm the graph yet, and also after a later activation', async () => {
    const member = node();
    member.state.outcome = 'not-found';
    member.restore({ ...SYNCED });
    start(member.agent);
    await waitUntil(() => (armed.length === 1 ? true : undefined), 'the first repeat');
    expect(armed[0]!.delayMs).toBe(ACTIVATION_ADMISSION_RETRY_DELAYS_MS[0]);
    expect(logs).toEqual([`[catchup] the definition of "${CG}" could not be read after its activation; asking again in 15 s (1 of 8)`]);

    member.state.outcome = 'chain-attested';
    armed.shift()!.callback();
    await waitUntil(() => (logs.length === 2 ? true : undefined), 'the definition');
    expect(member.pulls).toEqual([CG, CG]);
    expect(armed).toEqual([]);

    // A subscription the agent activates only now, already synced.
    member.restore({ ...SYNCED }, `${CG}-late`);
    member.agent.eventBus.emit(DKGEvent.CONTEXT_GRAPH_SUBSCRIPTION_ACTIVATED, { contextGraphId: `${CG}-late` });
    await waitUntil(() => (member.pulls.length === 3 ? true : undefined), 'the late graph');
    expect(member.pulls[2]).toBe(`${CG}-late`);
    expect(runs).toEqual([]);
  });

  it('is not looked up for a graph that the chain cannot define', async () => {
    const member = node();
    member.restore({ ...SYNCED, onChainId: undefined }, `${CG}-not-registered`);
    member.restore({ ...SYNCED }, `${CG}-name-hash`);
    member.restore({ ...SYNCED, subscribed: false }, `${CG}-unsubscribed`);
    member.restore({ ...SYNCED }, `${CG}-private`);
    Object.assign(member.agent, {
      describeContextGraphIdentity: (id: string) => (id.endsWith('-name-hash') ? { state: 'name-hash-only' } : null),
    });
    member.node.authority = { ...REGISTERED_PUBLIC, reason: 'chain-participant', grantScope: 'caller' };
    start(member.agent);
    await settled();

    expect(member.reads).toEqual([`${CG}-private`]);
    expect({ pulls: member.pulls, runs, armed }).toEqual({ pulls: [], runs: [], armed: [] });
  });

  it('is given up when the daemon stops', async () => {
    const member = node();
    let seen: AbortSignal | undefined;
    member.state.pull = (signal) => new Promise((_resolve, reject) => {
      seen = signal;
      signal.addEventListener('abort', () => reject(signal.reason));
    });
    member.restore({ ...SYNCED });
    member.restore({ ...SYNCED }, `${CG}-next`);
    start(member.agent);
    await waitUntil(() => seen, 'the lookup to begin');
    stop();
    await settled();

    expect(seen!.aborted).toBe(true);
    expect({ pulls: member.pulls, armed, logs }).toEqual({ pulls: [CG], armed: [], logs: [] });
  });
});
