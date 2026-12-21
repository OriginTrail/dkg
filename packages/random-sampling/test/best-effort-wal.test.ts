/**
 * BestEffortProverWal: a failed WAL write resolves instead of rejecting, and
 * is logged at most once per proof period. Successful writes, reads and close
 * go to the wrapped WAL unchanged.
 */
import { describe, expect, it, vi } from 'vitest';
import { BestEffortProverWal } from '../src/best-effort-wal.js';
import { InMemoryProverWal, makeWalEntry, type ProverWal } from '../src/index.js';

const PERIOD = { epoch: 1n, periodStartBlock: 1000n, identityId: 42n };
const NEXT_PERIOD = { epoch: 1n, periodStartBlock: 1050n, identityId: 42n };

/** Shaped like the error `FileProverWal.append` rejects with on a full disk. */
function enospc(): Error {
  return Object.assign(new Error('ENOSPC: no space left on device, write'), {
    code: 'ENOSPC', errno: -28, syscall: 'write',
  });
}

function rejectingWal(reason: unknown): ProverWal {
  const wal = new InMemoryProverWal();
  vi.spyOn(wal, 'append').mockRejectedValue(reason);
  return wal;
}

describe('BestEffortProverWal', () => {
  it('resolves failed writes and warns once per period', async () => {
    const warn = vi.fn();
    const wal = new BestEffortProverWal(rejectingWal(enospc()), { warn });

    for (const status of ['challenge', 'extracted', 'built', 'submitted'] as const) {
      await expect(wal.append(makeWalEntry(PERIOD, status))).resolves.toBeUndefined();
    }
    expect(warn.mock.calls).toEqual([['rs.wal.append-failed', {
      status: 'challenge',
      epoch: '1',
      periodStart: '1000',
      code: 'ENOSPC',
      err: 'ENOSPC: no space left on device, write',
    }]]);

    await expect(wal.append(makeWalEntry(NEXT_PERIOD, 'challenge'))).resolves.toBeUndefined();
    await wal.append(makeWalEntry(NEXT_PERIOD, 'extracted'));
    await wal.append(makeWalEntry(PERIOD, 'built'));
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith('rs.wal.append-failed', expect.objectContaining({
      status: 'challenge', periodStart: '1050',
    }));
  });

  it('warns without a code when the rejection is not an error', async () => {
    const warn = vi.fn();
    const wal = new BestEffortProverWal(rejectingWal('WAL unavailable'), { warn });

    await wal.append(makeWalEntry(PERIOD, 'challenge'));
    expect(warn).toHaveBeenCalledWith('rs.wal.append-failed', {
      status: 'challenge', epoch: '1', periodStart: '1000', err: 'WAL unavailable',
    });
  });

  it('resolves when the warning itself throws, and tries it once per period', async () => {
    const warn = vi.fn(() => { throw enospc(); });
    const wal = new BestEffortProverWal(rejectingWal(enospc()), { warn });

    await expect(wal.append(makeWalEntry(PERIOD, 'challenge'))).resolves.toBeUndefined();
    await expect(wal.append(makeWalEntry(PERIOD, 'extracted'))).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
  });

  it('handles an asynchronous log failure without waiting for the logger', async () => {
    let reject!: (err: Error) => void;
    const pending = new Promise<void>((_, fail) => { reject = fail; });
    const warn = vi.fn(() => pending);
    const wal = new BestEffortProverWal(rejectingWal(enospc()), { warn });
    await expect(wal.append(makeWalEntry(PERIOD, 'challenge'))).resolves.toBeUndefined();
    reject(enospc());
    await new Promise<void>(resolve => setImmediate(resolve));
    await expect(wal.append(makeWalEntry(PERIOD, 'submitted'))).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
  });

  it('passes writes, reads and close through to the wrapped WAL', async () => {
    const warn = vi.fn();
    const inner = new InMemoryProverWal();
    const close = vi.spyOn(inner, 'close');
    const wal = new BestEffortProverWal(inner, { warn });

    await wal.append(makeWalEntry(PERIOD, 'challenge', { kaId: '7' }));
    await wal.append(makeWalEntry(PERIOD, 'submitted', { txHash: '0xabc' }));
    expect((await wal.readAll()).map((entry) => entry.status)).toEqual(['challenge', 'submitted']);
    expect(await wal.latestFor(PERIOD)).toMatchObject({ status: 'submitted', txHash: '0xabc' });
    expect(await wal.latestFor(NEXT_PERIOD)).toBeUndefined();
    await wal.close();
    expect(close).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
  });
});
