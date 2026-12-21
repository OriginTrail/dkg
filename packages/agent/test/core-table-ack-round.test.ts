import { describe, expect, it, vi } from 'vitest';
import { PROTOCOL_STORAGE_ACK, PROTOCOL_STORAGE_ACK_V2 } from '@origintrail-official/dkg-core';
import {
  selectCanonicalACKCandidatePeersWithDiagnostics,
  type ACKRoundSettlement,
  type ACKTableCandidateRanking,
  type CollectedACK,
  type PeerOutcome,
} from '@origintrail-official/dkg-publisher';
import {
  ACK_HEALTHY_WINDOW_MS,
  CoreTableACKRounds,
  coreTableACKRoundsFor,
  peekCoreTableACKRounds,
  type CoreTableACKRoundsPorts,
  type CoreTableRoundInput,
} from '../src/p2p/core-table-ack-round.js';
import type { CoreProfileHint, CoreTableNode } from '../src/p2p/core-table-directory.js';

const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;

/** Five members, strongest first; members 1–4 have phonebook profiles, member 5 has none. */
function harness(options: { connected?: string[]; allowlist?: string[]; members?: number } = {}) {
  let now = 9_000_000;
  const count = options.members ?? 5;
  const state = {
    nodes: Array.from({ length: count }, (_, i): CoreTableNode => ({ identityId: BigInt(i + 1), stake: BigInt(100 - i) })),
    profiles: Array.from({ length: Math.min(4, count) }, (_, i): CoreProfileHint => ({
      peerId: `core-${i + 1}`, agentAddress: address(i + 1),
    })),
    selfIdentity: 0n,
    localAvailable: false,
    readFails: false,
  };
  const connected = new Set(options.connected ?? ['core-1', 'core-2', 'unknown-core']);
  const unreachable = new Set<string>();
  /** Dials that succeed but whose connection is gone before the round is planned. */
  const vanishing = new Set<string>();
  const quarantined = new Set<string>();
  const notAccepted = new Set<string>();
  const notCapable = new Set<string>();
  /** Peers that serve only the base StorageACK protocol. */
  const baseOnly = new Set<string>();
  let roundProtocol = PROTOCOL_STORAGE_ACK;
  const logs: string[] = [];
  const readTable = vi.fn(async (_fresh: boolean) => {
    if (state.readFails) throw new Error('chain read failed');
    return state.nodes;
  });
  const connect = vi.fn(async (peerId: string) => {
    if (unreachable.has(peerId)) throw Object.assign(new Error('no route'), { code: 'PEER_NOT_FOUND' });
    if (!vanishing.has(peerId)) connected.add(peerId);
  });
  const ports: CoreTableACKRoundsPorts = {
    readTable,
    findCoreProfiles: async () => ({ profiles: state.profiles }),
    identityIdForAddress: async (value) => BigInt(Number.parseInt(value.slice(2), 16)),
    selfIdentityId: async () => state.selfIdentity,
    selfPeerId: 'self',
    connectedPeers: () => [...connected],
    isConnected: (peerId) => connected.has(peerId),
    isQuarantined: (peerId) => quarantined.has(peerId),
    isAcceptedPeer: (peerId) => !notAccepted.has(peerId) && !quarantined.has(peerId),
    isACKCapable: (peerId, protocol) => !notCapable.has(peerId) && (protocol === PROTOCOL_STORAGE_ACK || !baseOnly.has(peerId)),
    connect,
    requestPhonebook: vi.fn(),
    log: (message, protocol) => { logs.push(`${protocol} ${message}`); },
    now: () => now,
  };
  const rounds = new CoreTableACKRounds(ports);
  const tables: ACKTableCandidateRanking[] = [];
  const resolveRound = vi.fn(async (peers: readonly string[], table: ACKTableCandidateRanking) => {
    tables.push(table);
    const eligible = peers.filter((peerId) => ports.isACKCapable(peerId, roundProtocol) && !notAccepted.has(peerId) && !quarantined.has(peerId));
    return selectCanonicalACKCandidatePeersWithDiagnostics({
      connectedPeers: peers,
      localCandidate: { peerId: 'self', available: state.localAvailable },
      ackCandidatePeerIds: options.allowlist,
      capability: { mode: 'require', corePeers: new Set(eligible) },
      protocol: PROTOCOL_STORAGE_ACK,
      table,
    });
  });
  const input = (overrides: Partial<CoreTableRoundInput> = {}): CoreTableRoundInput => {
    roundProtocol = overrides.protocol ?? PROTOCOL_STORAGE_ACK;
    return {
      protocol: roundProtocol,
      requiredACKs: 2,
      ackCandidatePeerIds: options.allowlist,
      localAvailable: state.localAvailable,
      resolveRound,
      ...overrides,
    };
  };
  return {
    state, connected, unreachable, vanishing, quarantined, notAccepted, notCapable, baseOnly, logs, readTable, connect, ports,
    rounds, tables, resolveRound, input, advance(ms: number) { now += ms; },
  };
}

