import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_STORAGE_ACK } from '@origintrail-official/dkg-core';
import { LifecycleSyncMethods } from '../src/dkg-agent-lifecycle.js';
import type {
  ExactKnowledgeAssetRefreshSyncOptions,
  ExactKnowledgeAssetSyncResult,
} from '../src/durable-recovery-types.js';
import { getSyncCheckpointKey } from '../src/sync/checkpoint/state.js';
import { toSyncFailedAfterAnswerError, toSyncPeerRespondedError, toSyncTransportFailureError } from '../src/sync/error-tags.js';
import type { SyncPageResult } from '../src/sync/requester/page-fetch.js';
import { createVmRecoveryHostHarness, type VmRecoveryFetchAnswer } from './_helpers/vm-recovery-host.js';

// A private graph's data stays with its curator: Cores never receive it.
const curator = '12D3KooWAACuratorNode';
const cores = ['12D3KooWCCCore1', '12D3KooWCCCore2', '12D3KooWCCCore3'] as const;
const cg = '0x0000000000000000000000000000000000000001/private-curator-turn';
// The curator started sending, then the transfer stopped at the phase deadline.
const cutShort: VmRecoveryFetchAnswer = { disposition: 'incomplete', interruption: 'phase-timed-out' };
const agents: Array<{ stop(): Promise<void> }> = [];

beforeEach(() => vi.stubEnv('DKG_EXACT_BATCH_STREAM_ENABLED', '0'));
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(agents.splice(0).map((agent) => agent.stop()));
});

/** Missing assets (one by default). The curator gives `curatorAnswers` in turn, then serves them. */
async function harness(options: {
  privateGraph?: boolean;
  peers?: readonly string[];
  targetCount?: number;
  curatorAnswers?: readonly VmRecoveryFetchAnswer[];
  coreAnswer?: VmRecoveryFetchAnswer;
} = {}) {
  const privateGraph = options.privateGraph ?? true;
  const curatorAnswers = [...(options.curatorAnswers ?? [])];
  const h = await createVmRecoveryHostHarness({
    name: 'VmPrivateCuratorTurn', localCgId: cg, peers: options.peers ?? [curator, ...cores],
    targetCount: options.targetCount ?? 1, sizingUnavailable: true, accessPolicy: privateGraph ? 1 : 0,
    targetForOrdinal: (ordinal) => ({ localCgId: cg, onChainCgId: '1', ordinal,
      kaId: String(ordinal), merkleRoot: `root-${ordinal}`, reason: 'no-swm' as const,
      ual: `did:dkg:base:84532/0x0000000000000000000000000000000000000001/${ordinal}` }),
    onFetch: (peer, targets, recovered) => {
      const answer = peer === curator
        ? curatorAnswers.shift() ?? 'found'
        : options.coreAnswer ?? 'clean-absent';
      if (answer === 'found') for (const target of targets) recovered.add(target.ordinal);
      return answer;
    },
  });
  agents.push(h.agent);
  h.internals.resolveCuratorPeerIdsForCg = async () => ({
    peerIds: [curator], curatorIsLocal: false, legacyTripleResolved: false,
  });
  for (const core of cores) {
    h.internals.peerCapabilityRegistry.observe(core, { source: 'identify-snapshot', protocols: [PROTOCOL_STORAGE_ACK] });
  }
  vi.spyOn(h.agent, 'isPrivateContextGraph').mockResolvedValue(privateGraph);
  return h;
}

type Harness = Awaited<ReturnType<typeof harness>>;
const askedPeers = (h: Harness) => h.fetched.map(({ peerId }) => peerId);
const rotationRecord = (h: Harness) =>
  h.internals.vmReconcileRotationPolicy.inspection.get(h.internals.vmReconcileRotationPolicy.slotKey(h.targets[0]!));
/** The next pass as the chain scan starts it: the missing assets from the continuation on. */
const nextPassFrom = (h: Harness, ordinal: number) => h.internals.recoverVmReconcileBatch(
  cg, 1n, h.targets.filter((target) => target.ordinal >= ordinal && !h.recovered.has(target.ordinal)),
  100, () => true,
);

