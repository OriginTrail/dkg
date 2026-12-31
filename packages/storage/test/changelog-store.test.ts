/**
 * OT-RFC-59 write-side (ChangelogStore) tests.
 *
 * The load-bearing properties, and why each matters:
 *  - Upsert markers ride the SAME inner.insert() call as the data → one backend
 *    transaction → the fatal "committed data invisible to the log" case is
 *    impossible. Proven structurally (SpyStore counts insert calls) so it holds
 *    for EVERY adapter: a single insert() is one txn on Oxigraph (in-memory
 *    apply + whole-snapshot flush), Blazegraph (one N-Quads POST) and sparql-http
 *    (one INSERT DATA) alike.
 *  - seq is monotonic AND contiguous even under concurrent writes → commit order
 *    equals seq order, so a cursor can never skip a change (the multi-writer
 *    reordering hole). Enforced by the in-process write mutex.
 *  - seq reseeds from the durable high-water mark on restart → no reuse/rollback.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OxigraphStore } from '../src/adapters/oxigraph.js';
import { BlazegraphStore } from '../src/adapters/blazegraph.js';
import { SparqlHttpStore } from '../src/adapters/sparql-http.js';
import {
  ChangelogStore, CHANGELOG_GRAPH, CHANGELOG_LOOKUP_BATCH, asChangelogReader, type ChangelogEraGuard,
} from '../src/changelog-store.js';
import { createTripleStore } from '../src/triple-store.js';
import type { Quad, QueryOptions, QueryResult, TripleStore, UpdateOptions } from '../src/triple-store.js';
import { StorePriorityScheduler } from '../src/store-priority-scheduler.js';
import { StoreOperationTimeoutError } from '../src/store-operation-timeout.js';
import type {
  Rfc64AuthorCommitCasInputV1,
  Rfc64AuthorCommitCasSemanticInputV1,
  Rfc64AuthorCommitCasResultV1,
} from '../src/rfc64-author-commit-cas.js';

const G1 = 'http://ex.org/g1';
const G2 = 'http://ex.org/g2';
const G3 = 'http://ex.org/g3';

function q(subject: string, graph: string, object = '"x"'): Quad {
  return { subject, predicate: 'http://ex.org/p', object, graph };
}

function rfc64AuthorCommitInput(): Rfc64AuthorCommitCasSemanticInputV1 {
  const stateGraph = 'urn:test:changelog:rfc64:state';
  const transition = (role: string) => ({
    graphUri: stateGraph,
    subject: `urn:test:changelog:rfc64:${role}`,
    predicate: 'urn:test:changelog:rfc64:value',
    expectedObject: null,
    expectedQuads: null,
    quads: [q(`urn:test:changelog:rfc64:${role}`, stateGraph, `"${role}"`)],
  });
  return {
    sharedProjectionGraph: 'did:dkg:context-graph:changelog-rfc64/_shared_memory',
    sharedProjectionQuads: [q(
      'urn:test:changelog:rfc64:projection',
      'did:dkg:context-graph:changelog-rfc64/_shared_memory',
    )],
    authorSealGraph: 'urn:test:changelog:rfc64:seals',
    authorSealSubject: 'urn:test:changelog:rfc64:seal',
    authorSealQuads: [q(
      'urn:test:changelog:rfc64:seal',
      'urn:test:changelog:rfc64:seals',
      '"seal"',
    )],
    currentHead: {
      graphUri: 'urn:test:changelog:rfc64:heads',
      subject: 'urn:test:changelog:rfc64:author',
      predicate: 'urn:test:changelog:rfc64:current-head',
      expectedObject: null,
      expectedQuads: null,
      quads: [{
        subject: 'urn:test:changelog:rfc64:author',
        predicate: 'urn:test:changelog:rfc64:current-head',
        object: 'urn:test:changelog:rfc64:catalog:new',
        graph: 'urn:test:changelog:rfc64:heads',
      }],
    },
    subgraphMutationGeneration: transition('subgraph-generation'),
    contextGraphMutationGeneration: transition('context-graph-generation'),
    appliedSet: transition('applied-set'),
  };
}

/** Delegating TripleStore that records insert() call shapes and can inject failures. */
class SpyStore implements TripleStore {
  readonly insertCalls: Quad[][] = [];
  readonly queryCalls: string[] = [];
  failNextInsert = false;
  constructor(private readonly inner: TripleStore) {}
  async insert(quads: Quad[], options?: QueryOptions): Promise<void> {
    this.insertCalls.push(quads.map((x) => ({ ...x })));
    if (this.failNextInsert) {
      this.failNextInsert = false;
      throw new Error('injected insert failure');
    }
    return this.inner.insert(quads, options);
  }
  delete(quads: Quad[], options?: QueryOptions) { return this.inner.delete(quads, options); }
  deleteByPattern(pattern: Partial<Quad>, options?: QueryOptions) { return this.inner.deleteByPattern(pattern, options); }
  deleteBySubjectPrefix(g: string, p: string, options?: QueryOptions) { return this.inner.deleteBySubjectPrefix(g, p, options); }
  query(sparql: string, options?: QueryOptions): Promise<QueryResult> {
    this.queryCalls.push(sparql);
    return this.inner.query(sparql, options);
  }
  hasGraph(g: string, options?: QueryOptions) { return this.inner.hasGraph(g, options); }
  createGraph(g: string) { return this.inner.createGraph(g); }
  dropGraph(g: string, options?: QueryOptions) { return this.inner.dropGraph(g, options); }
  listGraphs(options?: QueryOptions) { return this.inner.listGraphs(options); }
  update(sparql: string, options?: UpdateOptions) { return this.inner.update!(sparql, options); }
  countQuads(g?: string, options?: QueryOptions) { return this.inner.countQuads(g, options); }
  close() { return this.inner.close(); }
}

class Rfc64CapableSpyStore extends SpyStore {
  rfc64AuthorCommitCalls = 0;

  async rfc64AuthorCommitCasV1(): Promise<Rfc64AuthorCommitCasResultV1> {
    this.rfc64AuthorCommitCalls += 1;
    return 'committed';
  }
}

class NotStartedTimeoutAtomicReplaceStore extends SpyStore {
  async replaceGraph(): Promise<void> {
    throw this.notStarted('replaceGraph');
  }

  async replaceGraphAndSubject(): Promise<void> {
    throw this.notStarted('replaceGraphAndSubject');
  }

  async replaceSubject(): Promise<void> {
    throw this.notStarted('replaceSubject');
  }

  private notStarted(operation: string): StoreOperationTimeoutError {
    return new StoreOperationTimeoutError({
      backend: 'managed-test-store',
      operation,
      outcome: 'not_started',
    });
  }
}

