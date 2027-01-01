// SPDX-License-Identifier: Apache-2.0

/**
 * Whom a subscribe to a public graph that is not registered on chain asks for
 * the settings its owner signed, and in which order (`rfc64-seed-search.ts`).
 *
 * Real here: the fetch, the peer selection, the owner search, the agent
 * registry's rows and queries, the catalog service with its checks of the
 * signature. Stand-ins: the router (it keeps the real one's rule of three
 * attempts, or one for a single-use payload), the peer store, the dials, the
 * fetch of the agent phonebook. Time is not real.
 */
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import type { ContextGraphIdV1, EvmAddressV1, NetworkIdV1, ProtocolRouter, SendOptions } from '@origintrail-official/dkg-core';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { storeAgentProfileQuads } from '../src/agent-profile-updates.js';
import type { DKGAgent } from '../src/dkg-agent.js';
import { PublishMethods } from '../src/dkg-agent-publish.js';
import { Rfc64SeedFetchMethods } from '../src/dkg-agent-rfc64-seed-fetch.js';
import { DiscoveryClient } from '../src/discovery.js';
import { buildAgentProfile } from '../src/profile.js';
import { encodeRfc64FoundStatusResponseV1 } from '../src/rfc64/catalog-transport-wire-v1-internal.js';
import { describeSeedRequestFailure } from '../src/rfc64-seed-search.js';
import { Rfc64PublicCatalogServiceV1 } from '../src/rfc64/public-catalog-service-v1.js';
import { RFC64_UNREGISTERED_AUTHORITY_PROTOCOL_V1 } from '../src/rfc64/unregistered-authority-transport-v1.js';
import { mintRfc64UnregisteredReplicaAuthoritySeedV1 } from '../src/rfc64/unregistered-replica-authority-v1.js';

const NETWORK_ID = 'otp:20430' as NetworkIdV1;
const OWNER_WALLET = new ethers.Wallet(`0x${'75'.repeat(32)}`);
const OTHER_WALLET = new ethers.Wallet(`0x${'76'.repeat(32)}`);
const OWNER = OWNER_WALLET.address.toLowerCase() as EvmAddressV1;
const GRAPH = `${OWNER}/open-notes` as ContextGraphIdV1;
const SELF = '12D3KooWSelf';
/** What a node of this release tells about its protocols, and one that does not have the exchange. */
const WITH_EXCHANGE = ['/ipfs/id/1.0.0', RFC64_UNREGISTERED_AUTHORITY_PROTOCOL_V1];
const WITHOUT_EXCHANGE = ['/ipfs/id/1.0.0', '/dkg/catalog/2/author-head-replay'];

/** Peer ids in the order in which a window takes them; the owner's node is the last one. */
let ids: string[];
let cores: string[];
let edges: string[];
let ownerNode: string;
let seed: Uint8Array;
let foreignSeed: Uint8Array;

beforeAll(async () => {
  ids = (await Promise.all(Array.from({ length: 16 }, async () => (
    peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString()
  )))).sort((a, b) => (a < b ? -1 : 1));
  cores = ids.slice(0, 4);
  edges = ids.slice(4, 15);
  ownerNode = ids[15]!;
  const mint = async (signer: ethers.Wallet) => (await mintRfc64UnregisteredReplicaAuthoritySeedV1({
    networkId: NETWORK_ID, contextGraphId: GRAPH, ownerAddress: OWNER,
    accessPolicy: 0, publishPolicy: 1, publishAuthorityAccountId: '0', memberAddresses: [], rosterVersion: '0',
    signer: { issuer: OWNER, signDigest: (digest) => signer.signMessage(digest) },
  })).canonicalEnvelopeBytes;
  seed = await mint(OWNER_WALLET);
  // The owner's settings with the signature of another wallet, as text of the same length.
  const text = new TextDecoder().decode(seed);
  const signature = /"signature":"(0x[0-9a-f]+)"/u.exec(text)![1]!;
  const other = await OTHER_WALLET.signMessage('something else');
  foreignSeed = new TextEncoder().encode(text.replace(signature, other));
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const limit = new AbortController();
    setTimeout(() => limit.abort(new DOMException('timed out', 'TimeoutError')), ms);
    return limit.signal;
  });
});

