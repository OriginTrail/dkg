// SPDX-License-Identifier: Apache-2.0

/**
 * A member's first write into a sub-graph finds the graph's owner by the
 * wallet in the graph's id (`peer-sub-graph-registration.ts`).
 *
 * A member that took the graph's definition from the chain holds no curator,
 * so it could not name the owner: it asked three of its connected peers, and
 * refused the write when none of them held the sub-graph, although the owner
 * was online and even connected.
 *
 * Real here: the store, the metadata projection and the curator resolution
 * over it, the agent registry's rows and queries, the node's peer selection,
 * the lookup, the memory of failed connections to an owner, and the publisher
 * that writes. Stand-ins: each peer's answer to the metadata fetch, the
 * connections and dials, and the fetch of the agent phonebook. The tests of
 * the waits run on fake time.
 */
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  DKG_ONTOLOGY,
  generateEd25519Keypair,
  startWriteAnswerDeadline,
  TypedEventBus,
  withWriteAnswerClock,
  type OperationContext,
} from '@origintrail-official/dkg-core';
import { DKGPublisher, generateSubGraphRegistration, hasSubGraphRegistration, SubGraphLookupUnavailableError, SubGraphNotFoundError } from '@origintrail-official/dkg-publisher';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { storeAgentProfileQuads } from '../src/agent-profile-updates.js';
import { ContextGraphMetaProjection } from '../src/context-graph-meta-projection.js';
import { AGENT_PROFILE_STALE_THRESHOLD_MS } from '../src/dkg-agent-constants.js';
import { ContextGraphResolveMethods, resolveCuratorSyncPeer } from '../src/dkg-agent-cg-resolve.js';
import { ContextGraphRegistryMethods } from '../src/dkg-agent-cg-registry.js';
import { PublishMethods } from '../src/dkg-agent-publish.js';
import { Rfc64SeedFetchMethods } from '../src/dkg-agent-rfc64-seed-fetch.js';
import type { DKGAgent } from '../src/dkg-agent.js';
import { DiscoveryClient } from '../src/discovery.js';
import {
  resolveUnregisteredSubGraphFromPeers,
  SUB_GRAPH_RESOLUTION_FAILURE_COOLDOWN_MS,
  SUB_GRAPH_RESOLUTION_MAX_OWNER_NODES,
  SUB_GRAPH_RESOLUTION_MAX_PEERS,
  SUB_GRAPH_RESOLUTION_OWNER_TIMEOUT_MS,
  SUB_GRAPH_RESOLUTION_PHONEBOOK_WAIT_MS,
} from '../src/peer-sub-graph-registration.js';
import { buildAgentProfile } from '../src/profile.js';
import { toSyncPeerRespondedError, toSyncTransportFailureError } from '../src/sync/error-tags.js';

// The wait before a peer is asked again, on the clock the tests control.
vi.mock('node:timers/promises', async (original) => ({
  ...await original<typeof import('node:timers/promises')>(),
  setTimeout: (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); }),
}));

const OWNER = new ethers.Wallet(`0x${'93'.repeat(32)}`).address;
const MEMBER = new ethers.Wallet(`0x${'94'.repeat(32)}`).address;
const MEMBER_NODE = '12D3KooWMember';
const OWNER_NODE = '12D3KooWOwner';
const EDGE = '12D3KooWEdge';
const core = (index: number) => `12D3KooWCore${String(index).padStart(3, '0')}`;
const CORES = [core(1), core(2), core(3), core(4)];
// As `dkg context-graph create` names it: the wallet as the owner spells it.
const GRAPH = `${OWNER}/one-graph`;
const REPORTS = 'reports';

function definition(policy: 'public' | 'private'): Quad[] {
  const row = (predicate: string, object: string): Quad => ({
    subject: contextGraphDataGraphUri(GRAPH), predicate, object, graph: contextGraphMetaGraphUri(GRAPH),
  });
  // What a node installs from the chain: no curator, no sub-graph.
  return [row(DKG_ONTOLOGY.RDF_TYPE, DKG_ONTOLOGY.DKG_CONTEXT_GRAPH), row(DKG_ONTOLOGY.DKG_ACCESS_POLICY, `"${policy}"`)];
}

