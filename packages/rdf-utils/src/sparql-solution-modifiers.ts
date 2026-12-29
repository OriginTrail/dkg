import { isSparqlWordPayload, type ValidPreparedSparql } from './sparql-lexical-scanner.js';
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

/** Match a modifier to the SELECT at its own brace depth. */
export function* scopedSolutionModifiers({ prepared, structure }: PreparedSparqlQuery) {
  const { tokens } = prepared;
  const owners = new Map<number, number>();
  for (const [index, token] of tokens.entries()) {
    const depth = structure.braces.depthBefore[index]!;
    if (token.kind === 'symbol' && token.logicalValue === '{') owners.delete(depth + 1);
    if (token.kind === 'word' && token.upper === 'SELECT' && !isSparqlWordPayload(tokens, index)) {
      owners.set(depth, index);
    }
    const modifier = solutionModifierAt(prepared, index);
    if (modifier) yield { modifier, depth, selectIndex: owners.get(depth) };
  }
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
