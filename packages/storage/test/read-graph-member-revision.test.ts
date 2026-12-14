// SPDX-License-Identifier: Apache-2.0
import { readGraphStateGraphIri } from '@origintrail-official/dkg-core';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { BlazegraphStore, OxigraphStore, OxigraphWorkerStore } from '../src/index.js';
import { readGraphStateRowQuery, parseReadGraphStateRows, readGraphStateCompareAndSet } from '../src/read-graph/state.js';
import { AGENT, layerFixture, layeredStore, q, readyRow, expectLayerUnions } from './helpers/read-graph-layer-conformance.js';

const endpoint = process.env.BLAZEGRAPH_TEST_URL;
if (process.env.DKG_REQUIRE_BLAZEGRAPH === '1' && !endpoint) throw new Error('Blazegraph endpoint required');
it.each(['embedded', 'worker', ...(endpoint ? ['blazegraph'] : [])])('changes all affected revision stamps only at presence boundaries on %s', async backend => {
  const adapter = backend === 'blazegraph' ? new BlazegraphStore(endpoint!) : backend === 'worker' ? new OxigraphWorkerStore() : new OxigraphStore();
  const fixture = layerFixture(`member-revision-${randomUUID()}`);
  const { layer, store } = await layeredStore(adapter, { backend: 'oxigraph' }, fixture, true);
  const graph = `${fixture.root}/code/_verifiable_memory/${AGENT}/99`;
  const other = `${fixture.root}/code/_verifiable_memory/${AGENT}/100`;
  const affected = [fixture.readGraphs.wholeVm, fixture.readGraphs.codeVm];
  const revision = async (readGraph: string) => {
    const result = await adapter.query(readGraphStateRowQuery(readGraph));
    expect(result.type).toBe('bindings');
    return parseReadGraphStateRows(result.type === 'bindings' ? result.bindings : []).rows[0]!;
  };
  const previous = new Map(affected.map(graph => [graph, ['initial'] as readonly string[]]));
  const check = async (changed: boolean) => {
    for (const readGraph of affected) {
      const current = (await revision(readGraph)).memberRevision;
      if (changed) expect(current).not.toEqual(previous.get(readGraph));
      else expect(current).toEqual(previous.get(readGraph));
      expect(current).toHaveLength(1);
      previous.set(readGraph, current);
    }
    expect((await revision(fixture.readGraphs.wholeSwm)).memberRevision).toEqual(['initial']);
    const markers = await adapter.query('ASK { GRAPH ?g { ?s ?p ?o } FILTER(STRSTARTS(STR(?p), "urn:dkg:member-presence:")) }');
    expect(markers).toEqual({ type: 'boolean', value: false });
    await expectLayerUnions(adapter, layer, fixture, `revision changed: ${changed}`);
  };
  try {
    await check(false);
    const first = q('urn:first', '"café ☃ 😀"', graph), second = q('urn:second', '"second"', graph);
    await store.insert([first]); await check(true);
    expect(await adapter.query(`ASK { GRAPH <${graph}> { <${first.subject}> <${first.predicate}> ${first.object} } }`))
      .toEqual({ type: 'boolean', value: true });
    await store.insert([first, second]); await check(false);
    await store.delete([first]); await check(false);
    await store.replaceGraph!(graph, [first]); await check(false);
    await store.dropGraph(graph); await check(true);
    await store.dropGraph(graph); await check(false);
    // One native insert keeps one blank-node identity across its member and read graph copies.
    await store.insert([q('_:shared', '"blank"', graph), q('_:shared', '"blank"', other)]); await check(true);
    const blank = await adapter.query(`SELECT DISTINCT ?s WHERE { GRAPH <${graph}> { ?s ?p ?o } GRAPH <${other}> { ?s ?p ?o } GRAPH <${affected[0]}> { ?s ?p ?o } }`);
    expect(blank.type === 'bindings' && blank.bindings).toHaveLength(1);
    await store.update!(`DROP SILENT GRAPH <${graph}>; DROP SILENT GRAPH <${other}>`, { writtenGraphs: [graph, other] }); await check(true);
    // The lifecycle mirror carries no stamp. Lifecycle CAS must preserve the actual stored stamp.
    const beforeCas = await Promise.all(affected.map(revision));
    for (const readGraph of affected) await adapter.update!(readGraphStateCompareAndSet(readyRow(readGraph), { ...readyRow(readGraph), state: 'dirty', generation: 2 }));
    for (const [i, readGraph] of affected.entries()) expect(await revision(readGraph)).toEqual({ ...beforeCas[i], state: 'dirty', generation: 2 });
  } finally {
    if (endpoint && backend === 'blazegraph') {
      const graphs = [...Object.values(fixture.readGraphs), readGraphStateGraphIri(fixture.contextGraphId), ...(await adapter.listGraphs()).filter(g => g.startsWith(fixture.root))];
      await adapter.update!(graphs.map(g => `DROP SILENT GRAPH <${g}>`).join('; '));
    }
    await adapter.close();
  }
}, 60_000);
