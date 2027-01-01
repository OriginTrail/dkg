import { readSparqlAssignment, visitGroupBindings } from './sparql-expression-readers.js';
import { readSolutionAnalysis, type SparqlSolutionModifiers, type SolutionSelect } from './sparql-solution-modifiers.js';
import {
  isSparqlKeyword,
  isSparqlWordPayload,
  type SparqlLexicalToken,
  type ValidPreparedSparql,
} from './sparql-lexical-scanner.js';
import {
  indexSparqlStructure,
  sparqlTokenIndexesAtDepth,
  type SparqlStructure,
} from './sparql-structure.js';

export interface SparqlQueryGroupRange {
  /** Raw source span of the opening brace token. */
  readonly openStart: number;
  readonly openEnd: number;
  readonly close: number;
  readonly hasUnion: boolean;
  readonly openingTokenIndex: number;
  readonly closingTokenIndex: number;
}

/** A variable's source spelling and its UCHAR-decoded SPARQL identity. */
export interface SparqlQueryVariable {
  readonly source: string;
  readonly logicalName: string;
}

interface SparqlGraphTargetCoordinates {
  readonly keywordTokenIndex: number;
  readonly targetTokenIndex: number;
  readonly braceDepth: number;
}

/** One standard SPARQL GRAPH operand with canonical source coordinates. */
export type SparqlGraphTarget = SparqlGraphTargetCoordinates & (
  | { readonly kind: 'iri'; readonly iri: string }
  | { readonly kind: 'variable'; readonly variable: SparqlQueryVariable }
  | { readonly kind: 'invalid' }
);

/** Reusable prepared query facts derived from one canonical lexical artifact. */
export interface PreparedSparqlQuery {
  readonly source: string;
  readonly prepared: ValidPreparedSparql;
  readonly structure: SparqlStructure;
  readonly operation: string | null;
  readonly where: SparqlQueryGroupRange | null;
  /** Insertion point after the projection/template, before the query pattern or modifiers. */
  readonly datasetInsertionOffset: number | null;
  /** The outer pattern solely consumes a named solution set declared by this query. */
  readonly readsOnlyDeclaredNamedSet: boolean;
  readonly queryVariables: readonly SparqlQueryVariable[];
  readonly whereVariables: readonly SparqlQueryVariable[];
  readonly prefixes: ReadonlyMap<string, string>;
  readonly hasDatasetClause: boolean;
  readonly hasServiceClause: boolean;
  readonly solutionPlan: ReturnType<typeof readSolutionAnalysis>['solutionPlan'];
  readonly solutionModifiers: SparqlSolutionModifiers;
  readonly hasGraphClause: boolean;
  readonly graphTargets: readonly SparqlGraphTarget[];
  readonly graphVariables: readonly SparqlQueryVariable[];
}

function iriValue(token: SparqlLexicalToken | undefined): string | null {
  return token?.kind === 'iri' ? token.logicalValue : null;
}

function prefixesFromTokens(prepared: ValidPreparedSparql): Map<string, string> {
  const prefixes = new Map<string, string>();
  for (let index = 0; index + 2 < prepared.prologue.endTokenIndex; index++) {
    const keyword = prepared.tokens[index];
    const name = prepared.tokens[index + 1];
    const iri = prepared.tokens[index + 2];
    if (
      keyword?.kind !== 'word'
      || keyword.upper !== 'PREFIX'
      || name?.kind !== 'prefixed-name'
      || !name.logicalValue.endsWith(':')
    ) continue;
    const declaredIri = iriValue(iri);
    if (declaredIri !== null) prefixes.set(name.logicalValue.slice(0, -1), declaredIri);
    index += 2;
  }
  return prefixes;
}

