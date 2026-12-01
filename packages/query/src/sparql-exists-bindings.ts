// SPDX-License-Identifier: Apache-2.0
import { isSparqlKeyword, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';
import { isSubqueryGroup } from './sparql-graph-block.js';
import { transitionGraphScope } from './sparql-query-transition.js';

/**
 * Blazegraph's bottom-up optimizer can rename FILTER-only correlated variables
 * in an EXISTS inside a subquery. A one-row UNDEF table declares those variables
 * without binding them. Assignment targets already have a local owner, and a
 * direct SELECT owns its own scope; neither may be preceded by declarations.
 */
export function preserveExistsBindings(scope: PreparedSparqlQuery): PreparedSparqlQuery {
  const { tokens } = scope.prepared;
  type Group = { end: number; opening: number; offset: number; directSelect: boolean;
    variables: Set<string>; assigned: Set<string> };
  const groups: Group[] = [], active: Group[] = [];
  const filters: Array<{ end: number; group: Group }> = [];
  const parentheses = scope.structure.parentheses.matchingTokenIndexes;
  const symbol = (index: number, value: string) => tokens[index]?.kind === 'symbol' && tokens[index].logicalValue === value;
  for (let index = 0; index < tokens.length; index++) {
    while (active.length && active.at(-1)!.end < index) active.pop();
    while (filters.length && filters.at(-1)!.end < index) filters.pop();
    if (symbol(index, '{') && (active.length || isSparqlKeyword(tokens, index - 1, 'EXISTS'))) {
      const end = scope.structure.braces.matchingTokenIndexes[index];
      if (end !== undefined && end > index) {
        const group: Group = { end, opening: index, offset: tokens[index].end,
          directSelect: isSubqueryGroup(scope, index), variables: new Set(), assigned: new Set() };
        groups.push(group); active.push(group);
      }
    }
    const group = active.at(-1);
    if (!group || group.directSelect) continue;
    if (isSparqlKeyword(tokens, index, 'FILTER')) {
      // Bracketed expression, built-in call, or IRI/prefixed function call.
      const start = symbol(index + 1, '(') ? index + 1 : index + 2;
      const end = parentheses[start];
      if (symbol(start, '(') && end !== undefined && end < group.end) filters.push({ end, group });
    }
    if (isSparqlKeyword(tokens, index, 'BIND')
      && scope.structure.braces.depthBefore[index] === scope.structure.braces.depthBefore[group.opening] + 1) {
      const end = parentheses[index + 1] ?? -1;
      const target = tokens[end - 1];
      if (isSparqlKeyword(tokens, end - 2, 'AS') && target?.kind === 'variable') group.assigned.add(target.logicalValue.slice(1));
    }
    const token = tokens[index];
    if (token.kind === 'variable' && filters.at(-1)?.group === group) group.variables.add(token.logicalValue.slice(1));
  }
  let source = '', cursor = 0;
  for (const group of groups) {
    const variables = [...group.variables].filter(name => !group.assigned.has(name));
    if (!variables.length) continue;
    source += scope.source.slice(cursor, group.offset)
      + ` VALUES (${variables.map(name => `?${name}`).join(' ')}) { (${variables.map(() => 'UNDEF').join(' ')}) } `;
    cursor = group.offset;
  }
  return cursor === 0 ? scope : transitionGraphScope(scope, source + scope.source.slice(cursor));
}
