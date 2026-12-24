// SPDX-License-Identifier: Apache-2.0
import type { PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';

/**
 * True when a query carries a solution-set modifier whose semantics
 * cannot be reconstructed from separately read result slices: DISTINCT,
 * ORDER BY, LIMIT, OFFSET, GROUP BY, HAVING, or an aggregate function.
 * The per-graph fallback of a view rejects these shapes, and the combined
 * route reads published data and shared memory in one query for them.
 *
 * With `removesEqualRows` the caller removes equal rows after putting its
 * slices together, which is all that DISTINCT asks for.
 *
 * Consume the canonical prepared token stream so active UCHAR spellings are
 * decoded exactly as they will be for execution while strings, comments, and
 * IRI bodies remain opaque. The aggregate check is intentionally broad — any
 * standard aggregate invalidates naive concatenation because per-graph
 * partial aggregates cannot be combined post-hoc. A modifier of a nested
 * SELECT counts too.
 */
export function hasCrossGraphUnsafeModifier(
  scope: PreparedSparqlQuery, { removesEqualRows = false }: { removesEqualRows?: boolean } = {},
): boolean {
  const tokens = scope.prepared.tokens;
  const singleWordModifiers = new Set(['HAVING', 'LIMIT', 'OFFSET', ...(removesEqualRows ? [] : ['DISTINCT'])]);
  const aggregates = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'SAMPLE', 'GROUP_CONCAT']);
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token?.kind !== 'word') continue;
    if (singleWordModifiers.has(token.upper)) return true;
    const next = tokens[index + 1];
    if (
      (token.upper === 'ORDER' || token.upper === 'GROUP')
      && next?.kind === 'word'
      && next.upper === 'BY'
    ) return true;
    if (
      aggregates.has(token.upper)
      && next?.kind === 'symbol'
      && next.logicalValue === '('
    ) return true;
  }
  return false;
}
