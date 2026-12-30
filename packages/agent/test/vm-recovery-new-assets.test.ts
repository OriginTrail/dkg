// SPDX-License-Identifier: Apache-2.0
/**
 * How long a new asset takes to arrive when peers get it late or its graph waits after a
 * fetch that brought nothing (#4550). The queue, the pass and the recovery are the node's own,
 * over a simulated clock; the peers, the chain and the local look at one position are stand-ins.
 */
import { getBytes } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { createOperationContext, PROTOCOL_STORAGE_ACK } from '@origintrail-official/dkg-core';
import { buildReconciledKnowledgeAssetUal } from '../src/ka-identity.js';
import { createCursorState } from '../src/reconcile-cursor.js';
import { EXACT_BATCH_STREAM_PROTOCOL } from '../src/sync/exact-batch-stream-contract.js';
import type { VmReconcileSchedulingRuntime } from '../src/vm-reconcile-dispatcher.js';
import type { VmReconcileSource } from '../src/vm-reconcile-service.js';
import { VM_NEW_ASSET_MS, VM_NEW_ASSET_PAUSE_MS, VmRecoveryNewAssets } from '../src/internal/vm-recovery-new-assets.js';
import { VM_MISSING_ASSET_FRESH_MS } from '../src/vm-recovery-missing-assets.js';
import { VmRecoveryRotationPolicy } from '../src/vm-recovery-rotation-policy.js';
import { createVmRecoveryHostHarness, type VmRecoveryFetchAnswer } from './_helpers/vm-recovery-host.js';

const CG = '0x0000000000000000000000000000000000000001/new-assets';
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const NEVER = Number.POSITIVE_INFINITY;
const CURATOR = '12D3KooWAACurator';
const PEERS = [CURATOR, '12D3KooWPeer1', '12D3KooWPeer2', '12D3KooWPeer3'];
const agents: Array<{ stop(): Promise<void> }> = [];

beforeEach(() => { vi.stubEnv('DKG_EXACT_BATCH_STREAM_ENABLED', '0'); });
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(agents.splice(0).map((agent) => agent.stop()));
});

interface Asset {
  /** When the chain confirms it. Not after 0: it was there before the node looked. */
  readonly confirmedAt: number;
  /** How much later the node hears of that by an event. A pass can count the asset before it. */
  readonly eventAfter?: number;
  /** When the peers have it. */
  readonly heldAt: number | ((peerId: string) => number);
  /** When the chain confirms its second version, which the peers have at once. */
  readonly updatedAt?: number;
  /** Whether the node hears of that by an event. Otherwise it reads it from the chain some time. */
  readonly updateEvent?: boolean;
  /** The node has a copy, and two endpoints of the chain disagree: each look at it names another version. */
  readonly disputed?: boolean;
  /** The chain does not answer when the node looks at the asset after a fetch. */
  readonly unreadable?: boolean;
  /** The peers do not say whether they have it. */
  readonly unanswered?: boolean;
  /** Its first transfer breaks off halfway. */
  readonly breaksOff?: boolean;
}

interface GraphOptions {
  readonly turnMs?: number;
  readonly turns?: number;
  /** How long a peer takes to answer. */
  readonly answerMs?: number;
  readonly peers?: readonly string[];
  /** Which of them are connected. */
  readonly connectedAt?: (atMs: number, peerId: string) => boolean;
  readonly role?: 'edge' | 'core';
  readonly curatorKnown?: boolean | ((atMs: number) => boolean);
  readonly privateGraph?: boolean;
  /** The peers are Cores: one that has just delivered several assets is asked for several at once. */
  readonly cores?: boolean;
  /** When the node itself has no room for a fetch. */
  readonly full?: (atMs: number) => boolean;
}

/** Assets that were on chain before the node looked, and that no peer has. */
const older = (count: number): Asset[] => Array.from({ length: count }, () => ({ confirmedAt: 0, heldAt: NEVER }));

/**
 * One graph on a node that follows many: a chain event starts a pass, and so does the node
 * itself, but the graph's turn in the sweep comes only every `turnMs`.
 */
