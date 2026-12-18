// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { executeGuardedModify, OxigraphStore, renderScopedAtomicModify, type TripleStore } from '../src/index.js';

const graph = 'urn:prior';
const q = (subject: string, object: string) => ({ graph, subject, predicate: 'urn:p', object });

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
