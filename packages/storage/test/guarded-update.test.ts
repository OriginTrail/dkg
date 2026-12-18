// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { renderAtomicSnapshotAsk, executeGuardedModify, OxigraphStore, SparqlHttpStore, renderScopedAtomicModify, type TripleStore } from '../src/index.js';

const graph = 'urn:prior';
const q = (subject: string, object: string) => ({ graph, subject, predicate: 'urn:p', object });

it('fits four partitions of sub-kilobyte literals in one guarded update', () => {
  const guards = ['vm', 'private', 'shared', 'successor'].map(name => {
    const graph = 'urn:' + name;
    const object = JSON.stringify('x'.repeat(900));
    return { kind: 'graph' as const, graph, quads: Array.from({ length: 9500 }, (_, i) =>
      ({ ...q('urn:s:' + i, object), graph })) };
  });
  expect(renderScopedAtomicModify([{ graph: 'urn:archive' }], [], guards)).not.toBeNull();
});

it('compares large graph snapshots exactly without staging a second copy', async () => {
  const store = new OxigraphStore();
  const prior = Array.from({ length: 6 }, (_, i) => q('urn:s:' + i, '"' + 'x'.repeat(50000) + '"'));
  const removed = prior[0]!;
  try {
    await store.insert(prior);
    const ask = renderAtomicSnapshotAsk([{ kind: 'graph', graph, quads: [...prior, removed] }]);
    expect(ask.length).toBeLessThan(310000);
    const matches = () => store.query(ask);
    await expect(matches()).resolves.toMatchObject({ value: true });
    const typed = { ...removed, object: removed.object + '^^<urn:custom>' };
    await store.delete([removed]);
    await store.insert([typed]);
    await expect(matches()).resolves.toMatchObject({ value: false });
    await store.delete([typed]);
    await store.insert([removed]);
    const extra = q('urn:extra', '"later"');
    await store.insert([extra]);
    await expect(matches()).resolves.toMatchObject({ value: false });
    await store.delete([removed]);
    await expect(matches()).resolves.toMatchObject({ value: false });
    await store.delete([extra]);
    await expect(matches()).resolves.toMatchObject({ value: false });
  } finally { await store.close(); }
});

it('matches repeated blank nodes by structure, never by result-local labels', async () => {
  const store = new OxigraphStore();
  try {
    await store.insert([q('urn:s', '_:a'), q('_:a', '_:b'), q('_:b', '"old"')]);
    const prior = [q('urn:s', '_:x'), q('_:x', '_:y'), q('_:y', '"old"')];
    const plan = renderScopedAtomicModify([{ graph }], [[q('urn:s', '"new"')]], [{ kind: 'graph', graph, quads: prior }])!;
    expect(plan.update).not.toContain('_:x');
    const check = 'ASK { GRAPH <urn:prior> { <urn:s> <urn:p> "new" } }';
    await store.insert([q('urn:extra', '"later"')]);
    expect(await executeGuardedModify(store, plan, check)).toEqual({ kind: 'conflict' });
    await store.delete([q('urn:extra', '"later"')]);
    expect(await executeGuardedModify(store, plan, check)).toEqual({ kind: 'committed' });
    expect(await store.countQuads(graph)).toBe(1);
  } finally { await store.close(); }
});

it('retries replica reads without replaying the mutation and distinguishes failed reads', async () => {
  const update = vi.fn();
  const query = vi.fn().mockResolvedValueOnce({ type: 'boolean', value: false })
    .mockResolvedValueOnce({ type: 'boolean', value: true }).mockResolvedValueOnce({ type: 'bindings' })
    .mockRejectedValueOnce(new Error('read failed'));
  const store = { update, query, atomicSparqlModify: true } as unknown as TripleStore;
  const run = (target = store) => executeGuardedModify(target, { update: 'update', writtenGraphs: [graph] }, 'ASK {}');
  expect(await run()).toEqual({ kind: 'committed' });
  expect(update).toHaveBeenCalledOnce();
  expect(query).toHaveBeenCalledTimes(2);
  expect(await run()).toEqual({ kind: 'unconfirmed' });
  expect(await run()).toMatchObject({ kind: 'unconfirmed', cause: new Error('read failed') });
  expect(await run({} as TripleStore)).toEqual({ kind: 'unavailable' });
});

