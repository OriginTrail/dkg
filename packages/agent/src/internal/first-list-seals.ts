// SPDX-License-Identifier: Apache-2.0
import {
  ASSERTION_SEAL_PREDICATES, buildCatalogAssertionScopeV1, type AuthorCatalogScopeV1,
} from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';

import { failRfc64PublicCatalogNativeV1 as fail } from '../rfc64/public-catalog-native-errors-v1.js';

const RESPONSE_BYTES_PER_SEAL = 1024;
const MIN_RESPONSE_BYTES = 1024 * 1024;

/**
 * A receiver takes the first list of a scope only if every seal of the author
 * that is here is at one of the `allowed` places: those of the listed rows, and
 * those of rows that ended before the graph was registered. Together they can
 * be more than one list has rows, so the read goes by their number.
 */
export async function assertNoOmittedAuthorSealsV1(
  store: TripleStore, scope: Readonly<AuthorCatalogScopeV1>, allowed: ReadonlySet<string>,
): Promise<void> {
  const metaGraph = `did:dkg:context-graph:${buildCatalogAssertionScopeV1(scope)}/_meta`;
  // One more than allowed is enough to find one that is not.
  const limit = allowed.size + 1;
  let sealSubjects;
  try {
    sealSubjects = await store.query(
      `SELECT DISTINCT ?s WHERE { GRAPH <${metaGraph}> { `
        + `?s <${ASSERTION_SEAL_PREDICATES.AUTHOR_ADDRESS}> `
        + `${JSON.stringify(scope.authorAddress)} } } `
        + `LIMIT ${limit}`,
      {
        source: 'rfc64-cold-bootstrap-namespace-proof',
        maxResponseBytes: Math.max(MIN_RESPONSE_BYTES, limit * RESPONSE_BYTES_PER_SEAL),
      },
    );
  } catch (cause) {
    fail(
      'catalog-native-receiver-history',
      'cold bootstrap could not prove the author-seal namespace is exact',
      cause,
    );
  }
  if (
    sealSubjects.type !== 'bindings'
    || sealSubjects.bindings.some(({ s }) => typeof s !== 'string' || !allowed.has(s))
  ) {
    fail(
      'catalog-native-receiver-history',
      'cold bootstrap found author-seal materialization omitted by the fetched exact head',
    );
  }
}
