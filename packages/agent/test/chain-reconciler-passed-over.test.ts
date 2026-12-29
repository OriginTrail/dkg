import { describe, expect, it } from 'vitest';
import { reconcileContextGraph, type OrdinalOutcome } from '../src/chain-reconciler.js';
import { advanceScan, createCursorState } from '../src/reconcile-cursor.js';
import { makeDeps, recoveryTarget } from './support/chain-reconciler-fixture.js';

describe('reconcileContextGraph — assets a pass has no request left for', () => {
  /**
   * A download as an Edge does it: each pass chooses the oldest three and the
   * newest seven missing assets and has eight requests, for the newest first.
   * A Core chooses the oldest ten (`recent: 0`). `answer` says what a request
   * gives; `null` ends the pass there. `together`: one request asks for the
   * whole pass, and `morePeers` says whether another peer can be asked after it.
   */
  function download(
    assets: number,
    answer: (ordinal: number, pass: number) => boolean | null,
    { rests = () => false, recent = 7, together = false, morePeers = () => false }: {
      rests?: (ordinal: number, pass: number) => boolean;
      recent?: number;
      together?: boolean;
      morePeers?: (pass: number) => boolean;
    } = {},
  ) {
    const asked: number[][] = [];
    const { deps } = makeDeps({
      restingOrdinals: () => (ordinal) => rests(ordinal, asked.length),
      getKCCount: async () => assets,
      maxOrdinalsPerPass: 10,
      recentOrdinalsPerPass: recent,
      reconcileOrdinal: async (_cg, _onchain, ordinal) => ({ status: 'pending', recovery: recoveryTarget(ordinal) }),
      recoverPendingOrdinals: async (_cg, _onchain, targets) => {
        const pass = asked.push([]) - 1;
        const outcomes = new Map<number, OrdinalOutcome>();
        for (const target of together ? targets : targets.slice(0, 8)) {
          const got = answer(target.ordinal, pass);
          if (got === null) break;
          asked[pass]!.push(target.ordinal);
          outcomes.set(target.ordinal, got
            ? { status: 'reconciled', blockNumber: 100 }
            : { status: 'pending', recovery: target });
        }
        return {
          outcomes,
          attemptedOrdinals: asked[pass]!,
          continuationOrdinal: targets[asked[pass]!.length]?.ordinal,
          hasImmediateRecoveryWork: morePeers(pass),
        };
      },
    });
    const state = createCursorState(0);
    const passes = async () => {
      let result = await reconcileContextGraph(deps, state, 'cg', 1n);
      while (result.shouldContinueImmediately && asked.length < 50) {
        result = await reconcileContextGraph(deps, state, 'cg', 1n);
      }
      return result;
    };
    return { asked, passes };
  }

  it('come next once the scan has reached the head, without waiting for the sweep', async () => {
    const { asked, passes } = download(24, () => true);

    expect((await passes()).pending).toBe(0);
    expect(asked).toEqual([
      [23, 22, 21, 20, 19, 18, 17, 0],
      [16, 15, 14, 13, 12, 11, 10, 3],
      [6, 7, 8, 9],
      [1, 2, 4, 5],
    ]);
  });

  it('are remembered from a pass that got nothing yet', async () => {
    // The first peers asked don't have the graph's assets yet.
    const { asked, passes } = download(24, (ordinal, pass) => (pass > 0 ? true : ordinal > 20 ? false : null));

    expect((await passes()).pending).toBe(0);
    expect(asked).toEqual([
      [23, 22, 21],
      [23, 22, 21, 20, 19, 18, 17, 3],
      [16, 15, 14, 13, 12, 11, 10, 6],
      [9],
      [0, 1, 2, 4, 5, 7, 8],
    ]);
  });

  it('are remembered from a pass that found nobody to ask', async () => {
    const { asked, passes } = download(11, (_ordinal, pass) => (pass > 0 ? true : null));

    expect(await passes()).toMatchObject({ pending: 11, shouldContinueImmediately: false });
    // The sweep comes, and by then there are peers. That pass has a request for
    // everything ahead of the scan, so only the first one left something behind.
    expect((await passes()).pending).toBe(0);
    expect(asked).toEqual([[], [3, 4, 5, 6, 7, 8, 9, 10], [0, 1, 2]]);
  });

  it('do not keep passes running when no peer has them', async () => {
    // Nobody has the oldest six. The scan starts over once for those it went
    // past, asks for each of them, and leaves them to the sweep.
    const { asked, passes } = download(24, (ordinal) => ordinal > 5);

    expect(await passes()).toMatchObject({ pending: 6, shouldContinueImmediately: false });
    expect(asked).toEqual([
      [23, 22, 21, 20, 19, 18, 17, 0],
      [16, 15, 14, 13, 12, 11, 10, 3],
      [6, 7, 8, 9],
      [0, 1, 2, 3, 4, 5],
    ]);
    await passes();
    expect(asked).toHaveLength(5);
  });

  it('are left to the sweep when a whole scan got nothing', async () => {
    // Nobody has any of the eleven: the first pass goes past two of them, and
    // to start over for those would find the same peers without them.
    const { asked, passes } = download(11, () => false);

    expect(await passes()).toMatchObject({ pending: 11, shouldContinueImmediately: false });
    expect(asked).toEqual([
      [10, 9, 8, 7, 6, 5, 4, 0],
      [3, 4, 5, 6, 7, 8, 9, 10],
    ]);
  });

  it('come next also when the last pass before the head got nothing', async () => {
    const { asked, passes } = download(24, (ordinal) => ordinal < 6 || ordinal > 9);

    expect(await passes()).toMatchObject({ pending: 4, shouldContinueImmediately: false });
    expect(asked.slice(2)).toEqual([
      [6, 7, 8, 9],
      [1, 2, 4, 5, 6, 7, 8, 9],
    ]);
  });

  it('wait for their turn when they have one of their own by then', async () => {
    // Assets that every peer has been asked for are asked for in turns.
    const { asked, passes } = download(24, () => true, { rests: (ordinal, pass) => pass > 2 && ordinal < 6 });

    expect(await passes()).toMatchObject({ pending: 4, processed: 4, shouldContinueImmediately: false });
    expect(asked).toHaveLength(3);
  });

  it('include one that a peer did not have, as the next round asks another peer', async () => {
    const { asked, passes } = download(20, (ordinal, pass) => ordinal !== 3 || pass > 0, { recent: 0 });

    expect((await passes()).pending).toBe(0);
    expect(asked).toEqual([
      [0, 1, 2, 3, 4, 5, 6, 7],
      [8, 9, 10, 11, 12, 13, 14, 15],
      [16, 17, 18, 19],
      [3],
    ]);
  });

  it('include what one request for the whole pass did not bring', async () => {
    // The first peer stops at an asset that it does not have. The next one has them all.
    const { asked, passes } = download(24, (ordinal, pass) => pass > 0 || ordinal > 16,
      { together: true, morePeers: (pass) => pass === 0 });

    expect((await passes()).pending).toBe(0);
    expect(asked).toEqual([
      [23, 22, 21, 20, 19, 18, 17, 0, 1, 2],
      [16, 15, 14, 13, 12, 11, 10, 3, 4, 5],
      [6, 7, 8, 9],
      [0, 1, 2],
    ]);
  });

  it('are asked for once more when no peer brought them in one request', async () => {
    const { asked, passes } = download(24, (ordinal) => ordinal > 2, { together: true, morePeers: (pass) => pass === 0 });

    expect(await passes()).toMatchObject({ pending: 3, shouldContinueImmediately: false });
    expect(asked.slice(2)).toEqual([[6, 7, 8, 9], [0, 1, 2]]);
  });

  it('are left to the sweep when no request of the whole scan brought any', async () => {
    const { asked, passes } = download(11, () => false, { together: true, morePeers: (pass) => pass === 0 });

    expect(await passes()).toMatchObject({ pending: 11, shouldContinueImmediately: false });
    expect(asked).toEqual([
      [10, 9, 8, 7, 6, 5, 4, 0, 1, 2],
      [3, 4, 5, 6, 7, 8, 9, 10],
    ]);
  });

  it('are left to the sweep when every peer was asked for them', async () => {
    // Nobody has the oldest three, and the pass that asked for them has no peer left.
    const { asked, passes } = download(20, (ordinal) => ordinal > 2, { recent: 0, together: true });

    expect(await passes()).toMatchObject({ pending: 3, shouldContinueImmediately: false });
    expect(asked).toEqual([
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      [10, 11, 12, 13, 14, 15, 16, 17, 18, 19],
    ]);
  });

  it('are remembered from a pass that failed midway', async () => {
    const looked: number[] = [];
    let chainAnswers = false;
    const { deps } = makeDeps({
      getKCCount: async () => 15,
      maxOrdinalsPerPass: 10,
      reconcileOrdinal: async (_cg, _onchain, ordinal) => {
        looked.push(ordinal);
        if (ordinal === 4 && !chainAnswers) throw new Error('chain read refused');
        return { status: 'reconciled', blockNumber: 100 };
      },
    });
    const state = createCursorState(0);

    await expect(reconcileContextGraph(deps, state, 'cg', 1n)).rejects.toThrow('chain read refused');
    chainAnswers = true;
    const next = await reconcileContextGraph(deps, state, 'cg', 1n);
    expect(next).toMatchObject({ pending: 1, shouldContinueImmediately: true });
    const last = await reconcileContextGraph(deps, state, 'cg', 1n);
    expect(last).toMatchObject({ pending: 0, shouldContinueImmediately: false });
    expect(looked).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 4]);
  });

  it.each([
    { they: 'come next', got: 'something', again: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14] },
    { they: 'are left to the sweep', got: 'nothing', again: [] },
  ])('$they when a pass that failed midway got $got and the one after it nothing', async ({ got, again }) => {
    const looked: number[] = [];
    const { deps } = makeDeps({
      getKCCount: async () => 15,
      maxOrdinalsPerPass: 10,
      reconcileOrdinal: async (_cg, _onchain, ordinal) => {
        looked.push(ordinal);
        if (ordinal === 4 && looked.length === 5) throw new Error('chain read refused');
        // Nobody has the newer ones, so the passes after it get none of them.
        return got === 'something' && ordinal < 5 ? { status: 'reconciled', blockNumber: 100 } : { status: 'pending' };
      },
    });
    const state = createCursorState(0);

    await expect(reconcileContextGraph(deps, state, 'cg', 1n)).rejects.toThrow('chain read refused');
    let result = await reconcileContextGraph(deps, state, 'cg', 1n);
    expect(result.reconciled).toBe(0);
    while (result.shouldContinueImmediately && looked.length < 100) result = await reconcileContextGraph(deps, state, 'cg', 1n);
    expect(looked).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, ...again]);
  });

  it('are forgotten once the graph is complete', async () => {
    const { deps } = makeDeps({ getKCCount: async () => 3 });
    const state = createCursorState(0);
    advanceScan(state, { next: 2, leftOver: [1] }, true);
    expect(state).toMatchObject({ scanOrdinal: 2, passedOver: { ordinals: new Set([1]) } });
    // All three have come another way meanwhile.
    state.watermark = 3;

    await reconcileContextGraph(deps, state, 'cg', 1n);
    expect(state).toMatchObject({ scanOrdinal: 3, passedOver: undefined });
  });
});
