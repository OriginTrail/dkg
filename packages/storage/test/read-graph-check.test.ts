import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { BlazegraphStore } from '../src/adapters/blazegraph.js';
import { nonEmptyNamedGraphEnumerationPattern } from '../src/adapters/graph-enumeration-query.js';
import { OxigraphStore } from '../src/adapters/oxigraph.js';
import { GraphSetIndexStore } from '../src/graph-set-index-store.js';
import { checkReadGraph, memberGraphListingQuery, readGraphCheckCounting } from '../src/read-graph/check.js';
import { ReadGraphCheckSchedule, startReadGraphChecks } from '../src/read-graph/check-schedule.js';
import { withReadGraphBackgroundSlot } from '../src/read-graph/background-slot.js';
import { missingReadGraphMethods } from '../src/read-graph/adapter-contract.js';
import { contextGraphMetaUri, parseReadGraphIri } from '@origintrail-official/dkg-core';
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

type CheckEvent = { kind: 'listing' | 'size' } | { kind: 'probe' | 'count'; graph: string; counting: boolean };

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
    events.set(readGraphMissingTripleAsk(readGraph, graph), { kind: 'probe', graph, counting: false });
    events.set(readGraphHeldTripleCount(readGraph, graph), { kind: 'probe', graph, counting: true });
    events.set(readGraphFirstHolderCountQuery(target, graph), { kind: 'count', graph, counting: false });
    events.set(readGraphEarlierHeldCount(target, graph), { kind: 'count', graph, counting: true });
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

