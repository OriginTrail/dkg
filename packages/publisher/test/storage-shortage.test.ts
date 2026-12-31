import { describe, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { TripleStoreAsyncPromoteQueue } from '../src/async-promote-queue.js';
import { PromoteAdmissionUncertainError } from '../src/async-promote-queue-types.js';
import { isStorageShortageCode, storageShortageCode, withStorageShortage } from '../src/storage-shortage.js';
import { SnapshotStorageCapacityError } from '../src/workspace-snapshot-store.js';

const HOME = '/srv/node-home/store.nq.tmp';
const enospc = () => Object.assign(new Error(`ENOSPC: no space left on device, open '${HOME}'`), { code: 'ENOSPC', path: HOME });

describe('storageShortageCode', () => {
  it.each([
    ['a refused system call', enospc()],
    ['the same error with only its text left', new Error('IO error: No space left on device: While appending to file')],
    ['node:sqlite', Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 })],
    ['an extended SQLite code', Object.assign(new Error('write failed'), { code: 'ERR_SQLITE_ERROR', errcode: 13 | (3 << 8) })],
    ['another SQLite driver', Object.assign(new Error('write failed'), { code: 'SQLITE_FULL' })],
    ['a cause two levels down', new Error('outer', { cause: new Error('middle', { cause: enospc() }) })],
  ])('recognizes a full disk in %s', (_what, error) => {
    expect(storageShortageCode(error)).toBe('DISK_FULL');
  });

  it("names the snapshot store's own refusal by its code, also below a wrapper", () => {
    const refusal = new SnapshotStorageCapacityError(12, 34, 56);
    for (const error of [refusal, new Error('step failed', { cause: refusal })]) {
      expect(storageShortageCode(error)).toBe('SNAPSHOT_STORAGE_CAPACITY');
    }
  });

  it('knows its own codes only', () => {
    expect(['DISK_FULL', 'SNAPSHOT_STORAGE_CAPACITY', 'ENOSPC', 'toString', undefined].filter(isStorageShortageCode))
      .toEqual(['DISK_FULL', 'SNAPSHOT_STORAGE_CAPACITY']);
  });

  it('names nothing for other failures, for no error at all, and for one that cannot be read', () => {
    const loop = new Error('loop');
    loop.cause = loop;
    const unreadable = new Proxy(new Error('x'), { get() { throw new Error('unreadable'); } });
    for (const error of [
      new Error('store connection reset'),
      Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
      Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }),
      loop, unreadable, undefined, null, 'ENOSPC', 13,
    ]) expect(storageShortageCode(error)).toBeUndefined();
  });

  it('leaves a text without a known reason as it is', () => {
    expect(withStorageShortage('The share failed', undefined)).toBe('The share failed');
  });
});

describe('a share whose admission met a full disk', () => {
  it('says so in both admission errors, without the path', async () => {
    const store = new OxigraphStore();
    try {
      const queue = new TripleStoreAsyncPromoteQueue(store, { graphUri: 'urn:test:full-disk-admission' });
      vi.spyOn(store, 'flush').mockRejectedValue(enospc());
      const error = await queue.enqueue({ contextGraphId: 'cg', assertionName: 'a', entities: 'all' }).catch((e: unknown) => e) as Error;
      expect(error).toMatchObject({ code: 'PROMOTE_ADMISSION_UNAVAILABLE', admissionOutcome: 'indeterminate' });
      expect(error.message).toBe("Async share admission could not be confirmed: the node's disk is full");
    } finally {
      vi.restoreAllMocks();
      await store.close();
    }
    expect(new PromoteAdmissionUncertainError('job-1', enospc()).message)
      .toBe("Durable share admission could not be confirmed: the node's disk is full");
  });

  it('keeps the plain text for any other cause', () => {
    expect(new PromoteAdmissionUncertainError('job-1', new Error('acknowledgement lost')).message)
      .toBe('Durable share admission could not be confirmed');
  });
});
