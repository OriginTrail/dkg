// SPDX-License-Identifier: Apache-2.0
import {
  ASSERTION_NAMED_GRAPH_PREFIX, assertionLifecycleUri, assertSafeIri,
  contextGraphAssertionUri, contextGraphMetaUri, escapeSparqlLiteral,
} from '@origintrail-official/dkg-core';
import type { StoreReadLane } from './query-store-read-context.js';

function corrupt(): never {
  throw Object.assign(new Error('Cannot resolve an unambiguous working-memory lifecycle author'),
    { code: 'KA_WM_LIFECYCLE_CORRUPT' });
}

/** Read author spelling and allocation together. A name-keyed legacy graph
 * can exist even when no lifecycle metadata was ever written for it. */
export async function resolveNamedDraft(
  reads: StoreReadLane, graph: string, author: string, name: string, sub?: string,
  inventory: Pick<StoreReadLane, 'listGraphsByPrefix'> = reads,
): Promise<{ storedAuthor: string; kaNumber?: bigint }> {
  const exact = assertSafeIri(assertionLifecycleUri(graph, author, name, sub));
  const meta = assertSafeIri(contextGraphMetaUri(graph));
  const suffix = ':' + name;
  const prefix = exact.slice(0, -author.length - suffix.length);
  const isWallet = /^0x[0-9a-fA-F]{40}$/.test(author);
  // Peer IDs are case-sensitive. Only accept historical case variants of
  // this exact wallet, never a differing graph, subgraph or assertion name.
  // Keep the two alias branches flat for Blazegraph's UNION planner.
  const scope = `
      FILTER(STRSTARTS(STR(?subject), "${escapeSparqlLiteral(prefix)}"))
      FILTER(STRENDS(STR(?subject), "${escapeSparqlLiteral(suffix)}"))
      FILTER(LCASE(STR(?subject)) = "${escapeSparqlLiteral(exact.toLowerCase())}")
    `;
  const alternate = isWallet ? `UNION {
      ?subject <http://dkg.io/ontology/kaId> ?raw .
      ${scope}
    } UNION {
      ?subject <http://dkg.io/ontology/assertionName> "${escapeSparqlLiteral(name)}" .
      FILTER NOT EXISTS { ?subject <http://dkg.io/ontology/kaId> ?allocation }
      ${scope}
    }` : '';
  // Collapse equivalent literal encodings before LIMIT. Keep a malformed
  // allocation visible even when the same subject has a valid number too.
  const result = await reads.query(`SELECT DISTINCT ?subject
    (IF(isLiteral(?raw) && REGEX(STR(?raw), "^[+]?[0-9]+$"),
        REPLACE(STR(?raw), "^[+]?0*([0-9])", "$1"), "invalid") AS ?n) WHERE {
    GRAPH <${meta}> {
      { <${exact}> <http://dkg.io/ontology/kaId> ?raw . BIND(<${exact}> AS ?subject) }
      ${alternate}
    }
  } ORDER BY DESC(?subject = <${exact}>) LIMIT 2`);
  if (result.type !== 'bindings') return corrupt();
  const rows = result.bindings;
  if (!rows.length) return { storedAuthor: author };
  const first = rows[0]!;
  const subject = first.subject;
  if (typeof subject !== 'string' || subject.length !== exact.length
    || !subject.startsWith(prefix) || !subject.endsWith(suffix)) return corrupt();
  const storedAuthor = subject.slice(prefix.length, -suffix.length);
  if (subject !== exact) {
    if (!isWallet || storedAuthor.toLowerCase() !== author.toLowerCase()) return corrupt();
    // Consult the bounded inventory only when falling back, including
    // drafts whose only triples are in a scoped child graph.
    const legacy = contextGraphAssertionUri(graph, author, name, sub);
    const root = await reads.query(`ASK { GRAPH <${assertSafeIri(legacy)}> { ?s ?p ?o } }`);
    if (root.type !== 'boolean') return corrupt();
    const children = legacy + ASSERTION_NAMED_GRAPH_PREFIX;
    if (root.value || (await inventory.listGraphsByPrefix(children)).some(g => g.startsWith(children))) {
      return { storedAuthor: author };
    }
    if (rows.length > 1) return corrupt();
  } else if (rows[1]?.subject === exact) return corrupt();
  if (first.n == null) return { storedAuthor };
  const number = /^"?(\d+)"?(?:\^\^<[^>]+>)?$/.exec(first.n);
  if (!number) return corrupt();
  return { storedAuthor, kaNumber: BigInt(number[1]!) };
}
