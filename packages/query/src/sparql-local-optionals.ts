// SPDX-License-Identifier: Apache-2.0
import { isSparqlKeyword, type PreparedSparqlQuery, type SparqlLexicalToken } from '@origintrail-official/dkg-rdf-utils/sparql';
import { equalRowsAreOneMatch, numberUnionBranches } from './sparql-dedup-pattern.js';
import { projectsEveryVariable } from './sparql-dedup-graph-pattern.js';
import { hasOuterDefaultGraphPattern, hasTopLevelDefaultGraphPattern } from './sparql-default-graph-pattern.js';
import { afterValuesTable } from './sparql-graph-block.js';
import { readFilterExpressionEnd } from './sparql-expression-readers.js';
import { createVariableAllocator } from './sparql-rewrite-names.js';
import { useConstantGraphs, constantGraphBranches, createGraphAccess, type GraphAccessMode } from './sparql-graph-access.js';
import { transitionGraphScope } from './sparql-query-transition.js';
import { ScopedQueryViolationError } from './scoped-query-error.js';

export type OptionalStrategy = 'preserve' | { kind: 'local-optionals'; ranges: readonly OptionalRange[] };

interface OptionalRange {
  open: number;
  close: number;
  firstSeen: ReadonlyMap<string, number>;
  valuesEnd: number;
  correlated: boolean;
}

function isSymbol(token: SparqlLexicalToken | undefined, value: string): boolean {
  return token?.kind === 'symbol' && token.logicalValue === value;
}

// A graph iterator multiplies solutions that did not require a graph in the
// first place. Use the scoped FROM dataset for these outer groups instead.
export function singleEvaluation(scope: PreparedSparqlQuery): OptionalStrategy | null {
  const ranges: OptionalRange[] = [];
  const { where, prepared: { tokens } } = scope;
  if (!where || scope.hasGraphClause || scope.operation !== 'SELECT') return null;
  // Share one index across ranges instead of copying every earlier key.
  const firstSeen = new Map<string, number>();
  const record = (variable: string, index: number) => {
    const key = '?' + variable.slice(1);
    if (!firstSeen.has(key)) firstSeen.set(key, index);
  };
  let correlated = true;
  let i = where.openingTokenIndex + 1;
  while (i < where.closingTokenIndex) {
    if (isSymbol(tokens[i], '.')) { i++; continue; }
    if (isSparqlKeyword(tokens, i, 'VALUES')) {
      const start = i;
      i = afterValuesTable(tokens, i + 1, scope.structure.parentheses.matchingTokenIndexes, scope.structure.braces.matchingTokenIndexes);
      if (i < 0) return null;
      for (let j = start; j < i; j++) {
        const t = tokens[j]!;
        if (t.kind === 'variable') record(t.logicalValue, j);
        if (isSparqlKeyword(tokens, j, 'UNDEF')) correlated = false;
      }
      continue;
    }
    if (!isSparqlKeyword(tokens, i, 'OPTIONAL')) return null;
    i++;
    if (!isSymbol(tokens[i], '{')) return null;
    const end = scope.structure.braces.matchingTokenIndexes[i] ?? -1;
    if (end <= i) return null;
    ranges.push({ open: i, close: end, firstSeen, valuesEnd: tokens[i - 1]!.start, correlated });
    correlated = false;
    for (let j = i + 1; j < end; j++) {
      const t = tokens[j]!;
      if (t.kind === 'variable') record(t.logicalValue, j);
    }
    i = end + 1;
  }
  if (hasOuterDefaultGraphPattern(scope)) {
    throw new ScopedQueryViolationError('Blazegraph cannot isolate a projected or ordered graph expression over VALUES or OPTIONAL. Use an explicit GRAPH.');
  }
  return ranges.length ? { kind: 'local-optionals', ranges } : 'preserve';
}

