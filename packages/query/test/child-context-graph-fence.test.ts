// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import type { GraphWriteRevisionSource, QueryResult } from '@origintrail-official/dkg-storage';
import { ChildContextGraphFence } from '../src/child-context-graph-fence.js';

function setup(coverage: GraphWriteRevisionSource['writeRevisionCoverage'] | null) {
  const state = { declared: false, generation: 1, stable: true };
  const query = vi.fn(async (): Promise<QueryResult> => ({ type: 'boolean', value: state.declared }));
  const getWriteRevision = vi.fn(() => ({ generation: state.generation, stable: state.stable }));
  const fence = new ChildContextGraphFence(coverage === null ? null : { writeRevisionCoverage: coverage, getWriteRevision });
  const guard = (run: () => Promise<string> = async () => 'rows') => fence.guard('library', 'drafts', query, run, () => 'nothing');
  const declare = () => { state.declared = true; state.generation += 1; };
  return { state, query, getWriteRevision, guard, declare };
}

describe('the fence between a sub-graph and a child context graph', () => {
  it.each(['all-writers', 'process-local', null] as const)('answers with nothing from the declaration on (%s)', async (coverage) => {
    const { guard, declare } = setup(coverage);
    await expect(guard()).resolves.toBe('rows');
    await expect(guard()).resolves.toBe('rows');
    declare();
    await expect(guard()).resolves.toBe('nothing');
    await expect(guard()).resolves.toBe('nothing');
  });

  it('reads the declaration once while all writers are known not to have touched it', async () => {
    const { guard, query, getWriteRevision, state } = setup('all-writers');
    for (let i = 0; i < 5; i += 1) await guard();
    expect(query).toHaveBeenCalledTimes(1);
    expect(getWriteRevision).toHaveBeenCalledWith('did:dkg:context-graph:library/drafts/_meta');
    state.generation += 1;
    await guard();
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('reads it for every query when other processes may write to the store', async () => {
    const { guard, query, state } = setup('process-local');
    await guard();
    state.declared = true;
    await expect(guard()).resolves.toBe('nothing');
    expect(query).toHaveBeenCalledTimes(2);
  });

  it.each(['all-writers', 'process-local', null] as const)('sees a declaration that arrives while the query runs (%s)', async (coverage) => {
    const { guard, declare } = setup(coverage);
    if (coverage !== null) await guard();
    await expect(guard(async () => { await Promise.resolve(); await Promise.resolve(); declare(); return 'rows'; })).resolves.toBe('nothing');
  });

  it('remembers nothing while a write is under way', async () => {
    const { guard, query, state } = setup('all-writers');
    state.stable = false;
    await guard();
    await guard();
    expect(query).toHaveBeenCalledTimes(4);
  });

  it('passes an error of the query on', async () => {
    const { guard } = setup('all-writers');
    await expect(guard(async () => { throw new Error('store is busy'); })).rejects.toThrow('store is busy');
  });
});
