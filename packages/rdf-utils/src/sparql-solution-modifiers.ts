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

export interface SolutionSelect {
  readonly index: number;
  readonly end: number;
  readonly start: number;
  readonly distinct: boolean;
  readonly wildcard: boolean;
  readonly parentIndex?: number;
  readonly children: SolutionSelect[];
  sliced: boolean;
  values?: number;
}

/** One lexical pass assigns each modifier to its own SELECT. Token
 * coordinates stay in the original source, including for nested pages. */
export function solutionProjectionPlan({ prepared, structure }: PreparedSparqlQuery) {
  const owners = new Map<number, number>();
  const selects = new Map<number, SolutionSelect>();
  const parents: SolutionSelect[] = [];
  let modified = false;
  for (const [index, token] of prepared.tokens.entries()) {
    const depth = structure.braces.depthBefore[index]!;
    if (token.kind === 'symbol' && token.logicalValue === '{') owners.delete(depth + 1);
    if (token.kind === 'word' && token.upper === 'SELECT' && !isSparqlWordPayload(prepared.tokens, index)) {
      const end = depth ? structure.braces.matchingTokenIndexes[index - 1] : prepared.tokens.length;
      if (end !== undefined && end > index) {
        owners.set(depth, index);
        const distinct = isSparqlKeyword(prepared.tokens, index + 1, 'DISTINCT');
        const start = index + (distinct || isSparqlKeyword(prepared.tokens, index + 1, 'REDUCED') ? 2 : 1);
        const first = prepared.tokens[start];
        const wildcard = first?.kind === 'symbol' && first.logicalValue === '*';
        while (parents.length && parents.at(-1)!.end <= index) parents.pop();
        const entry: SolutionSelect = { index, end, sliced: false, start, distinct, wildcard, parentIndex: parents.at(-1)?.index, children: [] };
        parents.at(-1)?.children.push(entry);
        parents.push(entry);
        selects.set(index, entry);
      }
    }
    const owner = owners.get(depth);
    if (owner !== undefined && isSparqlKeyword(prepared.tokens, index, 'VALUES')) selects.get(owner)!.values = index;
    const modifier = solutionModifierAt(prepared, index);
    if (!modifier) continue;
    modified = true;
    if (owner !== undefined && modifier !== 'ORDER BY') selects.get(owner)!.sliced = true;
  }
  return { modified, selects };
}

/** Syntax facts only; request ceilings and complete/page policy belong to callers. */
export function readSolutionModifiers(prepared: ValidPreparedSparql, structure: SparqlStructure): SparqlSolutionModifiers {
  let hasLimit = false, hasOffset = false, hasOrderBy = false;
  let insertionOffset = prepared.source.length;
  for (const [index, token] of prepared.tokens.entries()) {
    if (structure.braces.depthBefore[index] !== 0) continue;
    if (token.kind === 'word' && token.upper === 'VALUES' && !isSparqlWordPayload(prepared.tokens, index)) {
      insertionOffset = Math.min(insertionOffset, token.start);
    }
    const modifier = solutionModifierAt(prepared, index);
    if (modifier === 'LIMIT') hasLimit = true;
    if (modifier === 'OFFSET') hasOffset = true;
    if (modifier === 'ORDER BY') hasOrderBy = true;
  }
  return { hasLimit, hasOffset, hasOrderBy, insertionOffset };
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
