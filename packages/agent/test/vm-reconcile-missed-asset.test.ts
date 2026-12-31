/**
 * An endpoint can leave out an event when the chain index reads it. The index
 * then misses that asset for good, and lists every later one a position too
 * early. The sweep must still visit the missed asset, and must not settle its
 * position with another one.
 *
 * The pass, its engine and its agreement with the chain are the agent's own.
 * The chain and its index are two lists; the index answers positions as the EVM
 * adapter does (`evm-adapter-ka-reads-over-log.unit.test.ts` pins that part).
 */
import { describe, expect, it } from 'vitest';
import type { ChainAdapter, IndexedContextGraphCount } from '@origintrail-official/dkg-chain';
import { reconcileContextGraph, type OrdinalOutcome } from '../src/chain-reconciler.js';
import { createVmReconcilePassHead, VmReconcileLiveCounts } from '../src/internal/vm-reconcile-pass-head.js';
import { createCursorState } from '../src/reconcile-cursor.js';

const GRAPH = 'graph-a';
const ON_CHAIN = 7n;
const MINUTE = 60_000;

/** `remember: false`: every pass asks the chain for the count, as a pass without counts does. */
function world(assets: readonly bigint[], options: { remember?: false; lacking?: readonly bigint[] } = {}) {
  const onChain = [...assets];
  const inIndex = [...assets].filter((id) => !options.lacking?.includes(id));
  let head = 200;
  let now = 0;
  const asked = { count: 0, head: 0, positions: [] as number[] };
  /** Runs while the pass visits an ordinal, before its position is read. */
  let duringVisit: (() => void) | undefined;
  /** An endpoint that is this many assets behind the chain. */
  let endpointLags = 0;
  const seenByEndpoint = () => onChain.slice(0, onChain.length - endpointLags);
  const chain: Pick<ChainAdapter,
    'getContextGraphKCCount' | 'getContextGraphKCAt' | 'getIndexedContextGraphKCCount' | 'getBlockNumber'> = {
    getContextGraphKCCount: async () => { asked.count += 1; return BigInt(seenByEndpoint().length); },
    getBlockNumber: async () => { asked.head += 1; return head; },
    getIndexedContextGraphKCCount: async (): Promise<IndexedContextGraphCount> => (
      { count: BigInt(inIndex.length), lastKaId: inIndex.at(-1), blockNumber: head }
    ),
    getContextGraphKCAt: async (_id, index, listed) => {
      if (listed !== undefined && index < listed.count && inIndex[Number(listed.count) - 1] === listed.lastKaId) {
        return inIndex[Number(index)]!;
      }
      asked.positions.push(Number(index));
      const kaId = seenByEndpoint()[Number(index)];
      if (kaId === undefined) throw new Error('execution reverted');
      return kaId;
    },
  };
  const liveCounts = options.remember === false ? undefined : new VmReconcileLiveCounts(() => now);
  const cursor = createCursorState();
  const visited = new Set<bigint>();
  /** Assets that no peer has. */
  const missing = new Set<bigint>();

  const pass = async (): Promise<void> => {
    const passHead = createVmReconcilePassHead({
      chain, localCgId: GRAPH, liveCounts, isTargetCurrent: () => true,
    });
    await reconcileContextGraph({
      getKCCount: passHead.getKCCount,
      getHeadBlock: passHead.getHeadBlock,
      reconcileOrdinal: async (_local, onChainCgId, ordinal, headBlock): Promise<OrdinalOutcome> => {
        const known = passHead.forOrdinals(headBlock);
        duringVisit?.();
        try {
          const kaId = await known.kaIdAt(onChainCgId, ordinal);
          visited.add(kaId);
          return missing.has(kaId) ? { status: 'pending' } : { status: 'reconciled', blockNumber: known.countedAt ?? 0 };
        } catch {
          return { status: 'pending' };
        }
      },
      persistWatermark: () => undefined,
      confirmationDepth: 5,
      log: () => undefined,
    }, cursor, GRAPH, ON_CHAIN);
  };
  return {
    asked, inIndex, onChain, visited, missing, cursor, pass,
    whileVisiting(action: (() => void) | undefined) { duringVisit = action; },
    lag(by: number) { endpointLags = by; },
    /** Registers an asset; the index has walked its block, with or without seeing it. */
    register(kaId: bigint, seenByIndex = true) {
      head += 1;
      onChain.push(kaId);
      if (seenByIndex) inIndex.push(kaId);
    },
    async news() { liveCounts?.expire(GRAPH); await pass(); },
    async minutes(count: number) {
      for (let i = 0; i < count; i += 1) {
        now += MINUTE;
        head += 12;
        await pass();
      }
    },
    /** The requests that `during` makes. */
    async requests(during: () => Promise<void>) {
      Object.assign(asked, { count: 0, head: 0, positions: [] });
      await during();
      return { count: asked.count, head: asked.head, positions: asked.positions.length };
    },
  };
}

