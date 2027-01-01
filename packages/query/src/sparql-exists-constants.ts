// SPDX-License-Identifier: Apache-2.0
import { isSparqlKeyword, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';
import { readBindAssignment, readFilterExpressionEnd } from './sparql-expression-readers.js';
import { transitionGraphScope } from './sparql-query-transition.js';

/**
 * Blazegraph can discard a constant outer binding even with an UNDEF declaration.
 * Specialize only an unconditional integer in the same group as a direct EXISTS
 * filter, used just once as the right operand of a comparison in that EXISTS.
 * Keep the binding itself (SELECT *, cardinality). No copying arbitrary terms,
 * evaluating expressions, or crossing OPTIONAL, MINUS, subquery or UNION scopes.
 */
export function inlineExistsThresholds(scope: PreparedSparqlQuery): PreparedSparqlQuery {
  const { tokens } = scope.prepared;
  const word = (i: number, value: string) => isSparqlKeyword(tokens, i, value);
  const symbol = (i: number, value: string) => tokens[i]?.kind === 'symbol' && tokens[i].logicalValue === value;
  if (!tokens.some((_, i) => word(i, 'EXISTS'))) return scope;
  const counts = new Map<string, number>();
  // Graph routing can wrap the pattern in SELECT ?min ?s … WHERE { … }.
  // A plain projection does not introduce another binding.
  let projection = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (word(i, 'SELECT')) projection = true;
    else if (t.kind !== 'variable' && !word(i, 'DISTINCT') && !word(i, 'REDUCED')) projection = false;
    if (projection || t.kind !== 'variable') continue;
    const name = t.logicalValue.slice(1);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }

  const constants = new Map<string, { owner: number; literal: string }>();
  const stack: number[] = [];
  const comparisons: Array<{ name: string; owner: number; start: number; end: number }> = [];
  for (let i = 0; i < tokens.length; i++) {
    if (symbol(i, '{')) stack.push(i);
    if (symbol(i, '}')) stack.pop();
    const owner = stack.at(-1);
    if (owner === undefined) continue;
    const values = word(i, 'VALUES') && symbol(i + 2, '{') && symbol(i + 4, '}');
    const assignment = readBindAssignment(scope, i);
    const bind = assignment?.closing === i + 5;
    if (values || bind) {
      const target = tokens[i + (values ? 1 : 4)], number = tokens[i + (values ? 3 : 2)];
      if (target.kind === 'variable' && number.kind === 'number' && /^[0-9]{1,15}$/.test(number.logicalValue)) {
        constants.set(target.logicalValue.slice(1), { owner, literal: number.logicalValue });
      }
      continue;
    }
    if (!word(i, 'FILTER') || !symbol(i + 1, '(') || !word(owner - 1, 'EXISTS')) continue;
    const filter = word(owner - 2, 'NOT') ? owner - 3 : owner - 2;
    if (!word(filter, 'FILTER')) continue;
    const end = readFilterExpressionEnd(scope, i);
    const operand = tokens[end - 1], op = tokens[end - 2];
    if (operand?.kind !== 'variable' || op?.kind !== 'symbol' || !['=', '>', '<'].includes(op.logicalValue)) continue;
    const enclosing = stack.at(-2);
    const name = operand.logicalValue.slice(1);
    if (enclosing !== undefined && counts.get(name) === 2) {
      comparisons.push({ name, owner: enclosing, start: operand.start, end: operand.end });
    }
  }
  // A FILTER sees its entire group, including later declarations.
  let source = '', cursor = 0;
  for (const comparison of comparisons) {
    const constant = constants.get(comparison.name);
    if (constant?.owner !== comparison.owner) continue;
    source += scope.source.slice(cursor, comparison.start) + ' ' + constant.literal;
    cursor = comparison.end;
  }
  return cursor ? transitionGraphScope(scope, source + scope.source.slice(cursor)) : scope;
}
