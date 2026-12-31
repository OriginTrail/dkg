// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, open, rm, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { OxigraphSnapshotWriter } from '../src/adapters/oxigraph-snapshot-writer.js';

let directory: string;
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks();
  if (directory) await rm(directory, { recursive: true, force: true });
});

it.each([{ cost: 1_000, delay: 4_000 }, { cost: 20_000, delay: 5_000 }])(
  'coalesces sustained writes after a $cost ms snapshot with a $delay ms deadline', async ({ cost, delay }) => {
    directory = await mkdtemp(join(tmpdir(), 'dkg-snapshot-schedule-'));
    let clock = 0, captures = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    let captured!: () => void;
    const secondCapture = new Promise<void>(resolve => { captured = resolve; });
    const writer = new OxigraphSnapshotWriter(join(directory, 'store.nq'), () => {
      captures += 1;
      clock += cost;
      if (captures === 2) captured();
      return [];
    });
    await writer.flush();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      writer.schedule();
      for (let elapsed = 0; elapsed < delay - 100; elapsed += 100) {
        await vi.advanceTimersByTimeAsync(100);
        writer.schedule();
      }
      await vi.advanceTimersByTimeAsync(99);
      expect(captures).toBe(1);
      expect(vi.getTimerCount()).toBe(1); // An early timer could be waiting on real filesystem I/O.
      await vi.advanceTimersByTimeAsync(1);
      await secondCapture;
      expect(captures).toBe(2);
    } finally { await writer.flush(); }
  },
);

it.each([{ cost: 1_000, delay: 4_000 }, { cost: 20_000, delay: 5_000 }])(
  'includes $cost ms spent in asynchronous persistence after capture in the $delay ms deadline', async ({ cost, delay }) => {
    directory = await mkdtemp(join(tmpdir(), 'dkg-snapshot-sync-cost-'));
    const handle = await open(join(directory, 'probe'), 'w');
    const prototype = Object.getPrototypeOf(handle) as FileHandle;
    const sync = prototype.sync;
    await handle.close();
    let clock = 0, captures = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    let entered!: () => void, release!: () => void, captured!: () => void;
    const enteredSync = new Promise<void>(resolve => { entered = resolve; });
    const releaseSync = new Promise<void>(resolve => { release = resolve; });
    const secondCapture = new Promise<void>(resolve => { captured = resolve; });
    vi.spyOn(prototype, 'sync').mockImplementationOnce(async function (this: FileHandle) {
      entered();
      await releaseSync;
      clock += cost;
      await sync.call(this);
    });
    const writer = new OxigraphSnapshotWriter(join(directory, 'store.nq'), () => {
      if (++captures === 2) captured();
      return []; // Capture is free; all simulated cost arrives at the asynchronous file-sync boundary.
    });
    const first = writer.flush();
    try {
      await enteredSync;
      expect(captures).toBe(1);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      writer.schedule(); // A write after capture needs another save, even without a later mutation.
      release();
      await first;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(captures).toBe(1);
      expect(vi.getTimerCount()).toBe(1); // An early timer could be waiting on real filesystem I/O.
      await vi.advanceTimersByTimeAsync(1);
      await secondCapture;
      expect(captures).toBe(2);
    } finally { release(); await first; await writer.flush(); }
  },
);
