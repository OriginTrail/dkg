// SPDX-License-Identifier: Apache-2.0

/**
 * The routes by which a share into a public graph reaches the nodes that
 * need it when its author connects only to Cores (`swm/relay-only-share-routes.ts`):
 * a Core that hosts the graph applies a share into a named sub-graph, the
 * author makes the graph's owner one of the share's followers, and a share no
 * recipient holds for others goes to the connected Cores. The agent's wiring
 * is in `swm-shares-through-relay.test.ts`, `swm-share-holder-cores.test.ts`
 * and `core-hosted-sub-graph-share.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  GRAPH_OWNER_FAILURE_MEMORY_MS,
  GRAPH_OWNER_PEERS_TTL_MS,
  GRAPH_OWNER_RETRY_AFTER_MS,
  GraphOwnerPeers,
  SHARE_HOLDER_ACCEPT_TTL_MS,
  SHARE_HOLDER_CORES_MAX,
  SHARE_HOLDER_REFUSAL_TTL_MS,
  ShareHolderRefusals,
  chooseHoldingCores,
  connectToGraphOwner,
  coreHostsPublicGraph,
  needsHoldingCores,
  routeShareToGraphOwner,
  shareHolderRefusalsOf,
  type GraphOwnerRoutePorts,
} from '../src/swm/relay-only-share-routes.js';

const GRAPH = '0x1111111111111111111111111111111111111111/relay-only';
const OWNER_1 = '12D3KooWOwnerNodeOne';
const OWNER_2 = '12D3KooWOwnerNodeTwo';
const OWNER_3 = '12D3KooWOwnerNodeThree';

describe('a Core that hosts a public graph', () => {
  it('is a Core whose subscription row records the graph as hosted', () => {
    expect(coreHostsPublicGraph('core', { coreHosted: true })).toBe(true);
  });

  it('is not an Edge, a Core that does not host the graph, or a node without the row', () => {
    expect(coreHostsPublicGraph('edge', { coreHosted: true })).toBe(false);
    expect(coreHostsPublicGraph(undefined, { coreHosted: true })).toBe(false);
    expect(coreHostsPublicGraph('core', { coreHosted: false })).toBe(false);
    expect(coreHostsPublicGraph('core', {})).toBe(false);
    expect(coreHostsPublicGraph('core', undefined)).toBe(false);
  });
});

describe('the route of a share to the graph\'s owner', () => {
  function ports(options: {
    owners?: readonly string[];
    connected?: readonly string[];
    reachable?: readonly string[];
    ownersFail?: boolean;
    failed?: readonly string[];
  } = {}) {
    const connected = new Set(options.connected ?? []);
    const followers: Array<[string, string]> = [];
    const connects: string[] = [];
    const failed = new Set<string>(options.failed ?? []);
    const route: GraphOwnerRoutePorts = {
      ownerPeerIds: async () => {
        if (options.ownersFail) throw new Error('registry unavailable');
        return options.owners ?? [OWNER_1];
      },
      isConnected: (peerId) => connected.has(peerId),
      connect: async (peerId, signal) => {
        connects.push(peerId);
        expect(signal.aborted).toBe(false);
        if (!(options.reachable ?? []).includes(peerId)) throw new Error('no route');
        connected.add(peerId);
        return true;
      },
      mayConnect: (peerId) => !failed.has(peerId),
      failedRecently: (peerId) => failed.has(peerId),
      inConnectOrder: (peerIds) => peerIds,
      connectFailed: (peerId) => { failed.add(peerId); },
      connectSucceeded: (peerId) => { failed.delete(peerId); },
      noteFollower: (contextGraphId, peerId) => { followers.push([contextGraphId, peerId]); },
    };
    return { route, followers, connects, failed };
  }

  /** The route on the real failure memory, over passes `gapMs` apart. */
  function passes(owners: readonly string[], reachable: readonly string[], gapMs: number) {
    let now = 1_000_000;
    const peers = new GraphOwnerPeers(async () => owners, () => now);
    const { route, followers, connects } = ports({ owners, reachable });
    const onRealMemory: GraphOwnerRoutePorts = {
      ...route,
      mayConnect: (peerId) => peers.mayConnect(peerId),
      failedRecently: (peerId) => peers.failedRecently(peerId),
      inConnectOrder: (peerIds) => peers.inConnectOrder(peerIds),
      connectFailed: (peerId) => peers.connectFailed(peerId),
      connectSucceeded: (peerId) => peers.connectSucceeded(peerId),
    };
    return {
      followers,
      connects,
      peers,
      pass: async () => {
        const routed = await routeShareToGraphOwner(onRealMemory, GRAPH);
        now += gapMs;
        return routed;
      },
    };
  }

  it('goes on, in a search for the owner\'s own node, until a peer has shown that it is that', async () => {
    const others = ['reached-1', 'reached-2', 'reached-3'];
    const asked: string[] = [];
    const search = (owners: readonly string[], connected: readonly string[], shown: string) => {
      const { route, connects } = ports({ owners, connected, reachable: [...others, OWNER_1] });
      const isOwnersNode = async (peerId: string) => { asked.push(peerId); return peerId === shown; };
      return connectToGraphOwner({ ...route, isOwnersNode }, GRAPH).then((found) => ({ found, connects }));
    };
    // Connected ones are asked first, and a peer that was reached is not a failed attempt.
    expect(await search([...others, OWNER_1], [OWNER_2, others[2]!], OWNER_1))
      .toEqual({ found: [OWNER_1], connects: ['reached-1', 'reached-2', OWNER_1] });
    expect(asked).toEqual(['reached-3', 'reached-1', 'reached-2', OWNER_1]);
    expect(await search([others[0]!, OWNER_1], [others[0]!, OWNER_1], OWNER_1)).toEqual({ found: [OWNER_1], connects: [] });
    expect(await search(others, [], OWNER_1)).toEqual({ found: [], connects: others });
  });

  it('makes a connected owner a follower without connecting again', async () => {
    const { route, followers, connects } = ports({ owners: [OWNER_1, OWNER_2], connected: [OWNER_2] });

    await expect(routeShareToGraphOwner(route, GRAPH)).resolves.toEqual([OWNER_2]);
    expect(followers).toEqual([[GRAPH, OWNER_2]]);
    expect(connects).toEqual([]);
  });

  it('connects to an owner that is not connected, and makes it a follower', async () => {
    const { route, followers, connects } = ports({ reachable: [OWNER_1] });

    await expect(routeShareToGraphOwner(route, GRAPH)).resolves.toEqual([OWNER_1]);
    expect(connects).toEqual([OWNER_1]);
    expect(followers).toEqual([[GRAPH, OWNER_1]]);
  });

  it('tries the next of the owner\'s peers when one cannot be reached, up to the bound', async () => {
    const second = ports({ owners: [OWNER_1, OWNER_2, OWNER_3], reachable: [OWNER_2] });
    await expect(routeShareToGraphOwner(second.route, GRAPH)).resolves.toEqual([OWNER_2]);
    expect(second.connects).toEqual([OWNER_1, OWNER_2]);

    const none = ports({ owners: [OWNER_1, OWNER_2, OWNER_3], reachable: [OWNER_3] });
    await expect(routeShareToGraphOwner(none.route, GRAPH)).resolves.toEqual([]);
    expect(none.connects).toEqual([OWNER_1, OWNER_2]);
    expect(none.followers).toEqual([]);
    expect([...none.failed]).toEqual([OWNER_1, OWNER_2]);
  });

  it('tries the owner\'s peers in the order it is given them, newest first, so the live one needs no dead one ahead of it', async () => {
    const { route, connects, followers } = ports({ owners: [OWNER_3, OWNER_1, OWNER_2], reachable: [OWNER_3] });
    await expect(routeShareToGraphOwner(route, GRAPH)).resolves.toEqual([OWNER_3]);
    expect(connects).toEqual([OWNER_3]);
    expect(followers).toEqual([[GRAPH, OWNER_3]]);
  });

  it('reaches a live peer listed after any number of dead ones, however far apart the passes are', async () => {
    const dead = ['12D3KooWDeadOne', '12D3KooWDeadTwo', '12D3KooWDeadThree', '12D3KooWDeadFour', '12D3KooWDeadFive'];
    const live = '12D3KooWZLive';
    // Longer than the retry pause, so that every dead peer may be tried again at every pass.
    const { pass, connects } = passes([...dead, live], [live], GRAPH_OWNER_RETRY_AFTER_MS + 1);
    await expect(pass()).resolves.toEqual([]);
    expect(connects).toEqual([dead[0], dead[1]]);
    await expect(pass()).resolves.toEqual([]);
    expect(connects).toEqual(dead.slice(0, 4));
    await expect(pass()).resolves.toEqual([live]);
    expect(connects).toEqual([...dead, live]);
  });

  it('forgets the failure of a peer it then reached', async () => {
    const { pass, peers, connects } = passes([OWNER_1], [OWNER_1], GRAPH_OWNER_RETRY_AFTER_MS + 1);
    peers.connectFailed(OWNER_1);
    expect(peers.failedRecently(OWNER_1)).toBe(true);
    await expect(pass()).resolves.toEqual([]);
    expect(connects).toEqual([]);
    await expect(pass()).resolves.toEqual([OWNER_1]);
    expect(connects).toEqual([OWNER_1]);
    expect(peers.failedRecently(OWNER_1)).toBe(false);
  });

  it('does not try a peer a connection recently failed to, so that the share does not wait for it', async () => {
    const { route, connects, followers } = ports({ owners: [OWNER_1, OWNER_2], reachable: [OWNER_1, OWNER_2], failed: [OWNER_1] });

    await expect(routeShareToGraphOwner(route, GRAPH)).resolves.toEqual([OWNER_2]);
    expect(connects).toEqual([OWNER_2]);
    expect(followers).toEqual([[GRAPH, OWNER_2]]);
  });

  it('counts a peer that does not take shares as not reached', async () => {
    const { route, followers } = ports();
    route.connect = async () => false;

    await expect(routeShareToGraphOwner(route, GRAPH)).resolves.toEqual([]);
    expect(followers).toEqual([]);
  });

  it('gives up on a connection that does not finish within the bound', async () => {
    const { route, followers } = ports();
    route.connect = (_peerId, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
    });

    await expect(routeShareToGraphOwner(route, GRAPH, { timeoutMs: 5 })).resolves.toEqual([]);
    expect(followers).toEqual([]);
  });

  it('gives up on an owner lookup that does not finish within the bound, before any connection', async () => {
    const { route, followers, connects } = ports();
    let lookupSignal: AbortSignal | undefined;
    route.ownerPeerIds = (_contextGraphId, signal) => {
      lookupSignal = signal;
      return new Promise(() => {});
    };

    await expect(routeShareToGraphOwner(route, GRAPH, { timeoutMs: 5 })).resolves.toEqual([]);
    expect(lookupSignal?.aborted).toBe(true);
    expect(connects).toEqual([]);
    expect(followers).toEqual([]);
  });

  it('does nothing for a graph this node owns, or when the owner cannot be looked up', async () => {
    const owned = ports({ owners: [] });
    const failing = ports({ ownersFail: true });

    await expect(routeShareToGraphOwner(owned.route, GRAPH)).resolves.toEqual([]);
    await expect(routeShareToGraphOwner(failing.route, GRAPH)).resolves.toEqual([]);
    expect([...owned.connects, ...failing.connects]).toEqual([]);
    expect([...owned.followers, ...failing.followers]).toEqual([]);
  });
});

