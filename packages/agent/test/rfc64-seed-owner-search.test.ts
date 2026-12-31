// SPDX-License-Identifier: Apache-2.0

/**
 * A subscribe to a public graph that is not registered on chain finds the
 * graph's owner by itself (`rfc64-seed-owner-search.ts`).
 *
 * The node needs the settings the owner signed. It asked only the peers it was
 * connected to, so a subscribe was refused for as long as the owner's node was
 * not among them, although the agent registry listed that node.
 *
 * Real here: the admission read of the subscribe, the signed settings, the
 * selection of the peers to ask, the agent registry's rows and queries, the
 * owner search, and the memory of failed connections. Stand-ins: the chain's
 * answer that the name is not registered, each peer's answer, the dials, the
 * fetch of the agent phonebook, and the acceptance of stored settings, which
 * is apart from their storage.
 */
import { PeerResolver, StubNetworkStateRegistry, type ContextGraphIdV1, type EvmAddressV1, type Network, type NetworkIdV1 } from '@origintrail-official/dkg-core';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { storeAgentProfileQuads } from '../src/agent-profile-updates.js';
import type { DKGAgent } from '../src/dkg-agent.js';
import { PublishMethods } from '../src/dkg-agent-publish.js';
import { QueryMethods } from '../src/dkg-agent-query.js';
import { Rfc64SeedFetchMethods } from '../src/dkg-agent-rfc64-seed-fetch.js';
import { DiscoveryClient } from '../src/discovery.js';
import { buildAgentProfile } from '../src/profile.js';
import { mintRfc64UnregisteredReplicaAuthoritySeedV1 } from '../src/rfc64/unregistered-replica-authority-v1.js';
import { OWNER_SEARCH_CONNECT_TIMEOUT_MS, OWNER_SEARCH_PHONEBOOK_WAIT_MS } from '../src/rfc64-seed-owner-search.js';

const NO_SETTINGS = 'no settings signed by the owner are stored here';
// The stand-in for the acceptance fails with this error, not with the class the real one keeps to itself.
vi.mock('../src/dkg-agent-rfc64-catalog.js', async (original) => ({
  ...await original<typeof import('../src/dkg-agent-rfc64-catalog.js')>(),
  isRfc64UnregisteredOwnerUnresolvedErrorV1: (error: unknown) => error instanceof Error && error.message === NO_SETTINGS,
}));

const NETWORK_ID = 'otp:20430' as NetworkIdV1;
const OWNER_WALLET = new ethers.Wallet(`0x${'73'.repeat(32)}`);
const OWNER = OWNER_WALLET.address.toLowerCase() as EvmAddressV1;
const GRAPH = `${OWNER}/open-notes` as ContextGraphIdV1;
const SELF = '12D3KooWSelf';
const CORES = ['12D3KooWCore1', '12D3KooWCore2'];
const OWNER_NODE = '12D3KooWOwner';
const SECOND_OWNER_NODE = '12D3KooWOwnerTwo';
const THIRD_OWNER_NODE = '12D3KooWOwnerThree';

const mintSeed = () => mintRfc64UnregisteredReplicaAuthoritySeedV1({
  networkId: NETWORK_ID, contextGraphId: GRAPH, ownerAddress: OWNER,
  accessPolicy: 0, publishPolicy: 1, publishAuthorityAccountId: '0', memberAddresses: [], rosterVersion: '0',
  signer: { issuer: OWNER, signDigest: (digest) => OWNER_WALLET.signMessage(digest) },
});

/** A node's entry in the agent registry under the owner's wallet, `minutesAgo` old. */
function ownerEntry(peerId: string, minutesAgo = 1): Quad[] {
  const lastSeen = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return buildAgentProfile({ peerId, name: peerId, skills: [], agentAddress: OWNER_WALLET.address, lastSeen }).quads;
}

const stores: OxigraphStore[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(stores.splice(0).map((store) => store.close()));
});