function ack(peerId: string, identityId: bigint): CollectedACK {
  return { peerId, nodeIdentityId: identityId, signatureR: new Uint8Array(), signatureVS: new Uint8Array() };
}

function settlement(
  candidates: readonly string[],
  acks: CollectedACK[],
  outcomes: PeerOutcome[],
  options: { required?: number; identityVerified?: boolean } = {},
): ACKRoundSettlement {
  return {
    protocol: PROTOCOL_STORAGE_ACK, candidates, required: options.required ?? 2, acks,
    identityVerified: options.identityVerified ?? true, outcomes,
  };
}

describe('CoreTableACKRounds', () => {
  it('reserves probe time when other table dials use the entire dial budget', async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ members: 20, connected: [] });
      h.state.profiles = h.state.nodes.map(({ identityId }) => ({
        peerId: `core-${identityId}`, agentAddress: address(Number(identityId)),
      }));
      h.ports.now = () => Date.now();
      h.connect.mockImplementation(async peerId => {
        if (peerId === 'core-1') h.connected.add(peerId);
        else await new Promise<void>(() => {});
      });
      const selected = h.rounds.resolve(h.input({ resolveRound: (peers, table, signal) => {
        expect(signal.aborted).toBe(false);
        return h.resolveRound(peers, table);
      } }));
      await vi.advanceTimersByTimeAsync(15_001);
      expect((await selected)?.peers).toContain('core-1');
    } finally { vi.useRealTimers(); }
  });

  it('returns to connected discovery when the chain listing never completes', async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      h.readTable.mockImplementationOnce(() => new Promise(() => {}));
      const round = h.rounds.resolve(h.input());
      await vi.advanceTimersByTimeAsync(20_001);
      await expect(round).resolves.toBeUndefined();
      expect(h.connect).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('preserves cancellation during directory discovery and starts no late dials', async () => {
    const h = harness();
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const round = h.rounds.resolve({ ...h.input(), signal: controller.signal });
    controller.abort(reason);
    await expect(round).rejects.toBe(reason);
    await new Promise(resolve => setImmediate(resolve));
    expect(h.connect).not.toHaveBeenCalled();
  });

  it('can reach the replacement phonebook route for a previously verified identity', async () => {
    const h = harness({ members: 1, connected: [] });
    h.rounds.directory.learnACK(1n, 'retired');
    h.unreachable.add('retired');
    const selection = await h.rounds.resolve(h.input({ requiredACKs: 1 }));
    expect(selection?.peers).toContain('core-1');
    expect(selection?.peers).not.toContain('retired');
  });

  it('dials members it is not connected to, ranks them, and logs one line when the round is decided', async () => {
    const h = harness();
    h.unreachable.add('core-4');
    const selection = await h.rounds.resolve(h.input());
    expect(selection?.peers).toEqual(['core-1', 'core-2', 'core-3', 'unknown-core']);
    expect(h.connect.mock.calls.map(([peerId]) => peerId)).toEqual(['core-3', 'core-4']);
    expect(h.tables[0]).toMatchObject({
      members: new Set(['core-1', 'core-2', 'core-3', 'core-4']),
      dialed: new Set(['core-3']),
      stakeRank: new Map([['core-1', 0], ['core-2', 1], ['core-3', 2], ['core-4', 3]]),
    });
    expect(h.ports.requestPhonebook).toHaveBeenCalledTimes(1);

    h.rounds.settle(settlement(selection!.peers, [ack('core-1', 1n), ack('core-3', 3n)], [
      { peerId: 'core-1', reason: 'ACK' },
      { peerId: 'core-2', reason: 'STORAGE_ACK_DECLINE:CORE_TEMPORARILY_UNAVAILABLE' },
      { peerId: 'core-3', reason: 'ACK:chain-event' },
      { peerId: 'unknown-core', reason: 'no_response' },
    ]));
    expect(h.logs).toEqual([
      `${PROTOCOL_STORAGE_ACK} [ACKCollector] Sharding-table round (protocol=${PROTOCOL_STORAGE_ACK}): table=5 ` +
      'resolved=4 unresolved=1 connected=2 dialed=1 admitted=3 capable=3 asked=4 acked=2/2 ' +
      'declined={CORE_TEMPORARILY_UNAVAILABLE:1} failed=0 notAsked=2 unreachable=4:dial-failed,5:unresolved',
    ]);
    // A round is logged once, however often it is reported.
    h.rounds.settle(settlement(selection!.peers, [], []));
    expect(h.logs).toHaveLength(1);
  });

  it('ranks recent ACK signers first until they fail or their ACK grows old', async () => {
    const h = harness();
    const first = await h.rounds.resolve(h.input());
    h.rounds.settle(settlement(first!.peers, [ack('core-3', 3n), ack('core-1', 1n)], [
      { peerId: 'core-1', reason: 'ACK' }, { peerId: 'core-2', reason: 'TRANSPORT_ERROR' },
      { peerId: 'core-3', reason: 'ACK' }, { peerId: 'unknown-core', reason: 'no_response' },
    ]));
    expect((await h.rounds.resolve(h.input()))?.peers).toEqual(['core-1', 'core-3', 'core-2', 'core-4', 'unknown-core']);
    h.advance(1);
    // core-1 had no answer this time: that is not a failure.
    h.rounds.settle(settlement(['core-3', 'core-1'], [], [
      { peerId: 'core-3', reason: 'STORAGE_ACK_DECLINE:NO_DATA_IN_SWM' }, { peerId: 'core-1' },
    ]));
    expect((await h.rounds.resolve(h.input()))?.peers).toEqual(['core-1', 'core-2', 'core-3', 'core-4', 'unknown-core']);
    expect([...h.tables.at(-1)!.ackHealthy]).toEqual(['core-1']);
    h.advance(ACK_HEALTHY_WINDOW_MS + 1);
    await h.rounds.resolve(h.input());
    expect(h.tables.at(-1)!.ackHealthy.size).toBe(0);
  });

  it('learns which peer answers for an identity only from verified ACKs', async () => {
    const h = harness();
    const peerOf = async (identityId: bigint) => (await h.rounds.directory.snapshot()).members
      .find((member) => member.identityId === identityId);
    h.rounds.settle(settlement(['unknown-core'], [ack('unknown-core', 5n)], [], { identityVerified: false }));
    expect((await peerOf(5n))?.peerId).toBeUndefined();
    h.rounds.settle(settlement(['unknown-core'], [ack('unknown-core', 5n)], []));
    expect(await peerOf(5n)).toMatchObject({ peerId: 'unknown-core', source: 'ack' });
  });

  it('falls back to connected Cores when no table was ever read', async () => {
    const h = harness();
    h.state.readFails = true;
    expect(await h.rounds.resolve(h.input())).toBeUndefined();
    expect(h.logs).toEqual([
      `${PROTOCOL_STORAGE_ACK} [ACKCollector] Sharding table unavailable, asking connected Cores only: chain read failed`,
    ]);
    expect(h.resolveRound).not.toHaveBeenCalled();
  });

  it('reads the chain again before a round on a cached table is left short of quorum', async () => {
    const h = harness();
    await h.rounds.resolve(h.input());
    expect(h.readTable).toHaveBeenCalledTimes(1);
    // Nothing new on the chain: the round keeps its single discovery pass.
    await h.rounds.resolve(h.input({ requiredACKs: 9 }));
    expect(h.readTable).toHaveBeenLastCalledWith(true);
    expect(h.resolveRound).toHaveBeenCalledTimes(2);
    // A member joined after the cached read.
    h.state.nodes = [...h.state.nodes, { identityId: 6n, stake: 1n }];
    h.state.profiles = [...h.state.profiles, { peerId: 'core-6', agentAddress: address(6) }];
    const selection = await h.rounds.resolve(h.input({ requiredACKs: 9 }));
    expect(h.resolveRound).toHaveBeenCalledTimes(4);
    expect(selection?.peers).toContain('core-6');
    expect(h.connect).toHaveBeenLastCalledWith('core-6', expect.any(Number));
  });

  it('reads the table again after a round that missed quorum', async () => {
    const h = harness();
    const selection = await h.rounds.resolve(h.input());
    await h.rounds.resolve(h.input());
    expect(h.readTable).toHaveBeenCalledTimes(1);
    h.rounds.settle(settlement(selection!.peers, [ack('core-1', 1n)], [{ peerId: 'core-1', reason: 'ACK' }]));
    await h.rounds.resolve(h.input());
    expect(h.readTable).toHaveBeenCalledTimes(2);
  });

  it('names why each member was not asked', async () => {
    const h = harness({ members: 9, connected: ['core-1', 'core-2', 'core-3'], allowlist: ['core-1', 'core-2', 'core-3', 'core-4'] });
    h.state.profiles = [
      ...h.state.profiles,
      { peerId: 'core-6', agentAddress: address(6) },
      { peerId: 'core-7', agentAddress: address(7) },
    ];
    h.state.selfIdentity = 9n;
    h.notAccepted.add('core-2');
    h.notCapable.add('core-3');
    h.quarantined.add('core-4');
    const selection = await h.rounds.resolve(h.input());
    expect(selection?.peers).toEqual(['core-1']);
    // Allowlisted members only are dialed, and a quarantined one not at all.
    expect(h.connect).not.toHaveBeenCalled();
    h.rounds.settle(settlement(selection!.peers, [ack('core-1', 1n)], [{ peerId: 'core-1', reason: 'ACK' }], { required: 1 }));
    expect(h.logs.at(-1)).toContain(
      'notAsked=8 unreachable=2:not-admitted,3:no-ack-protocol,4:quarantined,5:unresolved,6:not-allowlisted,' +
      '7:not-allowlisted,8:unresolved,9:no-ack-protocol',
    );
  });

  it('caps the members it names in the log', async () => {
    const h = harness({ members: 20, connected: [] });
    h.state.profiles = [];
    const selection = await h.rounds.resolve(h.input());
    h.rounds.settle(settlement(selection!.peers, [], [], { required: 2 }));
    expect(h.logs.at(-1)).toMatch(/notAsked=20 unreachable=(\d+:unresolved,){15}16:unresolved,\+4$/);
  });

  it('reports a quarantined member that is still connected, and one whose new connection is gone', async () => {
    const h = harness({ connected: ['core-1', 'core-2', 'core-3'] });
    h.quarantined.add('core-2');
    h.notAccepted.add('core-3');
    h.vanishing.add('core-4');
    const selection = await h.rounds.resolve(h.input());
    expect(selection?.peers).toEqual(['core-1']);
    h.rounds.settle(settlement(selection!.peers, [], []));
    expect(h.logs.at(-1)).toContain('dialed=1 admitted=1 capable=1');
    expect(h.logs.at(-1)).toContain('unreachable=2:quarantined,3:not-admitted,4:dial-failed,5:unresolved');
  });

  it('counts a member as capable only for the protocol of its round', async () => {
    const h = harness({ connected: ['core-1', 'core-2', 'core-3', 'core-4'] });
    h.baseOnly.add('core-2');
    const selection = await h.rounds.resolve(h.input({ protocol: PROTOCOL_STORAGE_ACK_V2 }));
    expect(selection?.peers).toEqual(['core-1', 'core-3', 'core-4']);
    h.rounds.settle(settlement(selection!.peers, [], []));
    expect(h.logs.at(-1)).toContain(`${PROTOCOL_STORAGE_ACK_V2} [ACKCollector] Sharding-table round (protocol=${PROTOCOL_STORAGE_ACK_V2})`);
    expect(h.logs.at(-1)).toContain('connected=4 dialed=0 admitted=4 capable=3 asked=3');
    expect(h.logs.at(-1)).toContain('unreachable=2:no-ack-protocol,5:unresolved');
  });

  it('keeps one table source per agent and chain', () => {
    const host = {};
    const create = vi.fn(() => harness().rounds);
    expect(peekCoreTableACKRounds(host, 'mock:1')).toBeUndefined();
    const first = coreTableACKRoundsFor(host, 'mock:1', create);
    expect(coreTableACKRoundsFor(host, 'mock:1', create)).toBe(first);
    expect(coreTableACKRoundsFor(host, 'mock:2', create)).not.toBe(first);
    expect(peekCoreTableACKRounds(host, 'mock:1')).toBe(first);
    expect(create).toHaveBeenCalledTimes(2);
  });
});
