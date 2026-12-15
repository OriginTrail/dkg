import { describe, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { createGraphMembershipSnapshot } from '../src/sync/graph-membership-snapshot.js';
import { createResponderFreshSwmMetaPlanMemo, readSwmMetaPage, createResponderFreshSwmDataGraphPlanMemo, readSwmDataPage } from '../src/sync/responder/graph-plan.js';
import { workspaceOpQuads } from './_helpers/sync-responder.js';
import { createSessionPlanMemo } from '../src/sync/responder/session-plan-memo.js';
import { createSessionPlanGetter } from '../src/sync/responder/responder-row-page.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('sync plan generation ownership', () => {
  it('does not give a replacement session the older in-flight plan', async () => {
    const memo = createSessionPlanMemo<string>(60_000, 2);
    const held = deferred<string>();
    const old = memo.get('peer/graph', () => held.promise, { refresh: true, refreshGeneration: 'old' });
    const load = vi.fn(async () => 'new-plan');
    const fresh = memo.get('peer/graph', load, { refresh: true, refreshGeneration: 'new' });
    held.resolve('old-plan');
    expect(await old).toBe('old-plan');
    expect(await fresh).toBe('new-plan');
    expect(load).toHaveBeenCalledOnce();
  });

  it('coalesces same-generation replacements after the older load drains', async () => {
    const memo = createSessionPlanMemo<string>(60_000, 2);
    const oldLoad = deferred<string>();
    const nextLoad = deferred<string>();
    const old = memo.get('scope', () => oldLoad.promise, { refreshGeneration: 'old' });
    const load = vi.fn(() => nextLoad.promise);
    const a = memo.get('scope', load, { refresh: true, refreshGeneration: 'new' });
    const b = memo.get('scope', load, { refresh: true, refreshGeneration: 'new' });
    oldLoad.resolve('old'); await old;
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    nextLoad.resolve('new');
    expect(await Promise.all([a, b])).toEqual(['new', 'new']);
  });

  it('rejects a superseded continuation without evicting the current generation', async () => {
    const memo = createSessionPlanMemo<string>(60_000, 2);
    await memo.get('scope', async () => 'new', { refreshGeneration: 'new' });
    const load = vi.fn(async () => 'unexpected');
    expect(await memo.get('scope', load, { requireExisting: true, refreshGeneration: 'old' })).toBeNull();
    expect(await memo.get('scope', load, { requireExisting: true, refreshGeneration: 'new' })).toBe('new');
    expect(load).not.toHaveBeenCalled();
  });

  it('does not inherit an older failed load and stops a cancelled replacement before loading', async () => {
    const memo = createSessionPlanMemo<string>(60_000, 2);
    const held = deferred<string>();
    const old = memo.get('scope', () => held.promise, { refreshGeneration: 'old' });
    const observed = old.catch(e => e);
    const abort = new AbortController();
    const cancelledLoader = vi.fn(async () => 'cancelled');
    const cancelled = memo.get('scope', cancelledLoader, { refresh: true, refreshGeneration: 'cancelled', signal: abort.signal }).catch(e => e);
    const fresh = memo.get('scope', async () => 'new', { refresh: true, refreshGeneration: 'new' });
    abort.abort(new Error('stop waiting'));
    held.reject(new Error('old load failed'));
    expect((await observed).message).toBe('old load failed');
    expect((await cancelled).message).toBe('stop waiting');
    expect(await fresh).toBe('new');
    expect(cancelledLoader).not.toHaveBeenCalled();
  });

  it('keeps fallback page zero in its generation and rejects old offset continuations', async () => {
    const memo = createSessionPlanMemo<string>(60_000, 2);
    const oldLoad = vi.fn(async () => 'old');
    const old = createSessionPlanGetter(memo, 'scope', true, oldLoad, 'expired', 'old');
    expect(await old(0, undefined)).toBe('old');
    expect(await old(0, undefined)).toBe('old');
    expect(oldLoad).toHaveBeenCalledOnce();
    const fresh = createSessionPlanGetter(memo, 'scope', true, async () => 'new', 'expired', 'new');
    expect(await fresh(0, undefined)).toBe('new');
    await expect(old(1, undefined)).rejects.toThrow('expired');
    expect(await fresh(1, undefined)).toBe('new');
  });

  it('retries a cancelled replacement without refresh while the older load is still pending', async () => {
    const memo = createSessionPlanMemo<string>(60_000, 2);
    const held = deferred<string>();
    const old = memo.get('scope', () => held.promise, { refreshGeneration: 'old' });
    const abort = new AbortController();
    const cancelledLoader = vi.fn(async () => 'cancelled');
    const cancelled = memo.get('scope', cancelledLoader, {
      refresh: true, refreshGeneration: 'new', signal: abort.signal,
    }).catch(error => error);
    abort.abort(new Error('cancel replacement'));
    expect((await cancelled).message).toBe('cancel replacement');
    const retryLoader = vi.fn(async () => 'new');
    const retry = memo.get('scope', retryLoader, { refresh: false, refreshGeneration: 'new' });
    expect(retryLoader).not.toHaveBeenCalled();
    held.resolve('old');
    expect(await old).toBe('old');
    expect(await retry).toBe('new');
    expect(cancelledLoader).not.toHaveBeenCalled();
    expect(retryLoader).toHaveBeenCalledOnce();
    expect(await memo.get('scope', retryLoader, { requireExisting: true, refreshGeneration: 'new' })).toBe('new');
    expect(retryLoader).toHaveBeenCalledOnce();
  });

  it('retries a failed refresh without refresh instead of reusing the older cached plan', async () => {
    const memo = createSessionPlanMemo<string>(60_000, 2);
    await memo.get('scope', async () => 'old', { refreshGeneration: 'old' });
    await expect(memo.get('scope', async () => { throw new Error('refresh failed'); }, {
      refresh: true, refreshGeneration: 'new',
    })).rejects.toThrow('refresh failed');
    const retryLoader = vi.fn(async () => 'new');
    expect(await memo.get('scope', retryLoader, { refresh: false, refreshGeneration: 'new' })).toBe('new');
    expect(retryLoader).toHaveBeenCalledOnce();
    expect(await memo.get('scope', retryLoader, { requireExisting: true, refreshGeneration: 'new' })).toBe('new');
    expect(retryLoader).toHaveBeenCalledOnce();
  });
});


