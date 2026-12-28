// SPDX-License-Identifier: Apache-2.0
/**
 * An asset that no asked peer has is asked for less and less, and a fresh one
 * as before. The recovery pass and the scan are the real ones, over a simulated
 * clock; the peers, the chain and the local look at one position are stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_STORAGE_ACK, createOperationContext } from '@origintrail-official/dkg-core';
import { reconcileContextGraph } from '../src/chain-reconciler.js';
import { PEER_AGENTS_MAX_PEERS, PEER_AGENTS_READ_AGAIN_MS, PEER_AGENTS_RETRY_MS, VmRecoveryPeerAgents } from '../src/internal/vm-recovery-peer-agents.js';
import { DeferredVmSweeps } from '../src/internal/vm-reconcile-deferred-sweeps.js';
import { createCursorState } from '../src/reconcile-cursor.js';
import { VmRecoveryRotationPolicy } from '../src/vm-recovery-rotation-policy.js';
import { buildReconciledKnowledgeAssetUal } from '../src/ka-identity.js';
import {
  VM_MISSING_ASSET_FRESH_MS as HOUR, VM_MISSING_ASSET_MAX_PAUSE_MS as MAX_PAUSE, VM_MISSING_ASSET_UNDECIDED_PAUSE_MS as UNDECIDED_PAUSE,
  VM_MISSING_ASSET_FOUND_QUESTIONS as FOUND_QUESTIONS, VM_MISSING_ASSET_FOUND_QUESTIONS_PER_PASS as IN_ONE_PASS, VM_MISSING_ASSET_TURN_MS as TURN,
  VmRecoveryMissingAssets, connectedPeerIds, withStoredAssets,
} from '../src/vm-recovery-missing-assets.js';
import { EXACT_BATCH_STREAM_PROTOCOL } from '../src/sync/exact-batch-stream-contract.js';
import { createVmRecoveryHostHarness, type VmRecoveryFetchAnswer } from './_helpers/vm-recovery-host.js';

const CG = '0x0000000000000000000000000000000000000001/missing-assets';
const MINUTE = 60_000;
const ASSETS = '0x0000000000000000000000000000000000000001';
const CURATOR = '12D3KooWAACurator';
const EIGHT_PEERS = [CURATOR, ...Array.from({ length: 7 }, (_, index) => `12D3KooWPeer${index}`)];
const PEERS = EIGHT_PEERS;
const BUSY = { disposition: 'incomplete', streamOutcome: 'responder-busy' } as const;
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

/** Missing assets, a sweep every minute, and what each peer answers at a given time, after `answerMs`. `streams` have the exact batch stream. */
async function network(
  answer: (peerId: string, elapsedMs: number, ordinal: number) => VmRecoveryFetchAnswer = () => 'clean-absent',
  { peers: PEERS = EIGHT_PEERS, streams = [], assets = 1, answerMs = () => 0, authorOf }: {
    peers?: readonly string[]; streams?: readonly string[]; assets?: number; answerMs?: (peerId: string) => number;
    authorOf?: (ordinal: number) => string;
  } = {},
) {
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  const connected = new Set(PEERS);
  const unready = new Set<string>();
  const asked: Array<{ at: number; peerId: string; ordinal: number }> = [];
  let looks = 0;
  const h = await createVmRecoveryHostHarness({
    name: 'VmMissingAssets', localCgId: CG, peers: PEERS, targetCount: assets, sizingUnavailable: true,
    targetForOrdinal: (ordinal) => ({ localCgId: CG, onChainCgId: '1', ordinal, kaId: String(ordinal),
      merkleRoot: 'root', reason: 'no-swm' as const, ual: authorOf ? `did:dkg:mock:31337/${authorOf(ordinal)}/${ordinal + 1}` : buildReconciledKnowledgeAssetUal('mock:31337', ASSETS, BigInt(ordinal + 1)) }),
    onFetch: (peerId, targets, recovered) => {
      asked.push({ at: elapsed(), peerId, ordinal: targets[0]!.ordinal });
      vi.setSystemTime(Date.now() + answerMs(peerId));
      const given = answer(peerId, elapsed(), targets[0]!.ordinal);
      if (given === 'found') for (const target of targets) recovered.add(target.ordinal);
      return given;
    },
  });
  agents.push(h.agent);
  h.internals.node.libp2p.getConnections = () => [...connected].map((peerId) => ({ remotePeer: { toString: () => peerId } }));
  h.internals.resolveCuratorPeerIdsForCg = async () => ({ peerIds: [CURATOR], curatorIsLocal: false, legacyTripleResolved: false });
  h.internals.waitForSyncProtocol = async (peer) => !unready.has(peer.toString());
  h.internals.vmReconcileRotationNow = () => elapsed();
  if (streams.length > 0) {
    vi.stubEnv('DKG_EXACT_BATCH_STREAM_ENABLED', '1');
    for (const peerId of streams) h.internals.peerCapabilityRegistry.observe(peerId, { source: 'identify-snapshot', protocols: [PROTOCOL_STORAGE_ACK] });
    h.agent.getPeerProtocols = async (peerId) => streams.includes(peerId) ? [EXACT_BATCH_STREAM_PROTOCOL] : [];
    h.agent.resolveRegisteredContextGraphAuthority = async () => ({ kind: 'public', onChainId: '1' }) as never;
  }
  // The scan takes the pause from the hook that the agent itself hands to it.
  const target = { kind: 'subscription', onChainId: '1', cursor: createCursorState(0), sub: {} } as unknown as
    Parameters<typeof h.agent.createVmReconcileDeps>[2];
  const { restingOrdinals, maxOrdinalsPerPass } = h.agent.createVmReconcileDeps(CG, 0, target);
  const operatorDeps = h.agent.createVmReconcileDeps(CG, 0, target, undefined, {
    identityCursor: createCursorState(0), persistWatermark: () => {}, everyAsset: true,
  });
  const cursor = createCursorState(0);
  let count = assets;
  const pass = (byOperator = false) => reconcileContextGraph({
    restingOrdinals: byOperator ? operatorDeps.restingOrdinals : restingOrdinals, maxOrdinalsPerPass,
    getKCCount: async () => count, getHeadBlock: async () => 100,
    reconcileOrdinal: (cg, onChainCgId, ordinal, head) => { looks += 1; return h.internals.reconcileChainOrdinal(cg, onChainCgId, ordinal, head); },
    recoverPendingOrdinals: (cg, onChainCgId, targets, head) => h.internals.recoverVmReconcileBatch(cg, onChainCgId, targets, head, () => true),
    persistWatermark: () => {}, confirmationDepth: 0, log: () => {},
  }, cursor, CG, 1n);
  const runUntil = async (untilMs: number, beforeSweep: () => void = () => {}) => {
    while (elapsed() < untilMs) {
      beforeSweep();
      for (let slice = 0; slice < 20 && (await pass()).shouldContinueImmediately; slice += 1);
      vi.setSystemTime(Date.now() + MINUTE);
    }
  };
  return { h, asked, connected, unready, recovered: h.recovered, looks: () => looks, runUntil, pass, setCount: (next: number) => { count = next; } };
}

