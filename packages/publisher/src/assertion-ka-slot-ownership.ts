// SPDX-License-Identifier: Apache-2.0
import { assertSafeIri, contextGraphMetaUri, escapeSparqlLiteral, toAgentDid } from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';

/** Shared-store creation lock: two lifecycle names cannot claim one graph. */
export function assertionAllocationLockKey(contextGraphId: string, author: string, subGraphName?: string): string {
  return `assertion-allocation:${JSON.stringify([contextGraphId, subGraphName ?? '', author.toLowerCase()])}`;
}

/** Must run under the allocation lock, before changing either draft's metadata. */
export async function assertKaSlotOwnershipAvailable(
  store: TripleStore,
  contextGraphId: string,
  author: string,
  lifecycleSubject: string,
  number: bigint,
  reservedUal: string,
  subGraphName?: string,
): Promise<void> {
  const lifecycle = assertSafeIri(lifecycleSubject);
  const canonical = escapeSparqlLiteral(reservedUal.toLowerCase());
  // The physical graph key omits the chain namespace. Older entries may only carry a UAL.
  const suffix = escapeSparqlLiteral(`/${author.toLowerCase()}/${number}`);
  const authorDid = escapeSparqlLiteral(toAgentDid(author).toLowerCase());
  // Both current and older lifecycle metadata record these coordinates; a
  // lifecycle URI prefix cannot distinguish a root author from a subgraph.
  const subgraphScope = subGraphName
    ? `?owner <http://dkg.io/ontology/subGraphName> "${escapeSparqlLiteral(subGraphName)}" .`
    : 'FILTER NOT EXISTS { ?owner <http://dkg.io/ontology/subGraphName> ?subgraph }';
  const result = await store.query(`SELECT ?owner WHERE {
    GRAPH <${assertSafeIri(contextGraphMetaUri(contextGraphId))}> {
      {
        ?owner <http://dkg.io/ontology/reservedUal> ?ual .
        FILTER(LCASE(STR(?ual)) = "${canonical}" || STRENDS(LCASE(STR(?ual)), "${suffix}"))
      } UNION {
        VALUES ?number { "${number}"^^<http://www.w3.org/2001/XMLSchema#integer> "${number}" }
        ?owner <http://dkg.io/ontology/kaId> ?number ;
               <http://www.w3.org/ns/prov#wasAttributedTo> ?author .
        FILTER(LCASE(STR(?author)) = "${authorDid}")
      }
      ${subgraphScope}
      FILTER(?owner != <${lifecycle}>)
    }
  } LIMIT 1`);
  if (result.type !== 'bindings') {
    throw Object.assign(new Error('Cannot verify KA slot ownership'), { code: 'KA_SLOT_OWNERSHIP_UNAVAILABLE' });
  }
  if (result.bindings.length !== 0) {
    throw Object.assign(new Error('KA slot is already owned by another lifecycle'), { code: 'KA_SLOT_ALREADY_CLAIMED' });
  }
}