describe('private VM recovery after an interrupted curator transfer', () => {
  it('asks the curator again, with no Core in between', async () => {
    const h = await harness({ curatorAnswers: [cutShort] });
    const first = await h.run();
    expect(first.hasImmediateRecoveryWork).toBe(true);
    const second = await h.run();
    expect(askedPeers(h)).toEqual([curator, curator]);
    expect(second.outcomes.get(0)?.status).toBe('reconciled');
    expect(h.recovered.has(0)).toBe(true);
  });

  it('retries a lone curator at once instead of backing off', async () => {
    const h = await harness({ peers: [curator], curatorAnswers: [cutShort] });
    const first = await h.run();
    const record = rotationRecord(h)!;
    expect(first.hasImmediateRecoveryWork).toBe(true);
    expect(record.phase).toBe('collecting');
    expect(record.attemptedPeerIds.has(curator)).toBe(false);
    expect(record.lastAttemptedPeerId).toBeUndefined();
    expect(h.internals.readVmReconcileActiveFetchCooldown(cg)).toBeUndefined();
    await h.run();
    expect(askedPeers(h)).toEqual([curator, curator]);
    expect(h.recovered.has(0)).toBe(true);
  });

  it('yields the pass after one interrupted curator transfer and resumes at that asset', async () => {
    // Every transfer from the curator is cut short, for each of the six missing assets.
    const h = await harness({ targetCount: 6, curatorAnswers: Array<VmRecoveryFetchAnswer>(12).fill(cutShort) });
    const first = await h.run();
    expect(h.fetched).toEqual([{ peerId: curator, uals: [h.targets[0]!.ual] }]);
    expect(first.attemptedOrdinals).toEqual([0]);
    expect(first.outcomes.get(0)?.status).toBe('pending');
    expect(first.continuationOrdinal).toBe(0);
    expect(first.hasImmediateRecoveryWork).toBe(true);

    await nextPassFrom(h, first.continuationOrdinal!);
    expect(h.fetched[1]).toEqual({ peerId: curator, uals: [h.targets[0]!.ual] });
    // The second cut-short transfer in a row spends the turn, and the pass goes on as before.
    expect(askedPeers(h).filter((peer) => peer === curator)).toHaveLength(2);
    expect(askedPeers(h).slice(2)).not.toContain(curator);
  });

  it('keeps the turn once in a row: a second cut-short transfer moves on as before', async () => {
    const h = await harness({ curatorAnswers: [cutShort, cutShort] });
    await h.run();
    await h.run();
    const record = rotationRecord(h)!;
    expect(record.attemptedPeerIds.has(curator)).toBe(true);
    expect(record.streamSetbackPeerIds?.has(curator)).toBe(false);
    await h.run();
    expect(askedPeers(h)).toEqual([curator, curator, cores[0]]);
    expect(h.recovered.has(0)).toBe(false);
  });

  it('moves on from a peer outside the curator tier whose transfer was cut short', async () => {
    const h = await harness({ curatorAnswers: ['clean-absent'], coreAnswer: cutShort });
    await h.run();
    await h.run();
    await h.run();
    expect(askedPeers(h)).toEqual([curator, cores[0], cores[1]]);
  });

  it('moves on when the graph cannot be read as private', async () => {
    const h = await harness({ curatorAnswers: [cutShort] });
    vi.mocked(h.agent.isPrivateContextGraph).mockRejectedValue(new Error('metadata unavailable'));
    await h.run();
    await h.run();
    expect(askedPeers(h)).toEqual([curator, cores[0]]);
  });

  it('leaves the rotation of a public graph as it was', async () => {
    const h = await harness({ privateGraph: false, curatorAnswers: [cutShort] });
    await h.run();
    await h.run();
    expect(askedPeers(h)).toEqual([curator, cores[0]]);
    expect(h.agent.isPrivateContextGraph).toHaveBeenCalledWith(cg);
  });
});

