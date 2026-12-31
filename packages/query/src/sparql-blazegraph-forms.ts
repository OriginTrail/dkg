// SPDX-License-Identifier: Apache-2.0
import { isSafeIri } from '@origintrail-official/dkg-core';
import { isSparqlKeyword, readSparqlQueryBoundaries, type PreparedSparqlQuery, type SparqlLexicalToken } from '@origintrail-official/dkg-rdf-utils/sparql';
import type { QueryResult } from '@origintrail-official/dkg-storage';
import { transitionGraphScope } from './sparql-query-transition.js';
import { isSubqueryGroup } from './sparql-graph-block.js';
import { createVariableAllocator } from './sparql-rewrite-names.js';
import { applySourceEdits, type SourceEdit } from './sparql-source-edits.js';

// Query forms that Blazegraph answers with other rows than SPARQL asks for, written so that it answers them right,
// and the names it gives to new blank nodes.

const edited = (scope: PreparedSparqlQuery, edits: readonly SourceEdit[]): PreparedSparqlQuery =>
  edits.length ? transitionGraphScope(scope, applySourceEdits(scope.source, edits)) : scope;

/** Reads the symbols of a query, and steps over a group in brackets to its closing one. */
function symbolsOf({ prepared: { tokens }, structure: { braces, parentheses } }: PreparedSparqlQuery) {
  const is = (index: number, value: string) => {
    const token = tokens[index];
    return token?.kind === 'symbol' && token.logicalValue === value;
  };
  const closing = (index: number) => {
    const match = (is(index, '(') ? parentheses : braces).matchingTokenIndexes[index] ?? -1;
    return match < 0 ? tokens.length : match;
  };
  return { is, closing };
}

/**
 * Whether every row of the group between these braces binds a variable: one of the group's own triple
 * patterns, also inside a GRAPH block, or the name of such a block. What stands in any other group can be
 * optional or an alternative.
 */
function bindsInEveryRow(scope: PreparedSparqlQuery, opening: number, end: number): boolean {
  const { tokens } = scope.prepared;
  const { is, closing } = symbolsOf(scope);
  if (isSubqueryGroup(scope, opening)) return false;
  for (let index = opening + 1; index < end; index++) {
    if (tokens[index].kind === 'variable') {
      if (!isSparqlKeyword(tokens, index - 1, 'VALUES')) return true;
    } else if (is(index, '(') || (is(index, '{') && (!isSparqlKeyword(tokens, index - 2, 'GRAPH') || isSubqueryGroup(scope, index)))) {
      index = closing(index);
    }
  }
  return false;
}

/**
 * Blazegraph's `COUNT(*)` leaves out a row that binds no variable: a match of a pattern without variables, or
 * of one whose only variables stand in an OPTIONAL that found nothing. `COUNT(1)` counts every row. It takes
 * the place of `COUNT(*)` where a SELECT can have such a row; any other count keeps the form that Blazegraph
 * can answer from its index alone. `COUNT(DISTINCT *)` has no other form and stays.
 */
export function countRowsWithoutBindings(scope: PreparedSparqlQuery): PreparedSparqlQuery {
  const { tokens } = scope.prepared;
  const { is, closing } = symbolsOf(scope);
  const stars: number[] = [];
  for (let select = 0; select < tokens.length; select++) {
    if (!isSparqlKeyword(tokens, select, 'SELECT')) continue;
    // What belongs to this SELECT itself ends with its group: its projection, its pattern and what follows.
    const counts: number[] = [];
    let end = select + 1;
    for (; end < tokens.length && !is(end, '}'); end++) {
      if (is(end, '{')) end = closing(end);
      else if (isSparqlKeyword(tokens, end, 'COUNT') && is(end + 1, '(') && is(end + 2, '*') && is(end + 3, ')')) counts.push(end + 2);
    }
    if (!counts.length) continue;
    const { where } = readSparqlQueryBoundaries(scope.prepared, scope.structure,
      { operationTokenIndex: select, endTokenIndex: Math.min(end, tokens.length) });
    if (where && !bindsInEveryRow(scope, where.openingTokenIndex, where.closingTokenIndex)) stars.push(...counts);
  }
  return edited(scope, stars
    .map(index => ({ start: tokens[index].start, end: tokens[index].end, text: '1' })));
}

/**
 * `GRAPH ?g {}` names every graph that holds something. Blazegraph gives no row for it once a VALUES list binds
 * `?g`, as it does in every scoped read. With a fixed name it gives a row for every statement of the graph, or an
 * error. So the block asks for any triple there, which takes as long as reading these graphs. The list stays: it is
 * what limits the names. A caller's own list may come after the block. Then the block names those graphs itself, so
 * that what stands between the two knows them, or it stays as it is when it can't. A block with a fixed name in an
 * ASK's own group is right as it is, and faster. Inside an EXISTS any triple will do, except in a sub-select there: that
 * one can count, so it gets one row.
 */
