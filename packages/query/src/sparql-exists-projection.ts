// SPDX-License-Identifier: Apache-2.0
import { isSparqlKeyword, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';
import { readSparqlAssignment } from './sparql-expression-readers.js';
import { transitionGraphScope } from './sparql-query-transition.js';
import { ScopedQueryViolationError } from './scoped-query-error.js';

import { createVariableAllocator, type VariableAllocator } from './sparql-rewrite-names.js';
import { isAggregateCall } from './sparql-solution-set-modifiers.js';
import { applyEdits, type SourceEdit } from './query-source-edits.js';
import { isSubqueryGroup } from './sparql-graph-block.js';

/** Blazegraph silently drops projection EXISTS. Evaluate it at the end of
 * the same solution pattern, before projection and ordering, only when the
 * pattern still has exactly the mapping the expression should see. */
export function bindProjectedExists(scope: PreparedSparqlQuery): PreparedSparqlQuery {
  if (!scope.prepared.tokens.some((_, i, tokens) => isSparqlKeyword(tokens, i, 'EXISTS'))) return scope;
  const allocate = createVariableAllocator(scope);
  // Keep the bare stem out of the generated projection aliases.
  allocate('__dkg_exists_');
  return inSelect(scope, allocate, 0);
}

function inSelect(input: PreparedSparqlQuery, allocate: VariableAllocator, depth: number): PreparedSparqlQuery {
  if (depth > 32) throw new ScopedQueryViolationError('Too many nested SELECT scopes to move EXISTS safely.');
  const nested: SourceEdit[] = [];
  const stream = input.prepared.tokens;
  for (let i = 0; i < stream.length; i++) {
    const open = stream[i]!;
    if (open.kind !== 'symbol' || open.logicalValue !== '{' || !isSubqueryGroup(input, i)) continue;
    const close = input.structure.braces.matchingTokenIndexes[i] ?? -1;
    if (close <= i) continue;
    const start = open.end, end = stream[close]!.start;
    const subquery = transitionGraphScope(input, input.source.slice(start, end));
    const result = inSelect(subquery, allocate, depth + 1);
    if (result !== subquery) nested.push({ start, end, text: result.source });
    i = close;
  }
  const scope = nested.length ? transitionGraphScope(input, applyEdits(input.source, nested)) : input;
  return bindInCurrentSelect(scope, allocate);
}

function bindInCurrentSelect(scope: PreparedSparqlQuery, allocate: VariableAllocator): PreparedSparqlQuery {
  const { where, structure, prepared: { tokens }, source } = scope;
  if (!where || scope.operation !== 'SELECT') return scope;
  const word = (i: number, name: string) => isSparqlKeyword(tokens, i, name);
  const edits: SourceEdit[] = [];
  const binds: string[] = [];
  const aliases = new Set<string>();
  const references = new Set<string>();
  const reject = (): never => {
    throw new ScopedQueryViolationError('Blazegraph cannot evaluate EXISTS here. Bind it explicitly in the WHERE pattern before grouping or ordering.');
  };
  let unsafe = false;
  let wildcard = false;
  let ordering = false;
  for (let i = 0; i < tokens.length; i++) {
    if (i === where.openingTokenIndex) { i = where.closingTokenIndex; continue; }
    const token = tokens[i]!;
    if (structure.braces.depthBefore[i] !== 0) continue;
    if (word(i, 'GROUP') || word(i, 'HAVING') || word(i, 'VALUES') || isAggregateCall(tokens, i)) unsafe = true;
    if (word(i, 'ORDER')) ordering = true;
    if (i < where.openingTokenIndex && structure.parentheses.depthBefore[i] === 0) {
      if (token.kind === 'symbol' && token.logicalValue === '*') wildcard = true;
      const assignment = readSparqlAssignment(scope, i);
      if (assignment) aliases.add(assignment.name);
    }
    if (!word(i, 'EXISTS')) continue;
    const closing = structure.braces.matchingTokenIndexes[i + 1] ?? -1;
    if (closing <= i + 1 || (i > where.closingTokenIndex && !ordering)) reject();
    const start = tokens[word(i - 1, 'NOT') ? i - 1 : i]!.start;
    const end = tokens[closing]!.end;
    for (let k = i + 2; k < closing; k++) {
      const inner = tokens[k]!;
      if (inner.kind === 'variable') references.add(inner.logicalValue.slice(1));
    }
    const variable = allocate('__dkg_exists_');
    edits.push({ start, end, text: ` ${variable} ` });
    binds.push(` BIND(${source.slice(start, end)} AS ${variable}) `);
    i = closing;
  }
  if (!edits.length) return scope;
  if (unsafe || wildcard || [...references].some(name => aliases.has(name))) reject();
  const close = tokens[where.closingTokenIndex]!.start;
  const wrap = isSubqueryGroup(scope, where.openingTokenIndex);
  if (wrap) {
    const open = tokens[where.openingTokenIndex]!.end;
    edits.push({ start: open, end: open, text: ' { ' });
  }
  edits.push({ start: close, end: close, text: (wrap ? ' } ' : '') + binds.join('') });
  return transitionGraphScope(scope, applyEdits(source, edits));
}
