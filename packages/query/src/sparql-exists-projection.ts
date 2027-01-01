// SPDX-License-Identifier: Apache-2.0
import { isSparqlKeyword, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';
import { readSparqlAssignment } from './sparql-expression-readers.js';
import { transitionGraphScope } from './sparql-query-transition.js';
import { ScopedQueryViolationError } from './scoped-query-error.js';

import { createVariableAllocator } from './sparql-rewrite-names.js';
import { isAggregateCall } from './sparql-solution-set-modifiers.js';
import { applyEdits, type SourceEdit } from './query-source-edits.js';
import { isSubqueryGroup } from './sparql-graph-block.js';

/** Blazegraph silently drops projection EXISTS. Evaluate it at the end of
 * the same solution pattern, before projection and ordering, only when the
 * pattern still has exactly the mapping the expression should see. */
export function bindProjectedExists(scope: PreparedSparqlQuery): PreparedSparqlQuery {
  if (!scope.prepared.tokens.some((_, i, tokens) => isSparqlKeyword(tokens, i, 'EXISTS'))) return scope;
  const allocate = createVariableAllocator(scope);
  let index = 0;
  const nextExistsVariable = () => allocate(`__dkg_exists_${index++}`);
  return inSelect(scope, nextExistsVariable, 0);
}

function inSelect(input: PreparedSparqlQuery, nextExistsVariable: () => string, depth: number): PreparedSparqlQuery {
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
    const result = inSelect(subquery, nextExistsVariable, depth + 1);
    if (result !== subquery) nested.push({ start, end, text: result.source });
    i = close;
  }
  const scope = nested.length ? transitionGraphScope(input, applyEdits(input.source, nested)) : input;
  return bindInCurrentSelect(scope, nextExistsVariable);
}

// Only projected names of a nested SELECT are visible to the enclosing
// EXISTS. For SELECT * conservatively inspect its pattern as well.
function referencesIn(scope: PreparedSparqlQuery, from: number, to: number, references: Set<string>): void {
  const { prepared: { tokens }, structure } = scope;
  for (let i = from; i < to; i++) {
    const token = tokens[i]!;
    if (token.kind === 'variable') references.add(token.logicalValue.slice(1));
    if (token.kind !== 'symbol' || token.logicalValue !== '{' || !isSubqueryGroup(scope, i)) continue;
    const close = structure.braces.matchingTokenIndexes[i] ?? -1;
    if (close <= i || close >= to) continue;
    const { wildcard, names } = readProjection(scope, i + 2, close);
    for (const name of names) references.add(name);
    if (!wildcard) i = close;
  }
}

// Projection aliases become visible only after their assignment. SELECT *
// is a wildcard at projection depth, whereas an inner * may multiply terms.
function readProjection(scope: PreparedSparqlQuery, start: number, end: number) {
  const { prepared: { tokens }, structure } = scope;
  const names = new Set<string>(), aliases = new Map<string, number>();
  const level = structure.parentheses.depthBefore[start];
  let wildcard = false;
  for (let i = start; i < end; i++) {
    const part = tokens[i]!;
    if (structure.parentheses.depthBefore[i] !== level) continue;
    if ((part.kind === 'symbol' && part.logicalValue === '{') || isSparqlKeyword(tokens, i, 'WHERE')) break;
    if (part.kind === 'symbol' && part.logicalValue === '*') wildcard = true;
    if (part.kind === 'variable') names.add(part.logicalValue.slice(1));
    const assignment = readSparqlAssignment(scope, i);
    if (assignment) {
      names.add(assignment.name);
      aliases.set(assignment.name, assignment.closing);
      i = assignment.closing;
    }
  }
  return { names, aliases, wildcard };
}

function bindInCurrentSelect(scope: PreparedSparqlQuery, nextExistsVariable: () => string): PreparedSparqlQuery {
  const { where, structure, prepared: { tokens } } = scope;
  if (!where || scope.operation !== 'SELECT') return scope;
  const word = (i: number, name: string) => isSparqlKeyword(tokens, i, name);
  const candidates: { start: number; end: number }[] = [];
  const { aliases, wildcard } = readProjection(scope, 0, where.openingTokenIndex);
  const reject = (): never => {
    throw new ScopedQueryViolationError('Blazegraph cannot evaluate EXISTS here. Bind it explicitly in the WHERE pattern before grouping or ordering.');
  };
  let unsafe = false;
  let ordering = false;
  for (let i = 0; i < tokens.length; i++) {
    if (i === where.openingTokenIndex) { i = where.closingTokenIndex; continue; }
    if (structure.braces.depthBefore[i] !== 0) continue;
    if (word(i, 'GROUP') || word(i, 'HAVING') || word(i, 'VALUES') || isAggregateCall(tokens, i)) unsafe = true;
    if (word(i, 'ORDER')) ordering = true;
    if (!word(i, 'EXISTS')) continue;
    const closing = structure.braces.matchingTokenIndexes[i + 1] ?? -1;
    if (closing <= i + 1 || (i > where.closingTokenIndex && !ordering)) reject();
    const start = tokens[word(i - 1, 'NOT') ? i - 1 : i]!.start;
    const end = tokens[closing]!.end;
    const references = new Set<string>();
    referencesIn(scope, i + 2, closing, references);
    for (const name of references) {
      const assigned = aliases.get(name);
      if (assigned !== undefined && assigned < i) reject();
    }
    candidates.push({ start, end });
    i = closing;
  }
  if (!candidates.length) return scope;
  if (unsafe || wildcard) reject();
  return insertBindings(scope, candidates, nextExistsVariable);
}

function insertBindings(scope: PreparedSparqlQuery, candidates: { start: number; end: number }[], nextExistsVariable: () => string) {
  const { prepared: { tokens }, source } = scope;
  const where = scope.where!;
  const edits: SourceEdit[] = [];
  const binds: string[] = [];
  for (const { start, end } of candidates) {
    const variable = nextExistsVariable();
    edits.push({ start, end, text: ` ${variable} ` });
    binds.push(` BIND(${source.slice(start, end)} AS ${variable}) `);
  }
  const close = tokens[where.closingTokenIndex]!.start;
  const wrap = isSubqueryGroup(scope, where.openingTokenIndex);
  if (wrap) {
    const open = tokens[where.openingTokenIndex]!.end;
    edits.push({ start: open, end: open, text: ' { ' });
  }
  edits.push({ start: close, end: close, text: (wrap ? ' } ' : '') + binds.join('') });
  return transitionGraphScope(scope, applyEdits(source, edits));
}
