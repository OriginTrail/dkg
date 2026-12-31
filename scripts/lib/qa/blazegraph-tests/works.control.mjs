/**
 * Shows on every machine that the tests really ask Blazegraph: two cases have to pass and the last one has to fail, by
 * an answer that only Blazegraph gives. `run.mjs` starts no test file otherwise.
 */
import { createTripleStore, OxigraphStore, sparqlEngineOf } from '@origintrail-official/dkg-storage';
import { expect, it } from 'vitest';

const graphs = ['urn:control:a', 'urn:control:b'];
const quad = (graph) => ({ subject: 'urn:control:s', predicate: 'urn:control:p', object: '"1"', graph });
const named = async (store, asked) => {
  const list = asked.map((graph) => `<${graph}>`).join(' ');
  const { bindings } = await store.query(`SELECT DISTINCT ?g WHERE { VALUES ?g { ${list} } GRAPH ?g { ?s ?p ?o } }`);
  return bindings.map(({ g }) => g).sort();
};

it('opens a namespace of its own for every store', async () => {
  const one = new OxigraphStore();
  const two = await createTripleStore({ backend: 'oxigraph' });
  expect([sparqlEngineOf(one), sparqlEngineOf(two)]).toEqual(['blazegraph', 'blazegraph']);
  await one.insert([quad(graphs[0])]);
  expect([await one.countQuads(), await two.countQuads()]).toEqual([1, 0]);
});

it('finds one graph by its name', async () => {
  const store = new OxigraphStore();
  await store.insert(graphs.map(quad));
  expect(await named(store, graphs.slice(0, 1))).toEqual(graphs.slice(0, 1));
});

it('HAS TO FAIL: finds two graphs by their names', async () => {
  const store = new OxigraphStore();
  await store.insert(graphs.map(quad));
  expect(await store.countQuads()).toBe(2);
  expect(await named(store, graphs)).toEqual(graphs);
});