const stores: OxigraphStore[] = [];
const services: Rfc64PublicCatalogServiceV1[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(services.splice(0).map((service) => service.close()));
  await Promise.all(stores.splice(0).map((store) => store.close()));
});

function ownerEntry(peerId: string, minutesAgo = 1): Quad[] {
  const lastSeen = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return buildAgentProfile({ peerId, name: peerId, skills: [], agentAddress: OWNER_WALLET.address, lastSeen }).quads;
}

interface Peer {
  /** What it told about its protocols; nothing told yet when left out. */
  readonly protocols?: readonly string[];
  /** Whether it can take the request at all; else each attempt fails. */
  readonly speaks: boolean;
  /** What it answers after `ms`. */
  readonly answer?: Uint8Array;
  readonly ms?: number;
  /** Never answers. */
  readonly silent?: true;
}

const holder = (ms = 200): Peer => ({ protocols: WITH_EXCHANGE, speaks: true, answer: seed, ms });
const without = (ms = 200): Peer => ({ protocols: WITH_EXCHANGE, speaks: true, ms });
const older: Peer = { protocols: WITHOUT_EXCHANGE, speaks: false, ms: 200 };
const silent: Peer = { protocols: WITH_EXCHANGE, speaks: true, silent: true };

interface NodeOptions {
  readonly connected: Readonly<Record<string, Peer>>;
  /** Peers this node can connect to. */
  readonly reachable?: Readonly<Record<string, Peer>>;
  readonly registry?: readonly Quad[][];
  readonly phonebook?: readonly Quad[][];
  readonly dialMs?: number;
  /** The settings cannot be stored. */
  readonly storeFails?: true;
  /** How long the read of the agent registry takes. */
  readonly registryMs?: number;
}

