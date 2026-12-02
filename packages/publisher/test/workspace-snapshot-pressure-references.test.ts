import { mkdtemp, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { FileWorkspacePublicSnapshotStore, SnapshotStorageCapacityError, workspacePublicQuadsDigest } from '../src/workspace-snapshot-store.js';
import { snapshotReferenceCheck, withSnapshotScope } from '../src/workspace-snapshot-lifecycle.js';
import { makeQuads, snapshotPath } from './_helpers/workspace-snapshot-store.js';

const dirs: string[] = [];
const stores: FileWorkspacePublicSnapshotStore[] = [];
const quads = makeQuads(3, 'pressure');
const ref = workspacePublicQuadsDigest(quads);
const GIB = 1024 ** 3;
async function fixture(check: (ref: string) => Promise<boolean>, cleanup = false) {
  const directory = await mkdtemp(join(tmpdir(), 'snapshot-pressure-refs-'));
  dirs.push(directory);
  let free = 100 * GIB;
  const open = () => {
    const store = new FileWorkspacePublicSnapshotStore(directory, undefined, {
      gc: { finalizedCleanupEnabled: cleanup, minAgeMs: 0 },
      isSnapshotReferenced: check, getAvailableBytes: async () => free,
    });
    store.stopGarbageCollection(); stores.push(store); return store;
  };
  const store = open();
  await store.putSnapshot({ digest: ref, quads });
  await utimes(snapshotPath(directory, ref), 0, 0);
  return { store, open, directory, path: snapshotPath(directory, ref), pressure: () => { free = GIB; } };
}
afterEach(async () => {
  for (const store of stores.splice(0)) store.stopGarbageCollection();
  for (const directory of dirs.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe('pressure eviction respects live references without a retirement marker', () => {
  it.each([false, true])('keeps a cross-graph reference until removed (finalized cleanup: %s)', async cleanup => {
    const rdf = new OxigraphStore();
    try {
      const check = vi.fn(snapshotReferenceCheck(rdf));
      const f = await fixture(check, cleanup);
      await rdf.insert([{ graph: 'urn:other:meta', subject: 'urn:pending:publish',
        predicate: 'http://dkg.io/ontology/publicSnapshotRef', object: JSON.stringify(ref.slice(7).toUpperCase()) }]);
      f.pressure();
      expect(await f.store.collectGarbage()).toMatchObject({ deletedSnapshots: 0, referencedSnapshots: 1 });
      await expect(stat(f.path)).resolves.toBeDefined();
      expect(check).toHaveBeenCalledWith(ref);
      await rdf.dropGraph('urn:other:meta');
      expect(await f.store.collectGarbage()).toMatchObject({ deletedSnapshots: 1, referencedSnapshots: 0 });
    } finally { await rdf.close(); }
  });

  it('keeps an unmarked file when the reference query fails and refuses a capacity-consuming write', async () => {
    const check = vi.fn(async () => { throw new Error('primary unavailable'); });
    const f = await fixture(check);
    const other = makeQuads(2, 'other');
    const otherRef = workspacePublicQuadsDigest(other);
    await f.store.putSnapshot({ digest: otherRef, quads: other });
    await utimes(snapshotPath(f.directory, otherRef), 0, 0);
    f.pressure();
    expect(await f.store.collectGarbage()).toMatchObject({ failedDeletions: 1, deletedSnapshots: 0 });
    expect(check).toHaveBeenCalledTimes(1);
    await expect(stat(snapshotPath(f.directory, otherRef))).resolves.toBeDefined();
    await expect(stat(f.path)).resolves.toBeDefined();
    const next = makeQuads(2, 'new');
    await expect(f.store.putSnapshot({ digest: workspacePublicQuadsDigest(next), quads: next })).rejects.toBeInstanceOf(SnapshotStorageCapacityError);
    await expect(stat(f.path)).resolves.toBeDefined();
  });

  it('holds a reused snapshot through metadata commit across store instances with finalized cleanup off', async () => {
    let referenced = false;
    const check = vi.fn(async () => referenced);
    const f = await fixture(check);
    f.pressure();
    await withSnapshotScope(f.open(), async snapshots => {
      expect(await snapshots!.retainExisting(ref)).toBe(true);
      expect(await f.store.collectGarbage()).toMatchObject({ deletedSnapshots: 0, skippedActiveFiles: 1 });
      expect(check).not.toHaveBeenCalled();
      referenced = true;
    });
    expect(await f.store.collectGarbage()).toMatchObject({ deletedSnapshots: 0, referencedSnapshots: 1 });
    referenced = false;
    expect(await f.store.collectGarbage()).toMatchObject({ deletedSnapshots: 1 });
  });

  it('times out a stuck reference query and ignores its late unreferenced answer', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const f = await fixture(async () => { await held; return false; });
    f.pressure();
    try {
      expect(await f.store.collectGarbage()).toMatchObject({ failedDeletions: 1, deletedSnapshots: 0 });
      release(); await new Promise<void>(resolve => setImmediate(resolve));
      await expect(stat(f.path)).resolves.toBeDefined();
      expect(await f.store.getSnapshot(ref)).toEqual(quads);
    } finally { release(); }
  });
});
