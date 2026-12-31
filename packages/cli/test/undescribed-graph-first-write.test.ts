// SPDX-License-Identifier: Apache-2.0
//
// A write into a public graph that this node is subscribed to, while the
// graph's definition has not arrived. Such a write used to be refused as a
// write to an unknown graph, which tells a client to give up. It is now
// refused as not writable yet, retryable, and it waits first while the graph
// is being caught up. Everything that is not such a graph keeps its answer.
//
// The agent is a real one over the mock chain, created and never started, so
// its subscriptions, its store and the preflight probe are the ones a node
// runs. Stand-ins: the policy the node accepted, and the catch-up job, which
// is only reported as running.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerResponse } from 'node:http';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { contextGraphDataGraphUri, contextGraphMetaGraphUri, DKG_ONTOLOGY } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { DKGAgent } from '../../agent/src/index.js';
import { ContextGraphCatchupCoordinator } from '../src/daemon/context-graph-catchup-coordinator.js';
import { startContextGraphCatchupProgress } from '../src/daemon/context-graph-catchup-progress-sources.js';
import { followContextGraphCatchupJob } from '../src/daemon/context-graph-readiness-repeat.js';
import { writeReadinessWait } from '../src/daemon/context-graph-write-readiness.js';
import { resolveRequiredWriteContextGraphId } from '../src/daemon/http-utils.js';
import { daemonState } from '../src/daemon/state.js';

// Use one agent module graph when CLI helpers import its public entry point.
vi.mock('@origintrail-official/dkg-agent', () => import('../../agent/src/index.js'));

const PLAIN = 'city-bike-stations';
const OWNED = `0x1111111111111111111111111111111111111111/${PLAIN}`;
/** A name with a "/" in it names no owner either. */
const SCOPED_NAME = 'team/bikes';
const ON_CHAIN_ID = '41';
const AGENT = '0x2222222222222222222222222222222222222222';
/** How the write routes ask: with the node's token, and with an agent's own token. */
const CALLERS = {
  node: { callerAgentAddress: undefined, allowLocalExactFallback: true },
  agent: { callerAgentAddress: AGENT, allowLocalExactFallback: false },
} as const;
const EVERY_CASE = [PLAIN, OWNED].flatMap((id) => (['node', 'agent'] as const).map((caller) => ({ id, caller })));

const UNKNOWN_GRAPH = { status: 400, body: { code: 'CONTEXT_GRAPH_NOT_FOUND' } };

