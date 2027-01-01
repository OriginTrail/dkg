// SPDX-License-Identifier: Apache-2.0
import { isSparqlKeyword, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';
import { readBindAssignment, readFilterExpressionEnd } from './sparql-expression-readers.js';
import { isSubqueryGroup } from './sparql-graph-block.js';
import { bindProjectedExists } from './sparql-exists-projection.js';
import { transitionGraphScope } from './sparql-query-transition.js';

/** The tokens that bind a name first and last. Outside the group that opens at `maybe`, a solution can lack the last one. */
type Binding = { first: number; last: number; maybe: number };
const ONLY_READ: Binding = { first: Infinity, last: -1, maybe: -1 };
/** How much longer the names handed on to nested EXISTS groups may make a query: many levels times many names add up. */
const MAX_HANDED_ON = 64 * 1024;

/** An EXISTS, a MINUS or the outermost group. */
type Scope = {
  names: Map<string, Binding>; assigned: Set<string>;
  /** What an EXISTS gets from around it, `true` if in every solution, and what is bound there but may not arrive. */
  outer: Map<string, boolean>; lost: Set<string>;
  /** What is mentioned in here, `true` if a declaration around it would bring it there. */
  needs: Map<string, boolean>;
  /** What a subquery in here binds, perhaps for itself alone, and what is asked for in here where nothing brings it. */
  apart: Set<string>; missing: Set<string>;
  /** What a group in here asks for without binding it, also when a BIND elsewhere in here assigns that name. */
  unmet: Set<string>;
};

type Group = {
  opening: number; end: number; offset: number; scope: Scope; subquery: boolean; maybe: number;
  /** Whether it is anywhere in an EXISTS, and whether it can hand names on: not in an OPTIONAL, a MINUS or a subquery there. */
  inside: boolean; handsOn: boolean;
  /** The group that tests this EXISTS, and the token after which a FILTER of this group sees bindings. */
  holder: Group | undefined; from: number;
  filterEnd: number; bindEnd: number; valuesEnd: number; reads: Set<string>; tests: Group[];
  /** Whether a triple pattern of this group, or of a group joined to it, has come yet. */
  matched: boolean;
  /** What a FILTER, a BIND or a nested EXISTS of this group asks for, `true` if a declaration in this group would bring it there. */
  asks: Map<string, boolean>;
};

/**
 * Blazegraph's bottom-up optimizer can rename FILTER-only correlated variables
 * in an EXISTS inside a subquery. A one-row UNDEF table declares those variables
 * without binding them. Only a name that is bound where the EXISTS is tested gets
 * one: any other would take a value from a sibling group in the EXISTS, or from
 * around the group that tests it, and pass a FILTER that has to fail.
 * An EXISTS nested in an EXISTS reads its outer names through the one around it,
 * and Blazegraph only passes on what that one mentions. So the group that tests
 * the nested EXISTS declares what is needed there and always bound outside. Not
 * in an OPTIONAL: there Blazegraph loses the value even with a declaration.
 * The same goes for a name that a BIND reads, which Blazegraph renames as in a
 * FILTER. A test that gets only some of its names can turn a right answer into a
 * wrong one, so a query gets all that it needs handed on, or none (`handing`).
 * It also gets none when a group in an EXISTS starts with a MINUS.
 * Assignment targets already have a local owner, and a subquery or a MINUS owns
 * its own scope; none of them may be preceded by declarations.
 * A GRAPH clause's group gets its declaration last: unscoped reads that hide
 * read-graph partitions require such a group to begin with a triple pattern,
 * and Blazegraph only keeps the correlation when the declaration is inside it.
 * For Blazegraph alone: other stores read these names without a declaration.
 */
export function preserveExistsBindings(scope: PreparedSparqlQuery, handing = true): PreparedSparqlQuery {
  scope = bindProjectedExists(scope);
  const { tokens } = scope.prepared;
  const { braces, parentheses } = scope.structure;
  const symbol = (index: number, value: string) => tokens[index]?.kind === 'symbol' && tokens[index].logicalValue === value;
  const word = (index: number, value: string) => isSparqlKeyword(tokens, index, value);
  if (!tokens.some((_, index) => word(index, 'EXISTS'))) return scope;
  const graphTargets = new Map(scope.graphTargets.map(target => [target.targetTokenIndex + 1, target]));
  const groups: Group[] = [], active: Group[] = [];
  let room = MAX_HANDED_ON;

  const bind = ({ subquery, scope: { names, apart } }: Group, name: string, index: number, maybe: number) => {
    names.set(name, { first: Math.min(index, names.get(name)?.first ?? index), last: index, maybe });
    if (subquery) apart.add(name);
  };
  /** Give an EXISTS the names that its holder has bound since `from`. */
  const correlate = ({ holder, scope: { names, outer, lost } }: Group, from: number) => {
    for (const name of names.keys()) {
      const { first, last, maybe } = holder!.scope.names.get(name) ?? ONLY_READ;
      const always = maybe <= from || maybe === holder!.opening;
      if (last > from && (always || first > from)) outer.set(name, always);
      // Blazegraph can lose a value from VALUES or BIND, also with a declaration.
      if (last > from && (!outer.has(name) || maybe === last)) lost.add(name);
    }
  };
  /** Note that a FILTER, a BIND or a nested EXISTS of a group needs a name. */
  const ask = ({ handsOn, asks, scope: { names } }: Group, name: string, reachable = true) => {
    if (!names.has(name)) names.set(name, ONLY_READ);
    asks.set(name, handsOn && reachable && asks.get(name) !== false);
  };
  /** Let the group around an EXISTS ask for what is mentioned in there. A MINUS gets nothing from around it. */
  const passOn = ({ holder, scope: { assigned, needs, missing, unmet } }: Group, parent: Group) => {
    const { names, needs: around, missing: missingAround } = parent.scope;
    for (const [name, mentioned] of needs) {
      // A BIND in here serves the groups that it reaches. Another one can still need the outer value.
      if (assigned.has(name) && !missing.has(name) && !unmet.has(name)) continue;
      const reachable = holder !== undefined && mentioned;
      if (!around.has(name)) room -= `?${name} UNDEF `.length;
      around.set(name, (reachable && parent.handsOn) || around.get(name) === true);
      if (holder) ask(parent, name, reachable);
      else if (missing.has(name)) {
        if (!names.has(name)) names.set(name, ONLY_READ);
        missingAround.add(name);
      }
    }
  };

  for (let index = 0; index < tokens.length; index++) {
    if (symbol(index, '{')) {
      const parent = active.at(-1), end = braces.matchingTokenIndexes[index], target = graphTargets.get(index);
      const exists = word(index - 1, 'EXISTS'), optional = word(index - 1, 'OPTIONAL'), select = isSubqueryGroup(scope, index);
      const joined = exists || word(index - 1, 'MINUS') ? undefined : parent;
      const inside = handing && (exists || parent?.inside === true);
      // A MINUS with nothing matched before it takes away other solutions once a declaration stands there.
      if (inside && word(index - 1, 'MINUS') && !parent!.matched) return preserveExistsBindings(scope, false);
      const group: Group = {
        opening: index, end, offset: target ? tokens[end].start : tokens[index].end,
        scope: joined?.scope ?? { names: new Map(), assigned: new Set(), outer: new Map(), lost: new Set(), needs: new Map(), apart: new Set(), missing: new Set(), unmet: new Set() },
        subquery: select || joined?.subquery === true,
        maybe: optional || select || word(index - 1, 'UNION') || word(end + 1, 'UNION') ? index : joined?.maybe ?? -1,
        inside, handsOn: inside && !select && !optional && (exists || joined?.handsOn === true),
        holder: exists ? parent : undefined, from: optional && parent ? parent.opening : index,
        filterEnd: -1, bindEnd: -1, valuesEnd: -1, reads: new Set(), tests: [], asks: new Map(), matched: false,
      };
      if (target?.kind === 'variable') bind(group, target.variable.logicalName, index + 1, group.maybe);
      groups.push(group); active.push(group);
    }
    const group = active.at(-1);
    if (!group) continue;
    const { names, assigned, apart, missing } = group.scope;
    if (index === group.end) {
      active.pop();
      // A FILTER sees its whole group (in an OPTIONAL also what comes before that), a BIND only what comes before it.
      for (const exists of group.tests) correlate(exists, group.from);
      if (group.holder && index < group.holder.bindEnd) correlate(group, group.holder.opening);
      else group.holder?.tests.push(group);
      // Blazegraph finds what the group binds itself.
      for (const name of group.reads) if (names.get(name)!.last > group.opening) group.reads.delete(name);
      if (group.inside) for (const [name, reachable] of group.asks) {
        const bound = names.get(name)!.last > group.from;
        if (bound) group.asks.delete(name); else group.scope.unmet.add(name);
        if (bound ? apart.has(name) : !reachable) missing.add(name);
      }
      const parent = active.at(-1);
      if (parent?.scope === group.scope) parent.matched ||= group.matched && group.from === group.opening;
      else if (parent?.inside) passOn(group, parent);
      if (room < 0) return preserveExistsBindings(scope, false);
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
      if (group.inside) ask(group, name);
    } else if (target || (index > group.bindEnd && !word(group.opening + 1, 'SELECT'))) {
      bind(group, name, index, target || index <= group.valuesEnd ? index : group.maybe);
      if (!target && index > group.valuesEnd) group.matched = true;
    } else if (group.inside && index <= group.bindEnd) ask(group, name);
    if (group.inside) group.scope.needs.set(name, group.handsOn || group.scope.needs.get(name) === true);
  }

  const declarations: Array<{ offset: number; text: string }> = [];
  for (const { holder, reads, asks, offset, scope: { names, assigned, outer, lost, missing } } of groups) {
    if (holder) for (const [name, { last }] of names) {
      // An EXISTS in an EXISTS also gets what the outer one gets and mentions, but not through a subquery.
      const here = outer.get(name), above = holder.subquery ? undefined : holder.scope.outer.get(name);
      const always = here || above || false;
      // A name that a solution can lack must not find another value in the EXISTS or after its holder.
      const alone = last === -1 && (above !== undefined || (here !== undefined && holder.scope.names.get(name)!.last < holder.end));
      if (always ? !assigned.has(name) : alone) outer.set(name, always);
      else if (outer.delete(name) || above !== undefined) lost.add(name);
      if (missing.has(name) && (outer.has(name) || lost.has(name))) return preserveExistsBindings(scope, false);
    }
    const variables = [...reads].filter(name => outer.has(name));
    if (handing) for (const name of asks.keys()) {
      if (lost.has(name) || (!reads.has(name) && outer.get(name) === false)) return preserveExistsBindings(scope, false);
      if (!reads.has(name) && outer.has(name)) variables.push(name);
    }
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
