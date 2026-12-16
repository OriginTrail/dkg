import type { PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';

// Only deterministic SPARQL built-ins. RAND, UUID, STRUUID, BNODE, NOW and
// extension/cast calls deliberately stay on the retained-row side of dedup.
const PURE_FUNCTIONS = new Set([
  'STR', 'LANG', 'LANGMATCHES', 'DATATYPE', 'BOUND', 'ISIRI', 'ISURI', 'ISBLANK',
  'ISLITERAL', 'ISNUMERIC', 'SAMETERM', 'STRLANG', 'STRDT',
  'STRLEN', 'SUBSTR', 'UCASE', 'LCASE', 'STRSTARTS', 'STRENDS', 'CONTAINS',
  'STRBEFORE', 'STRAFTER', 'CONCAT', 'ENCODE_FOR_URI', 'REGEX', 'REPLACE',
  'ABS', 'ROUND', 'CEIL', 'FLOOR', 'IF', 'COALESCE',
  'YEAR', 'MONTH', 'DAY', 'HOURS', 'MINUTES', 'SECONDS', 'TIMEZONE', 'TZ',
  'MD5', 'SHA1', 'SHA256', 'SHA384', 'SHA512',
]);
const EXPRESSION_WORDS = new Set(['TRUE', 'FALSE', 'IN', 'NOT']);

/** Unknown calls are impure; strings, IRIs and comments cannot impersonate calls. */
export function hasOnlyPureFilters(scope: PreparedSparqlQuery,
  filters: readonly { expressionStart: number; end: number }[]): boolean {
  const tokens = scope.prepared.tokens;
  let first = 0;
  for (const filter of filters) {
    while (first < tokens.length && tokens[first].start < filter.expressionStart) first++;
    for (; first < tokens.length && tokens[first].start < filter.end; first++) {
      const token = tokens[first], next = tokens[first + 1];
      const call = next?.kind === 'symbol' && next.logicalValue === '(';
      if ((token.kind === 'iri' || token.kind === 'prefixed-name') && call) return false;
      if (token.kind === 'word' && !EXPRESSION_WORDS.has(token.upper)
        && !(call && PURE_FUNCTIONS.has(token.upper))) return false;
    }
  }
  return true;
}
