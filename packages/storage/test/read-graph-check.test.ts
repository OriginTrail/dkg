import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BlazegraphStore } from '../src/adapters/blazegraph.js';
import { nonEmptyNamedGraphEnumerationPattern } from '../src/adapters/graph-enumeration-query.js';
import { OxigraphStore } from '../src/adapters/oxigraph.js';
import { GraphSetIndexStore } from '../src/graph-set-index-store.js';
import { checkReadGraph, memberGraphListingQuery, readGraphCheckCounting } from '../src/read-graph/check.js';
import { ReadGraphCheckSchedule, startReadGraphChecks } from '../src/read-graph/check-schedule.js';
import { withReadGraphBackgroundSlot } from '../src/read-graph/rebuild.js';
import { missingReadGraphMethods } from '../src/read-graph/adapter-contract.js';
import { parseReadGraphIri } from '@origintrail-official/dkg-core';
import { readGraphMembership } from '../src/read-graph/membership.js';
import {
  readGraphEarlierHeldCount, readGraphFirstHolderCountQuery, readGraphHeldTripleCount,
  readGraphMissingTripleAsk, readGraphSizeQuery,
} from '../src/read-graph/statements.js';
import { readGraphStateCompareAndSet } from '../src/read-graph/state.js';
import { markReadGraphDirtyUnderLock } from '../src/read-graph/dirty-mark.js';
import { readUnstoredReadGraphMarks, useReadGraphMarkJournal } from '../src/read-graph/mark-journal.js';
import { readGraphRegistryRecordUpdate } from '../src/read-graph/registry-record.js';
import { startReadGraphs } from '../src/read-graph/startup.js';
import { wrapReadGraphLayer } from '../src/read-graph/read-graph-store.js';
import { guardReadGraphPartition } from '../src/read-graph-partition-store.js';
import { readStoredReadGraphRow } from '../src/read-graph/stored-state.js';
import type { QueryOptions, QueryResult } from '../src/triple-store.js';
import { captureMetrics, readGraphCheckConformance } from './helpers/read-graph-check-conformance.js';
import { AGENT, layerFixture, layeredStore, q, readyRow } from './helpers/read-graph-layer-conformance.js';
import { PlanningOxigraphStore } from './helpers/read-graph-planning-store.js';

readGraphCheckConformance('oxigraph');
readGraphCheckConformance('oxigraph', { counting: true });

/**
 * An adapter that runs `before` ahead of each query whose text `matches`,
 * and can answer `listGraphs` from a list it cached earlier.
 */
class HookedStore extends PlanningOxigraphStore {
  beforeQuery?: (sparql: string) => Promise<void>;
  cachedGraphs: string[] | undefined;

  override async query(sparql: string, options?: QueryOptions): Promise<QueryResult> {
    if (this.beforeQuery) await this.beforeQuery(sparql);
    return super.query(sparql, options);
  }

  override async listGraphs(options?: QueryOptions): Promise<string[]> {
    return this.cachedGraphs ? [...this.cachedGraphs] : super.listGraphs(options);
  }
}

let sequence = 0;
async function hooked() {
  const adapter = new HookedStore();
  const fixture = layerFixture(`check-unit-${sequence += 1}`);
  const { layer, store } = await layeredStore(adapter, { backend: 'oxigraph' }, fixture);
  return { adapter, fixture, layer, store };
}

type CheckEvent = { kind: 'listing' | 'size' } | { kind: 'probe' | 'count'; graph: string };

function observeFullCheck(
  { adapter, fixture, layer }: Awaited<ReturnType<typeof hooked>>,
  readGraph: string,
  extra: string[] = [],
) {
  const key = parseReadGraphIri(readGraph);
  if (!key) throw new Error('Expected a read graph');
  const membership = readGraphMembership(key, fixture.registry, layer.runtime.workingMemoryIdentity);
  const target = { readGraph, membership };
  const events = new Map<string, CheckEvent>();
  events.set(readGraphSizeQuery(readGraph), { kind: 'size' });
  events.set(memberGraphListingQuery(adapter, fixture.root), { kind: 'listing' });
  for (const graph of [...fixture.graphs, ...extra]) {
    events.set(readGraphMissingTripleAsk(readGraph, graph), { kind: 'probe', graph });
    events.set(readGraphHeldTripleCount(readGraph, graph), { kind: 'probe', graph });
    events.set(readGraphFirstHolderCountQuery(target, graph), { kind: 'count', graph });
    events.set(readGraphEarlierHeldCount(target, graph), { kind: 'count', graph });
  }
  return {
    before(handle: (event: CheckEvent) => Promise<void>) {
      adapter.beforeQuery = async (sparql) => {
        const event = events.get(sparql);
        if (event) await handle(event);
      };
    },
    decode: (sparql: string) => events.get(sparql),
  };
}

