// SPDX-License-Identifier: Apache-2.0
/**
 * An asset that no asked peer has is asked for less and less, and a fresh one
 * as before. The recovery pass and the scan are the real ones, over a simulated
 * clock; the peers, the chain and the local look at one position are stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOperationContext } from '@origintrail-official/dkg-core';
import { reconcileContextGraph } from '../src/chain-reconciler.js';
import { createCursorState } from '../src/reconcile-cursor.js';
import { buildReconciledKnowledgeAssetUal } from '../src/ka-identity.js';
import {
  VM_MISSING_ASSET_FRESH_MS as HOUR, VM_MISSING_ASSET_MAX_PAUSE_MS as MAX_PAUSE,
  VmRecoveryMissingAssets, connectedPeerIds, withStoredAssets,
} from '../src/vm-recovery-missing-assets.js';
import { createVmRecoveryHostHarness, type VmRecoveryFetchAnswer } from './_helpers/vm-recovery-host.js';

const CG = '0x0000000000000000000000000000000000000001/missing-assets';
const MINUTE = 60_000;
const ASSETS = '0x0000000000000000000000000000000000000001';
const CURATOR = '12D3KooWAACurator';
const PEERS = [CURATOR, ...Array.from({ length: 7 }, (_, index) => `12D3KooWPeer${index}`)];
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

/** One missing asset, a sweep every minute, and what each peer answers at a given time. */
async function network(answer: (peerId: string, elapsedMs: number) => VmRecoveryFetchAnswer = () => 'clean-absent') {
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  const connected = new Set(PEERS);
  const unready = new Set<string>();
  const asked: Array<{ at: number; peerId: string }> = [];
  let looks = 0;
  const h = await createVmRecoveryHostHarness({
    name: 'VmMissingAssets', localCgId: CG, peers: PEERS, targetCount: 1, sizingUnavailable: true,
    targetForOrdinal: (ordinal) => ({ localCgId: CG, onChainCgId: '1', ordinal, kaId: String(ordinal),
      merkleRoot: 'root', reason: 'no-swm' as const, ual: buildReconciledKnowledgeAssetUal('mock:31337', ASSETS, BigInt(ordinal + 1)) }),
    onFetch: (peerId, targets, recovered) => {
      asked.push({ at: elapsed(), peerId });
      const given = answer(peerId, elapsed());
      if (given === 'found') for (const target of targets) recovered.add(target.ordinal);
      return given;
    },
  });
  agents.push(h.agent);
  h.internals.node.libp2p.getConnections = () => [...connected].map((peerId) => ({ remotePeer: { toString: () => peerId } }));
  h.internals.resolveCuratorPeerIdsForCg = async () => ({ peerIds: [CURATOR], curatorIsLocal: false, legacyTripleResolved: false });
  h.internals.waitForSyncProtocol = async (peer) => !unready.has(peer.toString());
  h.internals.vmReconcileRotationNow = () => elapsed();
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
    getKCCount: async () => 1, getHeadBlock: async () => 100,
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
  vi.spyOn(VmRecoveryMissingAssets.prototype, 'noteMissing').mockReturnValue(false);
}