describe('the order in which a private graph asks for its missing assets', () => {
  it('gets every missing asset of a pass from the curator while it delivers', async () => {
    const h = await harness({ targetCount: 10 });
    await h.run();
    expect(h.recovered.size).toBe(10);
    expect(askedPeers(h)).toEqual(Array(10).fill(curator));
  });

  it('comes back to the curator with assets that another peer was asked for meanwhile', async () => {
    // The curator does not have the second asset yet, so this pass goes on with two Cores.
    const h = await harness({ targetCount: 6, curatorAnswers: ['found', 'clean-absent'] });
    await h.run();
    expect(askedPeers(h)).toEqual([curator, curator, cores[0], cores[1]]);
    h.fetched.length = 0;
    await nextPassFrom(h, 2);
    expect(askedPeers(h)).toEqual(Array(4).fill(curator));
    expect([...h.recovered].sort()).toEqual([0, 2, 3, 4, 5]);
  });

  it('asks the member that delivered the last asset before the curator', async () => {
    const member = '12D3KooWZZMemberNode';
    const h = await harness({ targetCount: 6, peers: [curator, ...cores, member],
      curatorAnswers: Array<VmRecoveryFetchAnswer>(6).fill('clean-absent') });
    const answered = h.internals.syncExactKnowledgeAssetsFromPeerDetailed;
    h.internals.syncExactKnowledgeAssetsFromPeerDetailed = async (peerId, graph, selection, options) => {
      const uals = selection as readonly string[];
      if (peerId === member) for (const target of h.targets) if (uals.includes(target.ual)) h.recovered.add(target.ordinal);
      const result = await answered(peerId, graph, selection, options);
      return peerId === member ? { ...result, disposition: 'found' } : result;
    };
    for (let pass = 0; pass < 12 && h.recovered.size < 6; pass += 1) await nextPassFrom(h, 0);
    expect(h.recovered.size).toBe(6);
    const fromFirstDelivery = askedPeers(h).slice(askedPeers(h).indexOf(member));
    expect(fromFirstDelivery).toEqual(Array(6).fill(member));
  });

  it('gives the curator the first place back after one busy moment', async () => {
    const member = '12D3KooWMMMemberNode';
    // The curator misses once; the member, next in line, delivers from then on.
    const h = await harness({ targetCount: 20, peers: [curator, member], curatorAnswers: ['clean-absent'] });
    let ahead = 0;
    h.internals.vmReconcileRotationNow = () => performance.now() + ahead;
    const answered = h.internals.syncExactKnowledgeAssetsFromPeerDetailed;
    h.internals.syncExactKnowledgeAssetsFromPeerDetailed = async (peerId, graph, selection, options) => {
      const uals = selection as readonly string[];
      const result = await answered(peerId, graph, selection, options);
      if (peerId !== member) return result;
      for (const target of h.targets) if (uals.includes(target.ual)) h.recovered.add(target.ordinal);
      return { ...result, disposition: 'found' };
    };
    // The chain scan hands a pass at most ten assets.
    const passOf = (from: number, to: number) => h.internals.recoverVmReconcileBatch(
      cg, 1n, h.targets.slice(from, to), 100, () => true);
    await passOf(0, 10);
    expect(askedPeers(h)).toEqual([curator, ...Array(9).fill(member)]);
    h.fetched.length = 0;
    await passOf(10, 15);
    expect(askedPeers(h)).toEqual(Array(5).fill(member));
    h.fetched.length = 0;
    ahead = 120_000;
    await passOf(15, 20);
    expect(askedPeers(h)).toEqual(Array(5).fill(curator));
  });

  it('comes back to the curator although a slow member delivers to the end of every pass', async () => {
    const member = '12D3KooWMMMemberNode';
    const h = await harness({ targetCount: 50, peers: [curator, member], curatorAnswers: ['clean-absent'] });
    let ahead = 0;
    h.internals.vmReconcileRotationNow = () => performance.now() + ahead;
    const answered = h.internals.syncExactKnowledgeAssetsFromPeerDetailed;
    h.internals.syncExactKnowledgeAssetsFromPeerDetailed = async (peerId, graph, selection, options) => {
      const uals = selection as readonly string[];
      const result = await answered(peerId, graph, selection, options);
      if (peerId !== member) return result;
      ahead += 50_000; // The member takes 50 seconds for an asset.
      for (const target of h.targets) if (uals.includes(target.ual)) h.recovered.add(target.ordinal);
      return { ...result, disposition: 'found' };
    };
    const askedFirst: string[] = [];
    for (let from = 0; from < 50; from += 10) {
      h.fetched.length = 0;
      await h.internals.recoverVmReconcileBatch(cg, 1n, h.targets.slice(from, from + 10), 100, () => true);
      askedFirst.push(askedPeers(h)[from === 0 ? 1 : 0]!);
      ahead += 5_000;
    }
    expect(askedFirst).toEqual([member, curator, curator, curator, curator]);
  });

  it('reuses the holder of a public graph once in a pass, as before', async () => {
    const h = await harness({ targetCount: 4, privateGraph: false });
    await h.run();
    expect(askedPeers(h)).toEqual([curator, curator, cores[0], cores[1]]);
  });
});

/** One phase as the page loop returns it to the requester. */
type PageAnswer = (phase: string, page: { peerId: string; graphUri: string }) => SyncPageResult;

/**
 * Sends the curator's first exchange through the real exact requester, whose
 * page loop answers each phase with `answer`. Later exchanges go to the fixture.
 */
