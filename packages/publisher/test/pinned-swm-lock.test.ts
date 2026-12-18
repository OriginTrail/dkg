// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { withKeyedLocks, withPinnedSwmLock, withSwmPublishStepLock } from '../src/keyed-lock.js';

it('only reuses the active publisher lane for the same KA and lock domain', async () => {
  const locks = new Map<string, Promise<void>>();
  const other = new Map<string, Promise<void>>();
  const events: string[] = [];
  let external!: Promise<void>;
  let delayed!: Promise<void>;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const step = async () => { events.push('step'); };
  await withPinnedSwmLock(locks, 'asset', async () => {
    external = withKeyedLocks(locks, ['asset'], async () => { events.push('writer'); });
    await withSwmPublishStepLock(locks, 'asset', step);
    await withSwmPublishStepLock(locks, 'other', async () => {
      expect(locks.has('other')).toBe(true);
    });
    await withSwmPublishStepLock(other, 'asset', async () => {
      expect(other.has('asset')).toBe(true);
    });
    delayed = gate.then(() => withSwmPublishStepLock(locks, 'asset', async () => {
      expect(locks.has('asset')).toBe(true);
      events.push('late');
    }));
    expect(events).toEqual(['step']);
  });
  await external;
  release();
  await delayed;
  expect(events).toEqual(['step', 'writer', 'late']);
  expect(locks.size).toBe(0);
});
