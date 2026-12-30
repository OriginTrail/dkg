// SPDX-License-Identifier: Apache-2.0
/**
 * How long a graph is searched for assets that no peer has, while peers come and go. The recovery pass,
 * the scan and the memory are the node's own, over a simulated clock; the peers and the chain are stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_STORAGE_ACK } from '@origintrail-official/dkg-core';
import { reconcileContextGraph } from '../src/chain-reconciler.js';
import { unaskedOrdinals } from '../src/internal/vm-recovery-asked-peers.js';
import { buildReconciledKnowledgeAssetUal } from '../src/ka-identity.js';
import { createCursorState } from '../src/reconcile-cursor.js';
import { VM_MISSING_ASSET_FRESH_MS as HOUR } from '../src/vm-recovery-missing-assets.js';
import { EXACT_BATCH_STREAM_PROTOCOL } from '../src/sync/exact-batch-stream-contract.js';
import { createVmRecoveryHostHarness, type VmRecoveryFetchAnswer } from './_helpers/vm-recovery-host.js';

const CG = '0x0000000000000000000000000000000000000001/asked-peers';
const MINUTE = 60_000;
const peer = (index: number) => `12D3KooWPeer${String(index).padStart(3, '0')}`;
const agents: Array<{ stop(): Promise<void> }> = [];

beforeEach(() => {
  vi.stubEnv('DKG_EXACT_BATCH_STREAM_ENABLED', '0');
  vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(agents.splice(0).map((agent) => agent.stop()));
});

interface Network {
  /** Missing assets of the graph. */
  readonly assets: number;
  /** Whether the first walk left the asset without an answer. The others rest. */
  readonly leftOver: (ordinal: number) => boolean;
  readonly peers: number;
  readonly answer?: (peerId: string, ordinal: number, elapsedMs: number) => VmRecoveryFetchAnswer;
  /** So many of the peers, the first ones, are Cores with the exact batch stream. */
  readonly streams?: number;
  /** The peers that are connected then; all of them by default. */
  readonly connectedAt?: (elapsedMs: number) => readonly string[];
}

/** A Core that has walked over the graph once since its start, some hours ago. */
async function network({ assets, leftOver, peers, answer = () => 'clean-absent', streams = 0, connectedAt }: Network) {
  const all = Array.from({ length: peers }, (_, index) => peer(index));
  const asked: Array<{ at: number; peerId: string; ordinal: number }> = [];
  let startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  const target = (ordinal: number) => ({
    localCgId: CG, onChainCgId: '1', ordinal, kaId: String(ordinal), merkleRoot: 'root', reason: 'no-swm' as const,
    ual: buildReconciledKnowledgeAssetUal('mock:31337', '0x0000000000000000000000000000000000000001', BigInt(ordinal + 1)),
  });
  const h = await createVmRecoveryHostHarness({
    name: 'VmAskedPeers', localCgId: CG, peers: all, targetCount: assets, sizingUnavailable: true, targetForOrdinal: target,
    onFetch: (peerId, [{ ordinal }], recovered) => {
      asked.push({ at: elapsed(), peerId, ordinal });
      vi.setSystemTime(Date.now() + 1_400);
      const given = answer(peerId, ordinal, elapsed());
      if (given === 'found') recovered.add(ordinal);
      return given;
    },
  });
  agents.push(h.agent);
  h.agent['log'].info = () => undefined; // Tens of thousands of lines otherwise.
  h.internals.resolveCuratorPeerIdsForCg = async () => ({ peerIds: [], curatorIsLocal: false, legacyTripleResolved: false });
  h.internals.preferredSyncPeers.clear();
  if (streams > 0) {
    vi.stubEnv('DKG_EXACT_BATCH_STREAM_ENABLED', '1');
    const cores = all.slice(0, streams);
    for (const peerId of cores) h.internals.peerCapabilityRegistry.observe(peerId, { source: 'identify-snapshot', protocols: [PROTOCOL_STORAGE_ACK] });
    h.agent.getPeerProtocols = async (peerId) => cores.includes(peerId) ? [EXACT_BATCH_STREAM_PROTOCOL] : [];
    h.agent.resolveRegisteredContextGraphAuthority = async () => ({ kind: 'public', onChainId: '1' }) as never;
  }
  const begin = Date.now();
  h.internals.vmReconcileRotationNow = () => Date.now() - begin;
  const policy = h.internals.vmReconcileRotationPolicy;
  for (let ordinal = 0; ordinal < assets; ordinal += 1) {
    if (leftOver(ordinal)) continue;
    policy['missing']!.noteAsked(target(ordinal), peer(0));
    policy['missing']!.noteMissing(target(ordinal), peer(0));
  }
  vi.setSystemTime(Date.now() + 4 * HOUR);
  startedAt = Date.now();
  h.internals.node.libp2p.getConnections = () => (connectedAt?.(elapsed()) ?? all).map((peerId) => ({ remotePeer: { toString: () => peerId } }));
  const cursor = createCursorState(0);
  const { restingOrdinals, maxOrdinalsPerPass } = h.agent.createVmReconcileDeps(CG, 0,
    { kind: 'subscription', onChainId: '1', cursor, sub: {} } as unknown as Parameters<typeof h.agent.createVmReconcileDeps>[2]);
  const pass = () => reconcileContextGraph({
    restingOrdinals, maxOrdinalsPerPass, getKCCount: async () => assets, getHeadBlock: async () => 100,
    reconcileOrdinal: (cg, onChainCgId, ordinal, head) => h.internals.reconcileChainOrdinal(cg, onChainCgId, ordinal, head),
    recoverPendingOrdinals: (cg, onChainCgId, targets, head) => h.internals.recoverVmReconcileBatch(cg, onChainCgId, targets, head, () => true),
    persistWatermark: () => {}, confirmationDepth: 0, log: () => {},
  }, cursor, CG, 1n);
  const runUntil = async (untilMs: number) => {
    while (elapsed() < untilMs) {
      const { shouldContinueImmediately } = await pass();
      vi.setSystemTime(Date.now() + (shouldContinueImmediately ? 2_200 : MINUTE));
    }
  };
  const inHour = (hour: number) => asked.filter(({ at }) => at >= (hour - 1) * HOUR && at < hour * HOUR).length;
  return { asked, recovered: h.recovered, runUntil, inHour };
}

