// SPDX-License-Identifier: Apache-2.0

/**
 * The whole way of an asset between nodes with different stores: an author on
 * Blazegraph, a member on Oxigraph, and a second member on Blazegraph that has
 * it from the first. Then the author's next version, and the publish.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createGraphKnowledgeAssetScope, GRAPH_KA_CONTENT_SCOPE_VERSION, knowledgeAssetLayerGraphUri, MemoryLayer,
} from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10, resolveKnowledgeAssetWorkspaceHead, rowsForEveryStore, workspacePublicQuadsDigest } from '@origintrail-official/dkg-publisher';
import { GraphManager, type OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import type { VerifiedGraphScopedAsset } from '../src/sync/requester/graph-scoped-materialization.js';
import { reconcileFinalizedSwmTwin } from '../src/sync/requester/finalized-swm-twin-reconciliation.js';
import { BlazegraphTextStore, LettersStore } from './_helpers/blazegraph-text-store.js';
import { CATCH_UP_LANES } from './_helpers/catch-up-lanes.js';
import { swmFixtures } from './swm-descriptor-fixtures.js';

const CG = 'share-round-trip';
const UAL = 'did:dkg:otp:20430/0x1111111111111111111111111111111111111111/7';
const DKG = 'http://dkg.io/ontology/';
const INTEGER = 'http://www.w3.org/2001/XMLSchema#integer';
const DRAFT = 'urn:draft';
const fx = swmFixtures(CG);

const open: OxigraphStore[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((store) => store.close())); });

const row = (object: string, subject = 'urn:asset', predicate = 'urn:says'): Quad => ({ subject, predicate, object, graph: '' });
const CASES: ReadonlyArray<readonly [string, Quad[]]> = [
  ['é', [row('"café"')]],
  ['č', [row('"Žuti čaj"@hr')]],
  ['an emoji', [row('"party \u{1F389}"')]],
  ['an IRI with a letter', [row('urn:asset:kafić'), row('"5"^^<urn:unit:kafić>'), row('"plain"', 'urn:asset:kafić')]],
  ['a backslash before u00E9', [row(String.raw`"caf\\u00E9"`)]],
];

const rootOf = (rows: readonly Quad[]) => ethers.hexlify(computeFlatKCRootV10(rows.map((quad) => ({ ...quad, graph: '' })), []));
const inGraph = (rows: readonly Quad[], graph: string) => rows.map((quad) => ({ ...quad, graph }));

/** The rows as the node reads them for a digest, and as a query gives them to a user. */
async function read(store: OxigraphStore, graph: string) {
  const rows = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
  const answer = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
  if (rows.type !== 'quads' || answer.type !== 'bindings') throw new Error('unexpected answer');
  return { rows: rows.quads, answer: answer.bindings.map(({ s, p, o }): Quad => ({ subject: s!, predicate: p!, object: o!, graph: '' })) };
}

function publishedAsset(version: number, rows: readonly Quad[]): VerifiedGraphScopedAsset {
  const assertionGraph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(UAL, version));
  const metaGraph = `did:dkg:context-graph:${CG}/_meta`, root = rootOf(rows);
  const facts = {
    contentScopeVersion: `"${GRAPH_KA_CONTENT_SCOPE_VERSION}"`, kaUal: UAL, contextGraph: `did:dkg:context-graph:${CG}`,
    assertionVersion: `"${version}"^^<${INTEGER}>`, assertionGraph, status: '"confirmed"', publicTripleCount: `"${rows.length}"^^<${INTEGER}>`,
    privateTripleCount: `"0"^^<${INTEGER}>`, merkleRoot: `"${root}"`,
  };
  return {
    merkleRootHex: root, contextGraphId: CG, ual: UAL, assertionVersion: BigInt(version), assertionGraph, metaGraph, dataQuads: inGraph(rows, assertionGraph),
    metadataQuads: Object.entries(facts).map(([name, object]) => ({ subject: UAL, predicate: `${DKG}${name}`, object, graph: metaGraph })),
  };
}

describe.each(Object.entries(CATCH_UP_LANES))('an asset on its way through nodes with different stores, %s', (_lane, catchUp) => {
  it.each(CASES)('is known on each of them and published with one root, with %s', async (_what, content) => {
    const author = new BlazegraphTextStore(), members = [new LettersStore(), new BlazegraphTextStore()];
    open.push(author, ...members);
    const writes = members.map((store) => vi.spyOn(store, 'replaceGraph'));
    let rows: Quad[] = [], share!: ReturnType<typeof fx.share>;
    for (const version of [1, 2]) {
      rows = [...content, row(`"version ${version}"`, 'urn:asset', 'urn:version')];
      await author.replaceGraph(DRAFT, inGraph(rows, DRAFT));
      share = fx.share({
        version, operationId: `op-${version}`, marker: 'x', ual: UAL, payload: (await read(author, DRAFT)).rows, sharedAt: new Date(Date.UTC(2026, 11, version)),
      });
      let served = { meta: share.meta as readonly Quad[], files: new Map([[share.digest, share.payload]]) as ReadonlyMap<string, readonly Quad[]> };
      for (const [index, store] of members.entries()) {
        for (let round = 0; round < 2; round += 1) {
          const { incomplete, files } = await catchUp(store, CG, served);
          expect(incomplete).toBe(0);
          expect(files.get(share.digest)).toEqual(share.payload);
          if (round === 1) served = { meta: inGraph((await read(store, fx.metaGraph)).answer, fx.metaGraph), files };
        }
        // Once for each version, though every round came twice.
        expect(new Set(writes[index]!.mock.calls.map(([, quads]) => JSON.stringify(quads))).size).toBe(version);
        expect(writes[index]).toHaveBeenCalledTimes(version);
        const head = await resolveKnowledgeAssetWorkspaceHead({ store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal: UAL });
        expect(head).toMatchObject({ assertionVersion: String(version), publicQuadsDigest: share.digest, shareOperationIds: [`op-${version}`] });
        const held = await read(store, share.assertionGraph);
        expect(workspacePublicQuadsDigest(held.answer)).toBe(workspacePublicQuadsDigest(rows));
        expect(workspacePublicQuadsDigest(held.rows, share.digest)).toBe(share.digest);
        expect(rootOf(held.rows)).toBe(rootOf(rows));
      }
    }
    expect(rootOf(share.payload)).toBe(rootOf(rows));
    for (const store of members) {
      const asset = publishedAsset(2, rows), retire = vi.fn(async () => {});
      await store.insert([...rowsForEveryStore([...asset.dataQuads]), ...asset.metadataQuads]);
      expect(await reconcileFinalizedSwmTwin({ store, writeLocks: new Map(), asset, retire })).toBe('retired');
      expect(retire).toHaveBeenCalledTimes(1);
    }
  });
});
