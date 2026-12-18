// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { withBoundedGraphGuards, renderAtomicSnapshotAsk, executeGuardedModify, OxigraphStore, SparqlHttpStore, renderScopedAtomicModify, type TripleStore } from '../src/index.js';

const graph = 'urn:prior';
const q = (subject: string, object: string) => ({ graph, subject, predicate: 'urn:p', object });

it('stages large verified snapshots and checks exact contents through cleanup', async () => {
  const store = new OxigraphStore();
  const prior = Array.from({ length: 90 }, (_, i) => q('urn:s:' + i, '"' + 'x'.repeat(50000) + '"'));
  const extra = q('urn:extra', '"later"');
  const removed = prior[0]!;
  const drop = store.dropGraph.bind(store);
  const dropped = vi.spyOn(store, 'dropGraph');
  try {
    await store.insert(prior);
    const small = { kind: 'graph' as const, graph: 'urn:small', quads: [q('urn:other', '"small"')] };
    const empty = { kind: 'graph' as const, graph: 'urn:empty', quads: [] };
    await store.insert([{ ...small.quads[0]!, graph: small.graph }]);
    await withBoundedGraphGuards(store, [empty, small, { kind: 'graph', graph, quads: prior }], async guards => {
      const staged = guards[2]!;
      if (staged.kind !== 'staged-graph') throw new Error('missing staged snapshot');
      const check = renderAtomicSnapshotAsk(guards);
      expect(check.length).toBeLessThan(4000);
      const matches = () => store.query(check);
      await expect(matches()).resolves.toMatchObject({ value: true });
      await store.insert([extra]);
      await expect(matches()).resolves.toMatchObject({ value: false });
      await store.delete([extra, removed]);
      await expect(matches()).resolves.toMatchObject({ value: false });
      // A truncated stage must not match even if both graphs lost the same row.
      await store.delete([{ ...removed, graph: staged.stage }]);
      await expect(matches()).resolves.toMatchObject({ value: false });
    });
    expect(dropped).toHaveBeenCalledOnce();
    expect(await store.countQuads(dropped.mock.calls[0]![0])).toBe(0);
    const apply = vi.fn();
    await expect(withBoundedGraphGuards({ dropGraph: dropped.bind(store) } as unknown as TripleStore,
      [{ kind: 'graph', graph, quads: prior }], apply)).rejects.toThrow('staging unavailable');
    expect(apply).not.toHaveBeenCalled();
    expect(dropped).toHaveBeenCalledTimes(2);
    const update = store.update.bind(store);
    let uploads = 0;
    vi.spyOn(store, 'update').mockImplementation(async (...args) => {
      if (++uploads === 2) throw new Error('second upload failed');
      await update(...args);
    });
    let stagedRows = 0;
    dropped.mockImplementationOnce(async (stage) => {
      stagedRows = await store.countQuads(stage);
      await drop(stage);
    });
    await expect(withBoundedGraphGuards(store, [{ kind: 'graph', graph, quads: prior }], apply))
      .rejects.toThrow('second upload failed');
    expect(stagedRows).toBeGreaterThan(0);
    expect(apply).not.toHaveBeenCalled();
    expect(await store.countQuads(dropped.mock.calls[2]![0])).toBe(0);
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
