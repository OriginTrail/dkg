import { describe, it, expect } from 'vitest';
import {
  adoptScan,
  copyCursor,
  createCursorState,
  recordCompletion,
  absorbConfirmed,
  advanceScan,
  finishScan,
  ordinalsToReconcile,
  type CursorState,
} from '../src/reconcile-cursor.js';

/**
 * Phase B — contiguous-watermark cursor correctness.
 *
 * These pin the two invariants the plan calls "critical": no gap is ever
 * skipped, and a reorg can't strand the watermark ahead of buried chain state.
 */

// Helper: complete an ordinal with no reorg gate (depth 0) at head 0.
function complete(state: CursorState, ordinal: number, block = 0): number {
  return recordCompletion(state, { ordinal, blockNumber: block }, block, 0);
}

describe('reconcile-cursor — contiguous watermark', () => {
  it('advances over a contiguous in-order run', () => {
    const s = createCursorState(0);
    expect(complete(s, 0)).toBe(1);
    expect(complete(s, 1)).toBe(2);
    expect(complete(s, 2)).toBe(3);
    expect(s.ahead.size).toBe(0);
  });

  it('does NOT skip a gap: 45 before 44 holds the watermark until 44 lands', () => {
    const s = createCursorState(44); // ordinals [0,44) already done
    // 45 completes first — watermark must stay at 44, not jump to 46.
    expect(complete(s, 45)).toBe(44);
    expect(s.ahead.has(45)).toBe(true);
    // 44 lands — now the run is contiguous and the watermark jumps to 46.
    expect(complete(s, 44)).toBe(46);
    expect(s.ahead.size).toBe(0);
  });

  it('absorbs a long out-of-order burst only once the bottom fills', () => {
    const s = createCursorState(10);
    complete(s, 13);
    complete(s, 11);
    complete(s, 14);
    expect(s.watermark).toBe(10); // 10 still missing
    expect(complete(s, 10)).toBe(12); // 10,11 contiguous; 12 missing
    expect(s.ahead.has(13)).toBe(true);
    expect(s.ahead.has(14)).toBe(true);
    expect(complete(s, 12)).toBe(15); // 12,13,14 absorbed
    expect(s.ahead.size).toBe(0);
  });

  it('ignores a duplicate/late completion below the watermark', () => {
    const s = createCursorState(5);
    expect(complete(s, 3)).toBe(5);
    expect(s.ahead.size).toBe(0);
  });
});

describe('reconcile-cursor — reorg confirmation depth', () => {
  const DEPTH = 5;

  it('holds the watermark until the ordinal is buried by confirmationDepth', () => {
    const s = createCursorState(0);
    // ordinal 0 registered at block 100, head only 102 → depth 2 < 5: hold.
    expect(recordCompletion(s, { ordinal: 0, blockNumber: 100 }, 102, DEPTH)).toBe(0);
    expect(s.ahead.has(0)).toBe(true);
    // head advances to 105 → depth 5 >= 5: absorb.
    expect(absorbConfirmed(s, 105, DEPTH)).toBe(1);
    expect(s.ahead.size).toBe(0);
  });

  it('a later sweep tick (higher head) absorbs depth-held ordinals without new completions', () => {
    const s = createCursorState(0);
    recordCompletion(s, { ordinal: 0, blockNumber: 100 }, 100, DEPTH);
    recordCompletion(s, { ordinal: 1, blockNumber: 101 }, 101, DEPTH);
    expect(s.watermark).toBe(0);
    // head buries 0 but not 1.
    expect(absorbConfirmed(s, 105, DEPTH)).toBe(1);
    // head buries 1 too.
    expect(absorbConfirmed(s, 106, DEPTH)).toBe(2);
  });

  it('depth gate + gap interact: a buried-but-non-contiguous ordinal still waits', () => {
    const s = createCursorState(0);
    // ordinal 1 buried deep, but 0 missing → watermark stays 0.
    expect(recordCompletion(s, { ordinal: 1, blockNumber: 1 }, 1000, DEPTH)).toBe(0);
    // ordinal 0 lands and is buried → both absorbed.
    expect(recordCompletion(s, { ordinal: 0, blockNumber: 1 }, 1000, DEPTH)).toBe(2);
  });

  it('depth <= 0 disables the reorg gate', () => {
    const s = createCursorState(0);
    expect(recordCompletion(s, { ordinal: 0, blockNumber: 100 }, 100, 0)).toBe(1);
  });
});

