// SPDX-License-Identifier: Apache-2.0

/**
 * What the catalog receiver has to know about the copies this node signed a
 * StorageACK for. They sit in the same per-asset shared graph a catalog row
 * writes, and the ledger of signed copies is the only place that names them.
 */

import {
  assertSafeIri,
  contextGraphMetaUri,
  contextGraphSharedMemoryMetaUri,
  contextGraphWorkspaceGraphUri,
  sparqlString,
  type AuthorCatalogScopeV1,
} from '@origintrail-official/dkg-core';
import {
  STORAGE_ACK_LEDGER_GRAPH,
  STORAGE_ACK_LEDGER_PREDICATES as LEDGER,
  workspacePublicQuadsDigest,
} from '@origintrail-official/dkg-publisher';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';

import { stripLiteral } from '../dkg-agent-utils.js';
import { storageAckOwed } from '../storage-ack-retention.js';

const DKG = 'http://dkg.io/ontology/';

/** The digest a signed copy is recorded with, of the rows as the store returns them. */
export function signedCopyDigestV1(quads: readonly Quad[]): string {
  return workspacePublicQuadsDigest(quads);
}

/** Digests of the copies of one asset that this node signed and has not yet seen published here. */
export async function readOwedSignedCopyDigestsV1(
  store: TripleStore,
  contextGraphId: string,
  kaUal: string,
): Promise<ReadonlySet<string>> {
  const result = await store.query(
    `SELECT DISTINCT ?digest WHERE {
      GRAPH <${assertSafeIri(contextGraphSharedMemoryMetaUri(contextGraphId))}> {
        ?op <${DKG}kaUal> <${assertSafeIri(kaUal)}> ; <${DKG}publicQuadsDigest> ?digest .
      }
      ${storageAckOwed({ rootMetaGraph: assertSafeIri(contextGraphMetaUri(contextGraphId)), opVar: '?op', suffix: '' })}
    }`,
    { source: 'rfc64-public-catalog-signed-copy' },
  );
  if (result.type !== 'bindings') throw new Error('signed-copy lookup returned no rows form');
  return new Set(result.bindings.flatMap(({ digest }) => (digest === undefined ? [] : [stripLiteral(digest)])));
}

/**
 * `graphs` and the shared graphs of this author's assets that this node signed.
 * A first catalog of a scope may leave those out, whatever became of the assets.
 */
export async function withSignedCopyGraphsV1(
  store: TripleStore,
  scope: Readonly<AuthorCatalogScopeV1>,
  graphs: ReadonlySet<string>,
): Promise<ReadonlySet<string>> {
  const assets = `did:dkg:${scope.networkId}/${scope.authorAddress}/`;
  const result = await store.query(
    `SELECT DISTINCT ?ka WHERE { GRAPH <${STORAGE_ACK_LEDGER_GRAPH}> {
      ?op <${LEDGER.metaGraph}> <${assertSafeIri(contextGraphSharedMemoryMetaUri(scope.contextGraphId))}> ;
        <${LEDGER.signedAt}> ?signedAt ; <${LEDGER.kaUal}> ?ka .
      FILTER(STRSTARTS(STR(?ka), ${sparqlString(assets)}))
    } }`,
    { source: 'rfc64-public-catalog-signed-copy' },
  );
  if (result.type !== 'bindings') throw new Error('signed-copy lookup returned no rows form');
  const sharedGraphs = `${contextGraphWorkspaceGraphUri(scope.contextGraphId)}/${scope.authorAddress}/`;
  return new Set([
    ...graphs,
    ...result.bindings.flatMap(({ ka }) => (ka === undefined ? [] : [`${sharedGraphs}${ka.slice(assets.length)}`])),
  ]);
}
