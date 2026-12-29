/**
 * `POST /api/context-graph/subscribe` for a Context Graph known only by its
 * on-chain name hash (Base-mainnet #33, 2026-09-23). Before this change the
 * job settled as "Retry once the network is healthier", which no amount of
 * retrying could satisfy.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { handleContextGraphRoutes } from '../src/daemon/routes/context-graph.js';
import { handleQueryRoutes } from '../src/daemon/routes/query.js';
import { daemonState } from '../src/daemon/state.js';
import { toCatchupStatusResponse } from '../src/daemon/types.js';
import { summarizeContextGraphIdentityStatus } from '../src/daemon/routes/status.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const NAME_HASH = '0x6de1d646b47ee4e0a97e330df174332739f6c1419885ebc559e9852be0e143f7';
const CLEARTEXT = 'acme-fun-facts';
/** A name with its curator's wallet, as every graph has whose join requests the node may send again. */
const CURATED = '0x00000000000000000000000000000000000000c1/acme';
const HASH_ONLY_MESSAGE = 'Context Graph 0x6de1d646…43f7 is known only by its on-chain name hash; '
  + 'waiting for a peer to reveal the cleartext id, or subscribe with the cleartext id.';
const RESOLVED_MESSAGE = `Context Graph 0x6de1d646…43f7 resolves to "${CLEARTEXT}" (verified against the on-chain name hash); it syncs under that id.`;

/** A round in which a peer answered but nothing completed: ordinarily "retry". */
function unproductiveRound() {
  return {
    connectedPeers: 1,
    syncCapablePeers: 1,
    peersTried: 1,
    peersResponded: 1,
    peersSucceeded: 0,
    dataSynced: 0,
    sharedMemorySynced: 0,
    denied: false,
    deniedPeers: 0,
    deferredBackpressure: 0,
    diagnostics: {
      noProtocolPeers: 0,
      durable: {
        fetchedMetaTriples: 0, fetchedDataTriples: 0, insertedMetaTriples: 0, insertedDataTriples: 0,
        bytesReceived: 0, resumedPhases: 0, timedOutPhases: 1, completedPhases: 0, checkpointAdvances: 0,
        emptyResponses: 0, metaOnlyResponses: 0, dataRejectedMissingMeta: 0, rejectedKcs: 0, failedPeers: 0,
      },
      sharedMemory: {
        fetchedMetaTriples: 0, fetchedDataTriples: 0, insertedMetaTriples: 0, insertedDataTriples: 0,
        bytesReceived: 0, resumedPhases: 0, timedOutPhases: 0, completedPhases: 0, checkpointAdvances: 0,
        emptyResponses: 0, droppedDataTriples: 0, failedPeers: 0,
      },
    },
  };
}

type AuthorityDecision = {
  outcome: 'allowed' | 'denied' | 'unavailable';
  source: 'registered-chain';
  reason: string;
  onChainId?: bigint;
  metadataBootstrap: 'eligible';
};

const ALLOWED: AuthorityDecision = {
  outcome: 'allowed',
  source: 'registered-chain',
  reason: 'test-public',
  onChainId: 33n,
  metadataBootstrap: 'eligible',
};
const PUBLIC_ADMISSION: AuthorityDecision = { ...ALLOWED, reason: 'chain-public' };

interface NameHashAgentOptions {
  /** What the bounded pre-resolution returns. */
  resolveNow?: () => Promise<string | null>;
  /** Whether the hash already resolves (before or during the job). */
  isResolved?: () => boolean;
  /** The node's subscription rows (empty unless a case needs them). */
  subscriptions?: Map<string, { subscribed: boolean; synced: boolean; coreHosted?: boolean }>;
  /** The subscribe-path read authority for a graph (allowed unless a case says otherwise). */
  authority?: (contextGraphId: string) => Promise<AuthorityDecision>;
  /** How the agent stores that the user left (it does unless a case says otherwise). */
  storeLeave?: () => Promise<void>;
  /** The join requests of this node's agents that are on record under an id (none unless a case has some). */
  requests?: (contextGraphId: string) => Promise<Array<{ agentAddress: string; status: string }>>;
}

