import { OxigraphStore } from '../../storage/dist/index.js';
import { DKGQueryEngine } from '../../query/dist/dkg-query-engine.js';
import { assertionFeedEvent } from '../src/ui/hooks/activity-event.js';
import { expect, it, vi } from 'vitest';
import { peerPromotions, peerPromotionQuery } from '../src/ui/hooks/usePeerPromotions.js';
import { postQueryDeduped } from '../src/ui/query-api.js';
import { buildLifecycleActivityRows } from '../src/ui/hooks/useProjectActivity.js';

vi.mock('../src/ui/query-api.js', () => ({ postQueryDeduped: vi.fn() }));

it('shows remote KA and legacy operations even when local lifecycle events are empty', async () => {
  const op = { op: '<urn:op>', agent: { value: 'did:dkg:agent:b' }, ts: '"2026-01-01T00:00:00Z"' };
  vi.mocked(postQueryDeduped).mockResolvedValueOnce({ result: { bindings: [
    { ...op, subject: '"urn:ka"', subGraph: '"sales"' },
    { ...op, op: 'urn:legacy', subject: '"urn:root"' }, op,
  ] } } as never);
  const peer = await peerPromotions('cg', '12D3own');
  expect(postQueryDeduped).toHaveBeenCalledWith({
    contextGraphId: 'cg', literalContextGraphId: true, includeContextGraphPartitions: true, includeSharedMemoryMeta: true,
    sparql: peerPromotionQuery('12D3own'),
  });
  expect(buildLifecycleActivityRows(peer)).toMatchObject([
    { authorUri: 'did:dkg:agent:b', entity: { uri: 'urn:ka' }, subGraph: 'sales', event: 'promoted' },
    { entity: { uri: 'urn:root' }, event: 'promoted' },
  ]);
});

it('rejects unusable local identities and arbitrary SPARQL', () => {
  for (const peer of ['bad"', 'unknown', '']) expect(() => peerPromotionQuery(peer)).toThrow();
});

it('limits the newest 40 distinct remote operations after scoped selection and canonicalization', async () => {
  const store = new OxigraphStore();
  const engine = new DKGQueryEngine(store);
  const contextGraphId = 'demo/graph';
  const root = 'did:dkg:context-graph:' + contextGraphId;
  const graph = root + '/_shared_memory_meta';
  const type = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
  const dkg = 'http://dkg.io/ontology/';
  const time = (n: number) => new Date(Date.UTC(2026, 1, 1, 0, n)).toISOString();
  const op = (n: number, peer: string | null = '12D3remote', g = graph) => {
    const q = (predicate: string, object: string) => ({ subject: 'urn:op:' + n, graph: g, predicate, object });
    return [
      q(type, dkg + 'WorkspaceOperation'),
      q('http://www.w3.org/ns/prov#wasAttributedTo', 'did:dkg:agent:b'),
      ...(peer === null ? [] : [q(dkg + 'publisherPeerId', JSON.stringify(peer))]),
      q(dkg + 'publishedAt', JSON.stringify(time(n)) + '^^<http://www.w3.org/2001/XMLSchema#dateTime>'),
      ...(n === 39 ? [
        q(dkg + 'rootEntity', 'urn:z'), q(dkg + 'rootEntity', 'urn:a'),
        q(dkg + 'publishedAt', JSON.stringify(time(47))), q(dkg + 'publishedAt', '"invalid"'),
        q(dkg + 'subGraphName', '"notes"'),
      ] : [q(dkg + 'kaUal', 'urn:ka:' + n)]),
    ];
  };
  try {
    await store.insert([
      { graph: root + '/_meta', subject: 'urn:notes', predicate: type, object: dkg + 'SubGraph' },
      { graph: root + '/_meta', subject: 'urn:notes', predicate: 'http://schema.org/name', object: '"notes"' },
      ...Array.from({ length: 42 }, (_, n) => op(n, '12D3remote', n === 39 ? root + '/notes/_shared_memory_meta' : graph)).flat(),
      ...op(42, '12D3own'), ...op(43, ''), ...op(44, 'unknown'), ...op(45, null),
      ...op(46, '12D3remote', root + '/unregistered/_shared_memory_meta'),
      ...op(48, '12D3remote', root + '/_meta'),
    ]);
    vi.mocked(postQueryDeduped).mockImplementationOnce(async body => ({
      result: await engine.query(body.sparql, body),
    }) as never);
    const events = await peerPromotions(contextGraphId, '12D3own');
    expect(events.map(e => [e.eventUri, e.subjectUri])).toEqual(Array.from({ length: 40 }, (_, i) => {
      const n = 41 - i;
      return ['urn:op:' + n, n === 39 ? 'urn:a' : 'urn:ka:' + n];
    }));
    expect(new Date(events[2].publishedAt).toISOString()).toBe(time(39));
    expect(events[2].subGraph).toBe('notes');
    const local = assertionFeedEvent({ eventUri: 'urn:local', assertionUri: 'urn:assert',
      assertionName: 'Local draft', kind: 'created', publishedAt: time(38), agentUri: 'urn:alice' });
    const rows = buildLifecycleActivityRows([local, events[2], events[0]]);
    expect(rows.map(r => [r.entity.label, r.clickable])).toEqual([['41', false], ['a', false], ['Local draft', false]]);
    expect(rows[0].id).toContain('urn:op:41');
    expect(rows[1].id).toContain('urn:op:39');
    expect(rows[2].id).toContain('urn:local');
  } finally { await store.close(); }
});
