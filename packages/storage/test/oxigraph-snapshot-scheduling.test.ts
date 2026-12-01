// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm } from 'node:fs/promises';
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
      await vi.advanceTimersByTimeAsync(1);
      await secondCapture;
      expect(captures).toBe(2);
    } finally { await writer.flush(); }
  },
);