// Evaluate each OPTIONAL's right side per admitted graph. Wrapping the
// entire query duplicates an unmatched left row. Using the merged default
// graph inside it would join triples belonging to different assets.
export function localOptionals(scope: PreparedSparqlQuery, graphs: readonly string[], ranges: readonly OptionalRange[], distinct: boolean, mode: GraphAccessMode, compound: (query: PreparedSparqlQuery) => boolean): PreparedSparqlQuery {
  const { tokens } = scope.prepared;
  const allocate = createVariableAllocator(scope);
  const unique = [...new Set(graphs)];
  const access = createGraphAccess(mode, unique, allocate, 'blazegraph');
  let result = '', cursor = 0;
  for (const { open, close, firstSeen, valuesEnd, correlated } of ranges) {
    const plan = optionalBody(scope, open, close);
    if (!plan) continue;
    const { inner, body, variables, mandatory, filters, filterVars, end } = plan;
    let bindings = '';
    const local = new Set(variables);
    const where = scope.where!;
    // Mention in a nested OPTIONAL does not guarantee binding on the right.
    const preceding = (v: string) => (firstSeen.get(v) ?? open) < open;
    const outer = [...filterVars].filter(v => !mandatory.has(v) && (preceding(v) || !variables.has(v)));
    if (outer.length) {
      // Blazegraph evaluates filters on the right before joining the left.
      // Carry distinct keys into that evaluation, preserving left duplicates
      // only at the outer join. Never guess at unbound or optional keys.
      if (!correlated || outer.some(v => !preceding(v))) {
        throw new ScopedQueryViolationError('Use fully bound VALUES before a correlated OPTIONAL filter on Blazegraph.');
      }
      const values = scope.source.slice(where.openEnd, valuesEnd);
      bindings = `{ SELECT DISTINCT ${outer.join(' ')} WHERE { ${values} } }`;
      outer.forEach(v => variables.add(v));
    }
    // Ground matches also carry multiplicity. Keep a private projection
    // variable unbound for wildcard queries so it never leaks to callers.
    let witness = '';
    if (!variables.size) {
      const match = allocate('__dkgOptionalMatch');
      variables.add(match);
      if (!projectsEveryVariable(scope)) witness = ` BIND(true AS ${match})`;
    }
    // Only eliminate graph copies when equal bindings are a single match.
    // A private branch number keeps otherwise equal UNION rows apart.
    const deduplicate = distinct && equalRowsAreOneMatch(inner);
    const numbered = deduplicate ? numberUnionBranches(inner, allocate) : undefined;
    const hidden = numbered?.variables ?? [];
    const pattern = hidden.length ? `{ ${numbered!.pattern} }` : body;
    // Use the same constant-graph fallback as ordinary compound paths.
    const read = useConstantGraphs(inner, unique, compound)
      ? `{ ${constantGraphBranches(hidden.length ? transitionGraphScope(inner, `SELECT * WHERE { ${pattern} }`) : inner, unique)} }`
      : access.candidate(pattern, allocate('__dkgOptionalGraph'));
    // Keep a nested optional independent of outer key bindings until its own left join completes.
    const scopedRead = outer.some(v => local.has(v))
      ? `{ SELECT ${[...local, ...hidden].join(' ')} WHERE { ${read} } }` : read;
    const visible = [...variables].join(' ');
    const query = `SELECT ${deduplicate ? 'DISTINCT ' : ''}${[visible, ...hidden].join(' ')} WHERE { ${scopedRead}${witness} ${bindings} ${filters.join(' ')} }`;
    result += scope.source.slice(cursor, tokens[open]!.end)
      + (hidden.length ? ` SELECT ${visible} WHERE { { ${query} } } ` : ` ${query} `);
    cursor = end;
  }
  return cursor ? transitionGraphScope(scope, result + scope.source.slice(cursor)) : scope;
}

function optionalBody(scope: PreparedSparqlQuery, open: number, close: number) {
  const { tokens } = scope.prepared;
  const filters: string[] = [];
  const filterVars = new Set<string>();
  const variables = new Set<string>();
  const mandatory = new Set<string>();
  let start = tokens[open]!.end, body = '', depth = 0, previous = open;
  for (let i = open + 1; i < close; i++) {
    const token = tokens[i]!;
    if (isSparqlKeyword(tokens, i, 'SELECT')) {
      throw new ScopedQueryViolationError('Blazegraph cannot scope a SELECT inside this OPTIONAL. Move SELECT outside OPTIONAL.');
    }
    if (isSymbol(token, '{')) depth++;
    if (isSymbol(token, '}')) depth--;
    // Separate the left join condition from the graph-local triples.
    if (!depth && isSparqlKeyword(tokens, i, 'FILTER')) {
      const end = readFilterExpressionEnd(scope, i);
      if (end <= i || end >= close || tokens.slice(i, end).some(t => isSymbol(t, '{'))) {
        throw new ScopedQueryViolationError('Blazegraph cannot scope a graph expression in an OPTIONAL filter.');
      }
      // A FILTER may itself separate two triple patterns. Leave a
      // separator after the preceding pattern, even for adjacent filters.
      body += scope.source.slice(start, token.start);
      if (previous > open && !isSymbol(tokens[previous], '.')) body += ' . ';
      previous = open;
      filters.push(scope.source.slice(token.start, tokens[end]!.end));
      for (const term of tokens.slice(i, end)) {
        if (term.kind === 'variable') filterVars.add('?' + term.logicalValue.slice(1));
      }
      if (isSymbol(tokens[end + 1], '.')) i = end + 1;
      else i = end;
      start = tokens[i]!.end;
      continue;
    }
    previous = i;
    // A reference in a nested filter is not a binding produced by the
    // graph. Leave that filter inside its group, out of the projection.
    if (depth && isSparqlKeyword(tokens, i, 'FILTER')) {
      const end = readFilterExpressionEnd(scope, i);
      if (end > i && end < close) { i = end; continue; }
    }
    if (token.kind === 'variable') {
      const name = '?' + token.logicalValue.slice(1);
      variables.add(name);
      // Only unconditional triple terms guarantee a local filter input.
      // Nested groups, BIND expressions and VALUES (possibly UNDEF) do not.
      if (depth === 0 && scope.structure.parentheses.depthBefore[i] === scope.structure.parentheses.depthBefore[open]
        && !isSparqlKeyword(tokens, i - 1, 'VALUES')) mandatory.add(name);
    }
  }
  const end = tokens[close]!.start;
  body += scope.source.slice(start, end);
  const inner = transitionGraphScope(scope, `SELECT * WHERE { ${body} }`);
  return hasTopLevelDefaultGraphPattern(inner) ? { inner, body, variables, mandatory, filters, filterVars, end } : undefined;
}
