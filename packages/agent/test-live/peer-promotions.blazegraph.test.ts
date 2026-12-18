// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { computeCanonicalGraphScopedAuthorSealDigestV1, projectCanonicalGraphScopedAuthorSealRowsV1,
  type AuthorCatalogRowV1, type AuthorCatalogScopeV1, type CanonicalGraphScopedAuthorSealV1,
  type CanonicalGraphScopedAuthorSealCoordinateV1, contextGraphSharedMemoryMetaUri, toAgentDid } from '@origintrail-official/dkg-core';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { BlazegraphStore } from '@origintrail-official/dkg-storage';
import { readCatalogSeals } from '../src/rfc64/catalog-seal-read-v1.js';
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
  const read = (keys?: string[], exclude?: [string, string][]) => engine.query(peerPromotionQuery('12D3own', contextGraphId, keys, 40, exclude), {
    contextGraphId, includeContextGraphPartitions: true, includeSharedMemoryMeta: true,
  });
  try {
    await store.insert(Array.from({ length: 42 }, (_, n) => {
      const fact = (predicate: string, object: string) => ({ graph, subject: id(n), predicate, object });
      return [
        fact('http://www.w3.org/1999/02/22-rdf-syntax-ns#type', dkg + 'WorkspaceOperation'),
        fact('http://www.w3.org/ns/prov#wasAttributedTo', toAgentDid('0x' + '55'.repeat(20))),
        ...(n % 2 ? [] : [fact(dkg + 'shareOperationId', JSON.stringify('op-' + n))]),
        fact(dkg + 'publisherPeerId', n === 41 ? '"12D3own"' : '"12D3remote"'),
        fact(dkg + 'publishedAt', JSON.stringify(new Date(1700000000000 + n * 1000).toISOString()) + '^^<http://www.w3.org/2001/XMLSchema#dateTime>'),
        fact(dkg + 'kaUal', id(n) + ':ka'), fact(dkg + 'assertionVersion', '"1"^^<http://www.w3.org/2001/XMLSchema#integer>'),
      ];
    }).flat());
    const ranked = await read();
    expect(ranked.bindings?.map(row => row.op)).toEqual(Array.from({ length: 40 }, (_, n) => id(40 - n)));
    expect(ranked.bindings?.[0]?.shareOperationId).toContain('op-40');
    const filled = await read(undefined, [[id(40) + ':ka', '1']]);
    expect(filled.bindings?.at(-1)?.op).toBe(id(0));
    const older = await read([id(0), id(41)]);
    expect(older.bindings).toMatchObject([{ op: id(0), ual: JSON.stringify(id(0) + ':ka'), version: '"1"' }]);
  } finally {
    try { await store.dropGraph(graph); } finally { await store.close(); }
  }
});

it('reads the canonical author seal and its exact finalization time from a live catalog batch', async () => {
  const url = process.env.BLAZEGRAPH_TEST_URL;
  if (!url) throw new Error('BLAZEGRAPH_TEST_URL is required');
  const store = new BlazegraphStore(url);
  const authorAddress = '0x' + '89'.repeat(20);
  const coordinate = {
    contextGraphId: '0x' + '12'.repeat(20) + '/' + Date.now(), subGraphName: 'promotions',
    authorAddress, assertionCoordinate: 'live-' + randomUUID(),
  } as CanonicalGraphScopedAuthorSealCoordinateV1;
  const payload = {
    assertedAtChainId: '20430', assertedAtKav10Address: '0x' + '44'.repeat(20),
    assertionFinalizedAt: '2026-07-19T12:34:56.789Z', assertionMerkleRoot: '0x' + 'aa'.repeat(32),
    assertionVersion: '2', authorAddress, authorAttestationR: '0x' + '11'.repeat(32),
    authorAttestationVS: '0x' + '22'.repeat(32), authorSchemeVersion: '1', contentScopeVersion: '2',
    kaUal: `did:dkg:otp:20430/${authorAddress}/7`, privateMerkleRoot: null, privateTripleCount: '0',
    publicTripleCount: '1', reservedKaId: ((BigInt(authorAddress) << 96n) | 7n).toString(),
  } as CanonicalGraphScopedAuthorSealV1;
  const rows = [...projectCanonicalGraphScopedAuthorSealRowsV1(payload, coordinate)];
  const scope = { ...coordinate } as AuthorCatalogScopeV1;
  const row = { assertionCoordinate: coordinate.assertionCoordinate,
    sealDigest: computeCanonicalGraphScopedAuthorSealDigestV1(payload) } as AuthorCatalogRowV1;
  try {
    await store.insert(rows);
    const result = await readCatalogSeals(store, [{ scope, row }]);
    expect(result.map(item => item.payload)).toEqual([payload]);
    expect(result[0]?.payload.assertionFinalizedAt).toBe(payload.assertionFinalizedAt);
  } finally {
    try { await store.delete(rows); } finally { await store.close(); }
  }
});
