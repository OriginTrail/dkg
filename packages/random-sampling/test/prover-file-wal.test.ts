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

  it('refuses a new caller while an admitted tick is draining', async ({ onTestFinished }) => {
    const dir = await mkdtemp(join(tmpdir(), 'rs-drain-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const wal = await FileProverWal.open(join(dir, 'prover.wal'));
    const started = Promise.withResolvers<void>();
    const status = Promise.withResolvers<never>();
    const chain = {
      getActiveProofPeriodStatus: vi.fn(() => { started.resolve(); return status.promise; }),
      getNodeChallenge: vi.fn(async () => null),
      createChallenge: vi.fn(), submitProof: vi.fn(), getKAContextGraphId: vi.fn(),
    };
    const prover = new RandomSamplingProver({
      chain: chain as unknown as ChainAdapter, store: new OxigraphStore(), identityId: key.identityId, wal,
    });
    const active = prover.tick();
    await started.promise;
    const closing = prover.close();
    const late = prover.tick();
    try {
      const outcome = await Promise.race([
        late.catch((error: Error) => error.name),
        new Promise(resolve => setImmediate(() => resolve('joined active tick'))),
      ]);
      expect(outcome).toBe('AbortError');
      expect(chain.getActiveProofPeriodStatus).toHaveBeenCalledOnce();
    } finally {
      status.reject(new Error('chain stopped'));
      await Promise.allSettled([active, late]);
      await closing;
    }
  });

  it('keeps concurrent records intact and drains both before close', async ({ onTestFinished }) => {
    const dir = await mkdtemp(join(tmpdir(), 'rs-ordered-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'prover.wal');
    const wal = await FileProverWal.open(path);
    const handle = wal['handle']!;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(handle, 'writeFile').mockImplementationOnce(async (line) => {
      const text = String(line);
      await handle.write(text.slice(0, 10));
      started.resolve();
      await release.promise;
      await handle.write(text.slice(10));
    });
    const first = wal.append(makeWalEntry(key, 'started'));
    await started.promise;
    const second = wal.append(makeWalEntry(key, 'submitted'));
    await new Promise(resolve => setImmediate(resolve));
    const closing = wal.close();
    try {
      const pending = await Promise.race([
        closing.then(() => false), new Promise<boolean>(resolve => setImmediate(() => resolve(true))),
      ]);
      expect(pending).toBe(true);
      await expect(wal.append(makeWalEntry(key, 'challenge'))).rejects.toThrow('WAL closed');
    } finally {
      release.resolve();
    }
    await Promise.all([first, second, closing]);
    await expect(wal.append(makeWalEntry(key, 'challenge'))).rejects.toThrow('WAL closed');
    const reopened = await FileProverWal.open(path);
    try {
      expect((await reopened.readAll()).map(entry => entry.status)).toEqual(['started', 'submitted']);
    } finally {
      await reopened.close();
    }
  });

  it('snapshots a mutable entry before queueing it, including nested error fields', async ({ onTestFinished }) => {
    const dir = await mkdtemp(join(tmpdir(), 'rs-snapshot-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'prover.wal');
    const wal = await FileProverWal.open(path);
    const entry = makeWalEntry(key, 'failed', { error: { code: 'IO', message: 'original' } });
    const first = wal.append(entry);
    entry.error!.message = 'mutated';
    entry.status = 'submitted';
    delete entry.error;
    await Promise.all([first, wal.append(entry)]);
    const expected = [{ status: 'failed', error: { message: 'original' } }, { status: 'submitted' }];
    expect(await wal.readAll()).toMatchObject(expected);
    await wal.close();
    const reopened = await FileProverWal.open(path);
    try { expect(await reopened.readAll()).toMatchObject(expected); } finally { await reopened.close(); }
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