describe('reconcile-cursor — ordinalsToReconcile (sweep planning)', () => {
  it('returns [watermark, head) ascending', () => {
    const s = createCursorState(42);
    expect(ordinalsToReconcile(s, 47)).toEqual([42, 43, 44, 45, 46]);
  });

  it('skips ordinals already completed and waiting in ahead (avoids re-fetch)', () => {
    const s = createCursorState(42);
    // 44 already reconciled (held by depth/gap) — sweep should not re-fetch it.
    recordCompletion(s, { ordinal: 44, blockNumber: 1 }, 1, 100);
    expect(ordinalsToReconcile(s, 47)).toEqual([42, 43, 45, 46]);
  });

  it('returns empty when the watermark is at head', () => {
    const s = createCursorState(47);
    expect(ordinalsToReconcile(s, 47)).toEqual([]);
  });

  it('a failed fetch (never recorded) is retried on the next sweep', () => {
    const s = createCursorState(42);
    // Round 1: 43 fails (not recorded), 42/44 succeed but 42 holds nothing
    recordCompletion(s, { ordinal: 42, blockNumber: 1 }, 1, 0); // watermark -> 43
    recordCompletion(s, { ordinal: 44, blockNumber: 1 }, 1, 0); // held: 43 missing
    expect(s.watermark).toBe(43);
    // Next sweep still lists 43 (the gap), not 44.
    expect(ordinalsToReconcile(s, 45)).toEqual([43]);
    // 43 finally lands → watermark jumps past 44 too.
    expect(recordCompletion(s, { ordinal: 43, blockNumber: 1 }, 1, 0)).toBe(45);
  });
});

describe('reconcile-cursor — what the scan went past', () => {
  /** A scan at ordinal 10 that has gone past `leftOver`. */
  function scanned(leftOver: number[], progressed: boolean): CursorState {
    const s = createCursorState(0);
    advanceScan(s, { next: 10, leftOver }, progressed);
    return s;
  }

  it('starts over at once for an ordinal left behind that is still missing', () => {
    const s = scanned([1, 2], true);
    expect(finishScan(s, [2, 14], false)).toBe(true);
    // The next scan begins with everything missing ahead of it.
    expect(s).toMatchObject({ scanOrdinal: 0, passedOver: undefined });
    expect(finishScan(s, [2, 14], true)).toBe(false);
  });

  it('leaves it to the sweep when nothing was completed since', () => {
    expect(finishScan(scanned([1, 2], false), [1, 2], false)).toBe(false);
    expect(finishScan(scanned([1, 2], false), [1, 2], true)).toBe(true);
    const later = scanned([1, 2], false);
    const { ordinals } = later.passedOver!;
    advanceScan(later, { next: 11, leftOver: [] }, true);
    advanceScan(later, { next: 12, leftOver: [] }, false);
    expect(later.scanOrdinal).toBe(12);
    expect(later.passedOver!.ordinals).toBe(ordinals);
    expect(finishScan(later, [1, 2], false)).toBe(true);
    // Earlier progress still counts when a later pass completes nothing and leaves more behind.
    const more = scanned([1, 2], true);
    advanceScan(more, { next: 13, leftOver: [11, 12] }, false);
    expect(finishScan(more, [12], false)).toBe(true);
  });

  it('leaves it to the sweep when what it left behind has come another way', () => {
    expect(finishScan(scanned([1, 2], true), [14], true)).toBe(false);
  });

  it('counts only what is behind the scan and not complete', () => {
    expect(finishScan(scanned([10, 14], true), [10, 14], true)).toBe(false);
    const s = createCursorState(1);
    s.ahead.set(4, { blockNumber: 7 });
    advanceScan(s, { next: 10, leftOver: [0, 2, 4] }, true);
    advanceScan(s, { next: 11, leftOver: [3, 12] }, true);
    expect(s.passedOver?.ordinals).toEqual(new Set([2, 3]));
    // A pass that got all it asked for leaves nothing to remember.
    const whole = createCursorState(3);
    advanceScan(whole, { next: 3, leftOver: [0, 1, 2] }, true);
    expect(whole.passedOver).toBeUndefined();
  });

  it('never goes on below the watermark', () => {
    const s = createCursorState(20);
    advanceScan(s, { next: 5, leftOver: [21] }, false);
    expect(s).toEqual(createCursorState(20));
  });

  it('goes with the copy a pass works on, and back when the pass has ended', () => {
    const live = scanned([1], false);
    const pass = copyCursor(live);
    pass.ahead.set(11, { blockNumber: 7 });
    advanceScan(pass, { next: 13, leftOver: [12] }, true);
    expect(live).toEqual({ ...scanned([1], false), ahead: new Map() });

    adoptScan(live, pass);
    expect(live).toMatchObject({
      watermark: 0, scanOrdinal: 13, passedOver: { ordinals: new Set([1, 12]), progressed: true },
    });
    // What the pass completed is not the scan's.
    expect(live.ahead.size).toBe(0);
    // The scan never goes on below the watermark.
    const further = createCursorState(20);
    adoptScan(further, pass);
    expect(further.scanOrdinal).toBe(20);
  });
});
