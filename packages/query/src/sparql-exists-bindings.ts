// SPDX-License-Identifier: Apache-2.0
import { isSparqlKeyword, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';
import { readBindAssignment, readFilterExpressionEnd, readSparqlAssignment } from './sparql-expression-readers.js';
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
    variables: Set<string>; assigned: Set<string>; parent?: Group; boundary: boolean };
  const groups: Group[] = [], active: Group[] = [];
  const filters: Array<{ end: number; group: Group }> = [];
  const symbol = (index: number, value: string) => tokens[index]?.kind === 'symbol' && tokens[index].logicalValue === value;
  for (let index = 0; index < tokens.length; index++) {
    while (active.length && active.at(-1)!.end < index) active.pop();
    while (filters.length && filters.at(-1)!.end < index) filters.pop();
    if (symbol(index, '{') && (active.length || isSparqlKeyword(tokens, index - 1, 'EXISTS'))) {
      const end = scope.structure.braces.matchingTokenIndexes[index];
      if (end !== undefined && end > index) {
        const group: Group = { end, opening: index, offset: tokens[index].end,
          directSelect: isSubqueryGroup(scope, index), variables: new Set(), assigned: new Set(), parent: active.at(-1),
          boundary: isSubqueryGroup(scope, index) || isSparqlKeyword(tokens, index - 1, 'EXISTS') || isSparqlKeyword(tokens, index - 1, 'MINUS') };
        groups.push(group); active.push(group);
      }
    }
    const group = active.at(-1);
    if (!group) continue;
    if (scope.structure.braces.depthBefore[index] === scope.structure.braces.depthBefore[group.opening] + 1) {
      const assignment = group.directSelect ? readSparqlAssignment(scope, index) : readBindAssignment(scope, index);
      if (assignment && assignment.closing < group.end) group.assigned.add(assignment.name);
    }
    if (group.directSelect) continue;
    const end = readFilterExpressionEnd(scope, index);
    if (end > index && end < group.end) filters.push({ end, group });
    const token = tokens[index];
    if (token.kind === 'variable' && filters.at(-1)?.group === group) group.variables.add(token.logicalValue.slice(1));
  }
  let source = '', cursor = 0;
  for (const group of groups) {
    const assigned = new Set<string>();
    // VALUES in a nested pattern contributes scope to enclosing BINDs and to
    // its SELECT projection. EXISTS/MINUS and subqueries stop that propagation.
    for (let owner: Group | undefined = group; owner; owner = owner.parent) {
      for (const name of owner.assigned) assigned.add(name);
      if (owner.boundary) break;
    }
    const variables = [...group.variables].filter(name => !assigned.has(name));
    if (!variables.length) continue;
    source += scope.source.slice(cursor, group.offset)
      + ` VALUES (${variables.map(name => `?${name}`).join(' ')}) { (${variables.map(() => 'UNDEF').join(' ')}) } `;
    cursor = group.offset;
  }
  return cursor === 0 ? scope : transitionGraphScope(scope, source + scope.source.slice(cursor));
}
