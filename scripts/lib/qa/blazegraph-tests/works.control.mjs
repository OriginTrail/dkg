/**
 * Shows on every machine that the tests really ask Blazegraph: all cases but the last one have to pass, and that one has to
 * fail, by an answer that only Blazegraph gives. So it also shows that a failure gets from here into the results. Then it
 * runs with the built-in store, with which a new failure is compared, and there all of them have to pass. `run.mjs` starts
 * no test file otherwise (`controlBehaves` in `results.mjs`).
 */
import { createTripleStore, OxigraphStore, sparqlEngineOf } from '@origintrail-official/dkg-storage';
import { expect, it, vi } from 'vitest';

const STORE = process.env.BLAZEGRAPH_TESTS_STORE;
const graphs = ['urn:control:a', 'urn:control:b'];
const quad = (graph) => ({ subject: 'urn:control:s', predicate: 'urn:control:p', object: '"1"', graph });
const named = async (store, asked) => {
  const list = asked.map((graph) => `<${graph}>`).join(' ');
  // sparql-scan-allow: R2 -- the store holds two statements, and Blazegraph answers exactly this form with nothing
  const { bindings } = await store.query(`SELECT DISTINCT ?g WHERE { VALUES ?g { ${list} } GRAPH ?g { ?s ?p ?o } }`);
  return bindings.map(({ g }) => g).sort();
};

it('opens the store that was asked for, each one with a content of its own', async () => {
  // The storage package's own tests load its sources, and all others what is built from them.
  const { OxigraphStore: FromSource } = await import('../../../../packages/storage/src/index.ts');
  const stores = [new OxigraphStore(), await createTripleStore({ backend: 'oxigraph' }), await createTripleStore({ backend: 'oxigraph-worker' }), new FromSource()];
  try {
    expect(stores.map(sparqlEngineOf)).toEqual([STORE, STORE, STORE, STORE]);
    await stores[0].insert([quad(graphs[0])]);
    expect(await Promise.all(stores.map((store) => store.countQuads()))).toEqual([1, 0, 0, 0]);
  } finally { await Promise.all(stores.map((store) => store.close())); }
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

it('gets its answers before a clock that the test moves goes on', async () => {
  const store = new OxigraphStore();
  vi.useFakeTimers();
  try {
    const began = Date.now();
    const order = [];
    setTimeout(() => order.push(`${Date.now() - began} ms`), 100);
    const asked = store.insert([quad(graphs[0])]).then(() => store.countQuads()).then((count) => order.push(`${count} row`));
    await vi.advanceTimersByTimeAsync(100);
    await asked;
    expect(order).toEqual(['1 row', '100 ms']);
    // What Node's HTTP client starts for the store doesn't count as a timer of the test.
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('HAS TO FAIL on Blazegraph: finds two graphs by their names', async () => {
  const store = new OxigraphStore();
  await store.insert(graphs.map(quad));
  expect(await store.countQuads()).toBe(2);
  expect(await named(store, graphs)).toEqual(graphs);
});
