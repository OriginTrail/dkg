// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { assertSafeIri, parseReadGraphIri, readGraphStateGraphIri, type ReadGraphKey } from '@origintrail-official/dkg-core';
import { mayHoldManyAssets } from './membership.js';
import { READ_GRAPH_STATE_PREDICATES } from './state.js';

/**
 * Replace a read graph's revision stamp when the write between `before` and
 * `after` fills an empty member or empties one, and only then. `touched` holds
 * the write's graphs that are members of the read graph. All operations run in
 * the same transaction as the caller's write.
 */
export function memberRevisionChange(readGraph: string, touched: readonly string[], serialUpdates = true): { before: string[]; after: string[] } {
  if (!touched.length) return { before: [], after: [] };
  const key = parseReadGraphIri(readGraph);
  if (!key) throw new Error(`Invalid read graph: ${readGraph}`);
  const state = `<${assertSafeIri(readGraphStateGraphIri(key.scope.contextGraphId))}>`;
  const subject = `<${assertSafeIri(readGraph)}>`;
  const revision = `<${READ_GRAPH_STATE_PREDICATES.memberRevision}>`;
  // Delete only witnesses visible in this transaction. Concurrent writers insert distinct
  // witnesses; a later writer that observes both compacts them into one fresh witness.
  const replace = (condition = '') => `DELETE { GRAPH ${state} { ${subject} ${revision} ?old } }
INSERT { GRAPH ${state} { ${subject} ${revision} "${randomUUID()}" } }
WHERE { GRAPH ${state} { ${subject} ${revision} ?old } ${condition} }`;
  // A concurrent deletion can invalidate an insert's belief that its member was nonempty.
  // Snapshot backends therefore fence every maintained write, without presence markers.
  if (!serialUpdates) return { before: [], after: [replace()] };
  const marker = `<urn:dkg:member-presence:${randomUUID()}>`;
  const present = memberPresencePattern(memberPresencePlan(key, touched));
  const remembered = `GRAPH ${state} { ${subject} ${marker} ?member }`;
  return {
    before: [`INSERT { ${remembered} } WHERE { ${present} }`],
    // Each side names a member once, so one counted once was empty on the other side of the write.
    after: [replace(`{ SELECT ?member WHERE { ${present} UNION { ${remembered} } } GROUP BY ?member HAVING (COUNT(*) = 1) }`),
      `DELETE WHERE { ${remembered} }`],
  };
}

/**
 * The most members that a write reads on their own for one read graph. Within
 * one check, their cost grows faster than their number: 200 of them take
 * seconds. It is no limit for the whole write: each read graph has a stamp of
 * its own and so a check of its own. A write to several sub-graphs reads up to
 * this many members for each of them, and again for the whole context graph.
 */
const MAX_READ_ALONE_PER_READ_GRAPH = 16;

/** How a write asks which members of one read graph hold a triple. Each member is in one of the two lists, once. */
export interface MemberPresencePlan {
  /** Members that are read up to their first triple, each by a sub-select of its own. */
  readonly alone: readonly string[];
  /** Members that share one `EXISTS`, which reads them whole. */
  readonly together: readonly string[];
}

/**
 * A graph that many assets share can hold millions of triples, so it is read
 * alone. That takes about 5 ms, so the members that hold one asset each are read
 * together, which costs far less for small ones. A member that is the write's
 * only one is always read alone. Of more than {@link MAX_READ_ALONE_PER_READ_GRAPH}
 * shared graphs, those with the shortest names are, which puts the root graph
 * first. `touched` may name a member more than once; the plan does not.
 */
export function memberPresencePlan(key: ReadGraphKey, touched: readonly string[]): MemberPresencePlan {
  const members = [...new Set(touched)];
  const alone = members.length === 1 ? members : members.filter((graph) => mayHoldManyAssets(key, graph))
    .sort((a, b) => a.length - b.length).slice(0, MAX_READ_ALONE_PER_READ_GRAPH);
  return { alone, together: members.filter((graph) => !alone.includes(graph)) };
}

/**
 * A group pattern that binds `?member` once to each planned member that holds a
 * triple. For an `EXISTS`, Blazegraph reads every triple of the member, while
 * every other write waits. A sub-select names its graph as a constant: a `LIMIT`
 * in one sub-select for several would stop at the first member. Blazegraph's
 * `filterExists` query hint bounds this read in a query, but not in an update.
 */
export function memberPresencePattern({ alone, together }: MemberPresencePlan): string {
  const iri = (graph: string) => `<${assertSafeIri(graph)}>`;
  const groups = alone.map((graph) =>
    `{ SELECT (${iri(graph)} AS ?member) WHERE { GRAPH ${iri(graph)} { ?memberSubject ?memberPredicate ?memberObject } } LIMIT 1 }`);
  if (together.length > 0) {
    groups.push(`{ VALUES ?member { ${together.map(iri).join(' ')} } FILTER EXISTS { GRAPH ?member { ?memberSubject ?memberPredicate ?memberObject } } }`);
  }
  return groups.join(' UNION ');
}
