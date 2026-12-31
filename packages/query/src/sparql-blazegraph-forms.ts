// SPDX-License-Identifier: Apache-2.0
import { isSafeIri } from '@origintrail-official/dkg-core';
import {
  isSparqlKeyword, sparqlTokenIndexesAtDepth, type PreparedSparqlQuery, type SparqlLexicalToken,
} from '@origintrail-official/dkg-rdf-utils/sparql';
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
  const brackets = scope.structure.parentheses.depthBefore;
  const edits: SourceEdit[] = [];
  for (let select = 0; select < tokens.length; select++) {
    if (!isSparqlKeyword(tokens, select, 'SELECT')) continue;
    // What belongs to this SELECT itself ends with its group: its projection, its pattern and what follows.
    const stars: SparqlLexicalToken[] = [];
    let pattern = -1;
    for (let index = select + 1; index < tokens.length && !is(index, '}'); index++) {
      if (is(index, '{')) {
        // The pattern is the first group outside of brackets. Only the body of a WITH comes before it.
        if (pattern < 0 && brackets[index] === brackets[select] && !isSparqlKeyword(tokens, index - 1, 'WITH')) pattern = index;
        index = closing(index);
      } else if (isSparqlKeyword(tokens, index, 'COUNT') && is(index + 1, '(') && is(index + 2, '*') && is(index + 3, ')')) stars.push(tokens[index + 2]);
    }
    if (!stars.length || pattern < 0 || bindsInEveryRow(scope, pattern, closing(pattern))) continue;
    for (const { start, end } of stars) edits.push({ start, end, text: '1' });
  }
  return edited(scope, edits);
}

/** A group in braces: whether it belongs to an EXISTS, and whether a sub-select in that EXISTS could count its rows. */
interface Group { readonly inExists: boolean; readonly counted: boolean }

/** The group that each token stands in, read in one pass. A brace stands in the group around it. */
function groupOfEachToken(scope: PreparedSparqlQuery): readonly (Group | undefined)[] {
  const { tokens } = scope.prepared;
  const { is } = symbolsOf(scope);
  const open: Group[] = [];
  return tokens.map((_token, index) => {
    if (is(index, '}')) open.pop();
    const around = open.at(-1);
    if (is(index, '{')) {
      const exists = isSparqlKeyword(tokens, index - 1, 'EXISTS');
      open.push({ inExists: exists || !!around?.inExists, counted: isSubqueryGroup(scope, index) || (!exists && !!around?.counted) });
    }
    return around;
  });
}

/**
 * `GRAPH ?g {}` names every graph that holds something. Blazegraph gives no row for it once a VALUES list binds
 * `?g`, as it does in every scoped read. With a fixed name it gives a row for every statement of the graph, or an
 * error. So the block asks for any triple there, which takes as long as reading these graphs. The list stays: it is
 * what limits the names. A caller's own list may come after the block. Then the first block names those graphs itself,
 * so that what stands between the two knows them, or the blocks stay as they are when it can't. A block with a fixed
 * name in an ASK's own group is right as it is, and faster. Inside an EXISTS any triple will do, except in a sub-select
 * there: that one can count, so it gets one row.
 */
export function readEmptyGraphBlocks(scope: PreparedSparqlQuery): PreparedSparqlQuery {
  const { tokens } = scope.prepared;
  const { is } = symbolsOf(scope);
  const blocks = scope.graphTargets.filter(({ kind, targetTokenIndex }) => kind !== 'invalid' && is(targetTokenIndex + 1, '{') && is(targetTokenIndex + 2, '}'));
  if (!blocks.length) return scope;
  const groups = groupOfEachToken(scope);
  const later = laterLists(scope, blocks);
  const allocate = createVariableAllocator(scope);
  return edited(scope, blocks.flatMap((target) => {
    const { keywordTokenIndex, targetTokenIndex, braceDepth } = target;
    const { inExists = false, counted = false } = (target.kind === 'iri' && groups[keywordTokenIndex]) || {};
    if (target.kind === 'iri' && (scope.operation === 'ASK' ? braceDepth === 1 : inExists)) return [];
    if (target.kind === 'variable' && later.unreadable.has(target.variable.logicalName)) return [];
    const triple = ['Subject', 'Predicate', 'Object'].map(term => allocate(`__dkgHeld${term}`)).join(' ');
    const block = `GRAPH ${scope.source.slice(tokens[targetTokenIndex].start, tokens[targetTokenIndex].end)} { ${triple} }`;
    const oneRow = () => `{ SELECT (1 AS ${allocate('__dkgHeld')}) WHERE { ${block} } LIMIT 1 }`;
    const text = !inExists ? `${later.lists.get(targetTokenIndex) ?? ''}FILTER EXISTS { ${block} }` : counted ? oneRow() : block;
    return [{ start: tokens[keywordTokenIndex].start, end: tokens[targetTokenIndex + 2].end, text }];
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

/** What the caller's own lists further on mean for the blocks before them. */
interface LaterLists {
  /** The list that a block gets in front, by the token of its variable. Only the first block of a variable gets one: the others know the variable then. */
  readonly lists: ReadonlyMap<number, string>;
  /** The variables with a list in which a name isn't written plainly, so that it can't be copied. */
  readonly unreadable: ReadonlySet<string>;
}

/**
 * Reads the lists that come after the first of these blocks with their variable. Each graph is named once. Block and
 * list are in the query's own group: a scoped read refuses a GRAPH variable anywhere else, and a list in the SELECT
 * line or in ORDER BY is not the query's.
 */
function laterLists({ prepared: { tokens }, structure: { braces }, prefixes, where }: PreparedSparqlQuery, blocks: PreparedSparqlQuery['graphTargets']): LaterLists {
  const lists = new Map<number, string>(), unreadable = new Set<string>();
  /** The first block of each variable whose list hasn't come yet. */
  const waiting = new Map<string, number>();
  for (const block of blocks) {
    if (block.kind === 'variable' && !waiting.has(block.variable.logicalName)) waiting.set(block.variable.logicalName, block.targetTokenIndex);
  }
  if (!where || !waiting.size) return { lists, unreadable };
  for (const index of sparqlTokenIndexesAtDepth(braces, braces.depthBefore[where.openingTokenIndex] + 1, where.openingTokenIndex + 1, where.closingTokenIndex)) {
    const variable = tokens[index + 1];
    if (!isSparqlKeyword(tokens, index, 'VALUES') || variable?.kind !== 'variable') continue;
    const name = variable.logicalValue.slice(1), block = waiting.get(name);
    // Only the first list of a variable counts.
    if (block === undefined || !waiting.delete(name) || index < block) continue;
    const graphs = tokens.slice(index + 3, braces.matchingTokenIndexes[index + 2]).map(graph => addressOf(graph, prefixes));
    if (!graphs.every(graph => graph !== null && isSafeIri(graph))) unreadable.add(name);
    else lists.set(block, `VALUES ${tokens[block].raw} { ${[...new Set(graphs)].map(graph => `<${graph}>`).join(' ')} } `);
  }
  return { lists, unreadable };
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
