import { describe, expect, it } from 'vitest';
import {
  contextGraphAssertionUri, contextGraphDataUri, contextGraphLayerUri, contextGraphMetaUri, contextGraphPrivateUri,
  contextGraphSharedMemoryMetaUri, contextGraphSharedMemoryUri, contextGraphSubGraphPrivateUri, contextGraphSubGraphUri, MemoryLayer,
} from '@origintrail-official/dkg-core';
import { handleEventsQuery } from '@origintrail-official/dkg-epcis';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { BlazegraphStore, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';

const EPCIS = 'https://gs1.github.io/EPCIS/';
const DKG = 'http://dkg.io/ontology/';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const AUTHOR = '0x2222222222222222222222222222222222222222';
const EPC = 'urn:epc:item:1';

const blazegraphUrl = process.env.BLAZEGRAPH_TEST_URL;
const backends: Array<{ name: string; create: () => OxigraphStore | BlazegraphStore }> = [
  { name: 'Oxigraph', create: () => new OxigraphStore() },
  ...(blazegraphUrl ? [{ name: 'Blazegraph', create: () => new BlazegraphStore(blazegraphUrl) }] : []),
];

interface Scope { contextGraphId: string; subGraphName?: string }
const CG = 'epcis-graphs';
/** Neighbours whose graph names begin with the name of the one that is asked, and the sub-graphs of both. */
const SCOPES: Scope[] = [
  { contextGraphId: CG }, { contextGraphId: CG, subGraphName: 'sub' }, { contextGraphId: CG, subGraphName: 'sub-2' },
  { contextGraphId: `${CG}-2` }, { contextGraphId: `${CG}/child` },
];

const ualOf = (number: number) => `did:dkg:base:8453/${AUTHOR}/${number}`;
const assetGraph = ({ contextGraphId, subGraphName }: Scope, layer: MemoryLayer, number: number) =>
  contextGraphLayerUri(contextGraphId, layer, AUTHOR, number, subGraphName);
const publicGraph = ({ contextGraphId, subGraphName }: Scope) =>
  subGraphName ? contextGraphSubGraphUri(contextGraphId, subGraphName) : contextGraphDataUri(contextGraphId);
const privateGraph = ({ contextGraphId, subGraphName }: Scope) =>
  subGraphName ? contextGraphSubGraphPrivateUri(contextGraphId, subGraphName) : contextGraphPrivateUri(contextGraphId);
const sharedGraph = ({ contextGraphId, subGraphName }: Scope) => contextGraphSharedMemoryUri(contextGraphId, subGraphName);
const sharedMetaGraph = ({ contextGraphId, subGraphName }: Scope) => contextGraphSharedMemoryMetaUri(contextGraphId, subGraphName);

function event(id: string, graph: string, time = '2024-03-01T08:00:00Z', fields: Record<string, string> = {}): Quad[] {
  return Object.entries({
    'http://www.w3.org/1999/02/22-rdf-syntax-ns#type': `${EPCIS}ObjectEvent`,
    [`${DKG}epcisEventType`]: `${EPCIS}ObjectEvent`,
    // Blazegraph gives an xsd:dateTime back with milliseconds.
    [`${EPCIS}eventTime`]: `"${time}"^^<${XSD}dateTimeStamp>`,
    [`${EPCIS}epcList`]: EPC,
    ...fields,
  }).map(([predicate, object]) => ({ subject: id, predicate, object, graph }));
}
const anchor = (id: string, graph: string): Quad => ({ subject: id, predicate: `${DKG}privateDataAnchor`, object: '"true"', graph });

/** The record of a published asset. It is in the root metadata for a sub-graph too. */
function published(scope: Scope, number: number, version = 1): Quad[] {
  const integer = (value: number) => `"${value}"^^<${XSD}integer>`;
  return Object.entries({
    kaUal: ualOf(number), assertionGraph: assetGraph(scope, MemoryLayer.VerifiableMemory, number),
    contentScopeVersion: integer(2), assertionVersion: integer(version), privateTripleCount: integer(1), status: '"confirmed"',
  }).map(([name, object]) => ({
    subject: ualOf(number), predicate: `${DKG}${name}`, object, graph: contextGraphMetaUri(scope.contextGraphId),
  }));
}
/** The record of an asset in shared memory. */
function shared(scope: Scope, number: number): Quad[] {
  return Object.entries({ kaUal: ualOf(number), assertionGraph: assetGraph(scope, MemoryLayer.SharedWorkingMemory, number) })
    .map(([name, object]) => ({ subject: `urn:head:${number}`, predicate: `${DKG}${name}`, object, graph: sharedMetaGraph(scope) }));
}

/** One event in every graph where a node keeps, or kept, data of a context graph or a sub-graph. */
const PLACES = ['old', 'asset', 'old-private', 'old-shared', 'shared-asset', 'old-private-shared', 'staged', 'draft', 'old-draft',
  'unnamed-private', 'asset-private', 'private-draft', 'meta', 'shared-meta'] as const;
type Place = (typeof PLACES)[number];
const FINALIZED: Place[] = ['old', 'asset', 'old-private'];
const SHARED: Place[] = ['old-shared', 'shared-asset', 'old-private-shared'];
const idOf = ({ contextGraphId, subGraphName = '' }: Scope, place: Place) => `urn:event:${contextGraphId}:${subGraphName}:${place}`;

function everywhere(scope: Scope, number: number): Quad[] {
  const id = (place: Place) => idOf(scope, place);
  return [
    ...event(id('old'), publicGraph(scope)),
    ...event(id('asset'), assetGraph(scope, MemoryLayer.VerifiableMemory, number)), ...published(scope, number),
    ...event(id('old-private'), privateGraph(scope)), anchor(id('old-private'), publicGraph(scope)),
    ...event(id('old-shared'), sharedGraph(scope)),
    ...event(id('shared-asset'), assetGraph(scope, MemoryLayer.SharedWorkingMemory, number + 1)), ...shared(scope, number + 1),
    ...event(id('old-private-shared'), privateGraph(scope)), anchor(id('old-private-shared'), sharedGraph(scope)),
    ...event(id('staged'), `${sharedGraph(scope)}/staging/${AUTHOR}/1`),
    ...event(id('draft'), assetGraph(scope, MemoryLayer.WorkingMemory, number + 2)),
    ...event(id('old-draft'), contextGraphAssertionUri(scope.contextGraphId, AUTHOR, 'draft', scope.subGraphName)),
    ...event(id('unnamed-private'), privateGraph(scope)),
    ...event(id('asset-private'), `${privateGraph(scope)}/${AUTHOR}/${number}/assertions/1`),
    ...event(id('private-draft'), `${privateGraph(scope)}/_working_memory/${AUTHOR}:draft`),
    ...event(id('meta'), contextGraphMetaUri(scope.contextGraphId)),
    ...event(id('shared-meta'), sharedMetaGraph(scope)),
  ];
}

describe.each(backends)('graphs that the events query reads through the $name query engine', { timeout: 120_000 }, ({ create }) => {
  /** Ask like the route does. The events come back in the order of the answer, through all its next links. */
  async function withEvents(
    quads: Quad[],
    run: (read: (scope: Scope, params?: Record<string, string>) => Promise<Record<string, unknown>[][]>) => Promise<void>,
    limitedBy: 'engine and query' | 'query' = 'engine and query',
  ): Promise<void> {
    const store = create();
    const engine = limitedBy === 'query' ? { query: async (sparql: string) => {
      const result = await store.query(sparql);
      if (result.type !== 'bindings') throw new Error('Expected event bindings');
      return result;
    } } : new DKGQueryEngine(store);
    try {
      await store.insert(quads);
      await run(async ({ contextGraphId, subGraphName }, params = {}) => {
        const pages: Record<string, unknown>[][] = [];
        let next: URLSearchParams | undefined = new URLSearchParams(params);
        while (next && pages.length < 20) {
          const { body, headers } = await handleEventsQuery(next, {
            contextGraphId, subGraphName, basePath: '/api/epcis/events', queryEngine: engine,
          });
          pages.push(body.epcisBody.queryResults.resultsBody.eventList);
          next = headers?.link ? new URL(headers.link.slice(1, headers.link.indexOf('>')), 'http://localhost').searchParams : undefined;
        }
        return pages;
      });
    } finally {
      for (const graph of new Set(quads.map((quad) => quad.graph))) await store.dropGraph(graph);
      await store.close();
    }
  }

  // The response has no event ID, so every event carries its own as an extension field.
  const named = (quads: Quad[]) => quads.flatMap((quad) => quad.predicate === `${EPCIS}epcList`
    ? [quad, { ...quad, predicate: 'https://example.org/shipmentId', object: `"${quad.subject}"` }] : [quad]);
  const ids = (pages: Record<string, unknown>[][]) => pages.flat().map((row) => row.shipmentId).sort();

  it.each(['engine and query', 'query'] as const)('returns only events of the graph and layer that was asked, limited by the %s', async (limitedBy) => {
    await withEvents(named(SCOPES.flatMap((scope, index) => everywhere(scope, 10 * index + 1))), async (read) => {
      for (const scope of SCOPES) {
        for (const [finalized, places] of [['true', FINALIZED], ['false', SHARED]] as const) {
          const expected = places.map((place) => idOf(scope, place)).sort();
          for (const filter of [{}, { epc: EPC }, { eventType: 'ObjectEvent' }, { from: '2024-01-01T00:00:00Z' }]) {
            expect(ids(await read(scope, { finalized, ...filter })), JSON.stringify([scope, finalized, filter])).toEqual(expected);
          }
        }
      }
    }, limitedBy);
  });

  it('finds an event by its ID only where the caller asked for it', async () => {
    const scopes = SCOPES.slice(0, 2);
    await withEvents(named(scopes.flatMap((scope, index) => everywhere(scope, 10 * index + 1))), async (read) => {
      for (const [finalized, places] of [['true', FINALIZED], ['false', SHARED]] as const) {
        for (const scope of scopes) {
          for (const place of PLACES) {
            const eventID = idOf(scope, place);
            expect(ids(await read(scopes[0], { finalized, eventID })), JSON.stringify([finalized, eventID]))
              .toEqual(scope === scopes[0] && places.includes(place) ? [eventID] : []);
          }
        }
      }
    });
  });

  it('returns an event once that is both shared and published, with the address of its asset', async () => {
    const scope = SCOPES[0];
    const fields = { [`${EPCIS}action`]: '"ADD"', [`${EPCIS}bizStep`]: 'https://ref.gs1.org/cbv/BizStep-shipping' };
    await withEvents([
      ...event('urn:event:a', assetGraph(scope, MemoryLayer.VerifiableMemory, 1), undefined, fields), ...published(scope, 1, 2),
      ...event('urn:event:a', assetGraph(scope, MemoryLayer.SharedWorkingMemory, 1), undefined, fields), ...shared(scope, 1),
    ], async (read) => {
      const row = {
        type: 'ObjectEvent', eventTime: '2024-03-01T08:00:00Z', action: 'ADD',
        bizStep: 'https://ref.gs1.org/cbv/BizStep-shipping', epcList: [EPC], 'dkg:ual': ualOf(1),
      };
      for (const finalized of ['true', 'false']) expect(await read(scope, { finalized })).toEqual([[row]]);
    });
  });

  it('returns an event once that an asset has in its own graph and in the earlier one', async () => {
    const scope = SCOPES[0];
    const meta = contextGraphMetaUri(CG);
    await withEvents([
      // Between 10.0.0-rc.17 and 10.0.6, a confirmed asset got its own graph and the
      // earlier copy stayed. Its record names the event and not the graph.
      ...event('urn:event:a', publicGraph(scope)), ...event('urn:event:a', assetGraph(scope, MemoryLayer.VerifiableMemory, 1)),
      // Of a later one there is no earlier copy.
      ...event('urn:event:b', assetGraph(scope, MemoryLayer.VerifiableMemory, 2)),
      ...[['urn:event:a', ualOf(1)], ['urn:event:b', ualOf(2)]].flatMap(([id, ual]) => [
        { subject: `${ual}/1`, predicate: `${DKG}rootEntity`, object: id, graph: meta },
        { subject: `${ual}/1`, predicate: `${DKG}partOf`, object: ual, graph: meta },
      ]),
    ], async (read) => {
      const rows = [1, 2].map((number) => ({ type: 'ObjectEvent', eventTime: '2024-03-01T08:00:00Z', epcList: [EPC], 'dkg:ual': ualOf(number) }));
      expect(await read(scope)).toEqual([rows]);
      expect(await read(scope, { eventID: 'urn:event:a' })).toEqual([[rows[0]]]);
    });
  });

  it('returns an event for each of the assets that have it, also with one event per page', async () => {
    const scope = SCOPES[0];
    await withEvents([1, 2].flatMap((number) => [
      ...event('urn:event:a', assetGraph(scope, MemoryLayer.VerifiableMemory, number)), ...published(scope, number),
    ]), async (read) => {
      const row = { type: 'ObjectEvent', eventTime: '2024-03-01T08:00:00Z', epcList: [EPC] };
      const rows = [1, 2].map((number) => ({ ...row, 'dkg:ual': ualOf(number) }));
      expect(await read(scope)).toEqual([rows]);
      expect(await read(scope, { perPage: '1' })).toEqual(rows.map((one) => [one]));
    });
  });

  it('pages newest first through events of both layouts, each of them once', async () => {
    const scope = SCOPES[0];
    const time = (day: number) => `2024-03-0${day}T08:00:00Z`;
    await withEvents([1, 2, 3, 4, 5, 6, 7].flatMap((day) => day % 3 === 0 ? event(`urn:event:${day}`, publicGraph(scope), time(day))
      : [...event(`urn:event:${day}`, assetGraph(scope, MemoryLayer.VerifiableMemory, day), time(day)), ...published(scope, day)],
    ), async (read) => {
      const days = [[7, 6], [5, 4], [3, 2], [1]].map((page) => page.map((day) => [time(day), day % 3 === 0 ? undefined : ualOf(day)]));
      const pages = await read(scope, { perPage: '2' });
      expect(pages.map((page) => page.map((row) => [row.eventTime, row['dkg:ual']]))).toEqual(days);
    });
  });
});
