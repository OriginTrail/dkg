import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { expect, it } from 'vitest';
import { readPeerPromotions, peerPromotionQuery } from '../src/rfc64/catalog-promotion-activity.js';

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
    const events = await readPeerPromotions({
      store, peerId: '12D3own', canReadContextGraph: async () => true, listLocalAgents: () => [],
      query: (sparql, opts) => engine.query(sparql, opts as never),
    }, undefined, contextGraphId);
    expect(events.map(e => [e.eventUri, e.subjectUri])).toEqual(Array.from({ length: 40 }, (_, i) => {
      const n = 41 - i;
      return ['urn:op:' + n, n === 39 ? 'urn:a' : 'urn:ka:' + n];
    }));
    expect(new Date(events[2].publishedAt).toISOString()).toBe(time(39));
    expect(events[2].subGraph).toBe('notes');
  } finally { await store.close(); }
});
