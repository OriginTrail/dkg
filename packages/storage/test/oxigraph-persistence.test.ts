/**
 * Regression tests for the durability contract documented in
 * packages/storage/README.md#oxigraph-persistence-contract.
 *
 * These cases exist because the original failure was a silent one — the
 * daemon happily reported a clean shutdown while torn writes / parse
 * failures / close-after-debounced-flush races nuked WM data. They are
 * the automated counterpart of the manual repro at
 * scripts/repro/wm-persistence-regression.mjs.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OxigraphStore } from '../src/adapters/oxigraph.js';
import type { Quad } from '../src/triple-store.js';

const flushBarrier = vi.hoisted(() => ({
  snapshotWrites: 0,
  failNextSnapshot: false,
  tmpPath: null as string | null,
  onSnapshotCaptured: null as (() => void) | null,
  releaseSnapshot: null as Promise<void> | null,
  onSnapshotCommitted: null as (() => void) | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: unknown[]) => {
      if (args[1] === 'w') {
        flushBarrier.snapshotWrites += 1;
        if (flushBarrier.failNextSnapshot) {
          flushBarrier.failNextSnapshot = false;
          throw new Error('injected snapshot write failure');
        }
      }
      if (flushBarrier.tmpPath && String(args[0]) === flushBarrier.tmpPath && args[1] === 'w') {
        flushBarrier.onSnapshotCaptured?.();
        if (flushBarrier.releaseSnapshot) await flushBarrier.releaseSnapshot;
      }
      return Reflect.apply(actual.open, undefined, args);
    },
    rename: async (...args: unknown[]) => {
      await Reflect.apply(actual.rename, undefined, args);
      if (flushBarrier.tmpPath && String(args[0]) === flushBarrier.tmpPath) {
        flushBarrier.tmpPath = null;
        flushBarrier.onSnapshotCommitted?.();
      }
    },
  };
});

const SAMPLE: Quad[] = [
  {
    subject: 'http://ex.org/alice',
    predicate: 'http://schema.org/name',
    object: '"Alice"',
    graph: 'http://ex.org/g1',
  },
  {
    subject: 'http://ex.org/bob',
    predicate: 'http://schema.org/name',
    object: '"Bob"',
    graph: 'http://ex.org/g1',
  },
];

describe('OxigraphStore persistence', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'oxigraph-persist-'));
    flushBarrier.snapshotWrites = 0;
    flushBarrier.failNextSnapshot = false;
  });

  afterEach(() => {
    flushBarrier.tmpPath = null;
    flushBarrier.onSnapshotCaptured = null;
    flushBarrier.releaseSnapshot = null;
    flushBarrier.onSnapshotCommitted = null;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
  });

  it.each(['explicit', 'background'] as const)('does not rewrite a generation already persisted by %s flush', async owner => {
    const path = join(dir, 'store.nq');
    const store = new OxigraphStore(path, { flushDelayMs: owner === 'explicit' ? 60_000 : 0 });
    try {
      await store.insert(SAMPLE);
      if (owner === 'explicit') await store.flush();
      else await vi.waitFor(() => expect(existsSync(path)).toBe(true));
      await store.flush(); // Also waits for a background snapshot still syncing its directory.
      await store.flush();
      expect(flushBarrier.snapshotWrites).toBe(1);
      const reopened = new OxigraphStore(path);
      try { expect(await reopened.countQuads()).toBe(SAMPLE.length); }
      finally { await reopened.close(); }
      expect(flushBarrier.snapshotWrites).toBe(1); // Hydrated data starts clean too.
    } finally { await store.close(); }
    expect(flushBarrier.snapshotWrites).toBe(1);
  });

  it('persists staging cleanup without publishing a failed replacement as a graph revision', async () => {
    const store = new OxigraphStore(join(dir, 'store.nq'), { flushDelayMs: 0 });
    const engine = (store as unknown as { store: { update(text: string): void } }).store;
    const graph = SAMPLE[0]!.graph!;
    try {
      await store.insert(SAMPLE);
      await store.flush();
      const revision = store.getWriteRevision(graph);
      const update = vi.spyOn(engine, 'update')
        .mockImplementationOnce(() => { throw new Error('replacement failed'); })
        .mockImplementationOnce(() => { throw new Error('cleanup failed'); });
      await expect(store.replaceGraph(graph, SAMPLE)).rejects.toThrow('replacement failed');
      expect(update).toHaveBeenCalledTimes(2);
      expect(update.mock.calls[1]![0]).toMatch(/^DROP SILENT GRAPH/);
      expect(store.getWriteRevision(graph)).toEqual(revision);
      await vi.waitFor(() => expect(flushBarrier.snapshotWrites).toBe(2));
      await store.flush();
      expect(flushBarrier.snapshotWrites).toBe(2);
    } finally { vi.restoreAllMocks(); await store.close(); }
  });

  it('persists a partial mutation even when the operation throws before scheduling a flush', async () => {
    const path = join(dir, 'store.nq');
    const store = new OxigraphStore(path, { flushDelayMs: 60_000 });
    const engine = (store as unknown as { store: { delete(quad: unknown): void } }).store;
    const remove = engine.delete.bind(engine);
    let calls = 0;
    try {
      await store.insert(SAMPLE); await store.flush();
      const failure = vi.spyOn(engine, 'delete').mockImplementation(quad => {
        if (++calls === 2) throw new Error('injected second deletion failure');
        remove(quad);
      });
      await expect(store.delete(SAMPLE)).rejects.toThrow('injected second deletion failure');
      failure.mockRestore();
      expect(await store.countQuads()).toBe(1);
      await store.flush();
      const reopened = new OxigraphStore(path, { readOnly: true });
      try { expect(await reopened.countQuads()).toBe(1); }
      finally { await reopened.close(); }
    } finally { vi.restoreAllMocks(); await store.close(); }
  });

  it('keeps a failed snapshot dirty for the next barrier without another mutation', async () => {
    const path = join(dir, 'store.nq');
    const store = new OxigraphStore(path, { flushDelayMs: 60_000 });
    try {
      await store.insert(SAMPLE.slice(0, 1));
      await store.flush();
      await store.insert(SAMPLE.slice(1));
      flushBarrier.failNextSnapshot = true;
      await expect(store.flush()).rejects.toThrow('injected snapshot write failure');
      await store.flush();
      await store.flush();
      expect(flushBarrier.snapshotWrites).toBe(3); // Original, failed attempt, successful retry.
      const reopened = new OxigraphStore(path, { readOnly: true });
      try { expect(await reopened.countQuads()).toBe(SAMPLE.length); }
      finally { await reopened.close(); }
    } finally { await store.close(); }
  });

  it('leaves writes arriving during a snapshot dirty until a later barrier', async () => {
    const path = join(dir, 'store.nq');
    const store = new OxigraphStore(path, { flushDelayMs: 60_000 });
    let captured!: () => void, release!: () => void;
    const snapshot = new Promise<void>(resolve => { captured = resolve; });
    flushBarrier.tmpPath = `${path}.tmp`;
    flushBarrier.onSnapshotCaptured = captured;
    flushBarrier.releaseSnapshot = new Promise<void>(resolve => { release = resolve; });
    try {
      await store.insert(SAMPLE.slice(0, 1));
      const first = store.flush();
      await snapshot;
      await store.insert(SAMPLE.slice(1));
      release();
      await first;
      expect(flushBarrier.snapshotWrites).toBe(1);
      await store.flush();
      await store.flush();
      expect(flushBarrier.snapshotWrites).toBe(2);
      const reopened = new OxigraphStore(path, { readOnly: true });
      try { expect(await reopened.countQuads()).toBe(SAMPLE.length); }
      finally { await reopened.close(); }
    } finally { release(); await store.close(); }
  });

  it('close() persists data; a fresh instance hydrates it back', async () => {
    const path = join(dir, 'store.nq');

    const first = new OxigraphStore(path);
    await first.insert(SAMPLE);
    await first.close();

    // The on-disk file must exist and be non-empty.
    expect(existsSync(path)).toBe(true);

    // A fresh instance pointed at the same file should see all data.
    const second = new OxigraphStore(path);
    expect(await second.countQuads()).toBe(SAMPLE.length);
    const r = await second.query(
      'SELECT ?name WHERE { GRAPH <http://ex.org/g1> { <http://ex.org/alice> <http://schema.org/name> ?name } }',
    );
    expect(r.type).toBe('bindings');
    if (r.type === 'bindings') {
      expect(r.bindings.length).toBe(1);
      expect(r.bindings[0]?.name).toMatch(/Alice/);
    }
    await second.close();
  });

  it('writes the snapshot only after flushDelayMs, and at once on flush()', async () => {
    const path = join(dir, 'store.nq');
    const hydrated = async () => {
      const copy = new OxigraphStore(path, { readOnly: true });
      try { return await copy.countQuads(); } finally { await copy.close(); }
    };

    // The default delay: the write reaches the file soon after, with no flush().
    const quick = new OxigraphStore(path);
    await quick.insert(SAMPLE);
    await vi.waitFor(async () => expect(existsSync(path) && await hydrated()).toBe(SAMPLE.length), { timeout: 2_000 });
    await quick.close();

    // A long delay: nothing more reaches the file until flush() or close().
    const slow = new OxigraphStore(path, { flushDelayMs: 60_000 });
    await slow.insert([{ subject: 'http://ex.org/late', predicate: 'http://schema.org/name', object: '"Late"', graph: 'http://ex.org/g1' }]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await hydrated()).toBe(SAMPLE.length);
    await slow.flush();
    expect(await hydrated()).toBe(SAMPLE.length + 1);
    await slow.close();
  });

  it('a corrupt persist file is quarantined and constructor throws loudly', () => {
    const path = join(dir, 'store.nq');
    // Write deliberately invalid N-Quads — Oxigraph's parser will reject.
    writeFileSync(path, 'this is not valid n-quads ???\n', 'utf-8');

    // Construction must throw, not silently start with an empty store.
    expect(() => new OxigraphStore(path)).toThrow(/corrupt at/i);

    // The corrupt file must be renamed aside (so the next start succeeds
    // with a clean empty store) AND preserved for forensics.
    const entries = readdirSync(dir);
    const original = entries.find((e) => e === 'store.nq');
    const quarantined = entries.find((e) => e.startsWith('store.nq.corrupt-'));
    expect(original).toBeUndefined();
    expect(quarantined).toBeDefined();
  });

  it('flush() propagates write failures instead of silently swallowing them', async () => {
    // Point the store at a path inside a directory whose name is also a
    // regular file — both `mkdir` and `open(write)` against this path
    // will fail with ENOTDIR / EEXIST. We don't rely on a specific errno;
    // the contract is "the promise rejects, doesn't resolve clean".
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'i am a regular file, not a directory', 'utf-8');
    const path = join(blocker, 'store.nq');

    const store = new OxigraphStore(path);
    await store.insert(SAMPLE);

    // The 50ms debounced flush catches + logs; the explicit `flush()`
    // call must propagate the error so callers know data didn't land.
    await expect(store.flush()).rejects.toThrow();
    // Same contract for close() — explicit final flush propagates.
    await expect(store.close()).rejects.toThrow();
  });

  it('close() flushes writes added after an in-flight snapshot was captured', async () => {
    const path = join(dir, 'store.nq');
    const tmpPath = `${path}.tmp`;

    let markSnapshotCaptured!: () => void;
    const snapshotCaptured = new Promise<void>((resolve) => {
      markSnapshotCaptured = resolve;
    });
    let releaseSnapshot!: () => void;
    const snapshotRelease = new Promise<void>((resolve) => {
      releaseSnapshot = resolve;
    });
    let markSnapshotCommitted!: () => void;
    const snapshotCommitted = new Promise<void>((resolve) => {
      markSnapshotCommitted = resolve;
    });

    flushBarrier.tmpPath = tmpPath;
    flushBarrier.onSnapshotCaptured = markSnapshotCaptured;
    flushBarrier.releaseSnapshot = snapshotRelease;
    flushBarrier.onSnapshotCommitted = markSnapshotCommitted;

    const first = new OxigraphStore(path);
    await first.insert(SAMPLE);

    // The mocked tmp-file open occurs after flushNow() captures the first
    // N-Quads snapshot. Hold it there, then add a sentinel that cannot be in
    // that snapshot and start close() while the background flush is in flight.
    await snapshotCaptured;
    const sentinel: Quad = {
      subject: 'http://ex.org/after-snapshot',
      predicate: 'http://ex.org/p',
      object: '"must-survive-close"',
      graph: 'http://ex.org/g1',
    };
    await first.insert([sentinel]);
    const closePromise = first.close();

    releaseSnapshot();
    await snapshotCommitted;
    await closePromise;

    const second = new OxigraphStore(path);
    expect(await second.countQuads()).toBe(SAMPLE.length + 1);
    const result = await second.query(
      'ASK { GRAPH <http://ex.org/g1> { <http://ex.org/after-snapshot> <http://ex.org/p> "must-survive-close" } }',
    );
    expect(result).toEqual({ type: 'boolean', value: true });
    await second.close();
  });

  it('mkdir-style errors during flush surface through close()', async () => {
    // Pointing persistPath at a sibling of an existing FILE (so the
    // ancestor `mkdir(dir, {recursive: true})` will work) is hard to
    // construct portably; instead use a path under a NON-EXISTENT
    // parent that's blocked by a file at one level up. That guarantees
    // mkdir errors. (We just covered this case above; here we just
    // assert close() rejects too.)
    const blocker = join(dir, 'blocker2');
    writeFileSync(blocker, 'blocker', 'utf-8');
    const path = join(blocker, 'nested', 'store.nq');

    const store = new OxigraphStore(path);
    await store.insert(SAMPLE);
    await expect(store.close()).rejects.toThrow();

    // Important: the in-memory data is still queryable — we only lose
    // durability, not the working set. (Useful for the operator to
    // dump-and-recover via another route after seeing the error.)
    const r = await store.query(
      'SELECT (COUNT(*) AS ?n) WHERE { GRAPH ?g { ?s ?p ?o } }',
    );
    expect(r.type).toBe('bindings');
  });
});