// Solution modifiers and a trailing VALUES come after the pattern, which may have no WHERE keyword.
const AFTER_QUERY_PATTERN_WORDS = new Set(['GROUP', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET', 'VALUES']);

/** Query boundaries within original token coordinates, at the range's delimiter depth. */
export function readSparqlQueryBoundaries(
  prepared: ValidPreparedSparql,
  structure: SparqlStructure,
  range = { operationTokenIndex: prepared.prologue.endTokenIndex, endTokenIndex: prepared.tokens.length },
): { where: SparqlQueryGroupRange | null; datasetInsertionOffset: number | null } {
  const { tokens } = prepared;
  const missing = { where: null, datasetInsertionOffset: null };
  const { operationTokenIndex, endTokenIndex } = range;
  if (operationTokenIndex < 0 || endTokenIndex > tokens.length || operationTokenIndex >= endTokenIndex) return missing;
  const operation = tokens[operationTokenIndex];
  const depth = structure.braces.depthBefore[operationTokenIndex];
  const parenthesisDepth = structure.parentheses.depthBefore[operationTokenIndex];
  let datasetStart: number | null = null;
  let modifierStart: number | null = null;
  const topLevelOpenings: number[] = [];
  let explicitOpening = -1;

  for (const index of sparqlTokenIndexesAtDepth(structure.braces, depth, operationTokenIndex + 1, endTokenIndex)) {
    if (structure.parentheses.depthBefore[index] !== parenthesisDepth) continue;
    const token = tokens[index];
    const previous = tokens[index - 1];
    if (isSparqlWordPayload(tokens, index)) continue;
    if (token?.kind === 'word' && token.upper === 'WITH' && datasetStart === null) datasetStart = token.start;
    if (token?.kind === 'word' && token.upper === 'WHERE') {
      const next = tokens[index + 1];
      if (next?.kind !== 'symbol' || next.logicalValue !== '{') {
        return missing;
      }
      datasetStart ??= token.start;
      explicitOpening = index + 1;
      break;
    }
    if (token?.kind === 'word' && AFTER_QUERY_PATTERN_WORDS.has(token.upper)) {
      modifierStart = token.start;
      break;
    }
    if (token?.kind === 'symbol' && token.logicalValue === '{') {
      // WITH introduces a declaration body, not the outer query pattern.
      if (previous?.kind === 'word' && previous.upper === 'WITH' && !isSparqlWordPayload(tokens, index - 1)) continue;
      topLevelOpenings.push(index);
    }
  }

  const openingIndex = explicitOpening >= 0
    ? explicitOpening
    : structure.braces.balanced
      ? (topLevelOpenings.at(-1) ?? -1)
      : -1;
  if (openingIndex < 0) return {
    where: null,
    datasetInsertionOffset: operation?.kind === 'word' && operation.upper === 'DESCRIBE'
      ? modifierStart ?? tokens[endTokenIndex - 1]?.end ?? null : null,
  };
  const closingIndex = structure.braces.matchingTokenIndexes[openingIndex] ?? -1;
  if (closingIndex < 0 || closingIndex >= endTokenIndex) return missing;
  const bodyDepth = structure.braces.depthBefore[openingIndex] + 1;
  const hasUnion = sparqlTokenIndexesAtDepth(
    structure.braces,
    bodyDepth,
    openingIndex + 1,
    closingIndex,
  ).some((index) => {
    const token = tokens[index];
    return token?.kind === 'word' && token.upper === 'UNION' && !isSparqlWordPayload(tokens, index);
  });
  const datasetInsertionOffset = operation?.kind === 'word' && operation.upper === 'CONSTRUCT'
    && explicitOpening < 0 && topLevelOpenings.length < 2 ? null : datasetStart ?? tokens[openingIndex].start;
  return { datasetInsertionOffset, where: {
    openStart: tokens[openingIndex].start,
    openEnd: tokens[openingIndex].end,
    close: tokens[closingIndex].start,
    hasUnion,
    openingTokenIndex: openingIndex,
    closingTokenIndex: closingIndex,
  } };
}

function variablesInRange(
  prepared: ValidPreparedSparql,
  start: number,
  end: number,
): SparqlQueryVariable[] {
  const variables: SparqlQueryVariable[] = [];
  const seen = new Set<string>();
  for (let index = start; index < end; index++) {
    const token = prepared.tokens[index];
    if (token?.kind !== 'variable') continue;
    const logicalName = token.logicalValue.slice(1);
    if (seen.has(logicalName)) continue;
    seen.add(logicalName);
    variables.push({ source: token.raw, logicalName });
  }
  return variables;
}

function readsOnlyDeclaredNamedSet(
  prepared: ValidPreparedSparql,
  structure: SparqlStructure,
  where: SparqlQueryGroupRange | null,
): boolean {
  if (!where) return false;
  const { tokens } = prepared;
  const symbol = (index: number, value: string) => tokens[index]?.kind === 'symbol'
    && tokens[index].logicalValue === value;
  const include = where.openingTokenIndex + 1;
  const includedName = tokens[include + 2];
  if (where.closingTokenIndex !== include + 3 || !isSparqlKeyword(tokens, include, 'INCLUDE')
    || !symbol(include + 1, '%') || includedName?.kind !== 'word') return false;
  for (const index of sparqlTokenIndexesAtDepth(
    structure.braces, 0, prepared.prologue.endTokenIndex + 1, where.openingTokenIndex,
  )) {
    if (structure.parentheses.depthBefore[index] !== 0
      || !isSparqlKeyword(tokens, index, 'WITH') || !symbol(index + 1, '{')) continue;
    const closing = structure.braces.matchingTokenIndexes[index + 1] ?? -1;
    if (closing < 0) continue;
    const name = tokens[closing + 3];
    if (isSparqlKeyword(tokens, closing + 1, 'AS') && symbol(closing + 2, '%')
      && name?.kind === 'word' && name.logicalValue === includedName.logicalValue) return true;
  }
  return false;
}

export function prepareSparqlQuery(prepared: ValidPreparedSparql): PreparedSparqlQuery {
  const structure = indexSparqlStructure(prepared);
  const { where, datasetInsertionOffset } = readSparqlQueryBoundaries(prepared, structure);
  const operationToken = prepared.tokens[prepared.prologue.endTokenIndex];
  const prefixes = prefixesFromTokens(prepared);
  const braceDepths = structure.braces.depthBefore;
  const graphTargets: SparqlGraphTarget[] = [];
  const graphVariables: SparqlQueryVariable[] = [];
  const graphVariableSet = new Set<string>();
  let hasDatasetClause = false;
  let hasServiceClause = false;

  for (let index = 0; index < prepared.tokens.length; index++) {
    const token = prepared.tokens[index];
    if (token.kind !== 'word' || isSparqlWordPayload(prepared.tokens, index)) continue;
    if (token.upper === 'FROM') hasDatasetClause = true;
    if (token.upper === 'SERVICE') hasServiceClause = true;
    if (token.upper !== 'GRAPH') continue;

    const target = prepared.tokens[index + 1];
    if (target?.kind === 'variable') {
      const variable = {
        source: target.raw,
        logicalName: target.logicalValue.slice(1),
      };
      graphTargets.push({
        kind: 'variable',
        variable,
        keywordTokenIndex: index,
        targetTokenIndex: index + 1,
        braceDepth: braceDepths[index],
      });
      if (!graphVariableSet.has(variable.logicalName)) {
        graphVariableSet.add(variable.logicalName);
        graphVariables.push(variable);
      }
      continue;
    }

    const directIri = iriValue(target);
    if (directIri !== null) {
      graphTargets.push({
        kind: 'iri',
        iri: directIri,
        keywordTokenIndex: index,
        targetTokenIndex: index + 1,
        braceDepth: braceDepths[index],
      });
      continue;
    }

    if (target?.kind === 'prefixed-name') {
      const colon = target.logicalValue.indexOf(':');
      const base = prefixes.get(target.logicalValue.slice(0, colon));
      if (colon >= 0 && base !== undefined) {
        graphTargets.push({
          kind: 'iri',
          iri: `${base}${target.logicalValue.slice(colon + 1)}`,
          keywordTokenIndex: index,
          targetTokenIndex: index + 1,
          braceDepth: braceDepths[index],
        });
        continue;
      }
    }

    graphTargets.push({
      kind: 'invalid',
      keywordTokenIndex: index,
      targetTokenIndex: index + 1,
      braceDepth: braceDepths[index],
    });
  }

  return {
    source: prepared.source,
    prepared,
    structure,
    operation: operationToken?.kind === 'word'
      ? operationToken.upper
      : null,
    where,
    datasetInsertionOffset,
    readsOnlyDeclaredNamedSet: readsOnlyDeclaredNamedSet(prepared, structure, where),
    queryVariables: variablesInRange(prepared, 0, prepared.tokens.length),
    whereVariables: where
      ? variablesInRange(prepared, where.openingTokenIndex + 1, where.closingTokenIndex)
      : [],
    prefixes,
    hasDatasetClause,
    hasServiceClause,
    ...readSolutionAnalysis(prepared, structure, where),
    hasGraphClause: graphTargets.length > 0,
    graphTargets,
    graphVariables,
  };
}

export interface ResolvedSelect {
  readonly entry: SolutionSelect;
  readonly where: SparqlQueryGroupRange | null;
  readonly outputs: readonly SparqlQueryVariable[];
  readonly children: ResolvedSelect[];
}

/** Resolve bottom-up so SELECT * sees only each child's outputs.
 * FILTER/EXISTS, MINUS and BIND inputs do not introduce variables. */
export function resolveSelectProjection(scope: PreparedSparqlQuery, entry: SolutionSelect): ResolvedSelect {
  const children = entry.children.map(child => resolveSelectProjection(scope, child));
  const { prepared, structure } = scope;
  const { tokens } = prepared;
  const { selectTokenIndex: index, projectionTokenIndex: start, endTokenIndex: end, wildcard } = entry;
  const { where } = readSparqlQueryBoundaries(prepared, structure, {
    operationTokenIndex: index, endTokenIndex: end,
  });
  if (!where) return { entry, where: null, outputs: [], children };
  if (wildcard) return { entry, where, children, outputs: selectBodyVariables(scope, { entry, where, children }) };
  const { names, add } = variableCollector(scope);
  for (let i = start; i < where.openingTokenIndex; i++) {
    if (structure.parentheses.depthBefore[i] === structure.parentheses.depthBefore[index]
      || isSparqlKeyword(tokens, i - 1, 'AS')) add(i);
  }
  return { entry, where, children, outputs: [...names.values()] };
}

function variableCollector(scope: PreparedSparqlQuery) {
  const { tokens } = scope.prepared;
  const names = new Map<string, SparqlQueryVariable>();
  const add = (i: number) => {
    const token = tokens[i];
    if (token?.kind !== 'variable') return;
    const logicalName = token.logicalValue.slice(1);
    names.set(logicalName, { source: token.raw, logicalName });
  };
  return { names, add };
}

export function groupBindingVariables(
  scope: PreparedSparqlQuery, opening: number, closing: number, children: readonly ResolvedSelect[],
) {
  const { names, add } = variableCollector(scope);
  const nested = new Map(children.map(child => [child.entry.selectTokenIndex, child]));
  visitGroupBindings(scope, opening, closing, add, index => {
    const child = nested.get(index);
    if (!child) return;
    for (const output of child.outputs) names.set(output.logicalName, output);
    return child.entry.endTokenIndex;
  });
  return { names, add };
}

/** Locate a projected alias or a terminal BIND and classify each other use of its target. */
export function projectedAssignment(scope: PreparedSparqlQuery, select: ResolvedSelect, opening: number) {
  const { where, entry } = select;
  const { tokens } = scope.prepared;
  if (!where || opening < entry.projectionTokenIndex) return;
  const assignment = readSparqlAssignment(scope, opening);
  if (!assignment) return;
  const bind = isSparqlKeyword(tokens, opening - 1, 'BIND');
  if (bind ? assignment.closing + 1 !== where.closingTokenIndex : opening >= where.openingTokenIndex) return;
  const span = { start: tokens[bind ? opening - 1 : opening]!.start, end: tokens[assignment.closing]!.end };
  const references = [];
  for (let i = entry.projectionTokenIndex; i < entry.endTokenIndex; i++) {
    const t = tokens[i]!;
    if (t.kind !== 'variable' || t.logicalValue.slice(1) !== assignment.name || i === assignment.targetIndex) continue;
    references.push({ start: t.start, end: t.end, projected: i < where.openingTokenIndex &&
      scope.structure.parentheses.depthBefore[i] === scope.structure.parentheses.depthBefore[entry.selectTokenIndex] });
  }
  return { ...assignment, span, bind, references };
}

/** Variables visible from a SELECT body, including only the projected outputs of its children. */
export function selectBodyVariables(
  scope: PreparedSparqlQuery,
  { entry, where, children }: Pick<ResolvedSelect, 'entry' | 'where' | 'children'>,
): SparqlQueryVariable[] {
  if (!where) return [];
  const { valuesTokenIndex, endTokenIndex } = entry;
  const { names, add } = groupBindingVariables(scope, where.openingTokenIndex, where.closingTokenIndex, children);
  if (valuesTokenIndex !== undefined) for (let i = valuesTokenIndex + 1; i < endTokenIndex; i++) add(i);
  return [...names.values()];
}
