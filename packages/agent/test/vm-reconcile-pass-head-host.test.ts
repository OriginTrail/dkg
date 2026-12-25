/**
 * How often the sweep asks the chain for a graph's asset count and for the head
 * block. The dispatcher, the pass, its engine and the choice of peers are the
 * agent's own; only the chain's answers and the peers' are scripted.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChainRpcTransportError, MockChainAdapter,
  type ChainAdapter, type ContextGraphLiveAuthority, type IndexedContextGraphCount,
} from '@origintrail-official/dkg-chain';
import type { OrdinalOutcome } from '../src/chain-reconciler.js';
import { buildReconciledKnowledgeAssetUal } from '../src/ka-identity.js';
import type { VmReconcileOrdinalHead } from '../src/internal/vm-reconcile-pass-head.js';
import { CONFIRMATION_AGE_MS } from '../src/reconcile-cursor.js';
import type { VmReconcileSchedulingRuntime } from '../src/vm-reconcile-dispatcher.js';
import type { ContextGraphReconcileResult } from '../src/vm-reconcile-service.js';
import { createVmRecoveryHostHarness } from './_helpers/vm-recovery-host.js';

const localCgId = '0x0000000000000000000000000000000000000001/pass-head';
const PEERS = ['A', 'B', 'C', 'D'].map((name) => `12D3KooWPassHeadPeer${name}`);
const KA_STORAGE = `0x${'ab'.repeat(20)}`;
const CHAIN_ID = new MockChainAdapter().chainId;

/** The private host seams these tests reach. Everything else is the agent's own. */
interface HostSeams {
  subscribedContextGraphs: Map<string, unknown>;
  startVmRefreshWorker: () => void;
  healStrandedScopedKCs: () => Promise<undefined>;
  getOrCreateFinalizationHandler: () => unknown;
  reconcileChainOrdinal?: (
    localCgId: string, onChainCgId: bigint, ordinal: number, head: VmReconcileOrdinalHead,
  ) => Promise<OrdinalOutcome>;
  ensureVmReconcileScheduling(): VmReconcileSchedulingRuntime<ContextGraphReconcileResult>;
}

type LocalCandidate = 'none' | 'present' | 'confirmed-vm';

/** The index's answer for a graph whose assets carry their positions as ids. */
const listOf = (assets: number, blockNumber: number): IndexedContextGraphCount => ({
  count: BigInt(assets), lastKaId: assets === 0 ? undefined : BigInt(assets - 1), blockNumber,
});