describe('an asset whose event the chain index missed', () => {
  it.each([
    ['the count from the index', undefined],
    ['the chain\'s count in every pass', false as const],
  ])('is visited when another asset follows half an hour later, with %s', async (_name, remember) => {
    const w = world([100n, 101n], { remember });
    await w.news();
    await w.minutes(2);
    w.register(102n, false);
    await w.minutes(30);
    w.register(103n);
    await w.news();
    await w.minutes(5);
    expect([...w.visited].sort()).toEqual([100n, 101n, 102n, 103n]);
    expect(w.cursor.watermark).toBe(4);
  });

  it.each([undefined, false as const])('is visited when another asset follows before the next pass', async (remember) => {
    const w = world([100n, 101n], { remember });
    await w.news();
    await w.minutes(2);
    w.register(102n, false);
    w.register(103n);
    await w.news();
    await w.minutes(5);
    expect([...w.visited].sort()).toEqual([100n, 101n, 102n, 103n]);
  });

  it('is visited when the pass that follows was set off by no news', async () => {
    const w = world([100n, 101n]);
    await w.news();
    w.register(102n, false);
    w.register(103n);
    await w.minutes(5);
    expect([...w.visited].sort()).toEqual([100n, 101n, 102n, 103n]);
  });

  it('is visited within the hour when nothing else happens in the graph', async () => {
    const w = world([100n, 101n]);
    await w.news();
    w.register(102n, false);
    await w.minutes(59);
    expect(w.visited).not.toContain(102n);
    await w.minutes(1);
    expect(w.visited).toContain(102n);
  });

  it('is visited when the news arrives before the index has walked the next asset', async () => {
    const w = world([100n, 101n]);
    await w.news();
    w.register(102n, false);
    w.onChain.push(103n);
    await w.news();
    w.inIndex.push(103n);
    await w.minutes(5);
    expect([...w.visited].sort()).toEqual([100n, 101n, 102n, 103n]);
  });

  it('is not hidden by an endpoint whose count is one behind', async () => {
    const w = world([100n, 101n]);
    await w.news();
    await w.minutes(2);
    w.register(102n, false);
    w.register(103n);
    // Three assets says the index, and three says the endpoint: not the same three.
    w.lag(1);
    await w.news();
    w.lag(0);
    await w.minutes(5);
    expect([...w.visited].sort()).toEqual([100n, 101n, 102n, 103n]);
  });

  it('is visited when the index lost its row and gained another', async () => {
    const w = world([100n, 101n, 102n]);
    w.missing.add(102n);
    await w.news();
    // The index reads its newest blocks again on every pass: as many assets, but others.
    w.inIndex.splice(2, 1);
    w.register(103n);
    w.missing.clear();
    w.visited.clear();
    await w.minutes(5);
    expect([...w.visited].sort()).toEqual([102n, 103n]);
  });

  it('is visited when the index lost an earlier row and still ends with the same asset', async () => {
    const w = world([100n, 101n, 102n]);
    w.missing.add(101n).add(102n);
    await w.news();
    w.inIndex.splice(1, 1);
    w.missing.clear();
    w.visited.clear();
    await w.minutes(5);
    expect([...w.visited].sort()).toEqual([101n, 102n]);
  });

  it('stays in sight of every pass while no peer has it', async () => {
    const w = world([100n, 101n]);
    await w.news();
    w.missing.add(102n);
    w.register(102n, false);
    // The chain counts one more than the index, whose own two are right.
    await w.news();
    w.visited.clear();
    await w.minutes(1);
    expect(w.visited).toContain(102n);
  });

  it('is visited when the index changes in the middle of a pass', async () => {
    const w = world([100n, 101n, 102n]);
    w.missing.add(100n).add(101n).add(102n);
    await w.news();
    w.visited.clear();
    w.missing.clear();
    w.whileVisiting(() => {
      w.whileVisiting(undefined);
      // The pass has begun with the list both agreed on. Now the first asset is gone from it.
      w.inIndex.splice(0, 1);
      w.register(103n);
    });
    await w.minutes(5);
    expect([...w.visited].sort()).toEqual([100n, 101n, 102n, 103n]);
  });

  it('goes on with the list both agreed on when the index walks further in the middle of a pass', async () => {
    const w = world([100n, 101n, 102n]);
    w.missing.add(100n);
    await w.news();
    w.whileVisiting(() => { w.whileVisiting(undefined); w.register(103n); });
    expect(await w.requests(() => w.minutes(1))).toEqual({ count: 0, head: 0, positions: 0 });
  });
});

