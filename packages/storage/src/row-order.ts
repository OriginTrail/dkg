/**
 * The order for reading the rows of a graph page by page: `ORDER BY ${ROW_ORDER}`.
 *
 * `ORDER BY ?s ?p ?o` compares values. Every store then sorts the numbers, dates and
 * text of one property in its own way, and values such as 1 and 1.0 have no order at
 * all, so a page could leave a row out or bring it twice. By their letters all values
 * have the same place on every store, each one its own.
 */
export const ROW_ORDER = '?s ?p STR(?o) DATATYPE(?o) LANG(?o) ?o';
