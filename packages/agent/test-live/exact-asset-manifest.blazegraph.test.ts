// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from 'node:crypto';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  MemoryLayer,
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import { BlazegraphStore, BlazegraphNamespaceManager, blazegraphNamespaceApiUrlFromSparqlEndpoint, type Quad } from '@origintrail-official/dkg-storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readDurableDataPage, readDurableMetaPage } from '../src/sync/responder/graph-plan.js';
import { createGraphMembershipSnapshot } from '../src/sync/graph-membership-snapshot.js';

const URL = process.env.BLAZEGRAPH_TEST_URL;
const CG = `exact-asset-live-${randomUUID()}`;
const META = contextGraphMetaGraphUri(CG);
const DKG = 'http://dkg.io/ontology/';
const AUTHOR = '0x00000000000000000000000000000000000000ab';
const integer = (value: number) => `"${value}"^^<http://www.w3.org/2001/XMLSchema#integer>`;

function asset(index: number, subGraphName?: string): { ual: string; graph: string; quads: Quad[] } {
  const ual = `did:dkg:base:84532/${AUTHOR}/${index}`;
  const graph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 1), subGraphName);
  return {
    ual,
    graph,
    quads: [
      { graph: META, subject: ual, predicate: `${DKG}contentScopeVersion`, object: integer(GRAPH_KA_CONTENT_SCOPE_VERSION) },
      { graph: META, subject: ual, predicate: `${DKG}kaUal`, object: ual },
      { graph: META, subject: ual, predicate: `${DKG}assertionVersion`, object: integer(1) },
      { graph: META, subject: ual, predicate: `${DKG}assertionGraph`, object: graph },
      { graph: META, subject: ual, predicate: `${DKG}contextGraph`, object: contextGraphDataGraphUri(CG) },
      { graph: META, subject: ual, predicate: `${DKG}publicTripleCount`, object: integer(1) },
      { graph: META, subject: ual, predicate: `${DKG}privateTripleCount`, object: integer(0) },
      { graph: META, subject: ual, predicate: `${DKG}status`, object: '"confirmed"' },
      ...(subGraphName === undefined ? [] : [
        { graph: META, subject: ual, predicate: `${DKG}subGraphName`, object: `"${subGraphName}"` },
      ]),
      { graph, subject: `urn:entity:${index}`, predicate: 'http://schema.org/name', object: `"asset-${index}"` },
    ],
  };
}

const row = (quad: Quad) => ({ g: quad.graph, s: quad.subject, p: quad.predicate, o: quad.object });

describe('exact asset manifest reads (live Blazegraph)', () => {
  let store: BlazegraphStore;
  let manager: BlazegraphNamespaceManager;
  let handles: Awaited<ReturnType<BlazegraphNamespaceManager['acquireMany']>>;
  const assets = Array.from({ length: 40 }, (_, offset) => asset(offset + 1, offset % 10 === 0 ? 'research' : undefined));
  // One asset with a sub-graph name and one without cover both OPTIONAL outcomes.
  const selected = [assets[20]!, assets[33]!];

  beforeAll(async () => {
    if (!URL) throw new Error('BLAZEGRAPH_TEST_URL is required for the live Blazegraph suite');
    manager = new BlazegraphNamespaceManager({ namespaceApiUrl: blazegraphNamespaceApiUrlFromSparqlEndpoint(URL) });
    handles = await manager.acquireMany([CG]);
    store = new BlazegraphStore(handles[0]!.sparqlUrl, { timeout: 15_000 });
    await store.insert(assets.flatMap((entry) => entry.quads));
  });

  afterAll(async () => {
    if (store) await store.close();
    if (handles) await manager.disposeAll(handles);
  });

  it('serves only the selected descriptors and their data graphs', async () => {
    const assetUals = selected.map((entry) => entry.ual);
    const meta = await readDurableMetaPage({
      store, contextGraphId: CG, registeredSubGraphNames: [], offset: 0, limit: 100, assetUals,
    });
    const data = await readDurableDataPage({
      store,
      graphMembership: createGraphMembershipSnapshot(assets.map((entry) => entry.graph)),
      contextGraphId: CG,
      sinceBatchId: null,
      offset: 0,
      limit: 100,
      assetUals,
    });

    const metaQuads = selected.flatMap((entry) => entry.quads).filter((quad) => quad.graph === META);
    expect(metaQuads).toHaveLength(17);
    expect(meta).toHaveLength(metaQuads.length);
    expect(meta).toEqual(expect.arrayContaining(metaQuads.map(row)));
    expect(data).toHaveLength(selected.length);
    expect(data).toEqual(expect.arrayContaining(selected.map((entry) => row(entry.quads[entry.quads.length - 1]!))));
  });
});
