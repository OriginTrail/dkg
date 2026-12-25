import type { Quad } from '@origintrail-official/dkg-storage';
import type { EpcisQueryParams } from '../../src/types.js';

const EPCIS = 'https://gs1.github.io/EPCIS/';
const EPCIS_CURRENT = 'https://ref.gs1.org/epcis/';
const DKG = 'http://dkg.io/ontology/';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const DATE_TIME = 'http://www.w3.org/2001/XMLSchema#dateTimeStamp';
const CBV = 'https://ref.gs1.org/cbv/';

export interface PageGraphs { public: string; private: string; meta: string }

/** Events whose rows are easy to lose, repeat or reorder when a page is read in two steps. */
export function pageFixture(graphs: PageGraphs): Quad[] {
  const id = (name: string) => `urn:page:${name}`;
  const time = (day: number) => `"2024-03-0${day}T08:00:00Z"^^<${DATE_TIME}>`;
  const event = (name: string, type: string, fields: Array<[string, string]>, graph = graphs.public, namespace = EPCIS): Quad[] => [
    { subject: id(name), predicate: RDF_TYPE, object: `${namespace}${type}`, graph },
    { subject: id(name), predicate: `${DKG}epcisEventType`, object: `${namespace}${type}`, graph },
    ...fields.map(([field, object]) => ({
      subject: id(name), predicate: field.includes(':') ? field : `${namespace}${field}`, object, graph,
    })),
  ];
  const anchor = (name: string): Quad =>
    ({ subject: id(name), predicate: `${DKG}privateDataAnchor`, object: '"true"', graph: graphs.public });

  return [
    // One event in two assets, recorded in both metadata shapes: two rows.
    ...event('two-assets', 'ObjectEvent', [
      ['eventTime', time(9)], ['eventTimeZoneOffset', '"+00:00"'], ['action', '"ADD"'], ['bizStep', `${CBV}BizStep-shipping`],
      ['epcList', 'urn:epc:1'], ['epcList', 'urn:epc:2'],
    ]),
    { subject: 'urn:ka:1', predicate: `${DKG}rootEntity`, object: id('two-assets'), graph: graphs.meta },
    { subject: 'urn:ka:1', predicate: `${DKG}partOf`, object: 'did:dkg:asset:2', graph: graphs.meta },
    { subject: 'did:dkg:asset:1', predicate: `${DKG}rootEntity`, object: id('two-assets'), graph: graphs.meta },
    { subject: 'did:dkg:asset:1', predicate: `${DKG}batchId`, object: '"1"', graph: graphs.meta },
    // Three events at one time; the middle one has two values, so two rows.
    ...event('tie-a', 'ObjectEvent', [['eventTime', time(8)], ['epcList', 'urn:epc:tie-a']]),
    ...event('tie-b', 'ObjectEvent', [
      ['eventTime', time(8)], ['bizStep', `${CBV}BizStep-shipping`], ['bizStep', `${CBV}BizStep-receiving`],
    ], graphs.public, EPCIS_CURRENT),
    ...event('tie-c', 'ObjectEvent', [['eventTime', time(8)], ['action', '"OBSERVE"']], graphs.public, EPCIS_CURRENT),
    // Private, and named by an anchor in the public graph.
    ...event('private', 'ObjectEvent', [
      ['eventTime', time(7)], ['disposition', `${CBV}Disp-in_transit`], ['readPoint', 'urn:place:gate'], ['bizLocation', 'urn:place:hall'],
    ], graphs.private),
    anchor('private'),
    // Both public and private, with one field that differs: two rows.
    ...event('split', 'ObjectEvent', [['eventTime', time(6)], ['readPoint', 'urn:place:gate']]),
    ...event('split', 'ObjectEvent', [['eventTime', time(6)], ['readPoint', 'urn:place:dock']], graphs.private),
    anchor('split'),
    // Two times: two rows with other events between them.
    ...event('two-times', 'ObjectEvent', [['eventTime', time(5)], ['eventTime', time(2)], ['action', '"DELETE"']]),
    ...event('aggregation', 'AggregationEvent', [
      ['eventTime', time(4)], ['parentID', 'urn:epc:pallet'], ['childEPCs', 'urn:epc:1'], ['childEPCs', 'urn:epc:3'],
      ['https://example.org/configurationId', '"CFG-1"'], ['https://example.org/shipmentId', '"SHIP-1"'],
    ]),
    ...event('transformation', 'TransformationEvent', [
      ['eventTime', time(3)], ['inputEPCList', 'urn:epc:3'], ['inputEPCList', 'urn:epc:4'], ['outputEPCList', 'urn:epc:5'],
    ], graphs.public, EPCIS_CURRENT),
    ...event('bad-time', 'ObjectEvent', [['eventTime', '"not-a-date"']]),
    ...event('no-time', 'ObjectEvent', []),
    // Neither of these is an event of this graph.
    ...event('unanchored', 'ObjectEvent', [['eventTime', time(9)]], graphs.private),
    { subject: id('unlisted'), predicate: RDF_TYPE, object: `${EPCIS}ObjectEvent`, graph: graphs.public },
    { subject: id('unlisted'), predicate: `${EPCIS}eventTime`, object: time(9), graph: graphs.public },
  ];
}

/**
 * The rows of the fixture, newest first, as the single query returned them
 * before pages were read in two steps. The order of the rows of one event is the
 * exception: that query left it open, and it changed with the filter.
 */