/** The same node without the memory of missing assets. */
function atTheOrdinaryPace() {
  vi.spyOn(VmRecoveryMissingAssets.prototype, 'asksInTurns').mockReturnValue(false);
  vi.spyOn(VmRecoveryMissingAssets.prototype, 'plannedPeers').mockReturnValue(undefined);
  vi.spyOn(VmRecoveryMissingAssets.prototype, 'rests').mockReturnValue(false);
}

describe('an asset that no peer has', () => {
  it('is asked for a few times a day after the first hour, with as few looks at the store and the chain', async () => {
    const quiet = await network();
    await quiet.runUntil(24 * HOUR);
    atTheOrdinaryPace();
    const before = await network();
    await before.runUntil(24 * HOUR);

    const later = quiet.asked.filter(({ at }) => at > 2 * HOUR);
    // At most one round over all peers after 2, 3, 4.5, 6.75, 10, 15 and 21 hours, or so.
    expect(later.length).toBeLessThanOrEqual(7 * PEERS.length);
    expect(quiet.asked.length).toBeLessThan(before.asked.length / 5);
    expect(quiet.looks()).toBeLessThan(before.looks() / 5);
    // Each round asks every peer once.
    for (const asked of [PEERS, later.map(({ peerId }) => peerId)]) expect(new Set(asked)).toEqual(new Set(PEERS));
    expect(later.length % PEERS.length).toBe(0);
  }, 60_000);

  it.each([['without', []], ['with', PEERS.slice(2)]])('is asked for exactly as before in the first hour, %s stream Cores', async (_name, streams) => {
    // A peer joins every ten minutes: the ordinary backoff depends on what the others said.
    const joining = (net: Awaited<ReturnType<typeof network>>) => {
      let sweep = 0;
      for (const peerId of PEERS.slice(3)) net.connected.delete(peerId);
      return () => { if (++sweep % 10 === 0) net.connected.add(PEERS[2 + sweep / 10]!); };
    };
    const quiet = await network(undefined, { streams });
    const missing = vi.spyOn(VmRecoveryRotationPolicy.prototype, 'settle');
    await quiet.runUntil(HOUR, joining(quiet));
    // Over the stream "missing" was no proof for the ordinary backoff.
    for (const [, peerId, disposition] of missing.mock.calls) {
      if (peerId !== undefined) expect(disposition).toBe(streams.includes(peerId) ? 'incomplete' : 'clean-absent');
    }
    atTheOrdinaryPace();
    const before = await network(undefined, { streams });
    await before.runUntil(HOUR, joining(before));
    expect(quiet.asked.length).toBeGreaterThan(PEERS.length);
    expect(quiet.asked).toEqual(before.asked);
  });

  it('keeps its pause when peers come and go', async () => {
    const quiet = await network();
    let sweep = 0;
    await quiet.runUntil(24 * HOUR, () => {
      sweep += 1;
      const peerId = PEERS[1 + sweep % 7]!;
      if (!quiet.connected.delete(peerId)) quiet.connected.add(peerId);
    });
    expect(quiet.asked.filter(({ at }) => at > 2 * HOUR).length).toBeLessThanOrEqual(7 * PEERS.length);
  }, 60_000);

  const many = (count: number) => [CURATOR, ...Array.from({ length: count - 1 }, (_, index) => `12D3KooWPeer${index}`)];
  it.each([[5, 14], [30, 14], [30, 2]])('is found by the end of the pause when the last of %i peers has it after %i h', async (count, hours) => {
    const peers = many(count), holder = peers.at(-1)!;
    const net = await network((peerId, elapsed) => peerId === holder && elapsed >= hours * HOUR ? 'found' : 'clean-absent', { peers });
    await net.runUntil(hours * HOUR + Math.min(MAX_PAUSE, hours * HOUR / 2) + 3 * MINUTE);
    expect(net.recovered.has(0)).toBe(true);
  }, 60_000);

  it('is found on a node without the stream that comes later, while Cores with it are connected', async () => {
    const edge = PEERS[7]!, streams = PEERS.slice(1, 6);
    const net = await network((peerId) => peerId === edge ? 'found' : 'clean-absent', { peers: [...streams, edge], streams });
    net.connected.delete(edge); net.connected.delete(CURATOR); net.unready.add(CURATOR);
    await net.runUntil(5 * HOUR);
    expect(net.recovered.has(0)).toBe(false);
    net.connected.add(edge);
    await net.runUntil(8 * HOUR);
    expect(net.recovered.has(0)).toBe(true);
  }, 60_000);

  it('is asked for at once when the curator comes without the stream, and rests again when it lacks the asset', async () => {
    const streams = PEERS.slice(1);
    for (const has of [true, false]) {
      const net = await network((peerId) => has && peerId === CURATOR ? 'found' : 'clean-absent', { streams });
      net.connected.delete(CURATOR); net.unready.add(CURATOR);
      await net.runUntil(5 * HOUR);
      const asked = net.asked.length;
      net.unready.delete(CURATOR); net.connected.add(CURATOR);
      await net.runUntil(5 * HOUR + 10 * MINUTE);
      expect(net.recovered.has(0)).toBe(has);
      expect(net.asked.slice(asked).filter(({ peerId }) => peerId === CURATOR)).toHaveLength(1);
    }
  }, 60_000);

  // A private graph is fetched over a protocol that cannot say BUSY: its curator just gives no answer.
  it.each([
    [1, 'gives no answer', 70], [1, 'gives no answer', 180], [4, 'gives no answer', 120], [1, 'is busy', 120], [6, 'is busy', 120],
  ] as const)('is fetched among %i others from a holder that %s for %i min', async (others, what, minutes) => {
    const peers = PEERS.slice(0, others + 1), holder = PEERS[others]!;
    const net = await network((peerId, elapsed) => peerId !== holder ? 'clean-absent'
      : elapsed >= minutes * MINUTE ? 'found' : what === 'is busy' ? BUSY : 'incomplete',
    { peers, streams: what === 'is busy' ? peers : [] });
    net.h.internals.preferredSyncPeers.set(CG, CURATOR);
    await net.runUntil(minutes * MINUTE + UNDECIDED_PAUSE + 2 * MINUTE);
    expect(net.recovered.has(0)).toBe(true);
  }, 60_000);

  it('is asked for in turns among many others, and a peer that gets them all delivers them at the ordinary pace', async () => {
    const assets = 300, late = 6 * HOUR, holder = PEERS[7]!;
    const net = await network((peerId, elapsed, ordinal) => ordinal >= assets ? 'found'
      : peerId === holder && elapsed >= late ? 'found' : peerId === PEERS[1] ? BUSY : 'clean-absent',
    { streams: PEERS, assets: assets + 2, answerMs: () => 2_500 });
    net.setCount(assets);
    await net.runUntil(5 * HOUR);
    const asked = net.asked.length, looks = net.looks();
    await net.runUntil(late - 15 * MINUTE);
    // Four questions a minute, and hardly more looks.
    expect(net.asked.length - asked).toBeLessThanOrEqual(4 * 45 + 20);
    expect(net.looks() - looks).toBeLessThanOrEqual(6 * 45 + 30);
    // Every peer that answers had its turn in that time, with a different asset each time.
    const turns = net.asked.slice(asked).filter(({ peerId }) => peerId !== PEERS[1]).map(({ peerId, ordinal }) => `${peerId} ${ordinal}`);
    expect(new Set(turns).size).toBe(turns.length);
    expect(new Set(turns.map((turn) => turn.split(' ')[0])).size).toBe(7);
    // What was saved up in five minutes goes out in one sweep.
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    const before = net.asked.length;
    while ((await net.pass()).shouldContinueImmediately);
    expect(net.asked.length - before).toBeGreaterThanOrEqual(20);
    // A fresh asset does not wait for them, nor for the time between two sweeps.
    net.setCount(assets + 1);
    await net.pass();
    expect([...net.recovered]).toEqual([assets]);
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    net.setCount(assets + 2);
    await net.pass();
    expect([...net.recovered]).toEqual([assets, assets + 1]);
    await net.runUntil(late + 45 * MINUTE);
    expect(net.recovered.size).toBe(assets + 2);
  }, 60_000);

  it('is asked for at once when it is fresh, also while a peer delivers many older ones', async () => {
    const assets = 100, [other, holder] = [PEERS[3]!, PEERS[7]!];
    const net = await network((peerId, elapsed, ordinal) => peerId === (ordinal === assets ? other : holder) && elapsed > 5 * HOUR ? 'found' : 'clean-absent',
      { assets: assets + 1, answerMs: () => 2_000 });
    net.setCount(assets);
    await net.runUntil(5 * HOUR);
    while (net.recovered.size < 20) if (!(await net.pass()).shouldContinueImmediately) vi.setSystemTime(Date.now() + MINUTE);
    net.setCount(assets + 1);
    const asked = net.asked.length;
    await net.pass();
    expect(net.asked.slice(asked).some(({ ordinal }) => ordinal === assets)).toBe(true);
    expect(net.recovered.size).toBeLessThan(assets / 2);
  }, 60_000);

  it('is asked for in the turns of the other peers while one delivers over the stream, which ends a pass with its first assets', async () => {
    const holder = PEERS[7]!, late = 6 * HOUR;
    const net = await network((peerId, elapsed) => peerId === holder && elapsed >= late ? 'found' : 'clean-absent', { streams: PEERS, assets: 300, answerMs: () => 2_500 });
    await net.runUntil(late);
    while (net.recovered.size < 20) if (!(await net.pass()).shouldContinueImmediately) vi.setSystemTime(Date.now() + MINUTE);
    const asked = net.asked.length, at = Date.now();
    while (net.recovered.size < 250) if (!(await net.pass()).shouldContinueImmediately) vi.setSystemTime(Date.now() + MINUTE);
    const others = net.asked.slice(asked).filter(({ peerId }) => peerId !== holder);
    expect(others.length).toBeGreaterThanOrEqual(Math.floor((Date.now() - at) / MINUTE) * 3);
    expect(new Set(others.map(({ peerId }) => peerId)).size).toBe(7);
  }, 60_000);

  it('is found when its author is back for a short time, beside many others and as the phonebook names the author', async () => {
    const [author, other] = ['0xAbCdef0000000000000000000000000000000001', '0x00000000000000000000000000000000000000ff'];
    const assets = 200, own = 137, home = PEERS[7]!;
    const net = await network((peerId, _elapsed, ordinal) => peerId === home && ordinal === own ? 'found' : 'clean-absent',
      { assets, authorOf: (ordinal) => ordinal === own ? author : other });
    const read = vi.spyOn(net.h.agent.discovery, 'findAgentAddressesByPeerId')
      .mockImplementation(async (peerId) => peerId === home ? [other.replace('ff', 'fe'), author.toLowerCase()] : []);
    net.connected.delete(home); net.unready.add(home);
    await net.runUntil(HOUR - MINUTE);
    // Nobody is looked up before the turns begin.
    expect(read).not.toHaveBeenCalled();
    await net.runUntil(5 * HOUR);
    expect(net.recovered.size).toBe(0);
    net.connected.add(home); net.unready.delete(home);
    await net.runUntil(5 * HOUR + 10 * MINUTE);
    expect([...net.recovered]).toEqual([own]);
    // Every five minutes for each peer without a profile at most.
    expect(read.mock.calls.length).toBeLessThanOrEqual(PEERS.length * 5 * 12);
  }, 60_000);

  it.each([[0, 1], [1, 0]])('is fetched when the holder breaks off for another asset each time (asset %i)', async (broken, wanted) => {
    const holder = PEERS[2]!;
    const net = await network((peerId, elapsed, ordinal) => peerId !== holder ? 'clean-absent'
      : ordinal === broken || elapsed < 12 * HOUR ? 'incomplete' : 'found', { peers: PEERS.slice(0, 3), assets: 2 });
    await net.runUntil(13 * HOUR);
    expect([...net.recovered]).toEqual([wanted]);
  }, 60_000);

  it('is asked for again after each pause, also while another peer takes long to give no answer', async () => {
    const [silent, free] = PEERS;
    const net = await network((peerId) => peerId === silent ? 'incomplete' : 'clean-absent',
      { peers: PEERS.slice(0, 3), answerMs: (peerId) => peerId === silent ? 10 * MINUTE : 0 });
    await net.runUntil(60 * HOUR);
    const rounds = net.asked.filter(({ at, peerId }) => peerId === free && at >= HOUR).map(({ at }) => at);
    expect(rounds.length).toBeGreaterThan(8);
    for (const [index, at] of rounds.slice(1).entries()) {
      expect(at - rounds[index]!).toBeLessThan(Math.min(MAX_PAUSE, rounds[index]! / 2) + HOUR);
    }
  }, 60_000);

  it('asks a peer that never answers about four times an hour, and the others as rarely as without it', async () => {
    const net = await network((peerId) => peerId === PEERS[3] ? 'incomplete' : 'clean-absent');
    await net.runUntil(26 * HOUR);
    const late = net.asked.filter(({ at }) => at >= 2 * HOUR);
    expect(late.filter(({ peerId }) => peerId === PEERS[3]).length).toBeLessThanOrEqual(24 * 4 + 7);
    expect(late.filter(({ peerId }) => peerId !== PEERS[3]).length).toBeLessThanOrEqual(7 * 7);
  }, 60_000);

  it.each([[1, 0.5], [12, 6]])('is found when it turns up after %i h, at most %f h and one sweep later', async (hours, atMost) => {
    const net = await network((_peer, elapsed) => elapsed >= hours * HOUR ? 'found' : 'clean-absent');
    await net.runUntil(hours * HOUR + atMost * HOUR + 2 * MINUTE);
    expect(net.recovered.has(0)).toBe(true);
    expect(net.asked.at(-1)!.at).toBeGreaterThanOrEqual(hours * HOUR);
  });

  it('is asked for at once when a peer that gave no answer is back', async () => {
    const holder = PEERS[3]!;
    const net = await network((peerId) => peerId === holder ? 'found' : 'clean-absent');
    net.unready.add(holder);
    await net.runUntil(4 * HOUR);
    net.connected.delete(holder);
    await net.runUntil(20 * HOUR);
    expect(net.recovered.has(0)).toBe(false);

    net.unready.delete(holder);
    net.connected.add(holder);
    await net.runUntil(20 * HOUR + 2 * MINUTE);
    expect(net.recovered.has(0)).toBe(true);
  }, 60_000);

  it('is asked for at once when the curator of the graph is connected for the first time', async () => {
    const net = await network((peerId) => peerId === CURATOR ? 'found' : 'clean-absent');
    net.connected.delete(CURATOR);
    net.unready.add(CURATOR);
    await net.runUntil(10 * HOUR);
    expect(net.recovered.has(0)).toBe(false);
    net.unready.delete(CURATOR);
    net.connected.add(CURATOR);
    await net.runUntil(10 * HOUR + 2 * MINUTE);
    expect(net.recovered.has(0)).toBe(true);
  }, 60_000);

  it('never rests while the peers give no clear answer', async () => {
    const net = await network(() => 'incomplete');
    await net.runUntil(6 * HOUR);
    atTheOrdinaryPace();
    const before = await network(() => 'incomplete');
    await before.runUntil(6 * HOUR);
    expect(net.asked).toEqual(before.asked);
  }, 60_000);

  it('is asked for at once when an operator starts the pass', async () => {
    const net = await network();
    await net.runUntil(12 * HOUR);
    const asked = net.asked.length;
    await net.pass();
    expect(net.asked).toHaveLength(asked);
    // Every peer has its turn, a few in each pass.
    let byOperator = true;
    while ((await net.pass(byOperator)).shouldContinueImmediately) byOperator = false;
    expect(new Set(net.asked.slice(asked).map(({ peerId }) => peerId))).toEqual(new Set(PEERS));
    expect(net.asked).toHaveLength(asked + PEERS.length);
  });

  it('is looked at once an hour at most when sync stores the same share again and again, and at once after a quiet hour', async () => {
    const net = await network();
    const share = { quads: [{ graph: 'g', subject: 'urn:head', predicate: 'http://dkg.io/ontology/kaUal',
      object: buildReconciledKnowledgeAssetUal('mock:31337', ASSETS, 1n) }] };
    const looksIn = async (untilMs: number, beforeSweep?: () => void) => {
      const before = net.looks();
      await net.runUntil(untilMs, beforeSweep);
      return net.looks() - before;
    };
    // Up to a round, so that the pause of six hours that follows it covers the rest.
    await net.runUntil(20 * HOUR);
    for (const asked = net.asked.length; net.asked.length === asked;) await net.runUntil(Date.now() - 1_800_000_000_000 + MINUTE);
    const start = Date.now() - 1_800_000_000_000;
    let sweep = 0, writes = 0;
    expect(await looksIn(start + HOUR, () => {
      if (sweep++ % 6 === 0) { writes += 1; net.h.internals.vmReconcileRotationPolicy.noteStored(share); }
    })).toBe(1);
    expect(writes).toBe(10);
    // The last of those writes is looked at when the hour is over, and then it is quiet.
    expect(await looksIn(start + 2.5 * HOUR)).toBe(1);
    net.h.internals.vmReconcileRotationPolicy.noteStored(share);
    expect(await looksIn(start + 2.5 * HOUR + MINUTE)).toBe(1);
    expect(await looksIn(start + 4 * HOUR)).toBe(0);
  }, 60_000);

  it('leaves its graph the longer time between two sweeps while it rests', async () => {
    const net = await network();
    await net.runUntil(20 * HOUR);
    while ((await net.pass()).processed > 0) vi.setSystemTime(Date.now() + MINUTE);
    // The scan itself says how much rests, and the sweep's own memory reads it.
    const sweeps = new DeferredVmSweeps(() => Date.now());
    let passes = 0;
    for (let minute = 0; minute < 60; minute += 1, vi.setSystemTime(Date.now() + MINUTE)) {
      if (sweeps.due([CG]).length === 0) continue;
      passes += 1;
      const result = await net.pass();
      expect(result).toMatchObject({ processed: 0, resting: 1, pending: 1 });
      sweeps.observe({ contextGraphId: CG, onChainId: '1', source: 'periodic', status: 'pending', attempted: true,
        watermarkBefore: 0, watermarkAfter: 0, headOrdinal: 1, unresolvedOrdinals: 1, reconciledOrdinals: 0 }, result, false);
    }
    expect(passes).toBeLessThanOrEqual(14);
  }, 60_000);

  it('is left out of the passes the node starts itself, and not of one that an operator starts', async () => {
    const { h } = await network();
    h.agent.canReadContextGraph = async () => true;
    h.chainAdapter.getContextGraphKCCount = async () => 1n;
    h.internals.recoverVmReconcileBatch = async () => (
      { outcomes: new Map(), attemptedOrdinals: [], continuationOrdinal: undefined, hasImmediateRecoveryWork: false });
    (h.agent as unknown as { subscribedContextGraphs: Map<string, unknown> }).subscribedContextGraphs.set(CG, {
      subscribed: false, coreHosted: true, onChainId: '1', lastReconciledOrdinal: 0,
    });
    vi.spyOn(h.internals.vmReconcileRotationPolicy, 'resting').mockReturnValue(() => true);
    const look = vi.spyOn(h.internals, 'reconcileChainOrdinal');
    await h.agent.runVmReconcileForCg(CG, 'periodic');
    expect(look).not.toHaveBeenCalled();
    await h.agent.runVmReconcileForCg(CG, 'manual');
    expect(look).toHaveBeenCalledOnce();
  });

  it('is asked for again when the chain has another version of it', async () => {
    const net = await network();
    await net.runUntil(12 * HOUR);
    const asked = net.asked.length;
    net.h.chainAdapter.getDKGKnowledgeAssetsAddress = async () => ASSETS;
    await net.h.agent.handleKAUpdatedNudge(1n, new Uint8Array(32).fill(1), createOperationContext('system'));
    await net.runUntil(12 * HOUR + 5 * MINUTE);
    expect(net.asked.length).toBeGreaterThan(asked);
  });
});

