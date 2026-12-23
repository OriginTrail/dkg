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
 * A GRAPH clause's group gets its declaration last: unscoped reads that hide
 * read-graph partitions require such a group to begin with a triple pattern,
 * and Blazegraph only keeps the correlation when the declaration is inside it.
 * For Blazegraph alone: Oxigraph lets the groups inside `GRAPH ?g { … }` read
 * ?g, and a declaration in such a group hides that value.
 */
export function preserveExistsBindings(scope: PreparedSparqlQuery): PreparedSparqlQuery {
  const { tokens } = scope.prepared;
  const graphGroups = new Set(scope.graphTargets.map(target => target.targetTokenIndex + 1));
  type Group = { end: number; filterEnd: number; opening: number; offset: number; directSelect: boolean; wildcardScope: boolean;
    variables: Set<string>; assigned: Set<string>; boundary: boolean };
  const groups: Group[] = [], active: Group[] = [];
  const symbol = (index: number, value: string) => tokens[index]?.kind === 'symbol' && tokens[index].logicalValue === value;
  for (let index = 0; index < tokens.length; index++) {
    while (active.length && active.at(-1)!.end < index) active.pop();
    if (symbol(index, '{') && (active.length || isSparqlKeyword(tokens, index - 1, 'EXISTS'))) {
      const end = scope.structure.braces.matchingTokenIndexes[index];
      if (end !== undefined && end > index) {
        const directSelect = isSubqueryGroup(scope, index);
        const boundary = directSelect || isSparqlKeyword(tokens, index - 1, 'EXISTS') || isSparqlKeyword(tokens, index - 1, 'MINUS');
        // A new VALUES variable under SELECT * becomes an exported binding
        // even when its value is UNDEF. Ordinary child patterns contribute
        // to that projection, while a nested EXISTS starts a private scope.
        const wildcardScope = directSelect
          ? symbol(index + (isSparqlKeyword(tokens, index + 2, 'DISTINCT')
            || isSparqlKeyword(tokens, index + 2, 'REDUCED') ? 3 : 2), '*')
          : !boundary && active.at(-1)?.wildcardScope === true;
        const group: Group = { end, filterEnd: -1, opening: index,
          offset: graphGroups.has(index) ? tokens[end].start : tokens[index].end,
          directSelect, wildcardScope, variables: new Set(), assigned: new Set(), boundary };
        groups.push(group); active.push(group);
      }
    }
    const group = active.at(-1);
    if (!group) continue;
    if (scope.structure.braces.depthBefore[index] === scope.structure.braces.depthBefore[group.opening] + 1) {
      const assignment = group.directSelect ? readSparqlAssignment(scope, index) : readBindAssignment(scope, index);
      if (assignment && assignment.closing < group.end) group.assigned.add(assignment.name);
    }
    if (group.directSelect || group.wildcardScope) continue;
    const end = readFilterExpressionEnd(scope, index);
    if (end > index && end < group.end) group.filterEnd = end;
    const token = tokens[index];
    if (token.kind === 'variable' && index <= group.filterEnd) group.variables.add(token.logicalValue.slice(1));
  }
  const declarations: Array<{ offset: number; text: string }> = [];
  const owners: Array<{ group: Group; counts: Map<string, number> }> = [];
  for (const group of groups) {
    // VALUES in a nested pattern contributes scope to enclosing BINDs and to
    // its SELECT projection. EXISTS/MINUS and subqueries stop that propagation.
    // Enter/leave each owner once, sharing counts within a scope instead of
    // walking or copying every ancestor for every nested group.
    while (owners.length && owners.at(-1)!.group.end < group.opening) {
      const owner = owners.pop()!;
      for (const name of owner.group.assigned) {
        const count = owner.counts.get(name)! - 1;
        if (count === 0) owner.counts.delete(name);
        else owner.counts.set(name, count);
      }
    }
    const counts = group.boundary ? new Map<string, number>() : owners.at(-1)!.counts;
    for (const name of group.assigned) counts.set(name, (counts.get(name) ?? 0) + 1);
    owners.push({ group, counts });
    if (!group.variables.size) continue;
    const variables = [...group.variables].filter(name => !counts.has(name));
    if (!variables.length) continue;
    declarations.push({ offset: group.offset,
      text: ` VALUES (${variables.map(name => `?${name}`).join(' ')}) { (${variables.map(() => 'UNDEF').join(' ')}) } ` });
  }
  if (!declarations.length) return scope;
  // A GRAPH group's declaration follows the declarations of groups nested in it.
  let source = '', cursor = 0;
  for (const { offset, text } of declarations.sort((a, b) => a.offset - b.offset)) {
    source += scope.source.slice(cursor, offset) + text;
    cursor = offset;
  }
  return transitionGraphScope(scope, source + scope.source.slice(cursor));
}
