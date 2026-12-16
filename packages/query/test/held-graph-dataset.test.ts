import { createScopedContentGraphRoutePolicy, selectLegacyScopedRouteCandidates } from '../src/scoped-content-graph-policy.js';
import { graphCandidates, mergeGraphCandidates } from '../src/graph-candidates.js';
import { describe, expect, it, vi } from 'vitest';
import { heldGraphDataset } from '../src/held-graph-dataset.js';

describe('required fixed-graph presence reads', () => {
  it('propagates a failed presence read instead of treating its graphs as absent', async () => {
    const failure = new Error('store unavailable');
    const catalog = { query: vi.fn(async () => { throw failure; }), listGraphsByPrefix: vi.fn() };
    await expect(heldGraphDataset([...graphCandidates(['urn:fixed'], 'static'), ...graphCandidates(['urn:listed'], 'inventory')], catalog)).rejects.toBe(failure);
  });

  it('honors pre-abort and cancels a pending read even if the adapter has not settled', async () => {
    const controller = new AbortController(), reason = new Error('read cancelled');
    const catalog = { query: vi.fn(() => new Promise<never>(() => {})), listGraphsByPrefix: vi.fn() };
    const read = heldGraphDataset(graphCandidates(['urn:fixed'], 'static'), catalog, controller.signal);
    const rejected = expect(read).rejects.toBe(reason);
    controller.abort(reason);
    await rejected;
    expect(catalog.query).toHaveBeenCalledTimes(1);
    await expect(heldGraphDataset(graphCandidates(['urn:fixed'], 'static'), catalog, controller.signal)).rejects.toBe(reason);
    expect(catalog.query).toHaveBeenCalledTimes(1);
  });
});

it('probes static and metadata overlaps once while retaining inventory presence and order', async () => {
  const candidates = mergeGraphCandidates(
    graphCandidates(['urn:listed', 'urn:overlap'], 'inventory'),
    graphCandidates(['urn:overlap', 'urn:absent'], 'metadata'),
    graphCandidates(['urn:fixed'], 'static'),
    graphCandidates(['urn:overlap'], 'inventory'),
  );
  const catalog = { query: vi.fn(async (_sparql: string) => ({ type: 'bindings' as const, bindings: [{ graph: 'urn:overlap' }, { graph: 'urn:fixed' }] })), listGraphsByPrefix: vi.fn() };
  expect(await heldGraphDataset(candidates, catalog)).toEqual(['urn:listed', 'urn:overlap', 'urn:fixed']);
  expect(catalog.query).toHaveBeenCalledOnce();
  const query = catalog.query.mock.calls[0]![0];
  expect(query).not.toContain('<urn:listed>');
  expect(query.match(/<urn:overlap>/g)).toHaveLength(1);
  expect(query).toContain('<urn:absent>');
});

it('the canonical legacy selector owns order, deduplication, exclusion and overlap provenance', () => {
  const root = 'did:dkg:context-graph:candidates';
  const policy = createScopedContentGraphRoutePolicy('candidates');
  const child = `${root}/_verifiable_memory/a/1`;
  const candidates = selectLegacyScopedRouteCandidates(policy, new Map([
    [root, [child, root, child, `${root}/_private`, policy.metaAllowList[0]]],
    ['unselected-root', ['urn:unselected']],
  ]));
  expect(candidates).toEqual([
    { graph: root, origin: 'static' },
    ...policy.metaAllowList.map(graph => ({ graph, origin: 'static' })),
    { graph: child, origin: 'inventory' },
  ]);
});
