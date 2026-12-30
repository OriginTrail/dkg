import { hasAggregation } from './sparql-solution-set-modifiers.js';
import type { PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';

/**
 * Plain unordered projection preserves the number of solution mappings. Its
 * outer LIMIT can therefore also bound the internal graph-selection subquery.
 * DISTINCT, aggregates, expressions, ordering, offsets and trailing VALUES can
 * change the required inputs; leave those shapes to the original planner.
 */
export function graphSubselectLimit(scope: PreparedSparqlQuery): string {
  const page = plainPage(scope);
  return page && !page.distinct ? ` LIMIT ${page.limit}` : '';
}

/**
 * The projection and LIMIT of a plain unordered DISTINCT page. The internal
 * subquery may answer it as it stands: DISTINCT over the same variables, then
 * the LIMIT. The store can then stop at the last row instead of reading it all.
 */
export function distinctSubselectPage(scope: PreparedSparqlQuery): { projection: string; limit: string } | undefined {
  const page = plainPage(scope);
  return page?.distinct ? page : undefined;
}

/** Whether the query answers DISTINCT rows of plain variables, not grouped: equal matches then need no DISTINCT of their own. */
export function answersDistinctRows(scope: PreparedSparqlQuery): boolean {
  return plainProjection(scope)?.distinct === true && !hasAggregation(scope);
}

function plainProjection(scope: PreparedSparqlQuery): { distinct: boolean; projection: string } | undefined {
  if (scope.operation !== 'SELECT' || !scope.where) return undefined;
  const { prepared: { tokens, prologue }, where } = scope;
  const projection = tokens.slice(prologue.endTokenIndex + 1, where.openingTokenIndex);
  const end = projection.at(-1);
  if (end?.kind === 'word' && end.upper === 'WHERE') projection.pop();
  const distinct = projection[0]?.kind === 'word' && projection[0].upper === 'DISTINCT';
  if (distinct) projection.shift();
  const plain = projection.length > 0 && (projection.every(t => t.kind === 'variable')
    || (projection.length === 1 && projection[0].kind === 'symbol' && projection[0].logicalValue === '*'));
  return plain ? { distinct, projection: projection.map(t => t.raw).join(' ') } : undefined;
}

function plainPage(scope: PreparedSparqlQuery): { distinct: boolean; projection: string; limit: string } | undefined {
  const selected = plainProjection(scope);
  if (!selected || !scope.where) return undefined;
  const tail = scope.prepared.tokens.slice(scope.where.closingTokenIndex + 1);
  if (tail.length !== 2 || tail[0].kind !== 'word' || tail[0].upper !== 'LIMIT'
    || tail[1].kind !== 'number' || !/^[0-9]+$/.test(tail[1].logicalValue)
    || !Number.isSafeInteger(Number(tail[1].logicalValue))) return undefined;
  return { ...selected, limit: tail[1].logicalValue };
}