describe('ChangelogStore — pre-execution atomic replace rejection', () => {
  for (const adapter of [
    {
      name: 'BlazegraphStore',
      create: (scheduler: StorePriorityScheduler): TripleStore => new BlazegraphStore(
        'http://blazegraph.test/sparql',
        { scheduler, timeout: 1_000 },
      ),
    },
    {
      name: 'SparqlHttpStore',
      create: (scheduler: StorePriorityScheduler): TripleStore => new SparqlHttpStore({
        queryEndpoint: 'http://sparql.test/query',
        updateEndpoint: 'http://sparql.test/update',
        consistencyProfile: 'atomic-update',
        scheduler,
        timeout: 1_000,
      }),
    },
  ]) {
    it(`does not request reconciliation for a real ${adapter.name} admission rejection`, async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(
        new Error('adapter closure must not dispatch'),
      );
      const scheduler = new StorePriorityScheduler({
        maxConcurrent: 1,
        ackReservedSlots: 0,
        healthReservedSlots: 0,
        backgroundReservedSlots: 0,
        queueLimits: 1,
        queueWaitTimeoutMs: 10,
      });
      const inner = adapter.create(scheduler);
      const log = new ChangelogStore(inner);
      let releaseBlocker!: () => void;
      let blocker: Promise<void> | undefined;

      try {
        blocker = scheduler.run('normal', 'test.atomic-replace-blocker', async () => {
          await new Promise<void>((resolve) => { releaseBlocker = resolve; });
        });
        await Promise.resolve();

        for (const [storeOperation, work] of [
          ['replaceGraph', () => log.replaceGraph(G1, [q('http://ex.org/a', G1)])],
          ['replaceGraphAndSubject', () => log.replaceGraphAndSubject(
            G1,
            [q('http://ex.org/a', G1)],
            G2,
            'http://ex.org/meta',
            [q('http://ex.org/meta', G2)],
          )],
          ['replaceSubject', () => log.replaceSubject(
            G1,
            'http://ex.org/a',
            [q('http://ex.org/a', G1)],
          )],
        ] as const) {
          await expect(work()).rejects.toMatchObject({
            code: 'STORE_SCHEDULER_BUSY',
            outcome: 'not_started',
            storeOperation,
          });
        }

        expect(log.needsReconcile).toBe(false);
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        releaseBlocker?.();
        if (blocker) await blocker;
        await inner.close();
        fetchSpy.mockRestore();
      }
    });
  }

  it('uses the shared not-started outcome for managed-store refusals', async () => {
    const base = new OxigraphStore();
    const log = new ChangelogStore(new NotStartedTimeoutAtomicReplaceStore(base));

    await expect(log.replaceGraph(G1, [q('http://ex.org/a', G1)]))
      .rejects.toMatchObject({ outcome: 'not_started', storeOperation: 'replaceGraph' });
    await expect(log.replaceGraphAndSubject(
      G1,
      [q('http://ex.org/a', G1)],
      G2,
      'http://ex.org/meta',
      [q('http://ex.org/meta', G2)],
    )).rejects.toMatchObject({
      outcome: 'not_started',
      storeOperation: 'replaceGraphAndSubject',
    });
    await expect(log.replaceSubject(G1, 'http://ex.org/a', [q('http://ex.org/a', G1)]))
      .rejects.toMatchObject({ outcome: 'not_started', storeOperation: 'replaceSubject' });

    expect(log.needsReconcile).toBe(false);
    await base.close();
  });
});

describe('ChangelogStore — upsert marker atomicity', () => {
  it('appends the marker in the SAME inner.insert() call as the data (one transaction)', async () => {
    const base = new OxigraphStore();
    const spy = new SpyStore(base);
    const log = new ChangelogStore(spy);

    // Seed first so the one-time era-mint insert isn't counted; we are asserting
    // that a DATA write fuses its marker into a single call, not the seed path.
    await log.changelogHead();
    spy.insertCalls.length = 0;
    await log.insert([q('http://ex.org/s1', G1)]);

    // Exactly one inner insert() — data + marker together, never two calls.
    expect(spy.insertCalls).toHaveLength(1);
    const call = spy.insertCalls[0];
    const dataQuads = call.filter((x) => x.graph === G1);
    const markerQuads = call.filter((x) => x.graph === CHANGELOG_GRAPH);
    expect(dataQuads).toHaveLength(1);
    expect(markerQuads.length).toBeGreaterThanOrEqual(1);
    await base.close();
  });

  it('a failed insert does NOT advance seq (gapless): the next write reuses it', async () => {
    const base = new OxigraphStore();
    const spy = new SpyStore(base);
    const log = new ChangelogStore(spy);

    spy.failNextInsert = true;
    await expect(log.insert([q('http://ex.org/s1', G1)])).rejects.toThrow(/injected/);

    // Recover: the next successful write must be seq 1, not seq 2.
    await log.insert([q('http://ex.org/s2', G1)]);
    const changes = await log.readChanges(0, 100);
    expect(changes.map((c) => c.seq)).toEqual([1]);
    await base.close();
  });
});

describe('ChangelogStore — sequence semantics', () => {
  let base: OxigraphStore;
  let log: ChangelogStore;
  beforeEach(() => { base = new OxigraphStore(); log = new ChangelogStore(base); });
  afterEach(async () => { await base.close(); });

  it('assigns monotonic contiguous seqs across successive writes', async () => {
    await log.insert([q('http://ex.org/a', G1)]);
    await log.insert([q('http://ex.org/b', G2)]);
    const changes = await log.readChanges(0, 100);
    expect(changes).toEqual([
      { seq: 1, graph: G1, op: 'upsert' },
      { seq: 2, graph: G2, op: 'upsert' },
    ]);
  });

  it('allocates one contiguous seq per distinct graph within a single insert', async () => {
    await log.insert([q('http://ex.org/a', G1), q('http://ex.org/b', G2), q('http://ex.org/c', G1)]);
    const changes = await log.readChanges(0, 100);
    expect(changes.map((c) => c.seq)).toEqual([1, 2]);
    expect(new Set(changes.map((c) => c.graph))).toEqual(new Set([G1, G2]));
  });

  it('readChanges honours sinceSeq and limit and returns ascending order', async () => {
    for (const g of [G1, G2, G3]) await log.insert([q(`http://ex.org/${g}`, g)]);
    const tail = await log.readChanges(1, 100);
    expect(tail.map((c) => c.seq)).toEqual([2, 3]);
    const capped = await log.readChanges(0, 2);
    expect(capped.map((c) => c.seq)).toEqual([1, 2]);
    expect(await log.headSeq()).toBe(3);
  });

  it('serializes concurrent writes into contiguous non-overlapping seqs (single-writer)', async () => {
    const graphs = Array.from({ length: 12 }, (_, i) => `http://ex.org/c${i}`);
    // Fire all writes concurrently — the mutex must still yield 1..12 with no
    // gaps, no duplicates, one marker per graph (commit order === seq order).
    await Promise.all(graphs.map((g) => log.insert([q(`${g}/s`, g)])));
    const changes = await log.readChanges(0, 100);
    expect(changes.map((c) => c.seq).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 12 }, (_, i) => i + 1),
    );
    expect(new Set(changes.map((c) => c.graph)).size).toBe(12);
  });
});