function nameHashAgent(options: NameHashAgentOptions = {}) {
  const isResolved = options.isResolved ?? (() => false);
  const subscriptions = options.subscriptions ?? new Map();
  const calls = {
    authority: [] as string[],
    authorityOptions: [] as unknown[],
    subscribe: [] as string[],
    unsubscribe: [] as string[],
    withdraw: [] as string[],
    stop: [] as string[],
    graphSync: [] as string[],
    metadataBootstrap: [] as Array<{ id: string; proof: unknown }>,
    markState: 0,
  };
  const stopRow = (contextGraphId: string) => {
    const row = subscriptions.get(contextGraphId);
    if (row) subscriptions.set(contextGraphId, { ...row, subscribed: false });
  };
  const agent = {
    calls,
    resolveContextGraphSubscriptionBootstrapAuthority: async (contextGraphId: string, opts?: unknown) => {
      calls.authority.push(contextGraphId);
      calls.authorityOptions.push(opts);
      return options.authority ? options.authority(contextGraphId) : ALLOWED;
    },
    resolveContextGraphIdAlias: (id: string) => (id === NAME_HASH && isResolved() ? CLEARTEXT : null),
    contextGraphNameTargetFor: (id: string) => (
      id === NAME_HASH && !isResolved() ? { nameHash: NAME_HASH, onChainId: '33' } : null
    ),
    resolveContextGraphNameHashNow: options.resolveNow ?? (async () => null),
    describeContextGraphIdentity: (id: string) => {
      if (id !== NAME_HASH) return null;
      return isResolved()
        ? { state: 'resolved', nameHash: NAME_HASH, onChainId: '33', contextGraphId: CLEARTEXT, message: RESOLVED_MESSAGE }
        : { state: 'name-hash-only', nameHash: NAME_HASH, onChainId: '33', message: HASH_ONLY_MESSAGE };
    },
    getContextGraphAllowedAgents: async () => [],
    getSubscribedContextGraphs: () => subscriptions,
    subscribeToContextGraph: (contextGraphId: string) => {
      calls.subscribe.push(contextGraphId);
      return { subscribed: true, synced: false, syncMode: 'always-on' as const };
    },
    // Like the agent: a literal row lookup, a no-op for an id no row is keyed by.
    leaveContextGraph: async (contextGraphId: string) => {
      calls.unsubscribe.push(contextGraphId);
      stopRow(contextGraphId);
      await options.storeLeave?.();
    },
    // The user leaves it, but its subscription goes on.
    withdrawFromContextGraph: async (contextGraphId: string) => {
      calls.withdraw.push(contextGraphId);
      await options.storeLeave?.();
    },
    // The same without the user leaving the graph.
    endContextGraphSubscription: (contextGraphId: string) => {
      calls.stop.push(contextGraphId);
      stopRow(contextGraphId);
    },
    wireIdOfGraph: (id: string) => (id === NAME_HASH ? id : `hash of ${id}`),
    canHaveRepeatedJoinRequest: (id: string) => id === NAME_HASH || id === CURATED,
    readRequesterJoinRequestSummaries: options.requests ?? (async () => []),
    getRfc64SelectedSwmGraphSyncStatus: (contextGraphId: string) => {
      calls.graphSync.push(contextGraphId);
      return undefined;
    },
    contextGraphHasLocalContent: async () => false,
    hasConfirmedMetaState: async () => false,
    isPrivateContextGraph: async () => false,
    markContextGraphSubscriptionState: () => { calls.markState += 1; },
    reconcileRfc64CatalogResponsibilityV1: async () => undefined,
    bootstrapRfc64CatalogContextGraphMetadataFromPeersV1: async (
      id: string, _signal: AbortSignal | undefined, proof: unknown,
    ) => {
      calls.metadataBootstrap.push({ id, proof });
      return 'no-accepted-public-policy' as const;
    },
    resolveAgentByToken: () => undefined,
    getDefaultAgentAddress: () => '0x0000000000000000000000000000000000000001',
  };
  return agent;
}

