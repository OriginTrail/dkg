// lane.control.mjs: shows that the tests of this lane do ask Blazegraph. The first two cases have to pass, the last one has to fail.
/* global describe, it, expect */
import { OxigraphStore, createTripleStore, sparqlEngineOf } from '@origintrail-official/dkg-storage';
const quad = (graph) => ({ subject: 'urn:control:s', predicate: 'urn:control:p', object: '"1"', graph });
const ask = async (store, graphs) => (await store.query(`SELECT DISTINCT ?g WHERE { VALUES ?g { ${graphs.map((g) => `<${g}>`).join(' ')} } GRAPH ?g { ?s ?p ?o } }`)).bindings.map(({ g }) => g).sort();
const graphs = ['urn:control:a', 'urn:control:b'];
describe('control', () => {
  it('the embedded store is a Blazegraph namespace of its own', async () => {
    const one = new OxigraphStore(), two = await createTripleStore({ backend: 'oxigraph' });
    expect([sparqlEngineOf(one), sparqlEngineOf(two)]).toEqual(['blazegraph', 'blazegraph']);
    await one.insert([quad(graphs[0])]);
    expect([await one.countQuads(), await two.countQuads()]).toEqual([1, 0]);
  });
  it('one named graph with content is found', async () => {
    const store = new OxigraphStore(); await store.insert(graphs.map(quad));
    expect(await ask(store, graphs.slice(0, 1))).toEqual(graphs.slice(0, 1));
  });
  it('HAS TO FAIL: two named graphs with content are found', async () => {
    const store = new OxigraphStore(); await store.insert(graphs.map(quad));
    expect(await store.countQuads()).toBe(2);
    expect(await ask(store, graphs)).toEqual(graphs);
  });
});
