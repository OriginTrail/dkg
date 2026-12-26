import { describe, expect, it } from 'vitest';
import {
  contextGraphDataUri, contextGraphLayerUri, contextGraphSharedMemoryUri, MemoryLayer,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { handleEventsQuery } from '../src/handlers.js';
import type { QueryEngine } from '../src/types.js';

const CG = 'event-identifier';
const EPCIS = 'https://gs1.github.io/EPCIS/';
const AUTHOR = '0x2222222222222222222222222222222222222222';

function event(subject: string, graph: string): Quad[] {
  return [
    { subject, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: `${EPCIS}ObjectEvent`, graph },
    { subject, predicate: 'http://dkg.io/ontology/epcisEventType', object: `${EPCIS}ObjectEvent`, graph },
    { subject, predicate: `${EPCIS}eventTime`, object: '"2024-03-01T08:00:00Z"', graph },
  ];
}

async function withStore(quads: Quad[], run: (read: (params: Record<string, string>) => Promise<Record<string, unknown>[]>) => Promise<void>) {
  const store = new OxigraphStore();
  const queryEngine: QueryEngine = { query: async (sparql) => {
    const result = await store.query(sparql);
    if (result.type !== 'bindings') throw new Error('Expected event bindings');
    return result;
  } };
  try {
    await store.insert(quads);
    await run(async (params) => (await handleEventsQuery(new URLSearchParams(params), {
      contextGraphId: CG, queryEngine, basePath: '/api/epcis/events',
    })).body.epcisBody.queryResults.resultsBody.eventList);
  } finally {
    await store.close();
  }
}

describe('event identifiers in query answers', () => {
  // Since 10.0.7 every asset has a graph of its own; earlier events share one.
  // An event without an eventID of its own is named `uuid:…` when it is captured.
  const stored = ['urn:uuid:own-id', 'https://example.org/events/7?lot=a&n=1#x', 'uuid:0f0e0d0c-0000-4000-8000-000000000001'];

  it.each([
    ['finalized', 'true', contextGraphDataUri(CG), MemoryLayer.VerifiableMemory],
    ['shared memory', 'false', contextGraphSharedMemoryUri(CG), MemoryLayer.SharedWorkingMemory],
  ] as const)('gives every %s event the identifier that finds it again', async (_name, finalized, earlierGraph, layer) => {
    const assetGraph = (number: number) => contextGraphLayerUri(CG, layer, AUTHOR, number);
    const ids = [...stored, 'urn:event:earlier'];
    const quads = [...stored.flatMap((id, index) => event(id, assetGraph(index + 1))), ...event('urn:event:earlier', earlierGraph)];
    await withStore(quads, async (read) => {
      const listed = await read({ finalized });
      expect(listed.map((row) => row.eventID).sort()).toEqual([...ids].sort());
      for (const row of listed) expect(await read({ finalized, eventID: row.eventID as string })).toEqual([row]);
    });
  });

  it('lists an event that no query can name without an identifier', async () => {
    await withStore([...event('_:unnamed', contextGraphDataUri(CG)), ...event('urn:event:named', contextGraphDataUri(CG))], async (read) => {
      const listed = await read({});
      expect(listed).toHaveLength(2);
      expect(listed.map((row) => row.eventID).filter((id) => id !== undefined)).toEqual(['urn:event:named']);
    });
  });
});
