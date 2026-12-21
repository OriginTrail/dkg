import { Store, namedNode } from 'oxigraph';
import type { Offer } from '../../packages/marketplace/src/offers.js';
import { digest, type Document, type Snapshot } from './search-index.js';
const S = 'https://dkg.network/search#',
  RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
const SKOS = 'http://www.w3.org/2004/02/skos/core#';
export const PROJECTION = {
  version: 1,
  languageMatching: 'exact',
  taskAncestors: 'skos:broader',
  normalization: 'NFC',
  textPredicates: [
    RDFS + 'label',
    'http://purl.org/dc/terms/description',
    SKOS + 'prefLabel',
    SKOS + 'altLabel',
  ],
};
export function projectionDigestOf(store: Store): string {
  const vocabulary = store
    .match(null, null, null)
    .filter((q) => q.predicate.value.startsWith(SKOS))
    .map((q) => q.toString())
    .sort();
  return digest({ rules: PROJECTION, vocabulary });
}

/** Input offers must come from the existing router's verified active-offer view. */
export function project(
  store: Store,
  offers: Offer[],
  sourceRevision: string,
  now = new Date().toISOString(),
): Snapshot {
  const objects = (subject: string, predicate: string) =>
    store.match(namedNode(subject), namedNode(predicate), null).map((q) => q.object);
  const strings = (subject: string, predicate: string) =>
    objects(subject, predicate)
      .map((t) => t.value.normalize('NFC'))
      .sort();
  function ancestors(start: string, active = new Set<string>(), seen = new Set<string>()): string[] {
    if (active.has(start)) throw new Error('CYCLIC_TASK_VOCABULARY');
    if (seen.has(start)) return [];
    if (seen.size >= 128) throw new Error('TASK_VOCABULARY_TOO_LARGE');
    seen.add(start);
    active.add(start);
    const parents = objects(start, SKOS + 'broader');
    if (parents.some((p) => p.termType !== 'NamedNode')) throw new Error('INVALID_TASK_CONCEPT');
    const found = [start, ...parents.flatMap((p) => ancestors(p.value, active, seen))];
    active.delete(start);
    return found;
  }
  const documents: Document[] = offers
    .map((offer) => {
      // The signed model IRI is the capability subject in this fixture's declared projection.
      const capability = offer.model;
      const tasks = [...new Set(strings(capability, S + 'task').flatMap((t) => ancestors(t)))].sort();
      const conceptText = tasks.flatMap((t) => [
        ...strings(t, SKOS + 'prefLabel'),
        ...strings(t, SKOS + 'altLabel'),
      ]);
      const labels = strings(capability, RDFS + 'label');
      const text = [
        ...labels,
        ...strings(capability, 'http://purl.org/dc/terms/description'),
        ...conceptText,
      ].join('\n');
      const key = ['mock:31337', 'prototype-marketplace', String(offer.seller), offer.serviceId].join('|');
      return {
        documentKey: key,
        offerIri: 'urn:prototype:offer:' + digest([key, offer.signedAt, offer.signature]),
        serviceId: offer.serviceId,
        seller: String(offer.seller),
        label: labels[0] ?? capability,
        sourceRevision: digest([sourceRevision, offer.signature]),
        text,
        facets: {
          serviceKinds: ['inference'],
          tasks,
          inputTypes: strings(capability, S + 'inputType'),
          outputTypes: strings(capability, S + 'outputType'),
          languages: strings(capability, S + 'languageTag').map((s) => s.toLowerCase()),
          sellers: [`urn:prototype:core:${offer.seller}`],
        },
      };
    })
    .sort((a, b) => (a.documentKey < b.documentKey ? -1 : 1));
  const content = { createdAt: now, projectionDigest: projectionDigestOf(store), documents };
  return { ...content, ref: 'urn:prototype:snapshot:' + digest(content) };
}