const registration = (): Quad[] => generateSubGraphRegistration({
  contextGraphId: GRAPH, subGraphName: REPORTS, createdBy: OWNER_NODE, timestamp: new Date('2026-12-01T08:00:00.000Z'),
});

/** A node's entry in the agent registry under the owner's wallet, `minutesAgo` old. */
function ownerEntry(peerId: string, minutesAgo = 1): Quad[] {
  const lastSeen = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return buildAgentProfile({ peerId, name: peerId, skills: [], agentAddress: OWNER, lastSeen }).quads;
}

/** Stores the entries as the node stores the profiles it receives, one after the other. */
async function listInRegistry(store: OxigraphStore, ...entries: Quad[][]): Promise<void> {
  for (const entry of entries) {
    await storeAgentProfileQuads(store, entry, async (quads) => {
      await store.insert(quads);
      return quads;
    });
  }
}

const stores: OxigraphStore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(stores.splice(0).map((store) => store.close()));
});

interface MemberOptions {
  /** Another graph this node follows as well, of which it holds nothing. */
  readonly alsoFollows?: string;
  readonly connected: readonly string[];
  /** The peers that hold the sub-graph; every other peer answers with the definition alone. */
  readonly holders?: readonly string[];
  readonly held?: readonly Quad[];
  readonly registry?: readonly Quad[][];
  /** What the fetch of the agent phonebook does. */
  readonly phonebook?: (store: OxigraphStore) => Promise<unknown>;
  /** Peers a dial to never ends. */
  readonly offline?: readonly string[];
  /** Peers whose first answer breaks off because their rows changed. */
  readonly changing?: readonly string[];
  /** Connected peers that never answer. */
  readonly silent?: readonly string[];
  /** How long a peer takes to answer. */
  readonly answerMs?: number;
  /** The wallets of this node. */
  readonly wallets?: readonly string[];
}

