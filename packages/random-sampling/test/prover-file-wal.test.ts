import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { BestEffortProverWal } from '../src/best-effort-wal.js';
import { FileProverWal, makeWalEntry, RandomSamplingProver } from '../src/index.js';

const key = { epoch: 1n, periodStartBlock: 1000n, identityId: 42n };

describe('prover with a file WAL', () => {
  it('rejects ticks as soon as shutdown starts and after the WAL closes', async ({ onTestFinished }) => {
    const dir = await mkdtemp(join(tmpdir(), 'rs-stop-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const wal = await FileProverWal.open(join(dir, 'prover.wal'));
    const chain = {
      getActiveProofPeriodStatus: vi.fn(async () => { throw new Error('unexpected chain read'); }),
      getNodeChallenge: vi.fn(),
      createChallenge: vi.fn(),
      submitProof: vi.fn(),
      getKAContextGraphId: vi.fn(),
    };
    const prover = new RandomSamplingProver({
      chain: chain as unknown as ChainAdapter,
      store: new OxigraphStore(),
      identityId: key.identityId,
      wal,
    });
    const closing = prover.close();
    await expect(prover.tick()).rejects.toMatchObject({ name: 'AbortError' });
    await closing;
    await expect(prover.tick()).rejects.toMatchObject({ name: 'AbortError' });
    for (const method of Object.values(chain)) expect(method).not.toHaveBeenCalled();
  });

  it.each([false, true])('separates the next record from a torn write (restart=%s)', async (restart) => {
    const dir = await mkdtemp(join(tmpdir(), 'rs-recover-'));
    const path = join(dir, 'prover.wal');
    let file = await FileProverWal.open(path);
    const warn = vi.fn();
    try {
      const wal = new BestEffortProverWal(file, { warn });
      await wal.append(makeWalEntry(key, 'started'));
      // Inject a real prefix write before reporting the failed append.
      const handle = file['handle']!;
      vi.spyOn(handle, 'writeFile').mockImplementationOnce(async () => {
        await handle.write('{"status":"chall');
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      });
      await wal.append(makeWalEntry(key, 'challenge'));
      expect(warn).toHaveBeenCalledOnce();
      if (restart) {
        await file.close();
        file = await FileProverWal.open(path);
      }
      await file.append(makeWalEntry(key, 'extracted'));
      await file.close();
      file = await FileProverWal.open(path);
      expect((await file.readAll()).map((entry) => entry.status)).toEqual(['started', 'extracted']);
    } finally {
      await file.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
