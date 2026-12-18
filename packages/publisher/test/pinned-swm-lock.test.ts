// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { withPinnedSwmLock, withSwmPublishStepLock } from '../src/keyed-lock.js';

it('only reuses the active publisher lane for the same KA and lock domain', async () => {
  const locks = new Map<string, Promise<void>>();
  const other = new Map<string, Promise<void>>();
  const events: string[] = [];
  let external!: Promise<void>;
  let delayed!: Promise<void>;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const step = async () => { events.push('step'); };
  await withPinnedSwmLock(locks, 'asset', async owner => {
    external = withSwmPublishStepLock(locks, 'asset', undefined, async () => { events.push('writer'); });
    await withSwmPublishStepLock(locks, 'asset', owner, step);
    await withSwmPublishStepLock(locks, 'other', owner, async () => {
      expect(locks.has('other')).toBe(true);
    });
    await withSwmPublishStepLock(other, 'asset', owner, async () => {
      expect(other.has('asset')).toBe(true);
    });
    delayed = gate.then(() => withSwmPublishStepLock(locks, 'asset', owner, async () => {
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

it('drains a pending local ACK before cleanup and releasing the next writer', async () => {
  const locks = new Map<string, Promise<void>>();
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const publish = withPinnedSwmLock(locks, 'asset', async owner => {
    await expect(withSwmPublishStepLock(locks, 'asset', owner, async () => {
      throw new Error('previous attempt');
    })).rejects.toThrow('previous attempt');
    void withSwmPublishStepLock(locks, 'asset', owner, async () => {
      events.push('ack');
      await gate;
      events.push('durable');
    });
    void withSwmPublishStepLock(locks, 'asset', owner, async () => { events.push('cleanup'); });
  });
  const next = withSwmPublishStepLock(locks, 'asset', undefined, async () => { events.push('writer'); });
  await expect.poll(() => events.slice()).toEqual(['ack']);
  release();
  await Promise.all([publish, next]);
  expect(events).toEqual(['ack', 'durable', 'cleanup', 'writer']);
  expect(locks.size).toBe(0);
});
