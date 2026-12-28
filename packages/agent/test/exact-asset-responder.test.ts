import { describe, expect, it } from 'vitest';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  MemoryLayer,
  createGraphKnowledgeAssetScope,
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import {
  readDurableDataPage,
  readDurableMetaPage,
} from '../src/sync/responder/graph-plan.js';
import { createGraphMembershipSnapshot } from '../src/sync/graph-membership-snapshot.js';

const DKG = 'http://dkg.io/ontology/';
const CG_ID = 'exact-asset-responder';
const AUTHOR = '0x00000000000000000000000000000000000000ab';
const integer = (value: number) =>
  `"${value}"^^<http://www.w3.org/2001/XMLSchema#integer>`;

function asset(index: number, subGraphName?: string): { ual: string; graph: string; quads: Quad[] } {
  const ual = `did:dkg:base:84532/${AUTHOR}/${index}`;
  const graph = knowledgeAssetLayerGraphUri(
    CG_ID,
    MemoryLayer.VerifiableMemory,
    createGraphKnowledgeAssetScope(ual, 1),
    subGraphName,
  );
  const meta = contextGraphMetaGraphUri(CG_ID);
  return {
    ual,
    graph,
    quads: [
      { graph: meta, subject: ual, predicate: `${DKG}contentScopeVersion`, object: integer(GRAPH_KA_CONTENT_SCOPE_VERSION) },
      { graph: meta, subject: ual, predicate: `${DKG}kaUal`, object: ual },
      { graph: meta, subject: ual, predicate: `${DKG}assertionVersion`, object: integer(1) },
      { graph: meta, subject: ual, predicate: `${DKG}assertionGraph`, object: graph },
      { graph: meta, subject: ual, predicate: `${DKG}contextGraph`, object: contextGraphDataGraphUri(CG_ID) },
      { graph: meta, subject: ual, predicate: `${DKG}publicTripleCount`, object: integer(1) },
      { graph: meta, subject: ual, predicate: `${DKG}privateTripleCount`, object: integer(0) },
      { graph: meta, subject: ual, predicate: `${DKG}status`, object: '"confirmed"' },
      ...(subGraphName === undefined ? [] : [
        { graph: meta, subject: ual, predicate: `${DKG}subGraphName`, object: `"${subGraphName}"` },
      ]),
      { graph, subject: `urn:entity:${index}`, predicate: 'http://schema.org/name', object: `"asset-${index}"` },
    ],
  };
}

describe('exact asset responder', () => {
  it('scopes META manifest reads to the selected confirmed asset despite an unrelated corrupt marker', async () => {
    const store = new OxigraphStore();
    try {
      const requested = asset(1); const unrelated = asset(2);
      await store.insert([...requested.quads, ...unrelated.quads.map(quad =>
        quad.predicate === `${DKG}contentScopeVersion` ? { ...quad, object: '"999"' } : quad)]);
      const meta = await readDurableMetaPage({ store, contextGraphId: CG_ID, registeredSubGraphNames: [],
        offset: 0, limit: 100, assetUals: [requested.ual] });
      expect(meta).toHaveLength(8);
      expect(new Set(meta.map(row => row.s))).toEqual(new Set([requested.ual]));
      expect(meta).toEqual(expect.arrayContaining(requested.quads.filter(quad => quad.graph === contextGraphMetaGraphUri(CG_ID))
        .map(quad => ({ g: quad.graph, s: quad.subject, p: quad.predicate, o: quad.object }))));
      expect(meta.some(row => row.s === unrelated.ual)).toBe(false);
    } finally { await store.close(); }
  });

  it('serves only the requested confirmed descriptor and immutable data graph', async () => {
    const store = new OxigraphStore();
    const requested = asset(1);
    const alreadyPresent = asset(2);
    await store.insert([...requested.quads, ...alreadyPresent.quads]);

    const meta = await readDurableMetaPage({
      store,
      contextGraphId: CG_ID,
      registeredSubGraphNames: [],
      offset: 0,
      limit: 100,
      assetUals: [requested.ual],
    });
    const data = await readDurableDataPage({
      store,
      graphMembership: createGraphMembershipSnapshot([requested.graph, alreadyPresent.graph]),
      contextGraphId: CG_ID,
      sinceBatchId: null,
      offset: 0,
      limit: 100,
      assetUals: [requested.ual],
    });

    expect(new Set(meta.map((row) => row.s))).toEqual(new Set([requested.ual]));
    expect(meta).toHaveLength(8);
    expect(data).toEqual([{
      g: requested.graph,
      s: 'urn:entity:1',
      p: 'http://schema.org/name',
      o: '"asset-1"',
    }]);
  });

  it('reads selected assets of a context graph with thousands of assets in well under a second', async () => {
    // With the subject selection outside the metadata GRAPH block, these two
    // reads took about 20 s here on embedded Oxigraph, and the cost grew with
    // the square of the asset count. They now take a few milliseconds.
    const store = new OxigraphStore();
    try {
      const assets = Array.from({ length: 3_000 }, (_, offset) =>
        asset(offset + 1, offset % 10 === 0 ? 'research' : undefined));
      await store.insert(assets.flatMap((entry) => entry.quads));
      const graphMembership = createGraphMembershipSnapshot(assets.map((entry) => entry.graph));
      // One asset with a sub-graph name and one without cover both OPTIONAL outcomes.
      const selected = [assets[1_500]!, assets[2_222]!];
      const assetUals = selected.map((entry) => entry.ual);
      const metaQuads = selected.flatMap((entry) => entry.quads)
        .filter((quad) => quad.graph === contextGraphMetaGraphUri(CG_ID));

      const started = performance.now();
      const meta = await readDurableMetaPage({
        store, contextGraphId: CG_ID, registeredSubGraphNames: [], offset: 0, limit: 100, assetUals,
      });
      const data = await readDurableDataPage({
        store, graphMembership, contextGraphId: CG_ID, sinceBatchId: null, offset: 0, limit: 100, assetUals,
      });
      const elapsedMs = performance.now() - started;

      expect(metaQuads).toHaveLength(17);
      expect(meta).toHaveLength(metaQuads.length);
      expect(meta).toEqual(expect.arrayContaining(metaQuads
        .map((quad) => ({ g: quad.graph, s: quad.subject, p: quad.predicate, o: quad.object }))));
      expect(data).toEqual(selected.map((entry) => entry.quads[entry.quads.length - 1]!)
        .map((quad) => ({ g: quad.graph, s: quad.subject, p: quad.predicate, o: quad.object }))
        .sort((a, b) => (a.g < b.g ? -1 : a.g > b.g ? 1 : 0)));
      expect(elapsedMs).toBeLessThan(1_000);
    } finally { await store.close(); }
  });
});