const servers: Server[] = [];
const previousCatchupRunner = daemonState.catchupRunner;
afterEach(async () => {
  daemonState.catchupRunner = previousCatchupRunner;
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

const OPERATOR_ADDRESS = '0x0000000000000000000000000000000000000001';
const OTHER_AGENT_ADDRESS = '0x00000000000000000000000000000000000000a2';

async function startRoute(
  agent: ReturnType<typeof nameHashAgent>,
  authentication = requestAuthentication({ kind: 'nodeOperator' }),
) {
  const catchupTracker = { jobs: new Map<string, any>(), latestByContextGraph: new Map<string, string>() };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const routeContext = {
      req, res, agent,
      publisherControl: {}, publisherRuntime: null, config: {}, startedAt: Date.now(),
      dashDb: {}, opWallets: {}, network: {}, tracker: {}, memoryManager: {},
      bridgeAuthToken: undefined, nodeVersion: 'test', nodeCommit: 'test', catchupTracker,
      extractionRegistry: {}, fileStore: {}, extractionStatus: new Map(), assertionImportLocks: new Map(),
      vectorStore: {}, embeddingProvider: null, validTokens: new Set(), apiHost: '127.0.0.1',
      apiPortRef: { value: 0 }, routePlugins: [], url, path: url.pathname,
      requestAgentAddress: OPERATOR_ADDRESS,
      authentication,
    } as any;
    await handleContextGraphRoutes(routeContext);
    if (!res.writableEnded) await handleQueryRoutes(routeContext);
    if (!res.writableEnded) {
      res.statusCode = 404;
      res.end();
    }
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('route server did not bind');
  const base = `http://127.0.0.1:${address.port}`;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const get = async (path: string) => {
    const response = await fetch(`${base}${path}`);
    return { status: response.status, body: await response.json() as any };
  };
  const subscribe = (contextGraphId: string) => post(
    '/api/context-graph/subscribe',
    { contextGraphId, includeSharedMemory: true },
  );
  const unsubscribe = (contextGraphId: string) => post('/api/context-graph/unsubscribe', { contextGraphId });
  const catchupStatus = (jobId: string) => get(`/api/sync/catchup-status?jobId=${encodeURIComponent(jobId)}`);
  const listSubscriptions = () => get('/api/context-graph/subscriptions');
  const settled = async (jobId: string) => {
    for (let i = 0; i < 100; i += 1) {
      if (catchupTracker.jobs.get(jobId)?.finishedAt) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return catchupTracker.jobs.get(jobId);
  };
  return { subscribe, unsubscribe, catchupStatus, listSubscriptions, settled, catchupTracker };
}

describe('subscribing a Context Graph by its on-chain name hash', () => {
  it('says what is missing instead of asking the operator to retry', async () => {
    const runs: string[] = [];
    daemonState.catchupRunner = {
      run: async ({ contextGraphId }: { contextGraphId: string }) => { runs.push(contextGraphId); return unproductiveRound(); },
      close: async () => undefined,
    } as any;
    const agent = nameHashAgent();
    const route = await startRoute(agent);

    const { status, body } = await route.subscribe(NAME_HASH);
    expect(status).toBe(200);
    expect(body.subscribed).toBe(NAME_HASH);
    expect(body.identity).toEqual({
      state: 'name-hash-only',
      nameHash: NAME_HASH,
      onChainId: '33',
      message: HASH_ONLY_MESSAGE,
    });

    const job = await route.settled(body.catchup.jobId);
    expect(job).toMatchObject({ status: 'unreachable', error: HASH_ONLY_MESSAGE });
    expect(job.error).not.toContain('Retry once the network is healthier');
    // Nothing a peer returned under the hash may change readiness state.
    expect(agent.calls.markState).toBe(0);
    expect(runs).toEqual([NAME_HASH]);
    // The catch-up status an operator polls explains the same thing.
    const polled = await route.catchupStatus(body.catchup.jobId);
    expect(polled.status).toBe(200);
    expect(polled.body).toMatchObject({
      jobStatus: 'unreachable',
      status: 'unreachable',
      error: HASH_ONLY_MESSAGE,
      identity: { state: 'name-hash-only', nameHash: NAME_HASH, message: HASH_ONLY_MESSAGE },
    });
    expect(polled.body).not.toHaveProperty('resolvedContextGraphId');
  });

  it('subscribes the cleartext id when a peer reveals it within the bounded wait', async () => {
    let resolved = false;
    const runs: string[] = [];
    daemonState.catchupRunner = {
      run: async ({ contextGraphId }: { contextGraphId: string }) => { runs.push(contextGraphId); return unproductiveRound(); },
      close: async () => undefined,
    } as any;
    const agent = nameHashAgent({
      resolveNow: async () => { resolved = true; return CLEARTEXT; },
      isResolved: () => resolved,
      authority: async () => PUBLIC_ADMISSION,
    });
    const route = await startRoute(agent);

    const { body } = await route.subscribe(NAME_HASH);
    expect(body.subscribed).toBe(CLEARTEXT);
    expect(body.identity).toMatchObject({ state: 'resolved', contextGraphId: CLEARTEXT, message: RESOLVED_MESSAGE });
    expect(agent.calls.subscribe).toEqual([CLEARTEXT]);
    await route.settled(body.catchup.jobId);
    expect(runs).toEqual([CLEARTEXT]);
    expect(agent.calls.metadataBootstrap).toEqual([
      { id: CLEARTEXT, proof: { contextGraphId: CLEARTEXT, onChainId: '33' } },
    ]);
  });

  it('continues the same job under the cleartext id when the hash resolves mid-run', async () => {
    let resolved = false;
    const runs: string[] = [];
    daemonState.catchupRunner = {
      run: async ({ contextGraphId }: { contextGraphId: string }) => {
        runs.push(contextGraphId);
        resolved = true; // a peer revealed the cleartext while this round ran
        return unproductiveRound();
      },
      close: async () => undefined,
    } as any;
    const agent = nameHashAgent({
      isResolved: () => resolved,
      authority: async () => PUBLIC_ADMISSION,
    });
    const route = await startRoute(agent);

    const { body } = await route.subscribe(NAME_HASH);
    const job = await route.settled(body.catchup.jobId);
    expect(runs).toEqual([NAME_HASH, CLEARTEXT]);
    expect(agent.calls.metadataBootstrap).toEqual([
      { id: NAME_HASH, proof: { contextGraphId: NAME_HASH, onChainId: '33' } },
      { id: CLEARTEXT, proof: { contextGraphId: CLEARTEXT, onChainId: '33' } },
    ]);
    expect(job.resolvedContextGraphId).toBe(CLEARTEXT);
    expect(route.catchupTracker.latestByContextGraph.get(CLEARTEXT)).toBe(body.catchup.jobId);
    // The cleartext round is classified normally (this round was unproductive).
    expect(job.status).toBe('failed');
    expect(toCatchupStatusResponse(job)).toMatchObject({ resolvedContextGraphId: CLEARTEXT });
    // Polled by job id: the status names the id the job continued under, and
    // the graph-sync view is the cleartext graph's, not the hash's.
    const polled = await route.catchupStatus(body.catchup.jobId);
    expect(polled.body).toMatchObject({
      contextGraphId: NAME_HASH,
      resolvedContextGraphId: CLEARTEXT,
      identity: { state: 'resolved', contextGraphId: CLEARTEXT, message: RESOLVED_MESSAGE },
    });
    expect(agent.calls.graphSync).toEqual([CLEARTEXT]);
  });

  it('subscribes an already-resolved hash under its cleartext id', async () => {
    daemonState.catchupRunner = {
      run: async () => unproductiveRound(),
      close: async () => undefined,
    } as any;
    const agent = nameHashAgent({ isResolved: () => true });
    const route = await startRoute(agent);

    const { status, body } = await route.subscribe(NAME_HASH);
    expect(status).toBe(200);
    // The authority check runs for the graph that will actually be subscribed.
    expect(agent.calls.authority).toEqual([CLEARTEXT]);
    expect(agent.calls.subscribe).toEqual([CLEARTEXT]);
    expect(body).toMatchObject({ subscribed: CLEARTEXT, identity: { state: 'resolved' } });
  });

  it('answers with the job that is running, and says under both names whether it syncs shared memory', async () => {
    const agent = nameHashAgent({
      isResolved: () => true,
      subscriptions: new Map([[CLEARTEXT, { subscribed: true, synced: false }]]),
    });
    const route = await startRoute(agent);
    route.catchupTracker.jobs.set('job-running', {
      jobId: 'job-running', contextGraphId: CLEARTEXT, includeWorkspace: false, status: 'running', queuedAt: 1,
    });
    route.catchupTracker.latestByContextGraph.set(CLEARTEXT, 'job-running');

    // This request asks for shared memory; the running job, which is what is reported, leaves it out.
    const { status, body } = await route.subscribe(CLEARTEXT);
    expect(status).toBe(200);
    expect(body.catchup).toEqual({
      status: 'running', includeWorkspace: false, includeSharedMemory: false, jobId: 'job-running',
    });
  });
});

describe('managing a subscription made by name hash', () => {
  it('unsubscribes the cleartext graph a resolved name hash moved to', async () => {
    const subscriptions = new Map([[CLEARTEXT, { subscribed: true, synced: true }]]);
    const agent = nameHashAgent({ isResolved: () => true, subscriptions });
    const route = await startRoute(agent);

    const { status, body } = await route.unsubscribe(NAME_HASH);
    expect(status).toBe(200);
    expect(body).toEqual({
      unsubscribed: CLEARTEXT,
      requestedContextGraphId: NAME_HASH,
      subscribed: false,
      coreHosted: false,
    });
    expect(agent.calls.unsubscribe).toEqual([CLEARTEXT]);
    expect(subscriptions.get(CLEARTEXT)).toMatchObject({ subscribed: false });
    // The node operator can already list every subscription: no read check.
    expect(agent.calls.authority).toEqual([]);
  });

  it('lets an agent-scoped token follow the hash only to a graph the subscribe route would admit it to', async () => {
    const subscriptions = new Map([[CLEARTEXT, { subscribed: true, synced: true }]]);
    const agent = nameHashAgent({ isResolved: () => true, subscriptions });
    const route = await startRoute(agent, requestAuthentication({ kind: 'agent', agentAddress: OTHER_AGENT_ADDRESS }));

    const { status, body } = await route.unsubscribe(NAME_HASH);
    expect(status).toBe(200);
    expect(body).toEqual({
      unsubscribed: CLEARTEXT,
      requestedContextGraphId: NAME_HASH,
      subscribed: false,
      coreHosted: false,
    });
    // The subscribe route's check, for the caller's own agent and the resolved id.
    expect(agent.calls.authority).toEqual([CLEARTEXT]);
    expect(agent.calls.authorityOptions).toEqual([
      { callerAgentAddress: OTHER_AGENT_ADDRESS, allowSubscriptionFallback: false },
    ]);
    expect(agent.calls.unsubscribe).toEqual([CLEARTEXT]);
  });

  it('answers an agent-scoped token that may not read the graph as for a hash that keys nothing', async () => {
    const subscriptions = new Map([[CLEARTEXT, { subscribed: true, synced: true }]]);
    const agent = nameHashAgent({
      isResolved: () => true,
      subscriptions,
      authority: async () => ({ ...ALLOWED, outcome: 'denied', reason: 'not-a-member', onChainId: undefined }),
    });
    const route = await startRoute(agent, requestAuthentication({ kind: 'agent', agentAddress: OTHER_AGENT_ADDRESS }));

    const response = await route.unsubscribe(NAME_HASH);
    expect(response).toEqual({
      status: 200,
      body: { unsubscribed: NAME_HASH, subscribed: false, coreHosted: false },
    });
    // Neither named nor stopped: the private graph's cleartext id stays unrevealed.
    expect(JSON.stringify(response.body)).not.toContain(CLEARTEXT);
    expect(agent.calls.authority).toEqual([CLEARTEXT]);
    // Not even under the hash, which the agent knows the graph by.
    expect(agent.calls).toMatchObject({ unsubscribe: [], withdraw: [], stop: [] });
    expect(subscriptions.get(CLEARTEXT)).toMatchObject({ subscribed: true });
  });

  it.each([
    ['the only agent with a request withdraws that and stops nothing', [OTHER_AGENT_ADDRESS], [CLEARTEXT]],
    ['one of two agents with a request changes nothing', [OTHER_AGENT_ADDRESS, OPERATOR_ADDRESS], []],
  ])('by a hash the node has resolved, %s, and is told no name', async (_who, requesters, withdrawn) => {
    const subscriptions = new Map([[CLEARTEXT, { subscribed: true, synced: true }]]);
    const agent = nameHashAgent({
      isResolved: () => true,
      subscriptions,
      authority: async () => ({ ...ALLOWED, outcome: 'denied', reason: 'not-a-member', onChainId: undefined }),
      requests: async (id) => (id === CLEARTEXT ? requesters.map((agentAddress) => ({ agentAddress, status: 'pending' })) : []),
      storeLeave: vi.fn<() => Promise<void>>().mockResolvedValueOnce().mockRejectedValue(new Error('the disk is full')),
    });
    const route = await startRoute(agent, requestAuthentication({ kind: 'agent', agentAddress: OTHER_AGENT_ADDRESS }));

    expect(await route.unsubscribe(NAME_HASH)).toEqual({
      status: 200,
      body: { unsubscribed: NAME_HASH, subscribed: false, coreHosted: false },
    });
    expect(agent.calls).toMatchObject({ unsubscribe: [], withdraw: withdrawn, stop: [] });
    const again = await route.unsubscribe(NAME_HASH);
    expect(again.status).toBe(withdrawn.length === 0 ? 200 : 503);
    expect(JSON.stringify(again.body)).not.toContain(CLEARTEXT);
    expect(subscriptions.get(CLEARTEXT)).toMatchObject({ subscribed: true });
  });

  describe.each([
    ['its name', CURATED, CURATED],
    ['an unresolved hash of its name', NAME_HASH, NAME_HASH],
    ['its on-chain id, which leads to a row under the hash', '#33', NAME_HASH],
  ])('an unsubscribe of a graph by %s', (_by, id, key) => {
    const denied = async () => ({ ...ALLOWED, outcome: 'denied', reason: 'not-a-member', onChainId: undefined }) as AuthorityDecision;
    const THIRD = '0x00000000000000000000000000000000000000a3';
    const [own, another] = [OTHER_AGENT_ADDRESS.toUpperCase().replace('0X', '0x'), THIRD]
      .map((agentAddress) => (status: string, by: string) => async (asked: string) => (asked === by ? [{ agentAddress, status }] : []));
    const both = (...reads: Array<ReturnType<typeof own>>) => async (asked: string) => (await Promise.all(reads.map((read) => read(asked)))).flat();
    /** A hash doesn't tell which other agents have asked by the name. */
    const isName = key === CURATED;
    /** The hash of the graph, by which an agent can have asked too. */
    const hash = nameHashAgent().wireIdOfGraph(key);
    it.each<[string, NameHashAgentOptions, { leaves: boolean; asks: boolean; operator?: true; onRecord?: number }]>([
      ['the node operator', { authority: denied }, { leaves: true, asks: false, operator: true }],
      ['an agent that subscribe would admit', {}, { leaves: true, asks: true }],
      ['the only agent with a request, which is pending', { authority: denied, requests: own('pending', key) }, { leaves: isName, asks: !isName, onRecord: 1 }],
      ['the only agent with a request, which is approved', { authority: denied, requests: own('approved', key) }, { leaves: isName, asks: !isName, onRecord: 1 }],
      ['the only agent with a request, which it made by the hash', { authority: denied, requests: own('pending', hash) }, { leaves: isName, asks: !isName, onRecord: 1 }],
      ['the only agent whose request was not rejected', { authority: denied, requests: both(own('pending', key), another('rejected', key)) }, { leaves: isName, asks: !isName, onRecord: 2 }],
      ['one of two agents with a request', { authority: denied, requests: both(own('pending', key), another('pending', key)) }, { leaves: false, asks: true, onRecord: 2 }],
      ['one of two agents with a request, the other by the hash', { authority: denied, requests: both(own('pending', key), another('pending', hash)) }, { leaves: false, asks: true, onRecord: 2 }],
      ['one of two agents with a request, a member', { requests: both(own('approved', key), another('pending', key)) }, { leaves: true, asks: true, onRecord: 2 }],
      ['an agent whose request was rejected', { authority: denied, requests: own('rejected', key) }, { leaves: false, asks: true, onRecord: 1 }],
      ['an agent that has nothing to do with it', { authority: denied }, { leaves: false, asks: true }],
      ['an agent whose request cannot be read', { authority: denied, requests: async () => { throw new Error('store'); } }, { leaves: false, asks: true }],
      ['an agent whose admission cannot be read', { authority: async () => { throw new Error('chain'); } }, { leaves: false, asks: true }],
    ])('by %s stops the subscription, and is the user leaving the graph only when they may', async (_who, options, { leaves, asks, operator, onRecord }) => {
      const subscriptions = new Map([[key, { subscribed: true, synced: false }]]);
      const agent = {
        ...nameHashAgent({ ...options, subscriptions }),
        lookupContextGraphOnChainIdReference: (asked: string) => (asked === '#33'
          ? { kind: 'held' as const, onChainId: '33', contextGraphId: NAME_HASH, nameHash: NAME_HASH }
          : { kind: 'as-given' as const }),
      };
      if (onRecord !== undefined) {
        const found = await Promise.all([...new Set([key, agent.wireIdOfGraph(key)])].map((asked) => agent.readRequesterJoinRequestSummaries(asked)));
        expect(found.flat(), 'the requests for this graph').toHaveLength(onRecord);
      }
      const route = await startRoute(agent, requestAuthentication(
        operator ? { kind: 'nodeOperator' } : { kind: 'agent', agentAddress: OTHER_AGENT_ADDRESS },
      ));

      expect(await route.unsubscribe(id)).toEqual({
        status: 200,
        body: { unsubscribed: key, ...(id === key ? {} : { requestedContextGraphId: id }), subscribed: false, coreHosted: false },
      });
      expect(subscriptions.get(key)).toMatchObject({ subscribed: false });
      expect({ left: agent.calls.unsubscribe, stopped: agent.calls.stop }).toEqual(leaves ? { left: [key], stopped: [] } : { left: [], stopped: [key] });
      expect(agent.calls.authority).toEqual(asks ? [key] : []);
    });
  });

  it('says which id to repeat it with when it could not be stored that the user left', async () => {
    const storeLeave = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('the disk is full')).mockResolvedValue();
    const subscriptions = new Map([[NAME_HASH, { subscribed: true, synced: false }]]);
    const agent = {
      ...nameHashAgent({ subscriptions, storeLeave }),
      lookupContextGraphOnChainIdReference: (asked: string) => (asked === '#33'
        ? { kind: 'held' as const, onChainId: '33', contextGraphId: NAME_HASH, nameHash: NAME_HASH }
        : { kind: 'as-given' as const }),
    };
    const route = await startRoute(agent);
    const failed = await route.unsubscribe('#33');
    expect(failed).toMatchObject({ status: 503, body: { code: 'CONTEXT_GRAPH_LEAVE_NOT_STORED', retryable: true, contextGraphId: NAME_HASH } });
    expect(JSON.stringify(failed.body)).not.toContain('the disk is full');
    expect(subscriptions.get(NAME_HASH)).toMatchObject({ subscribed: false });
    // The subscription has stopped, so the on-chain id leads nowhere now, and that id does.
    expect((await route.unsubscribe('#33')).status).toBe(404);
    expect(await route.unsubscribe(failed.body.contextGraphId)).toMatchObject({ status: 200, body: { unsubscribed: NAME_HASH } });
    expect(storeLeave).toHaveBeenCalledTimes(2);
  });

  it('lets anyone leave a graph for which the node sends no join request again', async () => {
    const agent = nameHashAgent({ authority: async () => { throw new Error('not asked'); } });
    const route = await startRoute(agent, requestAuthentication({ kind: 'agent', agentAddress: OTHER_AGENT_ADDRESS }));
    expect((await route.unsubscribe('acme-other')).status).toBe(200);
    expect(agent.calls).toMatchObject({ unsubscribe: ['acme-other'], stop: [], authority: [] });
  });

  it('answers a retryable 503, not a success it did not perform, when the admission read cannot complete', async () => {
    const outages: Array<[string, () => Promise<AuthorityDecision>]> = [
      ['unavailable', async () => ({ ...ALLOWED, outcome: 'unavailable', reason: 'rpc-down', onChainId: undefined })],
      ['a throw', async () => { throw new Error('authority read failed'); }],
    ];
    for (const [label, outage] of outages) {
      const subscriptions = new Map([[CLEARTEXT, { subscribed: true, synced: true }]]);
      const agent = nameHashAgent({ isResolved: () => true, subscriptions, authority: outage });
      const route = await startRoute(agent, requestAuthentication({ kind: 'agent', agentAddress: OTHER_AGENT_ADDRESS }));

      const response = await route.unsubscribe(NAME_HASH);
      expect(response, label).toEqual({
        status: 503,
        body: {
          error: 'Context Graph read authority is temporarily unavailable; retry once chain and metadata access recover.',
          code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE',
          retryable: true,
        },
      });
      expect(JSON.stringify(response.body), label).not.toContain(CLEARTEXT);
      // Nothing was stopped, and nothing claims it was.
      expect(agent.calls.unsubscribe, label).toEqual([]);
      expect(subscriptions.get(CLEARTEXT), label).toMatchObject({ subscribed: true });
    }
  });

  it('admits and refuses a caller exactly as subscribe does, through the same admission read', async () => {
    daemonState.catchupRunner = {
      run: async () => unproductiveRound(),
      close: async () => undefined,
    } as any;
    // Subscribe answers a refusal with 403; unsubscribe answers it as for an
    // id that keys no row (200), so a refused caller learns nothing. An
    // outage is a retryable 503 on both.
    const decisions: Array<[string, () => Promise<AuthorityDecision>, number, number]> = [
      ['allowed', async () => ALLOWED, 200, 200],
      ['denied', async () => ({ ...ALLOWED, outcome: 'denied', reason: 'not-a-member', onChainId: undefined }), 403, 200],
      ['unavailable', async () => ({ ...ALLOWED, outcome: 'unavailable', reason: 'rpc-down', onChainId: undefined }), 503, 503],
      ['a throw', async () => { throw new Error('authority read failed'); }, 503, 503],
    ];
    for (const [label, decision, subscribeStatus, unsubscribeStatus] of decisions) {
      const subscriptions = new Map([[CLEARTEXT, { subscribed: true, synced: true }]]);
      const agent = nameHashAgent({ isResolved: () => true, subscriptions, authority: decision });
      const route = await startRoute(agent, requestAuthentication({ kind: 'agent', agentAddress: OTHER_AGENT_ADDRESS }));

      const subscribed = await route.subscribe(NAME_HASH);
      const unsubscribed = await route.unsubscribe(NAME_HASH);
      expect(subscribed.status, label).toBe(subscribeStatus);
      expect(unsubscribed.status, label).toBe(unsubscribeStatus);
      // Unsubscribe follows the hash exactly when subscribe admitted the caller.
      expect(unsubscribed.body.unsubscribed === CLEARTEXT, label).toBe(subscribed.status === 200);
      // One admission read each, for the same graph and caller. Only subscribe may connect to the graph's owner.
      expect(agent.calls.authority, label).toEqual([CLEARTEXT, CLEARTEXT]);
      expect(agent.calls.authorityOptions, label).toEqual([
        { callerAgentAddress: OTHER_AGENT_ADDRESS, allowSubscriptionFallback: false, connectToOwner: true },
        { callerAgentAddress: OTHER_AGENT_ADDRESS, allowSubscriptionFallback: false },
      ]);
    }
  });

  it('unsubscribes a hash-only row and an ordinary id as given', async () => {
    const subscriptions = new Map([
      [NAME_HASH, { subscribed: true, synced: false }],
      ['acme-other', { subscribed: true, synced: true }],
    ]);
    const agent = nameHashAgent({ subscriptions });
    const route = await startRoute(agent);

    for (const id of [NAME_HASH, 'acme-other']) {
      const { body } = await route.unsubscribe(id);
      expect(body).toEqual({ unsubscribed: id, subscribed: false, coreHosted: false });
    }
    expect(agent.calls.unsubscribe).toEqual([NAME_HASH, 'acme-other']);
    // No alias was followed, so there was nothing to authorize.
    expect(agent.calls.authority).toEqual([]);
  });

  it('lists what a hash-only subscription is waiting for, and nothing extra for ordinary rows', async () => {
    const subscriptions = new Map([
      [NAME_HASH, { subscribed: true, synced: false, coreHosted: false }],
      ['acme-other', { subscribed: true, synced: true, coreHosted: false }],
    ]);
    const route = await startRoute(nameHashAgent({ subscriptions }));

    const { status, body } = await route.listSubscriptions();
    expect(status).toBe(200);
    expect(body.subscriptions).toEqual([
      {
        contextGraphId: NAME_HASH,
        subscribed: true,
        synced: false,
        coreHosted: false,
        identity: { state: 'name-hash-only', nameHash: NAME_HASH, onChainId: '33', message: HASH_ONLY_MESSAGE },
      },
      { contextGraphId: 'acme-other', subscribed: true, synced: true, coreHosted: false },
    ]);
  });
});

describe('public /api/status identity summary', () => {
  it('counts hash-only subscriptions without naming them', () => {
    const agent = {
      getSubscribedContextGraphs: () => new Map([
        [NAME_HASH, { subscribed: true }],
        ['0x' + '11'.repeat(32), { subscribed: true }],
        ['0x' + '22'.repeat(32), { subscribed: false }],
        [CLEARTEXT, { subscribed: true }],
      ]),
      describeContextGraphIdentity: (id: string) => (
        id === CLEARTEXT ? null : { state: id === NAME_HASH ? 'name-hash-only' : 'name-hash-only-private', message: 'x' }
      ),
    };
    const summary = summarizeContextGraphIdentityStatus(agent as never);
    expect(summary.nameHashOnly).toBe(2);
    expect(summary.message).toContain('2 subscribed Context Graphs are known only by the on-chain name hash');
    expect(summary.message).not.toContain('0x');
    expect(summarizeContextGraphIdentityStatus({
      getSubscribedContextGraphs: () => new Map([[CLEARTEXT, { subscribed: true }]]),
      describeContextGraphIdentity: () => null,
    } as never)).toEqual({ nameHashOnly: 0 });
  });

  it('counts subscriptions blocked by a conflicting binding apart, and never promises a peer for them', () => {
    const conflicted = ['0x' + '33'.repeat(32), '0x' + '44'.repeat(32)];
    const summaryFor = (ids: string[]) => summarizeContextGraphIdentityStatus({
      getSubscribedContextGraphs: () => new Map(ids.map((id) => [id, { subscribed: true }])),
      describeContextGraphIdentity: (id: string) => ({
        state: 'name-hash-only',
        ...(conflicted.includes(id) ? { bindingConflict: true } : {}),
        message: 'x',
      }),
    } as never);

    const blockedOnly = summaryFor([conflicted[0]!]);
    expect(blockedOnly).toEqual({
      nameHashOnly: 1,
      bindingConflicts: 1,
      message: '1 subscribed Context Graph is known only by the on-chain name hash and blocked by a conflicting '
        + 'binding: the cleartext id is already bound to a different on-chain Context Graph on this node '
        + '(details: GET /api/context-graph/subscriptions).',
    });
    expect(blockedOnly.message).not.toContain('waiting for a peer');

    const mixed = summaryFor([NAME_HASH, ...conflicted]);
    expect(mixed).toMatchObject({ nameHashOnly: 3, bindingConflicts: 2 });
    expect(mixed.message).toBe(
      '1 subscribed Context Graph is known only by the on-chain name hash and cannot sync yet; waiting for a peer '
        + 'to reveal the cleartext id, or subscribe with the cleartext id. 2 subscribed Context Graphs are known '
        + 'only by the on-chain name hash and blocked by a conflicting binding: the cleartext id is already bound '
        + 'to a different on-chain Context Graph on this node (details: GET /api/context-graph/subscriptions).',
    );
    expect(mixed.message).not.toContain('0x');
  });
});
