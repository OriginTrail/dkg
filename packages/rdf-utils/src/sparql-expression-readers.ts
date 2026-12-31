// SPDX-License-Identifier: Apache-2.0
import { isSparqlKeyword } from './sparql-lexical-scanner.js';
import type { SolutionSelect } from './sparql-solution-modifiers.js';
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
  const expressionStart = opening + 1, expressionEnd = closing - 2;
  const standaloneCall = expressionStart + 3 === expressionEnd &&
    symbol(scope, expressionStart + 1, '(') && symbol(scope, expressionStart + 2, ')');
  return { closing, expressionStart, expressionEnd, standaloneCall, targetIndex: closing - 1, name: target.logicalValue.slice(1),
    kind: constant ? 'constant' as const : 'expression' as const };
}

export function readBindAssignment(scope: PreparedSparqlQuery, index: number) {
  return isSparqlKeyword(scope.prepared.tokens, index, 'BIND') ? readSparqlAssignment(scope, index + 1) : undefined;
}

/** Token bounds of the ORDER BY term containing a variable or EXISTS. Leave the
 * direction wrapper in place when replacing the expression it orders. */
function readOrderTerm(scope: PreparedSparqlQuery, start: number, index: number) {
  const { tokens } = scope.prepared;
  const { depthBefore, matchingTokenIndexes } = scope.structure.parentheses;
  let first = index;
  while (first > start && depthBefore[first] !== depthBefore[start]) first--;
  if (first === index && isSparqlKeyword(tokens, index, 'EXISTS')) {
    const last = scope.structure.braces.matchingTokenIndexes[index + 1];
    if (last === undefined || last <= index) return undefined;
    return { first: isSparqlKeyword(tokens, index - 1, 'NOT') ? index - 1 : index, last, descending: false };
  }
  if (first === index) return { first, last: index, descending: false };
  const last = matchingTokenIndexes[first];
  if (last === undefined || last < index) return undefined;
  if (first > start) {
    const descending = isSparqlKeyword(tokens, first - 1, 'DESC');
    if (descending || isSparqlKeyword(tokens, first - 1, 'ASC')) {
      return { first: first + 1, last: last - 1, descending, wrapper: first - 1 };
    }
    const kind = tokens[first - 1]?.kind;
    if (kind === 'iri' || kind === 'prefixed-name' || kind === 'word') first--;
  }
  return { first, last, descending: false };
}

/** Yield variable- or graph-dependent ordering expressions once, excluding ASC/DESC wrappers.
 * An unreadable variable still matters to callers checking for hidden terms. */
export function* orderExpressions(scope: PreparedSparqlQuery, entry: SolutionSelect) {
  const { orderTokenIndex: orderStart, sliceTokenIndex, valuesTokenIndex, endTokenIndex } = entry;
  if (orderStart === undefined) return;
  const { tokens } = scope.prepared;
  const stop = sliceTokenIndex ?? valuesTokenIndex ?? endTokenIndex;
  for (let i = orderStart; i < stop; i++) {
    const token = tokens[i]!;
    if (token.kind !== 'variable' && !isSparqlKeyword(tokens, i, 'EXISTS')) continue;
    const term = readOrderTerm(scope, orderStart, i);
    if (!term || term.last >= stop) {
      yield { variables: token.kind === 'variable' ? [token.logicalValue.slice(1)] : [], expression: undefined };
      continue;
    }
    const { first, last, descending } = term;
    const variables = tokens.slice(first, last + 1)
      .filter(part => part.kind === 'variable').map(part => part.logicalValue.slice(1));
    yield { variables, expression: { start: tokens[term.wrapper ?? first]!.start, from: tokens[first]!.start, to: tokens[last]!.end, descending } };
    i = last;
  }
}

/**
 * Visit the variables a group binds for the pattern around it: each assignment
 * `( … AS ?var )` (a BIND, or a subquery's projection or grouping), as
 * `constant` when it is a single IRI and `expression` otherwise, and every
 * other variable. The parts whose bindings stay inside them are left out: a
 * MINUS group, an EXISTS group, a FILTER constraint and an assignment's
 * expression.
 */
export function visitGroupBindings(
  scope: PreparedSparqlQuery, opening: number, closing: number,
  visit: (index: number, name: string, assignment?: 'constant' | 'expression') => void,
  // Projection analysis can substitute a resolved child and skip its private bindings.
  childEnd?: (index: number) => number | undefined,
): void {
  const { tokens } = scope.prepared;
  const braces = scope.structure.braces.matchingTokenIndexes;
  const isSymbol = (index: number, value: string) => tokens[index]?.kind === 'symbol' && tokens[index].logicalValue === value;
  for (let index = opening + 1; index < closing; index++) {
    const last = childEnd?.(index);
    if (last !== undefined) {
      index = last;
      continue;
    }
    let end = -1;
    if ((isSparqlKeyword(tokens, index, 'MINUS') || isSparqlKeyword(tokens, index, 'EXISTS')) && isSymbol(index + 1, '{')) {
      end = braces[index + 1] ?? -1;
    } else if (isSparqlKeyword(tokens, index, 'FILTER')) {
      end = readFilterExpressionEnd(scope, index);
    } else if (isSymbol(index, '(')) {
      const assignment = readSparqlAssignment(scope, index);
      if (assignment) {
        visit(assignment.targetIndex, assignment.name, assignment.kind);
        end = assignment.closing;
      }
    } else {
      const token = tokens[index];
      if (token.kind === 'variable') visit(index, token.logicalValue.slice(1));
    }
    if (end > index) index = end;
  }
}