describe('ChangelogStore — page reads are direct entry lookups (O(delta), never a log scan)', () => {
  let base: OxigraphStore;
  let spy: SpyStore;
  let log: ChangelogStore;
  beforeEach(() => { base = new OxigraphStore(); spy = new SpyStore(base); log = new ChangelogStore(spy); });
  afterEach(async () => { await base.close(); });

  const changelogReads = () => spy.queryCalls.filter((sparql) => sparql.includes(CHANGELOG_GRAPH));

  it('serves a page by looking up the window\'s entry IRIs instead of scanning the whole log', async () => {
    for (const g of [G1, G2, G3]) await log.insert([q(`http://ex.org/${g}`, g)]);
    spy.queryCalls.length = 0;
    const page = await log.readChanges(1, 100);
    expect(page).toEqual([
      { seq: 2, graph: G2, op: 'upsert' },
      { seq: 3, graph: G3, op: 'upsert' },
    ]);
    const reads = changelogReads();
    expect(reads).toHaveLength(2);
    expect(reads[0]).toContain('VALUES ?e');
    expect(reads[0]).toContain('<urn:dkg:changelog:e:2>');
    expect(reads[0]).toContain('<urn:dkg:changelog:e:3>');
    expect(reads[0]).not.toContain('<urn:dkg:changelog:e:1>');
    expect(reads[0]).not.toContain('<urn:dkg:changelog:e:4>');
    // The window reached this writer's head: one entry probe past it confirms
    // that no other writer appended above.
    expect(reads[1]).toContain('<urn:dkg:changelog:e:4>');
    expect(reads[1]).not.toContain('<urn:dkg:changelog:e:5>');
    expect(reads.some((sparql) => sparql.includes('FILTER('))).toBe(false);
  });

  it('a caught-up (or ahead) cursor costs one entry probe past the head, never a log scan', async () => {
    await log.insert([q('http://ex.org/a', G1)]);
    spy.queryCalls.length = 0;
    expect(await log.readChanges(1, 100)).toEqual([]);
    expect(await log.readChanges(50, 100)).toEqual([]);
    const reads = changelogReads();
    expect(reads).toHaveLength(2);
    expect(reads[0]).toContain('<urn:dkg:changelog:e:2>');
    expect(reads[0]).not.toContain('<urn:dkg:changelog:e:3>');
    expect(reads[1]).toContain('<urn:dkg:changelog:e:51>');
    expect(reads[1]).not.toContain('<urn:dkg:changelog:e:52>');
    expect(reads.some((sparql) => sparql.includes('FILTER('))).toBe(false);
  });

  it('caps the window at the head and at the limit', async () => {
    for (const g of [G1, G2, G3]) await log.insert([q(`http://ex.org/${g}`, g)]);
    spy.queryCalls.length = 0;
    expect((await log.readChanges(0, 2)).map((c) => c.seq)).toEqual([1, 2]);
    expect(changelogReads()[0]).not.toContain('<urn:dkg:changelog:e:3>');
    expect((await log.readChanges(2, 100)).map((c) => c.seq)).toEqual([3]);
  });

  it('spans several lookup batches for a page wider than one batch', async () => {
    const graphs = Array.from({ length: CHANGELOG_LOOKUP_BATCH * 2 + 3 }, (_, i) => `http://ex.org/w${i}`);
    // One insert ⇒ one transaction ⇒ contiguous seqs 1..N in graph order.
    await log.insert(graphs.map((g) => q(`${g}/s`, g)));
    spy.queryCalls.length = 0;
    const page = await log.readChanges(0, graphs.length);
    expect(page.map((c) => c.seq)).toEqual(graphs.map((_, i) => i + 1));
    expect(page.map((c) => c.graph)).toEqual(graphs);
    expect(changelogReads().filter((sparql) => sparql.includes('VALUES ?e'))).toHaveLength(3);
    expect(changelogReads().some((sparql) => sparql.includes('FILTER('))).toBe(false);
  });

  it('a hole in the log (marker removed out-of-band) widens the window instead of running the range scan, never a short page', async () => {
    const graphs = [G1, G2, G3, 'http://ex.org/g4', 'http://ex.org/g5'];
    for (const g of graphs) await log.insert([q(`${g}/s`, g)]);
    // Remove seq 3's marker behind the decorator's back (a reconcile-owed shape).
    await base.deleteByPattern({ subject: 'urn:dkg:changelog:e:3', graph: CHANGELOG_GRAPH });
    spy.queryCalls.length = 0;
    // Three distinct seqs were asked for: the hole at 3 is covered by widening to 4.
    expect((await log.readChanges(0, 3)).map((c) => c.seq)).toEqual([1, 2, 4]);
    expect((await log.readChanges(2, 100)).map((c) => c.seq)).toEqual([4, 5]);
    expect((await log.readChanges(0, 100)).map((c) => c.seq)).toEqual([1, 2, 4, 5]);
    expect((await log.readChanges(3, 100)).map((c) => c.seq)).toEqual([4, 5]);
    const reads = changelogReads();
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((sparql) => sparql.includes('VALUES ?e'))).toBe(true);
    expect(reads.some((sparql) => sparql.includes('FILTER('))).toBe(false);
  });

  it('a seq carried by two markers (writer overlap across a release swap) stays on the lookup path', async () => {
    for (const g of [G1, G2, G3]) await log.insert([q(`${g}/s`, g)]);
    // A second writer process seeded at head=2 appended its own seq 3 for another graph.
    await base.insert([
      { subject: 'urn:dkg:changelog:e:3', predicate: 'urn:dkg:changelog#seq', object: '"3"^^<http://www.w3.org/2001/XMLSchema#integer>', graph: CHANGELOG_GRAPH },
      { subject: 'urn:dkg:changelog:e:3', predicate: 'urn:dkg:changelog#graph', object: 'http://ex.org/twin', graph: CHANGELOG_GRAPH },
      { subject: 'urn:dkg:changelog:e:3', predicate: 'urn:dkg:changelog#op', object: '"upsert"', graph: CHANGELOG_GRAPH },
    ]);
    spy.queryCalls.length = 0;
    const page = await log.readChanges(0, 100);
    expect(page.map((c) => c.seq)).toEqual([1, 2, 3, 3]);
    expect(new Set(page.filter((c) => c.seq === 3).map((c) => c.graph))).toEqual(new Set([G3, 'http://ex.org/twin']));
    expect(changelogReads().some((sparql) => sparql.includes('FILTER('))).toBe(false);
  });

  it('forwards the caller\'s query source to every entry lookup, holes included', async () => {
    const sources: Array<string | undefined> = [];
    const tap = new (class extends SpyStore {
      override query(sparql: string, options?: QueryOptions) {
        sources.push(options?.source);
        return super.query(sparql, options);
      }
    })(base);
    const tapped = new ChangelogStore(tap);
    for (const g of [G1, G2, G3]) await tapped.insert([q(`${g}/s`, g)]);
    await base.deleteByPattern({ subject: 'urn:dkg:changelog:e:2', graph: CHANGELOG_GRAPH });
    sources.length = 0;
    expect((await tapped.readChanges(0, 100, { source: 'sync.responder.readChanges' })).map((c) => c.seq)).toEqual([1, 3]);
    expect(sources.length).toBeGreaterThan(1);
    expect(new Set(sources)).toEqual(new Set(['sync.responder.readChanges']));
  });

  it('serves markers another writer appended above this instance\'s counter', async () => {
    // Two decorators over one store: b seeds its counter while the log is empty,
    // then a (an overlapping worker across a release swap) appends seq 1.
    const a = new ChangelogStore(spy);
    const b = new ChangelogStore(spy);
    await b.changelogHead();
    await a.insert([q('http://ex.org/s', G1)]);
    spy.queryCalls.length = 0;
    expect(await b.readChanges(0, 100)).toEqual([{ seq: 1, graph: G1, op: 'upsert' }]);
    // b adopted the durable head, so the head it reports to peers covers the
    // record it just served.
    expect((await b.changelogHead()).seq).toBe(1);
    expect(changelogReads().some((sparql) => sparql.includes('FILTER('))).toBe(false);
  });

  it('never reports a page as drained while durable markers remain above this instance\'s counter', async () => {
    const a = new ChangelogStore(spy);
    const b = new ChangelogStore(spy);
    for (const g of [G1, G2, G3]) await a.insert([q(`${g}/s`, g)]);
    await b.changelogHead();                                             // b seeds at 3
    await a.insert([q('http://ex.org/g4/s', 'http://ex.org/g4')]);      // seq 4
    await a.insert([q('http://ex.org/g5/s', 'http://ex.org/g5')]);      // seq 5
    expect((await b.readChanges(0, 100)).map((c) => c.seq)).toEqual([1, 2, 3, 4, 5]);
    expect((await b.changelogHead()).seq).toBe(5);
    // b's next marker lands above everything already in the log, and a sees it.
    await b.insert([q('http://ex.org/g6/s', 'http://ex.org/g6')]);
    expect((await b.changelogHead()).seq).toBe(6);
    expect((await a.readChanges(5, 100)).map((c) => c.seq)).toEqual([6]);
    expect((await a.changelogHead()).seq).toBe(6);
  });

  it('a disabled decorator keeps the passthrough range-scan semantics', async () => {
    const on = new ChangelogStore(spy);
    for (const g of [G1, G2]) await on.insert([q(`${g}/s`, g)]);
    const off = new ChangelogStore(spy, { enabled: false });
    await off.insert([q('http://ex.org/a', G3)]);          // writes no marker
    spy.queryCalls.length = 0;
    expect((await off.readChanges(0, 100)).map((c) => c.seq)).toEqual([1, 2]);
    const reads = changelogReads();
    expect(reads).toHaveLength(1);
    expect(reads[0]).toContain('FILTER(?seq > 0)');
    expect(reads[0]).not.toContain('VALUES ?e');
  });
});

