import { exactAssetExportFixture as fixture } from './fixtures/exact-asset-export.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contextGraphMetaGraphUri } from '@origintrail-official/dkg-core';
import { GraphWriteGenTracker } from '@origintrail-official/dkg-storage';
import { createBoundedExactAssetExportCache } from '../src/sync/responder/exact-asset-export-cache.js';
import type { PreparedContentCache } from '../src/sync/responder/prepared-content-cache.js';
import { captureExactExportSource } from '../src/sync/responder/exact-export-source.js';

// The pauses between two looks are written down and not waited for.
const pauses = vi.hoisted(() => ({ ms: [] as number[], lasts: 0, during: () => {} }));
vi.mock('../src/sync/responder/abortable-pause.js', async original => {
  const { pause } = await original<typeof import('../src/sync/responder/abortable-pause.js')>();
  return { pause: (ms: number, signal?: AbortSignal) => { pauses.ms.push(ms); pauses.during(); return pause(pauses.lasts, signal); } };
});

afterEach(() => { vi.restoreAllMocks(); Object.assign(pauses, { ms: [], lasts: 0, during: () => {} }); });

describe('a prepared copy while the node writes other things', () => {
  const CHANGED = { code: 'SYNC_EXACT_EXPORT_CHANGED' }, ACCESS_POLICY = 'http://dkg.io/ontology/accessPolicy';
  /** The store counts its writes with the tracker of the node's own stores. */
  function writing(rows: number, isPublic: (() => Promise<boolean>) | null = async () => true) {
    const f = fixture(rows), writes = new GraphWriteGenTracker(), metaGraph = contextGraphMetaGraphUri(f.contextGraphId);
    Object.assign(f.store, { getWriteRevision: (prefix: string) => writes.getWriteRevision(prefix) });
    const asked = isPublic ? vi.fn(isPublic) : undefined;
    return { ...f, writes, metaGraph, asked, request: { ...f, ...(asked ? { checkGraphPublic: asked } : {}) },
      cache: createBoundedExactAssetExportCache({ store: f.store, budget: f.budget }),
      write: (...graphs: string[]) => writes.recordWrite({ kind: 'graphs', graphs }),
      payloads: () => f.reads.filter(read => read.options?.source?.endsWith('.payload')).length };
  }
  type Writing = ReturnType<typeof writing>;
  /** Does this after each read of the store that follows, as often as said. */
  function afterReads(f: Writing, times: number, act: () => void) {
    const query = f.query.getMockImplementation()!;
    f.query.mockImplementation(async (sparql, options) => { const result = await query(sparql, options); if (times-- > 0) act(); return result; });
  }
  /** Prepares the asset for one peer, up to the check at the end. Was its content read for that, or was there a kept copy? */
  async function prepare(f: Writing): Promise<'read' | 'kept'> {
    const copy = (await f.cache.acquireEncoded(f.request))!;
    await copy.assertCurrent();
    copy.release();
    return copy.wholePayloadExports === 1 ? 'read' : 'kept';
  }
  // None of these writes changes what the copy holds, and each one moves a counter that covers the asset.
  const UNRELATED: Array<[string, (f: Writing) => void]> = [
    ['another asset of the graph', f => f.write(f.metaGraph, `${f.graph.slice(0, -1)}7`)],
    ['a signed confirmation, which counts for every graph', f => f.writes.recordWrite({ kind: 'all' })],
    ['an asset whose number begins alike', f => f.write(`${f.graph}2`)],
    ['more graphs than the store keeps apart', f => { for (let n = 0; n <= 8192; n++) f.write(`urn:other:${n}`); }],
    ['its own content once more', f => f.write(f.graph)],
  ];

  it.each(UNRELATED)('outlasts %s and is there for the next peer', async (_name, write) => {
    const f = writing(30), first = (await f.cache.acquireEncoded(f.request))!;
    await first.assertCurrent();
    expect(f.asked).not.toHaveBeenCalled(); // Nothing was written.
    write(f);
    await first.assertCurrent();
    expect(f.asked).toHaveBeenCalledOnce();
    const second = (await f.cache.acquireEncoded(f.request))!;
    write(f);
    await second.assertCurrent();
    expect(second.wholePayloadExports).toBe(0);
    expect(f.payloads()).toBe(1);
    first.release(); second.release();
  });

  it.each(UNRELATED)('ends at %s when there is nobody to ask about the graph', async (_name, write) => {
    const f = writing(30, null);
    for (const take of [() => f.cache.acquire(f.request), () => f.cache.acquireEncoded(f.request)]) {
      const copy = (await take())!;
      await copy.assertCurrent();
      write(f);
      f.reads.length = 0;
      await expect(copy.assertCurrent()).rejects.toMatchObject(CHANGED);
      expect(f.reads).toHaveLength(1);
      copy.release();
    }
  });

  it.each(['somebody', 'nobody'] as const)('meets a write that is still going on, with %s to ask about the graph', async who => {
    const f = writing(30, who === 'nobody' ? null : undefined), copy = (await f.cache.acquireEncoded(f.request))!;
    await copy.assertCurrent();
    f.writes.beginWrite({ kind: 'graphs', graphs: [f.metaGraph] });
    if (who === 'nobody') await expect(copy.assertCurrent()).rejects.toMatchObject(CHANGED);
    else { await copy.assertCurrent(); expect(f.asked).toHaveBeenCalledOnce(); }
    copy.release();
  });

  it('is not given to a peer that asks during a write', async () => {
    const f = writing(30);
    expect([await prepare(f), await prepare(f)]).toEqual(['read', 'kept']);
    f.writes.beginWrite({ kind: 'graphs', graphs: [f.metaGraph] });
    expect(await prepare(f)).toBe('read');
  });

  it('is not given out as rows either', async () => {
    const f = writing(30), take = async () => { const copy = (await f.cache.acquire(f.request))!; copy.release(); return copy.wholePayloadExports; };
    expect([await take(), await take()]).toEqual([1, 0]);
    f.writes.beginWrite({ kind: 'graphs', graphs: [f.metaGraph] });
    expect([await take(), await take()]).toEqual([1, 1]);
  });

  it.each([['before', 1], ['while', 2]])('is not kept as long as a write goes on that began %s its content was read', async (_when, read) => {
    const f = writing(30), write = { settle: () => {} };
    afterReads(f, read, () => { if (--read === 0) Object.assign(write, f.writes.beginWrite({ kind: 'graphs', graphs: [f.metaGraph] })); });
    expect(await prepare(f)).toBe('read');
    write.settle();
    expect([await prepare(f), await prepare(f)]).toEqual(['read', 'kept']);
    expect(f.payloads()).toBe(2);
  });

  it('is not kept by a request that began during a write, also when that has ended', async () => {
    const f = writing(30), write = f.writes.beginWrite({ kind: 'graphs', graphs: [f.metaGraph] });
    const copy = (await f.cache.acquireEncoded(f.request))!;
    write.settle();
    await copy.assertCurrent();
    expect(f.cache.stats().encodedCacheEntries).toBe(0);
    copy.release();
  });

  it('is shared by a request that began before a write once that has ended, and never by one that began during it', async () => {
    const f = writing(30), begin = () => captureExactExportSource(f.writes, { graph: f.graph, metaGraph: f.metaGraph,
      onlyGraphSaysPublic: false, checkGraphPublic: async () => true, checkMetadata: async () => {}, changed: () => new Error('changed') });
    const shares = async (request: ReturnType<typeof begin>) => [request.canRetainNow(), request.rowSnapshot() !== null, await request.admitsKeptCopy()];
    const before = begin(), write = f.writes.beginWrite({ kind: 'graphs', graphs: [f.metaGraph] }), during = begin();
    expect([await shares(before), await shares(during)]).toEqual([[false, false, false], [false, false, false]]);
    write.settle();
    expect([await shares(before), await shares(during)]).toEqual([[true, true, true], [false, false, false]]);
  });

  it.each([['memory', 'has'], ['memory', 'has none'], ['disk', 'has'], ['disk', 'has none']] as const)(
    'is looked at once more before it goes out of %s when an asset that %s access settings of its own was written after the first look',
    async (place, own) => {
      const f = writing(30), saved = new Map<string, Awaited<ReturnType<PreparedContentCache['get']>>>();
      const start = () => createBoundedExactAssetExportCache({ store: f.store, budget: f.budget, preparedContentCache: {
        get: async key => saved.get(key) ?? null, put: async (key, copy) => { saved.set(key, copy); } } });
      if (own === 'has none') f.meta.splice(f.meta.findIndex(quad => quad.predicate === ACCESS_POLICY), 1);
      /** Kept or read, and how often were the metadata and the graph looked at? */
      const next = async (): Promise<[string, number, number]> => {
        if (place === 'disk') f.cache = start();
        f.reads.length = 0;
        f.asked!.mockClear();
        return [await prepare(f), f.reads.length, f.asked!.mock.calls.length];
      };
      f.cache = start();
      await prepare(f);
      expect(await next()).toEqual(['kept', 2, own === 'has' ? 0 : 2]); // Nothing was written: the first look, and the check at the end.
      afterReads(f, 1, () => f.write(f.metaGraph)); // Another asset.
      expect(await next()).toEqual(['kept', 3, own === 'has' ? 2 : 3]);
      afterReads(f, 1, () => { f.meta.push({ ...f.meta[0]!, predicate: 'urn:test:new' }); f.write(f.metaGraph); });
      await expect(next()).rejects.toMatchObject(CHANGED);
      expect(f.reads).toHaveLength(2);
      expect(f.payloads()).toBe(0);
    });

  it.each([['nothing was written', 'kept'], ['another asset was written', 'read'], ['the asset itself was written', 'ended']] as const)(
    'when %s after the first look, a copy that is only there as rows is %s', async (_written, result) => {
      const f = writing(30);
      (await f.cache.acquire(f.request))!.release();
      expect(f.cache.stats()).toMatchObject({ exports: 1, encodedCacheEntries: 0 });
      if (result !== 'kept') afterReads(f, 1, () => {
        if (result === 'ended') f.meta.push({ ...f.meta[0]!, predicate: 'urn:test:new' });
        f.write(f.metaGraph);
      });
      if (result === 'ended') await expect(f.cache.acquireEncoded(f.request)).rejects.toMatchObject(CHANGED);
      else expect(await prepare(f)).toBe(result);
      expect(f.payloads()).toBe(result === 'kept' ? 1 : 2);
    });

  it('is looked up again after that, because it can go meanwhile', async () => {
    const f = writing(30), query = f.query.getMockImplementation()!;
    f.cache = createBoundedExactAssetExportCache({ store: f.store, budget: f.budget, encodedMaxEntries: 1 });
    await prepare(f);
    let reads = 0;
    f.query.mockImplementation(async (sparql, options) => {
      const result = await query(sparql, options);
      if (++reads === 1) f.write(f.metaGraph);
      if (reads !== 2) return result;
      f.meta.push({ ...f.meta[0]!, predicate: 'urn:test:new' }); f.write(f.metaGraph);
      await prepare(f); // This copy takes the only place.
      f.meta.pop(); f.write(f.metaGraph);
      return result;
    });
    expect(await prepare(f)).toBe('read');
    expect(f.cache.stats().encodedCacheEntries).toBe(1);
  });

  it('is kept at the next check when something is being written at the first', async () => {
    const f = writing(30), copy = (await f.cache.acquireEncoded(f.request))!;
    const write = f.writes.beginWrite({ kind: 'graphs', graphs: [f.metaGraph] });
    await copy.assertCurrent();
    expect(f.cache.stats().encodedCacheEntries).toBe(0);
    write.settle();
    await copy.assertCurrent();
    expect(f.cache.stats().encodedCacheEntries).toBe(1);
    copy.release();
  });

  it.each(['rows', 'encoded'] as const)('is finished as %s although something is written during the first reads', async kind => {
    const f = writing(30);
    afterReads(f, 4, () => f.writes.recordWrite({ kind: 'all' }));
    const copy = (await (kind === 'rows' ? f.cache.acquire(f.request) : f.cache.acquireEncoded(f.request)))!;
    await copy.assertCurrent();
    expect(f.payloads()).toBe(1);
    copy.release();
    expect(f.budget.stats().snapshots).toBe(kind === 'rows' ? 0 : 1); // Rows are only found again while nothing was written.
  });

  it.each([[0, 0], [1, 1], [7, 7], [8, 7]])('looks again after a write during each of %i looks, eight times at most', async (writes, questions) => {
    const f = writing(30), copy = (await f.cache.acquireEncoded(f.request))!;
    f.reads.length = 0;
    afterReads(f, writes, () => f.write(f.metaGraph));
    if (writes < 8) await copy.assertCurrent();
    else await expect(copy.assertCurrent()).rejects.toMatchObject(CHANGED);
    expect(f.reads).toHaveLength(Math.min(writes + 1, 8));
    expect(f.asked).toHaveBeenCalledTimes(questions); // The first look has nothing to ask: nothing was written before it.
    expect(pauses.ms).toEqual([10, 20, 40, 80, 160, 320, 640].slice(0, writes)); // Each one is longer, so they outlast the end of a publish.
    copy.release();
  });

  it('ends a pause when the request is cancelled, and does not look again', async () => {
    const f = writing(30), stop = new AbortController(), copy = (await f.cache.acquireEncoded({ ...f.request, signal: stop.signal }))!;
    f.reads.length = 0;
    afterReads(f, 1, () => f.write(f.metaGraph));
    pauses.lasts = 600_000;
    pauses.during = () => { setImmediate(() => stop.abort(new Error('the peer has gone'))); };
    await expect(copy.assertCurrent()).rejects.toThrow('the peer has gone');
    expect(f.reads).toHaveLength(1);
    copy.release();
  });

  it.each(['metadata', 'access'] as const)('ends when the %s of the asset itself changed', async kind => {
    const f = writing(30), copy = (await f.cache.acquireEncoded(f.request))!;
    await copy.assertCurrent();
    if (kind === 'metadata') f.meta.push({ graph: '', subject: f.assetUal, predicate: 'urn:changed', object: '"changed"' });
    if (kind === 'access') f.meta.find(quad => quad.predicate === ACCESS_POLICY)!.object = '"private"';
    f.write(f.metaGraph);
    await expect(copy.assertCurrent()).rejects.toMatchObject(CHANGED);
    copy.release();
  });

  // An older asset can lack access settings of its own. Then the graph is asked about at every check, written to or not.
  it.each([['has', true], ['has none', true], ['has none', false]] as const)(
    'ends when an asset that %s access settings of its own is made private while the graph is asked about (written before: %s)', async (own, before) => {
      let whileAsked = () => {};
      const f = writing(30, async () => { whileAsked(); return true; });
      const settings = f.meta.findIndex(quad => quad.predicate === ACCESS_POLICY);
      const makePrivate = { ...f.meta[settings]!, object: '"private"' };
      if (own === 'has none') f.meta.splice(settings, 1);
      const copy = (await f.cache.acquireEncoded(f.request))!;
      await copy.assertCurrent();
      f.asked!.mockClear();
      if (before) f.write(f.metaGraph);
      whileAsked = () => { f.meta.splice(settings, own === 'has' ? 1 : 0, makePrivate); f.write(f.metaGraph); };
      await expect(copy.assertCurrent()).rejects.toMatchObject(CHANGED);
      expect(f.asked).toHaveBeenCalledOnce();
      copy.release();
    });

  it.each(['still goes on', 'ended without an answer from the store'] as const)(
    'reads the metadata again after the answer about the graph when a write %s', async state => {
      let whileAsked = () => {};
      const f = writing(30, async () => { whileAsked(); return true; }), copy = (await f.cache.acquireEncoded(f.request))!;
      const write = f.writes.beginWrite({ kind: 'graphs', graphs: [f.metaGraph] });
      if (state !== 'still goes on') write.indeterminate();
      f.reads.length = 0;
      await copy.assertCurrent(); // The write was about another asset.
      expect(f.reads).toHaveLength(2);
      expect(f.asked).toHaveBeenCalledOnce();
      // Now it is about this one. The store has the change already, and no counter moves.
      whileAsked = () => { f.meta.find(quad => quad.predicate === ACCESS_POLICY)!.object = '"private"'; };
      await expect(copy.assertCurrent()).rejects.toMatchObject(CHANGED);
      expect(pauses.ms).toEqual([]);
      copy.release();
    });

  it.each(['still goes on', 'ended without an answer from the store'] as const)(
    'asks about the graph at every check when a write that began before the request %s', async state => {
      let isPublic = true;
      const f = writing(30, async () => isPublic), write = f.writes.beginWrite({ kind: 'graphs', graphs: [f.metaGraph] });
      if (state !== 'still goes on') write.indeterminate();
      const copy = (await f.cache.acquireEncoded(f.request))!;
      await copy.assertCurrent();
      expect(f.asked).toHaveBeenCalled();
      isPublic = false; // The write shows in the store, and no counter moves.
      await expect(copy.assertCurrent()).rejects.toMatchObject(CHANGED);
      expect(pauses.ms).toEqual([]);
      copy.release();
    });

  it.each(['has', 'has none'] as const)(
    'ends when the graph stops being public while an asset that %s access settings of its own is looked at', async own => {
      let state = true;
      const f = writing(30, async () => state);
      if (own === 'has none') f.meta.splice(f.meta.findIndex(quad => quad.predicate === ACCESS_POLICY), 1);
      const copy = (await f.cache.acquireEncoded(f.request))!;
      await copy.assertCurrent();
      f.asked!.mockClear();
      afterReads(f, 1, () => { state = false; f.write(f.metaGraph); });
      await expect(copy.assertCurrent()).rejects.toMatchObject(CHANGED);
      expect(f.asked).toHaveBeenCalledOnce();
      copy.release();
    });

  it('ends when the graph stops being public right after its answer', async () => {
    let state = true, afterAnswer = () => {};
    const f = writing(30, async () => { const answer = state; afterAnswer(); return answer; });
    const copy = (await f.cache.acquireEncoded(f.request))!;
    f.write(f.metaGraph);
    afterAnswer = () => { state = false; f.write(f.metaGraph); };
    await expect(copy.assertCurrent()).rejects.toMatchObject(CHANGED);
    expect(f.asked).toHaveBeenCalledTimes(2);
    copy.release();
  });

  it('asks for each peer by itself, also about a copy that was kept', async () => {
    const f = writing(30), first = (await f.cache.acquireEncoded(f.request))!;
    await first.assertCurrent();
    const no = vi.fn(async () => false), second = (await f.cache.acquireEncoded({ ...f.request, checkGraphPublic: no }))!;
    expect(second.wholePayloadExports).toBe(0);
    f.write(f.metaGraph);
    await expect(second.assertCurrent()).rejects.toMatchObject(CHANGED);
    expect(no).toHaveBeenCalledOnce();
    expect(f.asked).not.toHaveBeenCalled();
    await first.assertCurrent();
    expect(f.asked).toHaveBeenCalledOnce();
    first.release(); second.release();
  });

  it.each([['is not public any more', false], ['has no clear state', undefined as unknown as boolean]])('ends when the graph %s', async (_name, state) => {
    const f = writing(30, async () => state), copy = (await f.cache.acquireEncoded(f.request))!;
    f.write(f.metaGraph);
    await expect(copy.assertCurrent()).rejects.toMatchObject(CHANGED);
    copy.release();
  });

  it('passes on why the graph could not be asked about', async () => {
    const f = writing(30, async () => { throw new Error('authority unavailable'); });
    const copy = (await f.cache.acquireEncoded(f.request))!;
    f.write(f.metaGraph);
    await expect(copy.assertCurrent()).rejects.toThrow('authority unavailable');
    copy.release();
  });

  it('does not pass when it is cancelled while the graph is asked about', async () => {
    const controller = new AbortController();
    const f = writing(30, async () => { controller.abort(); return true; });
    const copy = (await f.cache.acquireEncoded({ ...f.request, signal: controller.signal }))!;
    f.write(f.metaGraph);
    await expect(copy.assertCurrent()).rejects.toMatchObject({ name: 'AbortError' });
    copy.release();
  });
});