async function subscribingNode(options: NodeOptions) {
  const store = new OxigraphStore();
  stores.push(store);
  const list = (entry: Quad[]) => storeAgentProfileQuads(store, entry, async (quads) => {
    await store.insert(quads);
    return quads;
  });
  for (const entry of options.registry ?? []) await list(entry);
  const peers = new Map(Object.entries(options.connected));
  const wait = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
  const startedAt = Date.now();
  /** Every attempt that went out, a repeated one too. */
  const attempts: { peerId: string; at: number }[] = [];
  const dialled: { peerId: string; at: number }[] = [];
  const router = {
    register: () => undefined,
    unregister: () => undefined,
    async send(peerId: string, _protocol: string, _data: Uint8Array, sendOptions: SendOptions = {}): Promise<Uint8Array> {
      const peer = peers.get(peerId);
      if (peer === undefined) throw new Error(`not connected: ${peerId}`);
      const signal = AbortSignal.any([sendOptions.signal!, AbortSignal.timeout(sendOptions.timeoutMs!)]);
      const most = sendOptions.payloadReuse === 'single-use' ? 1 : 3;
      for (let attempt = 1; ; attempt += 1) {
        attempts.push({ peerId, at: Date.now() - startedAt });
        await wait(peer.silent === true ? 600_000 : peer.ms ?? 0, signal);
        if (peer.speaks) return peer.answer === undefined ? Uint8Array.of(0) : encodeRfc64FoundStatusResponseV1(peer.answer);
        if (attempt === most) throw new Error('protocol selection failed');
        await wait(attempt * 500, signal);
      }
    },
  };
  const info = vi.fn();
  const failures: string[] = [];
  const service = new Rfc64PublicCatalogServiceV1({
    router: router as unknown as ProtocolRouter,
    controlObjects: {
      namespaceDurability: 'posix-hardlink-no-replace-directory-fsync-v1',
      getVerifiedObject: async () => null, getVerifiedObjectByDigest: async () => null, stageVerifiedObjects: async () => ({}),
    } as never,
    localPeerId: SELF,
    unregisteredAuthority: {
      readSeedEnvelopeBytes: async () => null,
      onPeerFailed: (failure) => failures.push(describeSeedRequestFailure(failure)),
    },
  });
  services.push(service);
  service.start();
  const stored: Uint8Array[] = [];
  const phonebookFetch = vi.fn(async () => { for (const entry of options.phonebook ?? []) await list(entry); return new Set<string>(); });
  const agent = Object.assign(Object.create(Rfc64SeedFetchMethods.prototype), {
    store, peerId: SELF,
    discovery: new DiscoveryClient(new DKGQueryEngine(store)),
    log: { info, warn: vi.fn(), debug: vi.fn() },
    config: { rfc64CatalogDeploymentProfile: { networkId: NETWORK_ID } },
    node: {
      libp2p: {
        peerId: { toString: () => SELF },
        getPeers: () => [...peers.keys()].map((peerId) => ({ toString: () => peerId })),
        getConnections: () => [...peers.keys()].map((peerId) => ({ remotePeer: { toString: () => peerId } })),
        peerStore: { get: async (peerId: unknown) => ({ protocols: [...peers.get(String(peerId))?.protocols ?? []] }) },
      },
    },
    peerCapabilityRegistry: { supportsCore: (peerId: string) => cores.includes(peerId) },
    graphOwnerConnectionPortsV1: PublishMethods.prototype.graphOwnerConnectionPortsV1,
    ensureAgentsInOnDemandPhonebook: phonebookFetch,
    hasLocalAgent: () => false,
    ensurePeerConnected: async (peerId: string) => {
      dialled.push({ peerId, at: Date.now() - startedAt });
      await wait(options.dialMs ?? 500);
      const peer = options.reachable?.[peerId];
      if (peer === undefined) throw new Error('no address answers');
      peers.set(peerId, peer);
    },
    readRfc64UnregisteredAuthoritySeedV1: async () => null,
    persistVerifiedRfc64UnregisteredAuthoritySeedV1: async (input: { canonicalEnvelopeBytes: Uint8Array }) => {
      if (options.storeFails === true) throw new Error('the store is closed');
      stored.push(input.canonicalEnvelopeBytes);
    },
  }) as DKGAgent;
  Object.defineProperty(agent, 'rfc64PublicCatalogServiceV1', { value: service });
  const readRegistry = agent.discovery.findCurrentAgentPeerIds.bind(agent.discovery);
  vi.spyOn(agent.discovery, 'findCurrentAgentPeerIds').mockImplementation(async (...args) => {
    if (options.registryMs !== undefined) await wait(options.registryMs);
    return readRegistry(...args);
  });

  /** Runs the fetch while time passes in steps of 50 ms. */
  const run = async (connectToOwner: boolean, signal?: AbortSignal) => {
    let ended = false;
    const fetch = agent.fetchRfc64UnregisteredAuthoritySeedFromPeersV1(GRAPH, signal, { connectToOwner });
    const watched = fetch.finally(() => { ended = true; });
    watched.catch(() => undefined);
    while (!ended) {
      // Store reads and signature checks take turns that time that is not real does not give them.
      for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
      if (!ended) await vi.advanceTimersByTimeAsync(50);
      if (Date.now() - startedAt > 180_000) throw new Error('the search does not end');
    }
    return { outcome: await watched, ms: Date.now() - startedAt };
  };
  return {
    attempts, dialled, stored, failures, info,
    askedOnce: () => [...new Set(attempts.map(({ peerId }) => peerId))],
    firstAsked: (peerId: string) => attempts.find((attempt) => attempt.peerId === peerId)?.at,
    /** The fetch of a subscribe, and that of a read nobody waits for. */
    subscribe: (signal?: AbortSignal) => run(true, signal),
    backgroundRead: () => run(false),
  };
}

