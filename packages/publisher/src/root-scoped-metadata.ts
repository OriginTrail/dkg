// SPDX-License-Identifier: Apache-2.0
import {
  assertSafeIri, contextGraphMetaUri, contextGraphPrivateUri, contextGraphSubGraphPrivateUri, isSafeIri,
} from '@origintrail-official/dkg-core';
import { rdfLiteralBody } from '@origintrail-official/dkg-rdf-utils';
import type { Quad, QueryOptions, TripleStore } from '@origintrail-official/dkg-storage';
import { decodeAssertionVersions, greatestAssertionVersion } from './materialization-assertion-version.js';

const DKG_NS = 'http://dkg.io/ontology/';
const ACCESS_POLICY = `${DKG_NS}accessPolicy`;
const PART_OF = `${DKG_NS}partOf`;
const BATCH_ID = `${DKG_NS}batchId`;
/** Who may read the private part of a root-scoped asset. */
const ACCESS_SETTINGS = new Set([ACCESS_POLICY, `${DKG_NS}allowedPeer`]);
/** What a root-scoped asset consists of, besides its parts. */
const COMPOSITION = new Set([BATCH_ID, ...['rootEntity', 'entity', 'subGraphName'].map((name) => DKG_NS + name)]);
/** Every release wrote at least one of these for a member with a private part. */
const PRIVATE_PART = ['privateTripleCount', 'privateMerkleRoot'].map((name) => DKG_NS + name);
const META_GRAPH = /^did:dkg:context-graph:.+\/_meta$/;

/** Its own publish gives a root-scoped asset one sub-graph at most. */
const MAX_SUB_GRAPHS = 32;
const ASSETS_PER_QUERY = 128;

/** Whether a subject is the metadata of a part of `ual`: `<ual>/<number>`, one segment more than an asset has. */
export function isPartOfRootScopedAsset(subject: string, ual: string): boolean {
  return subject.startsWith(`${ual}/`) && /^did:dkg:[^/]+\/[^/]+\/[^/]+\/\d+$/.test(subject);
}

/** Whether a row has the batch id that the asset's address has: its last part, or its author and number in one. */
function isBatchIdOfAddress({ subject, predicate, object }: Quad): boolean {
  const [, author, number] = /^did:dkg:[^/]+\/(0x[0-9a-fA-F]{40})\/(\d+)$/.exec(subject) ?? [];
  if (predicate !== BATCH_ID || author === undefined || number === undefined) return false;
  const id = /^"(\d+)"/.exec(object)?.[1];
  return id === number || id === String((BigInt(author) << 96n) | BigInt(number));
}

/**
 * The rows of a message or a page that the store takes as metadata of root-scoped assets.
 *
 * A node takes no access settings of such assets from others. An asset with a policy here also keeps its composition:
 * it is this node's own, or an earlier release stored its policy. Rows with an owner are taken. They name the node to
 * ask, and one owner more can only close an asset.
 */
export async function admitRootScopedMetadata(store: TripleStore, quads: Quad[], options?: QueryOptions): Promise<Quad[]> {
  const inMetadata = quads.filter(({ graph }) => META_GRAPH.test(graph));
  if (inMetadata.length === 0) return quads;
  /** The assets whose composition a row is about. One that makes an asset a part of another is about both. */
  const assetsOf = (quad: Quad): string[] => {
    if (quad.predicate === PART_OF) return [quad.subject, quad.object];
    return COMPOSITION.has(quad.predicate) && !isBatchIdOfAddress(quad) ? [quad.subject] : [];
  };
  const left = new Set(inMetadata.filter(({ predicate }) => ACCESS_SETTINGS.has(predicate)));
  for (const graph of new Set(inMetadata.map((quad) => quad.graph))) {
    const rows = inMetadata.filter((quad) => quad.graph === graph);
    const assets = [...new Set(rows.flatMap(assetsOf))].filter(isSafeIri);
    const settled = new Set<string>();
    for (let at = 0; at < assets.length; at += ASSETS_PER_QUERY) {
      const these = `VALUES ?asset { ${assets.slice(at, at + ASSETS_PER_QUERY).map((asset) => `<${asset}>`).join(' ')} }`;
      // Both branches have the list. With one list in front of them, a store compares it with every policy of the graph.
      // sparql-scan-allow: R4 -- one metadata graph; ?asset is VALUES-bound to at most 128 exact subjects
      const found = await store.query(
        `SELECT DISTINCT ?asset WHERE { GRAPH <${assertSafeIri(graph)}> {
          { ${these} ?asset <${ACCESS_POLICY}> ?policy }
          UNION { ${these} ?asset <${PART_OF}> ?whole . ?whole <${ACCESS_POLICY}> ?policy }
        } }`,
        { ...options, source: 'publisher.rootScopedMetadata.admit' },
      );
      if (found.type !== 'bindings') throw new Error('Cannot read the metadata of the root-scoped assets in a message');
      for (const row of found.bindings) settled.add(row['asset']!);
    }
    if (settled.size > 0) for (const quad of rows) if (assetsOf(quad).some((asset) => settled.has(asset))) left.add(quad);
  }
  return left.size === 0 ? quads : quads.filter((quad) => !left.has(quad));
}

