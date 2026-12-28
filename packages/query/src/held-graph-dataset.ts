// SPDX-License-Identifier: Apache-2.0
import { graphCandidateIris, type GraphCandidate } from './graph-candidates.js';
import { isSparqlKeyword, type PreparedSparqlQuery, type SparqlLexicalToken } from '@origintrail-official/dkg-rdf-utils/sparql';
import { hasCallerGraphAssignmentsInside } from './sparql-caller-graph-read.js';
import { hasOwnTriplePattern, isSubqueryGroup } from './sparql-graph-block.js';
import { raceAgainstCallerAbort } from './caller-abort.js';
import type { GraphRouteSelection } from './sparql-graph-scope.js';
import { readStoredGraphs } from './explicit-graph-membership.js';
import type { StoreReadLane } from './query-store-read-context.js';

/** Prefix listings already prove presence. Probe fixed route and metadata-derived graphs, in
 * bounded batches, before putting them in an Oxigraph dataset: FROM NAMED would
 * otherwise synthesize missing empty graphs. Authority is checked separately.
 */
export async function heldGraphDataset(
  candidates: readonly GraphCandidate[], catalog: StoreReadLane, signal?: AbortSignal,
): Promise<string[]> {
  signal?.throwIfAborted();
  const held = new Set(await raceAgainstCallerAbort(readStoredGraphs(catalog, graphCandidateIris(candidates.filter(candidate => candidate.origin !== 'inventory'))), signal));
  return graphCandidateIris(candidates.filter(candidate => candidate.origin === 'inventory' || held.has(candidate.graph)));
}

/** Confirmed absence is distinct from an unresolved empty list that may use legacy fallback. */
export async function heldGraphSelection(
  candidates: readonly GraphCandidate[], catalog: StoreReadLane, signal?: AbortSignal,
): Promise<GraphRouteSelection> {
  const held = await heldGraphDataset(candidates, catalog, signal);
  const absentGraph = candidates[0]?.graph;
  return held.length || absentGraph === undefined ? held : { kind: 'empty', absentGraph };
}

function isSymbol(token: SparqlLexicalToken | undefined, value: string): boolean {
  return token?.kind === 'symbol' && token.logicalValue === value;
}

/** Deeper groups conservatively require a presence lookup rather than unbounded analysis. */
const MAX_STORED_TRIPLE_DEPTH = 16;

/** Whether the `{` at `index` opens a plain nested group (or the first branch of a UNION), not a group of another construct. */
function opensPlainGroup(scope: PreparedSparqlQuery, index: number): boolean {
  const { tokens } = scope.prepared;
  const before = tokens[index - 1];
  if (isSymbol(before, '{') || isSymbol(before, '}') || isSymbol(before, '.')) return true;
  // `)` ends a BIND, a FILTER or a collection, or the variables of VALUES, whose data follow.
  if (isSymbol(before, ')')) return !isSparqlKeyword(tokens, (scope.structure.parentheses.matchingTokenIndexes[index - 1] ?? 0) - 1, 'VALUES');
  // OPTIONAL, MINUS, EXISTS, UNION and SILENT come before a group that is read on other terms.
  if (!before || before.kind === 'word') return false;
  // A term ends a triples block, unless it names a GRAPH, a SERVICE or a VALUES variable.
  return !['GRAPH', 'SERVICE', 'SILENT', 'VALUES'].some(keyword => isSparqlKeyword(tokens, index - 2, keyword));
}

/**
 * Whether every solution of the group between these braces reads a stored triple
 * of the graph it is read in: a triple pattern of its own, or a nested group, or
 * every branch of a UNION, that does. OPTIONAL, MINUS, EXISTS, a nested GRAPH
 * (another graph) and a subquery prove nothing for it.
 */
function readsStoredTriple(scope: PreparedSparqlQuery, opening: number, closing: number, depth = 0): boolean {
  if (hasOwnTriplePattern(scope, opening, closing)) return true;
  if (depth >= MAX_STORED_TRIPLE_DEPTH || isSubqueryGroup(scope, opening)) return false;
  const { tokens } = scope.prepared;
  const braces = scope.structure.braces.matchingTokenIndexes;
  const own = scope.structure.braces.depthBefore[opening] + 1;
  for (let index = opening + 1; index < closing; index++) {
    if (scope.structure.braces.depthBefore[index] !== own || !isSymbol(tokens[index], '{') || !opensPlainGroup(scope, index)) continue;
    let everyBranch = true;
    for (let branch = index; ; branch = index + 2) {
      const end = braces[branch] ?? -1;
      if (end <= branch || end >= closing) return false;
      everyBranch = readsStoredTriple(scope, branch, end, depth + 1) && everyBranch;
      index = end;
      if (!isSparqlKeyword(tokens, index + 1, 'UNION') || !isSymbol(tokens[index + 2], '{')) break;
    }
    if (everyBranch) return true;
  }
  return false;
}

/** Probe for tripleless blocks and assignment rewrites whose branches can multiply rows. */
export function requiresHeldGraphDataset(scope: PreparedSparqlQuery): boolean {
  if (scope.hasGraphClause && hasCallerGraphAssignmentsInside(scope)) return true;
  if (scope.hasGraphClause) return scope.graphTargets.some(target => {
    if (target.kind === 'invalid') return false;
    const opening = target.targetTokenIndex + 1;
    const closing = scope.structure.braces.matchingTokenIndexes[opening] ?? -1;
    return closing > opening && !readsStoredTriple(scope, opening, closing);
  });
  return scope.where !== null && !readsStoredTriple(scope, scope.where.openingTokenIndex, scope.where.closingTokenIndex);
}
