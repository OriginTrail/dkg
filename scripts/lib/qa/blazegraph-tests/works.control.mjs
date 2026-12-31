/**
 * Shows on every machine that the tests really ask Blazegraph: three cases have to pass and the last one has to fail, by
 * an answer that only Blazegraph gives. So it also shows that a failure gets from here into the results. `run.mjs` starts
 * no test file otherwise (`controlBehaves` in `results.mjs`).
 */
import { createTripleStore, OxigraphStore, sparqlEngineOf } from '@origintrail-official/dkg-storage';
import { expect, it, vi } from 'vitest';

const graphs = ['urn:control:a', 'urn:control:b'];
const quad = (graph) => ({ subject: 'urn:control:s', predicate: 'urn:control:p', object: '"1"', graph });
const named = async (store, asked) => {
  const list = asked.map((graph) => `<${graph}>`).join(' ');
  // sparql-scan-allow: R2 -- the store holds two statements, and Blazegraph answers exactly this form with nothing
  const { bindings } = await store.query(`SELECT DISTINCT ?g WHERE { VALUES ?g { ${list} } GRAPH ?g { ?s ?p ?o } }`);
  return bindings.map(({ g }) => g).sort();
};

it('opens a namespace of its own for every store', async () => {
  const one = new OxigraphStore();
  const two = await createTripleStore({ backend: 'oxigraph' });
  const three = await createTripleStore({ backend: 'oxigraph-worker' });
  expect([one, two, three].map(sparqlEngineOf)).toEqual(['blazegraph', 'blazegraph', 'blazegraph']);
  await one.insert([quad(graphs[0])]);
  expect([await one.countQuads(), await two.countQuads(), await three.countQuads()]).toEqual([1, 0, 0]);
});

it('finds one graph by its name', async () => {
  const store = new OxigraphStore();
  await store.insert(graphs.map(quad));
  expect(await named(store, graphs.slice(0, 1))).toEqual(graphs.slice(0, 1));
});

it('goes on asking the store when a test answers all requests itself', async () => {
  const answer = vi.fn(async () => new Response('from the test'));
  vi.stubGlobal('fetch', answer);
  try {
    const store = new OxigraphStore();
    await store.insert([quad(graphs[0])]);
    expect(await named(store, graphs.slice(0, 1))).toEqual(graphs.slice(0, 1));
    expect(answer).not.toHaveBeenCalled();
    expect(await (await fetch('http://node.invalid/api')).text()).toBe('from the test');
  } finally { vi.unstubAllGlobals(); }
});

it('HAS TO FAIL: finds two graphs by their names', async () => {
  const store = new OxigraphStore();
  await store.insert(graphs.map(quad));
  expect(await store.countQuads()).toBe(2);
  expect(await named(store, graphs)).toEqual(graphs);
});
