// SPDX-License-Identifier: Apache-2.0
import { isSparqlKeyword, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';
import { transitionGraphScope } from './sparql-query-transition.js';

/**
 * Blazegraph's bottom-up optimizer can rename a FILTER-only correlated variable
 * in an EXISTS inside a subquery. A one-row UNDEF table declares those variables
 * in the group without binding any: it is the identity mapping for the join.
 * This keeps the comparison correlated, including in engine-generated subqueries.
 * No triple is copied, graph is widened, or result variable is introduced.
 */
export function preserveExistsBindings(scope: PreparedSparqlQuery): PreparedSparqlQuery {
  const { tokens } = scope.prepared;
  const groups: Array<{ end: number; offset: number; variables: Set<string> }> = [];
  const active: typeof groups = [];
  for (let index = 0; index < tokens.length; index++) {
    while (active.length && active.at(-1)!.end < index) active.pop();
    if (isSparqlKeyword(tokens, index, 'EXISTS')) {
      const opening = tokens[index + 1];
      const end = scope.structure.braces.matchingTokenIndexes[index + 1];
      if (opening?.kind === 'symbol' && opening.logicalValue === '{' && end !== undefined && end > index + 1) {
        const group = { end, offset: opening.end, variables: new Set<string>() };
        groups.push(group); active.push(group);
      }
    }
    const token = tokens[index];
    if (token.kind === 'variable') active.at(-1)?.variables.add(token.logicalValue.slice(1));
  }
  let source = '', cursor = 0;
  for (const group of groups) {
    if (!group.variables.size) continue;
    const variables = [...group.variables];
    source += scope.source.slice(cursor, group.offset)
      + ` VALUES (${variables.map(name => `?${name}`).join(' ')}) { (${variables.map(() => 'UNDEF').join(' ')}) } `;
    cursor = group.offset;
  }
  return cursor === 0 ? scope : transitionGraphScope(scope, source + scope.source.slice(cursor));
}