describe('assets of a graph whose curator is not known, with one other holder', () => {
  const HOLDER = '12D3KooWOnlyHolder';

  /** The passes of a sweep every minute; which minutes ask for each asset. */
  async function askedInMinutes(count: number, minutes: number, has: (ordinal: number, minute: number) => boolean) {
    const h = await createVmRecoveryHostHarness({
      name: 'VmEarlyAndMissing', localCgId: CG, peers: [HOLDER], targetCount: count, sizingUnavailable: true,
      targetForOrdinal: (ordinal) => ({ localCgId: CG, onChainCgId: '1', ordinal, kaId: String(ordinal),
        merkleRoot: 'root', reason: 'no-swm' as const, ual: `did:dkg:mock:31337/${ASSETS}/${ordinal}` }),
      onFetch: (_peerId, targets, recovered) => {
        for (const { ordinal } of targets) asked[ordinal]!.push(minute);
        if (!targets.every(({ ordinal }) => has(ordinal, minute))) return 'clean-absent';
        for (const { ordinal } of targets) recovered.add(ordinal);
        return 'found';
      },
    });
    agents.push(h.agent);
    const asked = h.targets.map((): number[] => []);
    let minute = 0;
    h.internals.resolveCuratorPeerIdsForCg = async () => (
      { peerIds: [], curatorIsLocal: false, legacyTripleResolved: false, lookupFailed: true });
    h.internals.vmReconcileRotationNow = () => minute * MINUTE;
    for (; minute < minutes; minute += 1) {
      const rests = h.internals.vmReconcileRotationPolicy.resting(CG, 1n, [HOLDER], [HOLDER]);
      for (const target of h.targets) {
        if (h.recovered.has(target.ordinal) || rests(target.ordinal)) continue;
        h.internals.clearVmReconcileActiveFetchCooldown(CG);
        await h.internals.recoverVmReconcileBatch(CG, 1n, [target], 100, () => true);
      }
    }
    return asked;
  }

  it('gets the one that was asked for too early within two minutes, and asks ever more rarely for the other', async () => {
    const [early, never] = await askedInMinutes(2, 24 * 60, (ordinal, minute) => ordinal === 0 && minute >= 1);
    expect(early).toHaveLength(2);
    expect(early![1]).toBeLessThanOrEqual(2);
    // Six rounds in the first hour are what one question every ten minutes made; then it is asked for in turns.
    expect(never!.filter((minute) => minute < 60).length).toBeLessThanOrEqual(6);
    expect(never!.filter((minute) => minute >= 120).length).toBeLessThanOrEqual(8);
  }, 60_000);

  it('asks for a hundred that no peer has no more often than one question every ten minutes did', async () => {
    const asked = await askedInMinutes(100, 60, () => false);
    expect(Math.max(...asked.map((minutes) => minutes.length))).toBeLessThanOrEqual(6);
  }, 60_000);
});

