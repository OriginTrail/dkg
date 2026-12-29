import { existsSync } from 'node:fs';
import { mkdtemp, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileWorkspacePublicSnapshotStore, workspacePublicQuadsDigest } from '../src/workspace-snapshot-store.js';
import { SNAPSHOT_GC_RESERVE_ROUND_MS, SNAPSHOT_GC_WRITE_PAUSE_AT_LIMIT_MS, SNAPSHOT_GC_WRITE_PAUSE_MS } from '../src/workspace-snapshot-gc-config.js';
import { makeQuads, snapshotPath } from './_helpers/workspace-snapshot-store.js';

const reads = vi.hoisted(() => ({ directories: 0, files: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    readdir: ((...args: Parameters<typeof real.readdir>) => { reads.directories += 1; return real.readdir(...args); }) as typeof real.readdir,
    stat: ((...args: Parameters<typeof real.stat>) => { reads.files += 1; return real.stat(...args); }) as typeof real.stat,
  };
});

const GIB = 1024 ** 3;
const DAY = 24 * 60 * 60 * 1_000;
const opened: { store: FileWorkspacePublicSnapshotStore; directory: string }[] = [];

/** 10 GiB free: under the 15 GiB where a collection starts, above the 5 GiB that stay free. */
async function shortOfSpace(options: { isSnapshotReferenced?: (ref: string) => Promise<boolean>; gc?: { finalizedCleanupEnabled: boolean } } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'snapshot-write-pause-'));
  const at = { now: Date.now(), free: 10 * GIB };
  const store = new FileWorkspacePublicSnapshotStore(directory, undefined, {
    getAvailableBytes: async () => at.free, now: () => at.now, ...options,
  });
  store.stopGarbageCollection();
  opened.push({ store, directory });
  let written = 0;
  const write = async () => {
    const quads = makeQuads(1, `share-${written += 1}`);
    const digest = workspacePublicQuadsDigest(quads);
    reads.directories = 0; reads.files = 0;
    await store.putSnapshot({ digest, quads });
    return { digest, path: snapshotPath(directory, digest), directories: reads.directories, files: reads.files };
  };
  return { store, at, write };
}

/**
 * `used` old snapshots that are in use, and after them one that can go and stands for 4 GiB.
 * They are written with room on the disk.
 */
async function behindUsed(used: number, gc?: { finalizedCleanupEnabled: boolean }) {
  let spare = { digest: '', path: '' };
  const inUse = vi.fn(async (ref: string) => ref !== spare.digest);
  const f = await shortOfSpace({ isSnapshotReferenced: inUse, gc });
  f.at.free = 100 * GIB;
  const old: string[] = [];
  let first = '';
  for (let i = 0; i <= used; i += 1) { spare = await f.write(); old.push(spare.digest); first ||= spare.path; await utimes(spare.path, i + 1, i + 1); }
  const isThere = () => existsSync(spare.path);
  const { at } = f;
  let free = 10 * GIB;
  Object.defineProperty(at, 'free', { get: () => free + (isThere() ? 0 : 4 * GIB), set: (bytes: number) => { free = bytes; } });
  return { ...f, inUse, isThere, old, first };
}
const answerOf = (write: Promise<unknown>) => write.then(() => 'taken', (error: { code?: string }) => error.code);

