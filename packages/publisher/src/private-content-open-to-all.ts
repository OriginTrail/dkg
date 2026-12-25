// SPDX-License-Identifier: Apache-2.0
import { assertSafeIri, contextGraphMetaUri, type EventBus } from '@origintrail-official/dkg-core';
import { LOCAL_TRUSTED_KA_CONTROLS_GRAPH, type QueryOptions, type TripleStore } from '@origintrail-official/dkg-storage';
import { AccessHandler } from './access-handler.js';
import { rdfLiteralLexicalValue } from './graph-metadata-envelope.js';
import { RESERVED_UAL_PRED } from './metadata.js';

const DKG = 'http://dkg.io/ontology/';
/** Leaves some of the store's ordinary slots to other work. */
const CHECKED_AT_ONCE = 2;

/** A Knowledge Asset whose private part this node gives to every peer that asks for it. */
export interface PrivateContentOpenToAll {
  readonly ual: string;
  readonly contextGraphId: string;
  readonly subGraphName?: string;
  /** The name it was written under, if the node has exactly one for it. */
  readonly name?: string;
  readonly state: 'published' | 'shared';
  /** Missing for a root-scoped asset. */
  readonly assertionVersion?: string;
  readonly privateTripleCount: number;
}

export interface PrivateContentOpenToAllPage {
  readonly assets: readonly PrivateContentOpenToAll[];
  /** Assets that may belong in the list, but whose stored data could not be read. */
  readonly unchecked: ReadonlyArray<{ readonly ual: string; readonly reason: string }>;
  /** Start of the next page, also after a page without assets. Missing on the last page. */
  readonly nextCursor?: string;
}

export interface PrivateContentOpenToAllRequest {
  readonly store: TripleStore;
  readonly eventBus: EventBus;
  /** The chain in the UALs of this node's assets. */
  readonly chainId: string;
  /** How many assets to check for this page. It can list fewer. */
  readonly pageSize: number;
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}

/**
 * List the assets whose private part this node gives to every peer that asks for it. Reads only.
 *
 * A query finds the assets that can be among them. Whether one is, the access handler decides, as it does for a request.
 */
export async function listPrivateContentOpenToAll(request: PrivateContentOpenToAllRequest): Promise<PrivateContentOpenToAllPage> {
  const { store, pageSize, signal } = request;
  const options: QueryOptions = { source: 'publisher.privateContentOpenToAll', ...(signal ? { signal } : {}) };
  const handler = new AccessHandler(store, request.eventBus);
  const found = await store.query(candidatesQuery(request), options);
  const candidates = found.type === 'bindings' ? found.bindings.map((row) => row['ual']!) : [];
  const page = candidates.slice(0, pageSize);
  // A store can return an asset twice that two branches of the query found.
  const toCheck = [...new Set(page)];

  const assets: PrivateContentOpenToAll[] = [];
  const unchecked: Array<{ ual: string; reason: string }> = [];
  for (let start = 0; start < toCheck.length; start += CHECKED_AT_ONCE) {
    signal?.throwIfAborted();
    await Promise.all(toCheck.slice(start, start + CHECKED_AT_ONCE).map(async (ual) => {
      try {
        const asset = await handler.privateContentOpenToAll(ual);
        if (asset) assets.push({ ...asset, ...await nameOf(store, asset, options) });
      } catch (error) {
        signal?.throwIfAborted();
        unchecked.push({ ual, reason: error instanceof Error ? error.message : String(error) });
      }
    }));
  }
  const byUal = (left: { ual: string }, right: { ual: string }) => (left.ual < right.ual ? -1 : 1);
  return {
    assets: assets.sort(byUal),
    unchecked: unchecked.sort(byUal),
    ...(candidates.length > pageSize ? { nextCursor: page.at(-1)! } : {}),
  };
}

/**
 * The assets with a private part and a "public" policy in the place where the access handler reads it: in this node's
 * settings, under the asset (saved by releases before 10.2.6) or under the graph of the private part, and for a
 * root-scoped asset in its metadata.
 *
 * A root-scoped asset need not have a `privateMerkleRoot` row: the handler looks for the private triples of its members
 * and works the root out itself. So the triples count as well. EXISTS asks for them member by member. As a joined
 * UNION, Oxigraph reads the whole store for them.
 */
function candidatesQuery({ chainId, pageSize, cursor }: PrivateContentOpenToAllRequest): string {
  const settings = `GRAPH <${LOCAL_TRUSTED_KA_CONTROLS_GRAPH}>`;
  // sparql-scan-allow: R2 -- an EXISTS probe with ?member bound by the row, so the store looks up only that subject
  return `SELECT DISTINCT ?ual WHERE {
    {
      ${settings} { ?entry <${DKG}accessPolicy> "public" ; <${DKG}kaUal> ?ual }
      GRAPH ?metaGraph { ?ual <${DKG}privateMerkleRoot> ?privateRoot }
    } UNION {
      ${settings} { ?record <${DKG}accessPolicy> "public" }
      FILTER(CONTAINS(STR(?record), "/_private/"))
      BIND(IRI(CONCAT("${assertSafeIri(`did:dkg:${chainId}/`)}",
        STRBEFORE(STRAFTER(STR(?record), "/_private/"), "/assertions/"))) AS ?ual)
    } UNION {
      GRAPH ?metaGraph {
        { ?ual <${DKG}accessPolicy> "public" } UNION { ?ual <${DKG}partOf> ?whole . ?whole <${DKG}accessPolicy> "public" }
        ?ual <${DKG}rootEntity> ?member .
      }
      FILTER(EXISTS { GRAPH ?metaGraph { ?ual <${DKG}privateMerkleRoot> ?privateRoot } }
        || EXISTS { GRAPH ?privateGraph { ?member ?predicate ?value } FILTER(STRENDS(STR(?privateGraph), "/_private")) })
    }
    FILTER(isIRI(?ual)${cursor === undefined ? '' : ` && STR(?ual) > "${assertSafeIri(cursor)}"`})
  } ORDER BY ?ual LIMIT ${pageSize + 1}`;
}

async function nameOf(
  store: TripleStore, { ual, contextGraphId }: PrivateContentOpenToAll, options: QueryOptions,
): Promise<{ name?: string }> {
  const result = await store.query(
    `SELECT DISTINCT ?name WHERE { GRAPH <${assertSafeIri(contextGraphMetaUri(contextGraphId))}> {
      ?lifecycle <${RESERVED_UAL_PRED}> "${assertSafeIri(ual)}" ; <${DKG}assertionName> ?name
    } } LIMIT 2`,
    options,
  );
  const [row, another] = result.type === 'bindings' ? result.bindings : [];
  const name = another || !row?.['name'] ? undefined : rdfLiteralLexicalValue(row['name']);
  return name === undefined ? {} : { name };
}