describe('ChangelogStore — drop / delete op attribution', () => {
  let base: OxigraphStore;
  let log: ChangelogStore;
  beforeEach(() => { base = new OxigraphStore(); log = new ChangelogStore(base); });
  afterEach(async () => { await base.close(); });

  it('dropGraph emits a drop marker', async () => {
    await log.insert([q('http://ex.org/a', G1)]);
    await log.dropGraph(G1);
    const changes = await log.readChanges(0, 100);
    expect(changes).toEqual([
      { seq: 1, graph: G1, op: 'upsert' },
      { seq: 2, graph: G1, op: 'drop' },
    ]);
  });

  it('a delete that empties a graph emits drop; one that leaves data emits upsert', async () => {
    await log.insert([q('http://ex.org/a', G1), q('http://ex.org/b', G1)]);
    // Remove one of two → graph still exists → upsert.
    await log.delete([q('http://ex.org/a', G1)]);
    // Remove the last → graph gone → drop.
    await log.delete([q('http://ex.org/b', G1)]);
    const ops = (await log.readChanges(0, 100)).map((c) => c.op);
    expect(ops).toEqual(['upsert', 'upsert', 'drop']);
  });
});

describe('ChangelogStore — restart reseed & reserved-graph hiding', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'changelog-')); });
  afterEach(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* */ } });

  it('markers are durable and seq reseeds from the high-water mark after reopen', async () => {
    const path = join(dir, 'store.nq');
    const first = new OxigraphStore(path);
    const log1 = new ChangelogStore(first);
    await log1.insert([q('http://ex.org/a', G1)]);
    await log1.insert([q('http://ex.org/b', G2)]);
    await first.flush();
    await first.close();

    // Reopen: a brand-new ChangelogStore over the hydrated store must continue
    // at seq 3, not restart at 1 (which would collide with durable markers).
    const second = new OxigraphStore(path);
    const log2 = new ChangelogStore(second);
    expect(await log2.headSeq()).toBe(2);
    await log2.insert([q('http://ex.org/c', G3)]);
    const changes = await log2.readChanges(0, 100);
    expect(changes.map((c) => c.seq)).toEqual([1, 2, 3]);
    expect(changes[2]).toEqual({ seq: 3, graph: G3, op: 'upsert' });
    await second.close();
  });

  it('hides the reserved changelog graph from listGraphs', async () => {
    const base = new OxigraphStore();
    const log = new ChangelogStore(base);
    await log.insert([q('http://ex.org/a', G1)]);
    const graphs = await log.listGraphs();
    expect(graphs).toContain(G1);
    expect(graphs).not.toContain(CHANGELOG_GRAPH);
    // hasGraph on the reserved plane reads as invisible upward.
    expect(await log.hasGraph(CHANGELOG_GRAPH)).toBe(false);
    await base.close();
  });

  it('normalizes an unsorted inner catalog while excluding reserved graphs', async () => {
    const base = new OxigraphStore();
    const log = new ChangelogStore(base);
    await log.insert([
      q('http://ex.org/z', G2),
      q('http://ex.org/a', G1),
      q('http://ex.org/duplicate', G1),
    ]);

    const graphs = await log.listGraphsSorted();
    expect(graphs).toEqual([G1, G2]);
    expect(Object.isFrozen(graphs)).toBe(true);
    expect(new Set(graphs).size).toBe(graphs.length);
    expect(graphs).not.toContain(CHANGELOG_GRAPH);
    await base.close();
  });
});