describe('chain requests of a graph with ten missing assets, swept once a minute', () => {
  const ten = Array.from({ length: 10 }, (_, i) => 100n + BigInt(i));

  /** The requests of one hour, after index and chain could agree once. */
  const hour = async (w: ReturnType<typeof world>, each: () => Promise<void>) => {
    ten.forEach((id) => w.missing.add(id));
    await w.news();
    return w.requests(async () => { for (let i = 0; i < 60; i += 1) await each(); });
  };

  it('asks nothing for an hour while nothing happens, then compares once', async () => {
    const w = world(ten);
    // One comparison: the count, the last position and the head.
    expect(await hour(w, () => w.minutes(1))).toEqual({ count: 1, head: 1, positions: 1 });
  });

  it('compares once for each new asset, and takes the other positions from the index', async () => {
    const w = world(ten);
    let next = 200n;
    expect(await hour(w, async () => { w.register(next++); await w.minutes(1); }))
      .toEqual({ count: 60, head: 60, positions: 60 });
    expect(w.visited).toContain(next - 1n);
  });

  it('asks only for the positions past the end of the index when the chain is ahead of it', async () => {
    const w = world([100n, 101n, 102n, 103n, 104n], { lacking: [103n, 104n] });
    [100n, 101n, 102n, 103n, 104n].forEach((id) => w.missing.add(id));
    // Position 2 is the one that was compared with the chain. It is not read again.
    expect(await w.requests(w.news)).toEqual({ count: 1, head: 1, positions: 3 });
    expect([...w.asked.positions].sort()).toEqual([2, 3, 4]);
    expect(w.visited).toEqual(new Set([100n, 101n, 102n, 103n, 104n]));
    // The two did not agree on the count, so the next pass asks the chain again.
    expect(await w.requests(() => w.minutes(1))).toEqual({ count: 1, head: 1, positions: 3 });
  });

  it('asks for every position when the index is behind and has a gap as well', async () => {
    const w = world([100n, 101n, 102n, 103n, 104n], { lacking: [101n, 104n] });
    [100n, 101n, 102n, 103n, 104n].forEach((id) => w.missing.add(id));
    expect(await w.requests(w.news)).toEqual({ count: 1, head: 1, positions: 5 });
    expect([...w.asked.positions].sort()).toEqual([0, 1, 2, 3, 4]);
    expect(w.visited).toEqual(new Set([100n, 101n, 102n, 103n, 104n]));
    expect(await w.requests(() => w.minutes(1))).toEqual({ count: 1, head: 1, positions: 5 });
  });

  it('takes every position from the chain, none twice in a pass, when the index lacks an asset of long ago', async () => {
    const w = world(ten, { lacking: [103n] });
    ten.forEach((id) => w.missing.add(id));
    await w.news();
    expect(w.visited).toEqual(new Set(ten));
    expect(await w.requests(() => w.minutes(1))).toEqual({ count: 1, head: 1, positions: 10 });
    expect([...w.asked.positions].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});
