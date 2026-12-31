import { isSparqlKeyword, isSparqlWordPayload, type ValidPreparedSparql } from './sparql-lexical-scanner.js';
import type { PreparedSparqlQuery } from './sparql-query.js';
import type { SparqlStructure } from './sparql-structure.js';

export interface SparqlSolutionModifiers {
  readonly hasLimit: boolean;
  readonly hasOffset: boolean;
  readonly hasOrderBy: boolean;
  /** Raw source coordinate before trailing VALUES, or the end of the query. */
  readonly insertionOffset: number;
}

function solutionModifierAt({ tokens }: ValidPreparedSparql, index: number) {
  const token = tokens[index], next = tokens[index + 1];
  if (token?.kind !== 'word' || isSparqlWordPayload(tokens, index)) return;
  if (token.upper === 'LIMIT' || token.upper === 'OFFSET') return token.upper;
  if (token.upper === 'ORDER' && next?.kind === 'word' && next.upper === 'BY') return 'ORDER BY';
}

/** Half-open token ranges. Convert to source offsets only when rendering text. */
export interface SolutionSelect {
  readonly selectTokenIndex: number;
  readonly endTokenIndex: number;
  readonly projectionTokenIndex: number;
  readonly distinct: boolean;
  readonly wildcard: boolean;
  readonly children: SolutionSelect[];
  sliceTokenIndex?: number;
  orderTokenIndex?: number;
  valuesTokenIndex?: number;
}

/** One lexical pass assigns each modifier to its own SELECT. Token
 * coordinates stay in the original source, including for nested pages. */
export function readSolutionAnalysis(prepared: ValidPreparedSparql, structure: SparqlStructure, where: PreparedSparqlQuery['where']) {
  let hasLimit = false, hasOffset = false, hasOrderBy = false;
  let insertionOffset = prepared.source.length;
  const roots: SolutionSelect[] = [];
  const selects: SolutionSelect[] = [];
  const parents: SolutionSelect[] = [];
  let modified = false;
  for (const [index, token] of prepared.tokens.entries()) {
    const depth = structure.braces.depthBefore[index]!;
    while (parents.length && parents.at(-1)!.endTokenIndex <= index) parents.pop();
    if (token.kind === 'word' && token.upper === 'SELECT' && !isSparqlWordPayload(prepared.tokens, index)) {
      const end = depth ? structure.braces.matchingTokenIndexes[index - 1] : prepared.tokens.length;
      if (end !== undefined && end > index) {
        const distinct = isSparqlKeyword(prepared.tokens, index + 1, 'DISTINCT');
        const start = index + (distinct || isSparqlKeyword(prepared.tokens, index + 1, 'REDUCED') ? 2 : 1);
        const first = prepared.tokens[start];
        const wildcard = first?.kind === 'symbol' && first.logicalValue === '*';
        const entry: SolutionSelect = {
          selectTokenIndex: index, endTokenIndex: end, projectionTokenIndex: start, distinct, wildcard, children: [],
        };
        (parents.at(-1)?.children ?? roots).push(entry);
        parents.push(entry);
        selects.push(entry);
      }
    }
    const owner = parents.at(-1);
    const ownClause = owner && structure.braces.depthBefore[owner.selectTokenIndex] === depth;
    if (ownClause && isSparqlKeyword(prepared.tokens, index, 'VALUES')) owner.valuesTokenIndex = index;
    if (depth === 0 && isSparqlKeyword(prepared.tokens, index, 'VALUES')) {
      insertionOffset = Math.min(insertionOffset, token.start);
    }
    const modifier = solutionModifierAt(prepared, index);
    if (!modifier) continue;
    if (depth === 0) {
      if (modifier === 'LIMIT') hasLimit = true;
      if (modifier === 'OFFSET') hasOffset = true;
      if (modifier === 'ORDER BY') hasOrderBy = true;
    }
    modified = true;
    if (ownClause) {
      if (modifier === 'ORDER BY') {
        owner.orderTokenIndex = index + 2;
      } else {
        owner.sliceTokenIndex ??= index;
      }
    }
  }
  const outer = roots.find(entry => entry.selectTokenIndex === prepared.prologue.endTokenIndex);
  const nested = where ? (outer?.children ?? roots).filter(child =>
    child.selectTokenIndex > where.openingTokenIndex && child.endTokenIndex <= where.closingTokenIndex) : [];
  return {
    solutionPlan: { modified, roots, selects, outer, nested },
    solutionModifiers: { hasLimit, hasOffset, hasOrderBy, insertionOffset },
  };
}

/** Add only outer SELECT modifiers, leaving nested queries and raw source intact. */
export function boundPreparedSelect(query: PreparedSparqlQuery, limit: number, offset = 0): string {
  if (query.operation !== 'SELECT' || query.solutionModifiers.hasLimit || query.solutionModifiers.hasOffset) {
    throw new Error('Expected a SELECT query without outer LIMIT or OFFSET');
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('Expected a positive safe integer limit and nonnegative safe integer offset');
  }
  const insertion = query.solutionModifiers.insertionOffset;
  // VALUES follows solution modifiers in SPARQL 1.1; newlines also close comments.
  const modifiers = `\nLIMIT ${limit}${offset ? ` OFFSET ${offset}` : ''}\n`;
  return query.source.slice(0, insertion) + modifiers + query.source.slice(insertion);
}
