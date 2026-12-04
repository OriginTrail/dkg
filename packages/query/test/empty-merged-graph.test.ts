// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, it } from 'vitest';
import { MemoryLayer, readGraphIri, readScope } from '@origintrail-official/dkg-core';
import { CURRENT_READ_GRAPH_VERSIONS, OxigraphStore, readGraphStateReset, workingMemoryIdentityRule } from '@origintrail-official/dkg-storage';
import { DKGQueryEngine } from '../src/dkg-query-engine.js';
import type { ViewReadGraphs } from '../src/view-dataset-plan.js';

let store: OxigraphStore;
afterEach(async () => { await store?.close(); });

// Oxigraph's fixed-root presence filter can give the caller-assignment rewrite zero targets.
it('preserves empty GRAPH failure and outer rows in a merged Oxigraph view', async () => {
  const emptyId = 'empty-merged-assignment';
  const emptyRoot = `did:dkg:context-graph:${emptyId}`;
  const emptyRead = readGraphIri({ scope: readScope(emptyId), layer: MemoryLayer.VerifiableMemory });
  store = new OxigraphStore();
  const row = { readGraph: emptyRead, state: 'ready' as const, generation: 1, ...CURRENT_READ_GRAPH_VERSIONS };
  await store.update(readGraphStateReset(row));
  const readGraphs: ViewReadGraphs = {
    keeps: () => true, identity: workingMemoryIdentityRule({}),
    state: graph => graph === emptyRead ? row : undefined,
  };
  const engine = new DKGQueryEngine(store, { readGraphs });
  const options = { contextGraphId: emptyId, view: 'verifiable-memory', semantics: 'merged' } as const;
  const operand = `GRAPH ?g { { SELECT (<${emptyRoot}> AS ?g) WHERE {} } }`;
  expect((await engine.query(`SELECT ?g WHERE { ${operand} }`, options)).bindings).toEqual([]);
  const count = (await engine.query(`SELECT (COUNT(*) AS ?n) WHERE { ${operand} }`, options)).bindings[0]!.n!;
  expect(Number.parseInt(count.replace(/^"(\d+)".*$/, '$1'), 10)).toBe(0);
  expect((await engine.query(`ASK { ${operand} }`, options)).bindings).toEqual([{ result: 'false' }]);
  for (const pattern of [
    `VALUES ?x { <urn:kept> } OPTIONAL { ${operand} }`,
    `{ VALUES ?x { <urn:kept> } } UNION { ${operand} }`,
    `VALUES ?x { <urn:kept> } FILTER NOT EXISTS { ${operand} }`,
  ]) expect((await engine.query(`SELECT ?x ?g WHERE { ${pattern} }`, options)).bindings).toEqual([{ x: 'urn:kept' }]);
});