async function graph(
  assets: readonly Asset[],
  {
    turnMs = 5 * MINUTE, turns = 24, answerMs = 0, peers = PEERS, connectedAt = () => true, role = 'edge', curatorKnown = true,
    privateGraph = false, cores = false, full = () => false,
  }: GraphOptions = {},
) {
  const heldAt = (ordinal: number, peerId: string) => {
    const { heldAt: at } = assets[ordinal]!;
    return typeof at === 'number' ? at : at(peerId);
  };
  let elapsed = () => 0;
  let looks = 0;
  const version = (ordinal: number) => {
    const { disputed, updatedAt = NEVER } = assets[ordinal]!;
    return disputed ? 1 + looks % 2 : elapsed() >= updatedAt ? 2 : 1;
  };
  const kaId = (ordinal: number) => BigInt(ordinal + 1);
  const merkleRoot = (ordinal: number) => `0x${(ordinal * 10 + version(ordinal)).toString(16).padStart(64, '0')}`;
  const chain = new MockChainAdapter();
  const storageAddress = await chain.getDKGKnowledgeAssetsAddress();
  const passes: Array<{ at: number; source: VmReconcileSource }> = [];
  const asked: Array<{ at: number; peerId: string; ordinals: number[]; source: VmReconcileSource }> = [];
  const arrivedAt = new Map<number, number>();
  const looked: Array<{ at: number; ordinal: number; source: VmReconcileSource }> = [];
  const justFetched = new Set<number>();
  const brokenOff = new Set<number>();
  /** The chain is asked for the version of an asset only when the node has some copy of it. */
  const hasCopy = new Set([...assets.keys()].filter((ordinal) => assets[ordinal]!.disputed));
  const target = (ordinal: number) => ({
    localCgId: CG, onChainCgId: '1', ordinal, kaId: String(kaId(ordinal)), merkleRoot: hasCopy.has(ordinal) ? merkleRoot(ordinal) : '',
    reason: 'no-swm' as const, ual: buildReconciledKnowledgeAssetUal(chain.chainId, storageAddress, kaId(ordinal)),
  });
  const h = await createVmRecoveryHostHarness({
    name: 'VmNewAssets', localCgId: CG, peers, targetCount: assets.length, sizingUnavailable: !cores, accessPolicy: privateGraph ? 1 : 0,
    targetForOrdinal: target,
    onFetch: async (peerId, targets, recovered): Promise<VmRecoveryFetchAnswer> => {
      asked.push({ at: elapsed(), peerId, ordinals: targets.map(({ ordinal }) => ordinal), source: passes.at(-1)!.source });
      const wanted = targets.map(({ ordinal }) => {
        const { updatedAt = NEVER } = assets[ordinal]!;
        return { ordinal, sent: version(ordinal), held: elapsed() >= Math.min(updatedAt, heldAt(ordinal, peerId)) };
      });
      if (answerMs > 0) await new Promise((resolve) => { setTimeout(resolve, answerMs); });
      for (const { ordinal } of wanted) justFetched.add(ordinal);
      if (targets.some(({ ordinal }) => assets[ordinal]!.breaksOff && !brokenOff.has(ordinal))) {
        for (const { ordinal } of targets) brokenOff.add(ordinal);
        return { disposition: 'incomplete', interruption: 'phase-timed-out' };
      }
      if (targets.some(({ ordinal }) => assets[ordinal]!.unanswered)) return 'incomplete';
      for (const { ordinal, sent, held } of wanted) {
        if (held) hasCopy.add(ordinal);
        // The chain can have left the copy behind meanwhile.
        if (!held || sent !== version(ordinal)) continue;
        recovered.add(ordinal);
        if (!arrivedAt.has(ordinal)) arrivedAt.set(ordinal, elapsed());
      }
      return wanted.every(({ held }) => held) ? 'found' : wanted.some(({ held }) => held) ? 'incomplete' : 'clean-absent';
    },
  });
  agents.push(h.agent);
  vi.spyOn(h.agent, 'isPrivateContextGraph').mockResolvedValue(privateGraph);
  if (cores) {
    vi.stubEnv('DKG_EXACT_BATCH_STREAM_ENABLED', '1');
    for (const peerId of peers) h.internals.peerCapabilityRegistry.observe(peerId, { source: 'identify-snapshot', protocols: [PROTOCOL_STORAGE_ACK] });
    vi.spyOn(h.agent, 'getPeerProtocols').mockResolvedValue([EXACT_BATCH_STREAM_PROTOCOL]);
    vi.spyOn(h.agent, 'resolveRegisteredContextGraphAuthority').mockResolvedValue({ kind: 'public', onChainId: '1' } as never);
  }
  h.internals.resolveCuratorPeerIdsForCg = async () => {
    const known = typeof curatorKnown === 'boolean' ? curatorKnown : curatorKnown(elapsed());
    return {
      peerIds: known ? [CURATOR] : [], curatorIsLocal: false, legacyTripleResolved: false,
      ...(typeof curatorKnown === 'boolean' ? {} : { lookupFailed: !known }),
    };
  };
  /** When the node wanted to fetch something and had no room for it. */
  const refusedAt: number[] = [];
  const hasRoom = () => {
    const room = !full(elapsed());
    if (!room) refusedAt.push(elapsed());
    return room;
  };
  const fetch = h.internals.syncExactKnowledgeAssetsFromPeerDetailed;
  h.internals.syncExactKnowledgeAssetsFromPeerDetailed = async (...request) => hasRoom() ? fetch(...request) : {
    admission: 'local-admission-deferred', disposition: 'incomplete',
    result: { fetchedDataTriples: 0, fetchedMetaTriples: 0, insertedTriples: 0, failedPeers: 0, failedPhases: 0, deferredBackpressure: 1 },
  };
  vi.spyOn(h.agent, 'vmRecoverySyncAdmissionAvailable').mockImplementation(hasRoom);
  const look = h.internals.reconcileChainOrdinal;
  h.internals.reconcileChainOrdinal = async (cg, onChainCgId, ordinal, head) => {
    looks += 1;
    looked.push({ at: elapsed(), ordinal, source: passes.at(-1)!.source });
    if (justFetched.delete(ordinal) && assets[ordinal]!.unreadable) return { status: 'pending' };
    const outcome = await look(cg, onChainCgId, ordinal, head);
    return outcome.status === 'pending' ? { status: 'pending', recovery: target(ordinal) } : outcome;
  };

  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: 1_800_000_000_000 });
  const startedAt = Date.now();
  elapsed = () => Date.now() - startedAt;
  h.internals.vmReconcileRotationNow = () => elapsed();

  // From here on the pass is the node's own, down to the request to a peer. The one cast is for private seams.
  const node = h.agent as any;
  node.config.nodeRole = role;
  node.node.libp2p.getConnections = () => peers.filter((peerId) => connectedAt(elapsed(), peerId))
    .map((peerId) => ({ remotePeer: { toString: () => peerId } }));
  const cursor = createCursorState(0);
  const sub = { subscribed: true, onChainId: '1' };
  node.subscribedContextGraphs.set(CG, sub);
  node.resolveLocalCgIdByOnChainId = () => CG;
  node.resolveVmReconcileTarget = async () => ({ kind: 'subscription', onChainId: '1', onChainCgId: 1n, cursor, sub });
  node.isVmReconcileTargetCurrent = () => true;
  node.checkVmReconcileBinding = async () => true;
  node.startVmRefreshWorker = () => undefined;
  node.persistVmReconcileWatermark = async () => undefined;
  node.emitVmReconcileTelemetry = () => undefined;
  const upkeep = vi.fn(async () => undefined);
  node.healStrandedScopedKCs = upkeep;
  const dependencies = node.createVmReconcileDeps.bind(node);
  node.createVmReconcileDeps = (...args: unknown[]) => ({
    ...dependencies(...args),
    getKCCount: async () => assets.filter(({ confirmedAt }) => confirmedAt <= elapsed()).length,
    getHeadBlock: async () => 100, readKaIds: undefined, confirmationDepth: 0,
    reconcileOrdinal: h.internals.reconcileChainOrdinal,
  });
  const failures: string[] = [];
  node.log.warn = (_ctx: unknown, message: string) => { failures.push(message); };
  const execute = node.executeVmReconcileForCg.bind(node);
  node.executeVmReconcileForCg = (key: string, source: VmReconcileSource) => {
    passes.push({ at: elapsed(), source });
    // Otherwise a graph that sets off one pass after the other never lets the clock go on.
    return passes.at(-1_000)?.at === elapsed() ? Promise.reject(new Error('goes on for ever')) : execute(key, source);
  };
  const runtime: VmReconcileSchedulingRuntime<unknown> = node.ensureVmReconcileScheduling();
  node.prepareVmReconcileSweep = () => ({ scheduling: runtime, bound: [CG], unbound: [] });
  const ctx = createOperationContext('system');
  for (const [ordinal, { confirmedAt, eventAfter = 0, updatedAt, updateEvent }] of assets.entries()) {
    if (confirmedAt > 0) setTimeout(() => { void h.agent.handleKARegisteredNudge('1', kaId(ordinal), ctx); }, confirmedAt + eventAfter);
    if (updateEvent) setTimeout(() => { void h.agent.handleKAUpdatedNudge(kaId(ordinal), getBytes(merkleRoot(ordinal)), ctx); }, updatedAt);
  }
  for (let turn = 1; turn <= turns; turn += 1) setTimeout(() => { runtime.triggerPeriodic(CG); }, turn * turnMs);
  runtime.triggerLive(CG);
  const runUntil = async (untilMs: number) => {
    await vi.advanceTimersByTimeAsync(untilMs - elapsed());
    let idle = false;
    void runtime.waitForIdle().then(() => { idle = true; });
    // A pass that waits for an answer needs the clock to go on.
    while (!idle) await vi.advanceTimersByTimeAsync(10);
    expect(failures).toEqual([]);
  };
  const questionsFor = (ordinal: number) => asked.filter(({ ordinals }) => ordinals.includes(ordinal));
  return { h, runtime, cursor, passes, asked, refusedAt, looked, arrivedAt, upkeep, questionsFor, runUntil };
}

