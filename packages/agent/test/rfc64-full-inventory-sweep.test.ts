/** GH#3134 — the sweep of expired shares out of an inventory with more rows than its list may hold. */
import type { SwmAuthorInventoryRowV1 } from '@origintrail-official/dkg-core';
import { describe, expect, it, vi } from 'vitest';

import { FULL_INVENTORY_SWEEP_INTERVAL_MS_V1, fullInventorySweepIsUnderWayV1, sweepFullInventoryV1 } from '../src/internal/full-inventory-sweep.js';

const rows = (count: number, from = 0) => Array.from({ length: count }, (_, i) => ({ kaUal: `ka-${from + i}` }) as SwmAuthorInventoryRowV1);
const all = async (part: readonly unknown[]) => part.length;

describe('the sweep of a full inventory', () => {
  it('goes on where it stopped, 100 rows at a time, and then rests for an hour', async () => {
    const owner = {};
    let clock = 1_000;
    let due = rows(250);
    const parts: number[] = [];
    const sweep = () => sweepFullInventoryV1(owner, 'graph and author', due, async (part) => {
      parts.push(part.length);
      due = due.filter((row) => !part.includes(row));
      return part.length;
    }, () => clock);
    expect([await sweep(), await sweep(), await sweep()]).toEqual([100, 100, 50]);
    due = rows(3, 1_000);
    clock += FULL_INVENTORY_SWEEP_INTERVAL_MS_V1 - 1;
    expect(await sweep()).toBe(0);
    expect(parts).toEqual([100, 100, 50]);
    // Another author's inventory has its own hour.
    expect(await sweepFullInventoryV1(owner, 'another author', rows(2), all, () => clock)).toBe(2);
    clock += 1;
    expect(await sweep()).toBe(3);
  });

  it('starts its hour with the first row whose time is up', async () => {
    const owner = {};
    const removePart = vi.fn(all);
    const sweep = (due: readonly SwmAuthorInventoryRowV1[]) => sweepFullInventoryV1(owner, 'scope', due, removePart, () => 1_000);
    expect([await sweep([]), await sweep([])]).toEqual([0, 0]);
    expect(removePart).not.toHaveBeenCalled();
    expect(fullInventorySweepIsUnderWayV1(owner, 'scope')).toBe(false);
    expect(await sweep(rows(3))).toBe(3);
    // That one was a sweep, so it rests.
    expect(await sweep(rows(3, 10))).toBe(0);
    expect(removePart).toHaveBeenCalledTimes(1);
  });

  it('looks at a row that has to stay once a sweep', async () => {
    const owner = {};
    const due = rows(230);
    // The first 200 are still in use.
    const removePart = vi.fn(async (part: readonly SwmAuthorInventoryRowV1[]) => part.filter((row) => due.indexOf(row) >= 200).length);
    expect(await sweepFullInventoryV1(owner, 'scope', due, removePart)).toBe(30);
    expect(removePart).toHaveBeenCalledTimes(3);
    expect(await sweepFullInventoryV1(owner, 'scope', due, removePart)).toBe(0);
    expect(removePart).toHaveBeenCalledTimes(3);
  });

  it('looks again at a part that failed', async () => {
    const owner = {};
    await expect(sweepFullInventoryV1(owner, 'scope', rows(5), async () => { throw new Error('the store is busy'); }))
      .rejects.toThrow('the store is busy');
    expect(await sweepFullInventoryV1(owner, 'scope', rows(5), all)).toBe(5);
  });
});