function realCuratorExchange(h: Harness, answer: PageAnswer) {
  const fixtureFetch = h.internals.syncExactKnowledgeAssetsFromPeerDetailed;
  // The harness replaces the requester on the agent; this is the agent's own, by UAL as VM recovery asks.
  const requester: (this: Harness['agent'], peerId: string, contextGraphId: string, assetUals: readonly string[],
    options?: ExactKnowledgeAssetRefreshSyncOptions) => Promise<ExactKnowledgeAssetSyncResult> =
    LifecycleSyncMethods.prototype.syncExactKnowledgeAssetsFromPeerDetailed;
  const exchanges: ExactKnowledgeAssetSyncResult[] = [];
  h.internals.syncExactKnowledgeAssetsFromPeerDetailed = async (peerId, contextGraphId, selection, options) => {
    if (peerId !== curator || exchanges.length > 0) return fixtureFetch(peerId, contextGraphId, selection, options);
    if ('kind' in selection) throw new Error('VM recovery asks the curator for its assets by UAL');
    h.fetched.push({ peerId, uals: [...selection] });
    const exchange = await requester.call(h.agent, peerId, contextGraphId, selection, options);
    exchanges.push(exchange);
    return exchange;
  };
  const pages = vi.spyOn(h.agent, 'fetchSyncPages').mockImplementation(
    async (_ctx, peerId, _contextGraphId, _sharedMemory, phase, graphUri) => answer(phase, { peerId, graphUri }));
  return { exchanges, phases: () => pages.mock.calls.map((call) => call[4]) };
}

/** META as the page loop returns it when the curator completed it with no rows. */
const completedEmptyMeta = (peerId: string): SyncPageResult => ({
  quads: [], bytesReceived: 64, resumedFromOffset: 0, rawResumedFromOffset: 0, responderSessionStartedFresh: true,
  nextOffset: 0, rawNextOffset: 0, checkpointKey: getSyncCheckpointKey(peerId, cg, false, 'meta'),
  completed: true, timedOut: false,
});

/** META as the page loop returns it when the phase deadline passes after `rows` accepted rows. */
const metaAtDeadline = (h: Harness, rows: number): PageAnswer => (phase, { peerId, graphUri }) => {
  if (phase !== 'meta') throw new Error(`no ${phase} phase after a META cut short`);
  return {
    quads: h.targets.slice(0, rows).map((target) => ({
      subject: target.ual, predicate: 'http://dkg.io/ontology/kaUal', object: `"${target.ual}"`, graph: graphUri })),
    bytesReceived: rows * 128, resumedFromOffset: 0, rawResumedFromOffset: 0, responderSessionStartedFresh: true,
    nextOffset: rows, rawNextOffset: rows, checkpointKey: getSyncCheckpointKey(peerId, cg, false, 'meta'),
    completed: false, timedOut: true,
  };
};

