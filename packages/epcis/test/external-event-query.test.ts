import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  contextGraphDataUri, contextGraphMetaUri, contextGraphPrivateUri, contextGraphSharedMemoryMetaUri, contextGraphSharedMemoryUri,
  contextGraphSubGraphPrivateUri, contextGraphSubGraphUri, contextGraphVerifiableMemoryUri,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, BlazegraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { buildEpcisPageQuery, buildEpcisQuery } from '../src/query-builder.js';
import { readEpcisEventPage } from '../src/event-page.js';
import { handleCaptureAsync, handleEventsQuery, toEpcisEvent } from '../src/handlers.js';
import type { EpcisQueryParams } from '../src/types.js';
import { encodePageToken } from '../src/utils.js';
import { ALL_ROWS, answeredEvents, FILTERED_ROWS, PAGE_ROWS, pageFixture, type PageGraphs, type PageRow } from './fixtures/event-pages.js';

const CG = 'external-epcis-type';
const EPCIS = 'https://gs1.github.io/EPCIS/';
const EPCIS_CURRENT = 'https://ref.gs1.org/epcis/';
const DKG = 'http://dkg.io/ontology/';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const DATE_CASES = [
  { name: 'without dates', filters: {}, expected: ['early', 'event', 'late'] },
  { name: 'with a lower bound', filters: { from: '2024-03-01T00:00:00Z' }, expected: ['event', 'late'] },
  { name: 'with an upper bound', filters: { to: '2024-03-02T00:00:00Z' }, expected: ['early', 'event'] },
  { name: 'with both bounds', filters: { from: '2024-03-01T00:00:00Z', to: '2024-03-02T00:00:00Z' }, expected: ['event'] },
];

function eventRows(id: string, eventType: string, time?: string, offset?: string): Quad[] {
  const graph = contextGraphDataUri(CG);
  const subject = `urn:event:${id}`;
  return [
    { subject, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: eventType, graph },
    ...(time === undefined ? [] : [{ subject, predicate: `${EPCIS}eventTime`, object: `"${time}"`, graph }]),
    ...(offset === undefined ? [] : [{ subject, predicate: `${EPCIS}eventTimeZoneOffset`, object: `"${offset}"`, graph }]),
  ];
}

const blazegraphUrl = process.env.BLAZEGRAPH_TEST_URL;
if (process.env.DKG_REQUIRE_BLAZEGRAPH === '1' && !blazegraphUrl) throw new Error('BLAZEGRAPH_TEST_URL is required');
const backends: Array<{ name: string; create: () => OxigraphStore | BlazegraphStore }> = [
  { name: 'Oxigraph', create: () => new OxigraphStore() },
];
if (blazegraphUrl) backends.push({ name: 'Blazegraph', create: () => new BlazegraphStore(blazegraphUrl) });

const PAGES_CG = `${CG}-pages`;
const FINALIZED_GRAPHS: PageGraphs = {
  public: contextGraphDataUri(PAGES_CG), private: contextGraphPrivateUri(PAGES_CG), meta: contextGraphMetaUri(PAGES_CG),
};
const PAGE_PARTITIONS: Array<{ name: string; params: EpcisQueryParams; graphs: PageGraphs }> = [
  { name: 'finalized', params: {}, graphs: FINALIZED_GRAPHS },
  { name: 'shared memory', params: { finalized: false }, graphs: {
    ...FINALIZED_GRAPHS, public: contextGraphSharedMemoryUri(PAGES_CG), meta: contextGraphSharedMemoryMetaUri(PAGES_CG),
  } },
  { name: 'finalized sub-graph', params: { subGraphName: 'sub' }, graphs: {
    ...FINALIZED_GRAPHS, public: contextGraphSubGraphUri(PAGES_CG, 'sub'), private: contextGraphSubGraphPrivateUri(PAGES_CG, 'sub'),
  } },
  { name: 'shared memory sub-graph', params: { subGraphName: 'sub', finalized: false }, graphs: {
    public: contextGraphSharedMemoryUri(PAGES_CG, 'sub'), private: contextGraphSubGraphPrivateUri(PAGES_CG, 'sub'),
    meta: contextGraphSharedMemoryMetaUri(PAGES_CG, 'sub'),
  } },
];

/** Where the assets of a partition have their graphs since 10.0.7. */
const assetGraphPrefix = ({ finalized, subGraphName }: EpcisQueryParams) => finalized === false
  ? `${contextGraphSharedMemoryUri(PAGES_CG, subGraphName)}/` : contextGraphVerifiableMemoryUri(PAGES_CG, '', subGraphName);
/** Move public events to graphs of their own. The private anchors stay, as they came only with the earlier graphs. */
const inAssetGraphs = (rows: Quad[], publicGraph: string, prefix: string, moved: (event: string) => boolean): Quad[] => rows.map((row) =>
  row.graph !== publicGraph || row.predicate === `${DKG}privateDataAnchor` || !moved(row.subject) ? row
    : { ...row, graph: `${prefix}0x2222222222222222222222222222222222222222/${row.subject.replace(/\W/g, '')}` });

/** Run a test on a store that holds the page fixture, then remove the fixture. */
async function withPageFixture(
  store: OxigraphStore | BlazegraphStore,
  graphs: PageGraphs,
  run: (query: (sparql: string) => Promise<Record<string, string>[]>) => Promise<void>,
  place: (rows: Quad[]) => Quad[] = (rows) => rows,
): Promise<void> {
  const rows = place(pageFixture(graphs));
  try {
    await store.insert(rows);
    await run(async (sparql) => {
      const result = await store.query(sparql);
      if (result.type !== 'bindings') throw new Error('Expected event bindings');
      return result.bindings;
    });
  } finally {
    for (const graph of new Set([...Object.values(graphs), ...rows.map((row) => row.graph)])) await store.dropGraph(graph);
    await store.close();
  }
}

/** A list field is a set: no store promises an order inside GROUP_CONCAT. */
const sortLists = (event: Record<string, unknown>) => Object.fromEntries(
  Object.entries(event).map(([field, value]) => [field, Array.isArray(value) ? [...value].sort() : value]));
const expectedEvents = (rows: readonly PageRow[]) => rows.map((row) => PAGE_ROWS[row]);

/**
 * Every predicate that a query joins to its events, by local name. A test inside
 * EXISTS is left out: it adds no rows and ends at its first match. So is the
 * MINUS that makes Oxigraph join a field as a set: no data has its property.
 */