describe('an asset that no peer has', () => {
  it('is asked for a few times a day after the first hour, with as few looks at the store and the chain', async () => {
    const quiet = await network();
    await quiet.runUntil(24 * HOUR);
    atTheOrdinaryPace();
    const before = await network();
    await before.runUntil(24 * HOUR);

    const later = quiet.asked.filter(({ at }) => at > 2 * HOUR);
    expect(later.length).toBeLessThanOrEqual(8);
    expect(quiet.asked.length).toBeLessThan(before.asked.length / 5);
    expect(quiet.looks()).toBeLessThan(before.looks() / 5);
    // Each round takes the peer whose answer is the oldest.
    expect(new Set(later.map(({ peerId }) => peerId)).size).toBe(later.length);
  }, 60_000);

  it('is asked for exactly as before in the first hour', async () => {
    const quiet = await network();
    await quiet.runUntil(HOUR);
    atTheOrdinaryPace();
    const before = await network();
    await before.runUntil(HOUR);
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
    expect(quiet.asked.filter(({ at }) => at > 2 * HOUR).length).toBeLessThanOrEqual(8);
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
    await net.pass(true);
    expect(net.asked).toHaveLength(asked + 1);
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
  /** Missing since 0, and one more clear answer at `at`. */
  const missing = (assets: VmRecoveryMissingAssets, at: number, asset = target(0), peerId = 'a') => {
    clock.now = 0; assets.noteAsked(asset, peerId); assets.noteMissing(asset, peerId);
    clock.now = at; assets.noteAsked(asset, peerId);
    return assets.noteMissing(asset, peerId);
  };
  beforeEach(() => { clock.now = 0; });

  it('pauses for half the time the asset has been missing, up to six hours', () => {
    const assets = memory();
    expect(missing(assets, HOUR - 1)).toBe(false);
    expect(assets.rests(target(0), ['a'])).toBe(false);
    for (const [age, pause] of [[HOUR, HOUR / 2], [4 * HOUR, 2 * HOUR], [100 * HOUR, MAX_PAUSE]] as const) {
      expect(missing(assets, age)).toBe(true);
      clock.now = age + pause - 1;
      expect(assets.rests(target(0), ['a'])).toBe(true);
      clock.now = age + pause;
      expect(assets.rests(target(0), ['a'])).toBe(false);
    }
  });

  it('asks a peer that never answered first, then the oldest answer, and a silent one last', () => {
    const assets = memory();
    expect(assets.nextRound(target(0), ['a'])).toBeUndefined();
    expect(assets.hasRested(target(0))).toBe(false);
    missing(assets, HOUR, target(0), 'late');
    expect(assets.hasRested(target(0))).toBe(true);
    expect(assets.nextRound(target(0), ['late', 'new'])).toEqual(['new', 'late']);
    clock.now = HOUR + 1; assets.noteAsked(target(0), 'later'); assets.noteMissing(target(0), 'later');
    for (let tries = 0; tries < 3; tries += 1) assets.noteAsked(target(0), 'silent');
    expect(assets.nextRound(target(0), ['silent', 'later', 'late', 'new'])).toEqual(['new', 'late', 'later', 'silent']);
    expect(assets.nextRound({ ...target(0), merkleRoot: 'other' }, ['a'])).toBeUndefined();
  });

  it('gives a peer without an answer three tries, and again when it reconnects', () => {
    const assets = memory();
    missing(assets, 4 * HOUR);
    assets.noteConnected('graph', ['a', 'silent']);
    for (const rests of [false, false, true]) {
      assets.noteAsked(target(0), 'silent');
      expect(assets.rests(target(0), ['a', 'silent'])).toBe(rests);
    }
    assets.noteConnected('graph', ['a', 'silent']);
    expect(assets.rests(target(0), ['a', 'silent'])).toBe(true);
    assets.noteConnected('graph', ['a']);
    assets.noteConnected('graph', ['a', 'silent']);
    expect(assets.rests(target(0), ['a', 'silent'])).toBe(false);
  });

  it('waits for a curator that was never asked only while it is connected', () => {
    const assets = memory(['curator']);
    missing(assets, 4 * HOUR);
    expect(assets.rests(target(0), ['a'])).toBe(true);
    expect(assets.rests(target(0), ['a', 'curator'])).toBe(false);
    assets.noteAsked(target(0), 'curator'); assets.noteMissing(target(0), 'curator');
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
    expect(assets.noteMissing(target(77), 'a')).toBe(false);
  });

  it('ends the pause of an asset that a write stored, and of no other', () => {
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
    // The next round goes on from what is known, and the pause that follows is a full one.
    expect(assets.nextRound(target(0), ['a', 'new'])).toEqual(['new', 'a']);
    fill(); assets.noteStored({ quads: [row('p', 'o')], removals: [{ graph: 'g', subject: 'ual-1' }] });
    expect(resting()).toEqual([true, false]);
  });

  it('starts no pause for what was stored while the peer answered', () => {
    const assets = memory();
    missing(assets, 4 * HOUR);
    assets.noteAsked(target(0), 'b');
    assets.noteStored({ quads: [{ graph: 'g', subject: 'head', predicate: 'http://dkg.io/ontology/kaUal', object: 'ual-0' }] });
    expect(assets.noteMissing(target(0), 'b')).toBe(false);
    expect(assets.rests(target(0), [])).toBe(false);
    assets.noteAsked(target(0), 'b');
    expect(assets.noteMissing(target(0), 'b')).toBe(true);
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
