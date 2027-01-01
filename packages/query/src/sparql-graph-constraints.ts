import { assertSafeIri } from '@origintrail-official/dkg-core';
import type { PreparedSparqlQuery, SparqlLexicalToken } from '@origintrail-official/dkg-rdf-utils/sparql';
import { ScopedQueryViolationError } from './scoped-query-error.js';
import { hasTopLevelDefaultGraphPattern } from './sparql-default-graph-pattern.js';
import { transitionGraphScope } from './sparql-query-transition.js';
import { sparqlRewriteReady as ready, sparqlRewriteUnsupported as unsupported, type SparqlRewriteResult } from './sparql-rewrite-result.js';

function iriValue(token: SparqlLexicalToken | undefined): string | null {
  return token?.kind === 'iri' ? token.logicalValue : null;
}

/** Convert a total rewrite result into the required scoped query boundary. */
export function requireGraphScopeRewrite(result: SparqlRewriteResult<PreparedSparqlQuery, string>): PreparedSparqlQuery {
  if (result.kind === 'ready') return result.value;
  if (result.reason === 'missing-where') {
    throw new ScopedQueryViolationError('unable to locate a graph-scopable WHERE block');
  }
  throw new ScopedQueryViolationError(`graph rewrite is unsupported: ${result.reason}`);
}

/**
 * Return true only for the narrow fail-closed elision shape:
 * `VALUES ?g { <iri> prefix:name ... }` at the outer WHERE level, with every
 * resolved graph already present in the DKG allow-list.
 */
function callerGraphValuesAreAuthorized(
  scope: PreparedSparqlQuery,
  variableName: string,
  allowedGraphs: ReadonlySet<string>,
): boolean {
  const values = readTopLevelStaticGraphValues(scope, variableName);
  return values !== null && values.every((graph) => allowedGraphs.has(graph));
}

function readTopLevelStaticGraphValues(
  scope: PreparedSparqlQuery,
  variableName: string,
): string[] | null {
  const where = scope.where;
  if (!where) return null;
  const { tokens } = scope.prepared;
  const outerDepth = scope.structure.braces.depthBefore[where.openingTokenIndex] + 1;

  for (let index = where.openingTokenIndex + 1; index < where.closingTokenIndex; index++) {
    const keyword = tokens[index];
    if (
      scope.structure.braces.depthBefore[index] !== outerDepth
      || keyword.kind !== 'word'
      || keyword.upper !== 'VALUES'
    ) continue;

    const candidate = tokens[index + 1];
    if (
      candidate?.kind !== 'variable'
      || candidate.logicalValue.slice(1) !== variableName
    ) {
      continue;
    }
    const opening = tokens[index + 2];
    if (opening?.kind !== 'symbol' || opening.logicalValue !== '{') {
      return null;
    }
    const closingIndex = scope.structure.braces.matchingTokenIndexes[index + 2] ?? -1;
    if (closingIndex < 0 || closingIndex > where.closingTokenIndex) return null;
    return parseStaticGraphValues(scope, index + 3, closingIndex);
  }

  return null;
}

function parseStaticGraphValues(
  scope: PreparedSparqlQuery,
  startTokenIndex: number,
  endTokenIndex: number,
): string[] | null {
  const values: string[] = [];
  for (let index = startTokenIndex; index < endTokenIndex; index++) {
    const token = scope.prepared.tokens[index];
    const iri = iriValue(token);
    if (iri !== null) {
      values.push(iri);
      continue;
    }
    if (token.kind !== 'prefixed-name') return null;
    const colon = token.logicalValue.indexOf(':');
    const base = scope.prefixes.get(token.logicalValue.slice(0, colon));
    if (colon < 0 || base === undefined) return null;
    values.push(`${base}${token.logicalValue.slice(colon + 1)}`);
  }
  return values;
}

