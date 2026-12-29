import { mkdtemp, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { FileWorkspacePublicSnapshotStore, SnapshotStorageCapacityError, workspacePublicQuadsDigest } from '../src/workspace-snapshot-store.js';
import { snapshotLifecycleGate, snapshotHash, snapshotReferenceCheck, withSnapshotScope } from '../src/workspace-snapshot-lifecycle.js';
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
  const logs: string[] = [];
  const open = () => {
    const store = new FileWorkspacePublicSnapshotStore(directory, undefined, {
      gc: { finalizedCleanupEnabled: cleanup, minAgeMs: 0 }, log: message => { logs.push(message); },
      isSnapshotReferenced: check, getAvailableBytes: async () => free,
    });
    store.stopGarbageCollection(); stores.push(store); return store;
  };
  const store = open();
  await store.putSnapshot({ digest: ref, quads });
  await utimes(snapshotPath(directory, ref), 0, 0);
  return { store, open, directory, logs, path: snapshotPath(directory, ref), pressure: () => { free = GIB; }, setFree: (bytes: number) => { free = bytes; } };
}
afterEach(async () => {
  vi.useRealTimers();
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

  it.each(['EIO', 'ENOENT'])('keeps an unmarked file when a reference query fails with %s and refuses a capacity-consuming write', async code => {
    const check = vi.fn(async (_ref: string) => { throw Object.assign(new Error('primary unavailable'), { code }); });
    const f = await fixture(check);
    const other = makeQuads(2, 'other');
    const otherRef = workspacePublicQuadsDigest(other);
    await f.store.putSnapshot({ digest: otherRef, quads: other });
    await utimes(snapshotPath(f.directory, otherRef), 0, 0);
    f.pressure();
    expect(await f.store.collectGarbage()).toMatchObject({ failedDeletions: 1, deletedSnapshots: 0 });
    expect(check).toHaveBeenCalledTimes(1);
    expect(f.logs).toEqual([`[SWM-SNAPSHOT-GC] pressure collection reference-failed for ${check.mock.calls[0]![0].slice(7)}: primary unavailable`]);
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

  it.each([0, 1_000])('bounds a write behind many retained candidates and resumes fairly (%i ms per successful check)', async readMs => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const seen = new Set<string>();
    const check = vi.fn(async (candidate: string) => {
      // Model successful remote reads consuming time without making the test sleep.
      vi.setSystemTime(Date.now() + readMs);
      seen.add(candidate);
      return true;
    });
    const f = await fixture(check);
    const refs = [ref];
    for (let i = 1; i < 100; i++) {
      const rows = makeQuads(1, `retained-${i}`);
      const digest = workspacePublicQuadsDigest(rows);
      refs.push(digest);
      await f.store.putSnapshot({ digest, quads: rows });
      await utimes(snapshotPath(f.directory, digest), 0, 0);
    }
    f.setFree(10 * GIB); // pressure, but this small write fits above the hard reserve
    const next = makeQuads(1, 'new-write');
    const start = Date.now();
    await f.store.putSnapshot({ digest: workspacePublicQuadsDigest(next), quads: next });
    expect(Date.now() - start).toBeLessThanOrEqual(7_000);
    expect(check.mock.calls.length).toBeLessThanOrEqual(32);
    expect(check.mock.calls.length).toBeGreaterThan(0);
    // Each pass continues past the retained prefix rather than inspecting it forever.
    for (let pass = 0; pass < 25 && !refs.every(candidate => seen.has(candidate)); pass++) {
      check.mockClear();
      const before = Date.now();
      expect((await f.store.collectGarbage()).deletedSnapshots).toBe(0);
      expect(Date.now() - before).toBeLessThanOrEqual(7_000);
      expect(check.mock.calls.length).toBeLessThanOrEqual(32);
    }
    expect(refs.every(candidate => seen.has(candidate))).toBe(true);
    for (const candidate of refs) await expect(stat(snapshotPath(f.directory, candidate))).resolves.toBeDefined();
  });

  it('skips empty scans until the cooldown ends but always checks a hard reserve', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = await fixture(async () => true);
    const collect = vi.spyOn(f.store, 'collectGarbage');
    const put = (name: string) => {
      const rows = makeQuads(1, name);
      return f.store.putSnapshot({ digest: workspacePublicQuadsDigest(rows), quads: rows });
    };
    f.setFree(10 * GIB);
    await put('first');
    await put('second');
    expect(collect).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 31_000);
    await put('third');
    expect(collect).toHaveBeenCalledTimes(2);
    f.pressure();
    await expect(put('hard')).rejects.toBeInstanceOf(SnapshotStorageCapacityError);
    expect(collect).toHaveBeenCalledTimes(3);
  });

  it('bounds admission behind a stalled collection and still rechecks the reserve', async () => {
    const gate = Promise.withResolvers<void>();
    const f = await fixture(async () => { await gate.promise; return true; });
    try {
      f.pressure();
      const rows = makeQuads(1, 'stalled');
      await expect(f.store.putSnapshot({ digest: workspacePublicQuadsDigest(rows), quads: rows }))
        .rejects.toBeInstanceOf(SnapshotStorageCapacityError);
      await expect(stat(f.path)).resolves.toBeDefined();
    } finally {
      gate.resolve();
      await f.store.collectGarbage();
    }
  }, 4_000);

  it.each([true, false])('admits a write after the deadline with space available (hard=%s)', async hard => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const f = await fixture(async () => { entered.resolve(); await release.promise; return true; });
    const collect = vi.spyOn(f.store, 'collectGarbage');
    const put = (tag: string) => {
      const rows = makeQuads(1, tag);
      return f.store.putSnapshot({ digest: workspacePublicQuadsDigest(rows), quads: rows });
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      f.setFree((hard ? 1 : 10) * GIB);
      let completed = false;
      const first = put('deadline').finally(() => { completed = true; });
      await entered.promise;
      await vi.advanceTimersByTimeAsync((hard ? 1_000 : 250) - 1);
      expect(completed).toBe(false);
      if (hard) f.setFree(10 * GIB);
      await vi.advanceTimersByTimeAsync(1);
      await first;
      await put('still-running');
      expect(collect).toHaveBeenCalledOnce();
      expect(await snapshotLifecycleGate(f.directory).tryCollect(snapshotHash(ref), async () => true)).toBeUndefined();
    } finally {
      release.resolve();
      await collect.mock.results[0]?.value;
    }
    expect(await snapshotLifecycleGate(f.directory).tryCollect(snapshotHash(ref), async () => true)).toBe(true);
  }, 5_000);

  it.each([true, false])('rejects at the original deadline without queued eviction (joining=%s)', async joining => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const f = await fixture(async () => { entered.resolve(); await release.promise; return true; });
    const collect = vi.spyOn(f.store, 'collectGarbage');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    f.setFree(10 * GIB);
    try {
      if (joining) {
        void f.store.collectGarbage();
        await entered.promise;
        f.pressure();
      }
      const pending = vi.getTimerCount();
      const rows = makeQuads(3, 'falling');
      let done = false;
      const write = f.store.putSnapshot({ digest: workspacePublicQuadsDigest(rows), quads: rows });
      const outcome = write.catch(error => { done = true; return error; });
      await entered.promise;
      // putSnapshot may still be opening the file when the periodic pass
      // already holds its lease. Start the clock only once admission is waiting.
      if (joining) {
        for (let i = 0; vi.getTimerCount() <= pending && i < 200; i++) {
          await stat(f.path);
        }
        expect(vi.getTimerCount()).toBeGreaterThan(pending);
      }
      await vi.advanceTimersByTimeAsync(joining ? 999 : 249);
      expect(done).toBe(false);
      f.pressure();
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
      expect(await outcome).toBeInstanceOf(SnapshotStorageCapacityError);
      expect(await snapshotLifecycleGate(f.directory).tryCollect(snapshotHash(ref), async () => true)).toBeUndefined();
    } finally {
      release.resolve();
      await collect.mock.results[0]?.value;
    }
    expect(collect).toHaveBeenCalledOnce();
  });

  it('logs a shared late failure only once across hard-pressure writers', async () => {
    const f = await fixture(async () => true);
    const late = Promise.withResolvers<never>();
    const collect = vi.spyOn(f.store as unknown as { collectGarbageOnce(): Promise<never> }, 'collectGarbageOnce')
      .mockReturnValue(late.promise);
    f.pressure();
    const writes = ['first', 'second'].map(tag => {
      const rows = makeQuads(1, tag);
      return expect(f.store.putSnapshot({ digest: workspacePublicQuadsDigest(rows), quads: rows }))
        .rejects.toBeInstanceOf(SnapshotStorageCapacityError);
    });
    try {
      await Promise.all(writes);
    } finally {
      late.reject(new Error('volume offline'));
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(collect).toHaveBeenCalledOnce();
    expect(f.logs).toEqual(['[SWM-SNAPSHOT-GC] collection failed after write deadline: volume offline']);
  });

  it('reports a late collection error once and propagates an early one', async () => {
    const f = await fixture(async () => true);
    f.setFree(10 * GIB);
    const late = Promise.withResolvers<never>();
    const error = new Error('volume offline');
    vi.spyOn(f.store, 'collectGarbage').mockReturnValueOnce(late.promise).mockRejectedValueOnce(error);
    const rows = makeQuads(1, 'late');
    await f.store.putSnapshot({ digest: workspacePublicQuadsDigest(rows), quads: rows });
    late.reject(error);
    await Promise.resolve();
    expect(f.logs).toEqual(['[SWM-SNAPSHOT-GC] collection failed after write deadline: volume offline']);
    const other = makeQuads(1, 'early');
    await expect(f.store.putSnapshot({ digest: workspacePublicQuadsDigest(other), quads: other })).rejects.toBe(error);
    expect(f.logs).toHaveLength(1);
  });

  it('times out a stuck reference query and ignores its late unreferenced answer', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const f = await fixture(async () => { await held; return false; });
    f.pressure();
    try {
      expect(await f.store.collectGarbage()).toMatchObject({ failedDeletions: 1, deletedSnapshots: 0 });
      expect(f.logs).toEqual([`[SWM-SNAPSHOT-GC] pressure collection reference-failed for ${ref.slice(7)}: Snapshot reference check timed out`]);
      release(); await new Promise<void>(resolve => setImmediate(resolve));
      await expect(stat(f.path)).resolves.toBeDefined();
      expect(await f.store.getSnapshot(ref)).toEqual(quads);
    } finally { release(); }
  });
});
