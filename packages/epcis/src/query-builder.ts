import { buildEpcisEventDiscoveryPattern, buildEpcisEventTypeBinding } from './epcis-event-discovery.js';
import {
  EPCIS_DECLARED_EVENT_TYPE,
  EPCIS_CURRENT_PREFIX,
  epcisPropertyIris,
  EPCIS_TYPE_PREFIX,
  resolveEpcisQueryEventType,
} from './epcis-vocabulary.js';
import {
  contextGraphDataUri,
  contextGraphMetaUri,
  contextGraphPrivateUri,
  contextGraphSharedMemoryUri,
  contextGraphSharedMemoryMetaUri,
  contextGraphSubGraphPrivateUri,
  contextGraphSubGraphUri,
  sparqlIri,
} from '@origintrail-official/dkg-core';
import type { EpcisQueryParams } from './types.js';

/** Invalid EPCIS query input, translated to HTTP 400 by the route boundary. */
export class EpcisQueryInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EpcisQueryInputError';
  }
}

const PREFIXES = `
PREFIX epcis: <${EPCIS_TYPE_PREFIX}>
PREFIX epcisCurrent: <${EPCIS_CURRENT_PREFIX}>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
PREFIX dkg: <http://dkg.io/ontology/>
`;

/** Escape special characters in SPARQL string literals. */
export function escapeSparql(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Normalize a GS1 CBV vocabulary value to a full URI.
 * Accepts shorthand (e.g., "assembling" with prefix "BizStep") or full URI passthrough.
 */
export function normalizeGs1Vocabulary(prefix: 'BizStep' | 'Disp', value: string): string {
  if (!value || typeof value !== 'string') {
    throw new Error(`Invalid ${prefix} value`);
  }
  if (!value.includes('://')) {
    return `https://ref.gs1.org/cbv/${prefix}-${value}`;
  }
  return value;
}

/**
 * Normalize bizStep to full GS1 CBV URI.
 * Accepts shorthand like "assembling" or full URI "https://ref.gs1.org/cbv/BizStep-assembling".
 */
export function normalizeBizStep(value: string): string {
  if (!value || typeof value !== 'string') {
    throw new Error('Invalid bizStep value');
  }
  return normalizeGs1Vocabulary('BizStep', value);
}

function extensionLocalNameFilter(predicateVariable: string, localName: string): string {
  return `FILTER(REPLACE(STR(?${predicateVariable}), "^.*[/#]", "") = "${localName}")`;
}

function propertyAlternatives(...properties: string[]): string {
  return epcisPropertyIris(...properties).map(sparqlIri).join(' ');
}

/** VALUES keeps vocabulary alternatives out of Blazegraph's nested UNION path. */
function epcisPropertyPattern(property: string, object: string, bindingSuffix = 'value'): string {
  const predicate = `?_epcis_${property}_${bindingSuffix}`;
  return `{ VALUES ${predicate} { ${propertyAlternatives(property)} }
      ?event ${predicate} ${object} . }`;
}

/**
 * Bind one response field from either namespace. The two can carry one value as
 * different RDF terms (a plain string and a typed literal, a literal and an IRI).
 * GROUP BY keys on the term, so the field is grouped on its lexical form.
 */
function epcisResponseFieldPattern(property: string): string {
  const predicate = `?_epcis_${property}_value`;
  const term = `?_${property}_term`;
  return `{ VALUES ${predicate} { ${propertyAlternatives(property)} }
      ?event ${predicate} ${term} .
      BIND(STR(${term}) AS ?${property}) }`;
}

/**
 * Build a composite SPARQL query for EPCIS events.
 *
 * Adapted for v9's flat data graph model:
 * - Data lives in GRAPH <did:dkg:context-graph:{id}>
 * - UAL provenance is resolved via OPTIONAL join to GRAPH <did:dkg:context-graph:{id}/_meta>
 * - Groups by ?event (the event URI) instead of ?ual (the graph URI)
 *
 * A store reads the fields of every matching event before it applies LIMIT.
 * Pass the `events` found by `buildEpcisPageQuery` for the same params to read
 * the fields of only those events. The rows returned are the same.
 */
export function buildEpcisQuery(params: EpcisQueryParams, contextGraphId: string, events?: readonly string[]): string {
  return buildEventQuery(params, contextGraphId, { select: 'rows', events });
}

/**
 * Find the events that can have a row in the requested page, without reading
 * the fields that only the response needs: same filters, same order.
 *
 * An event has one row per combination of its field values and assets, so this
 * query can't know how many rows come before the page. But each (event, time)
 * pair has at least one row, so the first offset + limit pairs always contain
 * the first offset + limit rows. `buildEpcisQuery` then applies the offset.
 */
export function buildEpcisPageQuery(params: EpcisQueryParams, contextGraphId: string): string {
  return buildEventQuery(params, contextGraphId, { select: 'page' });
}

/** The row limit and offset of a request. */
export function epcisPageBounds(params: EpcisQueryParams): { limit: number; offset: number } {
  const limit = Math.min(Math.max(params.limit ?? 100, 1), 1000);
  const offset = Math.max(params.offset ?? 0, 0);
  if (!Number.isSafeInteger(offset) || offset > 10_000) {
    throw new EpcisQueryInputError('offset must be a safe integer no greater than 10000');
  }
  return { limit, offset };
}

function buildEventQuery(
  params: EpcisQueryParams,
  contextGraphId: string,
  read: { select: 'page' } | { select: 'rows'; events?: readonly string[] },
): string {
  const eventType = params.eventType ? resolveEpcisQueryEventType(params.eventType) : undefined;
  const eventTypeIri = eventType?.iri;
  if (params.eventType && !eventTypeIri) {
    throw new EpcisQueryInputError('eventType must be an EPCIS event name or an absolute event type IRI');
  }
  const externalEventType = eventType?.kind === 'external';
  const partition = params.finalized === false ? 'swm' : 'finalized';
  // Finalized data lands at `<cg>/<sub>` when a sub-graph is targeted —
  // see `packages/agent/src/finalization-handler.ts:358-362`, which
  // calls `contextGraphSubGraphUri(contextGraphId, subGraphName)`.
  // Earlier this branch used `contextGraphDataUri(cg, sub)` which yields
  // `<cg>/context/<sub>` — a different graph URI than where the publisher
  // actually writes, so finalized sub-graph queries returned zero events
  // whenever `subGraphName` was set. The unsub-graph (cg-only) finalized
  // URI keeps `contextGraphDataUri`'s single-arg fallback (`<cg>`).
  const publicGraph =
    partition === 'swm'
      ? contextGraphSharedMemoryUri(contextGraphId, params.subGraphName)
      : params.subGraphName
        ? contextGraphSubGraphUri(contextGraphId, params.subGraphName)
        : contextGraphDataUri(contextGraphId);
  const metaGraph =
    partition === 'swm'
      ? contextGraphSharedMemoryMetaUri(contextGraphId, params.subGraphName)
      : contextGraphMetaUri(contextGraphId);
  const privateGraph = params.subGraphName
    ? contextGraphSubGraphPrivateUri(contextGraphId, params.subGraphName)
    : contextGraphPrivateUri(contextGraphId);

  const sharedRequiredPatterns: string[] = [];
  const filterClauses: string[] = [];
  const optionalClauses: string[] = [];
  // Every page is ordered by the event time, so the page query needs it too.
  const orderClauses: string[] = [];

  // New captures retain auxiliary RDF classes but declare exactly one EPCIS
  // discriminator. Unmarked historical rows use vocabulary and shape evidence.
  sharedRequiredPatterns.push(`OPTIONAL { ?event <${EPCIS_DECLARED_EVENT_TYPE}> ?_declaredEventType . }`);
  filterClauses.push('FILTER(!BOUND(?_declaredEventType) || ?_rawEventType = ?_declaredEventType)');
  sharedRequiredPatterns.push(buildEpcisEventTypeBinding());

  // External classes need both EPCIS timing fields to distinguish events from
  // ordinary RDF. Date filtering also needs eventTime; bind each field once.
  const timingFields = [
    { field: 'eventTime', required: externalEventType || Boolean(params.from || params.to) },
    { field: 'eventTimeZoneOffset', required: externalEventType },
  ] as const;
  for (const { field, required } of timingFields) {
    const binding = epcisResponseFieldPattern(field);
    if (required) sharedRequiredPatterns.push(binding);
    else (field === 'eventTime' ? orderClauses : optionalClauses).push(`OPTIONAL ${binding}`);
  }

  // eventID filter — matches the RDF subject (the event's @id / rootEntity)
  if (params.eventID) {
    filterClauses.push(`FILTER(?event = <${escapeSparql(params.eventID)}>)`);
  }

  // eventType filter — narrow to a specific EPCIS event type
  // ?eventType is already canonical, so one comparison covers both namespaces.
  if (eventTypeIri) {
    filterClauses.push(`FILTER(?eventType = ${sparqlIri(eventTypeIri)})`);
  }

  // EPC filter — match epcList OR childEPCs per Section 8.2.7.1.
  // Uses VALUES + predicate variable instead of UNION to avoid
  // Blazegraph's nested-UnionNode crash when this lands inside a
  // GRAPH block that is itself part of an outer UNION.
  // Each filter gets its own scoped { VALUES ... } block so
  // the two predicate variables never collide when both are set.
  if (params.epc) {
    const epcValue = escapeSparql(params.epc);
    sharedRequiredPatterns.push(`{ VALUES ?_epcPred { ${propertyAlternatives('epcList', 'childEPCs')} }
      ?event ?_epcPred ?_epcValue . FILTER(STR(?_epcValue) = "${epcValue}") }`);
  }

  // anyEPC — match across all 5 EPC fields (same VALUES approach,
  // own variable name to avoid collision with the epc filter above)
  if (params.anyEPC) {
    const epcValue = escapeSparql(params.anyEPC);
    sharedRequiredPatterns.push(`{ VALUES ?_anyEpcPred { ${propertyAlternatives('epcList', 'childEPCs', 'parentID', 'inputEPCList', 'outputEPCList')} }
      ?event ?_anyEpcPred ?_anyEpcValue . FILTER(STR(?_anyEpcValue) = "${epcValue}") }`);
  }
  optionalClauses.push(`OPTIONAL ${epcisPropertyPattern('epcList', '?epc')}`);

  // Parent ID filter (AggregationEvent)
  if (params.parentID) {
    sharedRequiredPatterns.push(epcisResponseFieldPattern('parentID'));
    filterClauses.push(`FILTER(STR(?parentID) = "${escapeSparql(params.parentID)}")`);
  } else {
    optionalClauses.push(`OPTIONAL ${epcisResponseFieldPattern('parentID')}`);
  }

  // List filters select whole events (EPCIS 2.0 section 8.2.7.1); keep all
  // values in the returned event, including EPCs that did not match.
  // Child EPCs filter (AggregationEvent)
  if (params.childEPC) {
    sharedRequiredPatterns.push(epcisPropertyPattern('childEPCs', '?_childEPCMatch', 'filter'));
    filterClauses.push(`FILTER(STR(?_childEPCMatch) = "${escapeSparql(params.childEPC)}")`);
  }

  // Input EPCs filter (TransformationEvent)
  if (params.inputEPC) {
    sharedRequiredPatterns.push(epcisPropertyPattern('inputEPCList', '?_inputEPCMatch', 'filter'));
    filterClauses.push(`FILTER(STR(?_inputEPCMatch) = "${escapeSparql(params.inputEPC)}")`);
  }

  // Output EPCs filter (TransformationEvent)
  if (params.outputEPC) {
    sharedRequiredPatterns.push(epcisPropertyPattern('outputEPCList', '?_outputEPCMatch', 'filter'));
    filterClauses.push(`FILTER(STR(?_outputEPCMatch) = "${escapeSparql(params.outputEPC)}")`);
  }

  // BizStep filter
  if (params.bizStep) {
    const bizStepUri = normalizeBizStep(params.bizStep);
    sharedRequiredPatterns.push(epcisResponseFieldPattern('bizStep'));
    filterClauses.push(`FILTER(STR(?bizStep) = "${escapeSparql(bizStepUri)}")`);
  } else {
    optionalClauses.push(`OPTIONAL ${epcisResponseFieldPattern('bizStep')}`);
  }

  // BizLocation filter — JSON-LD stores bizLocation as a URI node, match with angle brackets.
  // Also bind ?bizLocation so it appears in SELECT results for toEpcisEvent.
  if (params.bizLocation) {
    sharedRequiredPatterns.push(epcisPropertyPattern('bizLocation', `<${escapeSparql(params.bizLocation)}>`));
  }
  optionalClauses.push(`OPTIONAL ${epcisResponseFieldPattern('bizLocation')}`);

  // Time range filters use the eventTime binding established above.
  if (params.from && params.to) {
    filterClauses.push(
      `FILTER(xsd:dateTime(STR(?eventTime)) >= xsd:dateTime("${escapeSparql(params.from)}") && xsd:dateTime(STR(?eventTime)) < xsd:dateTime("${escapeSparql(params.to)}"))`,
    );
  } else if (params.from) {
    filterClauses.push(`FILTER(xsd:dateTime(STR(?eventTime)) >= xsd:dateTime("${escapeSparql(params.from)}"))`);
  } else if (params.to) {
    filterClauses.push(`FILTER(xsd:dateTime(STR(?eventTime)) < xsd:dateTime("${escapeSparql(params.to)}"))`);
  }

  // Action filter — required when filtered, OPTIONAL otherwise
  if (params.action) {
    sharedRequiredPatterns.push(epcisResponseFieldPattern('action'));
    filterClauses.push(`FILTER(STR(?action) = "${escapeSparql(params.action)}")`);
  } else {
    optionalClauses.push(`OPTIONAL ${epcisResponseFieldPattern('action')}`);
  }

  // Disposition filter — required when filtered, OPTIONAL otherwise
  if (params.disposition) {
    const dispUri = normalizeGs1Vocabulary('Disp', params.disposition);
    sharedRequiredPatterns.push(epcisResponseFieldPattern('disposition'));
    filterClauses.push(`FILTER(STR(?disposition) = "${escapeSparql(dispUri)}")`);
  } else {
    optionalClauses.push(`OPTIONAL ${epcisResponseFieldPattern('disposition')}`);
  }

  // ReadPoint filter — JSON-LD stores readPoint as a URI node, match with angle brackets.
  // Also bind ?readPoint so it appears in SELECT results for toEpcisEvent.
  if (params.readPoint) {
    sharedRequiredPatterns.push(epcisPropertyPattern('readPoint', `<${escapeSparql(params.readPoint)}>`));
  }
  optionalClauses.push(`OPTIONAL ${epcisResponseFieldPattern('readPoint')}`);
  optionalClauses.push(`OPTIONAL ${epcisPropertyPattern('childEPCs', '?childEPCs')}`);
  optionalClauses.push(`OPTIONAL ${epcisPropertyPattern('inputEPCList', '?inputEPCList')}`);
  optionalClauses.push(`OPTIONAL ${epcisPropertyPattern('outputEPCList', '?outputEPCList')}`);

  // Extension identifiers carried as JSON-LD triples. Match by predicate local
  // name so project-specific ontologies stay outside the generic DKG EPCIS API.
  if (params.configurationId) {
    sharedRequiredPatterns.push(`?event ?configurationIdPredicate ?configurationId .
      ${extensionLocalNameFilter('configurationIdPredicate', 'configurationId')}`);
    filterClauses.push(`FILTER(STR(?configurationId) = "${escapeSparql(params.configurationId)}")`);
  } else {
    optionalClauses.push(`OPTIONAL { ?event ?configurationIdPredicate ?configurationId .
      ${extensionLocalNameFilter('configurationIdPredicate', 'configurationId')} }`);
  }

  if (params.shipmentId) {
    sharedRequiredPatterns.push(`?event ?shipmentIdPredicate ?shipmentId .
      ${extensionLocalNameFilter('shipmentIdPredicate', 'shipmentId')}`);
    filterClauses.push(`FILTER(STR(?shipmentId) = "${escapeSparql(params.shipmentId)}")`);
  } else {
    optionalClauses.push(`OPTIONAL { ?event ?shipmentIdPredicate ?shipmentId .
      ${extensionLocalNameFilter('shipmentIdPredicate', 'shipmentId')} }`);
  }

  // Pagination
  const { limit, offset } = epcisPageBounds(params);
  const graphBody = (source: 'public' | 'anchored-private') => [
    ...sharedRequiredPatterns,
    ...(!eventTypeIri ? [buildEpcisEventDiscoveryPattern({ metaGraph, source, partition })] : []),
    ...orderClauses,
    ...(read.select === 'rows' ? optionalClauses : []),
  ].join('\n      ');
  const publicGraphBody = graphBody('public');
  // Private SWM payloads are readable before finalization and can contain
  // legacy standard event roots without a finalized publication metadata
  // record. The private anchor on the public graph already gates this branch;
  // require an EPCIS event-time predicate as the additional positive shape
  // evidence so document and vocabulary resources remain excluded.
  const privateGraphBody = graphBody('anchored-private');
  // Keep VALUES inside the GRAPH blocks: outside them, Oxigraph needed 16 s for a
  // page from 2,000 events.
  const events = read.select === 'rows' && read.events
    ? `VALUES ?event { ${read.events.map(sparqlIri).join(' ')} }
      ` : '';
  const matches = `{
    GRAPH <${publicGraph}> {
      ${events}?event a ?_rawEventType .
      ${publicGraphBody}
    }
  }
  union
  {
    GRAPH <${publicGraph}> {
      ?event dkg:privateDataAnchor "true" .
    }
    GRAPH <${privateGraph}> {
      ${events}?event a ?_rawEventType .
      ${privateGraphBody}
    }
  }
  ${filterClauses.join('\n  ')}`;
  const order = 'DESC(COALESCE(xsd:dateTime(STR(?eventTime)), "0001-01-01T00:00:00Z"^^xsd:dateTime)) ?event';

  if (read.select === 'page') {
    return `${PREFIXES}
SELECT DISTINCT ?event ?eventTime
WHERE {
  ${matches}
}
ORDER BY ${order}
LIMIT ${offset + limit}`;
  }

  // The fields that tell the rows of one event apart. They also end the order:
  // without them those rows could change places between two pages.
  const rowFields = '?eventType ?eventTime ?eventTimeZoneOffset ?bizStep ?bizLocation ?disposition ?readPoint ?action ?parentID ?configurationId ?shipmentId ?ual';
  // sparql-scan-allow: R3 -- Exact CG graphs, LIMIT <=1000 and checked OFFSET <=10000 bound each request.
  return `${PREFIXES}
SELECT ?event ${rowFields}
  (GROUP_CONCAT(DISTINCT STR(?epc); SEPARATOR=", ") AS ?epcList)
  (GROUP_CONCAT(DISTINCT STR(?childEPCs); SEPARATOR=", ") AS ?childEPCList)
  (GROUP_CONCAT(DISTINCT STR(?inputEPCList); SEPARATOR=", ") AS ?inputEPCs)
  (GROUP_CONCAT(DISTINCT STR(?outputEPCList); SEPARATOR=", ") AS ?outputEPCs)
WHERE {
  ${matches}
  OPTIONAL {
    GRAPH <${metaGraph}> {
      { ?ka dkg:rootEntity ?event . ?ka dkg:partOf ?ual . }
      union
      { ?ual dkg:rootEntity ?event . ?ual dkg:batchId ?ualBid . }
    }
  }
}
GROUP BY ?event ${rowFields}
ORDER BY ${order} ${rowFields}
LIMIT ${limit}
OFFSET ${offset}`;
}
