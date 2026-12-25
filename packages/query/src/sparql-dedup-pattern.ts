import type { PreparedSparqlQuery, SparqlLexicalToken } from '@origintrail-official/dkg-rdf-utils/sparql';
import { literalSuffixLength } from './sparql-literal-suffix.js';
import type { VariableAllocator } from './sparql-rewrite-names.js';

interface SourceRange {
  readonly start: number;
  readonly end: number;
  readonly expressionStart: number;
}

const FORBIDDEN_PATTERN_WORDS = new Set([
  'OPTIONAL', 'MINUS', 'SERVICE', 'VALUES', 'BIND', 'SELECT', 'GRAPH', 'EXISTS',
]);
const unsupportedToken = (token: SparqlLexicalToken) =>
  (token.kind === 'word' && FORBIDDEN_PATTERN_WORDS.has(token.upper))
  || (token.kind === 'symbol' && (token.logicalValue === '{' || token.logicalValue === '}'));

function isSupportedFilterExpression(
  tokens: readonly SparqlLexicalToken[],
  start: number,
  end: number,
): boolean {
  for (let index = start; index < end; index++) {
    const token = tokens[index];
    if (unsupportedToken(token)) return false;
    if (token.kind === 'string') {
      const suffix = literalSuffixLength(tokens, index + 1);
      if (suffix < 0) return false;
      index += suffix;
    }
  }
  return true;
}

function isVisibleTripleToken(token: SparqlLexicalToken): boolean {
  switch (token.kind) {
    case 'variable':
    case 'iri':
    case 'prefixed-name':
    case 'number':
      return true;
    case 'word':
      return token.logicalValue === 'a' || token.upper === 'TRUE' || token.upper === 'FALSE';
    case 'symbol':
      return token.logicalValue === '.' || token.logicalValue === ';' || token.logicalValue === ',';
    default:
      return false;
  }
}

/**
 * Read a flat pattern's FILTERs and terms. When every term is visible, one graph
 * matches a mapping at most once. A path or blank node can match the same mapping
 * several ways, and those repeats are part of the caller's results.
 */
export function analyzeDedupPattern(scope: PreparedSparqlQuery): {
  readonly uniqueMappings: boolean;
  readonly filters: readonly SourceRange[];
} | null {
  if (!scope.where) return null;
  const tokens = scope.prepared.tokens;
  const end = scope.where.closingTokenIndex;
  const filters: SourceRange[] = [];
  let visible = true;
  let hasTriple = false;
  for (let index = scope.where.openingTokenIndex + 1; index < end; index++) {
    const token = tokens[index];
    if (token.kind === 'word' && token.upper === 'FILTER') {
      // FILTER ( ... ) or FILTER fn( ... )
      const isOpening = (at: number) => {
        const candidate = tokens[at];
        return candidate?.kind === 'symbol' && candidate.logicalValue === '(';
      };
      const opening = isOpening(index + 1) ? index + 1 : index + 2;
      const closing = isOpening(opening)
        ? scope.structure.parentheses.matchingTokenIndexes[opening] ?? -1
        : -1;
      if (closing <= opening || closing >= end) return null;
      if (!isSupportedFilterExpression(tokens, index + 1, closing)) return null;
      filters.push({ start: token.start, expressionStart: token.end, end: tokens[closing].end });
      index = closing;
      continue;
    }
    if (unsupportedToken(token)) return null;
    hasTriple = true;
    if (token.kind === 'string') {
      const suffix = literalSuffixLength(tokens, index + 1);
      if (suffix < 0) visible = false;
      else index += suffix;
    } else if (!isVisibleTripleToken(token)) {
      visible = false;
    }
  }
  return { uniqueMappings: hasTriple && visible, filters: hasTriple ? filters : [] };
}

const isSymbol = (token: SparqlLexicalToken | undefined, value: string) => token?.kind === 'symbol' && token.logicalValue === value;

/** Whether `VALUES ?v { … }` at `index` lists different absolute IRIs only. Other data may repeat a row or leave it open (UNDEF). */
function listsDifferentIris(scope: PreparedSparqlQuery, index: number): boolean {
  const { tokens } = scope.prepared;
  if (tokens[index + 1]?.kind !== 'variable' || !isSymbol(tokens[index + 2], '{')) return false;
  const seen = new Set<string>();
  const closing = scope.structure.braces.matchingTokenIndexes[index + 2] ?? -1;
  for (let at = index + 3; at < closing; at++) {
    const token = tokens[at];
    if (token.kind !== 'iri' && token.kind !== 'prefixed-name') return false;
    let iri = token.logicalValue;
    if (token.kind === 'prefixed-name') {
      const colon = iri.indexOf(':');
      const base = scope.prefixes.get(iri.slice(0, colon));
      if (base === undefined || iri.includes('\\')) return false;
      iri = `${base}${iri.slice(colon + 1)}`;
    }
    if (!/^[a-z][a-z0-9+.-]*:/i.test(iri) || seen.has(iri)) return false;
    seen.add(iri);
  }
  return closing > index;
}

