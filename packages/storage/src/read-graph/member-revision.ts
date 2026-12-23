// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import {
  MemoryLayer, assertSafeIri, memoryLayerSlug, parseReadGraphIri, readGraphStateGraphIri, type ReadGraphKey,
} from '@origintrail-official/dkg-core';
import { READ_GRAPH_STATE_PREDICATES } from './state.js';

/**
 * Replace a read graph's revision stamp when the write between `before` and
 * `after` fills an empty member or empties one, and only then. `touched` holds
 * the write's graphs that are members of the read graph. All operations run in
 * the same transaction as the caller's write.
 */
export function memberRevisionChange(readGraph: string, touched: readonly string[], serialUpdates = true): { before: string[]; after: string[] } {
  const members = [...new Set(touched)];
  if (!members.length) return { before: [], after: [] };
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
  const present = memberPresencePattern(memberPresencePlan(key, members));
  const remembered = `GRAPH ${state} { ${subject} ${marker} ?member }`;
  return {
    before: [`INSERT { ${remembered} } WHERE { ${present} }`],
    // Each side names a member once, so one counted once was empty on the other side of the write.
    after: [replace(`{ SELECT ?member WHERE { ${present} UNION { ${remembered} } } GROUP BY ?member HAVING (COUNT(*) = 1) }`),
      `DELETE WHERE { ${remembered} }`],
  };
}

/**
 * Whether many assets can share a member graph, so that it grows with the
 * context graph: a root graph, a per-chain-id data graph, a shared-memory
 * bucket or a verified graph (`_verifiable_memory/{id}`, which can hold any
 * number of batches). Every other member holds one asset, as
 * `{address}/{number}` or `{address}/{name}` after the segment of its layer,
 * and working memory holds no other kind. That segment is the first one that
 * starts with `_`: neither the ID of a context graph with read graphs nor a
 * sub-graph name has one.
 */
function isSharedMember({ layer }: ReadGraphKey, member: string): boolean {
  if (layer === MemoryLayer.WorkingMemory) return false;
  const segment = `/${memoryLayerSlug(layer)}/`;
  const at = member.indexOf(segment);
  return at < 0 || !member.includes('/', at + segment.length);
}

/** The most members that one write reads on their own. Their cost grows faster than their number: 200 of them take seconds. */
const MAX_READ_ALONE = 16;

/** How a write asks which of its members hold a triple. Each member is in one of the two lists. */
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
 * only one is always read alone. Of more than {@link MAX_READ_ALONE} shared
 * graphs, those with the shortest names are, which puts the root graph first.
 */
export function memberPresencePlan(key: ReadGraphKey, members: readonly string[]): MemberPresencePlan {
  const alone = members.length === 1 ? members : members.filter((graph) => isSharedMember(key, graph))
    .sort((a, b) => a.length - b.length).slice(0, MAX_READ_ALONE);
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
