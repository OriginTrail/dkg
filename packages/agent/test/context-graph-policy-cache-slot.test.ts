// SPDX-License-Identifier: Apache-2.0
/**
 * The slot an id names for the on-chain policy caches, over reads the caller
 * passes: the id's subscription row, its local binding target, whether a local
 * graph has the id, and the slot its registration binding resolves to.
 */
import { describe, expect, it } from 'vitest';
import {
  contextGraphPolicyCacheKeyOf,
  localGraphSpeaksForSlot,
  type ContextGraphPolicyCacheSlotReads,
} from '../src/context-graph-policy-cache-slot.js';

/** Reads over a node's rows, binding targets and local graphs, keeping each lookup. */
function readsOf(node: {
  rows?: Record<string, { onChainId?: string }>;
  targets?: string[];
  graphs?: string[];
  existence?: Error;
  slot?: string | null;
}) {
  const asked = { rows: [] as string[], targets: [] as string[], graphs: [] as string[], bindings: 0 };
  const reads: ContextGraphPolicyCacheSlotReads = {
    subscriptionOf: (id) => { asked.rows.push(id); return node.rows?.[id]; },
    hasLocalBindingTarget: (id) => { asked.targets.push(id); return node.targets?.includes(id) ?? false; },
    localGraphExists: async (id) => {
      asked.graphs.push(id);
      if (node.existence) throw node.existence;
      return node.graphs?.includes(id) ?? false;
    },
    resolveOnChainId: async () => { asked.bindings += 1; return node.slot ?? null; },
  };
  return { reads, asked };
}

describe('the policy cache key of a context graph id', () => {
  it('is an id with any non-digit itself, read with nothing else', async () => {
    const { reads, asked } = readsOf({});
    expect(await contextGraphPolicyCacheKeyOf('cg-sold', reads)).toBe('cg-sold');
    expect(await contextGraphPolicyCacheKeyOf('42a', reads)).toBe('42a');
    expect(asked).toEqual({ rows: [], targets: [], graphs: [], bindings: 0 });
  });

  it('is the slot on its subscription row, read with nothing else', async () => {
    const { reads, asked } = readsOf({ rows: { 42: { onChainId: '7' } } });
    expect(await contextGraphPolicyCacheKeyOf('42', reads)).toBe('7');
    expect(asked).toEqual({ rows: ['42'], targets: [], graphs: [], bindings: 0 });
  });

  it('is the slot a local graph\'s binding resolves to, for a row without a slot or a binding target alone', async () => {
    const row = readsOf({ rows: { 42: {} }, slot: '7' });
    expect(await contextGraphPolicyCacheKeyOf('42', row.reads)).toBe('7');
    expect(row.asked).toEqual({ rows: ['42'], targets: [], graphs: [], bindings: 1 });
    const target = readsOf({ targets: ['42'], slot: null });
    expect(await contextGraphPolicyCacheKeyOf('42', target.reads)).toBeUndefined();
    expect(target.asked).toEqual({ rows: ['42'], targets: ['42'], graphs: [], bindings: 1 });
  });

  it('is a canonical slot id itself when no local graph has it', async () => {
    const { reads, asked } = readsOf({ slot: '7' });
    expect(await contextGraphPolicyCacheKeyOf('42', reads)).toBe('42');
    expect(asked).toEqual({ rows: ['42'], targets: ['42'], graphs: ['42'], bindings: 0 });
  });

  it('is the slot a local graph named by a canonical slot id resolves to', async () => {
    const { reads, asked } = readsOf({ graphs: ['42'], slot: '7' });
    expect(await contextGraphPolicyCacheKeyOf('42', reads)).toBe('7');
    expect(asked).toEqual({ rows: ['42'], targets: ['42'], graphs: ['42'], bindings: 1 });
  });

  it.each(['042', '0'])('never asks whether a local graph has %s, no canonical slot id', async (id) => {
    const { reads, asked } = readsOf({ slot: null });
    expect(await contextGraphPolicyCacheKeyOf(id, reads)).toBeUndefined();
    expect(asked).toEqual({ rows: [id], targets: [id], graphs: [], bindings: 1 });
  });

  it('is none when the existence check fails, so the caller fails closed', async () => {
    const { reads, asked } = readsOf({ existence: new Error('store down'), slot: '7' });
    expect(await contextGraphPolicyCacheKeyOf('42', reads)).toBeUndefined();
    expect(asked).toEqual({ rows: ['42'], targets: ['42'], graphs: ['42'], bindings: 0 });
  });
});

describe('a local graph whose id is a slot id', () => {
  it('speaks for the slot only through a subscription row bound to that very slot', () => {
    expect(localGraphSpeaksForSlot({ onChainId: '42' }, '42')).toBe(true);
    expect(localGraphSpeaksForSlot({ onChainId: '7' }, '42')).toBe(false);
    expect(localGraphSpeaksForSlot({}, '42')).toBe(false);
    expect(localGraphSpeaksForSlot(undefined, '42')).toBe(false);
  });
});