/** A subscribed public graph with `assets` registered assets, which its four peers don't have. */
async function hostWithMissingAssets(assets: number) {
  const chainSays = { assets, head: 1_000 };
  const indexSays: { answer?: IndexedContextGraphCount } = {
    answer: listOf(assets, 990),
  };
  const h = await createVmRecoveryHostHarness({
    name: 'VmPassHead', localCgId, peers: PEERS, targetCount: assets + 1,
    targetForOrdinal: (ordinal) => ({
      localCgId, onChainCgId: '1', ordinal, reason: 'no-swm' as const,
      kaId: String(ordinal), merkleRoot: `root-${ordinal}`,
      ual: buildReconciledKnowledgeAssetUal(CHAIN_ID, KA_STORAGE, BigInt(ordinal)),
    }),
    onFetch: () => 'clean-absent',
  });
  const seams = h.agent as unknown as HostSeams;
  seams.subscribedContextGraphs.set(localCgId, {
    subscribed: true, synced: false, syncMode: 'always-on', onChainId: h.contextGraphId.toString(),
  });
  // Work beside and after the slice that these tests do not look at.
  seams.startVmRefreshWorker = () => undefined;
  seams.healStrandedScopedKCs = async () => undefined;

  const chain: ChainAdapter = h.chainAdapter;
  chain.getContextGraphLiveAuthority = async (): Promise<ContextGraphLiveAuthority> => (
    { active: true, accessPolicy: 0, participantAgents: [] }
  );
  const count = vi.fn(async (_contextGraphId: bigint) => BigInt(chainSays.assets));
  const indexed = vi.fn(async (_contextGraphId: bigint) => indexSays.answer);
  const head = vi.fn(async () => chainSays.head);
  const position = vi.fn(async (_contextGraphId: bigint, index: bigint, _listed?: IndexedContextGraphCount) => index);
  chain.getContextGraphKCAt = position;
  chain.getContextGraphKCCount = count;
  chain.getIndexedContextGraphKCCount = indexed;
  chain.getBlockNumber = head;
  const passes = vi.spyOn(h.agent, 'executeVmReconcileForCg');
  const runtime = seams.ensureVmReconcileScheduling();

  /** Runs the agent's own check of each ordinal, over what `local` says the node holds of it. */
  const checkOrdinals = (local: (ordinal: number) => LocalCandidate) => {
    const verdict = { answer: 'no-swm' };
    chain.getDKGKnowledgeAssetsAddress = async () => KA_STORAGE;
    const rootReads = vi.fn(async () => new Uint8Array(32).fill(7));
    chain.getLatestMerkleRoot = rootReads;
    chain.getLatestMerkleRootPublisher = async () => `0x${'11'.repeat(20)}`;
    /** The head each local copy was verified at. */
    const verifiedAt: number[] = [];
    seams.getOrCreateFinalizationHandler = () => ({
      classifyChainReconcileLocalCandidate: async ({ kaId }: { kaId: bigint }) => ({ kind: local(Number(kaId)) }),
      handleChainReconciledKC: async ({ versionBlock }: { versionBlock: number }) => {
        verifiedAt.push(versionBlock);
        return verdict.answer;
      },
    });
    // Drop the harness stand-in: the method is the agent's own again.
    delete seams.reconcileChainOrdinal;
    return { verdict, verifiedAt, rootReads };
  };
  /** Where a periodic pass leaves the watermark when the index answers it at `blockNumber`. */
  const watermarkAt = async (blockNumber: number, counted = assets) => {
    indexSays.answer = listOf(counted, blockNumber);
    return (await runtime.dispatch(localCgId, 'periodic')).watermarkAfter;
  };
  const realNow = performance.now.bind(performance);
  let aheadMs = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => realNow() + aheadMs);
  return {
    /** What was completed by now has waited the ten seconds. Its blocks are another matter. */
    letTheWaitPass() { aheadMs += CONFIRMATION_AGE_MS; },
    h, seams, chainSays, indexSays, runtime, passes, count, indexed, head, position, checkOrdinals, watermarkAt,
    /** News of the graph, and every pass that follows from it. */
    async news() {
      runtime.triggerLive(localCgId);
      await runtime.waitForIdle();
    },
    /** The graph may fetch again; what its peers don't have stays paused asset by asset. */
    letFetchPauseLapse() {
      h.fetched.length = 0;
      h.internals.clearVmReconcileActiveFetchCooldown(localCgId);
    },
    async close() {
      await runtime.close();
      vi.useRealTimers();
      clock.mockRestore();
      await h.agent.stop();
    },
  };
}

let host: Awaited<ReturnType<typeof hostWithMissingAssets>> | undefined;
afterEach(async () => { await host?.close(); host = undefined; });

