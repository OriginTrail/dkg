import { Store, namedNode, literal, quad } from 'oxigraph';
export const NS = 'https://dkg.network/search#';
export const MP = 'https://dkg.network/marketplace#';
export const TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
export function iri(store: Store, s: string, p: string, o: string) {
  store.add(quad(namedNode(s), namedNode(p), namedNode(o)));
}
export function value(store: Store, s: string, p: string, o: string | number | boolean) {
  const term =
    typeof o === 'string'
      ? literal(o)
      : literal(
          String(o),
          namedNode('http://www.w3.org/2001/XMLSchema#' + (typeof o === 'boolean' ? 'boolean' : 'integer')),
        );
  store.add(quad(namedNode(s), namedNode(p), term));
}
export function bindings(store: Store, query: string): Array<Record<string, string>> {
  const result = store.query(query);
  if (!Array.isArray(result)) throw new Error('EXPECTED_SELECT');
  return result.map((row) => {
    if (!(row instanceof Map)) throw new Error('EXPECTED_BINDINGS');
    return Object.fromEntries([...row].map(([name, term]) => [name, term.value]));
  });
}
