import { describe, expect, it, vi } from 'vitest';

import { SyncBackpressureBusyError } from '../src/sync/backpressure.js';
import {
  PeerQueueRetries, captureSyncOnConnectAttempt,
  executeSyncOnConnectAttempt,
} from '../src/sync/on-connect/attempt-accounting.js';
import {
  SyncOnConnectBackpressureError,
  SyncOnConnectPostSyncError,
} from '../src/sync/on-connect/sync-on-connect.js';

describe('sync-on-connect structured attempt accounting', () => {
  it('keeps whole-peer and selected retries until their own successful passes', () => {
    const retries = new PeerQueueRetries();
    const entry = (lane: 'selected' | 'ordinary', reconcilerDisposition: 'clear' | 'retry',
      scope: Set<string> | null = null) => ({ lane, scope, probe: {},
        outcome: { reconcilerDisposition, fresh: false, progress: false } });
    const account = (entries: ReturnType<typeof entry>[]) =>
      retries.settle(entries, { continuing: false, localFailure: false, coverage: 'whole', selectedPending: false })
        ?.outcome.reconcilerDisposition === 'defer';
    account([entry('ordinary', 'retry'), entry('selected', 'retry')]);
    expect(account([entry('ordinary', 'clear', new Set(['some']))])).toBe(true);
    expect(account([entry('ordinary', 'clear')])).toBe(true);
    expect(account([entry('selected', 'clear')])).toBe(false);
    account([entry('ordinary', 'retry', new Set(['a', 'b']))]);
    expect(account([entry('ordinary', 'clear', new Set(['a']))])).toBe(true);
    expect(account([entry('ordinary', 'clear', new Set(['b']))])).toBe(false);
  });

  it('turns callback-free success into one explicit retry result', async () => {
    await expect(captureSyncOnConnectAttempt(async () => 'synced')).resolves.toEqual({
      outcome: 'synced',
      accounting: {
        reconcilerDisposition: 'retry',
        fresh: false,
        progress: false,
      },
    });
  });

  it('carries explicit retry accounting in the terminal result', async () => {
    const result = await captureSyncOnConnectAttempt(async (recordAccounting) => {
      recordAccounting({
        reconcilerDisposition: 'retry',
        fresh: false,
        progress: true,
      });
      return 'synced';
    });
    const recordAccounting = vi.fn();

    await expect(executeSyncOnConnectAttempt(async () => result, {
      recordAccounting,
      onBackpressure: vi.fn(),
    })).resolves.toBe('synced');
    expect(recordAccounting).toHaveBeenCalledOnce();
    expect(recordAccounting).toHaveBeenCalledWith({
      reconcilerDisposition: 'retry',
      fresh: false,
      progress: true,
    });
  });

  it('normalizes typed local backpressure without inventing retry accounting', async () => {
    const recordAccounting = vi.fn();
    const onBackpressure = vi.fn();

    await expect(executeSyncOnConnectAttempt(async () => {
      throw new SyncOnConnectBackpressureError(
        new SyncBackpressureBusyError('sync queue full', 'queue_full'),
      );
    }, {
      recordAccounting,
      onBackpressure,
    })).resolves.toBe('deferred-backpressure');
    expect(recordAccounting).not.toHaveBeenCalled();
    expect(onBackpressure).toHaveBeenCalledWith('sync queue full');
  });

  it('does not infer local backpressure from a generic error cause', async () => {
    const recordAccounting = vi.fn();
    const onBackpressure = vi.fn();
    const wrapped = new SyncOnConnectPostSyncError(
      'peer-a',
      new SyncBackpressureBusyError('sync queue full'),
      { backoffEligible: false },
    );

    await expect(executeSyncOnConnectAttempt(async () => {
      throw wrapped;
    }, {
      recordAccounting,
      onBackpressure,
    })).rejects.toBe(wrapped);
    expect(recordAccounting).not.toHaveBeenCalled();
    expect(onBackpressure).not.toHaveBeenCalled();
  });

  it('keeps thrown post-sync retry eligibility in the structured policy', async () => {
    const nonRetryable = new SyncOnConnectPostSyncError(
      'peer-a',
      new Error('discovery failed'),
      { backoffEligible: false },
    );
    const retryable = new SyncOnConnectPostSyncError(
      'peer-a',
      new Error('shared memory failed'),
      { backoffEligible: true },
    );
    const recordNonRetryable = vi.fn();
    const recordRetryable = vi.fn();

    await expect(executeSyncOnConnectAttempt(async () => {
      throw nonRetryable;
    }, {
      recordAccounting: recordNonRetryable,
      onBackpressure: vi.fn(),
    })).rejects.toBe(nonRetryable);
    expect(recordNonRetryable).not.toHaveBeenCalled();

    await expect(executeSyncOnConnectAttempt(async () => {
      throw retryable;
    }, {
      recordAccounting: recordRetryable,
      onBackpressure: vi.fn(),
    })).rejects.toBe(retryable);
    expect(recordRetryable).toHaveBeenCalledWith({
      reconcilerDisposition: 'retry',
      fresh: false,
      progress: false,
    });
  });
});