interface NodeOptions {
  readonly connected?: readonly string[];
  /** The entries of the agent registry this node holds. */
  readonly registry?: readonly Quad[][];
  /** The peers that hold the owner's signed settings. */
  readonly holders?: readonly string[];
  /** Peers a dial to never ends. */
  readonly offline?: readonly string[];
  /** How long a dial to a peer takes, and whether it then fails. */
  readonly dials?: Readonly<Record<string, { readonly ms: number; readonly fails?: boolean }>>;
  /** How a dial goes, in the place of `dials`; it resolves when the peer is connected. */
  readonly connect?: (peerId: string, signal?: AbortSignal) => Promise<unknown>;
  /** Wallets of this node. */
  readonly ownWallets?: readonly string[];
  /** How long a peer takes to answer when it is asked for the settings. */
  readonly answers?: Readonly<Record<string, number>>;
  /** Stored settings are not accepted. */
  readonly refusesSettings?: true;
  /** What the fetch of the agent phonebook does; `list` takes only entries of a wallet that was asked for. */
  readonly phonebook?: (list: (entry: Quad[]) => Promise<void>) => Promise<unknown>;
}

async function subscribingNode(options: NodeOptions = {}) {
  const seed = await mintSeed();
  const store = new OxigraphStore();
  stores.push(store);
  const list = async (entry: Quad[]): Promise<void> => {
    await storeAgentProfileQuads(store, entry, async (quads) => {
      await store.insert(quads);
      return quads;
    });
  };
  for (const entry of options.registry ?? []) await list(entry);
  const connections = [...options.connected ?? CORES].map((peerId) => ({ toString: () => peerId }));
  const dialled: string[] = [];
  const asked: string[] = [];
  const stored = new Map<string, Uint8Array>();
  const accepted = new Set<string>();
  const phonebookFetch = vi.fn(async (wallets: readonly string[]) => {
    await options.phonebook?.(async (entry) => {
      const wallet = entry.find((quad) => quad.predicate.endsWith('agentAddress'))!.object.replaceAll('"', '');
      if (wallets.some((wanted) => wanted.toLowerCase() === wallet.toLowerCase())) await list(entry);
    });
    return new Set<string>();
  });
  const agent = Object.assign(Object.create(Rfc64SeedFetchMethods.prototype), {
    store, peerId: SELF, defaultAgentAddress: undefined,
    discovery: new DiscoveryClient(new DKGQueryEngine(store)),
    log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    config: { rfc64CatalogDeploymentProfile: { networkId: NETWORK_ID } },
    node: {
      libp2p: {
        peerId: { toString: () => SELF },
        getPeers: () => connections,
        getConnections: () => connections.map((remotePeer) => ({ remotePeer })),
      },
    },
    peerCapabilityRegistry: { supportsCore: (peerId: string) => CORES.includes(peerId) },
    localContextGraphProvenance: { hasLocalCreate: () => false },
    subscribedContextGraphs: new Map(),
    graphOwnerConnectionPortsV1: PublishMethods.prototype.graphOwnerConnectionPortsV1,
    ensureAgentsInOnDemandPhonebook: phonebookFetch,
    hasLocalAgent: (wallet: string) => options.ownWallets?.includes(wallet) === true,
    ensurePeerConnected: async (peerId: string, { signal }: { signal?: AbortSignal } = {}) => {
      dialled.push(peerId);
      if (options.offline?.includes(peerId) === true) await new Promise(() => undefined);
      await options.connect?.(peerId, signal);
      const dial = options.dials?.[peerId];
      if (dial !== undefined) await new Promise((resolve) => { setTimeout(resolve, dial.ms); });
      if (dial?.fails === true) throw new Error('no address answers');
      connections.push({ toString: () => peerId });
    },
    readRfc64UnregisteredAuthoritySeedV1: async ({ contextGraphId }: { contextGraphId: string }) => stored.get(contextGraphId) ?? null,
    persistVerifiedRfc64UnregisteredAuthoritySeedV1: async (input: { contextGraphId: string; canonicalEnvelopeBytes: Uint8Array }) => {
      stored.set(input.contextGraphId, input.canonicalEnvelopeBytes);
    },
    hasAcceptedRfc64PublicUnregisteredAuthorityV1: (contextGraphId: string) => accepted.has(contextGraphId),
    resolveRegisteredContextGraphAuthority: async (contextGraphId: string) => accepted.has(contextGraphId)
      ? { kind: 'unregistered', unregisteredEvidence: 'accepted-rfc64-finalized-absence' }
      : { kind: 'unavailable', reason: 'finalized-name-absence-unaccepted', detailCode: 'no-accepted-authority' },
    reconcileRfc64CatalogAccessAuthorityV1: async (contextGraphId: string) => {
      if (!stored.has(contextGraphId)) throw new Error(NO_SETTINGS);
      if (options.refusesSettings === true) throw new Error('the stored settings are not accepted');
      accepted.add(contextGraphId);
    },
    resolveRfc64PrivateReadRosterV1: () => undefined,
  });
  Object.defineProperty(agent, 'rfc64PublicCatalogServiceV1', {
    value: {
      fetchUnregisteredAuthorityFromPeers: async ({ peerIds, contextGraphId }: { peerIds: readonly string[]; contextGraphId: string }) => {
        asked.push(...peerIds);
        const answerMs = Math.max(0, ...peerIds.map((peerId) => options.answers?.[peerId] ?? 0));
        if (answerMs > 0) await new Promise((resolve) => { setTimeout(resolve, answerMs); });
        const holder = contextGraphId === GRAPH ? peerIds.find((peerId) => options.holders?.includes(peerId)) : undefined;
        return holder === undefined ? null
          : { remotePeerId: holder, seed: { canonicalBytes: seed.canonicalEnvelopeBytes, policyDigest: seed.policyDigest } };
      },
    },
  });
  const admission = (contextGraphId: string, connectToOwner?: true) => (
    QueryMethods.prototype.resolveContextGraphSubscriptionBootstrapAuthority.call(
      agent as DKGAgent, contextGraphId, { allowSubscriptionFallback: false, connectToOwner },
    )
  );
  return {
    dialled, asked, stored, phonebookFetch, seed, log: agent.log,
    /** The admission of POST /api/context-graph/subscribe. */
    subscribe: (contextGraphId: string = GRAPH) => admission(contextGraphId, true),
    /** The same admission read by a caller nobody waits for. */
    backgroundRead: () => admission(GRAPH),
  };
}