async function fullFixture(extra?: (root: string) => string[]) {
  const setup = await hooked();
  onTestFinished(() => setup.adapter.close());
  const { wholeVm } = setup.fixture.readGraphs;
  const observer = observeFullCheck(setup, wholeVm, extra?.(setup.fixture.root));
  return { ...setup, wholeVm, observer };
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
    const { adapter, layer, store, wholeVm, observer } = await fullFixture();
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
  });

  it('probes late members for missing triples before any count can be interrupted', async () => {
    const { adapter, fixture, layer, store, wholeVm, observer } = await fullFixture((root) => [`${root}/_verifiable_memory/${AGENT}/9`]);
    const late = `${fixture.root}/_verifiable_memory/${AGENT}/9`;
    let listings = 0;
    let counts = 0;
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

  it.each([false, true])('detects a stray triple even while view queries sample every count (counting %s)', async counting => {
    const { adapter, layer, store, wholeVm, observer } = await fullFixture();
    await adapter.insert([q('urn:s:stray', '"extra"', wholeVm)]);
    let samples = 0;
    observer.before(async event => {
      if (event.kind !== 'count' && event.kind !== 'size') return;
      await layer.runtime.locks.withReadOnlyLock(wholeVm, async () => { samples++; });
    });
    const result = await checkReadGraph(store, wholeVm, 'full', { counting, attempts: 1 });
    expect(samples).toBeGreaterThan(1);
    expect(result).toMatchObject({ outcome: 'mismatch', direction: 'unheld' });
    expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('dirty');
  });

  it.each([false, true])('retries exactly the overlapped probes before continuing to the next member (counting %s)', async (counting) => {
    const { fixture, layer, store, wholeVm, observer } = await fullFixture();
    let listings = 0;
    const rechecked: string[] = [];
    const probes: string[] = [];
    observer.before(async (event) => {
      if ('counting' in event) expect(event.counting, event.kind).toBe(counting);
      if (event.kind === 'listing') listings++;
      if (event.kind !== 'probe') return;
      if (listings > 1) rechecked.push(event.graph);
      probes.push(event.graph);
      if (probes.length === 2 || probes.length === 4) {
        await store.insert([q(`urn:s:live:${probes.length}`, '"new"', fixture.graphs[1]!)]);
      }
    });
    const result = await checkReadGraph(store, wholeVm, 'full', { counting, attempts: 2, chunkGraphs: 64 });
    const [a, b, c, d] = fixture.graphs;
    expect(probes.slice(0, 6)).toEqual([a, b, b, c, c, d]);
    expect(rechecked).toEqual([a, b]);
    expect(result.outcome).toBe('consistent');
    expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('ready');
  });

  it('accepts Infinity for a single probe batch and still checks the final count', async () => {
    const { store, wholeVm, observer } = await fullFixture();
    let sizeReads = 0;
    observer.before(async (event) => {
      if (event.kind === 'size') sizeReads++;
    });
    const result = await checkReadGraph(store, wholeVm, 'full', { chunkGraphs: Infinity });
    expect(result.outcome).toBe('consistent');
    expect(sizeReads).toBe(1);
  });

  it('rejects invalid full-check chunk sizes before probing members', async () => {
    const { store, wholeVm, observer } = await fullFixture();
    const queries = vi.fn(async () => undefined);
    observer.before(queries);
    for (const chunkGraphs of [2.1, 0, -1, -Infinity, NaN]) {
      await expect(checkReadGraph(store, wholeVm, 'full', { chunkGraphs }))
        .rejects.toThrow('Invalid read-graph check chunk size');
    }
    expect(queries).not.toHaveBeenCalled();
  });

  it('yields between stale member rechecks at the configured chunk boundary', async () => {
    const { fixture, store, wholeVm, observer } = await fullFixture();
    let listings = 0, probes = 0, rechecks = 0;
    let yielded = false;
    observer.before(async (event) => {
      if (event.kind === 'listing') listings++;
      if (event.kind !== 'probe') return;
      if (listings === 1 && ++probes === 3) {
        await store.insert([q('urn:s:invalidate', '"new"', fixture.graphs[1]!)]);
      } else if (listings === 2) {
        if (++rechecks === 1) setImmediate(() => { yielded = true; });
        else expect(yielded).toBe(true);
      }
    });
    const result = await checkReadGraph(store, wholeVm, 'full', { chunkGraphs: 1, attempts: 2 });
    expect(result.outcome).toBe('consistent');
    expect(rechecks).toBe(2);
  });

  async function registryRace() {
    const { fixture, layer, adapter, store, wholeVm, observer } = await fullFixture();
    const { registries, mirror } = layer.runtime;
    const row = mirror.get(wholeVm);
    const replacement = { ...fixture.registry, subGraphNames: [...fixture.registry.subGraphNames, 'active'] };
    const replace = vi.fn(() => {
      registries.leaveUnread(fixture.registry.contextGraphId);
      registries.set(replacement);
    });
    const expectSkipped = async (mode: 'sampled' | 'full' = 'full') => {
      expect((await checkReadGraph(store, wholeVm, mode)).outcome).toBe('skipped');
      expect(replace).toHaveBeenCalledOnce();
      expect(mirror.get(wholeVm)).toEqual(row);
      expect(registries.get(fixture.registry.contextGraphId)).toEqual(replacement);
    };
    return { adapter, observer, store, wholeVm, replace, expectSkipped, fixture, registries };
  }

  it.each(['sampled', 'full'] as const)('never probes members of a registry replaced during the %s cold read', async mode => {
    const { adapter, store, wholeVm, replace, expectSkipped, fixture, registries } = await registryRace();
    registries.clear();
    const probes: string[] = [];
    adapter.beforeQuery = async sparql => {
      if (!replace.mock.calls.length) replace();
      if (isMissingProbe(sparql)) probes.push(sparql);
    };
    await expectSkipped(mode);
    expect(probes).toEqual([]);
    const extra = `${fixture.root}/active`;
    adapter.cachedGraphs = [extra];
    expect((await checkReadGraph(store, wholeVm, 'sampled', { counting: false, sampleSubjects: 0 })).outcome).toBe('consistent');
    expect(probes).toContain(readGraphMissingTripleAsk(wholeVm, extra));
    expect((await checkReadGraph(store, wholeVm, 'full')).outcome).toBe('consistent');
  });

  it('discards a full check when a probe races a registry replacement', async () => {
    const { store, observer, wholeVm, replace, expectSkipped } = await registryRace();
    observer.before(async event => { if (event.kind === 'probe' && !replace.mock.calls.length) replace(); });
    await expectSkipped();
    expect((await checkReadGraph(store, wholeVm, 'full')).outcome).toBe('consistent');
  });

  it.each([true, false])('compares a refreshed cache with the full probe (caught up: %s)', async caughtUp => {
    const { fixture, layer, adapter, store, wholeVm, observer } = await fullFixture();
    const stale = { ...fixture.registry, subGraphNames: ['obsolete'] };
    const { registries } = layer.runtime;
    registries.set(stale);
    const refresh = vi.fn(() => registries.set(caughtUp ? fixture.registry : stale));
    observer.before(async event => { if (event.kind === 'probe' && !refresh.mock.calls.length) refresh(); });
    try {
      expect((await checkReadGraph(store, wholeVm, 'full')).outcome).toBe(caughtUp ? 'consistent' : 'skipped');
      expect(refresh).toHaveBeenCalledOnce();
    } finally { await adapter.close(); }
  });

  it('keeps a sampled check queued behind an unrelated metadata write', async () => {
    const { fixture, layer, adapter, store, wholeVm } = await fullFixture();
    const { locks } = layer.runtime;
    const release = deferred(), writerQueued = deferred(), checkQueued = deferred();
    const take = locks.withLocks.bind(locks);
    const holding = take([wholeVm], () => release.promise);
    const queued = vi.spyOn(locks, 'withLocks')
      .mockImplementationOnce((graphs, work) => { const wait = take(graphs, work); writerQueued.resolve(); return wait; })
      .mockImplementationOnce((graphs, work) => { const wait = take(graphs, work); checkQueued.resolve(); return wait; });
    try {
      const written = store.insert([q('urn:s:unrelated', '"label"', contextGraphMetaUri(fixture.registry.contextGraphId))]);
      await writerQueued.promise;
      const check = checkReadGraph(store, wholeVm, 'sampled');
      await checkQueued.promise;
      release.resolve();
      await Promise.all([holding, written]);
      expect((await check).outcome).toBe('consistent');
    } finally { release.resolve(); queued.mockRestore(); await adapter.close(); }
  });

  it.each(['a member probe', 'the registry read'])('keeps a full check through a metadata write during %s', async point => {
    const { fixture, adapter, store, wholeVm } = await fullFixture();
    const meta = contextGraphMetaUri(fixture.registry.contextGraphId);
    const write = vi.fn(() => store.insert([q('urn:s:unrelated', '"label"', meta)]));
    adapter.beforeQuery = async (sparql) => {
      const here = point === 'a member probe' ? isMissingProbe(sparql) : sparql.startsWith('SELECT DISTINCT ?name ?child');
      if (here && !write.mock.calls.length) await write();
    };
    try {
      expect((await checkReadGraph(store, wholeVm, 'full')).outcome).toBe('consistent');
      expect(write).toHaveBeenCalledOnce();
    } finally { await adapter.close(); }
  });

  it.each([false, true])('restarts at the listing after a write during a recheck (counting %s)', async (counting) => {
    const { fixture, layer, store, wholeVm, observer } = await fullFixture();
    let listings = 0, probes = 0;
    const trace: CheckEvent[] = [];
    observer.before(async (event) => {
      if ('counting' in event) expect(event.counting, event.kind).toBe(counting);
      if (event.kind === 'listing') listings++;
      if (listings > 1) trace.push(event);
      if (event.kind !== 'probe') return;
      // Make the first two probes stale, then interrupt the first recheck.
      if ((listings === 1 && ++probes === 3) || (listings === 2 && trace.length === 2)) {
        await store.insert([q(`urn:s:write:${listings}`, '"new"', fixture.graphs[1]!)]);
      }
    });
    const result = await checkReadGraph(store, wholeVm, 'full', { counting, attempts: 2 });
    expect(trace.slice(0, 3)).toEqual([
      { kind: 'listing' }, { kind: 'probe', graph: fixture.graphs[0], counting }, { kind: 'listing' },
    ]);
    expect(listings).toBe(3);
    expect(result.outcome).toBe('consistent');
    expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('ready');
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

  it('persists a confirmed mismatch before a writer queued behind the checker', async () => {
    const { adapter, layer, store, wholeVm } = await fullFixture();
    const locks = layer.runtime.locks;
    const take = locks.withLocks.bind(locks);
    const saving = deferred(), allowSave = deferred();
    let entered = false;
    const states: Array<string | undefined> = [];
    let queued: Promise<void> | undefined;
    await adapter.update!(readGraphStateCompareAndSet(undefined, readyRow(wholeVm)));
    await adapter.delete([q('urn:s:0', '"v0"', wholeVm)]);
    const update = adapter.update!.bind(adapter);
    vi.spyOn(adapter, 'update').mockImplementationOnce(async (...args) => {
      saving.resolve();
      await allowSave.promise;
      return update(...args);
    });
    vi.spyOn(locks, 'withLocks').mockImplementationOnce((graphs, work) => {
      const mark = take(graphs, work);
      queued = take([wholeVm], async () => {
        entered = true;
        states.push((await readStoredReadGraphRow(adapter, wholeVm)).row?.state);
      });
      return mark;
    });
    const check = checkReadGraph(store, wholeVm, 'full', { attempts: 1 });
    try {
      await Promise.race([saving.promise, check.then(() => { throw new Error('no dirty update'); })]);
      expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('dirty');
      expect((await readStoredReadGraphRow(adapter, wholeVm)).row?.state).toBe('ready');
      expect(entered).toBe(false);
      allowSave.resolve();
      expect(await check).toMatchObject({ outcome: 'mismatch', direction: 'missing' });
      await queued;
      expect(states).toEqual(['dirty']);
    } finally {
      allowSave.resolve();
      await Promise.allSettled([check, queued]);
    }
  });

  it('cancels a retry waiting behind a writer without cancelling the writer', async () => {
    const { observer, layer, store, wholeVm } = await fullFixture();
    const controller = new AbortController();
    const reason = new Error('shutdown during retry');
    const release = deferred(), entered = deferred();
    let writer: Promise<void> | undefined;
    observer.before(async (event) => {
      if (event.kind !== 'probe' || writer) return;
      writer = layer.runtime.locks.withLocks([wholeVm], async () => {
        entered.resolve();
        await release.promise;
      });
      await entered.promise;
    });
    const check = checkReadGraph(store, wholeVm, 'full', { attempts: 2, signal: controller.signal });
    try {
      await Promise.race([entered.promise, check.then(() => { throw new Error('no writer'); })]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      controller.abort(reason);
      await expect(check).rejects.toBe(reason);
      expect(layer.runtime.locks.isLocked(wholeVm)).toBe(true);
      expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('ready');
    } finally {
      release.resolve();
      await Promise.allSettled([writer, check]);
    }
    expect(layer.runtime.locks.isLocked(wholeVm)).toBe(false);
  });

  it.each([false, true])('stops counting while a writer still holds the lock (counting %s)', async (counting) => {
    const { observer, layer, store, wholeVm } = await fullFixture();
    const release = deferred(), entered = deferred();
    let writer: Promise<void> | undefined;
    const calls: string[] = [];
    observer.before(async (event) => {
      if ('counting' in event) expect(event.counting, event.kind).toBe(counting);
      if (writer) { calls.push(event.kind); return; }
      if (event.kind !== 'count') return;
      writer = layer.runtime.locks.withLocks([wholeVm], async () => {
        entered.resolve();
        await release.promise;
      });
      await entered.promise;
    });
    try {
      expect((await checkReadGraph(store, wholeVm, 'full', { attempts: 1, counting })).outcome).toBe('interrupted');
      expect(layer.runtime.locks.isLocked(wholeVm)).toBe(true);
      expect(calls).toEqual([]);
    } finally {
      release.resolve();
      await writer;
    }
  });

  it('waits for a holder and its queued successor without spending the only attempt', async () => {
    const { layer, store, wholeVm, observer } = await fullFixture();
    const { locks } = layer.runtime;
    const first = deferred(), second = deferred(), listed = deferred(), entered = deferred();
    const held = locks.withLocks([wholeVm], () => first.promise);
    const queued = locks.withLocks([wholeVm], async () => { entered.resolve(); await second.promise; });
    const probe = vi.fn();
    observer.before(async (event) => {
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
    const { adapter, fixture, layer, store, wholeVm, observer } = await fullFixture();
    let counts = 0;
    observer.before(async (event) => {
      if ('counting' in event) expect(event.counting, event.kind).toBe(counting);
      if (event.kind !== 'count' || ++counts !== 2) return;
      await layer.runtime.locks.withLocks([wholeVm], async () => {
        await adapter.delete([q('urn:s:0', '"v0"', fixture.root)]);
        await adapter.insert([q('urn:s:0', '"changed"', fixture.root)]);
      });
    });
    expect(await checkReadGraph(store, wholeVm, 'full', { counting, attempts: 2 }))
      .toMatchObject({ outcome: 'mismatch', direction: 'missing' });
    expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('dirty');
  });

  it('detects an equal-size change to a previously probed member during a later probe', async () => {
    const { adapter, fixture, layer, store, wholeVm, observer } = await fullFixture();
    let probes = 0;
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
  });

  it('probes a new member only after repeating the invalidated enumeration', async () => {
    const { fixture, store, wholeVm, observer } = await fullFixture((root) => [`${root}/_verifiable_memory/${AGENT}/9`]);
    const late = `${fixture.root}/_verifiable_memory/${AGENT}/9`;
    let listings = 0;
    const lateProbes: number[] = [];
    observer.before(async (event) => {
      if (event.kind === 'listing' && ++listings === 2) {
        await store.insert([q('urn:s:new', '"new"', late)]);
      }
      if (event.kind === 'probe' && event.graph === late) lateProbes.push(listings);
    });
    expect((await checkReadGraph(store, wholeVm, 'full')).outcome).toBe('consistent');
    expect(lateProbes).toEqual([3]);
  });

  it('stops issuing counts once a completed lock request has invalidated the enumeration', async () => {
    const { layer, store, wholeVm, observer } = await fullFixture();
    let listings = 0;
    let counts = 0;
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
  });

  it.each([false, true])('discards a partial sum on overlap and only sizes the read graph on the clean retry (counting %s)', async (counting) => {
    const { fixture, store, wholeVm, observer } = await fullFixture();
    const counts: string[] = [];
    let sizeReads = 0;
    let writeCompleted = false;
    observer.before(async (event) => {
      if ('counting' in event) expect(event.counting, event.kind).toBe(counting);
      if (event.kind === 'size') sizeReads++;
      if (event.kind !== 'count') return;
      counts.push(event.graph);
      if (counts.length === 2) {
        await store.insert([q('urn:s:during', '"changed"', fixture.root)]);
        writeCompleted = true;
      }
    });
    expect((await checkReadGraph(store, wholeVm, 'full', { counting, attempts: 2 })).outcome).toBe('consistent');
    expect(writeCompleted).toBe(true);
    const [first, second] = fixture.graphs;
    expect(counts.slice(0, 4)).toEqual([first, second, first, second]);
    expect(sizeReads).toBe(1);
  });

  it.each([false, true])('restarts before the size query when a write overlaps the last member count (counting %s)', async (counting) => {
    const { fixture, store, wholeVm, observer } = await fullFixture();
    // Use a clean pass to identify the last member for this query form.
    const members: string[] = [];
    observer.before(async (event) => {
      if (event.kind === 'count') members.push(event.graph);
    });
    expect((await checkReadGraph(store, wholeVm, 'full', { counting })).outcome).toBe('consistent');
    expect(members.length).toBeGreaterThan(1);

    let changed = false;
    const after: CheckEvent['kind'][] = [];
    observer.before(async (event) => {
      if (changed) after.push(event.kind);
      else if (event.kind === 'count' && event.graph === members.at(-1)) {
        await store.insert([q('urn:s:last', '"changed"', fixture.root)]);
        changed = true;
      }
    });
    expect((await checkReadGraph(store, wholeVm, 'full', { counting, attempts: 2 })).outcome).toBe('consistent');
    expect(after[0]).toBe('listing');
    expect(after.filter(kind => kind === 'size')).toHaveLength(1);
  });

  it.each([false, true])('stops each invalidated count before its next query and exhausts the retry budget (counting %s)', async (counting) => {
    const { fixture, layer, store, wholeVm, observer } = await fullFixture();
    let attempts = 0;
    let counts = 0;
    observer.before(async (event) => {
      if ('counting' in event) expect(event.counting, event.kind).toBe(counting);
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
  });

  it('propagates an overlapping count timeout without marking a mismatch', async () => {
    const { layer, store, wholeVm, observer } = await fullFixture();
    const timeout = new Error('count timed out');
    observer.before(async (event) => {
      if (event.kind !== 'count') return;
      await layer.runtime.locks.withLocks([wholeVm], async () => undefined);
      throw timeout;
    });
    await expect(checkReadGraph(store, wholeVm, 'full')).rejects.toBe(timeout);
    expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('ready');
  });

  it('preserves cancellation when a lock request also invalidates the probe', async () => {
    const { adapter, layer, store, wholeVm, observer } = await fullFixture();
    const controller = new AbortController();
    const reason = new Error('check cancelled');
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
  });

  it('runs the count again when a write lands while it runs, so the write is no mismatch', async () => {
    const { fixture, store, wholeVm, observer } = await fullFixture();
    let writes = 0;
    observer.before(async (event) => {
      if (event.kind !== 'size') return;
      // A maintained write between counting the members and counting the read graph.
      if (writes++ === 0) await store.insert([q('urn:s:late', '"late"', fixture.graphs[1]!)]);
    });
    expect(await checkReadGraph(store, wholeVm, 'full')).toEqual({ readGraph: wholeVm, mode: 'full', outcome: 'consistent' });
    expect(writes).toBe(2);
  });

  it.each([false, true])('stops after two interrupted probes of the first member (counting %s)', async (counting) => {
    const { layer, fixture, store, wholeVm, observer } = await fullFixture();
    const trace: CheckEvent[] = [];
    observer.before(async (event) => {
      if (event.kind === 'listing') return;
      trace.push(event);
      // Leave a third attempt free to succeed if the checker overspends its budget.
      if (event.kind === 'probe' && trace.length <= 2) {
        await layer.runtime.locks.withLocks([wholeVm], async () => undefined);
      }
    });
    const { value, recorded } = await captureMetrics(() => checkReadGraph(store, wholeVm, 'full', { attempts: 2, counting }));
    expect(value.outcome).toBe('interrupted');
    const firstProbe = { kind: 'probe', graph: fixture.root, counting };
    expect(trace).toEqual([firstProbe, firstProbe]);
    expect(layer.runtime.mirror.get(wholeVm)?.state).toBe('ready');
    expect(recorded.find((entry) => entry.metric === 'dkg.store.read_graph_checks_total')?.attributes)
      .toEqual({ mode: 'full', outcome: 'interrupted', layer: 'vm' });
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
