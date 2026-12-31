import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

describe('EXISTS in the SELECT line', () => {
  const store = new OxigraphStore();
  beforeAll(async () => {
    await store.insert([['urn:a', '"1"'], ['urn:b', '"2"']].map(([subject, object]) => ({ subject: subject!, predicate: 'urn:p', object: object!, graph: 'urn:g' })));
  });
  afterAll(async () => { await store.close(); });
  const has = 'EXISTS { GRAPH <urn:g> { ?s <urn:p> "1" } }';
  const from = 'GRAPH <urn:g> { ?s <urn:p> ?o }';
  it.each([
    ['alone', `SELECT ?s (${has} AS ?e) WHERE { ${from} } ORDER BY ?s`, ['urn:a true', 'urn:b false']],
    ['NOT', `SELECT ?s (NOT ${has} AS ?e) WHERE { ${from} } ORDER BY ?s`, ['urn:a false', 'urn:b true']],
    ['IF', `SELECT ?s (IF(${has}, "yes", "no") AS ?e) WHERE { ${from} } ORDER BY ?s`, ['urn:a "yes"', 'urn:b "no"']],
    ['BIND', `SELECT ?s ?e WHERE { ${from} BIND(${has} AS ?e) } ORDER BY ?s`, ['urn:a true', 'urn:b false']],
  ] as const)('gives a value: %s', async (_name, query, rows) => {
    const answer = await store.query(query);
    if (answer.type !== 'bindings') throw new Error('expected rows');
    expect(answer.bindings.map(row => `${row.s} ${(row.e ?? 'nothing').replace(/^"(true|false)".*$/, '$1')}`)).toEqual(rows);
  });
});