/** Fake time that also ends a connection's own limit: an `AbortSignal.timeout`, which fake time does not reach. */
function useFakeTime(): void {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const limit = new AbortController();
    setTimeout(() => limit.abort(new DOMException('timed out', 'TimeoutError')), ms);
    return limit.signal;
  });
}

describe('subscribing to a public graph that is not registered on chain', () => {
  it('finds and connects to the owner\'s node when no connected peer has the owner\'s settings', async () => {
    const node = await subscribingNode({ registry: [ownerEntry(OWNER_NODE)], holders: [OWNER_NODE] });

    await expect(node.subscribe()).resolves.toMatchObject({ outcome: 'allowed', source: 'rfc64-public' });
    expect(node.asked).toEqual([...CORES, OWNER_NODE]);
    expect(node.dialled).toEqual([OWNER_NODE]);
    expect(node.stored.get(GRAPH)).toEqual(node.seed.canonicalEnvelopeBytes);
    expect(node.phonebookFetch).not.toHaveBeenCalled();
  });

  it('still refuses the subscribe when the settings from the owner\'s node are stored but not accepted', async () => {
    const node = await subscribingNode({ registry: [ownerEntry(OWNER_NODE)], holders: [OWNER_NODE], refusesSettings: true });

    const answer = await node.subscribe();
    expect(node.stored.get(GRAPH)).toEqual(node.seed.canonicalEnvelopeBytes);
    expect(answer).toMatchObject({ outcome: 'unavailable', reason: 'finalized-name-absence-unaccepted' });
    expect(answer).not.toHaveProperty('ownerSearch');
  });

  it('finds the owner\'s node when this node is connected to nobody', async () => {
    const node = await subscribingNode({ connected: [], registry: [ownerEntry(OWNER_NODE)], holders: [OWNER_NODE] });

    await expect(node.subscribe()).resolves.toMatchObject({ outcome: 'allowed', source: 'rfc64-public' });
    expect(node.dialled).toEqual([OWNER_NODE]);
    expect(node.asked).toEqual([OWNER_NODE]);
    expect(node.stored.get(GRAPH)).toEqual(node.seed.canonicalEnvelopeBytes);
  });

  it('dials nobody when a connected peer has the settings', async () => {
    const node = await subscribingNode({ registry: [ownerEntry(OWNER_NODE)], holders: [CORES[1]!, OWNER_NODE] });

    await expect(node.subscribe()).resolves.toMatchObject({ outcome: 'allowed' });
    expect(node.dialled).toEqual([]);
  });

  it('dials nobody for a read that no local user waits for', async () => {
    const node = await subscribingNode({ registry: [ownerEntry(OWNER_NODE)], holders: [OWNER_NODE] });

    const answer = await node.backgroundRead();
    expect(answer).toMatchObject({ outcome: 'unavailable', reason: 'finalized-name-absence-unaccepted' });
    expect(answer).not.toHaveProperty('ownerSearch');
    expect(node.asked).toEqual(CORES);
    expect(node.dialled).toEqual([]);
    expect(node.phonebookFetch).not.toHaveBeenCalled();
  });

  it('asks the second node of the owner when the first one does not have the settings', async () => {
    const node = await subscribingNode({
      registry: [ownerEntry(OWNER_NODE, 1), ownerEntry(SECOND_OWNER_NODE, 60), ownerEntry(THIRD_OWNER_NODE, 120)],
      holders: [SECOND_OWNER_NODE],
    });

    await expect(node.subscribe()).resolves.toMatchObject({ outcome: 'allowed' });
    expect(node.dialled).toEqual([OWNER_NODE, SECOND_OWNER_NODE]);
  });

  it('goes on to a third node of the owner when the two connected ones were asked already', async () => {
    const node = await subscribingNode({
      connected: [OWNER_NODE, SECOND_OWNER_NODE],
      registry: [ownerEntry(OWNER_NODE, 1), ownerEntry(SECOND_OWNER_NODE, 60), ownerEntry(THIRD_OWNER_NODE, 120)],
      holders: [THIRD_OWNER_NODE],
    });

    await expect(node.subscribe()).resolves.toMatchObject({ outcome: 'allowed', source: 'rfc64-public' });
    expect(node.dialled).toEqual([THIRD_OWNER_NODE]);
    expect([...node.asked].sort()).toEqual([OWNER_NODE, SECOND_OWNER_NODE, THIRD_OWNER_NODE].sort());
  });

  it('finds another node of the owner in the phonebook of a Core when the connected one has no settings', async () => {
    const node = await subscribingNode({
      connected: [CORES[0]!, OWNER_NODE],
      registry: [ownerEntry(OWNER_NODE)],
      holders: [SECOND_OWNER_NODE],
      phonebook: (list) => list(ownerEntry(SECOND_OWNER_NODE)),
    });

    await expect(node.subscribe()).resolves.toMatchObject({ outcome: 'allowed', source: 'rfc64-public' });
    expect(node.phonebookFetch.mock.calls).toEqual([[[OWNER], undefined, 'peer', true]]);
    expect(node.dialled).toEqual([SECOND_OWNER_NODE]);
  });

  it('says that the owner\'s node gave no settings when every listed one was asked already', async () => {
    const node = await subscribingNode({ connected: [OWNER_NODE], registry: [ownerEntry(OWNER_NODE)] });

    await expect(node.subscribe()).resolves.toMatchObject({ outcome: 'unavailable', ownerSearch: 'owner-node-without-settings' });
    expect(node.asked).toEqual([OWNER_NODE]);
    expect(node.dialled).toEqual([]);
  });

  it('still tries the second owner node after a first one that is gone and that nobody knows any more', async () => {
    useFakeTime();
    const address = (peerId: string) => `/dns4/${peerId}/tcp/9090`;
    const network: Partial<Network> & { connectPeer(peerId: string): Promise<void> } = {
      getConnections: () => [],
      addKnownAddresses: async () => undefined,
      // The kept address of either node is there at once. A fresh look-up waits for a node that does not answer.
      findPeer: (peerId, opts) => opts?.useCache === false ? new Promise(() => undefined) : Promise.resolve([address(peerId)]),
      connectPeer: async (peerId) => { if (peerId === OWNER_NODE) throw new Error('connection refused'); },
    };
    const resolver = new PeerResolver({
      network: network as Network, registry: new StubNetworkStateRegistry(), agentDirectory: { findRelayForPeer: async () => null },
    });
    const node = await subscribingNode({
      registry: [ownerEntry(OWNER_NODE, 1), ownerEntry(SECOND_OWNER_NODE, 60)],
      holders: [SECOND_OWNER_NODE],
      connect: (peerId, signal) => resolver.connect(peerId, { signal }),
    });

    const answer = node.subscribe();
    await vi.waitFor(() => expect(node.dialled).toEqual([OWNER_NODE]), { timeout: 5_000 });
    await vi.advanceTimersByTimeAsync(OWNER_SEARCH_CONNECT_TIMEOUT_MS);
    await expect(answer).resolves.toMatchObject({ outcome: 'allowed', source: 'rfc64-public' });
    expect(node.dialled).toEqual([OWNER_NODE, SECOND_OWNER_NODE]);
  });

  it('starts the next call with the node that a slow first one left no time for', async () => {
    useFakeTime();
    const node = await subscribingNode({
      registry: [ownerEntry(OWNER_NODE, 1), ownerEntry(SECOND_OWNER_NODE, 60)],
      holders: [SECOND_OWNER_NODE],
      dials: { [OWNER_NODE]: { ms: 6_500, fails: true }, [SECOND_OWNER_NODE]: { ms: 6_000 } },
    });

    const first = node.subscribe();
    await vi.waitFor(() => expect(node.dialled).toEqual([OWNER_NODE]), { timeout: 5_000 });
    await vi.advanceTimersByTimeAsync(OWNER_SEARCH_CONNECT_TIMEOUT_MS);
    await expect(first).resolves.toMatchObject({ outcome: 'unavailable', ownerSearch: 'owner-node-unreachable' });
    // 3.5 of the 10 seconds were left: the second node was not tried, so it does not count as failed.
    expect(node.dialled).toEqual([OWNER_NODE]);

    const second = node.subscribe();
    await vi.waitFor(() => expect(node.dialled).toEqual([OWNER_NODE, SECOND_OWNER_NODE]), { timeout: 5_000 });
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(second).resolves.toMatchObject({ outcome: 'allowed', source: 'rfc64-public' });
  });

  it('gives the second node its time to connect when the first one takes long to answer', async () => {
    useFakeTime();
    const node = await subscribingNode({
      registry: [ownerEntry(OWNER_NODE, 1), ownerEntry(SECOND_OWNER_NODE, 60)],
      holders: [SECOND_OWNER_NODE],
      dials: { [OWNER_NODE]: { ms: 1_000 }, [SECOND_OWNER_NODE]: { ms: 6_000 } },
      answers: { [OWNER_NODE]: 4_000 },
    });

    const subscribe = node.subscribe();
    await vi.waitFor(() => expect(node.dialled).toEqual([OWNER_NODE]), { timeout: 5_000 });
    await vi.advanceTimersByTimeAsync(12_000);
    await expect(subscribe).resolves.toMatchObject({ outcome: 'allowed', source: 'rfc64-public' });
    expect(node.dialled).toEqual([OWNER_NODE, SECOND_OWNER_NODE]);
  });

  it('goes on to a third node of the owner when two could not be reached', async () => {
    const node = await subscribingNode({
      registry: [ownerEntry(OWNER_NODE, 1), ownerEntry(SECOND_OWNER_NODE, 60), ownerEntry(THIRD_OWNER_NODE, 120)],
      holders: [THIRD_OWNER_NODE],
      dials: { [OWNER_NODE]: { ms: 1, fails: true }, [SECOND_OWNER_NODE]: { ms: 1, fails: true } },
    });

    await expect(node.subscribe()).resolves.toMatchObject({ outcome: 'unavailable', ownerSearch: 'owner-node-unreachable' });
    await expect(node.subscribe()).resolves.toMatchObject({ outcome: 'allowed' });
    expect(node.dialled).toEqual([OWNER_NODE, SECOND_OWNER_NODE, THIRD_OWNER_NODE]);
  });

  it('looks in the phonebook of a Core for another node of its own wallet, and says so when there is none', async () => {
    const alone = await subscribingNode({ ownWallets: [OWNER], registry: [ownerEntry(SELF)] });
    await expect(alone.subscribe()).resolves.toMatchObject({ outcome: 'unavailable', ownerSearch: 'owner-is-this-node' });
    expect(alone.phonebookFetch).toHaveBeenCalledOnce();
    expect(alone.dialled).toEqual([]);

    const two = await subscribingNode({
      ownWallets: [OWNER], registry: [ownerEntry(SELF)], holders: [OWNER_NODE], phonebook: (list) => list(ownerEntry(OWNER_NODE)),
    });
    await expect(two.subscribe()).resolves.toMatchObject({ outcome: 'allowed' });
    expect(two.dialled).toEqual([OWNER_NODE]);
  });

  it('keeps the name of a graph it found no settings for out of the log', async () => {
    const node = await subscribingNode({ registry: [ownerEntry(OWNER_NODE)] });

    await node.subscribe();
    const lines = (level: 'info' | 'warn' | 'debug') => node.log[level].mock.calls.map((call: unknown[]) => String(call[1]));
    expect([...lines('info'), ...lines('warn')].filter((line) => line.includes(GRAPH))).toEqual([]);
    expect(lines('debug')).toContainEqual(expect.stringContaining('(owner-node-without-settings)'));
  });

  it('dials two nodes at most in a call, and none again for more names under the same wallet', async () => {
    const node = await subscribingNode({
      registry: [ownerEntry(OWNER_NODE, 1), ownerEntry(SECOND_OWNER_NODE, 60), ownerEntry(THIRD_OWNER_NODE, 120)],
    });

    const dialled: number[] = [];
    for (const name of ['made-up-1', 'made-up-2', 'made-up-3']) {
      await expect(node.subscribe(`${OWNER}/${name}`)).resolves.toMatchObject({
        outcome: 'unavailable', reason: 'finalized-name-absence-unaccepted', ownerSearch: 'owner-node-without-settings',
      });
      dialled.push(node.dialled.length);
    }
    expect(dialled).toEqual([2, 3, 3]);
    expect(node.dialled).toEqual([OWNER_NODE, SECOND_OWNER_NODE, THIRD_OWNER_NODE]);
  });

  it('dials nobody for a made-up wallet and says that the owner\'s node is not known', async () => {
    const node = await subscribingNode({ registry: [ownerEntry(OWNER_NODE)] });
    const madeUp = `${new ethers.Wallet(`0x${'74'.repeat(32)}`).address.toLowerCase()}/notes`;

    await expect(node.subscribe(madeUp)).resolves.toMatchObject({ outcome: 'unavailable', ownerSearch: 'owner-node-unknown' });
    expect(node.phonebookFetch).toHaveBeenCalledOnce();
    expect(node.dialled).toEqual([]);
  });

  it('finds the owner in the phonebook of a Core when this node keeps none', async () => {
    const node = await subscribingNode({ holders: [OWNER_NODE], phonebook: (list) => list(ownerEntry(OWNER_NODE)) });

    await expect(node.subscribe()).resolves.toMatchObject({ outcome: 'allowed' });
    expect(node.phonebookFetch.mock.calls).toEqual([[[OWNER], undefined, 'peer', true]]);
    expect(node.dialled).toEqual([OWNER_NODE]);
  });

  it('finds the owner\'s new node in the phonebook of a Core when the only listed one cannot be reached', async () => {
    const node = await subscribingNode({
      registry: [ownerEntry(OWNER_NODE)],
      holders: [SECOND_OWNER_NODE],
      dials: { [OWNER_NODE]: { ms: 1, fails: true } },
      phonebook: (list) => list(ownerEntry(SECOND_OWNER_NODE)),
    });

    await expect(node.subscribe()).resolves.toMatchObject({ outcome: 'unavailable', ownerSearch: 'owner-node-unreachable' });
    expect(node.phonebookFetch).not.toHaveBeenCalled();
    await expect(node.subscribe()).resolves.toMatchObject({ outcome: 'allowed', source: 'rfc64-public' });
    expect(node.phonebookFetch).toHaveBeenCalledOnce();
    expect(node.dialled).toEqual([OWNER_NODE, SECOND_OWNER_NODE]);
  });

  it('shares one dial between calls at the same time and does not repeat it for a minute', async () => {
    useFakeTime();
    const node = await subscribingNode({ registry: [ownerEntry(OWNER_NODE)], offline: [OWNER_NODE] });
    const startedAt = Date.now();

    const calls = Promise.all(['a', 'b', 'c'].map((name) => node.subscribe(`${OWNER}/${name}`)));
    await vi.waitFor(() => expect(node.dialled).toHaveLength(1), { timeout: 5_000 });
    await vi.advanceTimersByTimeAsync(OWNER_SEARCH_CONNECT_TIMEOUT_MS);
    for (const answer of await calls) expect(answer).toMatchObject({ outcome: 'unavailable', ownerSearch: 'owner-node-unreachable' });
    expect(Date.now() - startedAt).toBeLessThan(OWNER_SEARCH_CONNECT_TIMEOUT_MS + 5_000);

    await expect(node.subscribe()).resolves.toMatchObject({ ownerSearch: 'owner-node-unreachable' });
    expect(node.dialled).toEqual([OWNER_NODE]);

    // The minute is written out here: a shorter pause must not go unnoticed.
    const failedAt = Date.now();
    for (const seconds of [15, 59]) {
      vi.setSystemTime(failedAt + seconds * 1_000);
      await expect(node.subscribe(`${OWNER}/after-${seconds}`)).resolves.toMatchObject({ ownerSearch: 'owner-node-unreachable' });
      expect(node.dialled).toEqual([OWNER_NODE]);
    }

    vi.setSystemTime(failedAt + 60_000);
    const later = node.subscribe();
    await vi.waitFor(() => expect(node.dialled).toEqual([OWNER_NODE, OWNER_NODE]), { timeout: 5_000 });
    await vi.advanceTimersByTimeAsync(OWNER_SEARCH_CONNECT_TIMEOUT_MS);
    await expect(later).resolves.toMatchObject({ ownerSearch: 'owner-node-unreachable' });
  });

  it('waits only a short time for a phonebook that takes long, and the next try finds the owner', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let arrived: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => { arrived = resolve; });
    const node = await subscribingNode({
      holders: [OWNER_NODE], phonebook: async (list) => { await slow; await list(ownerEntry(OWNER_NODE)); },
    });

    const first = node.subscribe();
    await vi.waitFor(() => expect(node.phonebookFetch).toHaveBeenCalledOnce(), { timeout: 5_000 });
    await vi.advanceTimersByTimeAsync(OWNER_SEARCH_PHONEBOOK_WAIT_MS);
    await expect(first).resolves.toMatchObject({ outcome: 'unavailable', ownerSearch: 'owner-node-unknown' });

    arrived();
    await node.phonebookFetch.mock.results[0]!.value;
    await expect(node.subscribe()).resolves.toMatchObject({ outcome: 'allowed' });
    expect(node.dialled).toEqual([OWNER_NODE]);
  });
});
