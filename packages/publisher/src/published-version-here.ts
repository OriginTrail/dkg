// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import {
  MemoryLayer, assertSafeIri, contextGraphMetaUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { computeFlatKCRootV10 } from './merkle.js';

/**
 * The published version of an asset that this node holds.
 *
 * Shared memory is the place of work that is not published. A copy of the published version can still be on its way
 * there from another node after it was cleared away here. Each lane that stores shares asks for this first, in a
 * query that it makes anyway, and stores neither that copy nor an older version.
 */
export interface PublishedVersionHere {
  /** The latest confirmed version. */
  readonly version: bigint;
  /** Missing when the metadata names none, or several: then no content is known to be the published one. */
  readonly merkleRoot?: string;
}

const DKG = 'http://dkg.io/ontology/';

export const PUBLISHED_VERSION_VARIABLES = '?published ?publishedRoot';

/** Whether this node holds this published version of the asset, or a later one. */
export async function holdsPublishedVersion(
  store: TripleStore, contextGraphId: string, kaUal: string, atLeast: bigint, source: string,
): Promise<boolean> {
  const published = await store.query(
    `ASK { GRAPH <${contextGraphMetaUri(contextGraphId)}> {
        <${kaUal}> <${DKG}status> "confirmed" ;
          <${DKG}assertionVersion> ?version .
        FILTER(?version >= ${atLeast})
      } }`,
    { source },
  );
  return published.type === 'boolean' && published.value;
}

export async function readPublishedVersionHere(
  store: TripleStore, contextGraphId: string, kaUal: string, source: string,
): Promise<PublishedVersionHere | undefined> {
  const read = await store.query(`SELECT ${PUBLISHED_VERSION_VARIABLES} WHERE { ${publishedVersionPattern(contextGraphId, kaUal)} }`, { source });
  return read.type === 'bindings' ? publishedVersionFromRows(read.bindings) : undefined;
}

/** Binds `PUBLISHED_VERSION_VARIABLES`, also as a part of a UNION. Reads the rows of this one asset. */
export function publishedVersionPattern(contextGraphId: string, kaUal: string): string {
  const ual = `<${assertSafeIri(kaUal)}>`;
  return `GRAPH <${assertSafeIri(contextGraphMetaUri(contextGraphId))}> { ${ual} <${DKG}status> "confirmed" ; `
    + `<${DKG}assertionVersion> ?published . OPTIONAL { ${ual} <${DKG}merkleRoot> ?publishedRoot } }`;
}

const lexical = (term: string | undefined): string => /^"([^"]*)"/.exec(term ?? '')?.[1] ?? '';

/** Undefined when no version is confirmed here. */
export function publishedVersionFromRows(rows: readonly Record<string, string | undefined>[]): PublishedVersionHere | undefined {
  const versionOf = (row: Record<string, string | undefined>) => {
    const text = lexical(row['published']);
    return /^\d+$/.test(text) ? BigInt(text) : undefined;
  };
  const version = rows.map(versionOf).reduce((latest, next) => (next !== undefined && (latest === undefined || next > latest) ? next : latest), undefined);
  if (version === undefined) return undefined;
  const roots = new Set(rows.filter(row => versionOf(row) === version && row['publishedRoot'] !== undefined)
    .map(row => lexical(row['publishedRoot']).toLowerCase().replace(/^(?!0x)/, '0x')));
  return { version, ...(roots.size === 1 ? { merkleRoot: [...roots][0]! } : {}) };
}

/** An asset's content as it is offered to shared memory. */
export interface OfferedShareContent {
  readonly contextGraphId: string;
  readonly subGraphName?: string;
  readonly kaUal: string;
  readonly assertionVersion: string;
  readonly publicTriples: number;
  readonly merkleRoot: () => Uint8Array;
  /** Set to ask as well that this head has no row: a part of a head is left for the lane to write over. */
  readonly noHead?: { readonly metaGraph: string; readonly headSubject: string };
}

/**
 * Whether what is offered is the published version, Verified Memory holds its content, and shared memory has none of
 * the asset. Other content with the same number is not the published version: its author can have shared it while the
 * publication waited for the chain. The store is asked only for content that has the published root.
 */
export async function isPublishedContentHere(
  store: TripleStore, published: PublishedVersionHere | undefined, offered: OfferedShareContent, source: string,
): Promise<boolean> {
  if (published?.merkleRoot === undefined || published.version !== BigInt(offered.assertionVersion)
    || published.merkleRoot !== ethers.hexlify(offered.merkleRoot())) return false;
  const scope = createGraphKnowledgeAssetScope(offered.kaUal, offered.assertionVersion);
  const graphOf = (layer: MemoryLayer.VerifiableMemory | MemoryLayer.SharedWorkingMemory) =>
    assertSafeIri(knowledgeAssetLayerGraphUri(offered.contextGraphId, layer, scope, offered.subGraphName));
  const head = offered.noHead && `UNION { SELECT ?left WHERE { GRAPH <${assertSafeIri(offered.noHead.metaGraph)}> { `
    + `<${assertSafeIri(offered.noHead.headSubject)}> ?left ?ho } } LIMIT 1 }`;
  const read = await store.query(
    `SELECT ?triples ?left WHERE { { SELECT (COUNT(*) AS ?triples) WHERE { GRAPH <${graphOf(MemoryLayer.VerifiableMemory)}> { ?s ?p ?o } } } `
    + `UNION { SELECT ?left WHERE { GRAPH <${graphOf(MemoryLayer.SharedWorkingMemory)}> { ?left ?sp ?so } } LIMIT 1 } ${head ?? ''} }`,
    { source },
  );
  const rows = read.type === 'bindings' ? read.bindings : [];
  return rows.every(row => row['left'] === undefined)
    && rows.some(row => row['triples'] !== undefined && Number(lexical(row['triples'])) === offered.publicTriples);
}

/** The root that a share's content has once it is published. */
export const shareContentRoot = (publicQuads: readonly Quad[], privateMerkleRoot: Uint8Array | undefined): Uint8Array =>
  computeFlatKCRootV10(publicQuads.map(quad => ({ ...quad, graph: '' })), privateMerkleRoot?.length ? [privateMerkleRoot] : []);