it('keeps one guarded MODIFY for empty and populated destinations', async () => {
  const store = new OxigraphStore();
  try {
    const other = 'urn:other';
    const a = q('urn:first', '"a"');
    const b = { ...q('urn:second', '"b"'), graph: other };
    const plan = renderScopedAtomicModify([{ graph }, { graph: other }], [[a], [b]],
      [{ kind: 'graph', graph: 'urn:guard', quads: [] }])!;
    expect(new Set(plan.writtenGraphs)).toEqual(new Set([graph, other]));
    expect(plan.update.match(/INSERT \{/g)).toHaveLength(1);
    expect(plan.update.match(/DELETE \{/g)).toHaveLength(1);
    const check = 'ASK { GRAPH <urn:prior> { <urn:first> <urn:p> "a" } GRAPH <urn:other> { <urn:second> <urn:p> "b" } }';
    expect(await executeGuardedModify(store, plan, check)).toEqual({ kind: 'committed' });
    const old = q('urn:s', '"old"');
    await store.insert([old, { ...old, graph: other }]);
    expect(await executeGuardedModify(store, plan, check)).toEqual({ kind: 'committed' });
    for (const uri of [graph, other]) expect(await store.countQuads(uri)).toBe(1);
    await store.delete([a]);
    await store.insert([old, { ...old, graph: 'urn:guard' }]);
    expect(await executeGuardedModify(store, plan, check)).toEqual({ kind: 'conflict' });
    expect(await store.countQuads(graph)).toBe(1);
  } finally { await store.close(); }
});

it.each(['atomic-update', 'atomic-readback'] as const)('reads back %s without resending a guarded write', async consistencyProfile => {
  const calls: string[] = [];
  let reads = 0;
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const body = String(init?.body);
    calls.push(body);
    if (String(url).endsWith('/update')) return new Response(null, { status: 204 });
    return Response.json({ head: {}, boolean: ++reads === 2 });
  });
  const store = new SparqlHttpStore({ queryEndpoint: 'http://localhost/query', updateEndpoint: 'http://localhost/update', consistencyProfile });
  try {
    const plan = renderScopedAtomicModify([{ graph }], [[q('urn:s', '"new"')]])!;
    const ask = 'ASK { GRAPH <urn:prior> { <urn:s> <urn:p> "new" } }';
    const immediate = consistencyProfile === 'atomic-readback';
    expect(await executeGuardedModify(store, plan, ask)).toEqual({ kind: immediate ? 'conflict' : 'committed' });
    expect(calls).toEqual(immediate ? [plan.update, ask] : [plan.update, ask, ask]);
  } finally {
    fetch.mockRestore();
    await store.close();
  }
});

it('makes a guarded draft and its reservation recoverable before returning', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'guarded-snapshot-'));
  const path = join(dir, 'data.nq');
  const writer = new OxigraphStore(path, { flushDelayMs: 5000 });
  try {
    const reservation = { ...q('urn:slot', '"7"'), graph: 'urn:meta' };
    const plan = renderScopedAtomicModify([{ graph }, { graph: reservation.graph }],
      [[q('urn:offer', '"new"')], [reservation]])!;
    const ask = 'ASK { GRAPH <urn:prior> { <urn:offer> <urn:p> "new" } GRAPH <urn:meta> { <urn:slot> <urn:p> "7" } }';
    expect(await executeGuardedModify(writer, plan, ask)).toEqual({ kind: 'committed' });
    // A clean close would flush pending data and mask a missing persistence barrier.
    const reader = new OxigraphStore(path, { readOnly: true });
    try {
      expect(await reader.query(ask)).toMatchObject({ value: true });
    } finally { await reader.close(); }
  } finally {
    await writer.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('reports a failed snapshot as unconfirmed without repeating the mutation', async () => {
  const cause = new Error('snapshot failed');
  const update = vi.fn();
  const query = vi.fn().mockResolvedValue({ type: 'boolean', value: true });
  const flush = vi.fn().mockRejectedValue(cause);
  const store = { update, query, flush, atomicSparqlModify: true } as unknown as TripleStore;
  const result = await executeGuardedModify(store, { update: 'update', writtenGraphs: [graph] }, 'ASK {}');
  expect(result).toEqual({ kind: 'unconfirmed', cause });
  expect(flush).toHaveBeenCalledOnce();
  expect(update).toHaveBeenCalledOnce();
});
