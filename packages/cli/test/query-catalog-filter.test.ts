// The catalog filter of the query-catalog read, run on a real store: which
// saved queries a filter by catalog slug selects, for a slug as a writer
// passes it and as a read returns it.
import { afterEach, describe, expect, it } from 'vitest';
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { buildQueryCatalogWrite, decodeQueryCatalogBindings } from '@origintrail-official/dkg-core/query-catalog';
import { OxigraphStore } from '@origintrail-official/dkg-storage';

import {
  legacyContextGraphQueryCatalogGraphUri,
  readContextGraphQueryCatalogBindings,
} from '../src/daemon/query-catalog-service.js';

const CONTEXT_GRAPH_ID = '0x1111111111111111111111111111111111111111/catalog-filter';

const stores: OxigraphStore[] = [];

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
});

/** A node with one saved query, named after its catalog, in each of these catalogs. */
async function nodeWithCatalogs(...catalogSlugs: string[]): Promise<DKGAgent> {
  const store = new OxigraphStore();
  stores.push(store);
  const graph = legacyContextGraphQueryCatalogGraphUri(CONTEXT_GRAPH_ID);
  await store.insert(catalogSlugs.flatMap((catalogSlug) => buildQueryCatalogWrite({
    contextGraphId: CONTEXT_GRAPH_ID,
    name: catalogSlug,
    sparql: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 1',
    subGraph: 'meta',
    catalogSlug,
    catalogName: `Catalog ${catalogSlug}`,
    rank: 1,
    catalogRank: 1,
  }).quads.map((quad) => ({ ...quad, graph }))));
  return { store, query: async () => ({ bindings: [] }) } as unknown as DKGAgent;
}

/** The saved queries a read returns, each as its name and the slug of its catalog. */
async function read(agent: DKGAgent, catalogSlug?: string): Promise<Array<[name: string, catalogSlug: string]>> {
  const rows = await readContextGraphQueryCatalogBindings(agent, CONTEXT_GRAPH_ID, { catalogSlug });
  return decodeQueryCatalogBindings(rows, { contextGraphId: CONTEXT_GRAPH_ID })
    .map((item): [string, string] => [item.name, item.catalogSlug])
    .sort(([left], [right]) => (left < right ? -1 : 1));
}

describe('the catalog filter of the query-catalog read', () => {
  it('selects only the saved queries of the named catalog', async () => {
    const agent = await nodeWithCatalogs('alpha', 'beta');

    expect(await read(agent)).toEqual([['alpha', 'alpha'], ['beta', 'beta']]);
    expect(await read(agent, 'alpha')).toEqual([['alpha', 'alpha']]);
    expect(await read(agent, 'gamma')).toEqual([]);
  });

  it('selects a catalog whose slug needed encoding, by the written and by the returned slug', async () => {
    const agent = await nodeWithCatalogs('my catalog', 'other');

    expect(await read(agent, 'my catalog')).toEqual([['my catalog', 'my%20catalog']]);
    expect(await read(agent, 'my%20catalog')).toEqual([['my catalog', 'my%20catalog']]);
  });

  it('selects exactly one catalog by each returned slug, also where one is written as another is returned', async () => {
    const agent = await nodeWithCatalogs('my catalog', 'my%20catalog', '50%', 'a/b:c', 'naïve');
    const all = await read(agent);

    expect(all).toHaveLength(5);
    expect(all).toContainEqual(['my%20catalog', 'my%2520catalog']);
    for (const [name, returned] of all) expect(await read(agent, returned)).toEqual([[name, returned]]);
  });

  it('keeps a slug that would end the IRI inside it', async () => {
    const agent = await nodeWithCatalogs('alpha');

    for (const slug of ['alpha> } ?x ?y ?z { #', '50%', 'a b<c>', 'alpha%3E']) expect(await read(agent, slug)).toEqual([]);
  });
});
