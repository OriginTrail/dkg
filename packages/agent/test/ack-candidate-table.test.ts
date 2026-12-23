// ack-candidate-table.test.ts
//
// StorageACK rounds ask the publish chain's sharding table, not only the
// Cores a publisher happens to be connected to. These tests drive the real
// agent candidate path and a real ACKCollector against a mock table.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  PROTOCOL_STORAGE_ACK,
  STORAGE_ACK_DECLINE_CODES,
  computePublishACKDigest,
  encodeStorageACK,
} from '@origintrail-official/dkg-core';
import { ACKCollector, type ACKRoundSettlement } from '@origintrail-official/dkg-publisher';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { DKGAgent, buildAgentProfile } from '../src/index.js';
import { AGENT_DATED_PEER_PREDICATE } from '../src/agent-profile-updates.js';
import { PeerSyncSession } from '../src/sync/peer-sync-session.js';
import type { PeerCapabilityRegistry } from '../src/p2p/peer-capability.js';

const CONTRACT = '0x000000000000000000000000000000000000c10a';
const MERKLE_ROOT = new Uint8Array(32).fill(7);
const SELF = 'table-publisher';

interface CoreFixture {
  readonly peerId: string;
  readonly identityId: bigint;
  readonly stake: bigint;
  readonly wallet: ethers.Wallet;
  /** Declines every request with this code instead of signing. */
  readonly decline?: string;
  /** In the table and in the phonebook, but no dial reaches it. */
  readonly unreachable?: boolean;
  /** Published no profile, so only its ACK can name its peer. */
  readonly noProfile?: boolean;
}

type Internals = {
  node: unknown;
  discovery: { engine: { query(sparql: string): Promise<unknown> } };
  peerId: string;
  store: { insert(quads: Quad[]): Promise<void> };
  log: { info(...args: unknown[]): void };
  peerSyncSession: PeerSyncSession;
  peerCapabilityRegistry: PeerCapabilityRegistry;
  networkAdmissionCoordinator: unknown;
  lastKnownRequiredACKs?: number;
  getPeerProtocols(peerId: string): Promise<string[]>;
  connectToPeerId(peerId: string, options?: { timeoutMs?: number }): Promise<void>;
  createACKTransportFactory(): () => {
    getConnectedCorePeers(protocol?: string): Promise<string[]>;
    onRoundSettled?(round: ACKRoundSettlement): void;
  };
};

function core(index: number, options: { decline?: string; unreachable?: boolean; noProfile?: boolean } = {}): CoreFixture {
  return {
    peerId: `table-core-${index}`,
    identityId: BigInt(100 + index),
    stake: BigInt(1_000 - index),
    wallet: new ethers.Wallet(ethers.zeroPadValue(ethers.toBeHex(0x1000 + index), 32)),
    ...options,
  };
}

async function signedACK(fixture: CoreFixture): Promise<Uint8Array> {
  const digest = computePublishACKDigest(31337n, CONTRACT, 42n, MERKLE_ROOT, 1n, 100n, 1n, 0n, 2n);
  const sig = ethers.Signature.from(await fixture.wallet.signMessage(digest));
  return encodeStorageACK({
    merkleRoot: MERKLE_ROOT,
    contextGraphId: '42',
    nodeIdentityId: Number(fixture.identityId),
    coreNodeSignatureR: ethers.getBytes(sig.r),
    coreNodeSignatureVS: ethers.getBytes(sig.yParityAndS),
  });
}

function declineACK(code: string): Uint8Array {
  return encodeStorageACK({
    merkleRoot: new Uint8Array(),
    contextGraphId: '42',
    nodeIdentityId: 0,
    coreNodeSignatureR: new Uint8Array(),
    coreNodeSignatureVS: new Uint8Array(),
    declineCode: code,
    declineMessage: 'triple store unavailable',
  });
}

