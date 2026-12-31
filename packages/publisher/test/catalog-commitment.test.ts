// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { DKG_ONTOLOGY, computeCatalogRoot } from '@origintrail-official/dkg-core';
import { buildCatalogCommitment } from '../src/catalog-commitment.js';

const name = { graph: 'urn:private', subject: 'urn:s', predicate: 'urn:name', object: '"Čvor"@sr' };
const link = { ...name, predicate: 'urn:link', object: 'urn:t' };
const stamp = { ...name, predicate: DKG_ONTOLOGY.DKG_COMMITTED_ROOT };

it('keeps the exact UTF-8 wire bytes priced by publish and update', () => {
  const expected = '<urn:s> <urn:name> "Čvor"@sr .\n<urn:s> <urn:link> <urn:t> .\n<urn:s> <urn:name> "Čvor"@sr .';
  const result = buildCatalogCommitment([name, stamp, link, name]);
  expect(result.nquads).toBe(expected);
  expect(result.byteSize).toBe(BigInt(Buffer.byteLength(expected)));
  expect(result.commitment).toEqual(computeCatalogRoot([name, link]));
});

it('makes no claim for an empty or stamp-only catalog', () => {
  for (const input of [[], [stamp]]) {
    expect(buildCatalogCommitment(input)).toEqual({ commitment: undefined, nquads: '', byteSize: 0n });
  }
});