const all = (peerIds: readonly string[], peer: Peer) => Object.fromEntries(peerIds.map((peerId) => [peerId, peer]));

describe('the search for the settings of a public graph that is not registered on chain', () => {
  it('asks a connected node of the owner among the first four', async () => {
    const node = await subscribingNode({
      connected: { ...all(cores, without(2_000)), ...all(edges, without(2_000)), [ownerNode]: holder() },
      registry: [ownerEntry(ownerNode)],
    });

    const clock = vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    const { outcome, ms } = await node.subscribe().finally(() => clock.mockRestore());
    expect(outcome).toBe('fetched');
    expect(node.askedOnce().slice(0, 4)).toContain(ownerNode);
    expect(ms).toBe(200);
    expect(node.info).toHaveBeenCalledWith(expect.anything(),
      `RFC-64 subscribe settings graph=${GRAPH} result=fetched peers=${node.askedOnce().length} tookMs=200`);
    expect(ms).toBeLessThan(1_000);
    expect(node.stored).toEqual([seed]);
    expect(node.dialled).toEqual([]);
  });

  it('connects to a listed node of the owner while the connected peers have not answered yet', async () => {
    const node = await subscribingNode({
      connected: { ...all(cores, silent), ...all(edges.slice(0, 4), silent) },
      reachable: { [ownerNode]: holder() },
      registry: [ownerEntry(ownerNode)],
    });

    const { outcome, ms } = await node.subscribe();
    expect(outcome).toBe('fetched');
    const contacted = new Set(node.attempts.map(({ peerId }) => peerId));
    expect(contacted.has(ownerNode)).toBe(true);
    expect(cores.some(id => contacted.has(id))).toBe(true);
    expect(node.info).toHaveBeenCalledWith(expect.anything(), expect.stringContaining(
      `RFC-64 subscribe settings graph=${GRAPH} result=fetched peers=${contacted.size} tookMs=`));
    expect(node.dialled.map(({ peerId }) => peerId)).toEqual([ownerNode]);
    expect(ms).toBeLessThan(3_000);
    expect(node.stored).toEqual([seed]);
    const count = node.attempts.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(node.attempts).toHaveLength(count);
    expect(node.stored).toEqual([seed]);
  });

  it('asks the peers whose list of protocols lacks the exchange after all others, and once', async () => {
    const node = await subscribingNode({
      connected: { ...all(cores, older), ...all(edges.slice(0, 3), older), ...all(edges.slice(3, 11), without()) },
    });

    expect((await node.backgroundRead()).outcome).toBe('not-found');
    expect(node.askedOnce().slice(0, 8).sort()).toEqual(edges.slice(3, 11).sort());
    expect(node.attempts.slice(8).map(({ peerId }) => peerId).sort()).toEqual([...cores, ...edges.slice(0, 3)].sort());
  });

  it('gets the settings from a peer whose list of protocols lags behind', async () => {
    const node = await subscribingNode({
      connected: { ...all(cores, without()), [edges[0]!]: { ...holder(), protocols: WITHOUT_EXCHANGE } },
    });

    expect((await node.backgroundRead()).outcome).toBe('fetched');
    expect(node.stored).toEqual([seed]);
  });

  it('asks those peers also when the others used up the time', async () => {
    const node = await subscribingNode({
      connected: {
        ...all(cores, silent), ...all(edges.slice(0, 10), silent), [edges[10]!]: { ...holder(), protocols: WITHOUT_EXCHANGE },
      },
    });

    expect((await node.backgroundRead()).outcome).toBe('fetched');
    expect(node.firstAsked(edges[10]!)).toBeGreaterThanOrEqual(20_000);
  });

  it('gives a peer that told no protocols yet its three attempts', async () => {
    const node = await subscribingNode({ connected: { [edges[0]!]: { speaks: false, ms: 200 } } });

    expect((await node.backgroundRead()).outcome).toBe('not-found');
    expect(node.attempts).toHaveLength(3);
  });

  it('writes one line for each peer whose request failed, and none for a peer without the settings', async () => {
    const node = await subscribingNode({
      connected: {
        [cores[0]!]: without(), [cores[1]!]: older, [edges[0]!]: { speaks: false, ms: 100 }, [edges[1]!]: { ...holder(), answer: foreignSeed },
      },
    });

    expect((await node.backgroundRead()).outcome).toBe('not-found');
    expect(node.failures).toHaveLength(3);
    expect(node.failures[0]).toMatch(new RegExp(`^RFC-64 seed request to peer ${edges[1]} failed: attempts<=3 took=\\d+ms error=.+`, 'u'));
    expect(node.failures[1]).toMatch(new RegExp(`${edges[0]} failed: attempts<=3 took=\\d+ms error=protocol selection failed$`, 'u'));
    expect(node.failures[2]).toMatch(new RegExp(`${cores[1]} failed: attempts<=1 took=\\d+ms error=protocol selection failed$`, 'u'));
  });

  it('dials nobody when a connected peer has the settings', async () => {
    const node = await subscribingNode({
      connected: { ...all(cores, without()), [edges[0]!]: holder(700) },
      reachable: { [ownerNode]: holder() },
      registry: [ownerEntry(ownerNode)],
    });

    expect((await node.subscribe()).outcome).toBe('fetched');
    expect(node.dialled).toEqual([]);
    expect(node.askedOnce()).not.toContain(ownerNode);
  });

  it('dials nobody for a read that no local user waits for', async () => {
    const node = await subscribingNode({
      connected: all(cores, without(2_000)), reachable: { [ownerNode]: holder() }, registry: [ownerEntry(ownerNode)],
    });

    expect((await node.backgroundRead()).outcome).toBe('not-found');
    expect(node.dialled).toEqual([]);
    expect(node.askedOnce().sort()).toEqual([...cores].sort());
  });

  it('takes the answer of a connected Core without waiting for a slow agent registry', async () => {
    const node = await subscribingNode({
      connected: all(cores, holder()), reachable: { [ownerNode]: holder() }, registry: [ownerEntry(ownerNode)], registryMs: 30_000,
    });

    const { outcome, ms } = await node.subscribe();
    expect(outcome).toBe('fetched');
    expect(ms).toBeLessThan(1_000);
    expect(node.stored).toEqual([seed]);
    expect(node.dialled).toEqual([]);
  });

  it.each([
    { name: 'a connected node of the owner', connected: true, dials: 0 },
    { name: 'a node of the owner that is not connected', connected: false, dials: 1 },
  ])('asks $name once a slow agent registry has answered, beside the round', async ({ connected, dials }) => {
    const node = await subscribingNode({
      connected: { ...all(cores, silent), ...all(edges, silent), ...(connected ? { [ownerNode]: holder() } : {}) },
      reachable: { [ownerNode]: holder() }, registry: [ownerEntry(ownerNode)], registryMs: 3_000,
    });

    const { outcome, ms } = await node.subscribe();
    expect(outcome).toBe('fetched');
    expect(node.firstAsked(cores[0]!)).toBeLessThan(1_000);
    expect(node.firstAsked(ownerNode)).toBeGreaterThanOrEqual(3_000);
    expect(ms).toBeLessThan(4_500);
    expect(node.attempts.filter(({ peerId }) => peerId === ownerNode)).toHaveLength(1);
    expect(node.dialled).toHaveLength(dials);
  });

  it('ends with the caller while the agent registry has not answered', async () => {
    const node = await subscribingNode({ connected: all(cores, silent), registry: [ownerEntry(ownerNode)], registryMs: 60_000 });
    const caller = new AbortController();
    setTimeout(() => caller.abort(new Error('the caller left')), 2_000);

    await expect(node.subscribe(caller.signal)).rejects.toThrow('the caller left');
    expect(node.firstAsked(cores[0]!)).toBeLessThan(1_000);
  });

  it('takes settings only with the owner\'s signature, also from the node listed for the owner', async () => {
    const node = await subscribingNode({
      connected: { [ownerNode]: { ...holder(), answer: foreignSeed }, [edges[0]!]: holder(1_500) },
      registry: [ownerEntry(ownerNode)],
    });

    expect((await node.subscribe()).outcome).toBe('fetched');
    expect(node.stored).toEqual([seed]);

    const alone = await subscribingNode({
      connected: { [ownerNode]: { ...holder(), answer: foreignSeed } }, registry: [ownerEntry(ownerNode)],
    });
    expect((await alone.subscribe()).outcome).toBe('owner-node-without-settings');
    expect(alone.stored).toEqual([]);
  });

  it('asks the connected peers and the listed node of the owner, and nobody else, when nobody has the settings', async () => {
    const node = await subscribingNode({
      connected: { ...all(cores, without()), ...all(edges.slice(0, 2), older), [cores[0]!]: { speaks: false, ms: 200 } },
      reachable: { [ownerNode]: without(), [edges[9]!]: holder() },
      registry: [ownerEntry(ownerNode)],
    });

    expect((await node.subscribe()).outcome).toBe('owner-node-without-settings');
    const distinct = new Set(node.attempts.map(({ peerId }) => peerId));
    expect(node.attempts.length).toBeGreaterThan(distinct.size);
    expect(node.info).toHaveBeenCalledWith(expect.anything(), expect.stringContaining(
      `RFC-64 subscribe settings result=owner-node-without-settings peers=${distinct.size} tookMs=`));
    expect(node.askedOnce().sort()).toEqual([...cores, ...edges.slice(0, 2), ownerNode].sort());
    expect(node.dialled.map(({ peerId }) => peerId)).toEqual([ownerNode]);
  });

  it('fails at once when the settings cannot be stored', async () => {
    const node = await subscribingNode({
      connected: { ...all(cores, silent), [ownerNode]: holder() }, registry: [ownerEntry(ownerNode)], storeFails: true,
    });

    await expect(node.subscribe()).rejects.toThrow('the store is closed');
  });

  it('ends with the caller, also during a dial', async () => {
    const node = await subscribingNode({
      connected: all(cores, silent), reachable: { [ownerNode]: holder() }, registry: [ownerEntry(ownerNode)], dialMs: 9_000,
    });
    const caller = new AbortController();
    setTimeout(() => caller.abort(new Error('the caller left')), 3_000);

    await expect(node.subscribe(caller.signal)).rejects.toThrow('the caller left');
    expect(node.stored).toEqual([]);
  });

  describe('sends no more requests and makes no more dials than one round and one search for the owner', () => {
    /** Four Cores and six Edges without the settings, five Edges of an older release. */
    const connected = () => ({ ...all(cores, without(400)), ...all(edges.slice(0, 5), older), ...all(edges.slice(5, 11), without(400)) });

    it.each([
      { name: 'the owner is known and connected', attempts: 26, dials: 0, where: 'connected' },
      { name: 'the owner is known and not connected', attempts: 26, dials: 1, where: 'registry' },
      { name: 'the owner is not known', attempts: 26, dials: 1, where: 'phonebook' },
    ])('$name', async ({ name, attempts, dials, where }) => {
      const node = await subscribingNode({
        connected: { ...connected(), ...(where === 'connected' ? { [ownerNode]: holder() } : {}) },
        reachable: { [ownerNode]: holder() },
        registry: where === 'phonebook' ? [] : [ownerEntry(ownerNode)],
        phonebook: [ownerEntry(ownerNode)],
      });

      const { outcome, ms } = await node.subscribe();
      console.log(`counts: ${name}: requests=${node.attempts.length} dials=${node.dialled.length} ms=${ms}`);
      expect(outcome).toBe('fetched');
      expect(node.attempts.length).toBeLessThanOrEqual(attempts);
      expect(node.dialled.length).toBeLessThanOrEqual(dials);
    });
  });
});
