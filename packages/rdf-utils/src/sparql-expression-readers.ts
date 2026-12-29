// SPDX-License-Identifier: Apache-2.0
import { isSparqlKeyword } from './sparql-lexical-scanner.js';
import type { PreparedSparqlQuery } from './sparql-query.js';

const symbol = (scope: PreparedSparqlQuery, index: number, value: string) => {
  const token = scope.prepared.tokens[index];
  return token?.kind === 'symbol' && token.logicalValue === value;
};

/** Parenthesized FILTER expression or built-in, IRI, or prefixed function call. */
export function readFilterExpressionEnd(scope: PreparedSparqlQuery, index: number): number {
  if (!isSparqlKeyword(scope.prepared.tokens, index, 'FILTER')) return -1;
  const opening = symbol(scope, index + 1, '(') ? index + 1 : index + 2;
  return symbol(scope, opening, '(') ? scope.structure.parentheses.matchingTokenIndexes[opening] ?? -1 : -1;
}

/** An assignment's decoded target and expression boundary, shared by BIND and SELECT/GROUP aliases. */
export function readSparqlAssignment(scope: PreparedSparqlQuery, opening: number) {
  if (!symbol(scope, opening, '(')) return undefined;
  const { tokens } = scope.prepared;
  const closing = scope.structure.parentheses.matchingTokenIndexes[opening] ?? -1;
  const target = tokens[closing - 1];
  if (closing <= opening || !isSparqlKeyword(tokens, closing - 2, 'AS') || target?.kind !== 'variable') return undefined;
  const term = tokens[opening + 1];
  const constant = closing - 2 === opening + 2 && (term?.kind === 'iri' || term?.kind === 'prefixed-name');
  return { closing, targetIndex: closing - 1, name: target.logicalValue.slice(1),
    kind: constant ? 'constant' as const : 'expression' as const };
}

export function readBindAssignment(scope: PreparedSparqlQuery, index: number) {
  return isSparqlKeyword(scope.prepared.tokens, index, 'BIND') ? readSparqlAssignment(scope, index + 1) : undefined;
}
