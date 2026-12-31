// SPDX-License-Identifier: Apache-2.0
import { isSparqlKeyword, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';
import { transitionGraphScope } from './sparql-query-transition.js';
import { createBlankNodeRenamer } from './sparql-rewrite-names.js';

/** `CONSTRUCT WHERE { … }`: its template is its pattern, which can hold triples only. */
export function isShortConstruct(scope: PreparedSparqlQuery): boolean {
  const operation = scope.prepared.prologue.endTokenIndex;
  return scope.operation === 'CONSTRUCT' && isSparqlKeyword(scope.prepared.tokens, operation + 1, 'WHERE');
}

/**
 * The same query with its template written out, so that its pattern can take a GRAPH block, a filter or a
 * subselect; any other query as it is. A blank node has another label in the template than in the pattern:
 * it stands for a new node there, and Blazegraph refuses one label in both.
 */
export function writeOutConstructTemplate(scope: PreparedSparqlQuery): PreparedSparqlQuery {
  if (!isShortConstruct(scope) || !scope.where) return scope;
  const { tokens, prologue } = scope.prepared;
  const template = createBlankNodeRenamer(scope)(scope.where.openEnd, scope.where.close);
  const operation = tokens[prologue.endTokenIndex]!;
  const where = tokens[prologue.endTokenIndex + 1]!;
  return transitionGraphScope(scope,
    `${scope.source.slice(0, operation.end)} {${template}} ${scope.source.slice(where.start)}`);
}
