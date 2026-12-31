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
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OxigraphStore } from '../src/adapters/oxigraph.js';
import type { Quad } from '../src/triple-store.js';

const flushBarrier = vi.hoisted(() => ({
  tmpPath: null as string | null,
  onSnapshotCaptured: null as (() => void) | null,
  releaseSnapshot: null as Promise<void> | null,
  onSnapshotCommitted: null as (() => void) | null,
  failNextSnapshot: null as Error | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: unknown[]) => {
      const file = await Reflect.apply(actual.open, undefined, args);
      if (!flushBarrier.tmpPath || String(args[0]) !== flushBarrier.tmpPath || args[1] !== 'w') return file;
      // The sync is the first step after the rows are captured.
      const sync = file.sync.bind(file);
      file.sync = async () => {
        flushBarrier.onSnapshotCaptured?.();
        const held = flushBarrier.releaseSnapshot;
        flushBarrier.releaseSnapshot = null;
        if (held) await held;
        const failure = flushBarrier.failNextSnapshot;
        flushBarrier.failNextSnapshot = null;
        if (failure) throw failure;
        await sync();
      };
      return file;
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
  });

  afterEach(() => {
    flushBarrier.tmpPath = null;
    flushBarrier.onSnapshotCaptured = null;
    flushBarrier.releaseSnapshot = null;
    flushBarrier.onSnapshotCommitted = null;
    flushBarrier.failNextSnapshot = null;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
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

  it.each([
    ['a replaced record', (store: OxigraphStore, graph: string, subject: string, quads: Quad[]) =>
      store.replaceSubject(graph, subject, quads)],
    ['a group of assets', (store: OxigraphStore, graph: string, subject: string, quads: Quad[]) =>
      store.replaceAssetGroup([{ graphUri: 'http://ex.org/data', graphQuads: [], metaGraphUri: graph, metadataSubject: subject, metadataQuads: quads }])],
  ] as const)('saves %s with neither flush() nor close()', async (_name, replace) => {
    const path = join(dir, 'store.nq');
    const [alice] = SAMPLE;
    const namesOnDisk = async () => {
      const copy = new OxigraphStore(path, { readOnly: true });
      try {
        const result = await copy.query(`SELECT ?name WHERE { GRAPH <${alice.graph}> { <${alice.subject}> ?p ?name } }`);
        return result.type === 'bindings' ? result.bindings.map((row) => row.name) : [];
      } finally { await copy.close(); }
    };
    const store = new OxigraphStore(path);
    try {
      await store.insert(SAMPLE);
      await store.flush();
      expect(await namesOnDisk()).toEqual(['"Alice"']);

      await replace(store, alice.graph, alice.subject, [{ ...alice, object: '"Alice B."' }]);
      await vi.waitFor(async () => expect(await namesOnDisk()).toEqual(['"Alice B."']), { timeout: 2_000 });
    } finally { await store.close(); }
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

    // The mocked file sync occurs after the first N-Quads snapshot is
    // captured. Hold it there, then add a sentinel that cannot be in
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

  it.each(['flush', 'close'] as const)('%s retries a failed background save and preserves the final-save result', async barrier => {
    for (const failFinal of [false, true]) {
      const path = join(dir, `${barrier}-${failFinal}.nq`);
      const first = new OxigraphStore(path, { flushDelayMs: 10 });
      await first.flush(); // A known empty durable baseline.
      let captured!: () => void;
      const capture = new Promise<void>(resolve => { captured = resolve; });
      let rejectBackground!: (error: Error) => void;
      const held = new Promise<void>((_resolve, reject) => { rejectBackground = reject; });
      let attempts = 0;
      flushBarrier.tmpPath = `${path}.tmp`;
      flushBarrier.onSnapshotCaptured = () => { attempts += 1; captured(); };
      flushBarrier.releaseSnapshot = held;
      try {
        await first.insert(SAMPLE);
        await capture;
        await first.insert([{ subject: 'urn:after-capture', predicate: 'urn:value', object: '"sentinel"', graph: 'urn:graph' }]);
        const pending = first[barrier]();
        const checked = failFinal ? expect(pending).rejects.toThrow('final EIO') : expect(pending).resolves.toBeUndefined();
        if (failFinal) flushBarrier.failNextSnapshot = new Error('final EIO');
        rejectBackground(new Error('background EIO'));
        await checked;
        expect(attempts).toBe(2);
        // Read before cleanup gets a chance to save: the explicit barrier owns durability.
        const reopened = new OxigraphStore(path, { readOnly: true });
        try {
          expect(await reopened.countQuads()).toBe(failFinal ? 0 : SAMPLE.length + 1);
          expect(await reopened.query('ASK { GRAPH <urn:graph> { <urn:after-capture> <urn:value> "sentinel" } }'))
            .toEqual({ type: 'boolean', value: !failFinal });
        } finally { await reopened.close(); }
      } finally {
        rejectBackground(new Error('test cleanup'));
        flushBarrier.tmpPath = null; flushBarrier.failNextSnapshot = null;
        await first.close();
      }
    }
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

  it('automatically saves writes made after an in-flight capture without another mutation', async () => {
    const path = join(dir, 'overlap.nq');
    let captured!: () => void;
    const capture = new Promise<void>(resolve => { captured = resolve; });
    let release!: () => void;
    flushBarrier.tmpPath = `${path}.tmp`;
    flushBarrier.onSnapshotCaptured = captured;
    flushBarrier.releaseSnapshot = new Promise<void>(resolve => { release = resolve; });
    let saves = 0;
    flushBarrier.onSnapshotCommitted = () => { saves += 1; flushBarrier.tmpPath = `${path}.tmp`; };
    const store = new OxigraphStore(path, { flushDelayMs: 10 });
    try {
      await store.insert([SAMPLE[0]!]);
      await capture;
      await store.insert([SAMPLE[1]!]);
      // Let the old scheduler's second timer fire while the first save is still in flight.
      await new Promise(resolve => setTimeout(resolve, 50));
      release();
      // Both saves sync to disk, which takes seconds on a busy runner.
      await vi.waitFor(() => expect(saves, 'saves that reached the file').toBe(2), { timeout: 20_000 });
      const copy = new OxigraphStore(path, { readOnly: true });
      try { expect(await copy.countQuads()).toBe(2); } finally { await copy.close(); }
    } finally { release(); await store.close(); }
  }, 30_000);

  describe('a save with nothing new', () => {
    // Every save renames a new file over the old one.
    const fileOf = (path: string) => statSync(path, { bigint: true }).ino;

    it('leaves the file alone, however the last save was started', async () => {
      const path = join(dir, 'store.nq');
      const store = new OxigraphStore(path, { flushDelayMs: 10 });
      await store.insert(SAMPLE);
      await store.flush();
      const first = fileOf(path);
      await store.flush();
      expect(fileOf(path)).toBe(first);

      await store.insert([{ ...SAMPLE[0]!, object: '"in the background"' }]);
      await vi.waitFor(() => expect(readFileSync(path, 'utf8')).toContain('in the background'), { timeout: 20_000 });
      const second = fileOf(path);
      await store.flush();
      await store.close();
      expect(fileOf(path)).toBe(second);

      const reopened = new OxigraphStore(path);
      expect(await reopened.countQuads()).toBe(3);
      await reopened.close();
      expect(fileOf(path)).toBe(second);
    });

    it.each([
      ['removed', (path: string) => rmSync(path)],
      ['emptied', (path: string) => truncateSync(path)],
      ['cut off', (path: string) => truncateSync(path, 60)],
      ['replaced by a file of the same length', (path: string) => {
        writeFileSync(`${path}.other`, readFileSync(path, 'utf8').replace('Alice', 'Carol'));
        renameSync(`${path}.other`, path);
      }],
    ])('writes the file again when somebody else has %s it', async (_what, change) => {
      const path = join(dir, 'store.nq');
      const names = () => new OxigraphStore(path, { readOnly: true })
        .query('SELECT ?name WHERE { GRAPH <http://ex.org/g1> { ?s <http://schema.org/name> ?name } } ORDER BY ?name');
      const everything = { type: 'bindings', bindings: [{ name: '"Alice"' }, { name: '"Bob"' }] };
      const store = new OxigraphStore(path);
      await store.insert(SAMPLE);
      await store.flush();
      change(path);
      await store.flush();
      expect(await names()).toEqual(everything);
      await store.close();

      // Also when the store was only opened, and had never saved itself.
      const reopened = new OxigraphStore(path);
      change(path);
      await reopened.close();
      expect(await names()).toEqual(everything);
    });

    it('still saves what a write changed before it failed', async () => {
      const path = join(dir, 'store.nq');
      const store = new OxigraphStore(path, { flushDelayMs: 60_000 });
      await store.insert(SAMPLE);
      await store.flush();
      const engine = (store as unknown as { store: { delete(quad: unknown): void } }).store;
      const remove = engine.delete.bind(engine);
      vi.spyOn(engine, 'delete').mockImplementationOnce(remove).mockImplementationOnce(() => { throw new Error('second delete failed'); });
      await expect(store.delete(SAMPLE)).rejects.toThrow('second delete failed');
      await store.close();
      const reopened = new OxigraphStore(path, { readOnly: true });
      expect(await reopened.countQuads()).toBe(1);
    });

    it('saves again after a failed save, without another write', async () => {
      const path = join(dir, 'store.nq');
      const store = new OxigraphStore(path, { flushDelayMs: 60_000 });
      await store.insert(SAMPLE.slice(0, 1));
      await store.flush();
      await store.insert(SAMPLE.slice(1));
      flushBarrier.tmpPath = `${path}.tmp`;
      flushBarrier.onSnapshotCaptured = null;
      flushBarrier.failNextSnapshot = new Error('no space');
      await expect(store.flush()).rejects.toThrow('no space');
      await store.flush();
      const reopened = new OxigraphStore(path, { readOnly: true });
      expect(await reopened.countQuads()).toBe(SAMPLE.length);
      await store.close();
    });
  });
});