describe('ChangelogStore — opaque update handling', () => {
  it('an update() with touchedGraphs emits markers; without, it flags reconcile', async () => {
    const base = new OxigraphStore();
    const log = new ChangelogStore(base);
    await log.insert([q('http://ex.org/a', G1)]);

    // Hinted update → attributable → marker emitted for G2.
    await base.insert([q('http://ex.org/seed', G2)]); // pre-create so hasGraph is true
    const hasGraph = vi.spyOn(base, 'hasGraph');
    await log.update(
      `INSERT DATA { GRAPH <${G2}> { <http://ex.org/x> <http://ex.org/p> "y" } }`,
      { touchedGraphs: [G2], change: { removals: [], quads: [q('http://ex.org/x', G2)] }, source: 'test.explicit-update' },
    );
    expect(log.needsReconcile).toBe(false);
    // What only an update can use does not reach the reads after it.
    expect(hasGraph).toHaveBeenLastCalledWith(G2, { source: 'test.explicit-update' });
    const g2 = (await log.readChanges(0, 100)).filter((c) => c.graph === G2);
    expect(g2.length).toBeGreaterThanOrEqual(1);

    // Opaque update (no hint) → reconcile owed.
    await log.update(`INSERT DATA { GRAPH <${G3}> { <http://ex.org/z> <http://ex.org/p> "w" } }`);
    expect(log.needsReconcile).toBe(true);
    await base.close();
  });

  it('a SPARQL UPDATE smuggled through query() (even behind a comment) flags reconcile', async () => {
    // Some HTTP backends execute UPDATEs sent to the query endpoint; the changelog
    // cannot observe those, so it must flag reconcile. (Oxigraph's query() rejects
    // updates outright, so this uses an inner whose query() runs them.)
    const base = new OxigraphStore();
    const executed: string[] = [];
    const inner = new (class extends SpyStore {
      async query(sparql: string): Promise<QueryResult> {
        executed.push(sparql);
        return { type: 'bindings', bindings: [] };
      }
    })(base);
    const log = new ChangelogStore(inner);
    expect(log.needsReconcile).toBe(false);
    // Leading comment exercises the canonical prologue-aware classifier.
    await log.query(`# housekeeping\nINSERT DATA { GRAPH <${G1}> { <http://ex.org/s> <http://ex.org/p> "v" } }`);
    expect(log.needsReconcile).toBe(true); // update detected behind the comment
    expect(executed).toHaveLength(1);      // and the inner query ran
    await base.close();
  });
});

describe('ChangelogStore over Blazegraph — single-request atomicity', () => {
  let server: Server;
  let url: string;
  const insertBodies: string[] = [];

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          const ct = String(req.headers['content-type'] ?? '');
          if (ct.includes('application/sparql-query')) {
            // headSeq/seed MAX(?seq) → empty result (log starts at 0).
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ head: { vars: ['m'] }, results: { bindings: [] } }));
            return;
          }
          // n-quads insert (text/x-nquads) — capture the body.
          insertBodies.push(body);
          res.writeHead(200);
          res.end();
        });
      });
      server.listen(0, '127.0.0.1', () => {
        url = `http://127.0.0.1:${(server.address() as { port: number }).port}/sparql`;
        resolve();
      });
    });
  });
  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  });

  it('the data quad and its marker land in ONE n-quads POST', async () => {
    const log = new ChangelogStore(new BlazegraphStore(url));
    await log.changelogHead();   // one-time era-mint POST, not under test here
    insertBodies.length = 0;
    await log.insert([q('http://ex.org/s1', G1)]);

    // Exactly one write request, carrying both the data triple and the marker.
    expect(insertBodies).toHaveLength(1);
    const body = insertBodies[0];
    expect(body).toContain(G1);                 // data graph
    expect(body).toContain(CHANGELOG_GRAPH);    // marker graph, same POST
    expect(body).toContain('urn:dkg:changelog#seq');
  });
});

describe('ChangelogStore — createTripleStore wiring', () => {
  it('is OFF by default (no marker graph appears)', async () => {
    const store = await createTripleStore({ backend: 'oxigraph' });
    await store.insert([q('http://ex.org/a', G1)]);
    const graphs = await store.listGraphs();
    expect(graphs).not.toContain(CHANGELOG_GRAPH);
    await store.close();
  });

  it('wraps when changelog:true, independent of backend gating', async () => {
    const store = await createTripleStore({ backend: 'oxigraph', changelog: true });
    await store.insert([q('http://ex.org/a', G1)]);
    // The reserved graph is written but hidden; markers are queryable via a raw query.
    const res = await store.query(
      `SELECT (COUNT(*) AS ?c) WHERE { GRAPH <${CHANGELOG_GRAPH}> { ?s ?p ?o } }`,
    );
    const count = res.type === 'bindings' ? Number(res.bindings[0].c.match(/\d+/)?.[0] ?? '0') : 0;
    expect(count).toBeGreaterThan(0);
    expect(await store.listGraphs()).not.toContain(CHANGELOG_GRAPH);
    await store.close();
  });
});

