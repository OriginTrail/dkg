/**
 * Where a graph's asset list ends, as one sweep pass sees it: the count and the
 * head block come from the node's own chain index when nothing new was reported
 * and the index can prove them, and from the chain otherwise.
 */
import { describe, expect, it, vi } from 'vitest';
import type { IndexedContextGraphCount } from '@origintrail-official/dkg-chain';
import {
  createVmReconcilePassHead,
  VM_RECONCILE_LIVE_COUNT_MAX_AGE_MS,
  VmReconcileLiveCounts,
} from '../src/internal/vm-reconcile-pass-head.js';
import { VmReconcileQueueClosedError } from '../src/vm-reconcile-service.js';

const CG = 'graph-a';

/** The index's answer for a graph whose assets carry their positions as ids. */
const listOf = (count: bigint, blockNumber: number): IndexedContextGraphCount => (
  { count, lastKaId: count === 0n ? undefined : count - 1n, blockNumber }
);

function fixture() {
  const clock = { now: 0 };
  const state = {
    live: 10n,
    head: 1_000,
    indexed: listOf(10n, 990) as IndexedContextGraphCount | undefined,
    current: true,
  };
  const chain = {
    getContextGraphKCCount: vi.fn(async (_id: bigint) => state.live),
    getContextGraphKCAt: vi.fn(async (_id: bigint, index: bigint, _listed?: IndexedContextGraphCount) => index),
    getIndexedContextGraphKCCount: vi.fn(async (_id: bigint) => state.indexed),
    getBlockNumber: vi.fn(async () => state.head),
  };
  const liveCounts = new VmReconcileLiveCounts(() => clock.now);
  const onHeadBlockFailed = vi.fn();
  const pass = (options: { counts?: false; chain?: Partial<typeof chain> } = {}) => createVmReconcilePassHead({
    chain: options.chain ?? chain,
    localCgId: CG,
    ...(options.counts === false ? {} : { liveCounts }),
    isTargetCurrent: () => state.current,
    onHeadBlockFailed,
  });
  return { clock, state, chain, liveCounts, onHeadBlockFailed, pass };
}

