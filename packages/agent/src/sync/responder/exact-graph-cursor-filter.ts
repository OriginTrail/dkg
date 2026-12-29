import { formatTerm } from './row-serialization.js';

interface ExactGraphCursorTerms {
  readonly s: string;
  readonly p: string;
  readonly o: string;
}

/** Datatypes whose SPARQL value comparison is numeric/date-like, not lexical. */
const SPARQL_VALUE_ORDERED_DATATYPES = [
  'http://www.w3.org/2001/XMLSchema#boolean',
  'http://www.w3.org/2001/XMLSchema#date',
  'http://www.w3.org/2001/XMLSchema#dateTime',
  'http://www.w3.org/2001/XMLSchema#dateTimeStamp',
  'http://www.w3.org/2001/XMLSchema#dayTimeDuration',
  'http://www.w3.org/2001/XMLSchema#decimal',
  'http://www.w3.org/2001/XMLSchema#double',
  'http://www.w3.org/2001/XMLSchema#duration',
  'http://www.w3.org/2001/XMLSchema#float',
  'http://www.w3.org/2001/XMLSchema#gDay',
  'http://www.w3.org/2001/XMLSchema#gMonth',
  'http://www.w3.org/2001/XMLSchema#gMonthDay',
  'http://www.w3.org/2001/XMLSchema#gYear',
  'http://www.w3.org/2001/XMLSchema#gYearMonth',
  'http://www.w3.org/2001/XMLSchema#integer',
  'http://www.w3.org/2001/XMLSchema#nonNegativeInteger',
  'http://www.w3.org/2001/XMLSchema#nonPositiveInteger',
  'http://www.w3.org/2001/XMLSchema#negativeInteger',
  'http://www.w3.org/2001/XMLSchema#positiveInteger',
  'http://www.w3.org/2001/XMLSchema#long',
  'http://www.w3.org/2001/XMLSchema#int',
  'http://www.w3.org/2001/XMLSchema#short',
  'http://www.w3.org/2001/XMLSchema#time',
  'http://www.w3.org/2001/XMLSchema#byte',
  'http://www.w3.org/2001/XMLSchema#unsignedLong',
  'http://www.w3.org/2001/XMLSchema#unsignedInt',
  'http://www.w3.org/2001/XMLSchema#unsignedShort',
  'http://www.w3.org/2001/XMLSchema#unsignedByte',
  'http://www.w3.org/2001/XMLSchema#yearMonthDuration',
] as const;

function hasValueOrderedDatatype(term: string): boolean {
  return SPARQL_VALUE_ORDERED_DATATYPES
    .some((datatype) => term.endsWith(`^^<${datatype}>`));
}

export function hasUnsupportedExactGraphCursorTerm(cursor: ExactGraphCursorTerms): boolean {
  // Blank node identity is local to the store. Keep numeric and date
  // boundaries on OFFSET too: serializing a cursor may change their spelling.
  return [cursor.s, cursor.p, cursor.o].some((term) => (
    term.startsWith('_:') || hasValueOrderedDatatype(term)
  ));
}

// Sort literals by their RDF term components, never by their SPARQL
// value. A number, a date and a string may be incomparable or tie. Blank
// nodes and IRIs keep their native order ahead of literals.
export const EXACT_GRAPH_ORDER = `ORDER BY ?s ?p (isLiteral(?o))
  (IF(isLiteral(?o), STR(?o), ?o))
  (IF(isLiteral(?o), STR(DATATYPE(?o)), ""))
  (IF(isLiteral(?o), LANG(?o), ""))`;

function termAfterExactGraphCursor(variable: string, cursorTerm: string): string {
  const formatted = formatTerm(cursorTerm);
  if (!cursorTerm.startsWith('"')) {
    return `(isLiteral(${variable}) || (isIRI(${variable}) && STR(${variable}) > STR(${formatted})))`;
  }
  return `(isLiteral(${variable}) && (
    STR(${variable}) > STR(${formatted})
    || (STR(${variable}) = STR(${formatted}) && (
      STR(DATATYPE(${variable})) > STR(DATATYPE(${formatted}))
      || (DATATYPE(${variable}) = DATATYPE(${formatted}) && LANG(${variable}) > LANG(${formatted}))
    ))
  ))`;
}

export function exactGraphCursorFilter(cursor: ExactGraphCursorTerms): string {
  const s = formatTerm(cursor.s);
  const p = formatTerm(cursor.p);
  return `(
    ${termAfterExactGraphCursor('?s', cursor.s)}
    || (?s = ${s} && ${termAfterExactGraphCursor('?p', cursor.p)})
    || (
      ?s = ${s}
      && ?p = ${p}
      && ${termAfterExactGraphCursor('?o', cursor.o)}
    )
  )`;
}

