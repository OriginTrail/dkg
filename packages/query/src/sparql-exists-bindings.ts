// SPDX-License-Identifier: Apache-2.0
import { isSparqlKeyword, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';
import { readBindAssignment, readFilterExpressionEnd } from './sparql-expression-readers.js';
import { isSubqueryGroup } from './sparql-graph-block.js';
import { transitionGraphScope } from './sparql-query-transition.js';

/** The tokens that bind a name first and last. Outside the group that opens at `maybe`, a solution can lack the last one. */
type Binding = { first: number; last: number; maybe: number };
const ONLY_READ: Binding = { first: Infinity, last: -1, maybe: -1 };

/** An EXISTS, a MINUS or the outermost group. An EXISTS gets the names in `outer` from around it, `true` if in every solution. */
type Scope = { names: Map<string, Binding>; assigned: Set<string>; outer: Map<string, boolean> };

type Group = {
  opening: number; end: number; offset: number; scope: Scope; subquery: boolean; maybe: number;
  /** The group that tests this EXISTS, and the token after which a FILTER of this group sees bindings. */
  holder: Group | undefined; from: number;
  filterEnd: number; bindEnd: number; valuesEnd: number; reads: Set<string>; tests: Group[];
};

/**
 * Blazegraph's bottom-up optimizer can rename FILTER-only correlated variables
 * in an EXISTS inside a subquery. A one-row UNDEF table declares those variables
 * without binding them. Only a name that is bound where the EXISTS is tested gets
 * one: any other would take a value from a sibling group in the EXISTS, or from
 * around the group that tests it, and pass a FILTER that has to fail.
 * Assignment targets already have a local owner, and a subquery or a MINUS owns
 * its own scope; none of them may be preceded by declarations.
 * A GRAPH clause's group gets its declaration last: unscoped reads that hide
 * read-graph partitions require such a group to begin with a triple pattern,
 * and Blazegraph only keeps the correlation when the declaration is inside it.
 * For Blazegraph alone: other stores read these names without a declaration.
 */
export function preserveExistsBindings(scope: PreparedSparqlQuery): PreparedSparqlQuery {
  const { tokens } = scope.prepared;
  const { braces, parentheses } = scope.structure;
  const symbol = (index: number, value: string) => tokens[index]?.kind === 'symbol' && tokens[index].logicalValue === value;
  const word = (index: number, value: string) => isSparqlKeyword(tokens, index, value);
  if (!tokens.some((_, index) => word(index, 'EXISTS'))) return scope;
  const graphTargets = new Map(scope.graphTargets.map(target => [target.targetTokenIndex + 1, target]));
  const groups: Group[] = [], active: Group[] = [];

  const bind = ({ scope: { names } }: Group, name: string, index: number, maybe: number) =>
    names.set(name, { first: Math.min(index, names.get(name)?.first ?? index), last: index, maybe });
  /** Give an EXISTS the names that its holder has bound since `from`. */
  const correlate = ({ holder, scope: { names, outer } }: Group, from: number) => {
    for (const name of names.keys()) {
      const { first, last, maybe } = holder!.scope.names.get(name) ?? ONLY_READ;
      const always = maybe <= from || maybe === holder!.opening;
      if (last > from && (always || first > from)) outer.set(name, always);
    }
  };

  for (let index = 0; index < tokens.length; index++) {
    if (symbol(index, '{')) {
      const parent = active.at(-1), end = braces.matchingTokenIndexes[index], target = graphTargets.get(index);
      const exists = word(index - 1, 'EXISTS'), optional = word(index - 1, 'OPTIONAL'), select = isSubqueryGroup(scope, index);
      const joined = exists || word(index - 1, 'MINUS') ? undefined : parent;
      const group: Group = {
        opening: index, end, offset: target ? tokens[end].start : tokens[index].end,
        scope: joined?.scope ?? { names: new Map(), assigned: new Set(), outer: new Map() },
        subquery: select || joined?.subquery === true,
        maybe: optional || select || word(index - 1, 'UNION') || word(end + 1, 'UNION') ? index : joined?.maybe ?? -1,
        holder: exists ? parent : undefined, from: optional && parent ? parent.opening : index,
        filterEnd: -1, bindEnd: -1, valuesEnd: -1, reads: new Set(), tests: [],
      };
      if (target?.kind === 'variable') bind(group, target.variable.logicalName, index + 1, group.maybe);
      groups.push(group); active.push(group);
    }
    const group = active.at(-1);
    if (!group) continue;
    const { names, assigned } = group.scope;
    if (index === group.end) {
      active.pop();
      // A FILTER sees its whole group (in an OPTIONAL also what comes before that), a BIND only what comes before it.
      for (const exists of group.tests) correlate(exists, group.from);
      if (group.holder && index < group.holder.bindEnd) correlate(group, group.holder.opening);
      else group.holder?.tests.push(group);
      // Blazegraph finds what the group binds itself.
      for (const name of group.reads) if (names.get(name)!.last > group.opening) group.reads.delete(name);
      continue;
    }
    const assignment = readBindAssignment(scope, index);
    if (assignment) { group.bindEnd = assignment.closing; assigned.add(assignment.name); }
    if (word(index, 'VALUES')) group.valuesEnd = Math.max(index + 1, parentheses.matchingTokenIndexes[index + 1]);
    group.filterEnd = Math.max(group.filterEnd, readFilterExpressionEnd(scope, index));
    const token = tokens[index];
    if (token.kind !== 'variable') continue;
    const name = token.logicalValue.slice(1), target = word(index - 1, 'AS');
    if (index <= group.filterEnd) {
      if (!names.has(name)) names.set(name, ONLY_READ);
      if (!group.subquery) group.reads.add(name);
    } else if (target || (index > group.bindEnd && !word(group.opening + 1, 'SELECT'))) {
      bind(group, name, index, target || index <= group.valuesEnd ? index : group.maybe);
    }
  }

  const declarations: Array<{ offset: number; text: string }> = [];
  for (const { holder, reads, offset, scope: { names, assigned, outer } } of groups) {
    if (holder) for (const [name, { last }] of names) {
      // An EXISTS in an EXISTS also gets what the outer one gets and mentions, but not through a subquery.
      const here = outer.get(name), above = holder.subquery ? undefined : holder.scope.outer.get(name);
      const always = here || above || false;
      // A name that a solution can lack must not find another value in the EXISTS or after its holder.
      const alone = last === -1 && (above !== undefined || (here !== undefined && holder.scope.names.get(name)!.last < holder.end));
      if (always ? !assigned.has(name) : alone) outer.set(name, always); else outer.delete(name);
    }
    const variables = [...reads].filter(name => outer.has(name));
    if (!variables.length) continue;
    declarations.push({ offset,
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