/** See {@link readStoredAsset}. */
export async function keepsRootScopedMetadata(
  store: TripleStore,
  contextGraphId: string,
  ual: string,
  options?: QueryOptions,
): Promise<boolean> {
  return (await readStoredAsset(store, { contextGraphId, metaGraph: contextGraphMetaUri(contextGraphId), ual }, options)).keepsMetadata;
}

/**
 * The version that the store has of an asset, and whether the asset's metadata stays as it is.
 *
 * A root-scoped asset has no versions, and its private part is only on the node that published it. That node keeps the
 * metadata of its own publish.
 */
export async function readStoredAsset(
  store: TripleStore,
  { contextGraphId, metaGraph, ual }: { readonly contextGraphId: string; readonly metaGraph: string; readonly ual: string },
  options?: QueryOptions,
): Promise<{ version: bigint | undefined; keepsMetadata: boolean }> {
  const metadata = `GRAPH <${assertSafeIri(metaGraph)}>`;
  const asset = `<${assertSafeIri(ual)}>`;
  const found = await store.query(
    `SELECT ?version ?policy WHERE { ${metadata} {
      { ${asset} <${DKG_NS}assertionVersion> ?version }
      UNION { ${asset} <${ACCESS_POLICY}> ?policy }
      UNION { ${asset} <${PART_OF}> ?whole . ?whole <${ACCESS_POLICY}> ?policy }
    } }`,
    options,
  );
  const rows = found.type === 'bindings' ? found.bindings : [];
  const version = greatestAssertionVersion(decodeAssertionVersions(rows.filter((row) => row['version']), ual));
  // One query for nearly every asset: only a root-scoped one has a policy and no version.
  if (version !== undefined || rows.length === 0) return { version, keepsMetadata: false };

  const named = await store.query(
    `SELECT DISTINCT ?name WHERE { ${metadata} {
      { ${asset} <${DKG_NS}subGraphName> ?name } UNION { ${asset} <${PART_OF}> ?whole . ?whole <${DKG_NS}subGraphName> ?name }
    } } LIMIT ${MAX_SUB_GRAPHS + 1}`,
    options,
  );
  const names = named.type === 'bindings' ? named.bindings.map(({ name }) => rdfLiteralBody(name!, { plainQuoted: true }) ?? name!) : [];
  if (names.length > MAX_SUB_GRAPHS) return { version, keepsMetadata: true };
  const privateGraphs = [
    contextGraphPrivateUri(contextGraphId),
    ...names.map((name) => contextGraphSubGraphPrivateUri(contextGraphId, name)),
  ].filter(isSafeIri);
  // Each way from the asset to a private triple is a join of its own, so that no engine starts with the private graph.
  const ways = privateGraphs.flatMap((graph) => PRIVATE_PART.flatMap((privatePart) => [
    `${asset} <${DKG_NS}rootEntity> ?member ; <${privatePart}> ?value`,
    `?part <${PART_OF}> ${asset} ; <${DKG_NS}rootEntity> ?member ; <${privatePart}> ?value`,
  ]).map((member) => `{ ${metadata} { ${member} } GRAPH <${graph}> { ?member ?predicate ?object } }`));
  const held = await store.query(`ASK { ${ways.join(' UNION ')} }`, options);
  return { version, keepsMetadata: held.type === 'boolean' && held.value };
}