async function buildPublisher(opts: {
  table: CoreFixture[];
  connected: CoreFixture[];
  requiredACKs: number;
  candidateSource?: 'sharding-table' | 'connected';
  /** A chain adapter that cannot list its table, or whose read fails. */
  tableRead?: 'missing' | 'failing';
  denied?: string;
}) {
  const chain = new MockChainAdapter();
  for (const fixture of opts.table) chain.seedIdentity(fixture.wallet.address, fixture.identityId);
  chain.listDesignatableNodes = async () => {
    if (opts.tableRead === 'failing') throw new Error('rpc down');
    return opts.table.map((fixture) => ({ nodeId: '0x00', identityId: fixture.identityId, ask: 1n, stake: fixture.stake }));
  };
  if (opts.tableRead === 'missing') Reflect.set(chain, 'listDesignatableNodes', undefined);
  const agent = await DKGAgent.create({
    name: 'ACKTableProbe',
    store: new OxigraphStore(),
    chainAdapter: chain,
    ...(opts.candidateSource ? { storageAckTiming: { candidateSource: opts.candidateSource } } : {}),
  });
  const internals = agent as unknown as Internals;
  internals.peerSyncSession = new PeerSyncSession({
    createJob: () => { throw new Error('scheduler is outside this fixture'); },
    onInternalError: () => undefined,
  });
  const connected = opts.connected.map((fixture) => fixture.peerId);
  const view = (id: string) => ({ toString: () => id });
  internals.node = {
    peerId: SELF,
    libp2p: {
      peerId: view(SELF),
      getPeers: () => connected.map(view),
      getConnections: () => connected.map((id) => ({ remotePeer: view(id) })),
    },
  };
  // Connected Cores already told us they serve StorageACK; dialed ones are probed.
  for (const fixture of opts.connected) internals.peerCapabilityRegistry.observe(fixture.peerId, {
    source: 'identify-snapshot', protocols: [PROTOCOL_STORAGE_ACK],
  });
  const cores = new Map(opts.table.map((fixture) => [fixture.peerId, fixture]));
  internals.getPeerProtocols = async (peerId) => cores.has(peerId) ? [PROTOCOL_STORAGE_ACK] : [];
  internals.networkAdmissionCoordinator = {
    enabled: opts.denied !== undefined,
    isAcceptedPeer: (id: string) => id !== opts.denied,
    isRejectedPeer: (id: string) => connected.includes(id) && id === opts.denied,
    verifiedSameNetworkPeerIds: () => new Set(connected.filter(id => id !== opts.denied)),
    preflightPeerAdmission: async (peerIds: Iterable<string>) => ({ checked: [...peerIds].length, admitted: 0, unresolved: 0 }),
  };
  internals.lastKnownRequiredACKs = opts.requiredACKs;
  const dials: string[] = [];
  internals.connectToPeerId = vi.fn(async (peerId: string) => {
    dials.push(peerId);
    if (cores.get(peerId)?.unreachable) throw Object.assign(new Error('no route to peer'), { code: 'DIAL_FAILED' });
    if (!connected.includes(peerId)) connected.push(peerId);
  });
  // The agents phonebook: every table Core published a profile with its node's address.
  const lastSeen = new Date('2026-12-17T00:00:00Z').toISOString();
  for (const fixture of opts.table) {
    if (fixture.noProfile) continue;
    await internals.store.insert(buildAgentProfile({
      peerId: fixture.peerId, name: fixture.peerId, skills: [], agentAddress: fixture.wallet.address,
      nodeRole: 'core', lastSeen,
    }).quads);
  }
  const info = vi.spyOn(internals.log, 'info');
  const transport = internals.createACKTransportFactory()();
  const requests = new Map<string, number>();
  const collector = new ACKCollector({
    gossipPublish: async () => {},
    sleep: async () => {},
    getConnectedCorePeers: transport.getConnectedCorePeers,
    onRoundSettled: transport.onRoundSettled,
    verifyIdentity: (address, identityId) => chain.verifyACKIdentity(address, identityId),
    sendP2P: async (peerId) => {
      requests.set(peerId, (requests.get(peerId) ?? 0) + 1);
      if (!connected.includes(peerId)) throw new Error(`not connected to ${peerId}`);
      const fixture = cores.get(peerId);
      if (!fixture) throw new Error(`unknown peer ${peerId}`);
      return fixture.decline ? declineACK(fixture.decline) : signedACK(fixture);
    },
  });
  const collect = () => collector.collect({
    merkleRoot: MERKLE_ROOT, contextGraphId: 42n, contextGraphIdStr: '42', publisherPeerId: SELF,
    publicByteSize: 100n, isPrivate: false, kaCount: 1, rootEntities: ['urn:fixture'], chainId: 31337n,
    kav10Address: CONTRACT, requiredACKs: opts.requiredACKs, merkleLeafCount: 2, ackMode: { kind: 'public' },
  });
  const logLines = () => info.mock.calls.map((call) => String(call[1]));
  return { collect, dials, requests, logLines, store: internals.store, transport, discovery: internals.discovery };
}