async function memberNode(options: MemberOptions) {
  const store = new OxigraphStore();
  stores.push(store);
  await store.insert([...(options.held ?? definition('public'))]);
  await listInRegistry(store, ...(options.registry ?? []));
  const asked: string[] = [];
  const discovery = new DiscoveryClient(new DKGQueryEngine(store));
  const registryLookup = vi.spyOn(discovery, 'findCurrentAgentPeerIds');
  const phonebookFetch = vi.fn(async (wallets: readonly string[], _signal: AbortSignal | undefined, _need: string) => {
    await options.phonebook?.(store);
    const listed = await Promise.all(wallets.map((wallet) => discovery.findCurrentAgentPeerIds(wallet, { limit: 1 })));
    return new Set(wallets.filter((_wallet, index) => listed[index]!.length > 0));
  });
  const dialled: string[] = [];
  const writeLocks = new Map<string, Promise<void>>();
  const connections = options.connected.map((peerId) => ({ toString: () => peerId }));
  const agent = {
    store, writeLocks, discovery,
    peerId: MEMBER_NODE,
    hasLocalAgent: (address: string) => (options.wallets ?? [MEMBER]).some((wallet) => wallet.toLowerCase() === address.toLowerCase()),
    log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    node: {
      libp2p: {
        peerId: { toString: () => MEMBER_NODE },
        getPeers: () => connections,
        getConnections: () => connections.map((remotePeer) => ({ remotePeer })),
      },
    },
    peerCapabilityRegistry: { supportsCore: (peerId: string) => peerId.startsWith('12D3KooWCore') },
    localContextGraphProvenance: { hasLocalCreate: () => false },
    subscribedContextGraphs: new Map([GRAPH, options.alsoFollows ?? GRAPH].map((id) => [id, { subscribed: true }])),
    contextGraphMetaProjection: new ContextGraphMetaProjection(store),
    syncCheckpoints: new Map<string, number>(),
    getCgMeta: ContextGraphResolveMethods.prototype.getCgMeta,
    resolveCuratorPeerId: async (contextGraphId: string, lookup: { signal?: AbortSignal }) =>
      (await resolveCuratorSyncPeer(agent as unknown as DKGAgent, new Map(), contextGraphId, lookup)).peerId,
    resolveRfc64UnregisteredAuthoritySeedPeersV1: Rfc64SeedFetchMethods.prototype.resolveRfc64UnregisteredAuthoritySeedPeersV1,
    resolveSubGraphRegistration: ContextGraphRegistryMethods.prototype.resolveSubGraphRegistration,
    ensureAgentsInOnDemandPhonebook: phonebookFetch,
    graphOwnerConnectionPortsV1: PublishMethods.prototype.graphOwnerConnectionPortsV1,
    ensurePeerConnected: async (peerId: string) => {
      dialled.push(peerId);
      if (options.offline?.includes(peerId) === true) await new Promise(() => undefined);
      connections.push({ toString: () => peerId });
    },
    runContextGraphSyncWithBackpressure: async <T>(_c: OperationContext, _g: string, _lane: string, _label: string, work: () => Promise<T>) => work(),
    fetchSyncPages: async (_ctx: OperationContext, peerId: string) => {
      asked.push(peerId);
      // The router dials a peer the node is not connected to.
      if (!connections.some((connection) => connection.toString() === peerId)) await agent.ensurePeerConnected(peerId);
      if (options.silent?.includes(peerId) === true) await new Promise(() => undefined);
      if (options.changing?.includes(peerId) === true && asked.filter((id) => id === peerId).length === 1) {
        throw toSyncPeerRespondedError(toSyncTransportFailureError(new Error('Sync exact-graph plan changed while reading urn:g: expected 1 rows, found 2')));
      }
      if (options.answerMs !== undefined) await new Promise((resolve) => { setTimeout(resolve, options.answerMs); });
      return {
        quads: [...definition('public'), ...(options.holders?.includes(peerId) === true ? registration() : [])],
        checkpointKey: peerId, resumedFromOffset: 0, completed: true,
      };
    },
  };
  return { agent: agent as unknown as DKGAgent, store, writeLocks, asked, dialled, registryLookup, phonebookFetch };
}

/** POST /api/knowledge-assets with `subGraphName`, over a publisher wired as `DKGAgent.create` wires it. */
async function firstWrite(member: Awaited<ReturnType<typeof memberNode>>): Promise<void> {
  const publisher = new DKGPublisher({
    store: member.store, chain: new MockChainAdapter(), eventBus: new TypedEventBus(),
    keypair: await generateEd25519Keypair(), writeLocks: member.writeLocks,
    resolveUnregisteredSubGraph: (graphId, subGraphName) => member.agent.resolveSubGraphRegistration(graphId, subGraphName),
  });
  await publisher.assertionCreate(GRAPH, 'report-1', MEMBER, REPORTS);
}