// The scheduler and sample tests span multiple read graphs.
const isSizeQuery = (sparql: string) => sparql.startsWith('SELECT (COUNT(*) AS ?n) WHERE { GRAPH <');
const isMissingProbe = (sparql: string) => sparql.startsWith('ASK {') && sparql.includes('FILTER NOT EXISTS { GRAPH <');

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('read-graph checks under concurrent writes', () => {
  it('bounds read-graph sampling by rows without sorting, deduplicating or skipping a graph prefix', async () => {
    const { adapter, fixture, store } = await hooked();
    const { wholeVm } = fixture.readGraphs;
    const query = vi.spyOn(adapter, 'query');
    try {
      expect((await checkReadGraph(store, wholeVm, 'sampled', { sampleGraphs: 0, sampleSubjects: 2 })).outcome).toBe('consistent');
      const samples = query.mock.calls.filter(([text]) => text.startsWith('SELECT ?s WHERE'));
      expect(samples).toHaveLength(1);
      expect(samples[0]![0]).toBe(`SELECT ?s WHERE { GRAPH <${wholeVm}> { ?s ?p ?o } } LIMIT 2`);
      expect(samples[0]![1]).toMatchObject({ priority: 'background', source: 'storage.readGraphCheck' });
    } finally { await adapter.close(); }
  });

  it('journals the newer stored generation after losing a dirty-mark compare-and-set, so restart marks it dirty', async () => {
    const { adapter, fixture, layer } = await hooked();
    const { wholeVm } = fixture.readGraphs;
    const dataDir = mkdtempSync(join(tmpdir(), 'read-graph-lost-cas-'));
    try {
      useReadGraphMarkJournal(layer.runtime, dataDir);
      await adapter.update!(readGraphRegistryRecordUpdate(fixture.registry));
      await adapter.update!(readGraphStateCompareAndSet(undefined, readyRow(wholeVm, 3)));
      const mark = await layer.runtime.locks.withLocks([wholeVm], () =>
        markReadGraphDirtyUnderLock(layer.runtime, adapter, readyRow(wholeVm), {}));
      expect(mark).toMatchObject({ stored: false, error: expect.any(Error) });
      expect(layer.runtime.mirror.get(wholeVm)).toMatchObject({ state: 'dirty', generation: 2 });
      expect((await readStoredReadGraphRow(adapter, wholeVm)).row).toMatchObject({ state: 'ready', generation: 3 });
      expect(readUnstoredReadGraphMarks(dataDir)).toEqual(new Map([[wholeVm, new Set([3])]]));
      // With a matching registry record, only the journal prevents ready@3 from surviving startup.
      // This planning adapter implements only its declared write methods, as in the builder startup fixture.
      for (const method of missingReadGraphMethods(adapter, adapter.readGraphCapabilities)) {
        Object.defineProperty(adapter, method, { value: undefined, configurable: true });
      }
      const restarted = guardReadGraphPartition(wrapReadGraphLayer(adapter, { backend: 'oxigraph' }));
      expect(await startReadGraphs(restarted, { dataDir, maintains: () => true })).toEqual({ marked: 1, maintained: 1 });
      expect((await readStoredReadGraphRow(adapter, wholeVm)).row).toMatchObject({ state: 'dirty', generation: 4 });
      expect(readUnstoredReadGraphMarks(dataDir)).toEqual(new Map());
    } finally {
      await adapter.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('retries an unstored dirty mark from the stored row even when the mirror already says dirty', async () => {
    const { adapter, fixture, layer } = await hooked();
    const { wholeVm } = fixture.readGraphs;
    try {
      await adapter.update!(readGraphStateCompareAndSet(undefined, readyRow(wholeVm)));
      const failure = new Error('store unavailable');
      vi.spyOn(adapter, 'update').mockRejectedValueOnce(failure);
      const mark = () => layer.runtime.locks.withLocks([wholeVm], () => markReadGraphDirtyUnderLock(
        layer.runtime, adapter, layer.runtime.mirror.get(wholeVm)!, {}, 'stored',
      ));
      expect(await mark()).toEqual({ stored: false, error: failure });
      expect(layer.runtime.mirror.get(wholeVm)).toMatchObject({ state: 'dirty', generation: 2 });
      expect(await mark()).toEqual({ stored: true });
      expect((await readStoredReadGraphRow(adapter, wholeVm)).row).toMatchObject({ state: 'dirty', generation: 2 });
    } finally { await adapter.close(); }
  });

  it('lists member graphs in the form the adapter lists its graphs with, so the store narrows the list', () => {
    const root = 'did:dkg:context-graph:listing';
    const under = `FILTER(?g = <${root}> || STRSTARTS(STR(?g), "${root}/"))`;
    expect(memberGraphListingQuery(new PlanningOxigraphStore(), root)).toBe(`SELECT ?g WHERE { ${nonEmptyNamedGraphEnumerationPattern('g')} ${under} }`);
    const blazegraph = new BlazegraphStore('http://fixture.invalid/sparql');
    expect(memberGraphListingQuery(blazegraph, root)).toBe(`SELECT ?g WITH { SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s ?p ?o } } } AS %names WHERE { INCLUDE %names . ${under} }`);
    // Through a decorator, as below the read-graph layer.
    expect(memberGraphListingQuery({ innerStore: blazegraph } as unknown as OxigraphStore, root)).toBe(memberGraphListingQuery(blazegraph, root));
  });

  it('lists member graphs from the store itself, past a graph list an adapter cached', async () => {
    const { adapter, fixture, store } = await hooked();
    const { wholeVm } = fixture.readGraphs;
    // The adapter keeps answering listGraphs from before the write, as a cached list would.
    adapter.cachedGraphs = await adapter.listGraphs();
    // A maintained write: the new member and the read graph change together.
    await store.insert([q('urn:s:late', '"late"', `${fixture.root}/_verifiable_memory/${AGENT}/9`)]);
    expect(await checkReadGraph(store, wholeVm, 'full')).toEqual({ readGraph: wholeVm, mode: 'full', outcome: 'consistent' });
    await adapter.close();
  });

  it('leaves a read graph alone when a newer generation is published while a full check runs', async () => {
    const setup = await hooked();
    const { adapter, fixture, layer, store } = setup;
    const observer = observeFullCheck(setup, fixture.readGraphs.wholeVm);
    const { wholeVm } = fixture.readGraphs;
    let probes = 0;
    observer.before(async (event) => {
      if (event.kind !== 'probe') return;
      // During the first probe a rebuild publishes generation 3 under the lock, holding a triple no member holds.
      if (++probes !== 1) return;
      await layer.runtime.locks.withLocks([wholeVm], async () => {
        layer.runtime.mirror.set(readyRow(wholeVm, 3));
        await adapter.insert([q('urn:s:stray', '"stray"', wholeVm)]);
      });
    });
    const alerts: string[] = [];
    expect(await checkReadGraph(store, wholeVm, 'full', { alert: (message) => alerts.push(message) }))
      .toEqual({ readGraph: wholeVm, mode: 'full', outcome: 'skipped' });
    expect(probes).toBeGreaterThan(0);
    expect(layer.runtime.mirror.get(wholeVm)).toMatchObject({ state: 'ready', generation: 3 });
    expect(alerts).toEqual([]);
    // The check that starts at generation 3 finds the triple.
    expect(await checkReadGraph(store, wholeVm, 'full', { alert: (message) => alerts.push(message) }))
      .toEqual({ readGraph: wholeVm, mode: 'full', outcome: 'mismatch', direction: 'unheld' });
    await adapter.close();
  });

  it('probes late members for missing triples before any count can be interrupted', async () => {
    const setup = await hooked();
    const { adapter, fixture, layer, store } = setup;
    const late = `${fixture.root}/_verifiable_memory/${AGENT}/9`;
    const observer = observeFullCheck(setup, fixture.readGraphs.wholeVm, [late]);
    const { wholeVm } = fixture.readGraphs;
    let listings = 0;
    let counts = 0;
    try {
      observer.before(async (event) => {
        if (event.kind === 'listing' && ++listings === 2) {
          // Equal-sized corruption below every decorator, discovered by the second listing.
          await adapter.delete([q('urn:s:1', '"v1"', fixture.graphs[1]!)]);
          await adapter.insert([q('urn:s:new', '"new"', late)]);
        }
        if (event.kind === 'count') {
          counts++;
          await layer.runtime.locks.withLocks([wholeVm], async () => undefined);
        }
      });
      expect(await checkReadGraph(store, wholeVm, 'full')).toMatchObject({ outcome: 'mismatch', direction: 'missing' });
      expect(listings).toBe(2);
      expect(counts).toBe(0);
      expect(layer.runtime.mirror.get(wholeVm)).toMatchObject({ state: 'dirty', generation: 2 });
    } finally { await adapter.close(); }
  });

  it('finds equal-sized corruption beside a member graph that a warm catalog does not know', async () => {
    const { adapter, fixture, layer, store } = await hooked();
    const { wholeVm } = fixture.readGraphs;
    await adapter.update!(readGraphStateCompareAndSet(undefined, readyRow(wholeVm)));
    const indexed = new GraphSetIndexStore(store);
    // Warm the catalog, then change the store below every decorator.
    await indexed.listGraphsByPrefix(`${fixture.root}/`);
    const newMember = `${fixture.root}/_verifiable_memory/${AGENT}/9`;
    // The read graph keeps a triple no member holds any more, and lacks one of a new member: its size is unchanged.
    await adapter.delete([q('urn:s:1', '"v1"', fixture.graphs[1]!)]);
    await adapter.insert([q('urn:s:new', '"new"', newMember)]);
    expect(await indexed.listGraphsByPrefix(`${fixture.root}/`)).not.toContain(newMember);
    expect(await checkReadGraph(indexed, wholeVm, 'full')).toEqual({ readGraph: wholeVm, mode: 'full', outcome: 'mismatch', direction: 'missing' });
    expect(layer.runtime.mirror.get(wholeVm)).toMatchObject({ state: 'dirty', generation: 2 });
    await adapter.close();
  });

  it.each([false, true])('retries exactly the overlapped probes before continuing to the next member (counting %s)', async (counting) => {
    const setup = await hooked();
    const { adapter, fixture, layer, store } = setup;
    const observer = observeFullCheck(setup, fixture.readGraphs.wholeVm);
    const { wholeVm } = fixture.readGraphs;
    const probes: string[] = [];
    try {
      observer.before(async (event) => {
        if (event.kind !== 'probe') return;
        probes.push(event.graph);
        if (probes.length === 2 || probes.length === 4) {
          await store.insert([q(`urn:s:live:${probes.length}`, '"new"', fixture.graphs[1]!)]);
        }
      });
      const result = await checkReadGraph(store, wholeVm, 'full', { counting, attempts: 2, chunkGraphs: 64 });
      const [a, b, c, d] = fixture.graphs;
      expect(probes.slice(0, 6)).toEqual([a, b, b, c, c, d]);
      expect(result.outcome).toBe('consistent');
      expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('ready');
    } finally { await adapter.close(); }
  });

  it('honors cancellation after the mark lock is requested but before it commits', async () => {
    const { adapter, fixture, layer, store } = await hooked();
    const { wholeVm } = fixture.readGraphs;
    const locks = layer.runtime.locks;
    const take = locks.withLocks.bind(locks);
    const controller = new AbortController();
    const reason = new Error('cancelled at mark');
    const alert = vi.fn();
    try {
      await adapter.delete([q('urn:s:0', '"v0"', wholeVm)]);
      vi.spyOn(locks, 'withLocks').mockImplementationOnce((graphs, work) =>
        take(graphs, async () => {
          controller.abort(reason);
          return work();
        }));
      await expect(checkReadGraph(store, wholeVm, 'full', { signal: controller.signal, alert }))
        .rejects.toBe(reason);
      expect(alert).not.toHaveBeenCalled();
      expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('ready');
    } finally { await adapter.close(); }
  });

  it('marks a confirmed mismatch before a writer queued behind the checker', async () => {
    const { adapter, fixture, layer, store } = await hooked();
    const { wholeVm } = fixture.readGraphs;
    const locks = layer.runtime.locks;
    const take = locks.withLocks.bind(locks);
    let queued: Promise<void> | undefined;
    const states: string[] = [];
    try {
      await adapter.delete([q('urn:s:0', '"v0"', wholeVm)]);
      vi.spyOn(locks, 'withLocks').mockImplementationOnce((graphs, work) => {
        const mark = take(graphs, work);
        queued = take([wholeVm], async () => { states.push(layer.runtime.mirror.get(wholeVm)!.state); });
        return mark;
      });
      const result = await checkReadGraph(store, wholeVm, 'full', { attempts: 1 });
      await queued;
      expect(result).toMatchObject({ outcome: 'mismatch', direction: 'missing' });
      expect(states).toEqual(['dirty']);
    } finally { await queued; await adapter.close(); }
  });

  it('waits for a holder and its queued successor without spending the only attempt', async () => {
    const setup = await hooked();
    const { adapter, fixture, layer, store } = setup;
    const { wholeVm } = fixture.readGraphs;
    const { locks } = layer.runtime;
    const first = deferred(), second = deferred(), listed = deferred(), entered = deferred();
    const held = locks.withLocks([wholeVm], () => first.promise);
    const queued = locks.withLocks([wholeVm], async () => { entered.resolve(); await second.promise; });
    const probe = vi.fn();
    observeFullCheck(setup, wholeVm).before(async (event) => {
      if (event.kind === 'listing') listed.resolve();
      if (event.kind === 'probe') probe();
    });
    const check = checkReadGraph(store, wholeVm, 'full', { attempts: 1 });
    try {
      await Promise.race([listed.promise, check.then(() => { throw new Error('check ended before listing'); })]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(probe).not.toHaveBeenCalled();
      first.resolve();
      await entered.promise;
      expect(probe).not.toHaveBeenCalled();
      second.resolve();
      expect((await check).outcome).toBe('consistent');
      expect(probe).toHaveBeenCalled();
    } finally {
      first.resolve(); second.resolve();
      await Promise.allSettled([held, queued, check]);
      await adapter.close();
    }
  });

  it.each([1, 2])('rejects a stale mismatch if a repair wins the lock (%i attempts)', async (attempts) => {
    const { adapter, fixture, layer, store } = await hooked();
    const { wholeVm } = fixture.readGraphs;
    const triple = q('urn:s:0', '"v0"', wholeVm);
    const locks = layer.runtime.locks;
    const take = locks.withLocks.bind(locks);
    const alert = vi.fn();
    try {
      await adapter.delete([triple]);
      // Another request wins between the optimistic verdict and the dirty mark.
      const race = vi.spyOn(locks, 'withLocks').mockImplementationOnce(async (graphs, work) => {
        await take([wholeVm], () => adapter.insert([triple]));
        return take(graphs, work);
      });
      const result = await checkReadGraph(store, wholeVm, 'full', { attempts, alert });
      expect(race).toHaveBeenCalled();
      expect(result.outcome).toBe(attempts === 1 ? 'interrupted' : 'consistent');
      expect(alert).not.toHaveBeenCalled();
      expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('ready');
    } finally { await adapter.close(); }
  });

  it.each([false, true])('detects an equal-size change to a previously probed member during a later count (counting %s)', async (counting) => {
    const setup = await hooked();
    const { adapter, fixture, layer, store } = setup;
    const observer = observeFullCheck(setup, fixture.readGraphs.wholeVm);
    const { wholeVm } = fixture.readGraphs;
    let counts = 0;
    try {
      observer.before(async (event) => {
        if (event.kind !== 'count' || ++counts !== 2) return;
        await layer.runtime.locks.withLocks([wholeVm], async () => {
          await adapter.delete([q('urn:s:0', '"v0"', fixture.root)]);
          await adapter.insert([q('urn:s:0', '"changed"', fixture.root)]);
        });
      });
      expect(await checkReadGraph(store, wholeVm, 'full', { counting, attempts: 2 }))
        .toMatchObject({ outcome: 'mismatch', direction: 'missing' });
      expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('dirty');
    } finally { await adapter.close(); }
  });

  it('detects an equal-size change to a previously probed member during a later probe', async () => {
    const setup = await hooked();
    const { adapter, fixture, layer, store } = setup;
    const observer = observeFullCheck(setup, fixture.readGraphs.wholeVm);
    const { wholeVm } = fixture.readGraphs;
    let probes = 0;
    try {
      observer.before(async (event) => {
        if (event.kind !== 'probe' || ++probes !== 2) return;
        await layer.runtime.locks.withLocks([wholeVm], async () => {
          await adapter.delete([q('urn:s:0', '"v0"', fixture.root)]);
          await adapter.insert([q('urn:s:0', '"changed"', fixture.root)]);
        });
      });
      expect(await checkReadGraph(store, wholeVm, 'full', { chunkGraphs: 1 }))
        .toMatchObject({ outcome: 'mismatch', direction: 'missing' });
      expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('dirty');
    } finally { await adapter.close(); }
  });

  it('probes a new member only after repeating the invalidated enumeration', async () => {
    const setup = await hooked();
    const { adapter, fixture, store } = setup;
    const late = `${fixture.root}/_verifiable_memory/${AGENT}/9`;
    const observer = observeFullCheck(setup, fixture.readGraphs.wholeVm, [late]);
    let listings = 0;
    const lateProbes: number[] = [];
    try {
      observer.before(async (event) => {
        if (event.kind === 'listing' && ++listings === 2) {
          await store.insert([q('urn:s:new', '"new"', late)]);
        }
        if (event.kind === 'probe' && event.graph === late) lateProbes.push(listings);
      });
      expect((await checkReadGraph(store, fixture.readGraphs.wholeVm, 'full')).outcome).toBe('consistent');
      expect(lateProbes).toEqual([3]);
    } finally { await adapter.close(); }
  });

  it('stops issuing counts once a completed lock request has invalidated the enumeration', async () => {
    const setup = await hooked();
    const { adapter, fixture, layer, store } = setup;
    const observer = observeFullCheck(setup, fixture.readGraphs.wholeVm);
    const { wholeVm } = fixture.readGraphs;
    let listings = 0;
    let counts = 0;
    try {
      observer.before(async (event) => {
        if (event.kind === 'size' || event.kind === 'count') counts++;
        if (event.kind === 'listing' && ++listings > 1) {
          await layer.runtime.locks.withLocks([wholeVm], async () => undefined);
        }
      });
      const result = await checkReadGraph(store, wholeVm, 'full', { attempts: 2 });
      expect(result.outcome).toBe('interrupted');
      expect(listings).toBe(3);
      expect(counts).toBe(0);
      expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('ready');
    } finally { await adapter.close(); }
  });

  it.each([false, true])('discards a partial sum on overlap and only sizes the read graph on the clean retry (counting %s)', async (counting) => {
    const setup = await hooked();
    const { adapter, fixture, store } = setup;
    const observer = observeFullCheck(setup, fixture.readGraphs.wholeVm);
    const { wholeVm } = fixture.readGraphs;
    const counts: string[] = [];
    let sizeReads = 0;
    try {
      observer.before(async (event) => {
        if (event.kind === 'size') sizeReads++;
        if (event.kind !== 'count') return;
        counts.push(event.graph);
        if (counts.length === 2) {
          expect(counts[0]).toBe(fixture.root);
          await store.insert([q('urn:s:during', '"changed"', fixture.root)]);
        }
      });
      expect((await checkReadGraph(store, wholeVm, 'full', { counting, attempts: 2 })).outcome).toBe('consistent');
      expect(counts[2]).toBe(counts[0]);
      expect(counts[3]).toBe(counts[1]);
      expect(sizeReads).toBe(1);
    } finally { await adapter.close(); }
  });

  it.each([false, true])('stops each invalidated count before its next query and exhausts the retry budget (counting %s)', async (counting) => {
    const setup = await hooked();
    const { adapter, fixture, layer, store } = setup;
    const observer = observeFullCheck(setup, fixture.readGraphs.wholeVm);
    const { wholeVm } = fixture.readGraphs;
    let attempts = 0;
    let counts = 0;
    try {
      observer.before(async (event) => {
        if (event.kind === 'listing') attempts++;
        if (event.kind === 'size') throw new Error('stale size query');
        if (event.kind !== 'count') return;
        if (++counts !== attempts - 1) throw new Error('stale count query');
        await store.insert([q(`urn:s:write:${counts}`, '"value"', fixture.graphs[1]!)]);
      });
      expect((await checkReadGraph(store, wholeVm, 'full', { counting, attempts: 2 })).outcome).toBe('interrupted');
      expect(attempts).toBe(3);
      expect(counts).toBe(2);
      expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('ready');
    } finally { await adapter.close(); }
  });

  it('propagates an overlapping count timeout without marking a mismatch', async () => {
    const setup = await hooked();
    const { adapter, fixture, layer, store } = setup;
    const observer = observeFullCheck(setup, fixture.readGraphs.wholeVm);
    const { wholeVm } = fixture.readGraphs;
    const timeout = new Error('count timed out');
    try {
      observer.before(async (event) => {
        if (event.kind !== 'count') return;
        await layer.runtime.locks.withLocks([wholeVm], async () => undefined);
        throw timeout;
      });
      await expect(checkReadGraph(store, wholeVm, 'full')).rejects.toBe(timeout);
      expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('ready');
    } finally { await adapter.close(); }
  });

  it('preserves cancellation when a lock request also invalidates the probe', async () => {
    const setup = await hooked();
    const { adapter, fixture, layer, store } = setup;
    const observer = observeFullCheck(setup, fixture.readGraphs.wholeVm);
    const { wholeVm } = fixture.readGraphs;
    const controller = new AbortController();
    const reason = new Error('check cancelled');
    try {
      const query = adapter.query.bind(adapter);
      vi.spyOn(adapter, 'query').mockImplementation(async (sparql, options) => {
        const result = await query(sparql, options);
        if (observer.decode(sparql)?.kind === 'probe') {
          await layer.runtime.locks.withLocks([wholeVm], async () => controller.abort(reason));
        }
        return result;
      });
      await expect(checkReadGraph(store, wholeVm, 'full', { attempts: 1, signal: controller.signal }))
        .rejects.toBe(reason);
      expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('ready');
    } finally { await adapter.close(); }
  });

  it('runs the count again when a write lands while it runs, so the write is no mismatch', async () => {
    const setup = await hooked();
    const { adapter, fixture, store } = setup;
    const observer = observeFullCheck(setup, fixture.readGraphs.wholeVm);
    const { wholeVm } = fixture.readGraphs;
    let writes = 0;
    observer.before(async (event) => {
      if (event.kind !== 'size') return;
      // A maintained write between counting the members and counting the read graph.
      if (writes++ === 0) await store.insert([q('urn:s:late', '"late"', fixture.graphs[1]!)]);
    });
    expect(await checkReadGraph(store, wholeVm, 'full')).toEqual({ readGraph: wholeVm, mode: 'full', outcome: 'consistent' });
    expect(writes).toBe(2);
    await adapter.close();
  });

  it('stops as interrupted when writes keep overlapping its chunks, and marks nothing', async () => {
    const setup = await hooked();
    const { adapter, fixture, layer, store } = setup;
    const observer = observeFullCheck(setup, fixture.readGraphs.wholeVm);
    const { wholeVm } = fixture.readGraphs;
    observer.before(async (event) => {
      if (event.kind !== 'probe') return;
      await layer.runtime.locks.withLocks([wholeVm], async () => undefined);
    });
    const { value, recorded } = await captureMetrics(() => checkReadGraph(store, wholeVm, 'full', { attempts: 2 }));
    expect(value.outcome).toBe('interrupted');
    expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('ready');
    expect(recorded.find((entry) => entry.metric === 'dkg.store.read_graph_checks_total')?.attributes)
      .toEqual({ mode: 'full', outcome: 'interrupted', layer: 'vm' });
    await adapter.close();
  });

  it('holds the lock of the read graph for a sampled check, so a write waits for it', async () => {
    const { adapter, fixture, store } = await hooked();
    const { wholeSwm } = fixture.readGraphs;
    let write: Promise<void> | undefined;
    let written = false;
    const seen: boolean[] = [];
    adapter.beforeQuery = async (sparql) => {
      if (!isMissingProbe(sparql)) return;
      // Give the write every chance to run before the next probe.
      seen.push(written);
      write ??= store.insert([q('urn:s:waits', '"waits"', fixture.graphs[6]!)]).then(() => { written = true; });
      // Give the write every chance to run before the next probe.
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    expect((await checkReadGraph(store, wholeSwm, 'sampled')).outcome).toBe('consistent');
    // Both member graphs were probed, and the write had not landed at either probe.
    expect(seen).toEqual([false, false]);
    await write;
    expect(written).toBe(true);
    adapter.beforeQuery = undefined;
    expect((await checkReadGraph(store, wholeSwm, 'full')).outcome).toBe('consistent');
    await adapter.close();
  });

  it('skips a store without the read-graph layer and a read graph that is not ready, and counts a failed check', async () => {
    const { adapter, fixture, layer, store } = await hooked();
    const { wholeVm, codeVm } = fixture.readGraphs;
    const plain = new OxigraphStore();
    expect((await checkReadGraph(plain, wholeVm, 'full')).outcome).toBe('skipped');
    await plain.close();
    layer.runtime.mirror.set({ ...layer.runtime.mirror.get(wholeVm)!, state: 'building' });
    expect((await checkReadGraph(store, wholeVm, 'sampled')).outcome).toBe('skipped');
    adapter.beforeQuery = async (sparql) => {
      if (!isMissingProbe(sparql)) return;
      throw new Error('store went away');
    };
    const { value, recorded } = await captureMetrics(() => checkReadGraph(store, codeVm, 'full').catch((error: Error) => error));
    expect(value).toMatchObject({ message: 'store went away' });
    expect(recorded.find((entry) => entry.metric === 'dkg.store.read_graph_checks_total')?.attributes)
      .toEqual({ mode: 'full', outcome: 'error', layer: 'vm' });
    await adapter.close();
  });
});

describe('read-graph checks by counting', () => {
  const everything = { sampleGraphs: 100, sampleSubjects: 100 } as const;

  it('counts on Blazegraph unless told otherwise, and elsewhere only when told to', async () => {
    const blazegraph = new BlazegraphStore('http://fixture.invalid/sparql');
    expect(readGraphCheckCounting(blazegraph)).toEqual({ subjectHead: 50_000, engine: 'blazegraph' });
    // Through a decorator, as below the read-graph layer.
    expect(readGraphCheckCounting({ innerStore: blazegraph } as unknown as OxigraphStore, { subjectHead: 64 })).toEqual({ subjectHead: 64, engine: 'blazegraph' });
    expect(readGraphCheckCounting(blazegraph, { counting: false })).toBeUndefined();
    const oxigraph = new OxigraphStore();
    try {
      expect(readGraphCheckCounting(oxigraph)).toBeUndefined();
      expect(readGraphCheckCounting(oxigraph, { counting: true, subjectHead: 3 })).toEqual({ subjectHead: 3, engine: 'standard' });
      for (const subjectHead of [0, -1, 1.5, Number.NaN]) {
        expect(() => readGraphCheckCounting(oxigraph, { counting: true, subjectHead }), String(subjectHead)).toThrow(/Invalid read-graph check subject head/);
      }
    } finally { await oxigraph.close(); }
  });

  it('runs no anti-join over a member graph when counting, only over the head of a sampled subject', async () => {
    const { adapter, fixture, store } = await hooked();
    const query = vi.spyOn(adapter, 'query');
    try {
      for (const mode of ['sampled', 'full'] as const) {
        for (const readGraph of Object.values(fixture.readGraphs)) {
          expect((await checkReadGraph(store, readGraph, mode, { counting: true, subjectHead: 2, ...everything })).outcome, `${mode} ${readGraph}`).toBe('consistent');
        }
      }
      const sent = query.mock.calls.map(([sparql]) => sparql);
      const antiJoins = sent.filter((sparql) => /NOT EXISTS|MINUS/.test(sparql));
      expect(antiJoins.length).toBeGreaterThan(0);
      for (const sparql of antiJoins) expect(sparql).toMatch(/\{ SELECT \?p \?o WHERE \{ GRAPH <[^>]+> \{ <[^>]+> \?p \?o \} \} LIMIT 2 \}\n {4}FILTER NOT EXISTS /);
      // Every member graph's triples are counted, in both checks, and a full check counts its earlier members' triples.
      expect(sent.filter((sparql) => sparql.includes('{ SELECT (COUNT(*) AS ?n) WHERE { GRAPH <')).length).toBeGreaterThan(0);
      expect(sent.filter((sparql) => sparql.includes('SELECT DISTINCT ?s ?p ?o WHERE')).length).toBeGreaterThan(0);
    } finally { await adapter.close(); }
  });

  it('probes a sampled subject on the head of its triples, and leaves a triple past the head to the full check', async () => {
    const opened = [await hooked(), await hooked()];
    try {
      const [{ adapter, fixture, store }, other] = opened as [Awaited<ReturnType<typeof hooked>>, Awaited<ReturnType<typeof hooked>>];
      const { agentWm } = fixture.readGraphs;
      // A triple that only the read graph holds, written below the layer, of a subject its member graph holds two triples
      // of, then a third held one through the layer. This store lists a subject's triples newest first, so a head of one
      // reads only the held triple.
      await adapter.insert([q('urn:s:7', '"ghost"', agentWm)]);
      await store.insert([q('urn:s:7', '"later"', fixture.graphs[7]!)]);
      const listed = await adapter.query(`SELECT ?o WHERE { GRAPH <${agentWm}> { <urn:s:7> ?p ?o } }`);
      // Where the store's order puts the ghost among the read graph's triples of the subject, which a head reads in that order.
      const at = (listed.type === 'bindings' ? listed.bindings : []).findIndex((row) => row['o'] === '"ghost"');
      expect(at).toBeGreaterThan(0);
      for (let head = 1; head <= at; head += 1) {
        expect(await checkReadGraph(store, agentWm, 'sampled', { counting: true, subjectHead: head, ...everything }), `head of ${head}`)
          .toEqual({ readGraph: agentWm, mode: 'sampled', outcome: 'consistent' });
      }
      expect(await checkReadGraph(store, agentWm, 'sampled', { counting: true, subjectHead: at + 1, ...everything }))
        .toEqual({ readGraph: agentWm, mode: 'sampled', outcome: 'mismatch', direction: 'unheld' });
      const otherWm = other.fixture.readGraphs.agentWm;
      await other.adapter.insert([q('urn:s:7', '"ghost"', otherWm)]);
      expect(await checkReadGraph(other.store, otherWm, 'full', { counting: true, subjectHead: 1, ...everything }))
        .toEqual({ readGraph: otherWm, mode: 'full', outcome: 'mismatch', direction: 'unheld' });
    } finally {
      for (const { adapter } of opened) await adapter.close();
    }
  });
});

describe('the read-graph check schedule', () => {
  it('runs a full pass on request over every ready read graph, and records read graphs by state', async () => {
    const { adapter, fixture, layer, store } = await hooked();
    layer.runtime.mirror.set({ ...layer.runtime.mirror.get(fixture.readGraphs.agentWm)!, state: 'dirty' });
    const schedule = new ReadGraphCheckSchedule(store, { sampledIntervalMs: 3_600_000, fullIntervalMs: 3_600_000 });
    const { recorded } = await captureMetrics(async () => {
      expect(schedule.requestFullCheck()).toBe(true);
      await schedule.whenIdle();
    });
    const checks = recorded.filter((entry) => entry.metric === 'dkg.store.read_graph_checks_total');
    // In code-point order: …/_~read/cg/_shared_memory, …/cg/_verifiable_memory, …/sub/code/_verifiable_memory.
    expect(checks.map((entry) => entry.attributes)).toEqual([
      { mode: 'full', outcome: 'consistent', layer: 'swm' },
      { mode: 'full', outcome: 'consistent', layer: 'vm' },
      { mode: 'full', outcome: 'consistent', layer: 'vm' },
    ]);
    const states = Object.fromEntries(recorded.filter((entry) => entry.metric === 'dkg.store.read_graphs')
      .map((entry) => [entry.attributes.state, entry.value]));
    expect(states).toEqual({ building: 0, ready: 3, dirty: 1, repairing: 0, rebuilding: 0 });
    await schedule.close();
    await adapter.close();
  });

  it('holds sampled passes back while a full pass runs, so they cannot interrupt it', async () => {
    const { adapter, fixture, store } = await hooked();
    const { wholeVm } = fixture.readGraphs;
    const schedule = new ReadGraphCheckSchedule(store, { sampledIntervalMs: 3_600_000, fullIntervalMs: 3_600_000 });
    let requests = 0;
    adapter.beforeQuery = async (sparql) => {
      if (!(isSizeQuery(sparql) && sparql.includes(wholeVm))) return;
      // While the full check counts, a sampled pass is asked for; one that ran would take the read graph's lock.
      if (schedule.requestSampledCheck()) requests += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    const { recorded } = await captureMetrics(async () => {
      expect(schedule.requestFullCheck()).toBe(true);
      await schedule.whenIdle();
    });
    const checks = recorded.filter((entry) => entry.metric === 'dkg.store.read_graph_checks_total').map((entry) => entry.attributes);
    expect(requests).toBeGreaterThan(0);
    expect(checks.filter((attributes) => attributes.mode === 'sampled')).toEqual([]);
    expect(checks).toHaveLength(4);
    expect(checks.every((attributes) => attributes.outcome === 'consistent')).toBe(true);
    await schedule.close();
    await adapter.close();
  });

  it('runs each check in the backend background slot, so no check runs beside a build', async () => {
    const { adapter, layer, store } = await hooked();
    const schedule = new ReadGraphCheckSchedule(store, { sampledIntervalMs: 3_600_000, fullIntervalMs: 3_600_000 });
    let counts = 0;
    adapter.beforeQuery = async (sparql) => {
      if (!isSizeQuery(sparql)) return;
      counts += 1;
    };
    let release: (() => void) | undefined;
    const { recorded } = await captureMetrics(async () => {
      // A build holds the slot until it is released.
      const build = withReadGraphBackgroundSlot(layer.runtime, () => new Promise<void>((resolve) => { release = resolve; }));
      expect(schedule.requestFullCheck()).toBe(true);
      let idle = false;
      const ended = schedule.whenIdle().then(() => { idle = true; });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(counts).toBe(0);
      expect(idle).toBe(false);
      release!();
      await build;
      await ended;
    });
    const checks = recorded.filter((entry) => entry.metric === 'dkg.store.read_graph_checks_total').map((entry) => entry.attributes);
    expect(counts).toBeGreaterThan(0);
    expect(checks).toHaveLength(4);
    expect(checks.every((attributes) => attributes.mode === 'full' && attributes.outcome === 'consistent')).toBe(true);
    await schedule.close();
    await adapter.close();
  });

  it('samples a few ready read graphs in turn, and goes on past a check that fails', async () => {
    const { adapter, fixture, store } = await hooked();
    const failing = fixture.readGraphs.wholeSwm;
    adapter.beforeQuery = async (sparql) => {
      if (!(isMissingProbe(sparql) && sparql.includes(failing))) return;
      throw new Error('probe failed');
    };
    const errors: Array<string | undefined> = [];
    let schedule: ReadGraphCheckSchedule | undefined;
    const { recorded } = await captureMetrics(async () => {
      // Armed, but nothing runs before its interval.
      schedule = startReadGraphChecks(store, {
        sampledIntervalMs: 3_600_000, sampledPerPass: 2, fullIntervalMs: 3_600_000,
        onError: (_error, readGraph) => { errors.push(readGraph); },
      });
      await schedule.whenIdle();
      expect(schedule.requestSampledCheck()).toBe(true);
      await schedule.whenIdle();
      expect(schedule.requestSampledCheck()).toBe(true);
      await schedule.whenIdle();
    });
    // Two passes of two read graphs: all four, each once.
    const checked = recorded.filter((entry) => entry.metric === 'dkg.store.read_graph_checks_total');
    expect(checked.map((entry) => entry.attributes.layer).sort()).toEqual(['swm', 'vm', 'vm', 'wm']);
    expect(checked.filter((entry) => entry.attributes.outcome === 'error')).toHaveLength(1);
    expect(errors).toEqual([failing]);
    await schedule!.close();
    // A closed schedule starts nothing again.
    expect(schedule!.requestSampledCheck()).toBe(false);
    expect(schedule!.requestFullCheck()).toBe(false);
    await adapter.close();
  });

  it('runs both passes on its own once started, with no request', async () => {
    const { adapter, store } = await hooked();
    const passes = new Set<string>();
    // A full pass counts each read graph's size; a sampled pass takes subjects from member graphs.
    adapter.beforeQuery = async (sparql) => {
      if (isSizeQuery(sparql)) passes.add('full');
      if (sparql.startsWith('SELECT DISTINCT ?s WHERE { GRAPH <')) passes.add('sampled');
    };
    const schedule = startReadGraphChecks(store, { sampledIntervalMs: 20, fullIntervalMs: 40 });
    try {
      await vi.waitFor(() => expect([...passes].sort()).toEqual(['full', 'sampled']), { timeout: 10_000, interval: 20 });
    } finally {
      await schedule.close();
      await adapter.close();
    }
  });
});
