import { describe, expect, it } from 'vitest';
import { createOperationContext } from '@origintrail-official/dkg-core';
import { getSyncBackpressureSnapshot, resolveBooleanSwitch, resolveExactBatchStreamEnabled, resolveNonNegativeIntegerSwitch, resolvePositiveIntegerSwitch, resolveSyncGlobalBackpressure, resolveSyncReconcilerEnabled, resolveVmReconcilerEnabled, withGlobalSyncBackpressure } from '../src/sync/backpressure.js';
import { tick } from './_helpers/priority-admission.js';

describe('sync backpressure policy', () => {
  it('resolves one policy with defaults, config precedence, and legacy aliases', () => {
    const oldMaxInflight = process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT;
    const oldLegacyLimit = process.env.DKG_SYNC_GLOBAL_LIMIT;
    const oldQueueLimit = process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT;
    try {
      delete process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT;
      delete process.env.DKG_SYNC_GLOBAL_LIMIT;
      delete process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT;

      expect(resolveSyncGlobalBackpressure({})).toEqual({ mode: 'shared', limit: 10, queueLimit: 20 });
      expect(resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 3 })).toEqual({
        mode: 'shared',
        limit: 3,
        queueLimit: 6,
      });
      expect(resolveSyncGlobalBackpressure({
        syncGlobalMaxInflight: 3,
        syncGlobalLimit: 4,
        syncGlobalQueueLimit: 7,
      })).toEqual({ mode: 'shared', limit: 3, queueLimit: 7 });
      expect(resolveSyncGlobalBackpressure({ syncGlobalLimit: 4 })).toEqual({
        mode: 'shared',
        limit: 4,
        queueLimit: 8,
      });

      process.env.DKG_SYNC_GLOBAL_LIMIT = '5';
      expect(resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 3 })).toEqual({
        mode: 'shared',
        limit: 5,
        queueLimit: 10,
      });

      process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT = '6';
      expect(resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 3, syncGlobalLimit: 4 })).toEqual({
        mode: 'shared',
        limit: 6,
        queueLimit: 12,
      });

      process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT = '0';
      expect(resolveSyncGlobalBackpressure({
        syncGlobalMaxInflight: 3,
        syncGlobalQueueLimit: 8,
      })).toEqual({ mode: 'shared', limit: 6, queueLimit: 0 });
    } finally {
      if (oldMaxInflight === undefined) delete process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT;
      else process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT = oldMaxInflight;
      if (oldLegacyLimit === undefined) delete process.env.DKG_SYNC_GLOBAL_LIMIT;
      else process.env.DKG_SYNC_GLOBAL_LIMIT = oldLegacyLimit;
      if (oldQueueLimit === undefined) delete process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT;
      else process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT = oldQueueLimit;
    }
  });

  it('resolves the safe partitioned policy when syncAdmission is present', () => {
    const oldMaxInflight = process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT;
    const oldLegacyLimit = process.env.DKG_SYNC_GLOBAL_LIMIT;
    const oldQueueLimit = process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT;
    try {
      delete process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT;
      delete process.env.DKG_SYNC_GLOBAL_LIMIT;
      delete process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT;

      expect(resolveSyncGlobalBackpressure({ syncAdmission: {} })).toEqual({
        mode: 'partitioned',
        limit: 10,
        queueLimit: 72,
        partitions: {
          fast: { maxInflight: 8, queueLimit: 64, queueTimeoutMs: 5_000 },
          slow: {
            maxInflight: 2,
            foregroundReserved: 1,
            foregroundQueueLimit: 8,
            backgroundMaxInflight: 1,
            backgroundQueueLimit: 0,
          },
        },
      });
      expect(resolveSyncGlobalBackpressure({
        syncAdmission: {
          globalMaxInflight: 5,
          fast: { maxInflight: 3, queueLimit: 4, queueTimeoutMs: 25 },
          slow: {
            maxInflight: 2,
            foregroundReserved: 1,
            foregroundQueueLimit: 2,
            backgroundMaxInflight: 1,
            backgroundQueueLimit: 0,
          },
        },
      })).toEqual({
        mode: 'partitioned',
        limit: 5,
        queueLimit: 6,
        partitions: {
          fast: { maxInflight: 3, queueLimit: 4, queueTimeoutMs: 25 },
          slow: {
            maxInflight: 2,
            foregroundReserved: 1,
            foregroundQueueLimit: 2,
            backgroundMaxInflight: 1,
            backgroundQueueLimit: 0,
          },
        },
      });
      expect(resolveSyncGlobalBackpressure({
        syncGlobalMaxInflight: 5,
        syncGlobalQueueLimit: 0,
        syncAdmission: {
          globalMaxInflight: 9,
          fast: { maxInflight: 3, queueLimit: 4, queueTimeoutMs: 25 },
          slow: {
            maxInflight: 2,
            foregroundReserved: 1,
            foregroundQueueLimit: 2,
            backgroundMaxInflight: 1,
            backgroundQueueLimit: 0,
          },
        },
      })).toMatchObject({ limit: 5, queueLimit: 0 });

      process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT = '0';
      expect(resolveSyncGlobalBackpressure({ syncAdmission: {} })).toMatchObject({
        limit: 10,
        queueLimit: 0,
      });
      delete process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT;
      expect(resolveSyncGlobalBackpressure({
        syncGlobalMaxInflight: 3,
        syncGlobalQueueLimit: 1,
        syncAdmission: { mode: 'shared' },
      })).toEqual({ mode: 'shared', limit: 3, queueLimit: 1 });
    } finally {
      if (oldMaxInflight === undefined) delete process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT;
      else process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT = oldMaxInflight;
      if (oldLegacyLimit === undefined) delete process.env.DKG_SYNC_GLOBAL_LIMIT;
      else process.env.DKG_SYNC_GLOBAL_LIMIT = oldLegacyLimit;
      if (oldQueueLimit === undefined) delete process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT;
      else process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT = oldQueueLimit;
    }
  });

  it('rejects partition settings that consume the reserved foreground capacity', () => {
    expect(() => resolveSyncGlobalBackpressure({
      syncAdmission: {
        globalMaxInflight: 4,
        fast: { maxInflight: 2 },
        slow: {
          maxInflight: 2,
          foregroundReserved: 1,
          backgroundMaxInflight: 2,
        },
      },
    })).toThrow('must leave foregroundReserved slow slots');
    expect(() => resolveSyncGlobalBackpressure({
      syncAdmission: { mode: 'invalid' } as never,
    })).toThrow('Invalid syncAdmission.mode');
  });

  it('rejects slow queues that can retain work with no execution capacity', () => {
    expect(() => resolveSyncGlobalBackpressure({
      syncAdmission: {
        globalMaxInflight: 1,
        fast: { maxInflight: 1, queueLimit: 0 },
        slow: {
          maxInflight: 0,
          foregroundReserved: 0,
          foregroundQueueLimit: 1,
          backgroundMaxInflight: 0,
          backgroundQueueLimit: 0,
        },
      },
    })).toThrow('retained foreground work requires slow.maxInflight > 0');

    expect(() => resolveSyncGlobalBackpressure({
      syncAdmission: {
        globalMaxInflight: 2,
        fast: { maxInflight: 1, queueLimit: 0 },
        slow: {
          maxInflight: 1,
          foregroundReserved: 1,
          foregroundQueueLimit: 0,
          backgroundMaxInflight: 0,
          backgroundQueueLimit: 1,
        },
      },
    })).toThrow('retained background work requires backgroundMaxInflight > 0');

    expect(resolveSyncGlobalBackpressure({
      syncAdmission: {
        globalMaxInflight: 1,
        fast: { maxInflight: 1, queueLimit: 0 },
        slow: {
          maxInflight: 0,
          foregroundReserved: 0,
          foregroundQueueLimit: 0,
          backgroundMaxInflight: 0,
          backgroundQueueLimit: 0,
        },
      },
    })).toMatchObject({ mode: 'partitioned', limit: 1, queueLimit: 0 });
  });

  it('keeps legacy global inflight and queue caps hard in partitioned mode', async () => {
    const ctx = createOperationContext('sync');
    const policy = resolveSyncGlobalBackpressure({
      syncGlobalMaxInflight: 1,
      syncGlobalQueueLimit: 0,
      syncAdmission: {
        globalMaxInflight: 10,
        fast: { maxInflight: 1, queueLimit: 8, queueTimeoutMs: 100 },
        slow: {
          maxInflight: 0,
          foregroundReserved: 0,
          foregroundQueueLimit: 0,
          backgroundMaxInflight: 0,
          backgroundQueueLimit: 0,
        },
      },
    });
    let release!: () => void;
    const running = withGlobalSyncBackpressure({
      policy,
      ctx,
      label: 'changelog:running',
      lane: 'changelog',
      source: 'reconcile',
    }, async () => new Promise<void>((resolve) => { release = resolve; }));
    await tick();

    try {
      expect(policy).toMatchObject({ limit: 1, queueLimit: 0 });
      await expect(withGlobalSyncBackpressure({
        policy,
        ctx,
        label: 'changelog:rejected',
        lane: 'changelog',
        source: 'reconcile',
      }, async () => {})).rejects.toMatchObject({ reason: 'queue_full' });
      expect(getSyncBackpressureSnapshot(policy).queued).toBe(0);
    } finally {
      release();
      await running;
    }
  });

  it('disables the complete policy when the inflight limit is zero', () => {
    const oldMaxInflight = process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT;
    const oldLegacyLimit = process.env.DKG_SYNC_GLOBAL_LIMIT;
    const oldQueueLimit = process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT;
    try {
      delete process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT;
      delete process.env.DKG_SYNC_GLOBAL_LIMIT;
      delete process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT;

      expect(resolveSyncGlobalBackpressure({
        syncGlobalMaxInflight: 0,
        syncGlobalQueueLimit: 8,
      })).toEqual({ mode: 'shared', limit: undefined, queueLimit: undefined });

      process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT = '0';
      process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT = '9';
      expect(resolveSyncGlobalBackpressure({
        syncGlobalMaxInflight: 3,
        syncGlobalQueueLimit: 8,
      })).toEqual({ mode: 'shared', limit: undefined, queueLimit: undefined });
    } finally {
      if (oldMaxInflight === undefined) delete process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT;
      else process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT = oldMaxInflight;
      if (oldLegacyLimit === undefined) delete process.env.DKG_SYNC_GLOBAL_LIMIT;
      else process.env.DKG_SYNC_GLOBAL_LIMIT = oldLegacyLimit;
      if (oldQueueLimit === undefined) delete process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT;
      else process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT = oldQueueLimit;
    }
  });

  it('normalizes invalid raw limits before exposing an executable policy', () => {
    const oldMaxInflight = process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT;
    const oldLegacyLimit = process.env.DKG_SYNC_GLOBAL_LIMIT;
    const oldQueueLimit = process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT;
    try {
      delete process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT;
      delete process.env.DKG_SYNC_GLOBAL_LIMIT;
      delete process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT;

      expect(resolveSyncGlobalBackpressure({
        syncGlobalMaxInflight: Number.NaN,
        syncGlobalLimit: 3,
        syncGlobalQueueLimit: 1.5,
      })).toEqual({ mode: 'shared', limit: 3, queueLimit: 6 });
      expect(resolveSyncGlobalBackpressure({
        syncGlobalMaxInflight: -1,
        syncGlobalLimit: 4,
        syncGlobalQueueLimit: -2,
      })).toEqual({ mode: 'shared', limit: 4, queueLimit: 8 });

      process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT = '1.5';
      process.env.DKG_SYNC_GLOBAL_LIMIT = '5';
      process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT = '-1';
      expect(resolveSyncGlobalBackpressure({
        syncGlobalMaxInflight: 3,
        syncGlobalQueueLimit: 7,
      })).toEqual({ mode: 'shared', limit: 5, queueLimit: 7 });
    } finally {
      if (oldMaxInflight === undefined) delete process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT;
      else process.env.DKG_SYNC_GLOBAL_MAX_INFLIGHT = oldMaxInflight;
      if (oldLegacyLimit === undefined) delete process.env.DKG_SYNC_GLOBAL_LIMIT;
      else process.env.DKG_SYNC_GLOBAL_LIMIT = oldLegacyLimit;
      if (oldQueueLimit === undefined) delete process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT;
      else process.env.DKG_SYNC_GLOBAL_QUEUE_LIMIT = oldQueueLimit;
    }
  });

  it('env switches override config values for emergency controls', () => {
    const oldReconciler = process.env.DKG_SYNC_RECONCILER_ENABLED;
    const oldDeadline = process.env.DKG_STORAGE_ACK_HANDLER_DEADLINE_MS;
    try {
      process.env.DKG_SYNC_RECONCILER_ENABLED = '0';
      process.env.DKG_STORAGE_ACK_HANDLER_DEADLINE_MS = '60000';

      expect(resolveBooleanSwitch(true, 'DKG_SYNC_RECONCILER_ENABLED', true)).toBe(false);
      expect(resolveNonNegativeIntegerSwitch(15_000, 'DKG_STORAGE_ACK_HANDLER_DEADLINE_MS')).toBe(60_000);
      expect(resolvePositiveIntegerSwitch(15_000, 'DKG_STORAGE_ACK_HANDLER_DEADLINE_MS')).toBe(60_000);
      expect(resolvePositiveIntegerSwitch(0, 'DKG_UNSET_POSITIVE_SWITCH_FOR_TEST')).toBeUndefined();
      expect(resolvePositiveIntegerSwitch(undefined, 'DKG_UNSET_POSITIVE_SWITCH_FOR_TEST')).toBeUndefined();
    } finally {
      if (oldReconciler === undefined) delete process.env.DKG_SYNC_RECONCILER_ENABLED;
      else process.env.DKG_SYNC_RECONCILER_ENABLED = oldReconciler;
      if (oldDeadline === undefined) delete process.env.DKG_STORAGE_ACK_HANDLER_DEADLINE_MS;
      else process.env.DKG_STORAGE_ACK_HANDLER_DEADLINE_MS = oldDeadline;
    }
  });

  it('resolves the VM reconciler switch as env, then config, then default on', () => {
    const oldVm = process.env.DKG_VM_RECONCILER_ENABLED;
    const oldSync = process.env.DKG_SYNC_RECONCILER_ENABLED;
    try {
      delete process.env.DKG_VM_RECONCILER_ENABLED;
      delete process.env.DKG_SYNC_RECONCILER_ENABLED;
      expect(resolveVmReconcilerEnabled()).toBe(true);
      expect(resolveVmReconcilerEnabled(undefined)).toBe(true);
      expect(resolveVmReconcilerEnabled(false)).toBe(false);
      expect(resolveVmReconcilerEnabled(true)).toBe(true);

      process.env.DKG_VM_RECONCILER_ENABLED = '0';
      expect(resolveVmReconcilerEnabled(true)).toBe(false);
      expect(resolveVmReconcilerEnabled()).toBe(false);
      process.env.DKG_VM_RECONCILER_ENABLED = 'enabled';
      expect(resolveVmReconcilerEnabled(false)).toBe(true);
      // An unrecognised value is not a decision; config and default apply.
      process.env.DKG_VM_RECONCILER_ENABLED = 'maybe';
      expect(resolveVmReconcilerEnabled(false)).toBe(false);
      expect(resolveVmReconcilerEnabled()).toBe(true);
    } finally {
      if (oldVm === undefined) delete process.env.DKG_VM_RECONCILER_ENABLED;
      else process.env.DKG_VM_RECONCILER_ENABLED = oldVm;
      if (oldSync === undefined) delete process.env.DKG_SYNC_RECONCILER_ENABLED;
      else process.env.DKG_SYNC_RECONCILER_ENABLED = oldSync;
    }
  });

  it('keeps the peer-sync and VM reconciler switches independent', () => {
    const oldVm = process.env.DKG_VM_RECONCILER_ENABLED;
    const oldSync = process.env.DKG_SYNC_RECONCILER_ENABLED;
    try {
      delete process.env.DKG_VM_RECONCILER_ENABLED;
      process.env.DKG_SYNC_RECONCILER_ENABLED = '0';
      // Peer sync off must not switch VM reconcile off.
      expect(resolveSyncReconcilerEnabled(false)).toBe(false);
      expect(resolveVmReconcilerEnabled()).toBe(true);

      delete process.env.DKG_SYNC_RECONCILER_ENABLED;
      process.env.DKG_VM_RECONCILER_ENABLED = 'off';
      expect(resolveVmReconcilerEnabled()).toBe(false);
      expect(resolveSyncReconcilerEnabled()).toBe(true);
    } finally {
      if (oldVm === undefined) delete process.env.DKG_VM_RECONCILER_ENABLED;
      else process.env.DKG_VM_RECONCILER_ENABLED = oldVm;
      if (oldSync === undefined) delete process.env.DKG_SYNC_RECONCILER_ENABLED;
      else process.env.DKG_SYNC_RECONCILER_ENABLED = oldSync;
    }
  });

  it('resolves the exact-batch stream switch from its current name, then the name it was first deployed under', () => {
    const oldCurrent = process.env.DKG_EXACT_BATCH_STREAM_ENABLED;
    const oldFirst = process.env.DKG_EXPERIMENTAL_EXACT_BATCH_STREAM;
    try {
      delete process.env.DKG_EXACT_BATCH_STREAM_ENABLED;
      delete process.env.DKG_EXPERIMENTAL_EXACT_BATCH_STREAM;
      expect(resolveExactBatchStreamEnabled()).toBe(true);

      process.env.DKG_EXACT_BATCH_STREAM_ENABLED = '1';
      expect(resolveExactBatchStreamEnabled()).toBe(true);

      // A node configured before the rename keeps its setting.
      delete process.env.DKG_EXACT_BATCH_STREAM_ENABLED;
      process.env.DKG_EXPERIMENTAL_EXACT_BATCH_STREAM = '1';
      expect(resolveExactBatchStreamEnabled()).toBe(true);

      // Once the current name is set it decides, in either direction.
      process.env.DKG_EXACT_BATCH_STREAM_ENABLED = '0';
      expect(resolveExactBatchStreamEnabled()).toBe(false);
      process.env.DKG_EXACT_BATCH_STREAM_ENABLED = 'on';
      process.env.DKG_EXPERIMENTAL_EXACT_BATCH_STREAM = '0';
      expect(resolveExactBatchStreamEnabled()).toBe(true);

      // An unrecognised value is not a decision; the earlier name still applies.
      process.env.DKG_EXACT_BATCH_STREAM_ENABLED = 'maybe';
      expect(resolveExactBatchStreamEnabled()).toBe(false);
      process.env.DKG_EXPERIMENTAL_EXACT_BATCH_STREAM = '1';
      expect(resolveExactBatchStreamEnabled()).toBe(true);
    } finally {
      if (oldCurrent === undefined) delete process.env.DKG_EXACT_BATCH_STREAM_ENABLED;
      else process.env.DKG_EXACT_BATCH_STREAM_ENABLED = oldCurrent;
      if (oldFirst === undefined) delete process.env.DKG_EXPERIMENTAL_EXACT_BATCH_STREAM;
      else process.env.DKG_EXPERIMENTAL_EXACT_BATCH_STREAM = oldFirst;
    }
  });
});