const UNAVAILABLE = STORAGE_ACK_DECLINE_CODES.CORE_TEMPORARILY_UNAVAILABLE;

/**
 * The incident: seven connected Cores, five of them declining because their
 * triple stores are down, and four healthy Cores in the table that the
 * publisher is not connected to. Quorum is three.
 */
function incidentTable() {
  const connected = [
    core(1), core(2),
    core(3, { decline: UNAVAILABLE }), core(4, { decline: UNAVAILABLE }), core(5, { decline: UNAVAILABLE }),
    core(6, { decline: UNAVAILABLE }), core(7, { decline: UNAVAILABLE }),
  ];
  const tableOnly = [core(8), core(9), core(10), core(11)];
  return { connected, tableOnly, table: [...connected, ...tableOnly] };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('StorageACK candidates from the sharding table', () => {
  it('pages past 256 newer phonebook entries and dials an unconnected table Core', async () => {
    const signer = core(1);
    const { store, transport, dials, discovery } = await buildPublisher({ table: [signer], connected: [], requiredACKs: 1 });
    await store.insert(Array.from({ length: 256 }, (_, i) => buildAgentProfile({
      peerId: `newer-${i}`, name: 'other', skills: [], nodeRole: 'core',
      agentAddress: ethers.getAddress(`0x${(i + 42).toString(16).padStart(40, '0')}`),
      lastSeen: '2026-12-18T00:00:00.000Z',
    }).quads).flat());
    const calls = vi.spyOn(discovery.engine, 'query');
    for (let i = 0; i < 9 && !dials.length; i++) await transport.getConnectedCorePeers();
    const pages = calls.mock.calls.map(([query]) => query).filter(query => query.includes('?datedPeer'));
    expect(pages).toHaveLength(9);
    for (const page of pages) expect(page).toMatch(/LIMIT\s+32\b/);
    expect(new Set(pages).size).toBe(9);
    expect(dials).toEqual([signer.peerId]);
    expect(await transport.getConnectedCorePeers()).toContain(signer.peerId);
  });

  it('dials a candidate but sends it no ACK request when network admission fails', async () => {
    const healthy = core(1), denied = core(2), newPeer = core(3);
    const publisher = await buildPublisher({
      table: [healthy, denied, newPeer], connected: [healthy], requiredACKs: 2, denied: denied.peerId,
    });
    const result = await publisher.collect();
    expect(publisher.dials).toContain(denied.peerId);
    expect(publisher.requests.has(denied.peerId)).toBe(false);
    expect([...publisher.requests.keys()].sort()).toEqual([healthy.peerId, newPeer.peerId]);
    expect(result.acks).toHaveLength(2);
  });

  it('reaches quorum when most connected Cores decline and healthy table Cores are not connected', async () => {
    const { connected, tableOnly, table } = incidentTable();
    const publisher = await buildPublisher({ table, connected, requiredACKs: 3 });

    const result = await publisher.collect();

    expect(result.acks).toHaveLength(3);
    const healthy = new Set([1, 2, 8, 9, 10, 11].map((index) => BigInt(100 + index)));
    for (const ack of result.acks) expect(healthy.has(ack.nodeIdentityId)).toBe(true);
    expect(publisher.dials.sort()).toEqual(tableOnly.map((fixture) => fixture.peerId).sort());
    // Every table Core was asked in the same round.
    expect([...publisher.requests.keys()].sort()).toEqual(table.map((fixture) => fixture.peerId).sort());
    const line = publisher.logLines().find((message) => message.includes('Sharding-table round'));
    expect(line).toContain('table=11 resolved=11 unresolved=0 connected=7 dialed=4 admitted=11 capable=11 asked=11');
    expect(line).toMatch(/acked=\d+\/3/);
    expect(line).toContain('notAsked=0 unreachable=none');
  });

  it('fails the same round under the connected kill switch, asking only connected Cores', async () => {
    const { connected, table } = incidentTable();
    const publisher = await buildPublisher({ table, connected, requiredACKs: 3, candidateSource: 'connected' });

    await expect(publisher.collect()).rejects.toThrow(/storage_ack_insufficient/);
    expect(publisher.dials).toEqual([]);
    expect([...publisher.requests.keys()].sort()).toEqual(connected.map((fixture) => fixture.peerId).sort());
    expect(publisher.logLines().some((message) => message.includes('Sharding-table round'))).toBe(false);
  });

  it('connected to two of five Cores, dials the other three and reaches quorum', async () => {
    const table = [core(21), core(22), core(23), core(24), core(25)];
    const publisher = await buildPublisher({ table, connected: table.slice(0, 2), requiredACKs: 3 });

    const result = await publisher.collect();

    expect(result.acks).toHaveLength(3);
    expect(publisher.dials.sort()).toEqual(table.slice(2).map((fixture) => fixture.peerId).sort());
    expect(publisher.logLines().find((message) => message.includes('Sharding-table round')))
      .toContain('table=5 resolved=5 unresolved=0 connected=2 dialed=3 admitted=5 capable=5 asked=5');
  });

  it('names the members it could not reach and still reaches quorum without them', async () => {
    const table = [core(31), core(32), core(33, { unreachable: true }), core(34), core(35)];
    const publisher = await buildPublisher({ table, connected: table.slice(0, 1), requiredACKs: 3 });

    const result = await publisher.collect();

    expect(result.acks).toHaveLength(3);
    const line = publisher.logLines().find((message) => message.includes('Sharding-table round'));
    expect(line).toContain('table=5 resolved=5 unresolved=0 connected=1 dialed=3');
    expect(line).toContain('notAsked=1 unreachable=133:dial-failed');
  });

  it('learns the peer of an identity the phonebook lacks from its verified ACK', async () => {
    const table = [core(41), core(42), core(43, { noProfile: true })];
    const publisher = await buildPublisher({ table, connected: table, requiredACKs: 3 });

    // The unmapped Core is still asked, as a connected Core of unknown identity.
    expect((await publisher.collect()).acks).toHaveLength(3);
    expect((await publisher.collect()).acks).toHaveLength(3);

    const lines = publisher.logLines().filter((message) => message.includes('Sharding-table round'));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('resolved=2 unresolved=1');
    expect(lines[0]).toContain('unreachable=143:unresolved');
    expect(lines[1]).toContain('resolved=3 unresolved=0');
  });

  it('asks connected Cores only on a chain that cannot list its table, or when the read fails', async () => {
    const table = [core(51), core(52), core(53), core(54)];
    for (const tableRead of ['missing', 'failing'] as const) {
      const publisher = await buildPublisher({ table, connected: table.slice(0, 2), requiredACKs: 2, tableRead });

      expect((await publisher.collect()).acks).toHaveLength(2);
      expect(publisher.dials).toEqual([]);
      expect([...publisher.requests.keys()].sort()).toEqual(['table-core-51', 'table-core-52']);
      expect(publisher.logLines().some((message) => message.includes('Sharding-table round'))).toBe(false);
      expect(publisher.logLines().some((message) => message.includes('Sharding table unavailable, asking connected Cores only: rpc down')))
        .toBe(tableRead === 'failing');
      vi.restoreAllMocks();
    }
  });
});

describe('agents phonebook for StorageACK rounds', () => {
  async function bareAgent() {
    const agent = await DKGAgent.create({ name: 'ACKPhonebookProbe', store: new OxigraphStore(), chainAdapter: new MockChainAdapter() });
    return agent as unknown as Internals & {
      primeStorageACKPhonebook(): void;
      discovery: { findCoreAgentAddresses(options: { limit: number }): Promise<{ peerId: string; agentAddress: string }[]> };
      onDemandAgentsPhonebookEnabled(): boolean;
      onDemandAgentsPhonebook(): { requestNetworkPhonebook(): void };
    };
  }

  it('primes one network fetch only under the table source, where the phonebook is fetched on demand', async () => {
    const agent = await bareAgent();
    const requestNetworkPhonebook = vi.fn();
    const enabled = vi.spyOn(agent, 'onDemandAgentsPhonebookEnabled').mockReturnValue(true);
    vi.spyOn(agent, 'onDemandAgentsPhonebook').mockReturnValue({ requestNetworkPhonebook });

    agent.primeStorageACKPhonebook();
    expect(requestNetworkPhonebook).toHaveBeenCalledTimes(1);

    vi.stubEnv('DKG_ACK_CANDIDATE_SOURCE', 'connected');
    agent.primeStorageACKPhonebook();
    vi.unstubAllEnvs();
    enabled.mockReturnValue(false);
    agent.primeStorageACKPhonebook();
    expect(requestNetworkPhonebook).toHaveBeenCalledTimes(1);

    enabled.mockImplementation(() => { throw new Error('narrow host'); });
    expect(() => agent.primeStorageACKPhonebook()).not.toThrow();
  });

  it('orders two peers on one wallet by the date of each peer', async () => {
    const agent = await bareAgent();
    const agentAddress = '0x' + '21'.repeat(20);
    for (const [peerId, lastSeen] of [['a-old', '2025-01-01T00:00:00.000Z'], ['z-new', '2025-02-01T00:00:00.000Z']]) {
      const { quads } = buildAgentProfile({ peerId, agentAddress, name: 'core', skills: [], nodeRole: 'core',
        lastSeen: '2025-03-01T00:00:00.000Z' });
      await agent.store.insert([...quads, { ...quads[0]!, predicate: AGENT_DATED_PEER_PREDICATE, object: JSON.stringify(peerId + ' ' + lastSeen) }]);
    }
    expect((await agent.discovery.findCoreAgentAddresses({ limit: 2 })).map(p => p.peerId)).toEqual(['z-new', 'a-old']);
  });

  it('lists Core profiles that name an address, newest first', async () => {
    const agent = await bareAgent();
    const address = (n: number) => ethers.getAddress(`0x${n.toString(16).padStart(40, '0')}`);
    const profiles = [
      { peerId: 'core-old', agentAddress: address(1), nodeRole: 'core' as const, lastSeen: '2026-12-01T00:00:00.000Z' },
      { peerId: 'core-new', agentAddress: address(2), nodeRole: 'core' as const, lastSeen: '2026-12-17T00:00:00.000Z' },
      { peerId: 'edge-new', agentAddress: address(3), nodeRole: 'edge' as const, lastSeen: '2026-12-18T00:00:00.000Z' },
      { peerId: 'core-no-address', nodeRole: 'core' as const, lastSeen: '2026-12-18T00:00:00.000Z' },
    ];
    for (const profile of profiles) {
      await agent.store.insert(buildAgentProfile({ ...profile, name: profile.peerId, skills: [] }).quads);
    }

    expect(await agent.discovery.findCoreAgentAddresses({ limit: 10 })).toEqual([
      { peerId: 'core-new', agentAddress: address(2).toLowerCase() },
      { peerId: 'core-old', agentAddress: address(1).toLowerCase() },
    ]);
    expect(await agent.discovery.findCoreAgentAddresses({ limit: 1 })).toEqual([
      { peerId: 'core-new', agentAddress: address(2).toLowerCase() },
    ]);
  });
});
