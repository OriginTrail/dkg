import { describe, expect, it } from 'vitest';
import { contextGraphLayerUri, MemoryLayer } from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { buildEpcisPageQuery } from '../src/query-builder.js';

const CG = 'epcis-page-scale';
const EPCIS = 'https://gs1.github.io/EPCIS/';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const ASSETS = 3_000;

/** One captured event per asset, each asset in a graph of its own, with `others` typed resources beside it. */
function captures(others: readonly string[]): Quad[] {
  return Array.from({ length: ASSETS }, (_, index): Quad[] => {
    const graph = contextGraphLayerUri(CG, MemoryLayer.VerifiableMemory, '0x2222222222222222222222222222222222222222', index + 1);
    const event = `urn:event:${index}`;
    return [
      { subject: event, predicate: RDF_TYPE, object: `${EPCIS}ObjectEvent`, graph },
      { subject: event, predicate: 'http://dkg.io/ontology/epcisEventType', object: `${EPCIS}ObjectEvent`, graph },
      { subject: event, predicate: `${EPCIS}eventTime`, object: `"${new Date(1.7e12 + index * 1_000).toISOString()}"`, graph },
      ...others.map((type, other) => ({ subject: `urn:other:${index}:${other}`, predicate: RDF_TYPE, object: type, graph })),
    ];
  }).flat();
}

/** The events of the first page, and the shortest of three times it took to find them. */
async function findPage(quads: Quad[]): Promise<{ events: string[]; ms: number }> {
  const store = new OxigraphStore();
  try {
    await store.insert(quads);
    // Like the query engine, which names every graph that the caller may read.
    const dataset = [...new Set(quads.map((quad) => `FROM NAMED <${quad.graph}>`))].join('\n');
    const query = buildEpcisPageQuery({ limit: 5 }, CG).replace('\nWHERE {', `\n${dataset}\nWHERE {`);
    let events: string[] = [];
    let ms = Infinity;
    for (let run = 0; run < 3; run += 1) {
      const start = performance.now();
      const result = await store.query(query);
      ms = Math.min(ms, performance.now() - start);
      events = result.type === 'bindings' ? result.bindings.map((row) => row.event) : [];
    }
    return { events, ms };
  } finally {
    await store.close();
  }
}

describe('time to find a page of events', { timeout: 120_000 }, () => {
  it('does not look through all graphs for each resource that cannot be an event', async () => {
    const alone = await findPage(captures([]));
    // The document of the capture, and other data of the asset.
    const withOthers = await findPage(captures([`${EPCIS}EPCISDocument`, `${EPCIS}SensorElement`, 'https://schema.org/Product']));

    expect(alone.events).toEqual([1, 2, 3, 4, 5].map((back) => `urn:event:${ASSETS - back}`));
    expect(withOthers.events).toEqual(alone.events);
    // Four times the resources. With a lookup for each of them it was more than 30 times as long.
    expect(withOthers.ms).toBeLessThan(alone.ms * 12);
  });
});