describe('the memory of missing assets', () => {
  const clock = { now: 0 };
  const memory = (maxEntries?: number) => new VmRecoveryMissingAssets({ now: () => clock.now, maxEntries });
  const target = (ordinal: number, localCgId = 'graph') => ({ localCgId, onChainCgId: '1', ordinal, ual: `ual-${ordinal}`, merkleRoot: 'root' });
  type Target = ReturnType<typeof target>;
  /** Asks a peer, which says that it does not have the asset. */
  const ask = (assets: VmRecoveryMissingAssets, asset = target(0), peerId = 'a') => { assets.noteAsked(asset, peerId); assets.noteMissing(asset, peerId); };
  /** What a pass that starts now asks each peer for, as `ordinal peer`. */
  const planned = (assets: VmRecoveryMissingAssets, peers: string[], all: Target[] = [target(0)], connected = peers) => {
    assets.plan(all[0]!.localCgId, connected, peers);
    return all.flatMap((asset) => {
      const asks = assets.plannedPeers(asset, peers) ?? ['ordinary'];
      expect(assets.rests(asset)).toBe(asks.length === 0);
      return asks.map((peerId) => `${asset.ordinal} ${peerId}`);
    });
  };
  /** Missing since 0, and asked for at `at`. */
  const missing = (assets: VmRecoveryMissingAssets, at: number, asset = target(0), peerIds = ['a']) => {
    clock.now = 0; for (const peerId of peerIds) ask(assets, asset, peerId);
    clock.now = at; for (const peerId of peerIds) ask(assets, asset, peerId);
  };
  beforeEach(() => { clock.now = 0; });

  it('asks a peer again after half the time the asset has been missing, at most six hours', () => {
    const assets = memory();
    missing(assets, HOUR - 1);
    expect(planned(assets, ['a'])).toEqual(['0 ordinary']);
    expect(assets.asksInTurns(target(0))).toBe(false);
    for (const [age, pause] of [[HOUR, HOUR / 2], [4 * HOUR, 2 * HOUR], [100 * HOUR, MAX_PAUSE]] as const) {
      missing(assets, age);
      expect(assets.asksInTurns(target(0))).toBe(true);
      clock.now = age + pause - 1; expect(planned(assets, ['a'])).toEqual([]);
      // One that was never asked has its turn meanwhile.
      expect(planned(assets, ['a', `new-${age}`])).toEqual([`0 new-${age}`]);
      clock.now = age + pause; expect(planned(assets, ['a'])).toEqual(['0 a']);
    }
  });

  it('keeps the ordinary pace when no peer said that it does not have the asset', () => {
    const assets = memory();
    assets.noteAsked(target(0), 'a');
    clock.now = 9 * HOUR; assets.noteAsked(target(0), 'a');
    expect(planned(assets, ['a'], [target(0), target(77)])).toEqual(['0 ordinary', '77 ordinary']);
  });

  it('gives the turn to the peer that waited longest, for the asset that it was asked for the longest time ago', () => {
    const assets = memory(), all = [0, 1, 2].map((ordinal) => target(ordinal));
    for (const asset of all) missing(assets, 0, asset, ['a', 'b']);
    clock.now = 10 * HOUR; ask(assets, target(0), 'a');
    clock.now += TURN; ask(assets, target(1), 'b');
    clock.now += TURN; expect(planned(assets, ['a', 'b'], all)).toEqual(['0 b', '1 a', '2 a', '2 b']);
    ask(assets, target(1), 'a'); ask(assets, target(0), 'b');
    clock.now += TURN; expect(planned(assets, ['b', 'a', 'c'], all)).toEqual(['0 c', '1 c', '2 b', '2 a']);
  });

  it('has a turn every 15 seconds for all graphs together, and saves up twenty for each', () => {
    const assets = memory(), graphs = ['graph', 'other'], all = graphs.map((graph) => Array.from({ length: 200 }, (_, ordinal) => target(ordinal, graph)));
    for (const targets of all) for (const asset of targets) ask(assets, asset);
    const askAll = (graph: number) => {
      for (let count = 0; ; count += 1) {
        const next = planned(assets, ['a'], all[graph]!);
        // At most four in one pass, of which only those that are asked use their turn.
        expect(next.length).toBeLessThanOrEqual(4);
        if (next.length === 0) return count;
        ask(assets, target(Number(next[0]!.split(' ')[0]), graphs[graph]));
      }
    };
    clock.now = 10 * HOUR; expect([askAll(0), askAll(1)]).toEqual([20, 20]);
    clock.now += 2 * TURN - 1; expect([askAll(0), askAll(1)]).toEqual([0, 0]);
    clock.now += 1; expect([askAll(0), askAll(1)]).toEqual([1, 1]);
    clock.now += 8 * TURN; expect(askAll(0)).toBe(4);
    clock.now += 12 * TURN; expect([askAll(0), askAll(1)]).toEqual([6, 10]);
    clock.now += HOUR; expect(askAll(0)).toBe(20);
  });

  it('shares the turns by the square root of the number of missing assets, with 240 an hour for all graphs', () => {
    const assets = memory(), sizes = [1344, 340, 73, 34, 28, 20, 16, 7, 2];
    const peers = Array.from({ length: 28 }, (_, index) => `p${index}`);
    const graphs = sizes.map((size, graph) => Array.from({ length: size }, (_, ordinal) => target(ordinal, `graph-${graph}`)));
    for (const asset of graphs.flat()) ask(assets, asset, 'gone');
    const counts = sizes.map(() => 0);
    // Each graph has a pass every five minutes, and as many after it as it has turns for.
    const run = (hours: number, first = 0) => {
      counts.fill(0);
      for (const end = clock.now + hours * HOUR; clock.now < end;) {
        clock.now += 5 * MINUTE;
        for (let graph = first; graph < graphs.length; graph += 1) {
          for (;;) {
            assets.plan(`graph-${graph}`, peers, peers);
            const next = graphs[graph]!.find((asset) => !assets.rests(asset));
            if (!next) break;
            counts[graph]! += 1;
            ask(assets, next, assets.plannedPeers(next, peers)![0]);
          }
        }
      }
      return counts.map((count) => count / hours);
    };
    const share = (first: number) => sizes.map((size, graph) => graph < first ? 0
      : 240 * Math.sqrt(size) / sizes.slice(first).reduce((sum, other) => sum + Math.sqrt(other), 0));
    clock.now = 10 * HOUR; run(1);
    const perHour = run(6);
    perHour.forEach((count, graph) => expect(Math.abs(count - share(0)[graph]!)).toBeLessThan(0.5));
    expect(perHour.map(Math.round)).toEqual([101, 51, 24, 16, 15, 12, 11, 7, 4]);
    expect(Math.abs(perHour.reduce((sum, count) => sum + count) - 240)).toBeLessThan(1);
    // The largest one gets its assets: the others share its turns from their next pass on.
    for (const asset of graphs[0]!) assets.forget(asset);
    run(1, 1);
    run(6, 1).forEach((count, graph) => expect(Math.abs(count - share(1)[graph]!)).toBeLessThan(0.5));
  });

  it('asks a peer that had an asset for twenty others, and for twenty more with each further one, eight in a pass', () => {
    const assets = memory(), all = Array.from({ length: 60 }, (_, ordinal) => target(ordinal));
    for (const asset of all) missing(assets, 4 * HOUR, asset, ['a', 'b', 'c']);
    const peers = ['a', 'b', 'c'], others = all.slice(1);
    clock.now += MINUTE; expect(planned(assets, peers, all)).toEqual([]);
    // One at the ordinary pace says nothing about these.
    assets.noteFound(target(99), 'b', false); expect(planned(assets, peers, all)).toEqual([]);
    assets.noteFound(target(0), 'b', true); clock.now += 1;
    /** Passes that follow each other until nothing is due. */
    const passes = () => {
      const asked: string[][] = [];
      for (let next = planned(assets, peers, others); next.length > 0; next = planned(assets, peers, others)) {
        asked.push(next);
        for (const question of next) ask(assets, target(Number(question.split(' ')[0])), question.split(' ')[1]);
      }
      return asked;
    };
    const first = passes();
    expect(first.map((pass) => pass.length)).toEqual([IN_ONE_PASS, IN_ONE_PASS, FOUND_QUESTIONS - 2 * IN_ONE_PASS]);
    expect(first.flat()).toEqual(others.slice(0, FOUND_QUESTIONS).map(({ ordinal }) => `${ordinal} b`));
    // Two such peers share the eight.
    for (const peerId of ['b', 'c']) { assets.noteAsked(target(0), peerId); assets.noteFound(target(0), peerId, true); }
    clock.now += 1;
    const second = passes();
    expect(second.every((pass) => pass.length <= IN_ONE_PASS)).toBe(true);
    expect(second.flat().filter((question) => question.endsWith('b'))).toHaveLength(FOUND_QUESTIONS);
    expect(second.flat().filter((question) => question.endsWith('c'))).toHaveLength(FOUND_QUESTIONS);
    // Nothing is left that it was not asked for since then.
    clock.now += 1;
    for (let more = 0; more < 3; more += 1) assets.noteFound(target(0), 'b', true);
    clock.now += 1;
    expect(passes().flat()).toHaveLength(others.length);
    expect(planned(assets, peers, others)).toEqual([]);
  });

  it('asks a peer that had an asset and gives no answer for one more after half a minute, then after longer and longer pauses', () => {
    const assets = memory(), all = Array.from({ length: 30 }, (_, ordinal) => target(ordinal)), others = all.slice(1);
    for (const asset of all) missing(assets, 4 * HOUR, asset, ['holder', 'other']);
    clock.now = 6 * HOUR; assets.noteAsked(target(0), 'holder'); assets.noteFound(target(0), 'holder', true); clock.now += 1;
    const next = () => planned(assets, ['holder', 'other'], others);
    const toHolder = () => next().filter((question) => question.endsWith('holder')).map((question) => target(Number(question.split(' ')[0])));
    // The other peer has one turn beside them.
    expect(next()).toEqual([...others.slice(0, IN_ONE_PASS).map(({ ordinal }) => `${ordinal} holder`), `${IN_ONE_PASS + 1} other`]);
    // Two questions of one pass without an answer are one pause, and the other peer has all turns meanwhile.
    assets.noteAsked(target(1), 'holder'); assets.noteAsked(target(2), 'holder');
    expect(next()).toEqual(['1 other', '2 other', '3 other', '4 other']);
    for (const seconds of [30, 60, 120, 240, 480, 900, 900]) {
      clock.now += seconds * 1_000 - 1; expect(toHolder()).toEqual([]);
      clock.now += 1; const [one, ...more] = toHolder();
      expect(more).toEqual([]); assets.noteAsked(one!, 'holder');
    }
    // With an answer it has all of them, and the pauses start again with the short one.
    ask(assets, target(3), 'holder');
    expect(toHolder()).toHaveLength(IN_ONE_PASS);
    assets.noteAsked(target(4), 'holder'); clock.now += 30_000;
    expect(toHolder()).toHaveLength(1);
  });

  it('lets the turns of authors go round among their peers, also when one is listed as author of nearly all assets', () => {
    const agents = new Map([['many', new Set(['0xcc'])], ['home', new Set(['0xaa'])]]), peers = ['a', 'many', 'home'];
    const assets = new VmRecoveryMissingAssets({ now: () => clock.now, agentsOnPeer: (peerId) => agents.get(peerId) ?? new Set() });
    const all = Array.from({ length: 200 }, (_, ordinal) => ({ ...target(ordinal), ual: `did:dkg:base:8453/${ordinal >= 198 ? '0xaa' : '0xcc'}/${ordinal}` }));
    for (const asset of all) missing(assets, 4 * HOUR, asset, ['a']);
    clock.now = 4 * HOUR + 1;
    // Two of the four turns are for authors: one for each of the two peers.
    const first = planned(assets, peers, all); expect(first).toHaveLength(4);
    expect(first).toContain('198 home'); expect(first).toContain('0 many');
    for (const question of first) { const [ordinal, peerId] = question.split(' '); ask(assets, all[Number(ordinal)], peerId); }
    clock.now += MINUTE;
    expect(planned(assets, peers, all)).toContain('199 home');
  });

  it('asks a peer that has every second asset for each of them once in a delivery, and again only without an answer', () => {
    const assets = memory(), peers = ['a', 'b'], left = new Set(Array.from({ length: 80 }, (_, ordinal) => ordinal)), count = new Map<number, number>();
    for (const ordinal of left) missing(assets, 4 * HOUR, target(ordinal), peers);
    clock.now += MINUTE; assets.noteFound(target(0), 'b', true); left.delete(0);
    const next = () => planned(assets, peers, [...left].map((ordinal) => target(ordinal))).map((question) => Number(question.split(' ')[0]));
    clock.now += 1;
    for (let pass = next(), passes = 0; pass.length > 0 && passes < 100; pass = next(), passes += 1) {
      for (const ordinal of pass) {
        clock.now += 1_000; count.set(ordinal, (count.get(ordinal) ?? 0) + 1);
        // It gives no answer to one question, once.
        if (ordinal === 7 && count.get(ordinal) === 1) { assets.noteAsked(target(ordinal), 'b'); clock.now += 30_000; continue; }
        if (ordinal % 2) { ask(assets, target(ordinal), 'b'); continue; }
        assets.noteAsked(target(ordinal), 'b'); assets.noteFound(target(ordinal), 'b', true); left.delete(ordinal);
      }
    }
    expect([...left].every((ordinal) => ordinal % 2 === 1)).toBe(true);
    expect([...count].filter(([, questions]) => questions > 1)).toEqual([[7, 2]]);
  });

  it('gives one turn to the other peers in each pass of a delivery', () => {
    const assets = memory(), all = Array.from({ length: 100 }, (_, ordinal) => target(ordinal)), others = all.slice(1), peers = ['holder', 'b', 'c'];
    for (const asset of all) missing(assets, 4 * HOUR, asset, peers);
    clock.now = 7 * HOUR;
    for (let more = 0; more < 3; more += 1) { assets.noteAsked(target(0), 'holder'); assets.noteFound(target(0), 'holder', true); }
    const turns: string[] = [];
    for (let pass = 0; pass < 6; pass += 1) {
      clock.now += TURN;
      const next = planned(assets, peers, others).map((question) => question.split(' ') as [string, string]);
      expect(next.filter(([, peerId]) => peerId === 'holder')).toHaveLength(IN_ONE_PASS);
      turns.push(...next.map(([, peerId]) => peerId).filter((peerId) => peerId !== 'holder'));
      for (const [ordinal, peerId] of next) ask(assets, target(Number(ordinal)), peerId);
    }
    expect(turns).toEqual(['b', 'c', 'b', 'c', 'b', 'c']);
  });

  it('gives every second turn to an asset at the node of its own author, and the others as without one', () => {
    const author = '0x00000000000000000000000000000000000000aa', agents = new Map([['home', new Set(['0xbb', author])]]);
    const assets = new VmRecoveryMissingAssets({ now: () => clock.now, agentsOnPeer: (peerId) => agents.get(peerId) ?? new Set() });
    const all = Array.from({ length: 40 }, (_, ordinal) => ({ ...target(ordinal), ual: `did:dkg:base:8453/${ordinal < 30 ? '0xcc' : author.toUpperCase()}/${ordinal}` }));
    const peers = ['a', 'b', 'c', 'home'];
    for (const asset of all) missing(assets, 4 * HOUR, asset, ['a', 'b', 'c']);
    clock.now = 10 * HOUR;
    /** What each pass asks, one pass a minute. */
    const passes = Array.from({ length: 10 }, () => {
      const next = planned(assets, peers, all).map((question) => question.split(' ')).map(([ordinal, peerId]) => ({ ordinal: Number(ordinal), peerId: peerId! }));
      for (const { ordinal, peerId } of next) ask(assets, all[ordinal], peerId);
      clock.now += MINUTE;
      return next;
    });
    const own = passes.map((pass) => pass.filter(({ ordinal, peerId }) => peerId === 'home' && ordinal >= 30).map(({ ordinal }) => ordinal));
    expect(passes.every((pass) => pass.length === 4)).toBe(true);
    // Two of four, until it was asked for each of its own once. They are not due again then, and the turns are as before.
    expect(own).toEqual([[30, 31], [32, 33], [34, 35], [36, 37], [38, 39], [], [], [], [], []]);
    for (const peerId of ['a', 'b', 'c']) expect(passes.slice(0, 5).flat().filter((one) => one.peerId === peerId).length).toBeGreaterThanOrEqual(2);
    // A turn that was planned and not taken comes first in the next pass.
    clock.now += 7 * HOUR;
    const other = planned(assets, peers, all).find((question) => Number(question.split(' ')[0]) < 30)!.split(' ');
    ask(assets, all[Number(other[0])], other[1]);
    expect(planned(assets, peers, all).filter((question) => question.endsWith('home') && Number(question.split(' ')[0]) >= 30)).toHaveLength(2);
  });

  it('asks a peer without an answer again after a quarter of an hour, for one asset after the other', () => {
    const assets = memory(), both = [target(0), target(1)], peers = ['a', 'b', 'busy'];
    const next = (connected = peers) => planned(assets, peers, both, connected);
    for (const asset of both) missing(assets, 4 * HOUR, asset, ['a', 'b']);
    next(); assets.noteAsked(target(0), 'busy'); clock.now += 1; assets.noteAsked(target(1), 'busy');
    clock.now += UNDECIDED_PAUSE - 1; expect(next()).toEqual([]);
    clock.now += 1; expect(next()).toEqual(['0 busy']);
    assets.noteAsked(target(0), 'busy'); expect(next()).toEqual([]);
    // Another peer's answer changes nothing for it.
    ask(assets, target(0), 'b'); expect(next()).toEqual([]);
    clock.now += UNDECIDED_PAUSE; expect(next()).toEqual(['1 busy']);
    // It answers for one asset: the other one need not wait.
    ask(assets, target(1), 'busy'); expect(next()).toEqual(['0 busy']);
    assets.noteAsked(target(0), 'busy'); expect(next()).toEqual([]);
    // A pass sees that it is connected again.
    expect(next(['a'])).toEqual([]); expect(next()).toEqual(['0 busy']);
  });

  it('forgets an updated asset, a graph, everything, and the oldest beyond its bound', () => {
    const assets = memory(3);
    const all = [target(0), target(1), target(0, 'other')];
    const resting = () => all.map((asset) => assets.rests(asset));
    const fill = () => { for (const asset of all) missing(assets, 4 * HOUR, asset); };
    fill(); expect(resting()).toEqual([true, true, true]);
    assets.wake('ual-1'); expect(resting()).toEqual([true, false, true]);
    fill(); assets.forgetGraph('graph'); expect(resting()).toEqual([false, false, true]);
    fill(); assets.clear(); expect(resting()).toEqual([false, false, false]);
    fill(); missing(assets, 4 * HOUR, target(9)); expect(resting()).toEqual([false, true, true]);
  });

  it('looks at an asset that a write stored, and at no other, without asking a peer', () => {
    const assets = memory();
    const row = (predicate: string, object: string) => ({ graph: 'g', subject: 'head', predicate, object });
    const kaUal = 'http://dkg.io/ontology/kaUal';
    const resting = () => [0, 1].map((ordinal) => assets.rests(target(ordinal)));
    const fill = () => { for (const ordinal of [0, 1]) missing(assets, 4 * HOUR, target(ordinal)); };
    fill(); expect(resting()).toEqual([true, true]);
    assets.noteStored({ removals: [{ graph: 'g', subject: 'ual-0' }] });
    assets.noteStored({ quads: [row('urn:other', 'ual-0')], removals: [{ graph: 'g' }] });
    assets.noteStored({ everything: true });
    expect(resting()).toEqual([true, true]);
    assets.noteStored({ quads: [row(kaUal, 'ual-0')] }); expect(resting()).toEqual([false, true]);
    // Some writers put the UAL in angle brackets.
    fill(); assets.noteStored({ quads: [row(kaUal, '<UAL-1>')] }); expect(resting()).toEqual([true, false]);
    fill(); assets.noteStored({ quads: [row(kaUal, 'ual-0')] });
    // An hour after the last look for that reason. Nobody is asked.
    expect(resting()).toEqual([true, true]);
    clock.now += HOUR; expect(resting()).toEqual([false, true]);
    expect(assets.plannedPeers(target(0), ['a', 'new'])).toEqual([]);
    expect(resting()).toEqual([true, true]);
    fill(); assets.noteStored({ quads: [row('p', 'o')], removals: [{ graph: 'g', subject: 'ual-1' }] });
    clock.now += HOUR;
    expect(resting()).toEqual([true, false]);
  });

  it('looks at what was stored while the peer answered', () => {
    const assets = memory();
    missing(assets, 4 * HOUR);
    assets.noteAsked(target(0), 'b');
    assets.noteStored({ quads: [{ graph: 'g', subject: 'head', predicate: 'http://dkg.io/ontology/kaUal', object: 'ual-0' }] });
    assets.noteMissing(target(0), 'b');
    expect(assets.rests(target(0))).toBe(false);
    ask(assets, target(0), 'b');
    expect(assets.rests(target(0))).toBe(true);
  });

  it('keeps its room for missing assets when many others are fetched', () => {
    const assets = memory(3);
    missing(assets, 4 * HOUR);
    for (let ordinal = 1; ordinal <= 20; ordinal += 1) {
      assets.noteAsked(target(ordinal), 'a');
      assets.noteFound(target(ordinal), 'a', false);
    }
    expect(assets.rests(target(0))).toBe(true);
  });

  it('hears of each store write that may have changed something', () => {
    const settled: string[] = [], stored: unknown[] = [];
    const observer = withStoredAssets({ begin: () => (outcome) => { settled.push(outcome); } }, (mutation) => stored.push(mutation));
    for (const outcome of ['changed', 'unchanged', 'indeterminate'] as const) observer.begin({ everything: true })(outcome);
    expect(settled).toEqual(['changed', 'unchanged', 'indeterminate']);
    expect(stored).toHaveLength(2);
  });

  it('reads the connected peers of a node, and none before it has started', () => {
    const peer = (id: string) => ({ remotePeer: { toString: () => id } });
    expect(connectedPeerIds({ libp2p: { getConnections: () => [peer('a'), peer('b'), peer('a')] } })).toEqual(['a', 'b']);
    expect(connectedPeerIds(undefined)).toEqual([]);
  });
});