describe('private VM recovery after the requester saw a curator exchange interrupted', () => {
  it('keeps the turn when a real META phase is cut short at its deadline, and the next pass picks the curator', async () => {
    const h = await harness();
    const curatorExchange = realCuratorExchange(h, metaAtDeadline(h, 1));
    const first = await h.run();
    // The partial META is rejected before any phase accounting, so no phase counts as timed out:
    // the requester says how the exchange ended instead.
    expect(curatorExchange.phases()).toEqual(['meta']);
    expect(curatorExchange.exchanges).toHaveLength(1);
    expect(curatorExchange.exchanges[0]).toMatchObject({
      admission: 'work-started', disposition: 'incomplete', interruption: 'phase-timed-out',
      result: { failedPhases: 1, timedOutPhases: 0 },
    });
    expect(askedPeers(h)).toEqual([curator]);
    const record = rotationRecord(h)!;
    expect(record.attemptedPeerIds.has(curator)).toBe(false);
    expect(record.streamSetbackPeerIds?.has(curator)).toBe(true);
    expect(record.lastAttemptedPeerId).toBeUndefined();
    expect(first.continuationOrdinal).toBe(0);
    expect(first.hasImmediateRecoveryWork).toBe(true);

    const second = await nextPassFrom(h, first.continuationOrdinal!);
    expect(askedPeers(h)).toEqual([curator, curator]);
    expect(second.outcomes.get(0)?.status).toBe('reconciled');
    expect(h.recovered.has(0)).toBe(true);
  });

  it('keeps the turn when the DATA transport fails after the curator answered META', async () => {
    const h = await harness();
    const curatorExchange = realCuratorExchange(h, (phase, { peerId, graphUri }) => {
      if (phase === 'data') throw toSyncTransportFailureError(new Error(`stream reset while reading ${graphUri}`));
      return completedEmptyMeta(peerId);
    });
    await h.run();
    expect(curatorExchange.phases()).toEqual(['meta', 'data']);
    expect(curatorExchange.exchanges[0]).toMatchObject({ disposition: 'incomplete', interruption: 'transport-failed' });
    await h.run();
    expect(askedPeers(h)).toEqual([curator, curator]);
    expect(h.recovered.has(0)).toBe(true);
  });

  const changed = 'Sync exact-graph plan changed while reading urn:g: expected 1 rows, found 2';

  it('keeps the turn when DATA breaks off because the rows of the curator changed', async () => {
    const h = await harness();
    const curatorExchange = realCuratorExchange(h, (phase, { peerId, graphUri }) => phase === 'meta'
      ? completedEmptyMeta(peerId)
      : { quads: [{ subject: 'urn:a', predicate: 'urn:b', object: '"c"', graph: graphUri }], bytesReceived: 9,
        resumedFromOffset: 0, rawResumedFromOffset: 0, responderSessionStartedFresh: true, nextOffset: 1, rawNextOffset: 1,
        checkpointKey: getSyncCheckpointKey(peerId, cg, false, 'data'), completed: false, timedOut: false, planChanged: true });
    await h.run();
    expect(curatorExchange.exchanges[0]).toMatchObject({ disposition: 'incomplete', interruption: 'phase-timed-out' });
    await h.run();
    expect(askedPeers(h)).toEqual([curator, curator]);
    expect(h.recovered.has(0)).toBe(true);
  });

  it('keeps the turn when the curator refuses DATA because its rows changed', async () => {
    const h = await harness();
    const curatorExchange = realCuratorExchange(h, (phase, { peerId }) => {
      if (phase === 'data') throw toSyncPeerRespondedError(toSyncTransportFailureError(new Error(changed)));
      return completedEmptyMeta(peerId);
    });
    await h.run();
    expect(curatorExchange.exchanges[0]).toMatchObject({ disposition: 'incomplete', interruption: 'transport-failed' });
    await h.run();
    expect(askedPeers(h)).toEqual([curator, curator]);
    expect(h.recovered.has(0)).toBe(true);
  });

  it('keeps the turn when DATA returns at its deadline after the curator answered META', async () => {
    const h = await harness();
    const curatorExchange = realCuratorExchange(h, (phase, { peerId }) => phase === 'meta'
      ? completedEmptyMeta(peerId)
      : { quads: [], bytesReceived: 0, resumedFromOffset: 0, rawResumedFromOffset: 0, responderSessionStartedFresh: true,
        nextOffset: 0, rawNextOffset: 0, checkpointKey: getSyncCheckpointKey(peerId, cg, false, 'data'),
        completed: false, timedOut: true });
    await h.run();
    expect(curatorExchange.phases()).toEqual(['meta', 'data']);
    expect(curatorExchange.exchanges[0]).toMatchObject({ disposition: 'incomplete', interruption: 'phase-timed-out' });
    await h.run();
    expect(askedPeers(h)).toEqual([curator, curator]);
    expect(h.recovered.has(0)).toBe(true);
  });

  it('keeps the turn when the META transport fails after the curator sent a page', async () => {
    const h = await harness();
    // As the page loop throws it when a reset follows a delivered page.
    const curatorExchange = realCuratorExchange(h, () => {
      throw toSyncFailedAfterAnswerError(toSyncTransportFailureError(new Error('The stream has been reset')));
    });
    await h.run();
    expect(curatorExchange.exchanges[0]).toMatchObject({ disposition: 'incomplete', interruption: 'transport-failed' });
    await h.run();
    expect(askedPeers(h)).toEqual([curator, curator]);
    expect(h.recovered.has(0)).toBe(true);
  });

  it.each<[string, (h: Harness) => PageAnswer]>([
    ['reaches its deadline before any row arrives', (h) => metaAtDeadline(h, 0)],
    ['resets before its first page',
      () => () => { throw toSyncTransportFailureError(new Error('The stream has been reset')); }],
  ])('moves on when the curator\'s META %s', async (_case, answer) => {
    const h = await harness();
    const curatorExchange = realCuratorExchange(h, answer(h));
    await h.run();
    expect(curatorExchange.exchanges[0]).toMatchObject({ disposition: 'incomplete' });
    expect(curatorExchange.exchanges[0]).not.toHaveProperty('interruption');
    await h.run();
    expect(askedPeers(h)).toEqual([curator, cores[0]]);
  });
});