it('a replacement SWM metadata page discovers the new operation after an overlapping older discovery', async () => {
  const store = new OxigraphStore();
  const cg = 'generation-test';
  const graph = `did:dkg:context-graph:${cg}/_shared_memory_meta`;
  const timestamp = '2026-12-01T01:00:00.000Z';
  const older = workspaceOpQuads(cg, 'old', 'urn:old', graph, timestamp);
  const newer = workspaceOpQuads(cg, 'new', 'urn:new', graph, timestamp);
  await store.insert(older);
  const entered = deferred<void>();
  const held = deferred<void>();
  const query = store.query.bind(store);
  let intercepted = false;
  vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
    const result = await query(sparql, options);
    if (!intercepted && sparql.includes('SELECT DISTINCT ?s') && sparql.includes('publishedAt')) {
      intercepted = true; entered.resolve(); await held.promise;
    }
    return result;
  });
  const params = { store, contextGraphId: cg, graphMembership: createGraphMembershipSnapshot([graph]),
    registeredSubGraphNames: [], cutoffIso: '2026-12-01T00:00:00.000Z', offset: 0, limit: 100,
    rowListCacheKey: 'peer/scope', refreshRowList: true, freshMetaPlanMemo: createResponderFreshSwmMetaPlanMemo() };
  const old = readSwmMetaPage({ ...params, refreshGeneration: 'old' });
  await entered.promise;
  await store.insert(newer);
  const fresh = readSwmMetaPage({ ...params, refreshGeneration: 'new' });
  held.resolve();
  try {
    expect((await old).map(row => row.s)).not.toContain(newer[0].subject);
    const result = await fresh;
    expect(result).toHaveLength(older.length + newer.length);
    expect(new Set(result.map(row => row.s))).toEqual(new Set([older[0].subject, newer[0].subject]));
    await expect(readSwmMetaPage({ ...params, offset: 5, refreshRowList: false, refreshGeneration: 'old' }))
      .rejects.toThrow('expired');
  } finally { held.resolve(); await Promise.allSettled([old, fresh]); await store.close(); }
});


it('a replacement SWM DATA page discovers new payload after an overlapping older discovery', async () => {
  const store = new OxigraphStore();
  const cg = 'data-generation-test';
  const graph = `did:dkg:context-graph:${cg}/_shared_memory`;
  const metaGraph = `${graph}_meta`;
  const timestamp = '2026-12-01T01:00:00.000Z';
  const oldRow = { graph, subject: 'urn:old', predicate: 'urn:name', object: '"old payload"' };
  const newRow = { graph, subject: 'urn:new', predicate: 'urn:name', object: '"new payload"' };
  await store.insert([...workspaceOpQuads(cg, 'old', oldRow.subject, metaGraph, timestamp), oldRow]);
  const entered = deferred<void>(), held = deferred<void>();
  const query = store.query.bind(store);
  let intercepted = false;
  vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
    const result = await query(sparql, options);
    if (!intercepted && sparql.includes('SELECT DISTINCT ?root WHERE') && sparql.includes('publishedAt')) {
      intercepted = true; entered.resolve(); await held.promise;
    }
    return result;
  });
  const params = { store, contextGraphId: cg, graphMembership: createGraphMembershipSnapshot([graph, metaGraph]),
    registeredSubGraphNames: [], cutoffIso: '2026-12-01T00:00:00.000Z', offset: 0, limit: 100,
    rowListCacheKey: 'peer/data', refreshRowList: true, freshGraphPlanMemo: createResponderFreshSwmDataGraphPlanMemo() };
  const old = readSwmDataPage({ ...params, refreshGeneration: 'old' });
  await entered.promise;
  await store.insert([...workspaceOpQuads(cg, 'new', newRow.subject, metaGraph, timestamp), newRow]);
  const fresh = readSwmDataPage({ ...params, refreshGeneration: 'new' });
  held.resolve();
  try {
    expect((await old).map(row => row.s)).toEqual([oldRow.subject]);
    const result = await fresh;
    expect(new Set(result.map(row => row.s))).toEqual(new Set([oldRow.subject, newRow.subject]));
    expect(new Set(result.map(row => row.o))).toEqual(new Set([oldRow.object, newRow.object]));
    await expect(readSwmDataPage({ ...params, offset: 1, refreshRowList: false, refreshGeneration: 'old' }))
      .rejects.toThrow('expired');
  } finally { held.resolve(); await Promise.allSettled([old, fresh]); await store.close(); }
});