describe('ChangelogStore — reserved-graph write protection', () => {
  it('rejects graph-targeted mutations against the reserved changelog plane', async () => {
    const base = new OxigraphStore();
    const spy = new SpyStore(base);
    const log = new ChangelogStore(spy);
    await log.insert([q('http://ex.org/s1', G1)]); // 1 fused insert (data+marker)
    const callsBefore = spy.insertCalls.length;
    // The reserved plane is not writable through the public API — a drop/delete
    // aimed at it would erase or corrupt the log, so it is rejected outright.
    await expect(log.dropGraph(CHANGELOG_GRAPH)).rejects.toThrow(/reserved/i);
    await expect(log.deleteByPattern({ graph: CHANGELOG_GRAPH })).rejects.toThrow(/reserved/i);
    await expect(log.deleteByPatternWithoutCount({ graph: CHANGELOG_GRAPH })).rejects.toThrow(/reserved/i);
    await expect(log.deleteBySubjectPrefix(CHANGELOG_GRAPH, 'x')).rejects.toThrow(/reserved/i);
    expect(spy.insertCalls.length).toBe(callsBefore); // nothing reached the store
    expect(await log.headSeq()).toBe(1); // log intact
    await base.close();
  });

  it('strips forged marker quads from insert() — the high-water mark cannot be jumped', async () => {
    const base = new OxigraphStore();
    const log = new ChangelogStore(base);
    await log.insert([q('http://ex.org/a', G1)]); // seq 1
    // Forge a marker with a huge seq alongside real data in ONE insert.
    await log.insert([
      q('http://ex.org/b', G2),
      {
        subject: 'urn:dkg:changelog:e:999999',
        predicate: 'urn:dkg:changelog#seq',
        object: '"999999"^^<http://www.w3.org/2001/XMLSchema#integer>',
        graph: CHANGELOG_GRAPH,
      },
    ]);
    // The real data landed (G2 → seq 2); the forged marker never reached the store.
    expect(await log.headSeq()).toBe(2);
    const changes = await log.readChanges(0, 100);
    expect(changes.map((c) => c.seq)).toEqual([1, 2]);
    expect(changes.every((c) => c.graph !== CHANGELOG_GRAPH)).toBe(true);
    await base.close();
  });

  it('rejects a no-graph deleteByPattern that targets marker terms (cross-graph log erasure)', async () => {
    const base = new OxigraphStore();
    const log = new ChangelogStore(base);
    await log.insert([q('http://ex.org/a', G1)]); // seq 1
    await expect(log.deleteByPattern({ predicate: 'urn:dkg:changelog#seq' })).rejects.toThrow(/reserved/i);
    await expect(log.deleteByPattern({ subject: 'urn:dkg:changelog:e:1' })).rejects.toThrow(/reserved/i);
    await expect(log.deleteByPatternWithoutCount({ predicate: 'urn:dkg:changelog#seq' })).rejects.toThrow(/reserved/i);
    await expect(log.deleteByPatternWithoutCount({ subject: 'urn:dkg:changelog:e:1' })).rejects.toThrow(/reserved/i);
    expect(await log.headSeq()).toBe(1); // log intact
    await base.close();
  });

  it('rejects a SPARQL update()/query()-UPDATE that references the reserved plane, but allows reads', async () => {
    const base = new OxigraphStore();
    const log = new ChangelogStore(base);
    await expect(
      log.update(`INSERT DATA { GRAPH <${CHANGELOG_GRAPH}> { <urn:x> <urn:p> "9" } }`),
    ).rejects.toThrow(/reserved/i);
    await expect(
      log.query(`INSERT DATA { GRAPH <${CHANGELOG_GRAPH}> { <urn:x> <urn:p> "9" } }`),
    ).rejects.toThrow(/reserved/i);
    // A READ referencing the reserved graph is NOT a mutation → allowed.
    const res = await log.query(
      `SELECT (COUNT(*) AS ?c) WHERE { GRAPH <${CHANGELOG_GRAPH}> { ?s ?p ?o } }`,
    );
    expect(res.type).toBe('bindings');
    await base.close();
  });

  it('rejects every RFC-64 manifest role that targets the reserved changelog plane', async () => {
    const base = new OxigraphStore();
    const inner = new Rfc64CapableSpyStore(base);
    const log = new ChangelogStore(inner);
    await log.insert([q('http://ex.org/seed', G1)]);
    const recordsBefore = await log.readChanges(0, 100);
    const baseInput = rfc64AuthorCommitInput();
    const reservedQuad = (subject: string, object = '"reserved"') =>
      q(subject, CHANGELOG_GRAPH, object);
    const cases: Array<readonly [string, Rfc64AuthorCommitCasInputV1]> = [
      ['projection', {
        ...baseInput,
        sharedProjectionGraph: CHANGELOG_GRAPH,
        sharedProjectionQuads: [reservedQuad('urn:test:changelog:rfc64:projection')],
      }],
      ['author seal', {
        ...baseInput,
        authorSealGraph: CHANGELOG_GRAPH,
        authorSealQuads: [reservedQuad(baseInput.authorSealSubject, '"seal"')],
      }],
      ...([
        'currentHead',
        'subgraphMutationGeneration',
        'contextGraphMutationGeneration',
        'appliedSet',
      ] as const).map((role) => [role, {
        ...baseInput,
        [role]: {
          ...baseInput[role],
          graphUri: CHANGELOG_GRAPH,
          quads: role === 'currentHead'
            ? [{ ...baseInput.currentHead.quads[0]!, graph: CHANGELOG_GRAPH }]
            : [reservedQuad(baseInput[role].subject, `"${role}"`)],
        },
      }] as const),
    ];

    for (const [role, input] of cases) {
      await expect(log.rfc64AuthorCommitCasV1(input), role).rejects.toThrow(/reserved/i);
      expect(inner.rfc64AuthorCommitCalls, role).toBe(0);
      expect(await log.headSeq(), role).toBe(1);
      expect(await log.readChanges(0, 100), role).toEqual(recordsBefore);
    }
    await base.close();
  });
});

describe('ChangelogStore — capability boundary (asChangelogReader)', () => {
  it('recovers the changelog reader from a createTripleStore result without a cast', async () => {
    const store = await createTripleStore({ backend: 'oxigraph', changelog: true });
    const reader = asChangelogReader(store);
    expect(reader).not.toBeNull();
    await store.insert([q('http://ex.org/a', G1)]);
    expect(await reader!.headSeq()).toBe(1);
    expect((await reader!.readChanges(0, 100)).map((c) => c.graph)).toContain(G1);
    await store.close();
  });

  it('returns null when the changelog is not enabled', async () => {
    const store = await createTripleStore({ backend: 'oxigraph' });
    expect(asChangelogReader(store)).toBeNull();
    await store.close();
  });
});

describe('ChangelogStore — delete-path op attribution & reconcile', () => {
  let base: OxigraphStore;
  let log: ChangelogStore;
  beforeEach(() => { base = new OxigraphStore(); log = new ChangelogStore(base); });
  afterEach(async () => { await base.close(); });

  it('deleteBySubjectPrefix emits upsert when data remains, drop when it empties the graph', async () => {
    await log.insert([
      q('http://ex.org/a/1', G1), q('http://ex.org/a/2', G1), q('http://ex.org/b/1', G1),
    ]);
    // Remove the a/* subjects → b/1 remains → graph still there → upsert.
    expect(await log.deleteBySubjectPrefix(G1, 'http://ex.org/a/')).toBeGreaterThan(0);
    // Remove the last subject → graph empty → drop.
    expect(await log.deleteBySubjectPrefix(G1, 'http://ex.org/b/')).toBeGreaterThan(0);
    expect((await log.readChanges(0, 100)).map((c) => c.op)).toEqual(['upsert', 'upsert', 'drop']);
  });

  it('deleteByPattern with NO graph hint flags reconcile when it removes quads', async () => {
    await log.insert([q('http://ex.org/s1', G1)]);
    expect(log.needsReconcile).toBe(false);
    const removed = await log.deleteByPattern({ predicate: 'http://ex.org/p' }); // no graph
    expect(removed).toBeGreaterThan(0);
    // Cannot attribute which graphs shrank/emptied → reconcile owed.
    expect(log.needsReconcile).toBe(true);
  });

  it('deleteByPattern WITH a graph hint emits a marker: upsert when data remains, drop when it empties', async () => {
    await log.insert([q('http://ex.org/a', G1), q('http://ex.org/b', G1)]); // seq 1
    // Remove one subject → G1 still has data → upsert.
    expect(await log.deleteByPattern({ subject: 'http://ex.org/a', graph: G1 })).toBeGreaterThan(0);
    // Remove the last subject → G1 empty → drop.
    expect(await log.deleteByPattern({ subject: 'http://ex.org/b', graph: G1 })).toBeGreaterThan(0);
    expect((await log.readChanges(0, 100)).map((c) => c.op)).toEqual(['upsert', 'upsert', 'drop']);
    expect(log.needsReconcile).toBe(false); // graph-hinted path is fully attributed
  });

  it('no-count deleteByPattern emits a conservative marker and preserves drop attribution', async () => {
    await log.insert([q('http://ex.org/a', G1), q('http://ex.org/b', G1)]);

    await log.deleteByPatternWithoutCount({ subject: 'http://ex.org/a', graph: G1 });
    await log.deleteByPatternWithoutCount({ subject: 'http://ex.org/b', graph: G1 });

    expect((await log.readChanges(0, 100)).map((c) => c.op)).toEqual([
      'upsert',
      'upsert',
      'drop',
    ]);
    expect(log.needsReconcile).toBe(false);
  });

  it('no-count graph-less delete flags reconcile without requiring a count', async () => {
    await log.insert([q('http://ex.org/s1', G1)]);

    await log.deleteByPatternWithoutCount({ predicate: 'http://ex.org/p' });

    expect(log.needsReconcile).toBe(true);
  });
});

