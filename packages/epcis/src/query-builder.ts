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
  contextGraphVerifiableMemoryUri,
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

function extensionFieldPattern(field: string): string {
  return `{ ?event ?${field}Predicate ?${field} .
      FILTER(REPLACE(STR(?${field}Predicate), "^.*[/#]", "") = "${field}") }`;
}

function propertyAlternatives(...properties: string[]): string {
  return epcisPropertyIris(...properties).map(sparqlIri).join(' ');
}

/**
 * Makes Oxigraph read a block once for all events and join the result. Without
 * it, the store looks each event up, and for one lookup it goes through the list
 * of every graph the query may read. With a graph for each asset, that took 32 s
 * for 20,000 events instead of 0.6 s. No data has this property, so nothing is
 * taken away. (`MINUS {}` would take everything away on Oxigraph, and a subquery
 * would join the fields of one graph to the events of another on both stores.)
 */
const JOIN_AS_SET = 'MINUS { ?event <urn:dkg:epcis:no-such-property> ?_noValue }';
/** Up to this many named events are looked up one by one; for more, a field is read as a set. */
const MAX_EVENTS_LOOKED_UP = 100;

function joinedAsSet(block: string): string {
  return `${block.slice(0, block.lastIndexOf('}'))}${JOIN_AS_SET} }`;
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
 * - Since 10.0.7 every asset has a graph of its own. Earlier events are in one graph
 *   for the whole context graph, and a node can hold both. One graph variable reads
 *   them all, so an event that is in two of these graphs comes back once.
 * - The query engine limits that variable to the graphs of the context graph and the
 *   sub-graph in its options. The filter behind the block leaves out the metadata and
 *   private graphs among those. Only the earlier private graph is read, and there only
 *   events that the earlier public graph names. Later private captures are not listed.
 * - The asset address (`ual`) comes from the metadata, by the graph of the asset, or
 *   by the event for assets from before 10.0.7.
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

/** The most events that one page holds. */
export const MAX_EVENTS_PER_PAGE = 1000;

/** The row limit and offset of a request. The largest page can ask for one row more, which tells that another page follows. */
export function epcisPageBounds(params: EpcisQueryParams): { limit: number; offset: number } {
  const limit = Math.min(Math.max(params.limit ?? 100, 1), MAX_EVENTS_PER_PAGE + 1);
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
  const dataGraphStartsWith = (prefix: string) => `STRSTARTS(STR(?dataGraph), "${escapeSparql(prefix)}")`;
  // Shared memory keeps unfinished writes under its own root too.
  const isAssetGraph = partition === 'swm'
    ? `(${dataGraphStartsWith(`${publicGraph}/`)} && !${dataGraphStartsWith(`${publicGraph}/staging/`)})`
    : dataGraphStartsWith(contextGraphVerifiableMemoryUri(contextGraphId, '', params.subGraphName));
  const metaGraph =
    partition === 'swm'
      ? contextGraphSharedMemoryMetaUri(contextGraphId, params.subGraphName)
      : contextGraphMetaUri(contextGraphId);
  const privateGraph = params.subGraphName
    ? contextGraphSubGraphPrivateUri(contextGraphId, params.subGraphName)
    : contextGraphPrivateUri(contextGraphId);

  // Keep this list inside the GRAPH block: outside it, Oxigraph needed 16 s for a
  // page from 2,000 events.
  const namedEvents = read.select === 'rows' && read.events ? read.events.map(sparqlIri)
    : params.eventID ? [`<${escapeSparql(params.eventID)}>`] : undefined;
  const readAsSets = !namedEvents || namedEvents.length > MAX_EVENTS_LOOKED_UP;
  const optional = (block: string, asSet = readAsSets) => `OPTIONAL ${asSet ? joinedAsSet(block) : block}`;

  const requiredPatterns: string[] = [];
  const filterClauses: string[] = [];
  // A field that an event must have. OPTIONAL and a condition on its value give the
  // same rows as a plain pattern, and Oxigraph then joins the field as a set too: a
  // page of one step from 5,000 events took 3.8 s with a plain pattern, 0.13 s so.
  const requireField = (block: string, condition: string, asSet = readAsSets) => {
    requiredPatterns.push(optional(block, asSet));
    filterClauses.push(`FILTER(${condition})`);
  };
  const optionalClauses: string[] = [];
  // Every page is ordered by the event time, so the page query needs it too.
  const orderClauses: string[] = [];

  // New captures retain auxiliary RDF classes but declare exactly one EPCIS
  // discriminator. Unmarked historical rows use vocabulary and shape evidence.
  requiredPatterns.push(optional(`{ ?event <${EPCIS_DECLARED_EVENT_TYPE}> ?_declaredEventType . }`));
  filterClauses.push('FILTER(!BOUND(?_declaredEventType) || ?_rawEventType = ?_declaredEventType)');
  requiredPatterns.push(buildEpcisEventTypeBinding());

  // External classes need both EPCIS timing fields to distinguish events from
  // ordinary RDF. Date filtering also needs eventTime; bind each field once.
  const timingFields = [
    { field: 'eventTime', required: externalEventType || Boolean(params.from || params.to) },
    { field: 'eventTimeZoneOffset', required: externalEventType },
  ] as const;
  for (const { field, required } of timingFields) {
    const binding = epcisResponseFieldPattern(field);
    if (required) requireField(binding, `BOUND(?${field})`);
    else (field === 'eventTime' ? orderClauses : optionalClauses).push(optional(binding));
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
    requireField(`{ VALUES ?_epcPred { ${propertyAlternatives('epcList', 'childEPCs')} }
      ?event ?_epcPred ?_epcValue . FILTER(STR(?_epcValue) = "${epcValue}") }`, 'BOUND(?_epcValue)');
  }

  // anyEPC — match across all 5 EPC fields (same VALUES approach,
  // own variable name to avoid collision with the epc filter above)
  if (params.anyEPC) {
    const epcValue = escapeSparql(params.anyEPC);
    requireField(`{ VALUES ?_anyEpcPred { ${propertyAlternatives('epcList', 'childEPCs', 'parentID', 'inputEPCList', 'outputEPCList')} }
      ?event ?_anyEpcPred ?_anyEpcValue . FILTER(STR(?_anyEpcValue) = "${epcValue}") }`, 'BOUND(?_anyEpcValue)');
  }
  optionalClauses.push(optional(epcisPropertyPattern('epcList', '?epc')));

  // Parent ID filter (AggregationEvent)
  if (params.parentID) {
    requireField(epcisResponseFieldPattern('parentID'), `STR(?parentID) = "${escapeSparql(params.parentID)}"`);
  } else {
    optionalClauses.push(optional(epcisResponseFieldPattern('parentID')));
  }

  // List filters select whole events (EPCIS 2.0 section 8.2.7.1); keep all
  // values in the returned event, including EPCs that did not match.
  // Child EPCs filter (AggregationEvent)
  if (params.childEPC) {
    requireField(epcisPropertyPattern('childEPCs', '?_childEPCMatch', 'filter'), `STR(?_childEPCMatch) = "${escapeSparql(params.childEPC)}"`);
  }

  // Input EPCs filter (TransformationEvent)
  if (params.inputEPC) {
    requireField(epcisPropertyPattern('inputEPCList', '?_inputEPCMatch', 'filter'), `STR(?_inputEPCMatch) = "${escapeSparql(params.inputEPC)}"`);
  }

  // Output EPCs filter (TransformationEvent)
  if (params.outputEPC) {
    requireField(epcisPropertyPattern('outputEPCList', '?_outputEPCMatch', 'filter'), `STR(?_outputEPCMatch) = "${escapeSparql(params.outputEPC)}"`);
  }

  // BizStep filter
  if (params.bizStep) {
    const bizStepUri = normalizeBizStep(params.bizStep);
    requireField(epcisResponseFieldPattern('bizStep'), `STR(?bizStep) = "${escapeSparql(bizStepUri)}"`);
  } else {
    optionalClauses.push(optional(epcisResponseFieldPattern('bizStep')));
  }

  // BizLocation filter — JSON-LD stores bizLocation as a URI node, match with angle brackets.
  // Also bind ?bizLocation so it appears in SELECT results for toEpcisEvent.
  if (params.bizLocation) {
    requireField(epcisPropertyPattern('bizLocation', `<${escapeSparql(params.bizLocation)}>`, 'filter'), 'BOUND(?_epcis_bizLocation_filter)');
  }
  optionalClauses.push(optional(epcisResponseFieldPattern('bizLocation')));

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
    requireField(epcisResponseFieldPattern('action'), `STR(?action) = "${escapeSparql(params.action)}"`);
  } else {
    optionalClauses.push(optional(epcisResponseFieldPattern('action')));
  }

  // Disposition filter — required when filtered, OPTIONAL otherwise
  if (params.disposition) {
    const dispUri = normalizeGs1Vocabulary('Disp', params.disposition);
    requireField(epcisResponseFieldPattern('disposition'), `STR(?disposition) = "${escapeSparql(dispUri)}"`);
  } else {
    optionalClauses.push(optional(epcisResponseFieldPattern('disposition')));
  }

  // ReadPoint filter — JSON-LD stores readPoint as a URI node, match with angle brackets.
  // Also bind ?readPoint so it appears in SELECT results for toEpcisEvent.
  if (params.readPoint) {
    requireField(epcisPropertyPattern('readPoint', `<${escapeSparql(params.readPoint)}>`, 'filter'), 'BOUND(?_epcis_readPoint_filter)');
  }
  optionalClauses.push(optional(epcisResponseFieldPattern('readPoint')));
  optionalClauses.push(optional(epcisPropertyPattern('childEPCs', '?childEPCs')));
  optionalClauses.push(optional(epcisPropertyPattern('inputEPCList', '?inputEPCList')));
  optionalClauses.push(optional(epcisPropertyPattern('outputEPCList', '?outputEPCList')));

  // Extension identifiers carried as JSON-LD triples. Match by predicate local
  // name so project-specific ontologies stay outside the generic DKG EPCIS API.
  // Read as a set, such a pattern goes through every triple, so named events are
  // always looked up.
  const extensionAsSet = !namedEvents;
  const configurationIdPattern = extensionFieldPattern('configurationId');
  if (params.configurationId) {
    requireField(configurationIdPattern, `STR(?configurationId) = "${escapeSparql(params.configurationId)}"`, extensionAsSet);
  } else {
    optionalClauses.push(optional(configurationIdPattern, extensionAsSet));
  }

  const shipmentIdPattern = extensionFieldPattern('shipmentId');
  if (params.shipmentId) {
    requireField(shipmentIdPattern, `STR(?shipmentId) = "${escapeSparql(params.shipmentId)}"`, extensionAsSet);
  } else {
    optionalClauses.push(optional(shipmentIdPattern, extensionAsSet));
  }

  // Pagination
  const { limit, offset } = epcisPageBounds(params);
  const typePattern = '?event a ?_rawEventType .';
  const graphBody = [
    ...(namedEvents ? [`VALUES ?event { ${namedEvents.join(' ')} }`] : []),
    namedEvents && readAsSets ? joinedAsSet(`{ ${typePattern} }`) : typePattern,
    ...requiredPatterns,
    ...orderClauses,
    // Behind the event time, which it looks at.
    ...(!eventTypeIri ? [buildEpcisEventDiscoveryPattern({ metaGraph, publicGraph, partition })] : []),
    ...(read.select === 'rows' ? optionalClauses : []),
  ].join('\n    ');
  // IF, not ||: Oxigraph evaluates the sides of || in an order of its own, and
  // EXISTS costs a lookup for every event.
  const matches = `GRAPH ?dataGraph {
    ${graphBody}
  }
  FILTER(IF(?dataGraph = <${publicGraph}> || ${isAssetGraph}, true,
    ?dataGraph = <${privateGraph}> && EXISTS { GRAPH <${publicGraph}> { ?event dkg:privateDataAnchor "true" . } }))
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
  // sparql-scan-allow: R3 -- The engine admits only this CG's graphs, LIMIT <=1001 and checked OFFSET <=10000 bound each request.
  return `${PREFIXES}
SELECT ?event ${rowFields}
  (GROUP_CONCAT(DISTINCT STR(?epc); SEPARATOR=", ") AS ?epcList)
  (GROUP_CONCAT(DISTINCT STR(?childEPCs); SEPARATOR=", ") AS ?childEPCList)
  (GROUP_CONCAT(DISTINCT STR(?inputEPCList); SEPARATOR=", ") AS ?inputEPCs)
  (GROUP_CONCAT(DISTINCT STR(?outputEPCList); SEPARATOR=", ") AS ?outputEPCs)
WHERE {
  ${matches}
  OPTIONAL { GRAPH <${metaGraph}> { ?_asset dkg:assertionGraph ?dataGraph ; dkg:kaUal ?_assetUal . } }
  OPTIONAL {
    GRAPH <${metaGraph}> {
      { ?ka dkg:rootEntity ?event . ?ka dkg:partOf ?_eventUal . }
      union
      { ?_eventUal dkg:rootEntity ?event . ?_eventUal dkg:batchId ?ualBid . }
    }
  }
  BIND(COALESCE(?_assetUal, ?_eventUal) AS ?ual)
}
GROUP BY ?event ${rowFields}
ORDER BY ${order} ${rowFields}
LIMIT ${limit}
OFFSET ${offset}`;
}
