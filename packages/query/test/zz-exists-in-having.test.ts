import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

describe('conditions on groups', () => {
  const store = new OxigraphStore();
  beforeAll(async () => {
    await store.insert([['urn:a', '"1"'], ['urn:b', '"2"'], ['urn:b', '"3"']].map(([subject, object]) => ({ subject: subject!, predicate: 'urn:p', object: object!, graph: 'urn:g' })));
  });
  afterAll(async () => { await store.close(); });
  const has = 'EXISTS { GRAPH <urn:g> { ?s <urn:p> "1" } }';
  const from = 'GRAPH <urn:g> { ?s <urn:p> ?o }';
  it.each([
    ['a count', `SELECT ?s WHERE { ${from} } GROUP BY ?s HAVING(COUNT(*) > 1)`, ['urn:b']],
    ['the group itself', `SELECT ?s WHERE { ${from} } GROUP BY ?s HAVING(?s = <urn:a>)`, ['urn:a']],
    ['EXISTS alone', `SELECT ?s WHERE { ${from} } GROUP BY ?s HAVING(${has})`, ['urn:a']],
    ['EXISTS beside a count', `SELECT ?s WHERE { ${from} } GROUP BY ?s HAVING(COUNT(*) > 0 && ${has})`, ['urn:a']],
    ['EXISTS in ORDER BY', `SELECT DISTINCT ?s WHERE { ${from} } ORDER BY ${has} ?s`, ['urn:b', 'urn:a']],
    ['EXISTS in ORDER BY with a bracket', `SELECT DISTINCT ?s WHERE { ${from} } ORDER BY DESC(NOT ${has})`, ['urn:b', 'urn:a']],
    ['a sub-select and a FILTER', `SELECT ?s WHERE { { SELECT ?s (COUNT(*) AS ?n) WHERE { ${from} } GROUP BY ?s } FILTER(?n > 0 && ${has}) }`, ['urn:a']],
    ['a BIND before the order', `SELECT DISTINCT ?s ?e WHERE { ${from} BIND(${has} AS ?e) } ORDER BY ?e ?s`, ['urn:b', 'urn:a']],
  ] as const)('gives the right rows: %s', async (_name, query, rows) => {
    const answer = await store.query(query);
    if (answer.type !== 'bindings') throw new Error('expected rows');
    expect(answer.bindings.map(row => row.s)).toEqual(rows);
  });
});