function nestedSelectContainsGraphVariable(scope: PreparedSparqlQuery): boolean {
  const { tokens } = scope.prepared;
  const activeSelectDepths: number[] = [];
  const variableGraphKeywords = new Set(scope.graphTargets
    .filter((target) => target.kind === 'variable')
    .map((target) => target.keywordTokenIndex));
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    const tokenDepth = scope.structure.braces.depthBefore[index];
    if (
      token.kind === 'symbol'
      && token.logicalValue === '}'
    ) {
      while (
        activeSelectDepths.length > 0
        && activeSelectDepths[activeSelectDepths.length - 1] >= tokenDepth
      ) activeSelectDepths.pop();
      continue;
    }
    if (
      tokenDepth > 0
      && token.kind === 'word'
      && token.upper === 'SELECT'
    ) {
      activeSelectDepths.push(tokenDepth);
      continue;
    }
    if (
      activeSelectDepths.length > 0
      && variableGraphKeywords.has(index)
    ) return true;
  }
  return false;
}

function graphVariablesAreTopLevel(scope: PreparedSparqlQuery): boolean {
  if (!scope.where) return false;
  const { openingTokenIndex, closingTokenIndex } = scope.where;
  const outerDepth = scope.structure.braces.depthBefore[openingTokenIndex] + 1;
  return scope.graphTargets.every((target) => target.kind !== 'variable'
    || (target.braceDepth === outerDepth
      && target.keywordTokenIndex > openingTokenIndex && target.keywordTokenIndex < closingTokenIndex));
}

/**
 * Constrain every caller-supplied GRAPH variable to the authorized graph set.
 * All structural decisions use the same prepared token coordinates as the
 * dataset and explicit-GRAPH authorization checks above. With `boundByDataset`
 * the read's dataset holds exactly these graphs, so the checks run and no
 * VALUES list is written.
 */
export function constrainGraphVariablesToAllowedSet(
  scope: PreparedSparqlQuery,
  allowedGraphs: readonly string[],
  { boundByDataset = false, allowDefaultGraphPatterns = false }: {
    boundByDataset?: boolean;
    /** A merged view query reads patterns outside GRAPH from its own default graph, beside GRAPH portions. */
    allowDefaultGraphPatterns?: boolean;
  } = {},
): SparqlRewriteResult<PreparedSparqlQuery, 'missing-where'> {
  if (nestedSelectContainsGraphVariable(scope)) {
    throw new ScopedQueryViolationError(
      'GRAPH variables inside nested SELECT subqueries cannot be constrained safely',
    );
  }
  if (scope.graphVariables.length === 0) return ready(transitionGraphScope(scope, scope.source));
  if (!scope.where) {
    return unsupported('missing-where');
  }
  if (!graphVariablesAreTopLevel(scope)) {
    throw new ScopedQueryViolationError(
      'GRAPH variables must appear at the top level of scoped local queries',
    );
  }
  if (!allowDefaultGraphPatterns && hasTopLevelDefaultGraphPattern(scope)) {
    throw new ScopedQueryViolationError(
      'GRAPH variables cannot be mixed with default-graph triple patterns on scoped local queries',
    );
  }

  const allowed = new Set(allowedGraphs);
  const variablesNeedingConstraint = scope.graphVariables.filter(
    (variable) => !callerGraphValuesAreAuthorized(scope, variable.logicalName, allowed),
  );
  if (variablesNeedingConstraint.length === 0 || boundByDataset) {
    return ready(transitionGraphScope(scope, scope.source));
  }

  const values = allowedGraphs.map((graph) => `<${assertSafeIri(graph)}>`).join(' ');
  const constraints = variablesNeedingConstraint
    .map((variable) => `VALUES ${variable.source} { ${values} }`)
    .join(' ');
  return ready(transitionGraphScope(
    scope,
    `${scope.source.slice(0, scope.where.openEnd)} ${constraints} ${scope.source.slice(scope.where.openEnd)}`,
  ));
}