describe('ChangelogStore — reserved-graph hiding (prefix) & post-mutation failure', () => {
  it('hides the reserved changelog graph from listGraphsByPrefix (even a matching prefix)', async () => {
    const base = new OxigraphStore();
    const log = new ChangelogStore(base);
    await log.insert([q('http://ex.org/s1', G1)]);
    // 'urn:' and the exact IRI both match CHANGELOG_GRAPH in the inner store, but
    // the decorator must filter it out of prefix enumeration too.
    expect(await log.listGraphsByPrefix('urn:')).not.toContain(CHANGELOG_GRAPH);
    expect(await log.listGraphsByPrefix('urn:dkg:changelog')).not.toContain(CHANGELOG_GRAPH);
    await base.close();
  });

  it('flags reconcile when a post-mutation (drop) marker write fails after the mutation committed', async () => {
    const base = new OxigraphStore();
    const spy = new SpyStore(base);
    const log = new ChangelogStore(spy);
    await log.insert([q('http://ex.org/s1', G1)]); // seq 1 (fused, succeeds)
    spy.failNextInsert = true;                     // the drop's marker insert will throw
    await expect(log.dropGraph(G1)).rejects.toThrow(/injected/);
    // The graph is durably dropped but its marker was lost → gap recorded.
    expect(log.needsReconcile).toBe(true);
    await base.close();
  });
});

/** Inner store whose insert() can be held mid-flight to prove close()/flush() drain. */
class GatedStore implements TripleStore {
  readonly insertCalls: Quad[][] = [];
  flushed = false;
  closed = false;
  private gate: Promise<void> | null = null;
  private release: (() => void) | null = null;
  constructor(private readonly inner: TripleStore) {}
  block() { this.gate = new Promise<void>((r) => { this.release = r; }); }
  unblock() { this.release?.(); this.gate = null; this.release = null; }
  async insert(quads: Quad[], options?: QueryOptions): Promise<void> {
    if (this.gate) await this.gate;
    this.insertCalls.push(quads.map((x) => ({ ...x })));
    return this.inner.insert(quads, options);
  }
  delete(quads: Quad[], options?: QueryOptions) { return this.inner.delete(quads, options); }
  deleteByPattern(p: Partial<Quad>, options?: QueryOptions) { return this.inner.deleteByPattern(p, options); }
  deleteBySubjectPrefix(g: string, p: string, options?: QueryOptions) { return this.inner.deleteBySubjectPrefix(g, p, options); }
  query(sparql: string, options?: QueryOptions): Promise<QueryResult> { return this.inner.query(sparql, options); }
  hasGraph(g: string, options?: QueryOptions) { return this.inner.hasGraph(g, options); }
  createGraph(g: string) { return this.inner.createGraph(g); }
  dropGraph(g: string, options?: QueryOptions) { return this.inner.dropGraph(g, options); }
  listGraphs(options?: QueryOptions) { return this.inner.listGraphs(options); }
  update(sparql: string, options?: UpdateOptions) { return this.inner.update!(sparql, options); }
  countQuads(g?: string, options?: QueryOptions) { return this.inner.countQuads(g, options); }
  async flush(options?: QueryOptions) { this.flushed = true; return this.inner.flush?.(options); }
  async close() { this.closed = true; return this.inner.close(); }
}

const tick = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms));