describe('chain reads of a VM sweep that repeats', () => {
  it('asks the chain for the count and the head once, however often the graph repeats', async () => {
    host = await hostWithMissingAssets(2);
    host.checkOrdinals(() => 'none');
    await host.news();
    // One pass per peer, each asked for both assets, and each pass after the first repeats at once.
    expect(host.h.fetched).toHaveLength(8);
    expect(host.passes).toHaveBeenCalledTimes(4);
    expect(host.count).toHaveBeenCalledTimes(1);
    expect(host.head).toHaveBeenCalledTimes(1);
    expect(host.indexed).toHaveBeenCalledTimes(4);
  });

  it('takes positions from the index\'s list only while index and chain agree on it', async () => {
    host = await hostWithMissingAssets(2);
    host.checkOrdinals(() => 'none');
    // What each visit of an asset hands the chain adapter; the comparison with the chain hands it nothing.
    const listsOf = async (visit: () => Promise<unknown>) => {
      host!.position.mockClear();
      await visit();
      return new Set(host!.position.mock.calls.filter(([, ordinal]) => ordinal === 0n).map(([,, listed]) => listed));
    };
    expect(await listsOf(host.news)).toEqual(new Set([listOf(2, 990)]));

    // The index missed the first asset, so it has the two others a position too early.
    host.chainSays.assets = 3;
    host.indexSays.answer = { count: 2n, lastKaId: 2n, blockNumber: 1_010 };
    host.letFetchPauseLapse();
    expect(await listsOf(host.news)).toEqual(new Set([undefined]));
    expect(new Set(host.h.fetched.flatMap(({ uals }) => uals))).toContain(host.h.targets[2]!.ual);
  });

  it('asks the chain in every pass when it has no index to ask', async () => {
    host = await hostWithMissingAssets(2);
    host.indexSays.answer = undefined;
    await host.news();
    expect(host.passes).toHaveBeenCalledTimes(4);
    expect(host.count).toHaveBeenCalledTimes(4);
    expect(host.head).toHaveBeenCalledTimes(4);
  });

  it('asks the chain again when the graph has news, and finds the asset the index has not walked yet', async () => {
    host = await hostWithMissingAssets(2);
    await host.news();
    host.letFetchPauseLapse();
    host.count.mockClear();

    host.chainSays.assets = 3;
    host.count.mockImplementationOnce(async () => {
      // The index walks the new block while the first pass runs.
      host!.indexSays.answer = listOf(3, 1_001);
      return 3n;
    });
    await host.news();
    // The first pass was ahead of the index, so the second one compares the two again.
    expect(host.passes.mock.calls.length).toBeGreaterThan(2);
    expect(host.count).toHaveBeenCalledTimes(2);
    expect(new Set(host.h.fetched.flatMap(({ uals }) => uals))).toEqual(new Set([host.h.targets[2]!.ual]));
  });

  it('finds an asset the index has walked in a periodic pass, and asks the chain once whether it is all', async () => {
    host = await hostWithMissingAssets(2);
    await host.news();
    host.letFetchPauseLapse();
    host.count.mockClear();
    host.head.mockClear();

    host.chainSays.assets = 3;
    host.indexSays.answer = listOf(3, 1_010);
    await host.runtime.dispatch(localCgId, 'periodic');
    await host.runtime.waitForIdle();
    expect(new Set(host.h.fetched.flatMap(({ uals }) => uals))).toEqual(new Set([host.h.targets[2]!.ual]));
    expect(host.count).toHaveBeenCalledTimes(1);
    expect(host.head).toHaveBeenCalledTimes(1);
  });

  it('shows an operator\'s request the chain as it is now', async () => {
    host = await hostWithMissingAssets(2);
    await host.news();
    await expect(host.runtime.dispatch(localCgId, 'manual')).resolves.toMatchObject({ headOrdinal: 2 });
    await host.runtime.waitForIdle();
    expect(host.count).toHaveBeenCalledTimes(2);
    expect(host.head).toHaveBeenCalledTimes(2);
  });

  it('goes on from what an operator\'s request found, until every peer was asked', async () => {
    host = await hostWithMissingAssets(2);
    await host.news();
    host.letFetchPauseLapse();
    // The index has not walked the third asset, or has missed it.
    host.chainSays.assets = 3;
    await expect(host.runtime.dispatch(localCgId, 'manual')).resolves.toMatchObject({ headOrdinal: 3 });
    await host.runtime.waitForIdle();
    expect(host.h.fetched.map(({ peerId }) => peerId).sort()).toEqual([...PEERS].sort());
    expect(new Set(host.h.fetched.flatMap(({ uals }) => uals))).toEqual(new Set([host.h.targets[2]!.ual]));
  });

  it('reads the head for the assets it has something of, once a pass', async () => {
    host = await hostWithMissingAssets(3);
    const { verifiedAt, rootReads } = host.checkOrdinals((ordinal) => (ordinal === 0 ? 'none' : 'present'));
    await host.news();
    const passes = host.passes.mock.calls.length;
    expect(passes).toBeGreaterThan(1);
    expect(host.count).toHaveBeenCalledTimes(1);
    expect(host.head).toHaveBeenCalledTimes(passes);
    // Two local copies in every pass, verified at the chain's head and never at the index's block.
    expect(rootReads.mock.calls.length).toBeGreaterThanOrEqual(2 * passes);
    expect(new Set(verifiedAt)).toEqual(new Set([1_000]));

    // The head comes first: a version newer than its root could make a later update look old.
    host.head.mockClear();
    rootReads.mockClear();
    await host.runtime.dispatch(localCgId, 'periodic');
    expect(host.head.mock.invocationCallOrder[0]).toBeLessThan(rootReads.mock.invocationCallOrder[0]!);
  });

  it('leaves an asset pending while the head it needs does not answer', async () => {
    host = await hostWithMissingAssets(1);
    const { verifiedAt } = host.checkOrdinals(() => 'present');
    await host.news();
    verifiedAt.length = 0;
    host.head.mockRejectedValueOnce(new Error('endpoint down'));
    await expect(host.runtime.dispatch(localCgId, 'periodic')).resolves.toMatchObject({
      watermarkAfter: 0, unresolvedOrdinals: 1,
    });
    await host.runtime.waitForIdle();
    expect(verifiedAt).toEqual([]);
    await host.runtime.dispatch(localCgId, 'periodic');
    expect(verifiedAt).toContain(1_000);
  });

  it('asks again shortly for a head that the node itself did not send', async () => {
    host = await hostWithMissingAssets(2);
    const { verifiedAt } = host.checkOrdinals((ordinal) => (ordinal === 0 ? 'none' : 'present'));
    await host.news();
    verifiedAt.length = 0;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    host.head.mockRejectedValueOnce(new ChainRpcTransportError(
      'RPC_REQUEST_GOVERNOR_QUEUE_FULL',
      'getBlockNumber via RPC #1 waited 4000ms for local RPC admission and was not sent',
    ));
    await host.runtime.dispatch(localCgId, 'periodic');
    await host.runtime.waitForIdle();
    expect(verifiedAt).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_500);
    await host.runtime.waitForIdle();
    expect(verifiedAt).toContain(1_000);
  });

  it('settles a complete asset once the index is deep enough past it and ten seconds are over', async () => {
    host = await hostWithMissingAssets(1);
    host.checkOrdinals(() => 'confirmed-vm');
    await host.news();
    // Completed at block 1,000. It takes five blocks and ten seconds, whichever is longer.
    expect(await host.watermarkAt(990)).toBe(0);
    expect(await host.watermarkAt(1_005)).toBe(0);
    host.letTheWaitPass();
    expect(await host.watermarkAt(1_004)).toBe(0);
    host.position.mockClear();
    expect(await host.watermarkAt(1_005)).toBe(1);
    // Before it passes, the chain says once more which asset is there, not the index's list.
    expect(host.position.mock.calls).toEqual([[host.h.contextGraphId, 0n]]);
    expect(host.count).toHaveBeenCalledTimes(1);
    expect(host.head).toHaveBeenCalledTimes(1);
  });

  it('needs no head for a copy that is confirmed already', async () => {
    host = await hostWithMissingAssets(1);
    host.checkOrdinals(() => 'confirmed-vm');
    await host.news();
    host.head.mockClear();
    host.letTheWaitPass();
    // The second asset is new, so the chain counts once more, at block 1,012.
    Object.assign(host.chainSays, { assets: 2, head: 1_012 });
    expect(await host.watermarkAt(1_010, 2)).toBe(1);
    expect(host.head).toHaveBeenCalledTimes(1);
    host.letTheWaitPass();
    expect(await host.watermarkAt(1_016, 2)).toBe(1);
    expect(await host.watermarkAt(1_017, 2)).toBe(2);
    expect(host.count).toHaveBeenCalledTimes(2);
    expect(host.head).toHaveBeenCalledTimes(1);
  });

  it('completes an asset at the index\'s block when the head comes from an endpoint behind it', async () => {
    host = await hostWithMissingAssets(1);
    const { verdict, verifiedAt } = host.checkOrdinals(() => 'present');
    await host.news();
    verdict.answer = 'promoted';
    verifiedAt.length = 0;
    expect(await host.watermarkAt(1_010)).toBe(0);
    expect(verifiedAt).toEqual([1_000]);
    host.letTheWaitPass();
    expect(await host.watermarkAt(1_014)).toBe(0);
    expect(await host.watermarkAt(1_015)).toBe(1);
  });
});