/** Which assets the first walk left over: `count` of them in blocks of `block`, at random places. */
function leftOver(assets: number, count: number, block: number): (ordinal: number) => boolean {
  const found = new Set<number>();
  for (let seed = 7_920; found.size < count;) {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    const first = Math.floor(seed / 2_147_483_648 * assets / block) * block;
    for (let ordinal = first; ordinal < Math.min(first + block, assets) && found.size < count; ordinal += 1) found.add(ordinal);
  }
  return (ordinal) => found.has(ordinal);
}
const connected = (count: number, away: number) => Array.from({ length: count }, (_, index) => peer(index)).filter((_, index) => index !== away);
/** One peer after the other of the second half is away for so long. */
const leavingInTurn = (count: number, everyMs: number) => (elapsedMs: number) =>
  connected(count, Math.floor(count / 2) + Math.floor(elapsedMs / everyMs) % Math.ceil(count / 2));
/** Always the same peer is away for half of the time. */
const comingAndGoing = (count: number, everyMs: number) => (elapsedMs: number) =>
  connected(count, Math.floor(2 * elapsedMs / everyMs) % 2 === 1 ? count - 1 : -1);

type Net = Awaited<ReturnType<typeof network>>;
/** How often the peer that was asked most for one and the same asset was asked for it. */
function mostAtOnePeer({ asked }: Net, counts: (peerId: string) => boolean = () => true): number {
  const times = new Map<string, number>();
  for (const { ordinal, peerId } of asked) if (counts(peerId)) times.set(`${ordinal} ${peerId}`, (times.get(`${ordinal} ${peerId}`) ?? 0) + 1);
  return Math.max(...times.values());
}
const assetsAsked = ({ asked }: Net, before: number) => new Set(asked.filter(({ at }) => at < before).map(({ ordinal }) => ordinal));

/** The sizes are those of three nodes that searched for more than twelve hours. */
const LEFT_BY_CHANCE = { assets: 892, peers: 58, left: leftOver(892, 50, 1), connectedAt: leavingInTurn(58, 2 * MINUTE) };
const LEFT_IN_BLOCKS = { assets: 1_099, peers: 22, left: leftOver(1_099, 235, 10), connectedAt: leavingInTurn(22, 4 * MINUTE) };
const ONE_PEER_COMES_AND_GOES = { assets: 1_118, peers: 17, left: leftOver(1_118, 300, 10), connectedAt: comingAndGoing(17, 2.3 * MINUTE) };