describe('a new asset', () => {
  it.each(['edge', 'core'] as const)('does not wait for another one that no peer has yet (%s)', async (role) => {
    const net = await graph([
      { confirmedAt: 0, heldAt: 0 },
      { confirmedAt: 10 * SECOND, heldAt: NEVER },
      { confirmedAt: 15 * SECOND, heldAt: 15 * SECOND },
      { confirmedAt: 20 * SECOND, heldAt: 20 * SECOND },
    ], { role });
    await net.runUntil(4 * MINUTE);
    expect([...net.arrivedAt]).toEqual([[0, 0], [2, 15 * SECOND], [3, 20 * SECOND]]);
  });

  it.each([true, false])('is asked for again ten seconds later when the peers did not have it yet (curator known: %s)', async (curatorKnown) => {
    const net = await graph([{ confirmedAt: 0, heldAt: 0 }, { confirmedAt: 10 * SECOND, heldAt: 18 * SECOND }], { curatorKnown });
    await net.runUntil(4 * MINUTE);
    expect([...net.arrivedAt]).toEqual([[0, 0], [1, 20 * SECOND]]);
    expect(net.passes.at(-1)).toEqual({ at: 20 * SECOND, source: 'new-asset' });
  });

  it.each([1, 25])('whose round comes while the node has no room for a fetch is asked for as soon as it has (%i at once)', async (count) => {
    const news = Array.from({ length: count }, () => ({ confirmedAt: 10 * SECOND, heldAt: 18 * SECOND }));
    // No turn in the sweep and no further event helps.
    const net = await graph([{ confirmedAt: 0, heldAt: 0 }, ...news], { turns: 0, full: (at) => at >= 19 * SECOND && at < 22 * SECOND });
    await net.runUntil(MINUTE);
    expect(net.refusedAt[0], 'the round comes while there is no room').toBe(20 * SECOND);
    const arrivals = news.map((_, index) => net.arrivedAt.get(index + 1) ?? NEVER);
    expect(Math.min(...arrivals)).toBeGreaterThanOrEqual(22 * SECOND);
    expect(Math.max(...arrivals)).toBeLessThanOrEqual(25 * SECOND);
    // Once each since then: the refused fetch is not made up for from every peer.
    expect(news.map((_, index) => net.questionsFor(index + 1).map(({ at }) => at).filter((at) => at >= 19 * SECOND)))
      .toEqual(arrivals.map((at) => [at]));
  });

  it('that arrives as a share between two rounds sets off no further pass', async () => {
    const net = await graph([{ confirmedAt: 10 * SECOND, heldAt: NEVER }]);
    await net.runUntil(15 * SECOND);
    net.h.recovered.add(0);
    net.runtime.triggerLive(CG);
    await net.runUntil(16 * SECOND);
    const passes = net.passes.length;
    await net.runUntil(4 * MINUTE);
    expect(net.passes).toHaveLength(passes);
  });

  it('that waits for its next round is named in the log of a pass that asks nobody', async () => {
    const net = await graph([{ confirmedAt: 10 * SECOND, heldAt: NEVER }]);
    const info = vi.spyOn(net.h.agent['log'], 'info');
    await net.runUntil(15 * SECOND);
    net.runtime.triggerLive(CG);
    await net.runUntil(16 * SECOND);
    expect(info.mock.calls.map(([, message]) => message).filter((message) => message.includes('skipped'))).toEqual([
      expect.stringMatching(/ skipped by exact-recovery backoff \(slots=1 candidates=4 failures=1 retryInMs=49\d\d\)$/),
    ]);
  });

  it('is asked for from every known peer, again after 10, 20, 40 ... seconds, and after ten minutes no more by itself', async () => {
    const net = await graph([{ confirmedAt: 0, heldAt: 0 }, { confirmedAt: 10 * SECOND, heldAt: NEVER }], { turnMs: 60 * MINUTE });
    await net.runUntil(50 * MINUTE);
    const rounds = new Map<number, string[]>();
    for (const { at, peerId } of net.questionsFor(1)) rounds.set(at / SECOND, [...rounds.get(at / SECOND) ?? [], peerId]);
    expect([...rounds]).toEqual([10, 20, 40, 80, 160, 320].map((at) => [at, PEERS]));
    expect(net.passes.at(-1)!.at).toBe(320 * SECOND);
  });

  it('is asked for at once in its newer version when the chain moved on during the fetch', async () => {
    const net = await graph([
      { confirmedAt: 0, heldAt: 0 },
      { confirmedAt: 10 * SECOND, heldAt: 10 * SECOND, updatedAt: 11 * SECOND },
      { confirmedAt: 30 * SECOND, heldAt: 30 * SECOND },
    ], { answerMs: 2 * SECOND });
    await net.runUntil(4 * MINUTE);
    expect(net.arrivedAt.get(1)).toBeLessThan(20 * SECOND);
    expect(net.arrivedAt.get(2)).toBeLessThan(35 * SECOND);
  });

  it('that nobody had for long is asked for at once when the chain reports another version of it', async () => {
    const net = await graph([
      { confirmedAt: 0, heldAt: NEVER },
      { confirmedAt: 0, heldAt: NEVER, updatedAt: 3 * MINUTE + 7 * SECOND, updateEvent: true },
    ]);
    await net.runUntil(4 * MINUTE);
    expect([...net.arrivedAt]).toEqual([[1, 3 * MINUTE + 7 * SECOND]]);
  });

  it('is asked for at once when the chain reports another version, also after a pass that found many others missing', async () => {
    // The node hears of the others later, so they are not new.
    const others = Array.from({ length: 6 }, () => ({ confirmedAt: 10 * SECOND, eventAfter: 60 * MINUTE, heldAt: NEVER }));
    const net = await graph([
      { confirmedAt: 10 * SECOND, heldAt: NEVER, updatedAt: 75 * SECOND, updateEvent: true }, ...others,
    ], { turnMs: 70 * SECOND });
    // One pass finds more missing assets than this node remembers.
    const { newAssets } = (net.h.agent as any).vmReconcileRotationPolicy;
    newAssets.options = { ...newAssets.options, maxEntries: 3 };
    await net.runUntil(74 * SECOND);
    // Its next round comes at 80 s. The pass at 70 s found all of them missing, it first.
    expect(net.questionsFor(0).at(-1)!.at).toBe(40 * SECOND);
    expect(net.looked.filter(({ at }) => at === 70 * SECOND).map(({ ordinal }) => ordinal).slice(0, 7)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    await net.runUntil(2 * MINUTE);
    expect([...net.arrivedAt]).toEqual([[0, 75 * SECOND]]);
  });

  it.each<[string, Partial<Asset>, GraphOptions]>([
    ['no peer has it', {}, {}],
    ['no peer says whether it has it', { unanswered: true }, {}],
    ['a peer comes and goes', {}, { connectedAt: (at, peerId) => peerId !== PEERS[2] || at % (14 * SECOND) < 7 * SECOND }],
    ['its curator is found only now and then', {}, { curatorKnown: (at) => at % (14 * SECOND) < 7 * SECOND }],
    ['two endpoints of the chain name different versions of it', { disputed: true }, {}],
    ['the chain does not answer after a fetch', { unreadable: true }, {}],
  ])('is asked for in its rounds alone, although a pass runs every five seconds, while %s', async (_reason, asset, options) => {
    const others = Array.from({ length: 116 }, (_, i) => ({ confirmedAt: (i + 3) * 5 * SECOND, heldAt: 0 }));
    const net = await graph([{ confirmedAt: 10 * SECOND, heldAt: NEVER, ...asset }, ...others], { answerMs: 100, ...options });
    await net.runUntil(10 * MINUTE - SECOND);
    const rounds: number[][] = [];
    for (const { at } of net.questionsFor(0)) {
      if (at - (rounds.at(-1)?.at(-1) ?? 0) > 4 * SECOND) rounds.push([]);
      rounds.at(-1)!.push(at);
    }
    const startedAt = rounds.map(([at]) => Math.floor(at! / SECOND));
    expect(startedAt.slice(0, 5)).toEqual([10, 20, 40, 80, 160]);
    // From the sixth on, a round comes as soon as an older asset would be asked for, if that is sooner.
    expect(startedAt.length).toBeGreaterThan(5);
    expect(startedAt.slice(5).filter((at, index) => at - startedAt[index + 4]! < 2 * 60)).toEqual([]);
    expect(Math.max(...rounds.map((questions) => questions.length))).toBeLessThanOrEqual(PEERS.length + 1);
    expect(net.arrivedAt.size).toBe(others.length);
  });

  it('is asked for from the first peers again at once when one leaves in the middle of a round', async () => {
    const peers = [CURATOR, ...Array.from({ length: 11 }, (_, index) => `12D3KooWPeer${index + 10}`)];
    const net = await graph([{ confirmedAt: 10 * SECOND, heldAt: (peerId) => (peerId === CURATOR ? 12 * SECOND : NEVER) }],
      { peers, answerMs: SECOND, connectedAt: (at, peerId) => peerId !== peers.at(-1) || at < 13 * SECOND });
    await net.runUntil(MINUTE);
    // The round over all twelve would take until 22 s, and the pause after it ten seconds more.
    expect(net.arrivedAt.get(0)).toBeLessThanOrEqual(16 * SECOND);
  });

  it('is asked for within seconds after the first peer connects', async () => {
    const net = await graph([{ confirmedAt: 10 * SECOND, heldAt: 0 }], { connectedAt: (at) => at >= 17 * SECOND });
    await net.runUntil(MINUTE);
    expect([...net.arrivedAt]).toEqual([[0, 20 * SECOND]]);
  });

  it('is asked for within seconds after a peer may be asked again whose stream broke', async () => {
    const net = await graph([{ confirmedAt: 10 * SECOND, heldAt: 0 }]);
    const setbacks = (net.h.agent as any).vmReconcileStreamSetbackPolicy;
    vi.spyOn(setbacks, 'heldOff').mockImplementation((_cg, _peerId, now) => (now as number) < 17 * SECOND);
    await net.runUntil(MINUTE);
    expect([...net.arrivedAt]).toEqual([[0, 20 * SECOND]]);
  });

  it('is asked for within seconds after a pass that gave up because what it knew of the holder ran out', async () => {
    const net = await graph([{ confirmedAt: 10 * SECOND, heldAt: 0 }]);
    const preference = (net.h.agent as any).vmReconcilePublicCoreTransportPreferencePolicy;
    vi.spyOn(preference, 'canReuse').mockReturnValueOnce(true);
    vi.spyOn(preference, 'revalidateReuse').mockReturnValueOnce(false);
    await net.runUntil(MINUTE);
    expect([...net.arrivedAt]).toEqual([[0, 20 * SECOND]]);
  });

  it('is asked for again at once when the curator of its private graph breaks off, also while the graph pauses', async () => {
    const net = await graph([
      { confirmedAt: 0, heldAt: NEVER },
      { confirmedAt: 10 * SECOND, heldAt: (peerId) => peerId === CURATOR ? 0 : NEVER, breaksOff: true },
    ], { privateGraph: true });
    await net.runUntil(MINUTE);
    expect(net.questionsFor(1).map(({ at, peerId }) => [at, peerId])).toEqual(Array(2).fill([10 * SECOND, CURATOR]));
    expect([...net.arrivedAt]).toEqual([[1, 10 * SECOND]]);
  });

  it('is asked for in its round also when more are due than one pass takes, and the scan stands among them', async () => {
    const news = Array.from({ length: 25 }, () => ({ confirmedAt: 10 * SECOND, heldAt: NEVER }));
    const net = await graph([{ confirmedAt: 0, heldAt: 0 }, ...news]);
    await net.runUntil(19 * SECOND);
    net.cursor.scanOrdinal = 18;
    const asked = net.asked.length;
    await net.runUntil(21 * SECOND);
    const round = net.asked.slice(asked).flatMap(({ ordinals }) => ordinals);
    expect(news.map((_, i) => round.filter((ordinal) => ordinal === i + 1).length)).toEqual(Array(25).fill(PEERS.length));
    expect(net.cursor.scanOrdinal).toBe(18);
  });

  it('is asked for at its event also when many come at once and the only peer is asked for one at a time', async () => {
    const news = Array.from({ length: 25 }, () => ({ confirmedAt: 10 * SECOND, heldAt: NEVER }));
    const net = await graph([{ confirmedAt: 0, heldAt: 0 }, ...news], { peers: [CURATOR], answerMs: 50 });
    await net.runUntil(13 * SECOND);
    expect(news.filter((_, index) => net.questionsFor(index + 1).length === 0)).toEqual([]);
    expect(net.passes.at(-1)!.source).toBe('new-asset');
  });

  it('is asked for in its round also when more are due than the only peer is asked for at once', async () => {
    const news = Array.from({ length: 25 }, () => ({ confirmedAt: 10 * SECOND, heldAt: NEVER }));
    // The first pass at 14 s gets all three of them, so the peer counts as one that has the graph's assets.
    const delivered = Array.from({ length: 3 }, () => ({ confirmedAt: 14 * SECOND, heldAt: 14 * SECOND }));
    const net = await graph([{ confirmedAt: 0, heldAt: 0 }, ...news, ...delivered], { peers: [CURATOR], cores: true, answerMs: 50 });
    await net.runUntil(19 * SECOND);
    expect([...net.arrivedAt.keys()].sort((a, b) => a - b)).toEqual([0, 26, 27, 28]);
    const before = net.asked.length;
    await net.runUntil(23 * SECOND);
    const round = net.asked.slice(before);
    expect(round[0]!.ordinals).toHaveLength(10);
    expect(round.flatMap(({ ordinals }) => ordinals).sort((a, b) => a - b)).toEqual(news.map((_, index) => index + 1));
  });

  it('is asked for from every peer also when the pass finds a newer one before its event, and the pause holds that one back', async () => {
    const net = await graph([
      { confirmedAt: 0, heldAt: NEVER },
      { confirmedAt: 10 * SECOND, heldAt: (peerId) => peerId === PEERS[3] ? 0 : NEVER },
      { confirmedAt: 10 * SECOND, eventAfter: 30 * SECOND, heldAt: NEVER },
    ]);
    await net.runUntil(9 * SECOND);
    const [passes, upkeep] = [net.passes.length, net.upkeep.mock.calls.length];
    await net.runUntil(11 * SECOND);
    expect([...net.arrivedAt]).toEqual([[1, 10 * SECOND]]);
    expect(net.questionsFor(2)).toEqual([]);
    // The graph's own passes end as they always did, with their upkeep, and those for the new asset come after them.
    const sources = net.passes.slice(passes).map(({ source }) => source);
    const own = sources.indexOf('new-asset');
    expect(sources).toEqual([...Array(own).fill('live'), ...Array(sources.length - own).fill('new-asset')]);
    expect(net.upkeep.mock.calls.length).toBe(upkeep + 1);
  });

  describe.each([['found', true], ['not found', () => false]])('that a pass finds before its event (curator %s)', (_found, curatorKnown) => {
    it('is asked for from the other peers first when only some were asked by then', async () => {
      const net = await graph([
        { confirmedAt: 0, heldAt: 0 },
        { confirmedAt: 10 * SECOND, heldAt: NEVER },
        { confirmedAt: 10 * SECOND, eventAfter: 5 * SECOND, heldAt: NEVER },
      ], { answerMs: 2 * SECOND, curatorKnown });
      await net.runUntil(MINUTE);
      const questions = net.questionsFor(2);
      expect(questions[0]!.at).toBeLessThan(15 * SECOND);
      expect(questions[3]!.at).toBeGreaterThan(15 * SECOND);
      expect(questions.slice(0, 4).map(({ peerId }) => peerId).sort()).toEqual([...PEERS].sort());
      // That was its first round: the second one follows ten seconds after it.
      expect(questions[4]!.at - questions[3]!.at).toBeLessThanOrEqual(16 * SECOND);
    });

    it('is asked for from all of them once more at the event when all were asked by then', async () => {
      const net = await graph([
        { confirmedAt: 0, heldAt: 0 },
        { confirmedAt: 10 * SECOND, heldAt: NEVER },
        { confirmedAt: 10 * SECOND, eventAfter: 5 * SECOND, heldAt: 12 * SECOND },
      ], { curatorKnown });
      await net.runUntil(MINUTE);
      expect(net.questionsFor(2).filter(({ at }) => at === 10 * SECOND)).toHaveLength(PEERS.length);
      expect(net.arrivedAt.get(2)).toBe(15 * SECOND);
    });
  });

  it('is asked for from the first peer again at the event of another version in the middle of a round', async () => {
    const net = await graph([{ confirmedAt: 0, heldAt: NEVER, updatedAt: 3 * SECOND, updateEvent: true }], { answerMs: 2 * SECOND });
    await net.runUntil(MINUTE);
    expect(net.questionsFor(0).map(({ at, peerId }) => [at / SECOND, peerId])).toEqual([[0, PEERS[0]], [2, PEERS[1]], [4, PEERS[0]]]);
  });

  it('arrives within seconds in a steady row of which each event comes when the next one is on chain', async () => {
    const row = Array.from({ length: 20 }, (_, i) => {
      const confirmedAt = (10 + 6 * i) * SECOND;
      return { confirmedAt, eventAfter: 6 * SECOND, heldAt: confirmedAt + 9 * SECOND };
    });
    const net = await graph([{ confirmedAt: 0, heldAt: 0 }, ...row]);
    await net.runUntil(4 * MINUTE);
    const waited = row.map(({ heldAt }, i) => (net.arrivedAt.get(i + 1) ?? NEVER) - heldAt);
    expect(Math.max(...waited)).toBeLessThanOrEqual(10 * SECOND);
  });

  // The node asks for events every so many seconds: one answer reports all assets of that time, and a pass counts some before it.
  describe.each([[6, 6, 8, 0], [4, 12, 14, 0], [4, 12, 14, 60]])(
    'in a random row, one in about %i s, events every %i s, the first peer has it after %i s or up to 12 s more, %i older ones are missing',
    (gap, poll, after, missing) => {
      it.each([1, 2, 3, 4, 5, 6, 7, 8])('arrives by its next round (row %i)', async (seed) => {
        let last = seed * 7_919;
        const random = (upTo: number) => { last = (last * 48_271) % 2_147_483_647; return (last / 2_147_483_647) * upTo; };
        let at = 10;
        const row = Array.from({ length: 24 }, () => {
          at += random(2 * gap);
          const event = Math.ceil((at + poll) / poll) * poll;
          const first = at + after + random(12);
          return { event, first, confirmedAt: at * SECOND, eventAfter: (event - at) * SECOND, heldAt: (peerId: string) => (first + 3 * PEERS.indexOf(peerId)) * SECOND };
        });
        const net = await graph([...older(missing), { confirmedAt: 0, heldAt: 0 }, ...row]);
        await net.runUntil((at + 300) * SECOND);
        // Rounds come 10, 30, 70, 150 ... s after the event, on a grid of 5 s: at any time the next one is as far away as the event is past, and 15 s.
        const beyond = row.map(({ event, first }, i) => {
          const since = Math.max(event, first);
          return (net.arrivedAt.get(missing + 1 + i) ?? NEVER) / SECOND - since - (since - event + 15);
        });
        expect(Math.max(...beyond)).toBeLessThanOrEqual(0);
      });
    },
  );

  it('is looked at once in its round when the chain does not answer', async () => {
    const net = await graph([{ confirmedAt: 0, heldAt: 0 }, { confirmedAt: 10 * SECOND, heldAt: NEVER }]);
    await net.runUntil(19 * SECOND);
    // The scan over the graph has left it over, and something has arrived since: that alone would start the scan again.
    net.cursor.passedOver = { ordinals: new Set([1]), progressed: true };
    let looks = 0;
    net.h.internals.reconcileChainOrdinal = async () => {
      looks += 1;
      if (looks > 50) throw new Error('goes on for ever');
      return { status: 'pending' };
    };
    await net.runUntil(29 * SECOND);
    expect(looks).toBe(1);
  });

  it('arrives within seconds in a burst of which half cannot be had', async () => {
    const burst = Array.from({ length: 40 }, (_, i) => ({ confirmedAt: MINUTE, heldAt: i % 2 ? MINUTE + 8 * SECOND : NEVER }));
    const net = await graph([...older(60), ...burst]);
    await net.runUntil(3 * MINUTE);
    const arrived = burst.flatMap(({ heldAt }, i) => heldAt === NEVER ? [] : [net.arrivedAt.get(60 + i)]);
    expect(arrived).toEqual(Array(20).fill(MINUTE + 10 * SECOND));
  });
});

describe('the older missing assets of a graph with new ones', () => {
  /** When each of the first `count` assets was asked for at each peer. */
  const askedForOlder = ({ asked }: Awaited<ReturnType<typeof graph>>, count: number) => {
    const times = new Map<string, number[]>();
    for (const { at, peerId, ordinals } of asked) for (const ordinal of ordinals.filter((one) => one < count)) {
      times.set(`${ordinal} from ${peerId}`, [...times.get(`${ordinal} from ${peerId}`) ?? [], at]);
    }
    return times;
  };

  it('are asked for as often as by passes that come as often without news, at most a few passes later', async () => {
    const news = Array.from({ length: 118 }, (_, i) => {
      const at = (i + 1) * 5 * SECOND;
      return { confirmedAt: at, heldAt: at + (i % 4) * 10 * SECOND };
    });
    const withNews = await graph([...older(5), ...news]);
    await withNews.runUntil(10 * MINUTE);
    const without = await graph(older(5), { turnMs: 5 * SECOND, turns: 119 });
    await without.runUntil(10 * MINUTE);
    const expected = askedForOlder(without, 5);
    const actual = askedForOlder(withNews, 5);
    expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
    expect(expected.size).toBe(5 * PEERS.length);
    for (const [question, times] of expected) {
      const later = actual.get(question)!.map((at, index) => at - times[index]!);
      expect(later, question).toHaveLength(times.length);
      expect(later.filter((ms) => ms < 0 || ms > 15 * SECOND), question).toEqual([]);
    }
  });

  it('wait for the end of the pause of their graph', async () => {
    // With one peer to ask, the first passes end before all of them were asked for.
    const net = await graph([...older(40), ...[10, 62].map((at) => ({ confirmedAt: at * SECOND, heldAt: 0 }))], { peers: [CURATOR] });
    const asked = () => new Set(net.asked.flatMap(({ ordinals }) => ordinals));
    await net.runUntil(9 * SECOND);
    const before = asked();
    const recover = vi.spyOn(net.h.internals, 'recoverVmReconcileBatch');
    await net.runUntil(61 * SECOND);
    expect(asked()).toEqual(new Set([...before, 40]));
    // The scan learns of the first one that the pause held back.
    expect((await recover.mock.results[0]!.value).heldBackOrdinal).toBe(0);
    await net.runUntil(63 * SECOND);
    expect(asked().size).toBeGreaterThan(before.size + 2);
  });

  it.each(['live', 'manual'] as const)('do not hold the scan back when they rest by themselves (%s)', async (source) => {
    const net = await graph([...older(5), { confirmedAt: 10 * SECOND, heldAt: 0 }]);
    await net.runUntil(9 * SECOND);
    const recover = vi.spyOn(net.h.internals, 'recoverVmReconcileBatch');
    if (source === 'manual') setTimeout(() => { void net.runtime.dispatch(CG, 'manual'); }, SECOND);
    await net.runUntil(11 * SECOND);
    expect(net.passes.at(-1)?.source).toBe(source);
    expect(net.arrivedAt.get(5)).toBe(10 * SECOND);
    const results = await Promise.all(recover.mock.results.map(({ value }) => value));
    expect(results.length).toBeGreaterThan(0);
    expect(results.filter(({ heldBackOrdinal }) => heldBackOrdinal !== undefined)).toEqual([]);
  });

  it('are left to the other passes by one for a new asset: no look, no question, no upkeep, the same place in the scan', async () => {
    const net = await graph([...older(30), { confirmedAt: 10 * SECOND, heldAt: NEVER }]);
    const sweepOutcomes = vi.spyOn(net.runtime, 'recordSweepOutcome');
    await net.runUntil(19 * SECOND);
    const before = structuredClone(net.cursor);
    const [upkeep, outcomes, passes] = [net.upkeep.mock.calls.length, sweepOutcomes.mock.calls.length, net.passes.length];
    await net.runUntil(4 * MINUTE);
    expect(new Set(net.passes.slice(passes).map(({ source }) => source))).toEqual(new Set(['new-asset']));
    expect(net.looked.filter(({ source, ordinal }) => source === 'new-asset' && ordinal !== 30)).toEqual([]);
    expect(net.asked.filter(({ source, ordinals }) => source === 'new-asset' && String(ordinals) !== '30')).toEqual([]);
    expect(net.cursor).toEqual(before);
    expect([net.upkeep.mock.calls.length, sweepOutcomes.mock.calls.length]).toEqual([upkeep, outcomes]);
  });
});

describe('what the node remembers of new assets', () => {
  const asset = (ordinal: number, version = 1, localCgId = 'graph') =>
    ({ localCgId, onChainCgId: '1', ordinal, kaId: `asset-${ordinal}`, merkleRoot: `0x${ordinal}${version}` });

  /** `asksFor`: whether a pass for new assets would ask for this one now. */
  function memory(maxEntries = 100) {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: 0 });
    const newAssets = new VmRecoveryNewAssets({ now: () => Date.now(), maxEntries });
    const due: Array<[string, number]> = [];
    newAssets.onDue = (localCgId) => { due.push([localCgId, Date.now()]); };
    return { newAssets, due, asksFor: (one: ReturnType<typeof asset>) => !newAssets.rests(one) };
  }

  it('takes an asset as new for ten minutes from the first event of it', () => {
    const { newAssets, asksFor } = memory();
    newAssets.noteEvent('asset-2');
    expect(asksFor(asset(2))).toBe(false); // No pass has found it missing.
    expect(newAssets.noteMissing(asset(1))).toBe(false);
    expect(asksFor(asset(1))).toBe(false);
    // A pass met it before the event: the node learns where, and may ask at once.
    expect(newAssets.noteEvent('asset-1')).toEqual([expect.objectContaining({ localCgId: 'graph', onChainCgId: '1', ordinal: 1 })]);
    expect(newAssets.noteMissing(asset(1))).toBe(true);
    vi.advanceTimersByTime(VM_NEW_ASSET_MS - 1);
    // The event is handled twice.
    expect(newAssets.noteEvent('asset-1')).toEqual([]);
    expect(asksFor(asset(1))).toBe(true);
    vi.advanceTimersByTime(1);
    expect(asksFor(asset(1))).toBe(false);
    expect(newAssets.noteMissing(asset(1))).toBe(false);
    expect(newAssets.nextRoundAt(asset(1), 987_654)).toBe(987_654);
    expect(newAssets.waits(asset(1))).toBe(false);
  });

  it('knows whether a new asset of a graph is due', () => {
    const { newAssets } = memory();
    const graph = { localCgId: 'graph', onChainCgId: '1' };
    const due = () => [graph, { ...graph, onChainCgId: '2' }, { ...graph, localCgId: 'another' }].filter((candidate) => newAssets.isDue(candidate));
    newAssets.noteEvent('asset-1');
    newAssets.noteMissing(asset(2)); // That one is older.
    expect(due()).toEqual([]);
    newAssets.noteMissing(asset(1));
    expect(due()).toEqual([graph]);
    newAssets.nextRoundAt(asset(1), Infinity);
    expect(due()).toEqual([]);
    vi.advanceTimersByTime(VM_NEW_ASSET_PAUSE_MS);
    expect(due()).toEqual([graph]);
    newAssets.forget(asset(1));
    expect(due()).toEqual([]);
    newAssets.noteMissing(asset(1));
    expect(due()).toEqual([graph]);
    vi.advanceTimersByTime(VM_NEW_ASSET_MS);
    expect(due()).toEqual([]);
  });

  it('takes another version of a missing asset as new, but none that it knows already', () => {
    const { newAssets, asksFor } = memory();
    // Nothing is missing yet. A copy in an older version is refreshed elsewhere.
    expect(newAssets.noteEvent('asset-1', '0x12')).toEqual([]);
    newAssets.noteMissing(asset(1));
    expect(asksFor(asset(1))).toBe(false);
    expect(newAssets.noteEvent('asset-1', '0x12')).toHaveLength(1);
    expect(asksFor(asset(1))).toBe(true);
    // The same event again, before anybody was asked and after it.
    vi.advanceTimersByTime(MINUTE);
    expect(newAssets.noteEvent('asset-1', '0X12')).toEqual([]);
    newAssets.nextRoundAt(asset(1, 2), Infinity);
    expect(asksFor(asset(1))).toBe(false);
    expect(newAssets.noteEvent('asset-1', '0X12')).toEqual([]);
    expect(asksFor(asset(1))).toBe(false);
    // The ten minutes go on from the first of them.
    vi.advanceTimersByTime(VM_NEW_ASSET_MS - MINUTE);
    expect(newAssets.noteMissing(asset(1))).toBe(false);
    expect(newAssets.noteEvent('asset-1', '0x13')).toHaveLength(1);
    expect(asksFor(asset(1))).toBe(true);
    // Once it is there, no other version of it is missing.
    newAssets.forget(asset(1));
    expect(newAssets.noteEvent('asset-1', '0x14')).toEqual([]);
  });

  it('takes the event of a version as no news when a round asked for it before, or a fetch met it', () => {
    const { newAssets } = memory();
    newAssets.noteEvent('asset-1');
    newAssets.noteMissing(asset(1));
    newAssets.nextRoundAt(asset(1), Infinity);
    expect(newAssets.noteEvent('asset-1', '0X11')).toEqual([]);
    expect(newAssets.noteOtherVersion('asset-1', '0x11', '0x12')).toBe(true);
    expect(newAssets.noteEvent('asset-1', '0X12')).toEqual([]);
    expect(newAssets.noteEvent('asset-1', '0X13')).toHaveLength(1);
  });

  it('asks at once for a version that a fetch meets, once for each one', () => {
    const { newAssets, asksFor } = memory();
    newAssets.noteEvent('asset-1');
    newAssets.noteMissing(asset(1));
    newAssets.nextRoundAt(asset(1), Infinity);
    expect(asksFor(asset(1))).toBe(false);
    vi.advanceTimersByTime(100);
    expect(newAssets.noteOtherVersion('asset-1', '0x11', '0x12')).toBe(true);
    expect(asksFor(asset(1))).toBe(true);
    newAssets.nextRoundAt(asset(1, 2), Infinity);
    vi.advanceTimersByTime(100);
    expect(newAssets.noteOtherVersion('asset-1', '0x12', '0X11')).toBe(false);
    expect(newAssets.noteOtherVersion('asset-1', '0x11', '0x12')).toBe(false);
    expect(asksFor(asset(1))).toBe(false);
    expect(newAssets.noteOtherVersion('asset-1', '0x12', '0x13')).toBe(true);
    expect(asksFor(asset(1))).toBe(true);
    // Each version begins with the shortest pause.
    expect(newAssets.nextRoundAt(asset(1, 3), Infinity)).toBe(10_000);
  });

  it('remembers the last eight versions of an asset', () => {
    const { newAssets } = memory();
    for (let version = 1; version < 9; version += 1) newAssets.noteOtherVersion('asset-1', `0x${version}`, `0x${version + 1}`);
    expect(newAssets.noteOtherVersion('asset-1', '0x9', '0x2')).toBe(false);
    expect(newAssets.noteOtherVersion('asset-1', '0x9', '0x1')).toBe(true);
  });

  it('asks at once for a version of which an event told during the fetch of another', () => {
    const { newAssets } = memory();
    newAssets.noteMissing(asset(1));
    expect(newAssets.noteEvent('asset-1', '0x12')).toHaveLength(1);
    expect(newAssets.noteOtherVersion('asset-1', '0x11', '0x12')).toBe(true);
  });

  it('keeps one timer, for the first pause that ends, and tells each graph once what is due', () => {
    const { newAssets, due } = memory();
    for (const ordinal of [1, 2, 3]) newAssets.noteEvent(`asset-${ordinal}`);
    vi.advanceTimersByTime(1_300);
    expect(newAssets.nextRoundAt(asset(1), Infinity)).toBe(10_000);
    vi.advanceTimersByTime(1_100);
    expect(newAssets.nextRoundAt(asset(2), Infinity)).toBe(10_000);
    expect(newAssets.nextRoundAt(asset(3, 1, 'other'), Infinity)).toBe(10_000);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(20_000);
    expect(due).toEqual([['graph', 10_000], ['other', 10_000]]);
    expect(vi.getTimerCount()).toBe(0);
    // Its second round: twice the pause, but never later than an older asset would be asked for.
    expect(newAssets.nextRoundAt(asset(1), Infinity)).toBe(40_000);
    expect(newAssets.nextRoundAt(asset(2), 30_345)).toBe(30_345);
    vi.advanceTimersByTime(20_000);
    expect(due.slice(2)).toEqual([['graph', 30_345], ['graph', 40_000]]);
  });

  it('ends a round that broke off, and leaves a pause that runs already as it is', () => {
    const { newAssets, due } = memory();
    newAssets.noteEvent('asset-1');
    newAssets.noteMissing(asset(1));
    newAssets.endRound(asset(1));
    expect(newAssets.waits(asset(1))).toBe(true);
    vi.advanceTimersByTime(3 * SECOND);
    newAssets.endRound(asset(1));
    vi.advanceTimersByTime(10 * SECOND);
    expect(due).toEqual([['graph', 10_000]]);
    // It is due, and still counts one round: the next pause is the second one.
    newAssets.endRound(asset(1));
    expect(newAssets.nextRoundAt(asset(1), Infinity)).toBe(13_000 + 40_000 + 2_000);
  });

  it('wakes nobody for an asset that arrived, a graph that was left, or after the node has closed', () => {
    const { newAssets, due, asksFor } = memory();
    for (const ordinal of [1, 2, 3]) {
      newAssets.noteEvent(`asset-${ordinal}`);
      newAssets.noteMissing(asset(ordinal, 1, `graph-${ordinal}`));
      newAssets.nextRoundAt(asset(ordinal, 1, `graph-${ordinal}`), Infinity);
    }
    newAssets.forget(asset(1, 1, 'graph-1'));
    newAssets.forgetGraph('graph-2');
    // Followed again within the ten minutes, it is asked for at once.
    expect(asksFor(asset(2, 1, 'graph-2'))).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(due).toEqual([['graph-3', 10_000]]);
    newAssets.nextRoundAt(asset(3, 1, 'graph-3'), Infinity);
    expect(vi.getTimerCount()).toBe(1);
    newAssets.clear();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('finds a new asset again although many older ones were found missing since its last round', () => {
    const { newAssets, asksFor } = memory(3);
    newAssets.noteEvent('asset-1');
    newAssets.noteMissing(asset(1));
    newAssets.nextRoundAt(asset(1), Infinity);
    for (let ordinal = 2; ordinal < 9; ordinal += 1) newAssets.noteMissing(asset(ordinal));
    const due = () => newAssets.isDue({ localCgId: 'graph', onChainCgId: '1' });
    expect([asksFor(asset(1)), due()]).toEqual([false, false]);
    vi.advanceTimersByTime(VM_NEW_ASSET_PAUSE_MS);
    expect([asksFor(asset(1)), due()]).toEqual([true, true]);
    // Its next pause ends at the event of another version.
    newAssets.nextRoundAt(asset(1), Infinity);
    expect([asksFor(asset(1)), due()]).toEqual([false, false]);
    expect(newAssets.noteEvent('asset-1', '0x12')).toEqual([expect.objectContaining({ localCgId: 'graph', onChainCgId: '1', ordinal: 1 })]);
    expect([asksFor(asset(1)), due()]).toEqual([true, true]);
  });

  it('forgets the oldest news first when there is too much of it', () => {
    const { newAssets } = memory(2);
    for (const ordinal of [1, 2, 3]) newAssets.noteEvent(`asset-${ordinal}`);
    expect([1, 2, 3].map((ordinal) => newAssets.noteMissing(asset(ordinal)))).toEqual([false, true, true]);
  });
});

describe('the rotation of the peers', () => {
  const target = {
    localCgId: 'graph', onChainCgId: '1', ordinal: 0, kaId: 'asset', merkleRoot: '0x1', ual: 'did:dkg:base:1/0x1/1', reason: 'no-swm' as const,
  };

  /** An asset that is asked for in turns, as nobody had it for an hour. */
  function missingForLong() {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: 0 });
    const policy = new VmRecoveryRotationPolicy({
      now: () => Date.now(), closed: () => false, peerId: () => 'local', maxEntries: 10, maxAdmissionCursors: 10,
      baseBackoffMs: 60_000, maxBackoffMs: 600_000, missingInTurns: { agentsOnPeer: async () => [] },
    });
    policy.newAssets.onDue = () => undefined;
    policy.newAssets.noteMissing(target);
    policy.recordAttempt(target, 'peer', policy.prepare(target, ['peer']).record!);
    policy.noteAnswer(target, 'peer', 'clean-absent');
    vi.advanceTimersByTime(VM_MISSING_ASSET_FRESH_MS);
    expect(policy.asksOnce(target)).toBe(true);
    return policy;
  }

  it('asks at the ordinary pace again for an asset whose event comes late, or that has another version', () => {
    const late = missingForLong();
    const onDue = vi.fn();
    late.newAssets.onDue = onDue;
    late.noteEvent('asset');
    expect(late.asksOnce(target)).toBe(false);
    expect(onDue).not.toHaveBeenCalled(); // The event of a registration asks for a pass by itself.
    late.noteEvent('asset', '0x2');
    expect(onDue.mock.calls).toEqual([['graph']]);
    const updated = missingForLong();
    expect(updated.meetsOtherVersion(target, { ...target, merkleRoot: '0x2' })).toBe(true);
    expect(updated.asksOnce(target)).toBe(false);
    // Another asset took the position meanwhile: nothing is known about that one.
    expect(updated.meetsOtherVersion(target, { ...target, ual: 'did:dkg:base:1/0x1/2', merkleRoot: '0x3' })).toBe(false);
  });

  it('passes on that a graph was left and that the node closes', () => {
    const policy = missingForLong();
    policy.noteEvent('asset');
    policy.newAssets.endRound(target);
    expect(vi.getTimerCount()).toBe(1);
    policy.forgetGraph('graph');
    expect(vi.getTimerCount()).toBe(0);
    policy.newAssets.endRound(target);
    policy.clear();
    expect(vi.getTimerCount()).toBe(0);
  });
});