describe('VM reconcile pass head', () => {
  it('reads a graph\'s first count and head from the chain, and the next ones from the index', async () => {
    const f = fixture();
    const first = f.pass();
    expect(await first.getKCCount(7n)).toBe(10);
    expect(await first.getHeadBlock()).toBe(1_000);
    expect(first.forOrdinals(1_000).countedAt).toBe(1_000);

    for (let count = 0; count < 5; count += 1) {
      const next = f.pass();
      expect(await next.getKCCount(7n)).toBe(10);
      expect(await next.getHeadBlock()).toBe(990);
    }
    expect(f.chain.getIndexedContextGraphKCCount).toHaveBeenLastCalledWith(7n);
    expect(f.chain.getContextGraphKCCount).toHaveBeenCalledTimes(1);
    expect(f.chain.getBlockNumber).toHaveBeenCalledTimes(1);
  });

  it('asks the chain once when the index has walked further registrations', async () => {
    const f = fixture();
    await f.pass().getKCCount(7n);
    f.state.live = 13n;
    f.state.indexed = listOf(12n, 1_010);
    // The chain has one more: the index is behind, or has missed one.
    expect(await f.pass().getKCCount(7n)).toBe(13);
    f.state.indexed = listOf(13n, 1_020);
    expect(await f.pass().getKCCount(7n)).toBe(13);
    expect(f.chain.getContextGraphKCCount).toHaveBeenCalledTimes(3);
    const agreed = f.pass();
    expect(await agreed.getKCCount(7n)).toBe(13);
    expect(await agreed.getHeadBlock()).toBe(1_020);
    expect(f.chain.getContextGraphKCCount).toHaveBeenCalledTimes(3);
  });

  it('asks the chain again after news of the graph, until the index has it too', async () => {
    const f = fixture();
    await f.pass().getKCCount(7n);
    f.liveCounts.expire(CG);
    f.state.live = 11n;
    expect(await f.pass().getKCCount(7n)).toBe(11);
    expect(f.chain.getContextGraphKCCount).toHaveBeenCalledTimes(2);
    f.state.indexed = listOf(11n, 1_001);
    // The index had not walked the new asset yet: once more, until both agree.
    expect(await f.pass().getKCCount(7n)).toBe(11);
    expect(await f.pass().getKCCount(7n)).toBe(11);
    expect(f.chain.getContextGraphKCCount).toHaveBeenCalledTimes(3);
  });

  it('keeps a count due when the news arrives while the chain answers', async () => {
    const f = fixture();
    let answer!: (count: bigint) => void;
    f.chain.getContextGraphKCCount.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const overtaken = f.pass().getKCCount(7n);
    await vi.waitFor(() => expect(f.chain.getContextGraphKCCount).toHaveBeenCalledOnce());
    f.liveCounts.expire(CG);
    answer(10n);
    expect(await overtaken).toBe(10);
    await f.pass().getKCCount(7n);
    expect(f.chain.getContextGraphKCCount).toHaveBeenCalledTimes(2);
  });

  it('asks the chain while the index says less than the chain already did', async () => {
    const f = fixture();
    await f.pass().getKCCount(7n);
    f.state.indexed = listOf(9n, 980);
    const behind = f.pass();
    expect(await behind.getKCCount(7n)).toBe(10);
    expect(await behind.getHeadBlock()).toBe(1_000);
    expect(f.chain.getContextGraphKCCount).toHaveBeenCalledTimes(2);
  });

  it('asks the chain once an hour, whatever the index says', async () => {
    const f = fixture();
    await f.pass().getKCCount(7n);
    f.clock.now = VM_RECONCILE_LIVE_COUNT_MAX_AGE_MS - 1;
    await f.pass().getKCCount(7n);
    expect(f.chain.getContextGraphKCCount).toHaveBeenCalledTimes(1);
    f.clock.now = VM_RECONCILE_LIVE_COUNT_MAX_AGE_MS;
    await f.pass().getKCCount(7n);
    expect(f.chain.getContextGraphKCCount).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['can prove no answer', async () => undefined],
    ['fails', async () => { throw new Error('index store closed'); }],
  ])('asks the chain when the index %s', async (_name, indexed) => {
    const f = fixture();
    await f.pass().getKCCount(7n);
    f.chain.getIndexedContextGraphKCCount.mockImplementation(indexed);
    const next = f.pass();
    expect(await next.getKCCount(7n)).toBe(10);
    expect(await next.getHeadBlock()).toBe(1_000);
    expect(f.chain.getContextGraphKCCount).toHaveBeenCalledTimes(2);
  });

  it('asks the chain for a graph whose name was bound to another on-chain graph', async () => {
    const f = fixture();
    await f.pass().getKCCount(7n);
    // Both lists look the same, but nobody has compared this one.
    f.state.live = 41n;
    expect(await f.pass().getKCCount(8n)).toBe(41);
    expect(f.chain.getContextGraphKCCount).toHaveBeenLastCalledWith(8n);
    expect(f.chain.getContextGraphKCCount).toHaveBeenCalledTimes(2);
  });

  it('asks the chain on an adapter without an index', async () => {
    const f = fixture();
    const { getContextGraphKCCount, getBlockNumber } = f.chain;
    for (let count = 0; count < 2; count += 1) {
      const next = f.pass({ chain: { getContextGraphKCCount, getBlockNumber } });
      expect(await next.getKCCount(7n)).toBe(10);
      expect(await next.getHeadBlock()).toBe(1_000);
    }
    expect(getContextGraphKCCount).toHaveBeenCalledTimes(2);
  });

  it('asks the chain in a pass that is not given the counts', async () => {
    const f = fixture();
    await f.pass().getKCCount(7n);
    const without = f.pass({ counts: false });
    expect(await without.getKCCount(7n)).toBe(10);
    expect(await without.getHeadBlock()).toBe(1_000);
    expect(f.chain.getContextGraphKCCount).toHaveBeenCalledTimes(2);
  });

  it('counts the chain again after a failed read', async () => {
    const f = fixture();
    f.chain.getContextGraphKCCount.mockRejectedValueOnce(new Error('endpoint down'));
    await expect(f.pass().getKCCount(7n)).rejects.toThrow('endpoint down');
    expect(await f.pass().getKCCount(7n)).toBe(10);
    expect(f.chain.getContextGraphKCCount).toHaveBeenCalledTimes(2);
  });

  it('gives ordinals to verify a head read from the chain, once a pass and only on demand', async () => {
    const f = fixture();
    await f.pass().getKCCount(7n);
    const pass = f.pass();
    await pass.getKCCount(7n);
    const headBlock = await pass.getHeadBlock();
    const head = () => pass.forOrdinals(headBlock);
    expect(head().countedAt).toBe(990);
    expect(f.chain.getBlockNumber).not.toHaveBeenCalled();
    expect(await Promise.all([head().read(), head().read()])).toEqual([1_000, 1_000]);
    expect(await head().read()).toBe(1_000);
    expect(f.chain.getBlockNumber).toHaveBeenCalledTimes(1);
  });

  it('gives ordinals the pass\'s own head when the count came from the chain', async () => {
    const f = fixture();
    const pass = f.pass();
    await pass.getKCCount(7n);
    const head = pass.forOrdinals(await pass.getHeadBlock());
    expect([head.countedAt, await head.read()]).toEqual([1_000, 1_000]);
    expect(f.chain.getBlockNumber).toHaveBeenCalledTimes(1);
  });

  it('reads a position again after a fetch from a peer, for a reorg can have put another asset there', async () => {
    const f = fixture();
    const pass = f.pass();
    await pass.getKCCount(7n);
    const { kaIdAt } = pass.forOrdinals(await pass.getHeadBlock());
    expect(await kaIdAt(7n, 9)).toBe(9n);
    // That one was read together with the count.
    expect(f.chain.getContextGraphKCAt).toHaveBeenCalledExactlyOnceWith(7n, 9n);
    f.chain.getContextGraphKCAt.mockResolvedValue(90n);
    expect(await kaIdAt(7n, 9)).toBe(90n);
  });

  it('tells the pass why it has no head block, but not that its graph was rebound', async () => {
    const f = fixture();
    const refusal = new Error('local budget');
    f.chain.getBlockNumber.mockRejectedValueOnce(refusal);
    await expect(f.pass().getHeadBlock()).rejects.toBe(refusal);
    expect(f.onHeadBlockFailed).toHaveBeenCalledExactlyOnceWith(refusal);

    f.state.current = false;
    await expect(f.pass().getHeadBlock()).rejects.toBeInstanceOf(VmReconcileQueueClosedError);
    expect(f.onHeadBlockFailed).toHaveBeenCalledTimes(1);
  });

  it('tells the pass why an ordinal has no head block, once', async () => {
    const f = fixture();
    await f.pass().getKCCount(7n);
    const pass = f.pass();
    await pass.getKCCount(7n);
    const refusal = new Error('local budget');
    f.chain.getBlockNumber.mockRejectedValueOnce(refusal);
    const head = () => pass.forOrdinals(990).read();
    expect(await Promise.allSettled([head(), head()])).toEqual([
      { status: 'rejected', reason: refusal }, { status: 'rejected', reason: refusal },
    ]);
    expect(f.onHeadBlockFailed).toHaveBeenCalledExactlyOnceWith(refusal);
  });

  it('has no head block on a chain without one', async () => {
    const f = fixture();
    const { getContextGraphKCCount } = f.chain;
    expect(await f.pass({ chain: { getContextGraphKCCount } }).getHeadBlock()).toBeUndefined();
  });

  it('stops a pass whose graph was rebound, and refuses a count that is none', async () => {
    const f = fixture();
    f.state.current = false;
    await expect(f.pass().getKCCount(7n)).rejects.toBeInstanceOf(VmReconcileQueueClosedError);
    f.state.current = true;
    await f.pass().getKCCount(7n);
    f.state.current = false;
    await expect(f.pass().getKCCount(7n)).rejects.toBeInstanceOf(VmReconcileQueueClosedError);
    f.state.current = true;
    f.liveCounts.expire(CG);
    f.state.live = -1n;
    await expect(f.pass().getKCCount(7n)).rejects.toThrow('Invalid on-chain KC count for context graph "graph-a": -1');
  });
});