export function readEmptyGraphBlocks(scope: PreparedSparqlQuery): PreparedSparqlQuery {
  const { tokens } = scope.prepared;
  const { is, closing } = symbolsOf(scope);
  /** The groups that this place stands in, the innermost first. */
  const groupsAround = (index: number) => tokens.flatMap((_token, open) => (open < index && is(open, '{') && closing(open) > index ? [open] : [])).reverse();
  const allocate = createVariableAllocator(scope);
  return edited(scope, scope.graphTargets.flatMap(({ kind, keywordTokenIndex, targetTokenIndex, braceDepth }) => {
    if (kind === 'invalid' || (kind === 'iri' && scope.operation === 'ASK' && braceDepth === 1)) return [];
    if (!is(targetTokenIndex + 1, '{') || !is(targetTokenIndex + 2, '}')) return [];
    const triple = ['Subject', 'Predicate', 'Object'].map(term => allocate(`__dkgHeld${term}`)).join(' ');
    const name = scope.source.slice(tokens[targetTokenIndex].start, tokens[targetTokenIndex].end);
    const groups = kind === 'iri' ? groupsAround(keywordTokenIndex) : [];
    const exists = groups.findIndex(open => isSparqlKeyword(tokens, open - 1, 'EXISTS'));
    if (exists >= 0 && scope.operation !== 'ASK') return [];
    const block = `GRAPH ${name} { ${triple} }`;
    const inExists = groups.slice(0, exists + 1).some(open => isSubqueryGroup(scope, open))
      ? `{ SELECT (1 AS ${allocate('__dkgHeld')}) WHERE { ${block} } LIMIT 1 }` : block;
    const names = kind === 'variable' ? laterList(scope, targetTokenIndex, braceDepth) : '';
    if (names === null) return [];
    return [{ start: tokens[keywordTokenIndex].start, end: tokens[targetTokenIndex + 2].end,
      text: exists >= 0 ? inExists : `${names}FILTER EXISTS { ${block} }` }];
  }));
}

/** The address that a name in a list stands for, or null when the name isn't written plainly. */
function addressOf(name: SparqlLexicalToken, prefixes: ReadonlyMap<string, string>): string | null {
  if (name.raw.includes('\\')) return null;
  if (name.kind === 'iri') return name.logicalValue;
  if (name.kind !== 'prefixed-name') return null;
  const colon = name.logicalValue.indexOf(':');
  const base = prefixes.get(name.logicalValue.slice(0, colon));
  return base === undefined ? null : `${base}${name.logicalValue.slice(colon + 1)}`;
}

/**
 * A list with the graphs, each once, that the caller's own list gives this variable further on. The two are in the
 * query's own group: a scoped read refuses a GRAPH variable anywhere else, and a list in the SELECT line or in ORDER BY
 * is not the query's. Null when one of the names isn't written plainly.
 */
function laterList({ prepared: { tokens }, structure: { braces }, prefixes, where }: PreparedSparqlQuery, variable: number, depth: number): string | null {
  const nameAt = (index: number) => {
    const token = tokens[index];
    return token?.kind === 'variable' ? token.logicalValue.slice(1) : null;
  };
  const list = tokens.findIndex((_token, index) => where !== null && index > where.openingTokenIndex && index < where.closingTokenIndex
    && isSparqlKeyword(tokens, index, 'VALUES') && braces.depthBefore[index] === depth && nameAt(index + 1) === nameAt(variable));
  if (list < variable) return '';
  const graphs = new Set<string>();
  for (const name of tokens.slice(list + 3, braces.matchingTokenIndexes[list + 2])) {
    const address = addressOf(name, prefixes);
    if (address === null || !isSafeIri(address)) return null;
    graphs.add(`<${address}>`);
  }
  return `VALUES ${tokens[variable].raw} { ${[...graphs].join(' ')} } `;
}

/**
 * Blazegraph calls the blank nodes that a CONSTRUCT makes `b0`, `b1` … anew in every answer. So they get other names in
 * an answer that is put together with another one. A stored node is called `t…` in all answers and keeps its name.
 */
export function renameMadeBlankNodes(answer: QueryResult): QueryResult {
  if (answer.type !== 'quads') return answer;
  const renamed = (term: string) => term.replace(/^_:b(\d+)$/, '_:c$1');
  return { ...answer, quads: answer.quads.map(quad => ({ ...quad, subject: renamed(quad.subject), object: renamed(quad.object) })) };
}