describe('a member\'s first write into a sub-graph of a public graph whose definition names no curator', () => {
  it('asks the connected owner first, although the Cores do not hold the sub-graph yet', async () => {
    const member = await memberNode({ connected: [...CORES, EDGE, OWNER_NODE], holders: [OWNER_NODE], registry: [ownerEntry(OWNER_NODE)] });

    await expect(firstWrite(member)).resolves.toBeUndefined();
    await expect(hasSubGraphRegistration(member.store, GRAPH, REPORTS)).resolves.toBe(true);
    expect(member.asked).toEqual([OWNER_NODE]);
    expect(member.phonebookFetch).not.toHaveBeenCalled();
  });

  it('asks an owner it is not connected to after the connected peers', async () => {
    const member = await memberNode({ connected: [...CORES, EDGE], holders: [OWNER_NODE], registry: [ownerEntry(OWNER_NODE)] });

    await expect(firstWrite(member)).resolves.toBeUndefined();
    expect(member.asked).toEqual([CORES[0], CORES[1], EDGE, OWNER_NODE]);
  });

  it('asks an owner again whose rows changed while it answered', async () => {
    const member = await memberNode({ connected: [OWNER_NODE], holders: [OWNER_NODE], changing: [OWNER_NODE], registry: [ownerEntry(OWNER_NODE)] });
    await expect(member.agent.resolveSubGraphRegistration(GRAPH, REPORTS)).resolves.toEqual({ registered: true });
    expect(member.asked).toEqual([OWNER_NODE, OWNER_NODE]);
  });

  it('asks at most two nodes of the owner\'s wallet, a connected one before the others, then the newest', async () => {
    const member = await memberNode({
      connected: [...CORES, '12D3KooWOwnerOld'],
      registry: [
        ownerEntry('12D3KooWOwnerOld', 300), ownerEntry('12D3KooWOwnerMid', 60),
        ownerEntry('12D3KooWOwnerNew', 1), ownerEntry(MEMBER_NODE, 1),
      ],
    });

    await expect(member.agent.resolveSubGraphRegistration(GRAPH, REPORTS)).resolves.toMatchObject({ registered: false });
    expect(member.asked[0]).toBe('12D3KooWOwnerOld');
    expect(member.asked.at(-1)).toBe('12D3KooWOwnerNew');
    expect(member.asked).not.toContain('12D3KooWOwnerMid');
    expect(member.asked).not.toContain(MEMBER_NODE);
    expect(new Set(member.asked).size).toBe(member.asked.length);
    expect(member.asked.length).toBeLessThanOrEqual(SUB_GRAPH_RESOLUTION_MAX_PEERS + SUB_GRAPH_RESOLUTION_MAX_OWNER_NODES);
  });

  it('asks a connected owner whose registry entry is more than a day old', async () => {
    const registry = [ownerEntry(OWNER_NODE, AGENT_PROFILE_STALE_THRESHOLD_MS / 60_000 + 60)];
    const member = await memberNode({ connected: [...CORES, OWNER_NODE], holders: [OWNER_NODE], registry });

    await expect(firstWrite(member)).resolves.toBeUndefined();
    expect(member.asked).toEqual([OWNER_NODE]);
  });

  it('fetches the agent phonebook when its registry does not list the owner yet, then asks the owner', async () => {
    const member = await memberNode({
      connected: [...CORES, EDGE, OWNER_NODE],
      holders: [OWNER_NODE],
      phonebook: (store) => listInRegistry(store, ownerEntry(OWNER_NODE)),
    });

    await expect(firstWrite(member)).resolves.toBeUndefined();
    expect(member.phonebookFetch).toHaveBeenCalledExactlyOnceWith([OWNER.toLowerCase()], undefined, 'peer');
    expect(member.asked).toEqual([CORES[0], CORES[1], EDGE, OWNER_NODE]);
  });

  it.each([3, 20, 100])('still asks three of %i connected peers and says to check with the owner when no node of it is found', async (count) => {
    const member = await memberNode({ connected: Array.from({ length: count }, (_, index) => core(index)) });

    const refusal = await firstWrite(member).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(SubGraphNotFoundError);
    expect((refusal as Error).message).toContain('none of the 3 peer(s) of the context graph asked holds it; this node knows no node of the graph\'s owner, so check with the owner that it doesn\'t exist before you create it');
    expect(member.asked).toHaveLength(SUB_GRAPH_RESOLUTION_MAX_PEERS);
    // Tried again at once: no peer is asked, nor the phonebook.
    await expect(firstWrite(member)).rejects.toBeInstanceOf(SubGraphNotFoundError);
    expect(member.asked).toHaveLength(SUB_GRAPH_RESOLUTION_MAX_PEERS);
    expect(member.phonebookFetch).toHaveBeenCalledOnce();
  });

  it.each([
    ['the owner answered that it does not hold it', { connected: [...CORES, OWNER_NODE], registry: [ownerEntry(OWNER_NODE)] }],
    ['this node\'s own wallet owns the graph', { connected: CORES, wallets: [OWNER] }],
    ['this node\'s own wallet owns the graph and no peer is there', { connected: [], wallets: [OWNER] }],
  ])('says to create the sub-graph when %s', async (_name, options: MemberOptions) => {
    const member = await memberNode(options);

    const refusal = await firstWrite(member).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(SubGraphNotFoundError);
    expect((refusal as Error).message).toContain('Create it first');
    expect((refusal as Error).message).not.toContain('owner');
    expect(member.phonebookFetch).not.toHaveBeenCalled();
  });

  it('takes the answer of a connected owner that no phonebook lists as final', async () => {
    // A node lists only its default agent: one whose second agent owns the graph is not found by the wallet.
    const member = await memberNode({ connected: [OWNER_NODE] });

    await expect(firstWrite(member)).rejects.toMatchObject({
      code: 'SUB_GRAPH_NOT_FOUND', message: expect.stringContaining('none of the 1 peer(s) of the context graph asked holds it'),
    });
    expect(member.asked).toEqual([OWNER_NODE]);
  });

  it('asks the connected peers as before when the registry cannot be read', async () => {
    const member = await memberNode({ connected: [CORES[0]!], holders: [CORES[0]!] });
    member.registryLookup.mockRejectedValue(new Error('registry unavailable'));

    await expect(firstWrite(member)).resolves.toBeUndefined();
    expect(member.asked).toEqual([CORES[0]]);
  });
});

