// SPDX-License-Identifier: Apache-2.0
/** What the store keeps of half an escape pair, by the way in which it is written and read, and what repeated rounds do with a share that has one. */
import { afterEach, expect, it, vi } from 'vitest';
import { contextGraphWorkspaceGraphUri } from '@origintrail-official/dkg-core';
import { generateShareMetadata } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { CATCH_UP_LANES } from './_helpers/catch-up-lanes.js';
import { swmFixtures } from './swm-descriptor-fixtures.js';

const say = (what: string, value: unknown) => process.stderr.write(`LOOK half ${what} ${JSON.stringify(value)}\n`);
const open: OxigraphStore[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(open.splice(0).map((store) => store.close())); });
const openStore = () => { const store = new OxigraphStore(); open.push(store); return store; };
const TEXTS = { half: String.raw`"party \uD83C"`, 'the other half': String.raw`"party \uDF89"`, pair: String.raw`"party \uD83C\uDF89"`, letters: '"party \u{1F389} café"' };
const texts = async (store: OxigraphStore, graph: string) => {
  const s = await store.query(`SELECT ?o WHERE { GRAPH <${graph}> { ?s ?p ?o } }`).catch(String), c = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${graph}> { ?s ?p ?o } }`).catch(String);
  const codes = (text: string) => text.replace(/[^\x20-\x7e]/g, (x) => `{${x.charCodeAt(0).toString(16)}}`);
  return { select: typeof s === 'string' ? s.slice(0, 200) : s.type === 'bindings' ? s.bindings.map(({ o }) => codes(o!)) : s, construct: typeof c === 'string' ? c.slice(0, 200) : c.type === 'quads' ? c.quads.map(({ object }) => codes(object)) : c };
};

it('writes and reads', async () => {
  for (const [name, object] of Object.entries(TEXTS)) {
    for (const way of ['insert', 'replaceGraph'] as const) {
      const store = openStore(), graph = `urn:g:${way}`, row: Quad = { subject: 'urn:s', predicate: 'urn:p', object, graph };
      const end = await (way === 'insert' ? store.insert([row]) : store.replaceGraph(graph, [row])).then(() => 'taken', (error: Error) => `refused: ${error.message.slice(0, 160)}`);
      say(`${name} by ${way}`, { end, ...await texts(store, graph) });
    }
  }
}, 120_000);

it.each(Object.entries(CATCH_UP_LANES))('rounds of %s', async (lane, catchUp) => {
  for (const [where, object] of [['a share of the newer kind', TEXTS.half], ['an entity share', TEXTS.half], ['an entity share', TEXTS.pair]] as const) {
    const store = openStore(), id = `half-${lane.length}-${where.length}-${object.length}`, fx = swmFixtures(id), entityToo = where === 'an entity share';
    const share = fx.share({ version: 1, operationId: 'op', marker: 'x', ual: 'did:dkg:otp:20430/0x1111111111111111111111111111111111111111/1',
      payload: [{ subject: 'urn:asset', predicate: 'urn:says', object: entityToo ? '"plain"' : object, graph: '' }] });
    const entity: Quad = { subject: 'urn:entity', predicate: 'urn:says', object: entityToo ? object : '"plain"', graph: contextGraphWorkspaceGraphUri(id) };
    const meta = [...share.meta, ...generateShareMetadata({ shareOperationId: 'entity', contextGraphId: id, rootEntities: [entity.subject], publisherPeerId: 'peer-source', timestamp: new Date(0) }, fx.metaGraph)];
    const wrote: string[] = [], rounds: unknown[] = [];
    for (const name of ['insert', 'replaceGraph', 'update'] as const) {
      const real = (store[name] as any).bind(store);
      vi.spyOn(store, name as any).mockImplementation(async (...args: any[]) => { if (JSON.stringify(args).includes('party')) wrote.push(name); return real(...args); });
    }
    for (let round = 0; round < 4; round += 1) {
      wrote.length = 0;
      const end = await catchUp(store, id, { meta, entity, files: new Map([[share.digest, share.payload]]) }).then(({ incomplete }) => incomplete, (error: Error) => error.message.slice(0, 200));
      rounds.push({ end, wrote: [...wrote] });
    }
    say(`${lane}, ${where}, ${object}`, { rounds, held: await texts(store, entityToo ? entity.graph : share.assertionGraph) });
  }
  expect(true).toBe(true);
}, 120_000);
