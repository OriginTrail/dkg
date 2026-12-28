import { exactAssetExportFixture as fixture } from './fixtures/exact-asset-export.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GraphWriteGenTracker } from '@origintrail-official/dkg-storage';
import { createBoundedExactAssetExportCache } from '../src/sync/responder/exact-asset-export-cache.js';

afterEach(() => vi.restoreAllMocks());

describe('a prepared copy while the node writes other things', () => {
  const CHANGED = { code: 'SYNC_EXACT_EXPORT_CHANGED' }, ACCESS_POLICY = 'http://dkg.io/ontology/accessPolicy';
  /** The store counts its writes with the tracker of the node's own stores. */
  function writing(rows: number, isPublic: (() => Promise<boolean>) | null = async () => true) {
    const f = fixture(rows), writes = new GraphWriteGenTracker(), metaGraph = `did:dkg:context-graph:${f.contextGraphId}/_meta`;
    Object.assign(f.store, { getWriteRevision: (prefix: string) => writes.getWriteRevision(prefix) });
    const asked = isPublic ? vi.fn(isPublic) : undefined;
    return { ...f, writes, metaGraph, asked, request: { ...f, ...(asked ? { authorizeMissingAccessPolicy: asked } : {}) },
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

  it('outlasts a write that is still going on, but is not kept for the next peer', async () => {
    const f = writing(30), first = (await f.cache.acquireEncoded(f.request))!;
    f.writes.beginWrite({ kind: 'graphs', graphs: [f.metaGraph] });
    await first.assertCurrent();
    const second = (await f.cache.acquireEncoded(f.request))!;
    await second.assertCurrent();
    expect(second.wholePayloadExports).toBe(1);
    first.release(); second.release();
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

  it.each([[0, 0], [1, 1], [4, 4], [5, 4]])('looks again after a write during each of %i looks, five times at most', async (writes, questions) => {
    const f = writing(30), copy = (await f.cache.acquireEncoded(f.request))!;
    f.reads.length = 0;
    afterReads(f, writes, () => f.write(f.metaGraph));
    if (writes < 5) await copy.assertCurrent();
    else await expect(copy.assertCurrent()).rejects.toMatchObject(CHANGED);
    expect(f.reads).toHaveLength(Math.min(writes + 1, 5));
    expect(f.asked).toHaveBeenCalledTimes(questions); // The first look has nothing to ask: nothing was written before it.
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

  it.each([['has', 1], ['has none', 2]] as const)(
    'ends when the graph stops being public while an asset that %s access settings of its own is looked at', async (own, questions) => {
      let state = true;
      const f = writing(30, async () => state);
      if (own === 'has none') f.meta.splice(f.meta.findIndex(quad => quad.predicate === ACCESS_POLICY), 1);
      const copy = (await f.cache.acquireEncoded(f.request))!;
      await copy.assertCurrent();
      f.asked!.mockClear();
      afterReads(f, 1, () => { state = false; f.write(f.metaGraph); });
      await expect(copy.assertCurrent()).rejects.toMatchObject(CHANGED);
      expect(f.asked).toHaveBeenCalledTimes(questions);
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
    const no = vi.fn(async () => false), second = (await f.cache.acquireEncoded({ ...f.request, authorizeMissingAccessPolicy: no }))!;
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