describe('what a write waits for when no connected peer holds the sub-graph', () => {
  const TYPO = 'reprots';
  const ANSWER_MS = 200;
  const REFUSED = 'none of the 3 peer(s) of the context graph asked holds it';
  const NOT_REACHED = `${REFUSED}; the node of the graph's owner could not be reached`;
  const LOOKING = `${REFUSED}; this node is still looking for the node of the graph's owner`;
  /** A connected peer's three answers, with room for the store's work in between. */
  const THREE_ANSWERS_MS = 3 * ANSWER_MS + 400;
  const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    // The one timer vitest does not fake.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
      return controller.signal;
    });
  });
  afterEach(() => { vi.useRealTimers(); });

  /** Runs the clock until `work` settles; its outcome and how long it took. */
  async function timed<T>(work: Promise<T>): Promise<{ outcome: T; tookMs: number }> {
    const startedAt = Date.now();
    let tookMs: number | undefined;
    void work.then(() => { tookMs = Date.now() - startedAt; }, () => { tookMs = Date.now() - startedAt; });
    while (tookMs === undefined) {
      // The store's work takes no fake time: let it finish before the clock moves.
      for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
      if (tookMs === undefined) await vi.advanceTimersByTimeAsync(20);
    }
    return { outcome: await work, tookMs };
  }
  const resolution = (member: Awaited<ReturnType<typeof memberNode>>, name: string, graph = GRAPH) => (
    timed(member.agent.resolveSubGraphRegistration(graph, name)));

  const waits: ReadonlyArray<[string, Partial<MemberOptions>, () => Partial<MemberOptions>]> = [
    ['the dial to an owner that is offline', { offline: [OWNER_NODE] }, () => ({ registry: [ownerEntry(OWNER_NODE)] })],
    ['the fetch of the agent phonebook', { phonebook: () => pause(24_000) }, () => ({})],
  ];
  it.each(waits)('does not hold up another write into the graph while a lookup waits for %s', async (_name, options, more) => {
    const member = await memberNode({ connected: CORES, holders: CORES, answerMs: ANSWER_MS, ...options, ...more() });

    const typo = resolution(member, TYPO);
    await timed(pause(1_000));
    const valid = await resolution(member, REPORTS);
    expect(valid.outcome).toEqual({ registered: true });
    expect(valid.tookMs).toBeLessThan(ANSWER_MS + 200);
    expect((await typo).tookMs).toBeGreaterThan(1_000 + valid.tookMs);
  });

  it('gives an owner that is offline ten seconds once, and says who answered and that the owner did not', async () => {
    const member = await memberNode({ connected: CORES, offline: [OWNER_NODE], answerMs: ANSWER_MS, registry: [ownerEntry(OWNER_NODE)] });

    const first = await resolution(member, REPORTS);
    expect(first.outcome).toEqual({ registered: false, detail: NOT_REACHED, retryable: true });
    expect(first.tookMs).toBeGreaterThanOrEqual(SUB_GRAPH_RESOLUTION_OWNER_TIMEOUT_MS);
    expect(first.tookMs).toBeLessThan(SUB_GRAPH_RESOLUTION_OWNER_TIMEOUT_MS + THREE_ANSWERS_MS);
    expect(member.asked).toHaveLength(SUB_GRAPH_RESOLUTION_MAX_PEERS);

    // Another name soon after does not wait for the owner again.
    const second = await resolution(member, TYPO);
    expect(second.outcome).toEqual({ registered: false, detail: NOT_REACHED, retryable: true });
    expect(second.tookMs).toBeLessThan(THREE_ANSWERS_MS);
    expect(member.dialled).toEqual([OWNER_NODE]);

    // The peers answered, so the same name is not asked for again for half a minute.
    await timed(pause(20_000));
    await expect(member.agent.resolveSubGraphRegistration(GRAPH, REPORTS)).resolves.toMatchObject({ detail: expect.stringMatching(/^asked \d+ s ago: none of the 3/), retryable: true });
    expect(member.asked).toHaveLength(2 * SUB_GRAPH_RESOLUTION_MAX_PEERS);
  });

  it('says that nobody could be asked when the owner is offline and no peer is connected', async () => {
    const member = await memberNode({ connected: [], offline: [OWNER_NODE], registry: [ownerEntry(OWNER_NODE)] });

    await expect(resolution(member, REPORTS)).resolves.toMatchObject({
      outcome: { registered: false, retryable: true, detail: 'no peer of the context graph could be asked: the node of the graph\'s owner could not be reached' },
    });
    expect(member.asked).toEqual([]);
  });

  describe('and nothing names an owner of the graph', () => {
    const PLAIN = 'city-bike-stations';

    it.each([
      ['no peer is there to ask', { connected: [] }, 'no peer of the context graph was there to ask'],
      ['no peer answers', { connected: CORES.slice(0, 1), silent: CORES }, 'no peer of the context graph could be asked: out of time'],
      ['the peers do not hold it', { connected: CORES }, REFUSED],
    ])('leaves the sub-graph to the writer when %s', async (_name, options: MemberOptions, detail) => {
      const member = await memberNode({ alsoFollows: PLAIN, answerMs: ANSWER_MS, ...options });

      // Without `retryable` the write is told to create it.
      await expect(resolution(member, REPORTS, PLAIN)).resolves.toMatchObject({ outcome: { registered: false, detail } });
      expect((await resolution(member, REPORTS, PLAIN)).outcome).not.toHaveProperty('retryable');
    });

    it('leaves it to a writer that shares a longer lookup, too', async () => {
      const member = await memberNode({ alsoFollows: PLAIN, connected: CORES, silent: CORES });
      const longer = resolution(member, REPORTS, PLAIN);
      await timed(pause(100));

      const { outcome } = await timed(resolveUnregisteredSubGraphFromPeers(member.agent, PLAIN, REPORTS, { timeoutMs: 1_000 }));
      expect(outcome).toEqual({ registered: false, detail: 'no peer of the context graph could be asked: out of time' });
      await longer;
    });

    it('asks to try again when the time ran out before the node could tell whose the graph is', async () => {
      const member = await memberNode({ alsoFollows: PLAIN, connected: CORES });
      vi.spyOn(member.agent, 'resolveCuratorPeerId').mockImplementation(() => new Promise(() => undefined));

      expect((await resolution(member, REPORTS, PLAIN)).outcome).toMatchObject({ registered: false, retryable: true });
    });
  });

  it('keeps what the peers answered when the time runs out', async () => {
    const member = await memberNode({ connected: CORES, offline: [OWNER_NODE], answerMs: ANSWER_MS, registry: [ownerEntry(OWNER_NODE)] });

    // The whole time is over before the ten seconds of the owner are.
    const { outcome, tookMs } = await timed(resolveUnregisteredSubGraphFromPeers(member.agent, GRAPH, REPORTS, { timeoutMs: 5_000 }));
    expect(outcome).toEqual({ registered: false, detail: NOT_REACHED, retryable: true });
    expect(tookMs).toBeLessThanOrEqual(5_100);
  });

  it('refuses after a short wait while the phonebook is fetched, and the next try reaches the owner', async () => {
    const member = await memberNode({
      connected: CORES, holders: [OWNER_NODE], answerMs: ANSWER_MS,
      phonebook: async (store) => {
        await pause(24_000);
        await listInRegistry(store, ownerEntry(OWNER_NODE));
      },
    });

    const first = await resolution(member, REPORTS);
    expect(first.outcome).toEqual({ registered: false, detail: LOOKING, retryable: true });
    expect(first.tookMs).toBeLessThan(SUB_GRAPH_RESOLUTION_PHONEBOOK_WAIT_MS + THREE_ANSWERS_MS);

    // Less than half a minute later the owner is listed, and the refusal no longer stands in the way.
    await timed(pause(24_000));
    const second = await resolution(member, REPORTS);
    expect(second.outcome).toEqual({ registered: true });
    expect(member.asked.at(-1)).toBe(OWNER_NODE);
    expect(member.phonebookFetch).toHaveBeenCalledOnce();
  });

  it('refuses at once when the phonebook lists no owner, and asks the owner once it is listed', async () => {
    const member = await memberNode({ connected: CORES, holders: [OWNER_NODE], answerMs: ANSWER_MS });

    const { outcome, tookMs } = await resolution(member, REPORTS);
    expect(outcome).toEqual({
      registered: false,
      detail: `${REFUSED}; this node knows no node of the graph's owner, so check with the owner that it doesn't exist before you create it`,
    });
    expect(tookMs).toBeLessThan(THREE_ANSWERS_MS);

    await listInRegistry(member.store, ownerEntry(OWNER_NODE));
    await timed(pause(31_000));
    expect((await resolution(member, REPORTS)).outcome).toEqual({ registered: true });
  });

  describe('in a write request that waited for its graph first', () => {
    const NOT_TRIED = `${REFUSED}; there was no time left to connect to the node of the graph's owner`;
    /** The write's lookup after the request spent `waitedMs` of its 25 s on the graph, and how long the lookup took. */
    const afterWaiting = (member: Awaited<ReturnType<typeof memberNode>>, waitedMs: number) => withWriteAnswerClock({}, async () => {
      startWriteAnswerDeadline(25_000);
      await timed(pause(waitedMs));
      return resolution(member, REPORTS);
    });

    it('has only what the graph\'s wait left, so the answer comes within 25 seconds in all', async () => {
      const member = await memberNode({ connected: CORES, offline: [OWNER_NODE], answerMs: ANSWER_MS, registry: [ownerEntry(OWNER_NODE)] });

      const { outcome, tookMs } = await afterWaiting(member, 20_000);
      expect(outcome).toMatchObject({ registered: false, detail: NOT_REACHED });
      expect(tookMs).toBeLessThanOrEqual(5_100);
      expect(member.dialled).toEqual([OWNER_NODE]);
    });

    it('does not start to connect to the owner with less than three seconds left, and does so on the next try', async () => {
      // The peers' three answers use up more than two of the five seconds.
      const member = await memberNode({ connected: CORES, holders: [OWNER_NODE], answerMs: 800, registry: [ownerEntry(OWNER_NODE)] });

      const first = await afterWaiting(member, 20_000);
      expect(first.outcome).toMatchObject({ registered: false, detail: NOT_TRIED, retryable: true });
      expect(first.tookMs).toBeLessThan(3_000);
      expect(member.dialled).toEqual([]);

      await timed(pause(SUB_GRAPH_RESOLUTION_FAILURE_COOLDOWN_MS));
      expect((await resolution(member, REPORTS)).outcome).toEqual({ registered: true });
      expect(member.dialled).toEqual([OWNER_NODE]);
    });

    it('says so when nobody but the owner was there and too little time is left for it', async () => {
      const member = await memberNode({ connected: [], registry: [ownerEntry(OWNER_NODE)] });

      const { outcome } = await timed(resolveUnregisteredSubGraphFromPeers(member.agent, GRAPH, REPORTS, { timeoutMs: 2_900 }));
      expect(outcome).toMatchObject({
        detail: 'no peer of the context graph could be asked: there was no time left to connect to the node of the graph\'s owner',
      });
      expect(member.dialled).toEqual([]);
    });

    it('still gets five seconds when slow work before it used up the time', async () => {
      const member = await memberNode({ connected: CORES, holders: [OWNER_NODE], answerMs: ANSWER_MS, registry: [ownerEntry(OWNER_NODE)] });

      expect((await afterWaiting(member, 40_000)).outcome).toEqual({ registered: true });
    });

    it('does not wait longer for the lookup of another write that has more time', async () => {
      const member = await memberNode({ connected: CORES, offline: [OWNER_NODE], answerMs: ANSWER_MS, registry: [ownerEntry(OWNER_NODE)] });
      const late = afterWaiting(member, 20_000);
      await timed(pause(19_900));
      const longer = resolution(member, REPORTS);

      const { outcome, tookMs } = await late;
      expect(outcome).toMatchObject({ registered: false, detail: 'no peer of the context graph could be asked: out of time' });
      expect(tookMs).toBeLessThanOrEqual(5_400);
      expect((await longer).tookMs).toBeGreaterThanOrEqual(SUB_GRAPH_RESOLUTION_OWNER_TIMEOUT_MS);
    });
  });

  it.each([
    ['listed', () => ({ registry: [ownerEntry(OWNER_NODE)] })],
    ['only in the phonebook', () => ({ phonebook: (store: OxigraphStore) => listInRegistry(store, ownerEntry(OWNER_NODE)) })],
  ])('still asks an owner that is %s when a connected peer does not answer', async (_name, more) => {
    const member = await memberNode({ connected: CORES, silent: [CORES[0]!], holders: [OWNER_NODE], answerMs: ANSWER_MS, ...more() });

    const { outcome } = await resolution(member, REPORTS);
    expect(outcome).toEqual({ registered: true });
    expect(member.asked.at(-1)).toBe(OWNER_NODE);
  });
});