export const PAGE_ROWS = {
  'two-assets 1': { type: 'ObjectEvent', eventTime: '2024-03-09T08:00:00Z', eventTimeZoneOffset: '+00:00', action: 'ADD', bizStep: `${CBV}BizStep-shipping`, 'dkg:ual': 'did:dkg:asset:1', epcList: ['urn:epc:1', 'urn:epc:2'] },
  'two-assets 2': { type: 'ObjectEvent', eventTime: '2024-03-09T08:00:00Z', eventTimeZoneOffset: '+00:00', action: 'ADD', bizStep: `${CBV}BizStep-shipping`, 'dkg:ual': 'did:dkg:asset:2', epcList: ['urn:epc:1', 'urn:epc:2'] },
  'tie-a': { type: 'ObjectEvent', eventTime: '2024-03-08T08:00:00Z', epcList: ['urn:epc:tie-a'] },
  'tie-b 1': { type: 'ObjectEvent', eventTime: '2024-03-08T08:00:00Z', bizStep: `${CBV}BizStep-receiving` },
  'tie-b 2': { type: 'ObjectEvent', eventTime: '2024-03-08T08:00:00Z', bizStep: `${CBV}BizStep-shipping` },
  'tie-c': { type: 'ObjectEvent', eventTime: '2024-03-08T08:00:00Z', action: 'OBSERVE' },
  private: { type: 'ObjectEvent', eventTime: '2024-03-07T08:00:00Z', disposition: `${CBV}Disp-in_transit`, readPoint: { id: 'urn:place:gate' }, bizLocation: { id: 'urn:place:hall' } },
  'split 1': { type: 'ObjectEvent', eventTime: '2024-03-06T08:00:00Z', readPoint: { id: 'urn:place:dock' } },
  'split 2': { type: 'ObjectEvent', eventTime: '2024-03-06T08:00:00Z', readPoint: { id: 'urn:place:gate' } },
  'two-times 1': { type: 'ObjectEvent', eventTime: '2024-03-05T08:00:00Z', action: 'DELETE' },
  aggregation: { type: 'AggregationEvent', eventTime: '2024-03-04T08:00:00Z', parentID: 'urn:epc:pallet', configurationId: 'CFG-1', shipmentId: 'SHIP-1', childEPCs: ['urn:epc:1', 'urn:epc:3'] },
  transformation: { type: 'TransformationEvent', eventTime: '2024-03-03T08:00:00Z', inputEPCList: ['urn:epc:3', 'urn:epc:4'], outputEPCList: ['urn:epc:5'] },
  'two-times 2': { type: 'ObjectEvent', eventTime: '2024-03-02T08:00:00Z', action: 'DELETE' },
  'bad-time': { type: 'ObjectEvent', eventTime: 'not-a-date' },
  'no-time': { type: 'ObjectEvent' },
} satisfies Record<string, Record<string, unknown>>;

export type PageRow = keyof typeof PAGE_ROWS;
export const ALL_ROWS = Object.keys(PAGE_ROWS) as PageRow[];
/** The events of a query answer: each with the identifier of its event. */
export const answeredEvents = (rows: readonly PageRow[]) =>
  rows.map((row) => ({ eventID: `urn:page:${row.split(' ')[0]}`, ...PAGE_ROWS[row] }));

/** The rows that the same single query returned for each filter. */
export const FILTERED_ROWS: ReadonlyArray<readonly [EpcisQueryParams, readonly PageRow[]]> = [
  [{ eventID: 'urn:page:two-times' }, ['two-times 1', 'two-times 2']],
  [{ epc: 'urn:epc:1' }, ['two-assets 1', 'two-assets 2', 'aggregation']],
  [{ anyEPC: 'urn:epc:3' }, ['aggregation', 'transformation']],
  [{ bizStep: 'shipping' }, ['two-assets 1', 'two-assets 2', 'tie-b 2']],
  [{ bizLocation: 'urn:place:hall' }, ['private']],
  [{ from: '2024-03-07T00:00:00Z' }, ['two-assets 1', 'two-assets 2', 'tie-a', 'tie-b 1', 'tie-b 2', 'tie-c', 'private']],
  [{ to: '2024-03-05T00:00:00Z' }, ['aggregation', 'transformation', 'two-times 2']],
  [{ from: '2024-03-03T00:00:00Z', to: '2024-03-07T00:00:00Z' }, ['split 1', 'split 2', 'two-times 1', 'aggregation', 'transformation']],
  [{ parentID: 'urn:epc:pallet' }, ['aggregation']],
  [{ childEPC: 'urn:epc:3' }, ['aggregation']],
  [{ inputEPC: 'urn:epc:4' }, ['transformation']],
  [{ outputEPC: 'urn:epc:5' }, ['transformation']],
  [{ configurationId: 'CFG-1' }, ['aggregation']],
  [{ shipmentId: 'SHIP-1' }, ['aggregation']],
  [{ eventType: 'AggregationEvent' }, ['aggregation']],
  [{ action: 'ADD' }, ['two-assets 1', 'two-assets 2']],
  [{ disposition: 'in_transit' }, ['private']],
  [{ readPoint: 'urn:place:gate' }, ['private', 'split 2']],
  [{ bizStep: 'shipping', epc: 'urn:epc:2' }, ['two-assets 1', 'two-assets 2']],
  [{ readPoint: 'urn:absent' }, []],
];
