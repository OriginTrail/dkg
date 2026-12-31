// SPDX-License-Identifier: Apache-2.0
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { assertSafeIri, assertionLifecycleUri, contextGraphAssertionUri, contextGraphMetaUri, MemoryLayer } from '@origintrail-official/dkg-core';
import { assertionScopedHasQuads } from './assertion-scoped-graphs.js';
import { stripOptionalLiteral } from './sparql-binding-literal.js';

/**
 * A draft mutation is only valid while the lifecycle is exactly created/WM.
 * The checks are separate and bounded so corrupt duplicate rows cannot form
 * an unbounded Cartesian product in a recovery path.
 */
export async function assertWorkingMemoryLifecycleMutable(
  store: TripleStore,
  contextGraphId: string,
  name: string,
  agentAddress: string,
  subGraphName?: string,
): Promise<void> {
  const lifecycle = assertionLifecycleUri(contextGraphId, agentAddress, name, subGraphName);
  const metaGraph = contextGraphMetaUri(contextGraphId);
  const [stateResult, layerResult] = await Promise.all([
    store.query(
      `SELECT ?state WHERE { GRAPH <${assertSafeIri(metaGraph)}> {
        <${assertSafeIri(lifecycle)}> <http://dkg.io/ontology/state> ?state
      } } LIMIT 2`,
    ),
    store.query(
      `SELECT ?layer WHERE { GRAPH <${assertSafeIri(metaGraph)}> {
        <${assertSafeIri(lifecycle)}> <http://dkg.io/ontology/memoryLayer> ?layer
      } } LIMIT 2`,
    ),
  ]);
  if (
    stateResult.type !== 'bindings' || layerResult.type !== 'bindings'
    || stateResult.bindings.length > 1 || layerResult.bindings.length > 1
  ) {
    throw Object.assign(
      new Error(`Assertion "${name}" has a corrupt Working Memory lifecycle record`),
      { code: 'KA_WM_LIFECYCLE_CORRUPT' },
    );
  }
  const state = stateResult.type === 'bindings' && stateResult.bindings.length === 1
    ? stripOptionalLiteral(stateResult.bindings[0]?.['state'])
    : undefined;
  const layer = layerResult.type === 'bindings' && layerResult.bindings.length === 1
    ? stripOptionalLiteral(layerResult.bindings[0]?.['layer'])
    : undefined;
  if (state !== 'created' || layer !== MemoryLayer.WorkingMemory) {
    throw Object.assign(
      new Error(
        `Assertion "${name}" is not an active Working Memory draft; reopen it with wm/pull-from before changing it`,
      ),
      { code: 'KA_WM_LIFECYCLE_REQUIRED' },
    );
  }
}

/**
 * The scope check refuses a name without a scope version as an old, read-only asset. A discard must also tell a
 * caller that nothing of that name exists: no record, no rows under the asset's name, and no contents. (A draft's
 * number is part of its record, so without a record only the graph with the asset's name can hold contents.)
 */
export async function explainDiscardRefusal(error: unknown, asset: {
  store: TripleStore;
  contextGraphId: string;
  name: string;
  agentAddress: string;
  subGraphName?: string;
  readPrivateDraft: () => Promise<readonly unknown[]>;
}): Promise<never> {
  if ((error as { code?: unknown } | null)?.code !== 'LEGACY_KA_READ_ONLY') throw error;
  const { store, contextGraphId, name, agentAddress, subGraphName } = asset;
  const nameUri = contextGraphAssertionUri(contextGraphId, agentAddress, name, subGraphName);
  for (const subject of [assertionLifecycleUri(contextGraphId, agentAddress, name, subGraphName), nameUri]) {
    const rows = await store.query(
      `ASK { GRAPH <${assertSafeIri(contextGraphMetaUri(contextGraphId))}> { <${assertSafeIri(subject)}> ?p ?o } }`,
    );
    if (rows.type !== 'boolean' || rows.value) throw error;
  }
  if (await assertionScopedHasQuads(store, nameUri) || (await asset.readPrivateDraft()).length > 0) throw error;
  throw Object.assign(
    new Error(`Knowledge Asset "${name}" was not found in context graph "${contextGraphId}", so there is no draft to discard`),
    { code: 'KA_NOT_FOUND' },
  );
}
