import { expect, it } from 'vitest';
import { MemoryLayer, readScope } from '@origintrail-official/dkg-core';
import { OxigraphStore, isReadGraphMember, workingMemoryIdentityRule } from '@origintrail-official/dkg-storage';
import { DKGQueryEngine, resolveViewGraphs } from '../src/dkg-query-engine.js';

// Compare the real route to membership, rather than a second model of the route.
it.each(['verifiable-memory', 'shared-working-memory'] as const)(
  'keeps %s graph selection aligned across root, registered sub-graphs and children', async view => {
    const contextGraphId = 'view-membership-parity';
    const root = `did:dkg:context-graph:${contextGraphId}`;
    const child = `${root}/kid`;
    const layer = view === 'verifiable-memory' ? MemoryLayer.VerifiableMemory : MemoryLayer.SharedWorkingMemory;
    const graphs = ['', '/code', '/kid', '/unregistered'].flatMap(partition => [
      `${root}${partition}`, `${root}${partition}/_verifiable_memory/agent/1`,
      `${root}${partition}/_shared_memory`, `${root}${partition}/_shared_memory/agent/1`,
      `${root}${partition}/_verifiable_memory/agent/1/_meta`,
      `${root}${partition}/_shared_memory/staging/pending`,
      `${root}${partition}/context/7`, `${root}${partition}/context/7/nested`,
    ]);
    const store = new OxigraphStore();
    try {
      await store.insert([
        ...graphs.map((graph, i) => ({ graph, subject: `urn:member:${i}`, predicate: 'urn:probe', object: '"present"' })),
        ...['code', 'kid'].flatMap(name => [
          { graph: `${root}/_meta`, subject: `${root}/${name}`, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: 'http://dkg.io/ontology/SubGraph' },
          { graph: `${root}/_meta`, subject: `${root}/${name}`, predicate: 'http://schema.org/name', object: `"${name}"` },
        ]),
        { graph: `${child}/_meta`, subject: child, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: 'https://dkg.network/ontology#ContextGraph' },
      ]);
      const engine = new DKGQueryEngine(store);
      const registry = { contextGraphId, subGraphNames: ['code', 'kid'], childContextGraphRoots: [child] };
      for (const subGraphName of [undefined, 'code', 'kid']) {
        const key = { scope: readScope(contextGraphId, subGraphName), layer };
        const expected = graphs.flatMap((graph, i) => isReadGraphMember(graph, key, registry, workingMemoryIdentityRule({})) ? [`urn:member:${i}`] : []);
        const answer = await engine.query('SELECT ?s WHERE { ?s <urn:probe> ?o }', { contextGraphId, view, subGraphName });
        expect(answer.bindings.map(row => row.s).sort()).toEqual(expected.sort());
      }
    } finally { await store.close(); }
  },
);

it('an empty sub-graph name preserves root per-chain data and explicit graph pinning', async () => {
  const contextGraphId = 'per-chain-only';
  const root = `did:dkg:context-graph:${contextGraphId}`;
  const store = new OxigraphStore();
  try {
    await store.insert([
      { graph: `${root}/context/7`, subject: 'urn:confirmed', predicate: 'urn:probe', object: '"present"' },
      { graph: `${root}/context/7/nested`, subject: 'urn:nested', predicate: 'urn:probe', object: '"excluded"' },
      { graph: `${root}/_meta`, subject: `${root}/code`, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: 'http://dkg.io/ontology/SubGraph' },
      { graph: `${root}/_meta`, subject: `${root}/code`, predicate: 'http://schema.org/name', object: '"code"' },
    ]);
    const engine = new DKGQueryEngine(store);
    for (const subGraphName of [undefined, '']) {
      const options = { contextGraphId, view: 'verifiable-memory' as const, subGraphName };
      expect(resolveViewGraphs(options.view, contextGraphId, options).oneSegmentPrefixes).toEqual([`${root}/context/`]);
      const answer = await engine.query('SELECT ?s WHERE { ?s <urn:probe> ?o }', options);
      expect(answer.bindings.map(row => row.s)).toEqual(['urn:confirmed']);
    }
    for (const scope of [{ subGraphName: 'code' }, { verifiedGraph: 'pinned' }]) {
      const options = { contextGraphId, view: 'verifiable-memory' as const, ...scope };
      expect(resolveViewGraphs(options.view, contextGraphId, options).oneSegmentPrefixes).toEqual([]);
      expect((await engine.query('SELECT ?s WHERE { ?s <urn:probe> ?o }', options)).bindings).toEqual([]);
    }
  } finally { await store.close(); }
});
