import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { expect, it, vi } from 'vitest';
import * as heads from '../src/rfc64/catalog-operational-applied-heads-v1.js';
import * as catalogs from '../src/rfc64/applied-catalog-authority-transition-v1.js';
import * as seals from '../src/rfc64/catalog-seal-read-v1.js';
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
      store, peerId: '12D3own', listLocalAgents: () => [],
      resolveContextGraphReadAuthority: async () => ({
        outcome: 'allowed', source: 'rfc64-public', reason: 'accepted-public-policy', grantScope: 'public', metadataBootstrap: 'eligible',
      }),
      resolveSharedMemoryReadAdmission: async () => ({ outcome: 'allowed' }),
      assertSharedMemoryQueryReadinessV1: () => {},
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

it('keeps healthy and legacy rows, limits concurrent seal work and stops dispatching on abort', async () => {
  const store = new OxigraphStore();
  const scope = { contextGraphId: 'scope', authorAddress: '0x' + '11'.repeat(20), subGraphName: null };
  const fixtures = [{ scope, verifiedHead: {} }, { scope, verifiedHead: {} }];
  const time = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
  const reader = {
    peerId: '12D3own', store, listLocalAgents: () => [],
    resolveContextGraphReadAuthority: async () => ({
      outcome: 'allowed', source: 'rfc64-public', reason: 'accepted-public-policy', grantScope: 'public', metadataBootstrap: 'eligible',
    } as const),
    resolveSharedMemoryReadAdmission: async () => ({ outcome: 'allowed' } as const),
    assertSharedMemoryQueryReadinessV1: () => {},
    query: async () => ({ bindings: [{ op: 'urn:legacy', subject: 'urn:legacy', agent: 'urn:peer', ts: time(50) }] }),
  };
  const observe = (signal?: AbortSignal) => readPeerPromotions(reader, { controlObjects: {} } as never, 'scope', undefined, signal);
  try {
    vi.spyOn(heads, 'loadRfc64OperationalAppliedHeadsV1').mockResolvedValue(fixtures as never);
    vi.spyOn(catalogs, 'loadExactAppliedCatalogRowsV1').mockRejectedValueOnce(new Error('bad bucket'))
      .mockResolvedValue(Array.from({ length: 44 }, (_, i) => ({ sealDigest: String(i) })) as never);
    let active = 0;
    let max = 0;
    const seal = vi.spyOn(seals, 'readCatalogSeal').mockImplementation(async (_store, _scope, row) => {
      const i = Number(row.sealDigest);
      max = Math.max(++active, max);
      await Promise.resolve();
      active--;
      if (i === 42) throw new Error('invalid seal');
      return { kaUal: 'urn:ka:' + i, assertionFinalizedAt: time(i) } as never;
    });
    const events = await observe();
    expect(events.map(event => event.subjectUri)).toEqual([
      'urn:legacy', 'urn:ka:43', ...Array.from({ length: 38 }, (_, n) => 'urn:ka:' + (41 - n)),
    ]);
    expect(max).toBe(4);
    const controller = new AbortController();
    seal.mockClear().mockImplementationOnce(async (_store, _scope, _row, signal) => {
      expect(signal).toBe(controller.signal);
      controller.abort(new Error('disconnected'));
      return null;
    });
    await expect(observe(controller.signal)).rejects.toThrow('disconnected');
    expect(seal).toHaveBeenCalledTimes(1);
  } finally { vi.restoreAllMocks(); await store.close(); }
});
