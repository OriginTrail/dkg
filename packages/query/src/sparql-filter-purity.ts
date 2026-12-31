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

const FRESH_IDENTIFIERS = new Set(['UUID', 'STRUUID', 'BNODE']);

/** Query-stable NOW and extension calls are not classified as pure. */
export function expressionCall(scope: PreparedSparqlQuery, index: number) {
  const tokens = scope.prepared.tokens;
  const token = tokens[index], next = tokens[index + 1];
  if (next?.kind !== 'symbol' || next.logicalValue !== '(') return;
  if (token.kind === 'iri' || token.kind === 'prefixed-name') return 'extension';
  if (token.kind !== 'word') return;
  if (PURE_FUNCTIONS.has(token.upper)) return 'pure';
  if (FRESH_IDENTIFIERS.has(token.upper)) return 'fresh';
  if (token.upper === 'RAND') return 'volatile';
  return 'other';
}

/** Unknown calls are impure; strings, IRIs and comments cannot impersonate calls. */
export function hasOnlyPureFilters(scope: PreparedSparqlQuery,
  filters: readonly { expressionStart: number; end: number }[]): boolean {
  const tokens = scope.prepared.tokens;
  let first = 0;
  for (const filter of filters) {
    while (first < tokens.length && tokens[first].start < filter.expressionStart) first++;
    for (; first < tokens.length && tokens[first].start < filter.end; first++) {
      const token = tokens[first];
      const call = expressionCall(scope, first);
      if (call === 'extension') return false;
      if (token.kind === 'word' && !EXPRESSION_WORDS.has(token.upper) && call !== 'pure') return false;
    }
  }
  return true;
}
