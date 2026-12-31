import { sparqlIri } from '@origintrail-official/dkg-core';
import { EPCIS_NAMESPACES, EPCIS_STANDARD_EVENT_TYPES, EPCIS_TYPE_PREFIX, epcisPropertyIris, standardEpcisEventIris } from './epcis-vocabulary.js';

interface EventDiscoveryContext {
  metaGraph: string;
  /** The earlier public graph, which names the private events of its time. */
  publicGraph: string;
  partition: 'swm' | 'finalized';
}

/**
 * Discover unfiltered events inside their data GRAPH. Declaration takes
 * precedence over legacy class/shape evidence. In shared memory, an event that the
 * public graph names as private may use timing evidence in place of document or
 * publication membership: private payloads are readable there before they have a
 * publication record.
 */
export function buildEpcisEventDiscoveryPattern({ metaGraph, publicGraph, partition }: EventDiscoveryContext): string {
  const standardTypes = standardEpcisEventIris().map(sparqlIri).join(', ');
  const properties = (field: string) => epcisPropertyIris(field).map(sparqlIri).join(' ');
  const rootEvidence = [
    `EXISTS { VALUES ?_eventListPred { ${properties('eventList')} }
      ?_eventList ?_eventListPred ?event . }`,
    `EXISTS { GRAPH ${sparqlIri(metaGraph)} { ?_rootPublication dkg:rootEntity ?event . } }`,
  ];
  // The query reads the time of every event beside this filter (`epcisResponseFieldPattern`),
  // so its term tells whether there is one, without a lookup.
  const hasEventTime = 'BOUND(?_eventTime_term)';
  if (partition === 'swm') {
    rootEvidence.push(`(${hasEventTime}
      && EXISTS { GRAPH ${sparqlIri(publicGraph)} { ?event <http://dkg.io/ontology/privateDataAnchor> "true" . } })`);
  }
  // Membership identifies the event subject, not its discriminator. Prefer
  // a standard class; legacy GS1 extension classes need both timing fields.
  const standardType = `?eventType IN (${standardTypes})`;
  const gs1Type = EPCIS_NAMESPACES.map(prefix =>
    `STRSTARTS(STR(?eventType), "${prefix}")`).join(' || ');
  const hasTimeZone = `EXISTS { VALUES ?_epcis_eventTimeZoneOffset_evidence { ${properties('eventTimeZoneOffset')} }
      ?event ?_epcis_eventTimeZoneOffset_evidence ?_typeEvidence_eventTimeZoneOffset . }`;
  const noStandardType = `NOT EXISTS { ?event a ?_standardEventType .
      FILTER(?_standardEventType IN (${standardTypes})) }`;
  // IF, not && or ||: Oxigraph evaluates their sides in an order of its own, and each
  // EXISTS goes through the list of all graphs. So a resource that cannot be an event,
  // like the document of a capture, has to be out before the first of them.
  return `FILTER(IF(BOUND(?_declaredEventType), true,
    IF(${standardType} || ((${gs1Type}) && ${hasEventTime}),
      IF(IF(${standardType}, true, ${hasTimeZone} && ${noStandardType}), ${rootEvidence.join(' || ')}, false), false)))`;
}

/**
 * Group equivalent standard types under the capture vocabulary's canonical
 * identity, including when aliases occur in different admitted data graphs.
 * Declaration checks use the raw class before grouping; extensions stay exact.
 */
export function buildEpcisEventTypeBinding(): string {
  const expression = EPCIS_STANDARD_EVENT_TYPES.reduceRight((fallback, name) => {
    const aliases = standardEpcisEventIris(name).map(sparqlIri).join(', ');
    return `IF(?_rawEventType IN (${aliases}), ${sparqlIri(`${EPCIS_TYPE_PREFIX}${name}`)}, ${fallback})`;
  }, '?_rawEventType');
  return `BIND(${expression} AS ?eventType)`;
}