describe('a write into a subscribed public graph without a definition', () => {
  const originalWait = { ...writeReadinessWait };
  const previousCoordinator = daemonState.backgroundCatchups;
  let agent: DKGAgent | undefined;
  let stopProgress = () => {};

  beforeEach(() => {
    writeReadinessWait.timeoutMs = 60;
    writeReadinessWait.pollMs = 5;
    daemonState.backgroundCatchups = new ContextGraphCatchupCoordinator();
    stopProgress = startContextGraphCatchupProgress();
  });

  afterEach(async () => {
    stopProgress();
    daemonState.backgroundCatchups.dispose();
    daemonState.backgroundCatchups = previousCoordinator;
    Object.assign(writeReadinessWait, originalWait);
    vi.restoreAllMocks();
    await agent?.stop().catch(() => undefined);
    agent = undefined;
  });

  /** A node that subscribed the graph; no definition has arrived. */
  async function subscriber(id: string, options: {
    synced?: boolean;
    accepted?: 'public' | 'private' | null;
    subscribe?: boolean;
    persisted?: { subscribed: boolean; synced: boolean };
  } = {}) {
    agent = await DKGAgent.create({
      name: 'UndescribedGraphFirstWrite',
      chainAdapter: new MockChainAdapter(),
      ...(options.persisted ? {
        contextGraphSubscriptionStore: {
          loadAll: async () => [], load: async () => ({ id, ...options.persisted }), save: async () => {}, delete: async () => {},
        } as never,
      } : {}),
    });
    const node = agent as DKGAgent & Record<string, any>;
    node.node = { peerId: '12D3KooWUndescribedGraphFirstWrite', libp2p: { getPeers: () => [], getConnections: () => [] } };
    node.gossip = {
      subscribe() {}, unsubscribe() {}, onMessage() {}, offMessage() {}, async publish() {}, getSubscribers: () => [], subscribedTopics: [],
    };
    vi.spyOn(node, 'readAcceptedRfc64CatalogAccessPolicyV1').mockReturnValue(options.accepted ?? null);
    if (options.subscribe !== false) {
      node.subscribeToContextGraph(id, { onChainId: ON_CHAIN_ID });
      node.markContextGraphSubscriptionState(id, { synced: options.synced === true });
    }
    const insert = (rows: Array<{ predicate: string; object: string }>, graph = contextGraphMetaGraphUri(id)) => (
      node.store.insert(rows.map((row) => ({ subject: contextGraphDataGraphUri(id), graph, ...row })))
    );
    return {
      node,
      insert,
      /** The definition arrives, and the catch-up proves the graph. */
      describeAndProve: async () => {
        await insert([
          { predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH },
          { predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: '"public"' },
        ]);
        node.markContextGraphSubscriptionState(id, { synced: true });
      },
      /** The subscribe route's catch-up job is running; it was admitted to the graph like this. */
      catchingUp: (grantScope: 'public' | 'caller') => followContextGraphCatchupJob({
        agent: node,
        store: {},
        catchupTracker: { jobs: new Map(), latestByContextGraph: new Map() },
        contextGraphId: id,
        includeSharedMemory: true,
        callerAgentAddress: AGENT,
        requestAgentAddress: AGENT,
        admissionAuthority: {
          outcome: 'allowed', source: 'registered-chain', metadataBootstrap: 'eligible', grantScope,
          reason: grantScope === 'public' ? 'chain-public' : 'chain-participant', onChainId: BigInt(ON_CHAIN_ID),
        },
      }, { job: { jobId: 'running' } as never, settled: new Promise<void>(() => {}) }),
      write: async (caller: keyof typeof CALLERS = 'node') => {
        const answer: { status?: number; headers?: Record<string, string>; body?: any } = {};
        const res = {
          writeHead(status: number, headers: Record<string, string>) { answer.status = status; answer.headers = headers; return res; },
          end(body?: string) { if (body) answer.body = JSON.parse(body); },
        } as unknown as ServerResponse;
        return { accepted: await resolveRequiredWriteContextGraphId(node, id, res, CALLERS[caller]), answer };
      },
    };
  }

  it.each(EVERY_CASE)('is answered "ask again" once the catch-up is over: $id, the token of the $caller', async ({ id, caller }) => {
    for (const synced of [true, false]) {
      const { node, write } = await subscriber(id, { synced, accepted: 'public' });
      const list = vi.spyOn(node, 'listContextGraphs');

      const { accepted, answer } = await write(caller);

      expect(accepted).toBeNull();
      expect(answer).toMatchObject({
        status: 503,
        headers: { 'Retry-After': '5' },
        body: { code: 'CONTEXT_GRAPH_NOT_WRITABLE', retryable: true },
      });
      // The sentence is all that most clients show: it says what to do.
      expect(answer.body.error).toContain(`Context graph "${id}" is not writable yet`);
      expect(answer.body.error).toContain('Retry the write shortly');
      expect(answer.body.error).toContain('"forceCatchup": true');
      expect(answer.body.error).toContain('--repair');
      // The probe settled it; nothing listed every graph.
      expect(list).not.toHaveBeenCalled();
      await node.stop().catch(() => undefined);
    }
  });

  it.each(EVERY_CASE)('waits while the catch-up runs, and is asked to come back after that: $id, the token of the $caller', async ({ id, caller }) => {
    // The first second: the node has accepted no policy yet. What it knows is
    // that the subscribe was admitted to a public graph.
    const { catchingUp, write } = await subscriber(id);
    catchingUp('public');

    const { accepted, answer } = await write(caller);

    expect(accepted).toBeNull();
    expect(answer).toMatchObject({ status: 503, body: { code: 'CONTEXT_GRAPH_NOT_WRITABLE', retryable: true } });
    expect(answer.body.error).toContain('still catching it up');
  });

  it.each(EVERY_CASE)('goes through when the definition arrives while it waits: $id, the token of the $caller', async ({ id, caller }) => {
    writeReadinessWait.timeoutMs = 5_000;
    const { catchingUp, describeAndProve, write } = await subscriber(id);
    catchingUp('public');

    const writing = write(caller);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await describeAndProve();

    expect(await writing).toEqual({ accepted: id, answer: {} });
  });

  it.each(EVERY_CASE)('is refused for good when the node unsubscribes while the write waits: $id, the token of the $caller', async ({ id, caller }) => {
    writeReadinessWait.timeoutMs = 5_000;
    const { node, catchingUp, write } = await subscriber(id, { accepted: 'public' });
    catchingUp('public');

    const writing = write(caller);
    await new Promise((resolve) => setTimeout(resolve, 20));
    node.unsubscribeFromContextGraph(id);

    const { accepted, answer } = await writing;
    expect({ accepted, status: answer.status }).toEqual({ accepted: null, status: 400 });
    expect(answer.body.retryable).toBeUndefined();
    // A plain name is looked up in the listing, which still knows the graph: subscribe first.
    expect(answer.body.code).toBe(id === PLAIN ? 'CONTEXT_GRAPH_NOT_WRITABLE' : 'CONTEXT_GRAPH_NOT_FOUND');
  });

  describe('that a local agent asked to join', () => {
    const localAgent = (node: Record<string, any>): string => [...node.localAgents.keys()][0];
    /** The request as the node records it when it goes to the curator. */
    const sent = async (node: Record<string, any>, id: string) => {
      await node.setRequesterJoinRequestPending(id, localAgent(node), `0x${'5c'.repeat(32)}`, '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M');
      await node.rememberJoinIntent(id, localAgent(node));
    };
    /** The request is open, and the node restarted since: only the store knows of it. */
    const openAfterRestart = async (node: Record<string, any>, id: string) => {
      await sent(node, id);
      node.localApprovedAgentByCG.clear();
      node.requesterJoinStateCache().clear();
    };
    const approved = async (node: Record<string, any>, id: string) => {
      node.localApprovedAgentByCG.set(id, localAgent(node).toLowerCase());
    };

    it.each([
      ['a request sent to the curator', sent], ['a request still open after a restart', openAfterRestart], ['an approval', approved],
    ] as const)('stays an unknown graph when its id names no owner, as its curator sends the definition: %s', async (_label, join) => {
      for (const id of [PLAIN, SCOPED_NAME]) {
        const { node, write } = await subscriber(id, { synced: true, accepted: 'public' });
        await node.registerAgent('member');
        expect((await write()).answer).toMatchObject({ status: 503 });
        await join(node, id);
        for (const caller of ['node', 'agent'] as const) {
          expect({ id, ...(await write(caller)).answer }).toMatchObject({ id, ...UNKNOWN_GRAPH });
        }
        await node.stop().catch(() => undefined);
      }
    });

    it('is told to try again when a request was only signed: the node fetches the definition itself', async () => {
      const { node, write } = await subscriber(PLAIN, { synced: true, accepted: 'public' });
      await node.registerAgent('member');
      await node.signJoinRequest(PLAIN, localAgent(node));
      expect((await write()).answer).toMatchObject({ status: 503, body: { retryable: true } });
    });

    it('still waits for the catch-up under a plain name while it is unsynced: the listing knows the graph', async () => {
      const { node, catchingUp, write } = await subscriber(PLAIN, { accepted: 'public' });
      await node.registerAgent('member');
      await sent(node, PLAIN);
      catchingUp('public');

      const { answer } = await write();
      expect(answer).toMatchObject({ status: 503, body: { code: 'CONTEXT_GRAPH_NOT_WRITABLE', retryable: true } });
      expect(answer.body.error).toContain('still catching it up');
    });

    it('is still answered "ask again" when its id names the owner: the node fetches that definition itself', async () => {
      const { node, write } = await subscriber(OWNED, { synced: true, accepted: 'public' });
      await node.registerAgent('member');
      await sent(node, OWNED);
      expect((await write()).answer).toMatchObject({ status: 503, body: { code: 'CONTEXT_GRAPH_NOT_WRITABLE' } });
    });
  });

  it.each(EVERY_CASE)('stays an unknown graph where the node cannot say it is public: $id, the token of the $caller', async ({ id, caller }) => {
    const cases = {
      'never subscribed': { subscribe: false, accepted: 'public' },
      'only a persisted row': { subscribe: false, accepted: 'public', persisted: { subscribed: true, synced: true } },
      'a stale subscription: nothing is known of the graph': { synced: true },
      'private by its accepted policy': { synced: true, accepted: 'private' },
    } as const;
    for (const [name, options] of Object.entries(cases)) {
      const { node, write } = await subscriber(id, options);
      const { accepted, answer } = await write(caller);
      expect({ name, accepted, ...answer }).toMatchObject({ name, accepted: null, ...UNKNOWN_GRAPH });
      await node.stop().catch(() => undefined);
    }
  });

  it('tells a caller nothing new about a graph that is private here, or that the catch-up joined as a member', async () => {
    const heldPrivate = await subscriber(OWNED, { synced: true, accepted: 'public' });
    await heldPrivate.insert([{ predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: '"private"' }]);
    expect((await heldPrivate.write('agent')).answer).toMatchObject(UNKNOWN_GRAPH);
    await heldPrivate.node.stop().catch(() => undefined);

    const member = await subscriber(OWNED);
    member.catchingUp('caller');
    expect((await member.write('agent')).answer).toMatchObject(UNKNOWN_GRAPH);
  });

  it('does not ask to come back for a graph known only by its name hash', async () => {
    const nameHash = ethers.keccak256(ethers.toUtf8Bytes(PLAIN)).toLowerCase();
    const { node, write } = await subscriber(nameHash, { synced: true, accepted: 'public', subscribe: false });
    node.stageOnChainContextGraphBindingFromNameHash(nameHash, ON_CHAIN_ID);
    node.subscribeToContextGraph(nameHash, { onChainId: ON_CHAIN_ID });
    node.markContextGraphSubscriptionState(nameHash, { synced: true });
    expect(node.describeContextGraphIdentity(nameHash)).toMatchObject({ state: 'name-hash-only' });

    expect((await write()).answer).toMatchObject(UNKNOWN_GRAPH);
  });

  it('keeps the answer of a store that is down', async () => {
    for (const id of [PLAIN, OWNED]) {
      const { node, write } = await subscriber(id, { synced: true, accepted: 'public' });
      vi.spyOn(node.store, 'query').mockRejectedValue(new Error('the store is closed'));
      expect((await write()).answer).toMatchObject({ status: 503, body: { code: 'CONTEXT_GRAPH_VALIDATION_UNAVAILABLE' } });
      vi.mocked(node.store.query).mockRestore();
      await node.stop().catch(() => undefined);
    }
  });

  it('still accepts a write under a plain name when the node already holds content of the graph', async () => {
    const { insert, write } = await subscriber(PLAIN, { synced: true, accepted: 'public' });
    await insert([{ predicate: 'http://schema.org/name', object: '"Station 1"' }], `${contextGraphDataGraphUri(PLAIN)}/stations`);

    expect(await write()).toEqual({ accepted: PLAIN, answer: {} });
  });
});