describe('a graph this node does not hold as public', () => {
  it('counts the wallet in the graph\'s id as an owner that has not answered', async () => {
    const member = await memberNode({ connected: CORES, held: definition('private') });

    const refusal = await firstWrite(member).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(SubGraphLookupUnavailableError);
    expect((refusal as Error).message).not.toContain('Create it first');
    // An owner that is gone for good never answers: the writer is told the way out.
    expect((refusal as Error).message).toMatch(/can't be reached and you know that the sub-graph doesn't exist, create it on this node: .*POST \/api\/sub-graph\/create/);
    expect(member.registryLookup).not.toHaveBeenCalled();
    expect(member.phonebookFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['a private definition', definition('private')],
    ['no definition', []],
  ])('with %s, looks for no owner by wallet and asks nobody new', async (_name, held) => {
    const member = await memberNode({ connected: [...CORES, EDGE], held, registry: [ownerEntry(OWNER_NODE)] });

    await expect(member.agent.resolveSubGraphRegistration(GRAPH, REPORTS)).resolves.toMatchObject({ registered: false });
    expect(member.registryLookup).not.toHaveBeenCalled();
    expect(member.phonebookFetch).not.toHaveBeenCalled();
    expect(member.asked).toEqual([CORES[0], CORES[1], EDGE]);
  });
});