/** The last token of the FILTER or BIND at `index`: ( … ), fn( … ), EXISTS { … } or NOT EXISTS { … }, or -1. */
function expressionEnd(scope: PreparedSparqlQuery, index: number): number {
  const { tokens } = scope.prepared;
  const opening = [index + 1, index + 2, index + 3].find(at => isSymbol(tokens[at], '(') || isSymbol(tokens[at], '{')) ?? -1;
  const closing = scope.structure[isSymbol(tokens[opening], '(') ? 'parentheses' : 'braces'].matchingTokenIndexes[opening] ?? -1;
  return closing > opening ? closing : -1;
}

/**
 * The pattern with the branches of each UNION numbered in a private variable of that UNION, so that
 * equal matches of two branches are different rows. MINUS and EXISTS add no row to the pattern, and
 * a UNION inside them stays as it is.
 */
export function numberUnionBranches(
  scope: PreparedSparqlQuery, allocate: VariableAllocator,
): { readonly pattern: string; readonly variables: readonly string[] } {
  const { tokens } = scope.prepared;
  const { matchingTokenIndexes } = scope.structure.braces;
  const { openEnd, close, openingTokenIndex, closingTokenIndex } = scope.where!;
  const variables: string[] = [];
  // Each branch by its closing brace.
  const branches = new Map<number, { readonly variable: string; readonly number: number }>();
  for (let index = openingTokenIndex + 1; index < closingTokenIndex; index++) {
    const token = tokens[index];
    if (token.kind !== 'word') continue;
    if (token.upper === 'FILTER' || token.upper === 'BIND') {
      index = Math.max(index, expressionEnd(scope, index));
    } else if (token.upper === 'MINUS') {
      index = matchingTokenIndexes[index + 1] ?? index;
    } else if (token.upper === 'UNION') {
      let before = branches.get(index - 1);
      if (!before) {
        before = { variable: allocate('__dkgBranch'), number: 1 };
        variables.push(before.variable);
        branches.set(index - 1, before);
      }
      branches.set(matchingTokenIndexes[index + 1]!, { variable: before.variable, number: before.number + 1 });
    }
  }
  let pattern = '';
  let cursor = openEnd;
  for (const [closing, { variable, number }] of [...branches].sort(([a], [b]) => a - b)) {
    pattern += `${scope.source.slice(cursor, tokens[closing].start)} BIND(${number} AS ${variable}) `;
    cursor = tokens[closing].start;
  }
  return { pattern: pattern + scope.source.slice(cursor, close), variables };
}

/**
 * Whether two equal rows of the pattern, read from one graph, are always the same match, so that DISTINCT
 * over its variables removes only copies held by other graphs. This holds for triple patterns whose terms
 * are all visible: any two of their rows differ in a variable that both bind, and joining, OPTIONAL,
 * MINUS, FILTER and BIND keep it so. A blank node, path, collection or nested SELECT hides what tells two
 * matches apart, and VALUES can repeat a row. Whatever is not known here counts as hiding something.
 * Two branches of a UNION can match equally, so this holds for one once its branches are numbered
 * (`numberUnionBranches`).
 */
export function equalRowsAreOneMatch(scope: PreparedSparqlQuery): boolean {
  if (!scope.where) return false;
  const { tokens } = scope.prepared;
  const { braces } = scope.structure;
  for (let index = scope.where.openingTokenIndex + 1; index < scope.where.closingTokenIndex; index++) {
    const token = tokens[index];
    if (token.kind === 'word' && (token.upper === 'FILTER' || token.upper === 'BIND')) {
      // An expression adds no row, whatever it holds.
      const end = expressionEnd(scope, index);
      if (end < 0) return false;
      index = end;
    } else if (token.kind === 'word' && token.upper === 'VALUES') {
      if (!listsDifferentIris(scope, index)) return false;
      index = braces.matchingTokenIndexes[index + 2]!;
    } else if (token.kind === 'string') {
      const suffix = literalSuffixLength(tokens, index + 1);
      if (suffix < 0) return false;
      index += suffix;
    } else if (!isVisibleTripleToken(token) && !isSymbol(token, '{') && !isSymbol(token, '}')
      && !(token.kind === 'word' && ['OPTIONAL', 'MINUS', 'UNION'].includes(token.upper))) {
      return false;
    }
  }
  return true;
}
