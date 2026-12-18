// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { contextGraphSharedMemoryMetaUri, toAgentDid } from '@origintrail-official/dkg-core';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { BlazegraphStore } from '@origintrail-official/dkg-storage';
import { peerPromotionQuery } from '../src/rfc64/catalog-promotion-activity.js';

it('ranks workspace promotions and finds an older shared KA outside the feed window', async () => {
  const url = process.env.BLAZEGRAPH_TEST_URL;
  if (!url) throw new Error('BLAZEGRAPH_TEST_URL is required');
  const store = new BlazegraphStore(url);
  const contextGraphId = 'peer-' + randomUUID();
  const graph = contextGraphSharedMemoryMetaUri(contextGraphId);
  const dkg = 'http://dkg.io/ontology/';
  const engine = new DKGQueryEngine(store);
  const id = (n: number) => 'urn:' + contextGraphId + ':' + n;
  const read = (keys?: [string, string][]) => engine.query(peerPromotionQuery('12D3own', keys), {
    contextGraphId, includeContextGraphPartitions: true, includeSharedMemoryMeta: true,
  });
  try {
    await store.insert(Array.from({ length: 42 }, (_, n) => {
      const fact = (predicate: string, object: string) => ({ graph, subject: id(n), predicate, object });
      return [
        fact('http://www.w3.org/1999/02/22-rdf-syntax-ns#type', dkg + 'WorkspaceOperation'),
        fact('http://www.w3.org/ns/prov#wasAttributedTo', toAgentDid('0x' + '55'.repeat(20))),
        fact(dkg + 'publisherPeerId', n === 41 ? '"12D3own"' : '"12D3remote"'),
        fact(dkg + 'publishedAt', JSON.stringify(new Date(1700000000000 + n * 1000).toISOString()) + '^^<http://www.w3.org/2001/XMLSchema#dateTime>'),
        fact(dkg + 'kaUal', id(n) + ':ka'), fact(dkg + 'assertionVersion', '"1"^^<http://www.w3.org/2001/XMLSchema#integer>'),
      ];
    }).flat());
    const ranked = await read();
    expect(ranked.bindings?.map(row => row.op)).toEqual(Array.from({ length: 40 }, (_, n) => id(40 - n)));
    const older = await read([[id(0) + ':ka', '1'], [id(1) + ':ka', '2']]);
    expect(older.bindings).toEqual([{ ual: JSON.stringify(id(0) + ':ka'), version: '"1"' }]);
  } finally {
    try { await store.dropGraph(graph); } finally { await store.close(); }
  }
});