describe('ChangelogStore — lifecycle drains the write queue', () => {
  it('close() does not resolve until a queued insert has appended data + marker', async () => {
    const base = new OxigraphStore();
    const gated = new GatedStore(base);
    const log = new ChangelogStore(gated);

    gated.block();
    const insertP = log.insert([q('http://ex.org/s1', G1)]); // enqueued, hangs in inner.insert
    let closed = false;
    const closeP = log.close().then(() => { closed = true; });

    await tick();
    expect(closed, 'close() must not resolve while a write is queued').toBe(false);
    expect(gated.closed, 'inner store must not be closed before the queue drains').toBe(false);

    gated.unblock();
    await Promise.all([insertP, closeP]);

    expect(closed).toBe(true);
    expect(gated.closed).toBe(true);
    // The drained insert carried BOTH the data and its marker (one txn).
    const fused = gated.insertCalls.at(-1)!;
    expect(fused.some((x) => x.graph === G1)).toBe(true);
    expect(fused.some((x) => x.graph === CHANGELOG_GRAPH)).toBe(true);
  });

  it('rejects new writes once close() has started, but still drains the in-flight one', async () => {
    const base = new OxigraphStore();
    const gated = new GatedStore(base);
    const log = new ChangelogStore(gated);

    gated.block();
    const inFlight = log.insert([q('http://ex.org/a', G1)]);
    const closeP = log.close();
    await tick();
    // A write attempted after the gate is shut is refused, not silently queued.
    await expect(log.insert([q('http://ex.org/b', G2)])).rejects.toThrow(/closing/i);

    gated.unblock();
    await Promise.all([inFlight, closeP]);
    // Only the in-flight insert drained; the rejected one never reached the store.
    expect(gated.insertCalls.some((c) => c.some((x) => x.graph === G1))).toBe(true);
    expect(gated.insertCalls.some((c) => c.some((x) => x.graph === G2))).toBe(false);
  });

  it('flush() persists queued mutations before returning (and does NOT shut the gate)', async () => {
    const base = new OxigraphStore();
    const gated = new GatedStore(base);
    const log = new ChangelogStore(gated);

    gated.block();
    const insertP = log.insert([q('http://ex.org/s1', G1)]);
    let flushed = false;
    const flushP = log.flush().then(() => { flushed = true; });

    await tick();
    expect(flushed, 'flush() must wait for the queued write').toBe(false);

    gated.unblock();
    await Promise.all([insertP, flushP]);
    expect(flushed).toBe(true);
    expect(gated.flushed).toBe(true);
    // flush() did not latch closing: further writes still succeed.
    await log.insert([q('http://ex.org/s2', G2)]);
    expect((await log.readChanges(0, 100)).map((c) => c.graph)).toEqual([G1, G2]);
    await base.close();
  });
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe('ChangelogStore — era foundation & reader capability', () => {
  it('mints a stable era on first changelogHead() and returns the live seq', async () => {
    const base = new OxigraphStore();
    const log = new ChangelogStore(base);
    const h1 = await log.changelogHead();
    expect(h1.era).toMatch(UUID_RE);
    expect(h1.seq).toBe(0);
    await log.insert([q('http://ex.org/a', G1)]);
    await log.insert([q('http://ex.org/b', G2)]);
    const h2 = await log.changelogHead();
    expect(h2.era).toBe(h1.era); // era is immutable while the log lives
    expect(h2.seq).toBe(2);
    await base.close();
  });

  it('serves the seeded live head from memory while headSeq remains a durable diagnostic', async () => {
    const base = new OxigraphStore();
    const spy = new SpyStore(base);
    const log = new ChangelogStore(spy);

    expect((await log.changelogHead()).seq).toBe(0);
    const durableHeadQueries = () => spy.queryCalls.filter((query) => query.includes('MAX(?seq)')).length;
    expect(durableHeadQueries()).toBe(1); // one-time restart seed

    await log.insert([q('http://ex.org/a', G1)]);
    await log.insert([q('http://ex.org/b', G2)]);
    expect((await log.changelogHead()).seq).toBe(2);
    expect((await log.changelogHead({ source: 'sync.head', priority: 'ack' })).seq).toBe(2);
    expect(durableHeadQueries()).toBe(1); // no per-request SPARQL aggregation

    expect(await log.headSeq()).toBe(2);
    expect(durableHeadQueries()).toBe(2); // explicit diagnostic still reads storage
    await base.close();
  });

  it('preserves cancellation on the query-free seeded head path', async () => {
    const base = new OxigraphStore();
    const spy = new SpyStore(base);
    const log = new ChangelogStore(spy);

    await log.changelogHead();
    const durableHeadQueries = () => spy.queryCalls.filter((query) => query.includes('MAX(?seq)')).length;
    expect(durableHeadQueries()).toBe(1);

    const controller = new AbortController();
    const reason = new Error('changelog head cancelled');
    controller.abort(reason);

    await expect(log.changelogHead({ signal: controller.signal })).rejects.toBe(reason);
    expect(durableHeadQueries()).toBe(1); // cancellation must not restore the per-request aggregate
    await base.close();
  });

  it('reads the existing era rather than re-minting (a fresh store over the same log)', async () => {
    const base = new OxigraphStore();
    const minted = (await new ChangelogStore(base).changelogHead()).era;
    // A second ChangelogStore (e.g. a daemon restart) over the SAME underlying
    // store must recover the SAME era — re-minting would falsely signal a wipe
    // to peers and force needless full resyncs.
    const reread = (await new ChangelogStore(base).changelogHead()).era;
    expect(reread).toBe(minted);
    await base.close();
  });

  it('era + seq are durable across a persistent-store reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'changelog-era-'));
    try {
      const path = join(dir, 'store.nq');
      const first = new OxigraphStore(path);
      const log1 = new ChangelogStore(first);
      const era = (await log1.changelogHead()).era;
      await log1.insert([q('http://ex.org/a', G1)]);
      await first.flush();
      await first.close();

      const second = new OxigraphStore(path);
      const head = await new ChangelogStore(second).changelogHead();
      expect(head.era).toBe(era);
      expect(head.seq).toBe(1);
      await second.close();
    } finally {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
    }
  });

  it('asChangelogReader narrows a ChangelogStore and rejects a plain store', async () => {
    const base = new OxigraphStore();
    const log = new ChangelogStore(base);
    const reader = asChangelogReader(log);
    expect(reader).not.toBeNull();
    expect(await reader!.readChanges(0, 10)).toEqual([]);
    // A plain (non-changelog) store is not a reader → capability probe is false.
    expect(asChangelogReader(base)).toBeNull();
    expect(asChangelogReader(null)).toBeNull();
    await base.close();
  });

  it('era-restore guard: a seq rollback under the same era rotates the era (P0)', async () => {
    class MemGuard implements ChangelogEraGuard {
      state: { era: string; highSeq: number } | null;
      constructor(initial: { era: string; highSeq: number } | null = null) { this.state = initial; }
      async load() { return this.state; }
      async save(era: string, highSeq: number) { this.state = { era, highSeq }; }
    }

    // A store that reached seq 5 under era E1.
    const base = new OxigraphStore();
    const era1 = (await new ChangelogStore(base).changelogHead()).era;
    for (let i = 0; i < 5; i++) await new ChangelogStore(base).insert([q(`http://ex.org/s${i}`, `${G1}${i}`)]);

    // Simulate a restore: the durable guard says this era once reached seq 10,
    // but the (restored) store is only at seq 5 → rollback under the same era.
    const guard = new MemGuard({ era: era1, highSeq: 10 });
    const head = await new ChangelogStore(base, { eraGuard: guard }).changelogHead();
    expect(head.seq).toBe(5);
    expect(head.era).not.toBe(era1);              // era rotated → peers full-resync
    expect(guard.state).toEqual({ era: head.era, highSeq: 5 });
    await base.close();
  });

  it('era-restore guard: normal restart (no rollback) keeps the era and advances the high-water', async () => {
    class MemGuard implements ChangelogEraGuard {
      state: { era: string; highSeq: number } | null = null;
      async load() { return this.state; }
      async save(era: string, highSeq: number) { this.state = { era, highSeq }; }
    }
    const base = new OxigraphStore();
    const guard = new MemGuard();
    const log1 = new ChangelogStore(base, { eraGuard: guard });
    const era1 = (await log1.changelogHead()).era;
    await log1.insert([q('http://ex.org/a', G1)]);
    await log1.insert([q('http://ex.org/b', G2)]);
    expect(guard.state).toEqual({ era: era1, highSeq: 2 }); // high-water tracked per write

    // Fresh store (restart) over the same base + same guard: seq(2) == highSeq(2) ⇒ no rotation.
    const head = await new ChangelogStore(base, { eraGuard: guard }).changelogHead();
    expect(head.era).toBe(era1);
    expect(head.seq).toBe(2);
    await base.close();
  });

  it('era-restore guard: a wipe (era absent) mints a fresh era and resets the guard, not a rollback', async () => {
    class MemGuard implements ChangelogEraGuard {
      state: { era: string; highSeq: number } | null;
      constructor(initial: { era: string; highSeq: number } | null) { this.state = initial; }
      async load() { return this.state; }
      async save(era: string, highSeq: number) { this.state = { era, highSeq }; }
    }
    // Guard remembers a prior era at high seq, but the store was wiped (no era/markers).
    const base = new OxigraphStore();
    const guard = new MemGuard({ era: 'old-era-uuid', highSeq: 99 });
    const head = await new ChangelogStore(base, { eraGuard: guard }).changelogHead();
    expect(head.seq).toBe(0);
    expect(head.era).not.toBe('old-era-uuid');    // fresh era, not a rotation of the old one
    expect(guard.state).toEqual({ era: head.era, highSeq: 0 });
    await base.close();
  });

  it('asChangelogReader unwraps a forwarder that exposes .innerStore (the daemon store wrapper)', async () => {
    const base = new OxigraphStore();
    const log = new ChangelogStore(base);
    // Mimic createListContextGraphsCacheInvalidatingStore: a wrapper that exposes
    // .innerStore but does NOT forward the changelog API.
    const wrapper = { innerStore: log, insert: () => {}, listGraphs: () => Promise.resolve([]) };
    const reader = asChangelogReader(wrapper);
    expect(reader).not.toBeNull();
    expect(await reader!.changelogHead()).toMatchObject({ seq: 0 });
    // A wrapper whose inner chain has no ChangelogStore stays null.
    expect(asChangelogReader({ innerStore: { innerStore: base } })).toBeNull();
    await base.close();
  });
});
