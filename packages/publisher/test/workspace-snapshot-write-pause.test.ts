import { mkdtemp, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileWorkspacePublicSnapshotStore, workspacePublicQuadsDigest } from '../src/workspace-snapshot-store.js';
import { SNAPSHOT_GC_WRITE_PAUSE_MS } from '../src/workspace-snapshot-gc-config.js';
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
async function shortOfSpace(options: { isSnapshotReferenced?: (ref: string) => Promise<boolean> } = {}) {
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

afterEach(async () => {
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
});
