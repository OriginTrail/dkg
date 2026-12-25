/**
 * A member of a private graph whose owner's peer it does not know: an Edge
 * keeps no `agents` phonebook, and only a pull from the owner brings the shares
 * made before the member joined.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { createOperationContext, PROTOCOL_STORAGE_ACK, SYSTEM_CONTEXT_GRAPHS } from '@origintrail-official/dkg-core';
import { DKGAgent } from '../src/index.js';
import { buildAgentProfile } from '../src/profile.js';
import {
  AGENTS_PHONEBOOK_CURATOR_MISS_SUPPRESSION_MS,
  AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS,
  AGENTS_PHONEBOOK_FETCH_FAILURE_COOLDOWN_MS,
  OnDemandAgentsPhonebookFetcher,
  type AgentsPhonebookPeerSyncResult,
} from '../src/sync/on-demand-agents-phonebook.js';
import {
  PRIVATE_GRAPH_OWNER_LOOK_MS,
  PRIVATE_GRAPH_OWNER_MAX_LOOKS,
  PRIVATE_GRAPH_OWNER_MAX_PULLS,
  PrivateGraphOwnerPulls,
} from '../src/sync/private-graph-owner-pull.js';
import { PULL_OWNER_RETRY_MS } from '../src/sync/pull-owner-pacing.js';

const OWNER = '0x64529c023d853371228923b4fda5fb22f929bf51';
const OTHER_OWNER = '0x00000000000000000000000000000000000000a2';
const MEMBER = '0x00000000000000000000000000000000000000b1';
const GRAPH = `${OWNER}/joined-late`;
const SAME_OWNER = `${OWNER}/joined-late-too`;
const OTHER_GRAPH = `${OTHER_OWNER}/elsewhere`;
const OWNER_PEER = '12D3KooWOwnerEdge';
const CORE_A = '12D3KooWCoreAAAAAAAA';
const CORE_B = '12D3KooWCoreBBBBBBBB';

describe('PrivateGraphOwnerPulls', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function setUp() {
    const phonebook = new Map<string, string[]>();
    const wanted = new Set([GRAPH, SAME_OWNER, OTHER_GRAPH]);
    const fetchOwners = vi.fn(async (_wallets: readonly string[]): Promise<void> => {});
    const pull = vi.fn(async (_graph: string): Promise<readonly string[]> => [OWNER_PEER]);
    const pulls = new PrivateGraphOwnerPulls({
      isWanted: (graph) => wanted.has(graph),
      fetchOwners,
      ownerPeers: async (wallet) => phonebook.get(wallet) ?? [],
      pull,
      logInfo: () => {},
    });
    return { phonebook, wanted, fetchOwners, pull, pulls };
  }

  it('looks the owners of all waiting graphs up in one fetch, then pulls each graph once', async () => {
    const h = setUp();
    h.fetchOwners.mockImplementation(async (wallets) => { for (const wallet of wallets) h.phonebook.set(wallet, [OWNER_PEER]); });

    h.pulls.request(GRAPH, OWNER);
    h.pulls.request(SAME_OWNER, OWNER.toUpperCase().replace('0X', '0x'));
    h.pulls.request(OTHER_GRAPH, OTHER_OWNER);
    h.pulls.request(GRAPH, OWNER);
    await h.pulls.whenIdle();

    expect(h.fetchOwners.mock.calls).toEqual([[[OWNER, OTHER_OWNER]]]);
    expect(h.pull.mock.calls.map(([graph]) => graph)).toEqual([GRAPH, SAME_OWNER, OTHER_GRAPH]);
    await vi.advanceTimersByTimeAsync(10 * PRIVATE_GRAPH_OWNER_LOOK_MS);
    expect(h.fetchOwners).toHaveBeenCalledTimes(1);
    expect(h.pull).toHaveBeenCalledTimes(3);
  });

  it('pulls nothing while no peer of the owner is known, looks again after the pause, and pulls then', async () => {
    const h = setUp();
    h.pulls.request(GRAPH, OWNER);
    await h.pulls.whenIdle();
    expect(h.fetchOwners).toHaveBeenCalledTimes(1);
    expect(h.pull).not.toHaveBeenCalled();

    h.phonebook.set(OWNER, [OWNER_PEER]);
    await vi.advanceTimersByTimeAsync(PRIVATE_GRAPH_OWNER_LOOK_MS - 1);
    expect(h.pull).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.pull.mock.calls).toEqual([[GRAPH]]);
  });

  it('asks at once for a graph that arrives while another one is looked up', async () => {
    const h = setUp();
    h.fetchOwners.mockImplementationOnce(async () => { h.pulls.request(OTHER_GRAPH, OTHER_OWNER); });
    h.pulls.request(GRAPH, OWNER);
    await h.pulls.whenIdle();
    expect(h.fetchOwners.mock.calls).toEqual([[[OWNER]], [[OWNER, OTHER_OWNER]]]);
  });

  it('leaves an owner that is known but does not answer to sync on connect after a few pulls', async () => {
    const h = setUp();
    h.phonebook.set(OWNER, [OWNER_PEER]);
    // Another member answered; only the owner's answer ends the wait.
    h.pull.mockResolvedValue([CORE_A]);
    h.pulls.request(GRAPH, OWNER);
    await h.pulls.whenIdle();
    await vi.advanceTimersByTimeAsync(20 * PRIVATE_GRAPH_OWNER_LOOK_MS);
    expect(h.pull).toHaveBeenCalledTimes(PRIVATE_GRAPH_OWNER_MAX_PULLS);
  });

  it('stops for a graph the node no longer follows, and after its last look', async () => {
    const h = setUp();
    h.pulls.request(GRAPH, OWNER);
    h.pulls.request(OTHER_GRAPH, OTHER_OWNER);
    await h.pulls.whenIdle();
    h.wanted.delete(GRAPH);
    await vi.advanceTimersByTimeAsync(PRIVATE_GRAPH_OWNER_LOOK_MS);
    expect(h.fetchOwners.mock.lastCall).toEqual([[OTHER_OWNER]]);

    await vi.advanceTimersByTimeAsync((PRIVATE_GRAPH_OWNER_MAX_LOOKS + 5) * PRIVATE_GRAPH_OWNER_LOOK_MS);
    expect(h.fetchOwners).toHaveBeenCalledTimes(PRIVATE_GRAPH_OWNER_MAX_LOOKS);
    expect(h.pull).not.toHaveBeenCalled();
  });
});

describe('phonebook fetches for the owner of a private graph', () => {
  function setUp(answer: () => AgentsPhonebookPeerSyncResult) {
    let now = 10_000_000;
    const phonebook = new Set<string>();
    const asked: string[] = [];
    const fetcher = new OnDemandAgentsPhonebookFetcher({
      isEnabled: () => true,
      remoteCuratorWallet: () => null,
      isActiveSubscription: () => true,
      phonebookHasWallet: async (wallet) => phonebook.has(wallet),
      recipientKeyKnown: async () => false,
      readAccessPolicy: async () => 'not-public',
      listConnectedPeers: () => [{ peerId: CORE_A, core: true }, { peerId: CORE_B, core: true }],
      preparePeer: async () => true,
      syncAgentsFromPeer: async (peerId) => { asked.push(peerId); return answer(); },
      onCuratorsResolved: () => {},
      logInfo: () => {},
      logDebug: () => {},
    }, { now: () => now });
    /** Ask every half minute for `ms`, as a waiting graph does; the fetches it took. */
    const askFor = async (ms: number, need: 'pull' | 'peer' = 'pull') => {
      const before = asked.length;
      for (const end = now + ms; now < end;) {
        now += PRIVATE_GRAPH_OWNER_LOOK_MS;
        await fetcher.ensureWallets([OWNER], undefined, need);
      }
      return asked.length - before;
    };
    return { fetcher, phonebook, asked, askFor };
  }
  const wholeBook = (): AgentsPhonebookPeerSyncResult => ({ fetchedTriples: 75_000, insertedTriples: 0, complete: true });

  it('asks another Core after two minutes, twice, then after the ordinary pause, then after hours', async () => {
    const h = setUp(wholeBook);
    await h.fetcher.ensureWallets([OWNER], undefined, 'pull');
    expect(h.asked).toEqual([CORE_A]);
    expect(await h.askFor(PULL_OWNER_RETRY_MS - PRIVATE_GRAPH_OWNER_LOOK_MS)).toBe(0);
    expect(await h.askFor(PRIVATE_GRAPH_OWNER_LOOK_MS)).toBe(1);
    expect(await h.askFor(PULL_OWNER_RETRY_MS)).toBe(1);
    expect(h.asked).toEqual([CORE_A, CORE_B, CORE_A]);

    expect(await h.askFor(AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS - PRIVATE_GRAPH_OWNER_LOOK_MS)).toBe(0);
    expect(await h.askFor(PRIVATE_GRAPH_OWNER_LOOK_MS)).toBe(1);
    expect(await h.askFor(AGENTS_PHONEBOOK_CURATOR_MISS_SUPPRESSION_MS - PRIVATE_GRAPH_OWNER_LOOK_MS)).toBe(0);
    expect(await h.askFor(PRIVATE_GRAPH_OWNER_LOOK_MS)).toBe(1);
  });

  it('keeps the ordinary pause after a Core that answered only in part', async () => {
    const h = setUp(() => ({ fetchedTriples: 900, insertedTriples: 0, complete: false }));
    await h.fetcher.ensureWallets([OWNER], undefined, 'pull');
    const first = h.asked.length;
    expect(first).toBeGreaterThan(0);
    expect(await h.askFor(AGENTS_PHONEBOOK_FETCH_FAILURE_COOLDOWN_MS - PRIVATE_GRAPH_OWNER_LOOK_MS)).toBe(0);
    expect(await h.askFor(PRIVATE_GRAPH_OWNER_LOOK_MS)).toBe(first);
  });

  it('does not wait out the pause a fetch for something else started, and leaves that pause to the others', async () => {
    const h = setUp(wholeBook);
    await h.fetcher.ensureWallets([OTHER_OWNER], undefined, 'key');
    expect(await h.askFor(10 * 60_000, 'peer')).toBe(0);
    expect(await h.askFor(PRIVATE_GRAPH_OWNER_LOOK_MS)).toBe(1);
  });
});