describe('the agents on a peer', () => {
  const settled = () => new Promise((resolve) => { setImmediate(resolve); });
  function lookup(read: (peerId: string) => Promise<string[]>) {
    const clock = { now: 0 }, state = { closed: false }, asked: string[] = [];
    const agents = new VmRecoveryPeerAgents({ now: () => clock.now, closed: () => state.closed, read: (peerId) => { asked.push(peerId); return read(peerId); } });
    return { agents, clock, state, asked };
  }

  it('are all of them, read once an hour in the background', async () => {
    const { agents, clock, asked } = lookup(async (peerId) => peerId === 'two' ? ['0xAA', '0xbb'] : ['0xcc']);
    expect([...agents.of('two'), ...agents.of('one')]).toEqual([]);
    await settled();
    expect([...agents.of('two')]).toEqual(['0xaa', '0xbb']);
    clock.now = PEER_AGENTS_READ_AGAIN_MS - 1; agents.of('two'); agents.of('one'); await settled();
    expect(asked).toEqual(['two', 'one']);
    // What was known stays while it is read again.
    clock.now += 1; expect(agents.of('two').size).toBe(2); agents.of('one'); await settled();
    expect(asked).toEqual(['two', 'one', 'two', 'one']);
  });

  it('are read again some minutes after there was none, because a profile can come after the connection', async () => {
    let profile: string[] = [];
    const { agents, clock, asked } = lookup(async () => profile);
    agents.of('a'); await settled(); expect(agents.of('a').size).toBe(0);
    profile = ['0xaa']; clock.now = PEER_AGENTS_RETRY_MS - 1; agents.of('a'); await settled(); expect(asked).toHaveLength(1);
    clock.now += 1; agents.of('a'); await settled(); expect([...agents.of('a')]).toEqual(['0xaa']);
    clock.now += PEER_AGENTS_READ_AGAIN_MS - 1; agents.of('a'); await settled(); expect(asked).toHaveLength(2);
  });

  it('are read again some minutes after a failed read, and not after the node has closed', async () => {
    let fails = true;
    const { agents, clock, state, asked } = lookup(async () => { if (fails) throw new Error('store is busy'); return ['0xaa']; });
    agents.of('a'); await settled(); expect(agents.of('a').size).toBe(0);
    fails = false; clock.now = PEER_AGENTS_RETRY_MS - 1; agents.of('a'); await settled(); expect(asked).toHaveLength(1);
    clock.now += 1; agents.of('a'); await settled(); expect([...agents.of('a')]).toEqual(['0xaa']);
    fails = true; clock.now += PEER_AGENTS_READ_AGAIN_MS; agents.of('a'); await settled(); expect([...agents.of('a')]).toEqual(['0xaa']);
    state.closed = true; agents.of('b'); await settled(); expect(asked).toHaveLength(3);
  });

  it('are read one peer after the other, for a bounded number of peers', async () => {
    let running = 0, most = 0;
    const { agents, clock, asked } = lookup(async () => { most = Math.max(most, running += 1); await settled(); running -= 1; return []; });
    const all = Array.from({ length: PEER_AGENTS_MAX_PEERS + 10 }, (_, index) => `peer${index}`);
    for (let round = 0; round < 3; round += 1) for (const peerId of all) agents.of(peerId);
    await vi.waitFor(() => { expect(asked).toHaveLength(PEER_AGENTS_MAX_PEERS); });
    await settled(); await settled(); expect([most, asked.length]).toEqual([1, PEER_AGENTS_MAX_PEERS]);
    clock.now = PEER_AGENTS_READ_AGAIN_MS; agents.of(all.at(-1)!);
    await vi.waitFor(() => { expect(asked.at(-1)).toBe(all.at(-1)); });
  });
});
