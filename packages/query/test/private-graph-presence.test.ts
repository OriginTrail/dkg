import { expect, it } from 'vitest';
import { OxigraphStore, ChangelogStore, GraphSetIndexStore } from '@origintrail-official/dkg-storage';
import { createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri, MemoryLayer, GRAPH_KA_CONTENT_SCOPE_VERSION } from '@origintrail-official/dkg-core';
import { DKGQueryEngine } from '../src/dkg-query-engine.js';

const ID = 'private-presence', ROOT = `did:dkg:context-graph:${ID}`;
const UAL = 'did:dkg:base:8453/0x70997970c51812dc3a010c7d01b50e0d17dc79c8/41';
const SCOPE = createGraphKnowledgeAssetScope(UAL, 1);
const PUBLIC = knowledgeAssetLayerGraphUri(ID, MemoryLayer.VerifiableMemory, SCOPE);
const PRIVATE = `${ROOT}/_private/${SCOPE.agentAddress}/${SCOPE.kaNumber}/assertions/1`;

it.each(['bare', 'changelog', 'index-outside', 'index-inside'] as const)('requires private data presence despite confirmed metadata through %s', async kind => {
  const adapter = new OxigraphStore();
  const store = kind === 'bare' ? adapter : kind === 'changelog' ? new ChangelogStore(adapter)
    : kind === 'index-outside' ? new GraphSetIndexStore(new ChangelogStore(adapter))
      : new ChangelogStore(new GraphSetIndexStore(adapter));
  try {
    await store.insert(Object.entries({ contentScopeVersion: `"${GRAPH_KA_CONTENT_SCOPE_VERSION}"`, kaUal: `<${UAL}>`,
      assertionVersion: '"1"', assertionGraph: `<${PUBLIC}>`, privateTripleCount: '"1"', status: '"confirmed"' })
      .map(([key, object]) => ({ graph: `${ROOT}/_meta`, subject: UAL, predicate: 'http://dkg.io/ontology/' + key, object })));
    const engine = new DKGQueryEngine(store);
    for (const includeContextGraphPartitions of [false, true]) {
      const options = { contextGraphId: ID, includePrivate: true, includeContextGraphPartitions };
      for (const body of ['', 'OPTIONAL { ?s <urn:absent> ?v }']) {
        for (const target of [`<${PRIVATE}>`, '?g']) {
          const query = `ASK { GRAPH ${target} { ${body} } ${target === '?g' ? `FILTER(?g = <${PRIVATE}>)` : ''} }`;
          expect((await engine.query(query, options)).bindings).toEqual([{ result: 'false' }]);
          await store.insert([{ graph: PRIVATE, subject: 'urn:item', predicate: 'urn:name', object: '"private"' }]);
          expect((await engine.query(query, options)).bindings).toEqual([{ result: 'true' }]);
          await store.dropGraph(PRIVATE);
          expect((await engine.query(query, options)).bindings).toEqual([{ result: 'false' }]);
        }
      }
    }
  } finally { await adapter.close(); }
});