describe('an Edge approved for a private graph', () => {
  const agents: DKGAgent[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(agents.splice(0).map(async (agent) => {
      await agent.stop().catch(() => {});
      await agent.store.close().catch(() => {});
    }));
  });

  async function createMember(nodeRole: 'edge' | 'core') {
    const agent = await DKGAgent.create({
      name: `LateMember-${nodeRole}`,
      nodeRole,
      listenHost: '127.0.0.1',
      chainAdapter: new MockChainAdapter(),
      rfc64CatalogActivation: { enabled: false },
    });
    agents.push(agent);
    // Only the network and the graph's own state are replaced. The phonebook,
    // its fetcher and planning are the agent's.
    const internals = agent as unknown as Record<string, any>;
    const connection = { remotePeer: { toString: () => CORE_A } };
    internals.node = {
      peerId: '12D3KooWLateMember',
      isStarted: true,
      libp2p: { getConnections: () => [connection], getPeers: () => [connection.remotePeer] },
      stop: async () => {},
    };
    internals.started = true;
    internals.peerCapabilityRegistry.observe(CORE_A, { source: 'peer-update', protocols: [PROTOCOL_STORAGE_ACK] });
    internals.ensurePeerAdmittedForRecovery = async () => true;
    internals.waitForSyncProtocol = async () => true;
    internals.localAgents.clear();
    internals.localAgents.set(MEMBER, {});
    internals.resolveRfc64CatalogReceiverAuthorityV1 = () => ({ legacySyncAllowed: true });
    internals.canUseSharedMemoryForContextGraph = async () => true;
    internals.isPrivateContextGraph = async () => true;
    internals.refreshMetaFromCurator = async () => false;
    for (const graph of [GRAPH, SAME_OWNER]) internals.subscribedContextGraphs.set(graph, { subscribed: true });

    const fetches = vi.spyOn(agent, 'syncFromPeerDetailed').mockImplementation(async (_peer, graphs) => {
      expect(graphs).toEqual([SYSTEM_CONTEXT_GRAPHS.AGENTS]);
      const { quads } = buildAgentProfile({
        peerId: OWNER_PEER, name: 'owner', skills: [], nodeRole: 'edge', agentAddress: OWNER, lastSeen: new Date().toISOString(),
      });
      await agent.store.insert(quads);
      return { fetchedDataTriples: quads.length, fetchedMetaTriples: 0, insertedTriples: quads.length, complete: true } as never;
    });
    const plan = async (peerId: string, graphs: string[]) => (
      await agent.planSharedMemorySyncContextGraphs(peerId, graphs, createOperationContext('sync'))
    ).targets.map(({ contextGraphId }) => contextGraphId);
    /** What each catch-up may read, and from whom. */
    const pulled: Array<{ graph: string; fromOwner: string[]; fromCore: string[] }> = [];
    vi.spyOn(agent, 'syncContextGraphFromConnectedPeers').mockImplementation(async (graph, options) => {
      expect(options).toEqual({ includeSharedMemory: true });
      pulled.push({ graph, fromOwner: await plan(OWNER_PEER, [graph]), fromCore: await plan(CORE_A, [graph]) });
      return { cleanSharedMemoryPeerIds: [OWNER_PEER] } as never;
    });
    return { agent, internals, fetches, plan, pulled };
  }

  it('fetches the empty phonebook once and then pulls its graphs from their owner, and from nobody else', async () => {
    const h = await createMember('edge');

    expect(await h.plan(OWNER_PEER, [GRAPH, SAME_OWNER])).toEqual([]);

    await vi.waitFor(() => expect(h.pulled).toHaveLength(2), { timeout: 5_000 });
    expect(h.fetches).toHaveBeenCalledTimes(1);
    expect(h.pulled).toEqual([
      { graph: GRAPH, fromOwner: [GRAPH], fromCore: [] },
      { graph: SAME_OWNER, fromOwner: [SAME_OWNER], fromCore: [] },
    ]);
  });

  it('asks for nothing when the graph is not open to this node', async () => {
    const h = await createMember('edge');
    const request = vi.spyOn(h.agent, 'requestPrivateGraphOwnerPull');
    h.internals.canUseSharedMemoryForContextGraph = async () => false;
    expect(await h.plan(OWNER_PEER, [GRAPH])).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  it('changes nothing on a Core, which keeps the phonebook itself', async () => {
    const h = await createMember('core');
    const request = vi.spyOn(h.agent, 'requestPrivateGraphOwnerPull');
    expect(await h.plan(OWNER_PEER, [GRAPH])).toEqual([]);
    expect(request).toHaveBeenCalledTimes(1);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(h.fetches).not.toHaveBeenCalled();
    expect(h.pulled).toEqual([]);
  });
});