function joinedFields(sparql: string): string[] {
  const where = sparql.slice(sparql.indexOf('WHERE {')).split('\nGROUP BY')[0].replace(/(?:EXISTS|MINUS) \{(?:[^{}]|\{[^{}]*\})*\}/g, '');
  const fields = [...where.matchAll(/\?event ([?<\w]\S*) [?<"]|(\S+) \?event \./g)].flatMap(([, predicate, inverse]) => {
    if (!predicate?.startsWith('?')) return [predicate ?? inverse];
    // A predicate variable gets its names from a VALUES list, or from a filter on the local name.
    const iris = where.split(`VALUES ${predicate} { `)[1]?.split(' }')[0].split(' ');
    return iris ?? [where.split(`FILTER(REPLACE(STR(${predicate}), "^.*[/#]", "") = "`)[1]?.split('"')[0] ?? predicate];
  });
  return [...new Set(fields.map((field) => field.replace(/^<?.*[/#:]|>$/g, '')))].sort();
}
/** What it takes to find the events of a page without a filter: their type and time. */
const PAGE_FIELDS = ['a', 'epcisEventType', 'eventTime'];
/** The fields that each filter compares, where they are not the one of its own name. */
const FILTER_FIELDS: Partial<Record<keyof EpcisQueryParams, string[]>> = {
  eventID: [], eventType: [], from: [], to: [], epc: ['epcList', 'childEPCs'], childEPC: ['childEPCs'],
  inputEPC: ['inputEPCList'], outputEPC: ['outputEPCList'], anyEPC: ['epcList', 'childEPCs', 'parentID', 'inputEPCList', 'outputEPCList'],
};

/**
 * The events whose fields a query reads, or 'no fields'. A block that reads fields
 * without starting from a VALUES list of its own reads those of every event; a list
 * outside the block makes the store do the same.
 */
function eventsWithFieldsRead(sparql: string): string[] | 'every event' | 'no fields' {
  if (joinedFields(sparql).every((field) => PAGE_FIELDS.includes(field))) return 'no fields';
  const start = sparql.match(/GRAPH \?dataGraph \{\s*VALUES \?event \{([^}]*)\}/)?.[1];
  return start ? [...start.matchAll(/<urn:page:([^>]+)>/g)].map(([, name]) => name) : 'every event';
}

/** Follow the next links from `params`. A page is the event times on it. `before` runs in front of each query. */
async function followPages(
  store: OxigraphStore | BlazegraphStore, params: Record<string, string>, before: (query: number) => Promise<void> = async () => {},
): Promise<{ pages: unknown[][]; queries: number }> {
  const pages: unknown[][] = [];
  let queries = 0;
  let next: URLSearchParams | undefined = new URLSearchParams(params);
  while (next && pages.length < 10) {
    const { body, headers } = await handleEventsQuery(next, {
      contextGraphId: CG, basePath: '/api/epcis/events',
      queryEngine: { query: async (sparql) => {
        await before(++queries);
        const result = await store.query(sparql);
        if (result.type !== 'bindings') throw new Error('Expected event bindings');
        return { bindings: result.bindings };
      } },
    });
    pages.push(body.epcisBody.queryResults.resultsBody.eventList.map((event) => event.eventTime));
    next = headers?.link ? new URL(headers.link.slice(1, headers.link.indexOf('>')), 'http://localhost').searchParams : undefined;
  }
  return { pages, queries };
}

// A cold live store takes seconds to answer this query, so every case gets the limit of the other live suites.
describe.each(backends)('$name capture/query', { timeout: 30_000 }, ({ create }) => {
it('excludes the EPCISDocument container from an unfiltered event query', async () => {
  const store = create();
  const graph = contextGraphDataUri(CG);
  try {
    await store.insert([
      ...eventRows('event', `${EPCIS}ObjectEvent`, '2024-03-01T08:00:00Z', '+00:00'),
      ...eventRows('sensor', `${EPCIS}SensorElement`),
      { subject: 'urn:document', predicate: RDF_TYPE, object: `${EPCIS}EPCISDocument`, graph },
      { subject: 'urn:document', predicate: `${EPCIS}eventList`, object: 'urn:event:event', graph },
    ]);

    const result = await store.query(buildEpcisQuery({}, CG));
    if (result.type !== 'bindings') throw new Error('Expected event bindings');
    expect(result.bindings.map((row) => row.event)).toEqual(['urn:event:event']);
    expect(result.bindings.map((row) => row.eventType)).toEqual([`${EPCIS}ObjectEvent`]);
  } finally {
    await store.dropGraph(graph);
    await store.close();
  }
});

it.each(['public', 'private'] as const)('requires positive root evidence for unmarked standard events in %s data', async (visibility) => {
  const store = create();
  const publicGraph = contextGraphDataUri(CG);
  const graph = visibility === 'private' ? contextGraphPrivateUri(CG) : publicGraph;
  const metaGraph = contextGraphMetaUri(CG);
  const standardSubjects = ['member', 'legacy-root', 'nested-standard', 'orphan-standard'];
  const subjects = [...standardSubjects, 'nested-extension'];
  try {
    await store.insert([
      ...standardSubjects.flatMap((id) => eventRows(id, `${EPCIS}ObjectEvent`, '2024-03-01T08:00:00Z', '+00:00')
        .map((quad) => ({ ...quad, graph }))),
      // Both timing fields do not make a nested extension resource an event.
      ...eventRows('nested-extension', 'https://example.org/Observation', '2024-03-01T08:00:00Z', '+00:00')
        .map((quad) => ({ ...quad, graph })),
      { subject: 'urn:document', predicate: `${EPCIS}eventList`, object: 'urn:event:member', graph },
      { subject: 'urn:event:member', predicate: 'https://example.org/detail', object: 'urn:event:nested-standard', graph },
      { subject: 'urn:event:member', predicate: 'https://example.org/detail', object: 'urn:event:nested-extension', graph },
      { subject: 'urn:publication:legacy', predicate: `${DKG}rootEntity`, object: 'urn:event:legacy-root', graph: metaGraph },
      ...(visibility === 'private' ? subjects.map((id) => ({
        subject: `urn:event:${id}`, predicate: `${DKG}privateDataAnchor`, object: '"true"', graph: publicGraph,
      })) : []),
    ]);

    const result = await store.query(buildEpcisQuery({}, CG));
    if (result.type !== 'bindings') throw new Error('Expected event bindings');
    expect(result.bindings.map((row) => row.event)).toEqual(['urn:event:legacy-root', 'urn:event:member']);
  } finally {
    await store.dropGraph(publicGraph);
    if (graph !== publicGraph) await store.dropGraph(graph);
    await store.dropGraph(metaGraph);
    await store.close();
  }
});

it.each(['public', 'private'] as const)('paginates unmarked multiply typed members once in %s data', async (visibility) => {
  const store = create();
  const publicGraph = contextGraphDataUri(CG);
  const graph = visibility === 'private' ? contextGraphPrivateUri(CG) : publicGraph;
  try {
    await store.insert([
      ...['member', 'second'].flatMap(id => eventRows(id, `${EPCIS}ObjectEvent`, '2024-03-01T08:00:00Z', '+00:00')
        .map(q => ({ ...q, graph }))),
      ...['https://example.org/TrackedEntity', `${EPCIS}SensorElement`, `${EPCIS}AuxiliaryEvent`].map(object =>
        ({ subject: 'urn:event:member', predicate: RDF_TYPE, object, graph })),
      ...['member', 'second'].map(id => ({ subject: 'urn:document', predicate: `${EPCIS}eventList`, object: `urn:event:${id}`, graph })),
      ...(visibility === 'private' ? ['member', 'second'].map(id => ({
        subject: `urn:event:${id}`, predicate: `${DKG}privateDataAnchor`, object: '"true"', graph: publicGraph,
      })) : []),
    ]);
    const pages = [];
    for (let offset = 0; offset < 3; offset++) {
      const result = await store.query(buildEpcisQuery({ limit: 1, offset }, CG));
      if (result.type !== 'bindings') throw new Error('Expected event bindings');
      pages.push(...result.bindings.map(row => ({ event: row.event, type: row.eventType })));
    }
    expect(pages).toEqual(['member', 'second'].map(id => ({ event: `urn:event:${id}`, type: `${EPCIS}ObjectEvent` })));
  } finally {
    await store.dropGraph(publicGraph);
    if (graph !== publicGraph) await store.dropGraph(graph);
    await store.close();
  }
});

it.each([EPCIS, EPCIS_CURRENT])('discovers published legacy GS1 extension roots in %s', async namespace => {
  const store = create();
  const graph = contextGraphDataUri(CG), metaGraph = contextGraphMetaUri(CG);
  const type = `${namespace}CustomEvent`;
  try {
    await store.insert([
      ...eventRows('custom', type, '2024-03-01T08:00:00Z', '+00:00')
        .map(q => ({ ...q, predicate: q.predicate.replace(EPCIS, namespace) })),
      { subject: 'urn:event:custom', predicate: RDF_TYPE, object: 'https://example.org/TrackedEntity', graph },
      ...['EPCISDocument', 'SensorElement'].map(name => ({ subject: `urn:${name}`, predicate: RDF_TYPE, object: `${namespace}${name}`, graph })),
      ...['urn:event:custom', 'urn:EPCISDocument', 'urn:SensorElement'].map((object, i) => ({
        subject: `urn:publication:${i}`, predicate: `${DKG}rootEntity`, object, graph: metaGraph,
      })),
    ]);
    for (const eventType of [undefined, type, ...(namespace === EPCIS ? ['CustomEvent'] : [])]) {
      const result = await store.query(buildEpcisQuery({ eventType }, CG));
      if (result.type !== 'bindings') throw new Error('Expected event bindings');
      expect(result.bindings.map(row => ({ event: row.event, type: row.eventType })))
        .toEqual([{ event: 'urn:event:custom', type }]);
    }
  } finally { await store.dropGraph(graph); await store.dropGraph(metaGraph); await store.close(); }
});

// This integration case makes 23 sequential HTTP queries on Blazegraph.
// Allow the complete matrix and cleanup to finish on shared CI runners.
it('projects and filters official-context EPCIS properties', async () => {
  const store = create();
  const contextGraphId = `${CG}-official-properties`;
  const graph = contextGraphDataUri(contextGraphId);
  const subject = 'urn:event:current-vocabulary';
  try {
    await store.insert([
      { subject, predicate: RDF_TYPE, object: `${EPCIS_CURRENT}ObjectEvent`, graph },
      { subject: 'urn:document', predicate: `${EPCIS_CURRENT}eventList`, object: subject, graph },
      { subject, predicate: `${EPCIS_CURRENT}eventTime`, object: '"2024-03-01T08:00:00Z"^^<http://www.w3.org/2001/XMLSchema#dateTimeStamp>', graph },
      { subject, predicate: `${EPCIS_CURRENT}eventTimeZoneOffset`, object: '"+00:00"', graph },
      { subject, predicate: `${EPCIS_CURRENT}action`, object: '"ADD"', graph },
      { subject, predicate: `${EPCIS_CURRENT}epcList`, object: 'urn:epc:item', graph },
      { subject, predicate: `${EPCIS_CURRENT}parentID`, object: 'urn:epc:parent', graph },
      { subject, predicate: `${EPCIS_CURRENT}childEPCs`, object: 'urn:epc:child', graph },
      { subject, predicate: `${EPCIS_CURRENT}inputEPCList`, object: 'urn:epc:input', graph },
      { subject, predicate: `${EPCIS_CURRENT}outputEPCList`, object: 'urn:epc:output', graph },
      { subject, predicate: `${EPCIS_CURRENT}bizStep`, object: 'https://ref.gs1.org/cbv/BizStep-receiving', graph },
      { subject, predicate: `${EPCIS_CURRENT}disposition`, object: 'https://ref.gs1.org/cbv/Disp-in_progress', graph },
      { subject, predicate: `${EPCIS_CURRENT}readPoint`, object: 'urn:read:point', graph },
      { subject, predicate: `${EPCIS_CURRENT}bizLocation`, object: 'urn:business:location', graph },
    ]);
    const query = async (params = '') => handleEventsQuery(new URLSearchParams(params), {
      contextGraphId,
      basePath: '/api/epcis/events',
      queryEngine: { query: async (sparql: string) => {
        const result = await store.query(sparql);
        if (result.type !== 'bindings') throw new Error('Expected event bindings');
        return { bindings: result.bindings };
      } },
    });
    const events = (await query()).body.epcisBody.queryResults.resultsBody.eventList;
    expect(events).toEqual([expect.objectContaining({
      type: 'ObjectEvent', eventTime: '2024-03-01T08:00:00Z', eventTimeZoneOffset: '+00:00', action: 'ADD',
      epcList: ['urn:epc:item'], parentID: 'urn:epc:parent', childEPCs: ['urn:epc:child'],
      inputEPCList: ['urn:epc:input'], outputEPCList: ['urn:epc:output'],
      bizStep: 'https://ref.gs1.org/cbv/BizStep-receiving',
      disposition: 'https://ref.gs1.org/cbv/Disp-in_progress',
      readPoint: { id: 'urn:read:point' }, bizLocation: { id: 'urn:business:location' },
    })]);
    // A distinguishable event makes ignored filters observable.
    const other = 'urn:event:other-current-vocabulary';
    await store.insert([
      { subject: other, predicate: RDF_TYPE, object: `${EPCIS_CURRENT}AggregationEvent`, graph },
      { subject: 'urn:document', predicate: `${EPCIS_CURRENT}eventList`, object: other, graph },
      ...Object.entries({ eventTime: '"2020-03-01T08:00:00Z"', eventTimeZoneOffset: '"+00:00"',
        action: '"OBSERVE"', epcList: 'urn:other:epc', parentID: 'urn:other:parent', childEPCs: 'urn:other:child',
        inputEPCList: 'urn:other:input', outputEPCList: 'urn:other:output',
        bizStep: 'https://ref.gs1.org/cbv/BizStep-shipping', disposition: 'https://ref.gs1.org/cbv/Disp-active',
        readPoint: 'urn:other:read', bizLocation: 'urn:other:location',
      }).map(([field, object]) => ({ subject: other, predicate: `${EPCIS_CURRENT}${field}`, object, graph })),
    ]);
    expect((await query()).body.epcisBody.queryResults.resultsBody.eventList).toHaveLength(2);
    for (const params of [
      'eventType=ObjectEvent', 'eventType=https://ref.gs1.org/epcis/ObjectEvent', 'MATCH_epc=urn:epc:item',
      'MATCH_anyEPC=urn:epc:child', 'GE_eventTime=2024-03-01T00:00:00Z', 'EQ_action=ADD',
      'EQ_bizStep=receiving', 'EQ_disposition=in_progress', 'MATCH_parentID=urn:epc:parent',
      'childEPC=urn:epc:child', 'MATCH_inputEPC=urn:epc:input', 'MATCH_outputEPC=urn:epc:output',
      'EQ_readPoint=urn:read:point', 'EQ_bizLocation=urn:business:location',
    ]) expect((await query(params)).body.epcisBody.queryResults.resultsBody.eventList).toEqual(events);
    for (const params of ['EQ_action=DELETE', 'MATCH_epc=urn:epc:absent', 'MATCH_anyEPC=urn:epc:absent',
      'MATCH_parentID=urn:absent', 'childEPC=urn:absent', 'MATCH_inputEPC=urn:absent', 'MATCH_outputEPC=urn:absent']) {
      expect((await query(params)).body.epcisBody.queryResults.resultsBody.eventList).toEqual([]);
    }

  } finally {
    await store.dropGraph(graph);
    await store.close();
  }
}, 30_000);

it.each(['public', 'private'].flatMap(visibility =>
  ['ObjectEvent', 'TransformationEvent'].map(type => ({ visibility, type })),
))('paginates equivalent $type namespace aliases once in $visibility data', async ({ visibility, type }) => {
  const store = create();
  const contextGraphId = `${CG}-type-aliases`;
  const publicGraph = contextGraphDataUri(contextGraphId);
  const graph = visibility === 'private' ? contextGraphPrivateUri(contextGraphId) : publicGraph;
  const ids = ['urn:alias:a-unmarked', 'urn:alias:b-declared-legacy', 'urn:alias:c-declared-current'];
  try {
    await store.insert([
      ...ids.flatMap(subject => [
        { subject, predicate: RDF_TYPE, object: `${EPCIS}${type}`, graph },
        { subject, predicate: RDF_TYPE, object: `${EPCIS_CURRENT}${type}`, graph },
        { subject: 'urn:document', predicate: `${EPCIS_CURRENT}eventList`, object: subject, graph },
      ]),
      { subject: ids[1], predicate: `${DKG}epcisEventType`, object: `${EPCIS}${type}`, graph },
      { subject: ids[2], predicate: `${DKG}epcisEventType`, object: `${EPCIS_CURRENT}${type}`, graph },
      ...(visibility === 'private' ? ids.map(subject => ({
        subject, predicate: `${DKG}privateDataAnchor`, object: '"true"', graph: publicGraph,
      })) : []),
    ]);
    for (const eventType of [undefined, type, `${EPCIS}${type}`, `${EPCIS_CURRENT}${type}`]) {
      const rows = [];
      for (let offset = 0; offset <= ids.length; offset++) {
        const result = await store.query(buildEpcisQuery({ eventType, limit: 1, offset }, contextGraphId));
        if (result.type !== 'bindings') throw new Error('Expected event bindings');
        rows.push(...result.bindings);
      }
      expect(rows.map(row => row.event)).toEqual(ids);
      expect(rows.map(row => row.eventType)).toEqual(ids.map(() => `${EPCIS}${type}`));
      expect(rows.map(row => toEpcisEvent(row).type)).toEqual([type, type, type]);
    }
  } finally {
    await store.dropGraph(publicGraph);
    if (graph !== publicGraph) await store.dropGraph(graph);
    await store.close();
  }
}, 30_000);

it.each([EPCIS, EPCIS_CURRENT].flatMap(publicNamespace =>
  [true, false].map(anchored => ({ publicNamespace, anchored })),
))('groups split namespace aliases with public $publicNamespace and private anchor $anchored', async ({ publicNamespace, anchored }) => {
  const store = create();
  const contextGraphId = `${CG}-split-aliases`;
  const publicGraph = contextGraphDataUri(contextGraphId);
  const privateGraph = contextGraphPrivateUri(contextGraphId);
  const metaGraph = contextGraphMetaUri(contextGraphId);
  const privateNamespace = publicNamespace === EPCIS ? EPCIS_CURRENT : EPCIS;
  const event = 'urn:split:a';
  const next = 'urn:split:b';
  try {
    await store.insert([
      { subject: event, predicate: RDF_TYPE, object: `${publicNamespace}ObjectEvent`, graph: publicGraph },
      { subject: event, predicate: `${publicNamespace}epcList`, object: 'urn:epc:public', graph: publicGraph },
      { subject: event, predicate: RDF_TYPE, object: `${privateNamespace}ObjectEvent`, graph: privateGraph },
      { subject: event, predicate: `${privateNamespace}epcList`, object: 'urn:epc:private', graph: privateGraph },
      { subject: next, predicate: RDF_TYPE, object: `${EPCIS}ObjectEvent`, graph: publicGraph },
      ...[event, next].map(subject => ({
        subject: `urn:publication:${subject}`, predicate: `${DKG}rootEntity`, object: subject, graph: metaGraph,
      })),
      ...(anchored ? [{ subject: event, predicate: `${DKG}privateDataAnchor`, object: '"true"', graph: publicGraph }] : []),
    ]);
    for (const eventType of [undefined, 'ObjectEvent', `${EPCIS}ObjectEvent`, `${EPCIS_CURRENT}ObjectEvent`]) {
      const rows = [];
      for (let offset = 0; offset < 3; offset++) {
        const result = await store.query(buildEpcisQuery({ eventType, limit: 1, offset }, contextGraphId));
        if (result.type !== 'bindings') throw new Error('Expected event bindings');
        rows.push(...result.bindings);
      }
      expect(rows.map(row => row.event)).toEqual([event, next]);
      expect(toEpcisEvent(rows[0]).epcList?.slice().sort()).toEqual(
        (anchored ? ['urn:epc:public', 'urn:epc:private'] : ['urn:epc:public']).sort(),
      );
    }
  } finally {
    await store.dropGraph(publicGraph); await store.dropGraph(privateGraph); await store.dropGraph(metaGraph);
    await store.close();
  }
}, 30_000);

it.each(['one graph', 'public and anchored private graphs'] as const)(
  'returns one event when the namespaces carry a value as different RDF terms in %s', async (placement) => {
  const store = create();
  const contextGraphId = `${CG}-field-aliases`;
  const publicGraph = contextGraphDataUri(contextGraphId);
  const privateGraph = contextGraphPrivateUri(contextGraphId);
  const metaGraph = contextGraphMetaUri(contextGraphId);
  const currentGraph = placement === 'one graph' ? publicGraph : privateGraph;
  const event = 'urn:field-aliases:a';
  const next = 'urn:field-aliases:b';
  const TIME = '2024-03-01T08:00:00Z';
  const BIZ_STEP = 'https://ref.gs1.org/cbv/BizStep-receiving';
  const fields: ReadonlyArray<readonly [string, string, string]> = [
    ['eventTime', `"${TIME}"`, `"${TIME}"^^<http://www.w3.org/2001/XMLSchema#dateTimeStamp>`],
    ['eventTimeZoneOffset', '"+00:00"', '"+00:00"^^<http://www.w3.org/2001/XMLSchema#token>'],
    ['action', '"ADD"', '"ADD"^^<http://www.w3.org/2001/XMLSchema#token>'],
    ['parentID', '"urn:epc:parent"', 'urn:epc:parent'],
    ['bizStep', `"${BIZ_STEP}"`, BIZ_STEP],
    ['disposition', '"https://ref.gs1.org/cbv/Disp-in_progress"', 'https://ref.gs1.org/cbv/Disp-in_progress'],
    ['readPoint', '"urn:read:point"', 'urn:read:point'],
    ['bizLocation', '"urn:business:location"', 'urn:business:location'],
  ];
  try {
    await store.insert([
      { subject: event, predicate: RDF_TYPE, object: `${EPCIS}ObjectEvent`, graph: publicGraph },
      { subject: event, predicate: RDF_TYPE, object: `${EPCIS_CURRENT}ObjectEvent`, graph: currentGraph },
      ...fields.flatMap(([field, legacy, current]) => [
        { subject: event, predicate: `${EPCIS}${field}`, object: legacy, graph: publicGraph },
        { subject: event, predicate: `${EPCIS_CURRENT}${field}`, object: current, graph: currentGraph },
      ]),
      { subject: event, predicate: `${DKG}privateDataAnchor`, object: '"true"', graph: publicGraph },
      ...eventRows('b', `${EPCIS}ObjectEvent`, '2024-02-01T08:00:00Z', '+00:00')
        .map(row => ({ ...row, subject: next, graph: publicGraph })),
      ...[event, next].map(subject => ({ subject: `urn:publication:${subject}`, predicate: `${DKG}rootEntity`, object: subject, graph: metaGraph })),
    ]);
    const filters = [{}, { from: '2024-01-01T00:00:00Z' }, { eventType: 'ObjectEvent' }, { eventType: `${EPCIS_CURRENT}ObjectEvent` }];
    for (const filter of filters) {
      const rows = [];
      for (let offset = 0; offset < 3; offset++) {
        const result = await store.query(buildEpcisQuery({ ...filter, limit: 1, offset }, contextGraphId));
        if (result.type !== 'bindings') throw new Error('Expected event bindings');
        rows.push(...result.bindings);
      }
      expect(rows.map(row => row.event)).toEqual([event, next]);
      expect(toEpcisEvent(rows[0])).toMatchObject({
        type: 'ObjectEvent', eventTime: TIME, eventTimeZoneOffset: '+00:00', action: 'ADD', parentID: 'urn:epc:parent',
        bizStep: BIZ_STEP, disposition: 'https://ref.gs1.org/cbv/Disp-in_progress',
        readPoint: { id: 'urn:read:point' }, bizLocation: { id: 'urn:business:location' },
      });
    }
    // A filter on a field still selects the event through either term.
    const byField = async (params: Parameters<typeof buildEpcisQuery>[0]) => {
      const result = await store.query(buildEpcisQuery(params, contextGraphId));
      if (result.type !== 'bindings') throw new Error('Expected event bindings');
      return result.bindings.map(row => row.event);
    };
    expect(await byField({ action: 'ADD' })).toEqual([event]);
    expect(await byField({ bizStep: 'receiving' })).toEqual([event]);
    expect(await byField({ parentID: 'urn:epc:parent' })).toEqual([event]);
    expect(await byField({ readPoint: 'urn:read:point' })).toEqual([event]);
    expect(await byField({ action: 'DELETE' })).toEqual([]);
  } finally {
    await store.dropGraph(publicGraph); await store.dropGraph(privateGraph); await store.dropGraph(metaGraph);
    await store.close();
  }
}, 60_000);

it('paginates admitted events with missing and malformed times deterministically', async () => {
  const store = create();
  const graph = contextGraphDataUri(CG);
  const ids = ['valid', 'invalid', 'missing'];
  try {
    await store.insert([
      ...eventRows('valid', `${EPCIS}ObjectEvent`, '2024-03-01T08:00:00Z'),
      ...eventRows('invalid', `${EPCIS}ObjectEvent`, 'not-a-date'),
      ...eventRows('missing', `${EPCIS}ObjectEvent`),
      ...ids.map((id) => ({ subject: `urn:event:${id}`, predicate: `${DKG}epcisEventType`, object: `${EPCIS}ObjectEvent`, graph })),
    ]);
    for (let repeat = 0; repeat < 2; repeat++) {
      const pages = [];
      for (let offset = 0; offset < ids.length; offset++) {
        const result = await store.query(buildEpcisQuery({ limit: 1, offset }, CG));
        if (result.type !== 'bindings') throw new Error('Expected event bindings');
        pages.push(...result.bindings.map((row) => row.event));
      }
      expect(pages).toEqual(ids.map((id) => `urn:event:${id}`));
    }
  } finally { await store.dropGraph(graph); await store.close(); }
});

it.each([EPCIS, EPCIS_CURRENT])('admits anchored private SWM events with timing evidence in %s', async (namespace) => {
  const store = create();
  const publicGraph = contextGraphSharedMemoryUri(CG);
  const privateGraph = contextGraphPrivateUri(CG);
  try {
    await store.insert([
      ...['event', 'non-event'].flatMap((id) => [
        { subject: `urn:private:${id}`, predicate: RDF_TYPE, object: `${namespace}ObjectEvent`, graph: privateGraph },
        { subject: `urn:private:${id}`, predicate: `${DKG}privateDataAnchor`, object: '"true"', graph: publicGraph },
      ]),
      { subject: 'urn:private:event', predicate: `${namespace}eventTime`, object: '"2024-03-01T08:00:00Z"', graph: privateGraph },
      { subject: 'urn:public:unmarked', predicate: RDF_TYPE, object: `${namespace}ObjectEvent`, graph: publicGraph },
      { subject: 'urn:public:unmarked', predicate: `${namespace}eventTime`, object: '"2024-03-01T08:00:00Z"', graph: publicGraph },
    ]);
    const result = await store.query(buildEpcisQuery({ finalized: false }, CG));
    if (result.type !== 'bindings') throw new Error('Expected event bindings');
    expect(result.bindings.map((row) => row.event)).toEqual(['urn:private:event']);
  } finally {
    await store.dropGraph(publicGraph); await store.dropGraph(privateGraph); await store.close();
  }
});

it('projects a matched parent while preserving complete EPC lists on matching events', async () => {
  const store = create();
  const graph = contextGraphDataUri(CG);
  const subject = 'urn:event:multi-valued';
  try {
    await store.insert([
      ...eventRows('multi-valued', `${EPCIS}ObjectEvent`),
      ...eventRows('non-matching', `${EPCIS}ObjectEvent`),
      { subject: 'urn:event:non-matching', predicate: `${DKG}epcisEventType`, object: `${EPCIS}ObjectEvent`, graph },
      ...['parentID', 'childEPCs', 'inputEPCList', 'outputEPCList'].map(field => ({
        subject: 'urn:event:non-matching', predicate: `${EPCIS}${field}`, object: 'urn:C', graph,
      })),
      { subject, predicate: `${DKG}epcisEventType`, object: `${EPCIS}ObjectEvent`, graph },
      ...['parentID', 'childEPCs', 'inputEPCList', 'outputEPCList'].flatMap((field) => [
        { subject, predicate: `${EPCIS}${field}`, object: 'urn:A', graph },
        { subject, predicate: `${EPCIS_CURRENT}${field}`, object: 'urn:B', graph },
      ]),
    ]);
    const result = await store.query(buildEpcisQuery({ parentID: 'urn:A', childEPC: 'urn:A', inputEPC: 'urn:A', outputEPC: 'urn:A' }, CG));
    if (result.type !== 'bindings') throw new Error('Expected event bindings');
    expect(result.bindings).toHaveLength(1);
    expect(result.bindings[0].event).toBe(subject);
    const event = toEpcisEvent(result.bindings[0]);
    expect(event.parentID).toBe('urn:A');
    for (const field of ['childEPCs', 'inputEPCList', 'outputEPCList']) {
      expect((event[field] as string[]).sort()).toEqual(['urn:A', 'urn:B']);
    }
  } finally { await store.dropGraph(graph); await store.close(); }
});

it('captures the current namespace using the canonical standard discriminator', async () => {
  const store = create();
  const graph = contextGraphDataUri(CG);
  const eventID = 'urn:event:current-captured';
  const document = {
    '@context': { '@vocab': EPCIS_CURRENT, eventID: '@id' },
    type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2024-03-01T08:00:00Z',
    epcisBody: { eventList: [{ eventID, type: `${EPCIS_CURRENT}ObjectEvent`, action: 'OBSERVE',
      epcList: ['urn:item:current'], eventTime: '2024-03-01T08:00:00Z', eventTimeZoneOffset: '+00:00' }] },
  };
  try {
    await handleCaptureAsync({ epcisDocument: { public: document } }, {
      contextGraphId: CG,
      publisher: { publishAsync: async (_cg, content) => {
        const nquads = await jsonld.toRDF((content as { public: unknown }).public, { format: 'application/n-quads' });
        await store.update(`INSERT DATA { GRAPH <${graph}> { ${nquads} } }`);
        return { captureID: 'capture-current' };
      } },
    });
    const declared = await store.query(`SELECT ?type ?declared WHERE { GRAPH <${graph}> {
      <${eventID}> a ?type ; <${DKG}epcisEventType> ?declared . } }`);
    expect(declared.type === 'bindings' && declared.bindings).toEqual([
      { type: `${EPCIS}ObjectEvent`, declared: `${EPCIS}ObjectEvent` },
    ]);
    const result = await store.query(buildEpcisQuery({}, CG));
    if (result.type !== 'bindings') throw new Error('Expected event bindings');
    expect(result.bindings.map((row) => row.event)).toEqual([eventID]);
    expect(toEpcisEvent(result.bindings[0]).type).toBe('ObjectEvent');
  } finally { await store.dropGraph(graph); await store.close(); }
});

describe.each(['urn:epcis:CustomEvent', 'https://example.org/CustomEvent'])('external event class %s', (eventType) => {
  it.each(DATE_CASES)('requires event shape and preserves exact filtering $name', async ({ filters, expected }) => {
    const store = create();
    try {
      await store.insert([
        ...eventRows('event', eventType, '2024-03-01T08:00:00Z', '+00:00'),
        ...eventRows('early', eventType, '2023-03-01T08:00:00Z', '+00:00'),
        ...eventRows('late', eventType, '2025-03-01T08:00:00Z', '+00:00'),
        ...eventRows('ordinary', eventType),
        ...eventRows('missing-offset', eventType, '2024-03-01T08:00:00Z'),
        ...eventRows('missing-time', eventType, undefined, '+00:00'),
        ...eventRows('standard', `${EPCIS}ObjectEvent`, '2024-03-01T08:00:00Z', '+00:00'),
        { subject: 'urn:document', predicate: `${EPCIS}eventList`, object: 'urn:event:standard', graph: contextGraphDataUri(CG) },
      ]);
      const responseType = toEpcisEvent({ eventType }).type as string;
      expect(responseType).toBe(eventType);
      const sparql = buildEpcisQuery({ ...filters, eventType: responseType }, CG);
      expect(sparql).toContain(`FILTER(?eventType = <${eventType}>)`);
      expect(sparql.split('OPTIONAL { ?event <http://dkg.io/ontology/epcisEventType> ?_declaredEventType . ')).toHaveLength(2);
      for (const field of ['eventTime', 'eventTimeZoneOffset']) {
        expect(sparql).toContain(`FILTER(BOUND(?${field}))`);
        // One binding, even with date filters.
        expect(sparql.split(`?event ?_epcis_${field}_value ?_${field}_term .`)).toHaveLength(2);
      }
      const result = await store.query(sparql);
      if (result.type !== 'bindings') throw new Error('Expected event bindings');
      expect(result.bindings.map((row) => row.event).sort())
        .toEqual(expected.map((id) => `urn:event:${id}`));

      const defaultResult = await store.query(buildEpcisQuery(filters, CG));
      if (defaultResult.type !== 'bindings') throw new Error('Expected default event bindings');
      expect(defaultResult.bindings.map((row) => row.event)).toEqual(['urn:event:standard']);
    } finally {
      await store.dropGraph(contextGraphDataUri(CG)); await store.close();
    }
  });

  it('pages the events of the class, and nothing that lacks a timing field', async () => {
    const store = create();
    const at = (year: number) => `${year}-03-01T08:00:00Z`;
    try {
      await store.insert([
        ...[2023, 2024, 2025].flatMap((year) => eventRows(String(year), eventType, at(year), '+00:00')),
        ...eventRows('ordinary', eventType),
        // The newest of all, so it would be first in line for a page.
        ...eventRows('missing-offset', eventType, at(2026)),
        ...eventRows('missing-time', eventType, undefined, '+00:00'),
        ...eventRows('standard', `${EPCIS}ObjectEvent`, at(2024), '+00:00'),
      ]);
      // Two queries a page: the first one alone already leaves out what is no event.
      expect(await followPages(store, { eventType, perPage: '1' })).toEqual({ pages: [[at(2025)], [at(2024)], [at(2023)]], queries: 6 });
    } finally {
      await store.dropGraph(contextGraphDataUri(CG)); await store.close();
    }
  });
});

it('filters the exact event identity without leaking an adjacent event or another context graph', async () => {
  const store = create();
  const outside = contextGraphDataUri('outside-event-filter');
  try {
    await store.insert([
      ...eventRows('target', `${EPCIS}ObjectEvent`, '2024-03-01T00:00:00Z', '+00:00'),
      ...eventRows('target-suffix', `${EPCIS}ObjectEvent`, '2024-03-01T00:00:00Z', '+00:00'),
      ...eventRows('target', `${EPCIS}ObjectEvent`, '2025-03-01T00:00:00Z', '+00:00').map(row => ({ ...row, graph: outside })),
      ...['target', 'target-suffix'].map(id => ({
        subject: 'urn:document', predicate: `${EPCIS}eventList`, object: `urn:event:${id}`, graph: contextGraphDataUri(CG),
      })),
    ]);
    for (const [eventID, expected] of [['urn:event:target', ['urn:event:target']], ['urn:event:missing', []]] as const) {
      const result = await store.query(buildEpcisQuery({ eventID }, CG));
      if (result.type !== 'bindings') throw new Error('Expected event bindings');
      expect(result.bindings.map(row => row.event)).toEqual(expected);
      if (expected.length) expect(toEpcisEvent(result.bindings[0]).eventTime).toBe('2024-03-01T00:00:00Z');
    }
  } finally {
    await store.dropGraph(contextGraphDataUri(CG)); await store.dropGraph(outside); await store.close();
  }
});

const jsonld = createRequire(import.meta.url)('jsonld') as {
  toRDF(document: unknown, options: { format: 'application/n-quads' }): Promise<string>;
};

it.each(['https://example.org/TemperatureEvent', 'urn:epcis:TemperatureEvent'].flatMap((eventType) =>
  ['overridden', 'omitted'].map((mapping) => ({ eventType, mapping })),
))('captures and queries the exact external class $eventType with type mapping $mapping', async ({ eventType, mapping }) => {
  const store = create();
  const eventID = 'urn:event:external-captured';
  const document = {
    '@context': { '@vocab': EPCIS, eventID: '@id', ...(mapping === 'overridden' ? { type: '@type' } : {}) },
    type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2024-03-01T08:00:00Z',
    epcisBody: { eventList: [{
      ...(mapping === 'overridden' ? { '@context': { type: 'https://example.org/discriminator' } } : {}),
      '@type': 'urn:example:ExistingType', type: eventType, eventID,
      eventTime: '2024-03-01T08:00:00Z', eventTimeZoneOffset: '+00:00',
    }] },
  };
  const original = structuredClone(document);
  try {
    await handleCaptureAsync({ epcisDocument: { public: document } }, {
      contextGraphId: CG,
      publisher: { publishAsync: async (_cg, content) => {
        const nquads = await jsonld.toRDF((content as { public: unknown }).public, { format: 'application/n-quads' });
        await store.update(`INSERT DATA { GRAPH <${contextGraphDataUri(CG)}> { ${nquads} } }`);
        return { captureID: 'capture-external' };
      } },
    });
    expect(document).toEqual(original);
    const classResult = await store.query(`SELECT ?type WHERE { GRAPH <${contextGraphDataUri(CG)}> { <${eventID}> a ?type } }`);
    if (classResult.type !== 'bindings') throw new Error('Expected class bindings');
    expect(classResult.bindings.map((row) => row.type).sort()).toEqual([eventType, 'urn:example:ExistingType'].sort());
    const result = await store.query(buildEpcisQuery({ eventType }, CG));
    if (result.type !== 'bindings') throw new Error('Expected event bindings');
    expect(result.bindings.map((row) => row.event)).toEqual([eventID]);
    expect(toEpcisEvent(result.bindings[0]).type).toBe(eventType);
    const unfiltered = await store.query(buildEpcisQuery({}, CG));
    expect(unfiltered.type === 'bindings' && unfiltered.bindings.filter(row => row.event === eventID).map(row => row.eventType)).toEqual([eventType]);
  } finally { await store.dropGraph(contextGraphDataUri(CG)); await store.close(); }
});

it.each(['public', 'private'] as const)('keeps auxiliary EPCIS classes with one declared event per page after %s capture', async visibility => {
  const store = create();
  const publicGraph = contextGraphDataUri(CG);
  const graph = visibility === 'private' ? `${publicGraph}/_private` : publicGraph;
  const events = [
    { eventID: 'urn:declared:first', type: `${EPCIS}DeclaredEvent`, action: 'OBSERVE', epcList: ['urn:item:first'], '@type': `${EPCIS}CustomEvent`, eventTime: '2024-03-02T08:00:00Z', eventTimeZoneOffset: '+00:00' },
    { eventID: 'urn:declared:second', type: `${EPCIS}DeclaredEvent`, action: 'OBSERVE', epcList: ['urn:item:second'], '@type': [`${EPCIS}AssociationEvent`, 'urn:example:Auxiliary'], eventTime: '2024-03-01T08:00:00Z', eventTimeZoneOffset: '+00:00' },
  ];
  const document = {
    '@context': { '@vocab': EPCIS, eventID: '@id' },
    type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2024-03-02T08:00:00Z',
    epcisBody: { eventList: events },
  };
  try {
    await handleCaptureAsync({ epcisDocument: { [visibility]: document } }, {
      contextGraphId: CG,
      publisher: { publishAsync: async (_cg, content) => {
        const nquads = await jsonld.toRDF((content as Record<string, unknown>)[visibility], { format: 'application/n-quads' });
        await store.update(`INSERT DATA { GRAPH <${graph}> { ${nquads} } }`);
        if (visibility === 'private') await store.insert(events.map(event => ({
          subject: event.eventID, predicate: 'http://dkg.io/ontology/privateDataAnchor', object: '"true"', graph: publicGraph,
        })));
        return { captureID: 'capture-discriminator' };
      } },
    });
    const classes = await store.query(`SELECT ?type WHERE { GRAPH <${graph}> { <urn:declared:first> a ?type } }`);
    expect(classes.type === 'bindings' && classes.bindings.map(row => row.type).sort())
      .toEqual([`${EPCIS}CustomEvent`, `${EPCIS}DeclaredEvent`]);
    const all = await store.query(buildEpcisQuery({}, CG));
    expect(all.type === 'bindings' && all.bindings.map(row => row.event)).toEqual(events.map(event => event.eventID));
    const queryEngine = { query: async (sparql: string) => {
      const result = await store.query(sparql);
      if (result.type !== 'bindings') throw new Error('Expected event bindings');
      return { bindings: result.bindings };
    } };
    const config = { contextGraphId: CG, queryEngine, basePath: '/api/epcis/events' };
    const first = await handleEventsQuery(new URLSearchParams('perPage=1'), config);
    const second = await handleEventsQuery(new URLSearchParams('perPage=1&offset=1'), config);
    const rows = [first, second].map(page => page.body.epcisBody.queryResults.resultsBody.eventList);
    expect(rows.map(events => events.map(event => event.type))).toEqual([[`${EPCIS}DeclaredEvent`], [`${EPCIS}DeclaredEvent`]]);
    expect(first.headers?.link).toBeDefined();
    expect(second.headers?.link).toBeUndefined();
    const aux = await store.query(buildEpcisQuery({ eventType: `${EPCIS}CustomEvent` }, CG));
    expect(aux.type === 'bindings' && aux.bindings).toEqual([]);
  } finally { await store.dropGraph(publicGraph); if (graph !== publicGraph) await store.dropGraph(graph); await store.close(); }
});

it.each(['public', 'private'] as const)('rejects forged reserved declarations before %s publication', async visibility => {
  const document = {
    '@context': { '@vocab': EPCIS, eventID: '@id' },
    type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2024-03-01T08:00:00Z',
    epcisBody: { eventList: [{
      eventID: 'urn:event:forged', type: 'ObjectEvent', action: 'OBSERVE', epcList: [],
      eventTime: '2024-03-01T08:00:00Z', eventTimeZoneOffset: '+00:00',
      'https://example.org/extension': {
        '@id': 'urn:event:forged', '@type': `${EPCIS}CustomEvent`,
        'http://dkg.io/ontology/epcisEventType': { '@id': `${EPCIS}CustomEvent` },
      },
    }] },
  };
  let published = false;
  await expect(handleCaptureAsync({ epcisDocument: { [visibility]: document } }, {
    contextGraphId: CG,
    publisher: { publishAsync: async () => { published = true; return { captureID: 'must-not-publish' }; } },
  })).rejects.toThrow('reserved');
  expect(published).toBe(false);
});

describe('pages of events', { timeout: 120_000 }, () => {
  it('returns the rows of the single query for every filter, whole and in pages', async () => {
    await withPageFixture(create(), FINALIZED_GRAPHS, async (query) => {
      for (const [filter, rows] of [[{}, ALL_ROWS] as const, ...FILTERED_ROWS]) {
        const read = async (limit: number, offset: number) =>
          (await readEpcisEventPage({ ...filter, limit, offset }, PAGES_CG, query)).map(toEpcisEvent).map(sortLists);
        expect(await read(100, 0), JSON.stringify(filter)).toEqual(expectedEvents(rows));
        if (rows.length <= 2) continue;
        const paged = [];
        for (let offset = 0; offset <= rows.length; offset += 2) paged.push(...await read(2, offset));
        expect(paged, `${JSON.stringify(filter)} in pages of 2`).toEqual(expectedEvents(rows));
      }
    });
  });

  it.each(PAGE_PARTITIONS)('returns the same rows from $name data', async ({ params, graphs }) => {
    await withPageFixture(create(), graphs, async (query) => {
      const paged = [];
      for (let offset = 0; offset <= ALL_ROWS.length; offset += 4) {
        paged.push(...await readEpcisEventPage({ ...params, limit: 4, offset }, PAGES_CG, query));
      }
      expect(paged.map(toEpcisEvent).map(sortLists)).toEqual(expectedEvents(ALL_ROWS));
    });
  });

  it.each(PAGE_PARTITIONS.flatMap((partition) => [
    { ...partition, layout: 'a graph for each event', moved: () => true },
    { ...partition, layout: 'both layouts', moved: (event: string) => event.length % 2 === 0 },
  ]))('returns the same rows from $name data in $layout', async ({ params, graphs, moved }) => {
    await withPageFixture(create(), graphs, async (query) => {
      for (const [filter, rows] of [[{}, ALL_ROWS] as const, ...FILTERED_ROWS]) {
        const paged = [];
        for (let offset = 0; offset <= rows.length; offset += 4) {
          paged.push(...await readEpcisEventPage({ ...params, ...filter, limit: 4, offset }, PAGES_CG, query));
        }
        expect(paged.map(toEpcisEvent).map(sortLists), JSON.stringify(filter)).toEqual(expectedEvents(rows));
      }
    }, (rows) => inAssetGraphs(rows, graphs.public, assetGraphPrefix(params), moved));
  });

  it.each([1, 3, 5])('follows the next links through every row once with %i per page', async (perPage) => {
    await withPageFixture(create(), FINALIZED_GRAPHS, async (query) => {
      const pages: Record<string, unknown>[][] = [];
      let queries = 0;
      let next: URLSearchParams | undefined = new URLSearchParams({ perPage: String(perPage) });
      while (next && pages.length <= ALL_ROWS.length) {
        const { body, headers } = await handleEventsQuery(next, {
          contextGraphId: PAGES_CG, basePath: '/api/epcis/events', queryEngine: { query: async (sparql) => { queries++; return { bindings: await query(sparql) }; } },
        });
        pages.push(body.epcisBody.queryResults.resultsBody.eventList.map(sortLists));
        next = headers?.link ? new URL(headers.link.slice(1, headers.link.indexOf('>')), 'http://localhost').searchParams : undefined;
      }
      expect(pages.flat()).toEqual(answeredEvents(ALL_ROWS));
      expect(pages.map((page) => page.length)).toEqual(
        Array.from({ length: Math.ceil(ALL_ROWS.length / perPage) }, (_, page) => Math.min(perPage, ALL_ROWS.length - page * perPage)));
      // Unchanged data never needs the single query.
      expect(queries).toBe(pages.length * 2);
    });
  });

  it('reads the fields of only the events that can be on the page', async () => {
    await withPageFixture(create(), FINALIZED_GRAPHS, async (query) => {
      const read = async (params: string) => {
        const reads: Array<ReturnType<typeof eventsWithFieldsRead>> = [];
        await handleEventsQuery(new URLSearchParams(params), {
          contextGraphId: PAGES_CG, basePath: '/api/epcis/events',
          queryEngine: { query: async (sparql) => { reads.push(eventsWithFieldsRead(sparql)); return { bindings: await query(sparql) }; } },
        });
        return reads;
      };
      // Two rows, and one more to see whether there is a next page.
      const first = ['two-assets', 'tie-a', 'tie-b'];
      expect(await read('perPage=2')).toEqual(['no fields', first]);
      // The rows in front of a later page can only be counted by reading their events.
      const upToSecond = [...first, 'tie-c', 'private'];
      expect(await read('perPage=2&offset=2')).toEqual(['no fields', upToSecond]);
      // Nothing matches, so there are no fields to read; one named event needs no page.
      expect(await read('from=2030-01-01T00:00:00Z')).toEqual(['no fields']);
      expect(await read('eventID=urn:page:tie-a')).toEqual([['tie-a']]);
    });
  });

  it('joins only the fields that an active filter compares to find the events', () => {
    for (const [filter] of [[{}] as const, ...FILTERED_ROWS]) {
      const compared = (Object.keys(filter) as Array<keyof EpcisQueryParams>).flatMap((name) => FILTER_FIELDS[name] ?? [name]);
      expect(joinedFields(buildEpcisPageQuery(filter, PAGES_CG)), JSON.stringify(filter)).toEqual([...new Set([...PAGE_FIELDS, ...compared])].sort());
    }
    // The rows query joins all of them, also the assets (rootEntity), so the check above can see each one.
    expect(joinedFields(buildEpcisQuery({}, PAGES_CG))).toEqual([...PAGE_FIELDS,
      'action', 'bizLocation', 'bizStep', 'childEPCs', 'configurationId', 'disposition', 'epcList', 'eventTimeZoneOffset',
      'inputEPCList', 'outputEPCList', 'parentID', 'readPoint', 'rootEntity', 'shipmentId'].sort());
  });

  it('reads the page again when events in front of its end are removed between the two queries', async () => {
    const store = create();
    await withPageFixture(store, FINALIZED_GRAPHS, async (query) => {
      let queries = 0;
      const { body, headers } = await handleEventsQuery(new URLSearchParams('perPage=2&offset=2'), {
        contextGraphId: PAGES_CG, basePath: '/api/epcis/events',
        queryEngine: { query: async (sparql) => {
          if (++queries === 2) {
            for (const removed of ['tie-a', 'tie-b']) {
              await store.update(`DELETE WHERE { GRAPH <${FINALIZED_GRAPHS.public}> { <urn:page:${removed}> ?p ?o } }`);
            }
          }
          return { bindings: await query(sparql) };
        } },
      });
      // Without the second try these two rows would come without a next link.
      expect(body.epcisBody.queryResults.resultsBody.eventList).toEqual(answeredEvents(['tie-c', 'private']));
      expect(headers?.link).toContain('nextPageToken=');
      expect(queries).toBe(3);
    });
  });

  it('skips no event when the later times of the others fill the place of a removed one', async () => {
    const store = create();
    const graph = contextGraphDataUri(CG);
    const at = (time: number) => `2024-03-0${time}T08:00:00Z`;
    try {
      await store.insert(Object.entries({ a: [6, 2, 1], b: [5, 4], c: [3] }).flatMap(([id, times]) => [
        ...times.flatMap((time) => eventRows(id, `${EPCIS}ObjectEvent`, at(time)).slice(time === times[0] ? 0 : 1)),
        { subject: `urn:event:${id}`, predicate: `${DKG}epcisEventType`, object: `${EPCIS}ObjectEvent`, graph },
      ]));
      let queries = 0;
      const read = async (params: URLSearchParams) => {
        const { body, headers } = await handleEventsQuery(params, {
          contextGraphId: CG, basePath: '/api/epcis/events',
          queryEngine: { query: async (sparql) => {
            // The first query chose a(6), b(5) and b(4). Without b, the second one still finds three rows: all of a.
            if (++queries === 2) await store.update(`DELETE WHERE { GRAPH <${graph}> { <urn:event:b> ?p ?o } }`);
            const result = await store.query(sparql);
            if (result.type !== 'bindings') throw new Error('Expected event bindings');
            return { bindings: result.bindings };
          } },
        });
        const link = headers?.link;
        return {
          times: body.epcisBody.queryResults.resultsBody.eventList.map((event) => event.eventTime),
          next: link && new URL(link.slice(1, link.indexOf('>')), 'http://localhost').searchParams,
        };
      };
      const first = await read(new URLSearchParams('perPage=2'));
      expect(first.times).toEqual([at(6), at(3)]);
      const second = await read(first.next as URLSearchParams);
      expect(second).toEqual({ times: [at(2), at(1)], next: undefined });
    } finally { await store.dropGraph(graph); await store.close(); }
  });

  it.each([
    // The page is the one before the new event came. After that it moves the others down by one, as with any offset paging.
    ['a newer event is added', [], [[9, 8], [8, 7], [7]]],
    // The removed event is gone from the page, and the ones that stay are all shown.
    ['a newer event is added and another removed', ['b'], [[9, 7], [7, 7]]],
  ] as const)('skips no event that was there all along when %s between the two queries', async (_change, removed, expected) => {
    const store = create();
    const graph = contextGraphDataUri(CG);
    const at = (day: number) => `2024-03-${String(day).padStart(2, '0')}T08:00:00Z`;
    const event = (id: string, day: number, steps: string[] = []): Quad[] => [
      ...eventRows(id, `${EPCIS}ObjectEvent`, at(day)),
      { subject: `urn:event:${id}`, predicate: `${DKG}epcisEventType`, object: `${EPCIS}ObjectEvent`, graph },
      ...steps.map((step) => ({ subject: `urn:event:${id}`, predicate: `${EPCIS}bizStep`, object: `urn:step:${step}`, graph })),
    ];
    try {
      // The last one has two rows, which can fill the place of a removed event.
      await store.insert([...event('a', 9), ...event('b', 8), ...event('c', 7, ['one', 'two'])]);
      const { pages, queries } = await followPages(store, { perPage: '2' }, async (query) => {
        if (query !== 2) return;
        await store.insert(event('d', 10));
        for (const id of removed) await store.update(`DELETE WHERE { GRAPH <${graph}> { <urn:event:${id}> ?p ?o } }`);
      });
      expect(pages).toEqual(expected.map((page) => page.map(at)));
      expect(queries).toBe(expected.length * 2);
    } finally { await store.dropGraph(graph); await store.close(); }
  });

  it('returns a page behind the first 1,000 rows, and its next link', async () => {
    const store = create();
    const graph = contextGraphDataUri(CG);
    const at = (index: number) => new Date(Date.UTC(2024, 0, 1) - index * 60_000).toISOString();
    try {
      await store.insert(Array.from({ length: 1_005 }, (_, index) => [
        ...eventRows(String(index), `${EPCIS}ObjectEvent`, at(index)),
        { subject: `urn:event:${index}`, predicate: `${DKG}epcisEventType`, object: `${EPCIS}ObjectEvent`, graph },
      ]).flat());
      const { body, headers } = await handleEventsQuery(new URLSearchParams('perPage=2&offset=1000'), {
        contextGraphId: CG, basePath: '/api/epcis/events',
        queryEngine: { query: async (sparql) => {
          const result = await store.query(sparql);
          if (result.type !== 'bindings') throw new Error('Expected event bindings');
          return { bindings: result.bindings };
        } },
      });
      expect(body.epcisBody.queryResults.resultsBody.eventList.map((event) => event.eventTime)).toEqual([at(1_000), at(1_001)]);
      expect(headers?.link).toContain(`nextPageToken=${encodeURIComponent(encodePageToken(1_002))}`);
    } finally { await store.dropGraph(graph); await store.close(); }
  });

  it('still pages events that are blank nodes', async () => {
    const store = create();
    await withPageFixture(store, FINALIZED_GRAPHS, async (query) => {
      await store.insert([
        ['eventTime', '"2024-03-09T09:00:00Z"'], ['action', '"ADD"'],
      ].map(([field, object]) => ({ subject: '_:unnamed', predicate: `${EPCIS}${field}`, object, graph: FINALIZED_GRAPHS.public })).concat(
        [RDF_TYPE, `${DKG}epcisEventType`].map((predicate) => ({
          subject: '_:unnamed', predicate, object: `${EPCIS}ObjectEvent`, graph: FINALIZED_GRAPHS.public,
        }))));
      const page = await readEpcisEventPage({ limit: 2 }, PAGES_CG, query);
      expect(page.map(toEpcisEvent).map(sortLists)).toEqual([
        { type: 'ObjectEvent', eventTime: '2024-03-09T09:00:00Z', action: 'ADD' }, PAGE_ROWS['two-assets 1'],
      ]);
    });
  });
});

});