describe('what the first walk over a graph left over', () => {
  it.each([
    ['fifty by chance, with 58 peers of which one leaves every two minutes', LEFT_BY_CHANCE],
    ['235 in blocks, with 22 peers of which one leaves every four minutes', LEFT_IN_BLOCKS],
    ['300 in blocks, with 17 peers of which one comes and goes', ONE_PEER_COMES_AND_GOES],
  ])('is searched for at the ordinary pace for an hour, and in turns after that: %s', async (_name, { left, ...options }) => {
    const net = await network({ ...options, leftOver: left });
    await net.runUntil(5 * HOUR);
    const every = Array.from({ length: options.assets }, (_, ordinal) => ordinal).filter(left);
    const inFirstHour = assetsAsked(net, HOUR);
    expect(every.filter((ordinal) => !inFirstHour.has(ordinal))).toEqual([]);
    // The last ones had their first answer some minutes after the first ones.
    expect(net.inHour(2)).toBeLessThan(550);
    for (const hour of [3, 4, 5]) expect(net.inHour(hour), `questions in hour ${hour}`).toBeLessThanOrEqual(250);
  }, 60_000);

  it('is asked for at one peer after the other, also when some leave meanwhile', async () => {
    const { left, ...options } = LEFT_BY_CHANCE;
    const net = await network({ ...options, leftOver: left });
    await net.runUntil(HOUR);
    expect(mostAtOnePeer(net)).toBe(1);
  }, 60_000);

  it('is found at the one peer that has it, nearly always within the hour', async () => {
    const { left, ...options } = LEFT_BY_CHANCE;
    const held = Array.from({ length: options.assets }, (_, ordinal) => ordinal).filter((ordinal) => left(ordinal) && ordinal % 3 === 0);
    const net = await network({ ...options, leftOver: left,
      answer: (peerId, ordinal) => held.includes(ordinal) && peerId === peer(ordinal * 7 % 29) ? 'found' : 'clean-absent' });
    await net.runUntil(HOUR);
    expect(held).toHaveLength(12);
    // An hour has room for about two thirds of the peers. The others have their turns later.
    expect(net.recovered.size).toBeGreaterThanOrEqual(10);
  }, 60_000);

  it.each<[string, Partial<Network>]>([
    ['a third of the peers give no answer', { answer: (peerId) => Number(peerId.slice(-3)) % 3 === 1 ? 'incomplete' : 'clean-absent' }],
    ['the Cores with the stream are always busy', { streams: 3,
      answer: (peerId) => Number(peerId.slice(-3)) < 3 ? { disposition: 'incomplete', streamOutcome: 'responder-busy' } : 'clean-absent' }],
  ])('rests after the hour also when %s', async (_name, options) => {
    const net = await network({ assets: 892, peers: 22, leftOver: LEFT_BY_CHANCE.left, connectedAt: leavingInTurn(22, 2 * MINUTE), ...options });
    await net.runUntil(4 * HOUR);
    for (const hour of [3, 4]) expect(net.inHour(hour), `questions in hour ${hour}`).toBeLessThanOrEqual(250);
    const inFirstHour = assetsAsked(net, HOUR);
    for (let ordinal = 0; ordinal < 892; ordinal += 1) if (LEFT_BY_CHANCE.left(ordinal)) expect(inFirstHour.has(ordinal)).toBe(true);
  }, 60_000);

  it('is asked for at once at a peer that comes back with it', async () => {
    const back = 30 * MINUTE;
    const net = await network({ assets: 10, peers: 17, leftOver: () => true,
      connectedAt: (at) => connected(17, at >= 5 * MINUTE && at < back ? 9 : -1),
      answer: (peerId, _ordinal, at) => peerId === peer(9) && at >= back ? 'found' : 'clean-absent' });
    await net.runUntil(back);
    expect(net.asked.some(({ peerId }) => peerId === peer(9))).toBe(true);
    await net.runUntil(back + 5 * MINUTE);
    expect(net.recovered.size).toBe(10);
  });
});

describe('a graph in which nothing was asked for yet', () => {
  it('is asked for as often as ever while no peer leaves: six rounds in the first hour', async () => {
    const net = await network({ assets: 10, peers: 17, leftOver: () => true });
    await net.runUntil(HOUR);
    expect(mostAtOnePeer(net)).toBe(6);
    expect(net.asked).toHaveLength(6 * 17 * 10);
  });

  it('is asked for at most half as often as before while a peer comes and goes', async () => {
    const net = await network({ assets: 10, peers: 17, leftOver: () => true, connectedAt: comingAndGoing(17, 2.3 * MINUTE) });
    await net.runUntil(HOUR);
    // It used to be 27 times, because each time all of them were asked again.
    expect(mostAtOnePeer(net)).toBeLessThanOrEqual(13);
  });
});

describe('where the scan goes on', () => {
  const targets = [10, 11, 12, 13].map((ordinal) => ({ ordinal }));
  const entry = (ordinal: number, inTurns = false) => ({ target: { ordinal }, record: inTurns ? { inTurns: true as const } : {} });

  it('does not go back for a turn that others left no room for', () => {
    const eligible = [entry(12), entry(13), entry(10, true), entry(11, true)];
    expect(unaskedOrdinals(targets, eligible, new Set([12]))).toEqual({ any: 10, next: 13 });
    expect(unaskedOrdinals(targets, eligible, new Set([12, 13]))).toEqual({ any: 10, next: undefined });
  });

  it('goes back for a turn when there were only turns', () => {
    expect(unaskedOrdinals(targets, [entry(10, true), entry(11, true)], new Set([10]))).toEqual({ any: 11, next: 11 });
    expect(unaskedOrdinals(targets, [entry(10, true)], new Set([10]))).toEqual({ any: undefined, next: undefined });
  });

  it('goes on in the order of the graph, and at an asset without a record too', () => {
    expect(unaskedOrdinals(targets, [entry(13), { target: { ordinal: 11 } }], new Set())).toEqual({ any: 11, next: 11 });
  });
});
