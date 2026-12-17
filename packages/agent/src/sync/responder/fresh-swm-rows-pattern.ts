import { assertSafeIri, sparqlString } from '@origintrail-official/dkg-core';

const marker = '/.well-known/genid/';

/** Count and page the same graph-local set. Avoid a row × root product:
 * derive the root text once per subject, then join against the fresh roots.
 * A root can itself contain the marker. Those sets need the original exact
 * or prefix comparison because the first marker no longer identifies it.
 */
export function freshSwmRowsPattern(graph: string, roots: readonly string[]): string {
  const triples = `GRAPH <${assertSafeIri(graph)}> { ?s ?p ?o }`;
  const checked = roots.map(root => assertSafeIri(root));
  if (checked.some(root => root.includes(marker))) {
    return `VALUES ?root { ${checked.map(root => `<${root}>`).join(' ')} }
      ${triples}
      FILTER(?s = ?root || STRSTARTS(STR(?s), CONCAT(STR(?root), "${marker}")))`;
  }
  // Bind in a separate group so the values join does not rebind ?rootText.
  return `VALUES ?rootText { ${checked.map(root => sparqlString(root)).join(' ')} }
    {
      ${triples}
      FILTER(isIRI(?s))
      BIND(IF(CONTAINS(STR(?s), "${marker}"), STRBEFORE(STR(?s), "${marker}"), STR(?s)) AS ?rootText)
    }`;
}
