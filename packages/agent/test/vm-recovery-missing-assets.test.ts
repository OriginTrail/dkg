// SPDX-License-Identifier: Apache-2.0
/**
 * An asset that no asked peer has is asked for less and less, and a fresh one
 * as before. The recovery pass and the scan are the real ones, over a simulated
 * clock; the peers, the chain and the local look at one position are stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_STORAGE_ACK, createOperationContext } from '@origintrail-official/dkg-core';
import { reconcileContextGraph } from '../src/chain-reconciler.js';
import { DeferredVmSweeps } from '../src/internal/vm-reconcile-deferred-sweeps.js';
import { createCursorState } from '../src/reconcile-cursor.js';
import { VmRecoveryRotationPolicy } from '../src/vm-recovery-rotation-policy.js';
import { buildReconciledKnowledgeAssetUal } from '../src/ka-identity.js';
import {
  VM_MISSING_ASSET_FRESH_MS as HOUR, VM_MISSING_ASSET_MAX_PAUSE_MS as MAX_PAUSE, VM_MISSING_ASSET_UNDECIDED_PAUSE_MS as UNDECIDED_PAUSE,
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
  { peers: PEERS = EIGHT_PEERS, streams = [], assets = 1, answerMs = () => 0 }: {
    peers?: readonly string[]; streams?: readonly string[]; assets?: number; answerMs?: (peerId: string) => number;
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
      merkleRoot: 'root', reason: 'no-swm' as const, ual: buildReconciledKnowledgeAssetUal('mock:31337', ASSETS, BigInt(ordinal + 1)) }),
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
  const pass = (byOperator = false) => reconcileContextGraph({
    restingOrdinals: byOperator ? operatorDeps.restingOrdinals : restingOrdinals, maxOrdinalsPerPass,
    getKCCount: async () => assets, getHeadBlock: async () => 100,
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
  return { h, asked, connected, unready, recovered: h.recovered, looks: () => looks, runUntil, pass };
}

/** The same node without the memory of missing assets. */
function atTheOrdinaryPace() {
  vi.spyOn(VmRecoveryMissingAssets.prototype, 'noteRoundOver').mockReturnValue(false);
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

  it('has its rounds and pauses in time among many others, while one Core is busy and another peer is slow to give no answer', async () => {
    const assets = 150, peers = PEERS.slice(0, 6), [busy, silent, free] = peers, late = 15 * HOUR;
    const net = await network((peerId, elapsed) => peerId === busy ? BUSY : peerId === silent ? 'incomplete'
      : peerId === peers.at(-1) && elapsed >= late ? 'found' : 'clean-absent',
    { peers, streams: peers.filter((peerId) => peerId !== silent), assets, answerMs: (peerId) => peerId === silent ? 40_000 : 3_000 });
    await net.runUntil(late);
    const rounds = Array.from({ length: assets }, (_, ordinal) =>
      net.asked.filter((ask) => ask.peerId === free && ask.ordinal === ordinal && ask.at >= 3 * HOUR).map(({ at }) => at));
    // A round is not begun again before the pause, and no pause follows another.
    expect(Math.max(...rounds.map((at) => at.length))).toBeLessThanOrEqual(5);
    const longest = Math.max(...rounds.flatMap((at) => at.slice(1).map((next, index) => next - at[index]! - Math.min(MAX_PAUSE, at[index]! / 2))));
    // Beside the pause, a round over all these assets takes its time.
    expect(longest).toBeLessThan(2 * HOUR);
    // One that turns up is found when its pause is over.
    await net.runUntil(late + MAX_PAUSE + HOUR);
    expect(net.recovered.size).toBe(assets);
  }, 60_000);

  it('begins a round after each pause, also when a peer that was asked alone answers after the pause', async () => {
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
      const rests = h.internals.vmReconcileRotationPolicy.resting(CG, 1n, [HOLDER]);
      for (const target of h.targets) {
        if (h.recovered.has(target.ordinal) || rests(target.ordinal)) continue;
        h.internals.clearVmReconcileActiveFetchCooldown(CG);
        await h.internals.recoverVmReconcileBatch(CG, 1n, [target], 100, () => true);
      }
    }
    return asked;
  }

  it('gets the one that was asked for too early within two minutes, and lets the other rest', async () => {
    const [early, never] = await askedInMinutes(2, 24 * 60, (ordinal, minute) => ordinal === 0 && minute >= 1);
    expect(early).toHaveLength(2);
    expect(early![1]).toBeLessThanOrEqual(2);
    // Six rounds in the first hour are what one question every ten minutes made; then it rests.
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
  const memory = (curators: string[] = [], maxEntries?: number) => new VmRecoveryMissingAssets({
    now: () => clock.now, curatorPeerIds: () => curators, maxEntries,
  });
  const target = (ordinal: number, localCgId = 'graph') => ({ localCgId, onChainCgId: '1', ordinal, ual: `ual-${ordinal}`, merkleRoot: 'root' });
  /** Asks a peer, which says that it does not have the asset. */
  const ask = (assets: VmRecoveryMissingAssets, asset = target(0), peerId = 'a') => { assets.noteAsked(asset, peerId); assets.noteMissing(asset, peerId); };
  /** Missing since 0, and a round that ends at `at`. */
  const missing = (assets: VmRecoveryMissingAssets, at: number, asset = target(0), peerId = 'a') => {
    clock.now = 0; ask(assets, asset, peerId);
    clock.now = at; ask(assets, asset, peerId);
    return assets.noteRoundOver(asset);
  };
  beforeEach(() => { clock.now = 0; });

  it('pauses for half the time the asset has been missing, up to six hours', () => {
    const assets = memory();
    expect(missing(assets, HOUR - 1)).toBe(false);
    expect(assets.rests(target(0), ['a'])).toBe(false);
    expect(assets.hasRested(target(0))).toBe(false);
    for (const [age, pause] of [[HOUR, HOUR / 2], [4 * HOUR, 2 * HOUR], [100 * HOUR, MAX_PAUSE]] as const) {
      expect(missing(assets, age)).toBe(true);
      clock.now = age + pause - 1;
      expect(assets.rests(target(0), ['a'])).toBe(true);
      // A peer that was asked alone meanwhile does not make the pause longer.
      expect(assets.noteRoundOver(target(0))).toBe(true);
      expect(assets.duringPause(target(0), ['a'])).toEqual([]);
      clock.now = age + pause;
      expect(assets.rests(target(0), ['a'])).toBe(false);
      expect(assets.duringPause(target(0), ['a'])).toBeUndefined();
      expect(assets.hasRested(target(0))).toBe(true);
    }
  });

  it('starts no pause when no peer said that it does not have the asset', () => {
    const assets = memory();
    assets.noteAsked(target(0), 'a');
    clock.now = 9 * HOUR; assets.noteAsked(target(0), 'a');
    expect(assets.noteRoundOver(target(0))).toBe(false);
    expect(assets.noteRoundOver(target(77))).toBe(false);
  });

  it('asks a peer without an answer again after a quarter of an hour, alone, for all assets with one request', () => {
    const assets = memory();
    const both = [target(0), target(1)], peers = ['a', 'b', 'busy'];
    const resting = () => both.map((asset) => assets.rests(asset, peers));
    for (const asset of both) missing(assets, 4 * HOUR, asset);
    for (const asset of both) assets.noteAsked(asset, 'busy');
    clock.now += UNDECIDED_PAUSE - 1; expect(resting()).toEqual([true, true]);
    clock.now += 1; expect(resting()).toEqual([false, false]);
    expect(assets.rests(target(0), ['a'])).toBe(true);
    expect(assets.duringPause(target(0), peers)).toEqual(['busy']);
    // What another peer says decides nothing for it.
    ask(assets, target(0), 'b'); expect(resting()).toEqual([false, false]);
    assets.noteAsked(target(0), 'busy'); expect(resting()).toEqual([true, true]);
    // It answers for one asset: the other one need not wait.
    assets.noteMissing(target(0), 'busy'); expect(resting()).toEqual([true, false]);
    assets.noteAsked(target(1), 'busy'); expect(resting()).toEqual([true, true]);
    assets.noteConnected('graph', peers); assets.noteAsked(target(1), 'busy');
    assets.noteConnected('graph', peers); expect(resting()).toEqual([true, true]);
    assets.noteConnected('graph', ['a']); assets.noteConnected('graph', peers); expect(resting()).toEqual([true, false]);
    assets.endPauses('other'); expect(resting()).toEqual([true, false]);
    assets.endPauses('graph'); expect(resting()).toEqual([false, false]);
    expect(assets.duringPause(target(0), peers)).toBeUndefined();
  });

  it('waits for a curator that was never asked only while it is connected', () => {
    const assets = memory(['curator']);
    missing(assets, 4 * HOUR);
    expect(assets.rests(target(0), ['a'])).toBe(true);
    expect(assets.rests(target(0), ['a', 'curator'])).toBe(false);
    ask(assets, target(0), 'curator');
    expect(assets.rests(target(0), ['a', 'curator'])).toBe(true);
  });

  it('forgets an updated asset, a graph, everything, and the oldest beyond its bound', () => {
    const assets = memory([], 3);
    const all = [target(0), target(1), target(0, 'other')];
    const resting = () => all.map((asset) => assets.rests(asset, []));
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
    const resting = () => [0, 1].map((ordinal) => assets.rests(target(ordinal), []));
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
    // An hour after the last look for that reason. Nobody is asked, and the pause goes on.
    expect(resting()).toEqual([true, true]);
    clock.now += HOUR; expect(resting()).toEqual([false, true]);
    expect(assets.duringPause(target(0), ['a', 'new'])).toEqual([]);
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
    expect(assets.noteRoundOver(target(0))).toBe(true);
    expect(assets.rests(target(0), [])).toBe(false);
    ask(assets, target(0), 'b');
    expect(assets.rests(target(0), [])).toBe(true);
  });

  it('keeps its room for missing assets when many others are fetched', () => {
    const assets = memory([], 3);
    missing(assets, 4 * HOUR);
    for (let ordinal = 1; ordinal <= 20; ordinal += 1) {
      assets.noteAsked(target(ordinal), 'a');
      assets.forget(target(ordinal));
    }
    expect(assets.rests(target(0), [])).toBe(true);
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