afterEach(async () => {
  vi.useRealTimers();
  for (const { directory } of opened.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe('writes on a disk that is short of space', () => {
  it('read as many files with 200 snapshots as with 25 while nothing can go', async () => {
    const { write } = await shortOfSpace();
    const cost: { directories: number; files: number }[] = [];
    for (let i = 1; i <= 200; i += 1) {
      const { directories, files } = await write();
      if (i === 25 || i === 200) cost.push({ directories, files });
    }
    expect(cost[1]).toEqual(cost[0]);
    expect(cost[1]!.directories).toBe(0);
  });

  it('look for something to remove again after the pause, and after the clock was set back', async () => {
    const { at, write } = await shortOfSpace();
    expect((await write()).directories).toBeGreaterThan(0);
    at.now += SNAPSHOT_GC_WRITE_PAUSE_MS - 1;
    expect((await write()).directories).toBe(0);
    at.now += 1;
    expect((await write()).directories).toBeGreaterThan(0);
    at.now -= DAY;
    expect((await write()).directories).toBeGreaterThan(0);
  });

  it('go on without a pause while a pass frees space', async () => {
    const { at, write } = await shortOfSpace();
    const old = await write();
    await utimes(old.path, 0, 0);
    at.now += SNAPSHOT_GC_WRITE_PAUSE_MS;
    expect((await write()).directories).toBeGreaterThan(0);
    await expect(stat(old.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await write()).directories).toBeGreaterThan(0);
    expect((await write()).directories).toBe(0);
  });

  it('never wait when the write would reach into the space that stays free', async () => {
    const { at, write } = await shortOfSpace();
    const old = await write();
    await utimes(old.path, 0, 0);
    expect((await write()).directories).toBe(0);
    at.free = 5 * GIB;
    await expect(write()).rejects.toMatchObject({ code: 'SNAPSHOT_STORAGE_CAPACITY' });
    expect(reads.directories).toBeGreaterThan(0);
    await expect(stat(old.path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('do not ask about the same snapshots in use for every write', async () => {
    const inUse = vi.fn(async () => true);
    const { at, write } = await shortOfSpace({ isSnapshotReferenced: inUse });
    const old = await write();
    await utimes(old.path, 0, 0);
    at.now += SNAPSHOT_GC_WRITE_PAUSE_MS;
    for (let i = 0; i < 5; i += 1) await write();
    expect(inUse).toHaveBeenCalledTimes(1);
    await expect(stat(old.path)).resolves.toBeDefined();
  });

  it('are taken at the reserve while a file can go, however many in use are looked at before it', async () => {
    const { at, write, isThere, inUse } = await behindUsed(96);
    for (let i = 0; i < 3; i += 1) { at.now += 1_000; await write(); }
    expect(isThere()).toBe(true);
    at.free = 5 * GIB;
    inUse.mockClear();
    const answers = [await answerOf(write())];
    expect(isThere()).toBe(false);
    // It ends with the group of 32 in which the file went.
    expect(inUse.mock.calls.length).toBeLessThanOrEqual(97);
    for (let i = 0; i < 4; i += 1) { at.now += 1_000; answers.push(await answerOf(write())); }
    expect(answers).toEqual(Array(5).fill('taken'));
  });

  it('go on after two seconds above the reserve when a pass did not get to every file', async () => {
    const { at, write, isThere, inUse } = await behindUsed(40);
    expect((await write()).directories).toBeGreaterThan(0);
    expect(inUse).toHaveBeenCalledTimes(32);
    at.now += SNAPSHOT_GC_WRITE_PAUSE_AT_LIMIT_MS - 1;
    expect((await write()).directories).toBe(0);
    expect(isThere()).toBe(true);
    at.now += 1;
    expect((await write()).directories).toBeGreaterThan(0);
    expect(isThere()).toBe(false);
  });

  it('are refused at the reserve without another look for ten seconds after every file was looked at', async () => {
    const inUse = vi.fn(async () => true);
    const { at, write } = await shortOfSpace({ isSnapshotReferenced: inUse });
    at.free = 100 * GIB;
    for (let i = 0; i < 70; i += 1) await utimes((await write()).path, 0, 0);
    at.free = 5 * GIB;
    const refused = async () => {
      reads.directories = 0; reads.files = 0; inUse.mockClear();
      expect(await answerOf(write())).toBe('SNAPSHOT_STORAGE_CAPACITY');
      return { directories: reads.directories, asked: inUse.mock.calls.length, files: reads.files };
    };
    const round = await refused();
    expect(round.asked).toBe(70);
    // One listing for the round: the root, and two directories for each file at most.
    expect(round.directories).toBeLessThanOrEqual(1 + 2 * 70);
    expect(await refused()).toEqual({ directories: 0, asked: 0, files: 1 });
    at.now += SNAPSHOT_GC_WRITE_PAUSE_MS;
    expect((await refused()).asked).toBe(70);
  });

  it('control: look again at the reserve when the last look was one above it', async () => {
    const { store, at, write } = await shortOfSpace({ isSnapshotReferenced: async () => false, gc: { finalizedCleanupEnabled: true } });
    const published = await write();
    await store.lifecycle.markPublished([published.digest]);
    at.now += SNAPSHOT_GC_WRITE_PAUSE_MS;
    expect((await write()).directories).toBeGreaterThan(0);
    expect(existsSync(published.path)).toBe(true);
    at.free = 5 * GIB;
    await answerOf(write());
    expect(existsSync(published.path)).toBe(false);
  });

  it('control: look again at the reserve when the check of a file gave no answer', async () => {
    let answers = false;
    const { at, write, isThere, inUse } = await behindUsed(1);
    const check = inUse.getMockImplementation()!;
    inUse.mockImplementation(async (ref) => { if (!answers) throw new Error('store is busy'); return check(ref); });
    at.free = 5 * GIB;
    expect(await answerOf(write())).toBe('SNAPSHOT_STORAGE_CAPACITY');
    answers = true;
    expect(await answerOf(write())).toBe('taken');
    expect(isThere()).toBe(false);
  });

  it('control: do not wait for the round of a larger one when they fit', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const inUse = vi.fn(async () => { await held; return true; });
    const { store, at, write } = await shortOfSpace({ isSnapshotReferenced: inUse });
    at.free = 100 * GIB;
    await utimes((await write()).path, 0, 0);
    at.free = 5 * GIB + 2_000;
    const quads = makeQuads(100, 'large');
    const large = answerOf(store.putSnapshot({ digest: workspacePublicQuadsDigest(quads), quads }));
    try {
      await vi.waitFor(() => expect(inUse).toHaveBeenCalled());
      expect(await answerOf(write())).toBe('taken');
    } finally { release(); }
    expect(await large).toBe('SNAPSHOT_STORAGE_CAPACITY');
  });

  describe('at the reserve, after a file that was in use can go', () => {
    /** 20 old files in use. The first one can go after three refused writes. How many more are refused? */
    async function refusedAfterwards(block: (f: Awaited<ReturnType<typeof behindUsed>>) => Promise<string | undefined>, everyWrite?: (i: number) => Promise<void>) {
      const f = await behindUsed(20);
      const mute = await block(f);
      let expired = '';
      f.inUse.mockImplementation(async (ref) => { if (ref === mute) throw new Error('no answer'); return ref !== expired; });
      f.at.free = 5 * GIB;
      const first = f.first;
      const write = async (i: number) => { await everyWrite?.(i); f.at.now += 1_000; return answerOf(f.write()); };
      let i = 0;
      while (i < 3) expect(await write(i += 1)).toBe('SNAPSHOT_STORAGE_CAPACITY');
      expired = f.old[0]!;
      let refused = 0;
      while (existsSync(first) && refused < 50) { await write(i += 1); if (existsSync(first)) refused += 1; }
      return refused;
    }

    /** The pause after the look that ended before it could go, with a write every second. */
    const pause = SNAPSHOT_GC_WRITE_PAUSE_MS / 1_000;

    it('a file held by a reader does not keep it from going after the pause', async () => {
      let release!: () => void;
      // Let go afterwards: the locks know a folder by its number on the disk, and Linux gives that number to the next test's folder.
      try {
        expect(await refusedAfterwards(async (f) => { release = await f.store.lifecycle.operationLease!(f.old[10]!); return undefined; })).toBeLessThan(pause);
      } finally { release(); }
    });

    it('a file without an answer does not keep it from going after the pause', async () => {
      expect(await refusedAfterwards(async (f) => f.old[10])).toBeLessThan(pause);
    });

    it('nor does it while another file gets old enough before every write', async () => {
      const young: string[] = [];
      expect(await refusedAfterwards(async (f) => {
        f.at.free = 100 * GIB;
        for (let i = 0; i < 60; i += 1) young.push((await f.write()).path);
        return f.old[10];
      }, async (i) => { await utimes(young[i]!, 1_000 + i, 1_000 + i); })).toBeLessThan(pause);
    });
  });

  describe('at the reserve, when each question to the store takes a second', () => {
    /** Writes until one is taken. The clock moves only while the store is asked. */
    async function untilTaken(f: Awaited<ReturnType<typeof behindUsed>>, questionMs: number) {
      vi.useFakeTimers({ toFake: ['Date', 'performance'] });
      const asked: string[] = [];
      const check = f.inUse.getMockImplementation()!;
      f.inUse.mockImplementation(async (ref) => { asked.push(ref); vi.advanceTimersByTime(questionMs); return check(ref); });
      f.at.free = 5 * GIB;
      const writes: { answer: unknown; ms: number; asked: number }[] = [];
      do {
        const start = Date.now();
        const before = asked.length;
        const answer = await answerOf(f.write());
        writes.push({ answer, ms: Date.now() - start, asked: asked.length - before });
      } while (writes.at(-1)!.answer !== 'taken' && writes.length < 10);
      return { writes, asked };
    }
    const refused = { answer: 'SNAPSHOT_STORAGE_CAPACITY', ms: SNAPSHOT_GC_RESERVE_ROUND_MS, asked: 10 };

    it('a write is refused after ten seconds and the next ones go on from there', async () => {
      const f = await behindUsed(50);
      const { writes, asked } = await untilTaken(f, 1_000);
      expect(writes.slice(0, 5)).toEqual(Array(5).fill(refused));
      expect(writes).toHaveLength(6);
      expect(writes[5]!.answer).toBe('taken');
      expect(asked.slice(0, 51)).toEqual(f.old);
    });

    it('published files and others share the ten seconds, and all are asked about once before one is again', async () => {
      const f = await behindUsed(50, { finalizedCleanupEnabled: true });
      await f.store.lifecycle.markPublished(f.old.slice(0, 25));
      const { writes, asked } = await untilTaken(f, 1_000);
      expect(writes.slice(0, 5)).toEqual(Array(5).fill(refused));
      expect(writes).toHaveLength(6);
      expect(writes[5]!.answer).toBe('taken');
      expect(new Set(asked.slice(0, 25))).toEqual(new Set(f.old.slice(0, 25)));
      expect(asked.slice(25, 51)).toEqual(f.old.slice(25));
    });

    it('writes that wait together are refused together', async () => {
      const f = await behindUsed(50);
      vi.useFakeTimers({ toFake: ['Date', 'performance'] });
      f.inUse.mockImplementation(async () => { vi.advanceTimersByTime(1_000); return true; });
      f.at.free = 5 * GIB;
      f.inUse.mockClear();
      expect(await Promise.all([answerOf(f.write()), answerOf(f.write()), answerOf(f.write())]))
        .toEqual(Array(3).fill('SNAPSHOT_STORAGE_CAPACITY'));
      expect(f.inUse).toHaveBeenCalledTimes(10);
    });

    it('a clock that is set back does not lengthen it', async () => {
      const f = await behindUsed(50);
      vi.useFakeTimers({ toFake: ['Date', 'performance'] });
      let asked = 0;
      f.inUse.mockImplementation(async () => {
        vi.advanceTimersByTime(1_000);
        if ((asked += 1) === 5) vi.setSystemTime(Date.now() - DAY);
        return true;
      });
      f.at.free = 5 * GIB;
      expect(await answerOf(f.write())).toBe('SNAPSHOT_STORAGE_CAPACITY');
      expect(asked).toBe(10);
    });

    it('control: with quick answers the first write gets through', async () => {
      const f = await behindUsed(50);
      const { writes, asked } = await untilTaken(f, 10);
      expect(writes).toEqual([{ answer: 'taken', ms: 510, asked: 51 }]);
      expect(asked).toEqual(f.old);
    });
  });
});
