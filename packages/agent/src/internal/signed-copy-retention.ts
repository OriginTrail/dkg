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
  computeFlatKCRootV10,
  storageAckOperationId,
  workspacePublicQuadsDigest,
} from '@origintrail-official/dkg-publisher';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';

import { stripLiteral } from '../dkg-agent-utils.js';

const DKG = 'http://dkg.io/ontology/';

/**
 * Whether `readCopy` returns a copy of the asset that this node signed for and
 * has not yet seen published here. The copy is read only if there is a signed one.
 *
 * The recorded digest is of the exact text of the rows, and a store may return
 * a value in another spelling (`1.0` as `1`, a time without its milliseconds).
 * So a copy also counts when it has the Merkle root that was signed: together
 * with the asset and its version that root makes up the operation's id.
 */
export async function holdsOwedSignedCopyV1(
  store: TripleStore,
  contextGraphId: string,
  kaUal: string,
  readCopy: () => Promise<Quad[]>,
): Promise<boolean> {
  const ka = `<${assertSafeIri(kaUal)}>`;
  // Every pattern names the asset itself, and the two marks are asked for
  // outside the ledger pattern. With the asset as a variable and the marks
  // inside, Oxigraph's time grows with the square of the ledger. The versions
  // are compared one level up from their graph, because Blazegraph does not
  // hand `?version` further down.
  const result = await store.query(
    `SELECT DISTINCT ?digest ?operationId ?version ?privateRoot WHERE {
      GRAPH <${assertSafeIri(contextGraphSharedMemoryMetaUri(contextGraphId))}> {
        ?op <${DKG}kaUal> ${ka} ; <${DKG}publicQuadsDigest> ?digest ; <${DKG}shareOperationId> ?operationId .
        OPTIONAL { ?op <${DKG}privateMerkleRoot> ?privateRoot }
      }
      GRAPH <${STORAGE_ACK_LEDGER_GRAPH}> {
        ?op <${LEDGER.signedAt}> ?signedAt ; <${LEDGER.kaUal}> ${ka} ; <${LEDGER.assertionVersion}> ?version .
      }
      FILTER NOT EXISTS { GRAPH <${STORAGE_ACK_LEDGER_GRAPH}> { ?op <${LEDGER.unregisteredAt}> ?unregisteredAt } }
      FILTER NOT EXISTS { GRAPH <${STORAGE_ACK_LEDGER_GRAPH}> { ?op <${LEDGER.supersededAt}> ?supersededAt } }
      FILTER NOT EXISTS {
        GRAPH <${assertSafeIri(contextGraphMetaUri(contextGraphId))}> {
          ${ka} <${DKG}status> "confirmed" ; <${DKG}assertionVersion> ?confirmedVersion .
        }
        FILTER(?confirmedVersion >= ?version)
      }
    }`,
    { source: 'rfc64-public-catalog-signed-copy' },
  );
  if (result.type !== 'bindings') throw new Error('signed-copy lookup returned no rows form');
  if (result.bindings.length === 0) return false;
  const quads = await readCopy();
  const digest = workspacePublicQuadsDigest(quads);
  return result.bindings.some((row) => stripLiteral(row.digest!) === digest
    || stripLiteral(row.operationId!) === storageAckOperationId(
      kaUal,
      stripLiteral(row.version!),
      computeFlatKCRootV10(quads, row.privateRoot === undefined ? [] : [ethers.getBytes(stripLiteral(row.privateRoot))]),
    ));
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