describe('the owner peers of a graph', () => {
  it('are looked up once per graph within the window', async () => {
    let now = 0;
    const resolve = vi.fn(async () => [OWNER_1]);
    const owners = new GraphOwnerPeers(resolve, () => now);

    await expect(owners.of(GRAPH)).resolves.toEqual([OWNER_1]);
    await expect(owners.of(GRAPH)).resolves.toEqual([OWNER_1]);
    expect(resolve).toHaveBeenCalledTimes(1);

    now += GRAPH_OWNER_PEERS_TTL_MS;
    await owners.of(GRAPH);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('look an owner that was not found up again only after the pause, whether none was known or the lookup failed', async () => {
    let now = 0;
    const answers: Array<() => readonly string[]> = [
      () => [],
      () => { throw new Error('lookup aborted'); },
      () => [OWNER_1],
    ];
    const resolve = vi.fn(async () => answers.shift()!());
    const owners = new GraphOwnerPeers(resolve, () => now);

    await expect(owners.of(GRAPH)).resolves.toEqual([]);
    now += GRAPH_OWNER_RETRY_AFTER_MS - 1;
    await expect(owners.of(GRAPH)).resolves.toEqual([]);
    expect(resolve).toHaveBeenCalledTimes(1);

    now += 1;
    await expect(owners.of(GRAPH)).resolves.toEqual([]);
    expect(resolve).toHaveBeenCalledTimes(2);
    await expect(owners.of(GRAPH)).resolves.toEqual([]);
    expect(resolve).toHaveBeenCalledTimes(2);

    now += GRAPH_OWNER_RETRY_AFTER_MS;
    await expect(owners.of(GRAPH)).resolves.toEqual([OWNER_1]);
    now += GRAPH_OWNER_RETRY_AFTER_MS;
    await expect(owners.of(GRAPH)).resolves.toEqual([OWNER_1]);
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it('are looked up at once by a caller that asks for it, and the answer is reused', async () => {
    let now = 0;
    const answers: string[][] = [[], [OWNER_1]];
    const resolve = vi.fn(async () => answers.shift()!);
    const owners = new GraphOwnerPeers(resolve, () => now);
    expect(owners.lookedUpLately(GRAPH)).toBe(false);
    await owners.of(GRAPH);
    expect(owners.lookedUpLately(GRAPH)).toBe(true);
    await expect(owners.lookUp(GRAPH)).resolves.toEqual([OWNER_1]);
    await expect(owners.of(GRAPH)).resolves.toEqual([OWNER_1]);
    expect(resolve).toHaveBeenCalledTimes(2);

    now += GRAPH_OWNER_RETRY_AFTER_MS - 1;
    expect(owners.lookedUpLately(GRAPH)).toBe(true);
    now += 1;
    expect(owners.lookedUpLately(GRAPH)).toBe(false);
  });

  it('are looked up without the pause once they are forgotten', async () => {
    const resolve = vi.fn(async (): Promise<string[]> => []);
    const owners = new GraphOwnerPeers(resolve, () => 0);
    await owners.of(GRAPH);
    owners.forget(GRAPH);
    expect(owners.lookedUpLately(GRAPH)).toBe(false);
    await owners.of(GRAPH);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('are looked up without the pause of a look-up that ran when they were forgotten', async () => {
    let answer!: (peerIds: string[]) => void;
    const resolve = vi.fn(() => new Promise<string[]>((done) => { answer = done; }));
    const owners = new GraphOwnerPeers(resolve, () => 0);
    const overtaken = owners.lookUp(GRAPH);
    owners.forget(GRAPH);
    answer([]);
    await expect(overtaken).resolves.toEqual([]);
    expect(owners.lookedUpLately(GRAPH)).toBe(false);

    const next = owners.of(GRAPH);
    answer([OWNER_1]);
    await expect(next).resolves.toEqual([OWNER_1]);
    expect(owners.lookedUpLately(GRAPH)).toBe(true);
  });

  it('are remembered from the first look-up that ends, also while another one runs', async () => {
    const answers: Array<(peerIds: string[]) => void> = [];
    const resolve = vi.fn(() => new Promise<string[]>((done) => { answers.push(done); }));
    const owners = new GraphOwnerPeers(resolve, () => 0);
    const first = owners.of(GRAPH);
    const second = owners.of(GRAPH);
    answers[0]!([OWNER_1]);
    await expect(first).resolves.toEqual([OWNER_1]);
    await expect(owners.of(GRAPH)).resolves.toEqual([OWNER_1]);
    expect(resolve).toHaveBeenCalledTimes(2);

    owners.forget(GRAPH);
    answers[1]!([]);
    await expect(second).resolves.toEqual([]);
    expect(owners.lookedUpLately(GRAPH)).toBe(false);
  });

  it('let a peer a connection failed to be tried again after the pause', () => {
    let now = 0;
    const owners = new GraphOwnerPeers(async () => [OWNER_1], () => now);
    expect(owners.mayConnect(OWNER_1)).toBe(true);
    owners.connectFailed(OWNER_1);
    expect(owners.mayConnect(OWNER_1)).toBe(false);
    expect(owners.mayConnect(OWNER_2)).toBe(true);
    now += GRAPH_OWNER_RETRY_AFTER_MS;
    expect(owners.mayConnect(OWNER_1)).toBe(true);
    for (let index = 0; index <= 256; index += 1) owners.connectFailed(`peer-${index}`);
    expect(owners.mayConnect('peer-0')).toBe(true);
    expect(owners.mayConnect('peer-256')).toBe(false);
  });

  it('are looked up again after the pause once every one of them failed', async () => {
    let now = 1_000;
    const resolve = vi.fn(async () => [OWNER_1, OWNER_2]);
    const peers = new GraphOwnerPeers(resolve, () => now);
    await peers.of(GRAPH);

    peers.connectFailed(OWNER_1);
    now += GRAPH_OWNER_RETRY_AFTER_MS + 1;
    await peers.of(GRAPH);
    expect(resolve, 'a peer that did not fail keeps the answer for its whole lifetime').toHaveBeenCalledTimes(1);

    peers.connectFailed(OWNER_2);
    now += GRAPH_OWNER_RETRY_AFTER_MS - 1;
    await peers.of(GRAPH);
    expect(resolve, 'looked up at most once per pause').toHaveBeenCalledTimes(2);
    now += GRAPH_OWNER_RETRY_AFTER_MS;
    await peers.of(GRAPH);
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it('count as failed lately for longer than the pause before they may be tried again', () => {
    let now = 1_000;
    const peers = new GraphOwnerPeers(async () => [], () => now);
    expect(peers.failedRecently(OWNER_1)).toBe(false);
    peers.connectFailed(OWNER_1);
    now += GRAPH_OWNER_RETRY_AFTER_MS;
    expect(peers.mayConnect(OWNER_1)).toBe(true);
    expect(peers.failedRecently(OWNER_1)).toBe(true);
    now += GRAPH_OWNER_FAILURE_MEMORY_MS - GRAPH_OWNER_RETRY_AFTER_MS;
    expect(peers.failedRecently(OWNER_1)).toBe(false);
  });

  it('go in their order ahead of those a connection failed to, the longest-failed first', () => {
    let now = 1_000;
    const peers = new GraphOwnerPeers(async () => [], () => now);
    peers.connectFailed(OWNER_2);
    now += 1;
    peers.connectFailed(OWNER_1);
    expect(peers.inConnectOrder([OWNER_1, OWNER_2, OWNER_3, 'never-tried'])).toEqual([OWNER_3, 'never-tried', OWNER_2, OWNER_1]);
  });

  it('keep at most 256 graphs and let the oldest go', async () => {
    const resolve = vi.fn(async () => [OWNER_1]);
    const owners = new GraphOwnerPeers(resolve, () => 0);
    for (let index = 0; index <= 256; index += 1) await owners.of(`graph-${index}`);
    expect(resolve).toHaveBeenCalledTimes(257);

    await owners.of('graph-256');
    expect(resolve).toHaveBeenCalledTimes(257);
    await owners.of('graph-0');
    expect(resolve).toHaveBeenCalledTimes(258);
  });
});

describe('the Cores a share goes to when no recipient holds the graph for others', () => {
  const CORE_1 = '12D3KooWCoreOne';
  const CORE_2 = '12D3KooWCoreTwo';
  const EDGE = '12D3KooWEdgeNode';
  const isCore = (peerId: string): boolean => peerId.startsWith('12D3KooWCore');

  it('are needed by an Edge whose public share has no Core among its recipients', () => {
    expect(needsHoldingCores({ authorRole: 'edge', publicShare: true, recipients: [], isCore })).toBe(true);
    expect(needsHoldingCores({ authorRole: undefined, publicShare: true, recipients: [EDGE], isCore })).toBe(true);
  });

  it('are not needed when a recipient is a Core, for a share that is not public, or on a Core', () => {
    expect(needsHoldingCores({ authorRole: 'edge', publicShare: true, recipients: [EDGE, CORE_1], isCore })).toBe(false);
    expect(needsHoldingCores({ authorRole: 'edge', publicShare: false, recipients: [], isCore })).toBe(false);
    expect(needsHoldingCores({ authorRole: 'core', publicShare: true, recipients: [], isCore })).toBe(false);
  });

  it('are the connected Cores that are not recipients already and did not refuse, at most four', () => {
    const candidates = ['12D3KooWCoreF', '12D3KooWCoreB', '12D3KooWCoreE', CORE_1, '12D3KooWCoreA', '12D3KooWCoreB', CORE_2];
    const chosen = chooseHoldingCores({
      contextGraphId: GRAPH,
      candidates,
      exclude: new Set([CORE_1]),
      refused: (peerId) => peerId === '12D3KooWCoreE',
    });
    expect([...chosen].sort()).toEqual(['12D3KooWCoreA', '12D3KooWCoreB', '12D3KooWCoreF', CORE_2].sort());
    expect(SHARE_HOLDER_CORES_MAX).toBe(4);
    const all = chooseHoldingCores({ contextGraphId: GRAPH, candidates, exclude: new Set(), refused: () => false });
    expect(all).toHaveLength(4);
    expect(chooseHoldingCores({ contextGraphId: GRAPH, candidates, exclude: new Set(), refused: () => false, max: 1 })).toEqual([all[0]]);
    expect(chooseHoldingCores({ contextGraphId: GRAPH, candidates: [], exclude: new Set(), refused: () => false })).toEqual([]);
  });

  // Ordered by peer id, the lowest-id Cores of the network took every graph's shares.
  it('are taken in an order fixed per graph, which differs between graphs', () => {
    const cores = Array.from({ length: 12 }, (_unused, index) => `12D3KooWCore${String(index).padStart(2, '0')}`);
    const choose = (contextGraphId: string, candidates: readonly string[]) =>
      chooseHoldingCores({ contextGraphId, candidates, exclude: new Set(), refused: () => false });
    const chosen = choose(GRAPH, cores);
    expect(choose(GRAPH, [...cores].reverse()), 'the order the Cores connected in does not matter').toEqual(chosen);
    const firstChoices = new Set(Array.from({ length: 16 }, (_unused, index) => choose(`${GRAPH}-${index}`, cores)[0]));
    expect(firstChoices.size).toBeGreaterThan(1);
  });

  describe('a Core that refused a share', () => {
    it('is left out for that graph and scope until the pause has passed', () => {
      let now = 0;
      const refusals = new ShareHolderRefusals(() => now);
      refusals.noteRefused(GRAPH, 'reports', CORE_1);
      expect(refusals.refused(GRAPH, 'reports', CORE_1)).toBe(true);
      expect(refusals.refused(GRAPH, 'drafts', CORE_1), 'another named sub-graph has the same scope kind').toBe(true);
      expect(refusals.refused(GRAPH, null, CORE_1), 'the root is another scope').toBe(false);
      expect(refusals.refused('another-graph', 'reports', CORE_1)).toBe(false);
      expect(refusals.refused(GRAPH, 'reports', CORE_2)).toBe(false);
      now += SHARE_HOLDER_REFUSAL_TTL_MS - 1;
      expect(refusals.refused(GRAPH, 'reports', CORE_1)).toBe(true);
      now += 1;
      expect(refusals.refused(GRAPH, 'reports', CORE_1)).toBe(false);
      expect(refusals.size, 'an expired refusal is forgotten').toBe(0);
    });

    it('is remembered for the root apart from the sub-graphs', () => {
      const refusals = new ShareHolderRefusals(() => 0);
      refusals.noteRefused(GRAPH, null, CORE_1);
      expect(refusals.refused(GRAPH, null, CORE_1)).toBe(true);
      expect(refusals.refused(GRAPH, 'reports', CORE_1)).toBe(false);
    });

    it('is one of at most 1,024 refusals, the oldest making room', () => {
      const refusals = new ShareHolderRefusals(() => 0);
      for (let index = 0; index <= 1_024; index += 1) refusals.noteRefused(GRAPH, 'reports', `core-${index}`);
      expect(refusals.size).toBe(1_024);
      expect(refusals.refused(GRAPH, 'reports', 'core-0')).toBe(false);
      expect(refusals.refused(GRAPH, 'reports', 'core-1')).toBe(true);
      expect(refusals.refused(GRAPH, 'reports', 'core-1024')).toBe(true);
    });

    // A receiver refuses an outdated version of an asset as it refuses a graph
    // it does not host. A Core that applied a share of the graph lately hosts
    // it, so one refusal from it must not leave it out of the graph's shares.
    it('is not left out for a refusal when it applied a share of that graph and scope lately', () => {
      let now = 0;
      const refusals = new ShareHolderRefusals(() => now);
      refusals.noteAccepted(GRAPH, 'reports', CORE_1);
      now += SHARE_HOLDER_ACCEPT_TTL_MS - 1;
      refusals.noteRefused(GRAPH, 'drafts', CORE_1);
      expect(refusals.refused(GRAPH, 'reports', CORE_1)).toBe(false);
      expect(refusals.size).toBe(0);
      // The accept is for named sub-graphs: a refusal of a root share still counts.
      refusals.noteRefused(GRAPH, null, CORE_1);
      expect(refusals.refused(GRAPH, null, CORE_1)).toBe(true);
      // Once the accept is that old, a refusal leaves the Core out again.
      now += 1;
      refusals.noteRefused(GRAPH, 'reports', CORE_1);
      expect(refusals.refused(GRAPH, 'reports', CORE_1)).toBe(true);
      expect(refusals.acceptsHeld, 'an expired accept is forgotten').toBe(0);
    });

    it('is taken back once the Core applies a share of that graph and scope, as when two answers arrive out of order', () => {
      const refusals = new ShareHolderRefusals(() => 0);
      refusals.noteRefused(GRAPH, 'reports', CORE_1);
      refusals.noteRefused(GRAPH, 'reports', CORE_2);
      refusals.noteAccepted(GRAPH, 'reports', CORE_1);
      expect(refusals.refused(GRAPH, 'reports', CORE_1)).toBe(false);
      expect(refusals.refused(GRAPH, 'reports', CORE_2)).toBe(true);
      refusals.noteRefused(GRAPH, 'reports', CORE_1);
      expect(refusals.refused(GRAPH, 'reports', CORE_1)).toBe(false);
      expect(SHARE_HOLDER_ACCEPT_TTL_MS).toBe(10 * 60_000);
    });

    it('keeps at most 1,024 accepts, the oldest making room', () => {
      const refusals = new ShareHolderRefusals(() => 0);
      for (let index = 0; index <= 1_024; index += 1) refusals.noteAccepted(GRAPH, 'reports', `core-${index}`);
      expect(refusals.acceptsHeld).toBe(1_024);
      refusals.noteRefused(GRAPH, 'reports', 'core-0');
      refusals.noteRefused(GRAPH, 'reports', 'core-1');
      expect(refusals.refused(GRAPH, 'reports', 'core-0')).toBe(true);
      expect(refusals.refused(GRAPH, 'reports', 'core-1')).toBe(false);
    });

    it('is kept per agent, the same memory every time', () => {
      const agentOne = {};
      const agentTwo = {};
      shareHolderRefusalsOf(agentOne).noteRefused(GRAPH, 'reports', CORE_1);
      expect(shareHolderRefusalsOf(agentOne).refused(GRAPH, 'reports', CORE_1)).toBe(true);
      expect(shareHolderRefusalsOf(agentTwo).refused(GRAPH, 'reports', CORE_1)).toBe(false);
    });
  });
});
