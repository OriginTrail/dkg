import { assertSafeGraphIriForSparql } from './metadata-iri.js';
// SPDX-License-Identifier: Apache-2.0
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { parseConfirmedGraphKnowledgeAssetMetadataRecord, parseGraphKnowledgeAssetMetadataEnvelope,
  type GraphKnowledgeAssetMetadataRead, type StoredConfirmedGraphKnowledgeAssetMetadataRead,
} from './graph-metadata-envelope.js';

async function readGraphKnowledgeAssetMetadataRows(
  store: TripleStore,
  contextGraphId: string,
  ual: string,
): Promise<ReadonlyArray<Pick<Quad, 'predicate' | 'object' | 'graph'>>> {
  const metaGraph = `did:dkg:context-graph:${contextGraphId}/_meta`;
  assertSafeGraphIriForSparql(metaGraph);
  assertSafeGraphIriForSparql(ual);
  const result = await store.query(
    `SELECT ?predicate ?object WHERE {
      GRAPH <${metaGraph}> { <${ual}> ?predicate ?object }
    }`,
    { source: 'publisher.graphMetadata.read' },
  );
  if (result.type !== 'bindings') {
    throw new Error('Graph-scoped metadata SELECT expected a bindings result');
  }
  if (result.bindings.some((row) =>
    row['predicate'] === undefined || row['object'] === undefined)) {
    throw new Error('Graph-scoped metadata SELECT returned an incomplete binding');
  }
  return result.bindings.map((row) => ({
    predicate: row['predicate']!,
    object: row['object']!,
    graph: metaGraph,
  }));
}

/**
 * Read the immutable subset needed to recognize an exact, already-confirmed
 * graph-scoped Verifiable Memory assertion after its mutable workspace head has been lost.
 * Structural drift is reported separately from absence; store failures throw.
 */
export async function readConfirmedGraphKnowledgeAssetMetadataEnvelope(
  store: TripleStore,
  input: { contextGraphId: string; ual: string },
): Promise<StoredConfirmedGraphKnowledgeAssetMetadataRead> {
  const rows = await readGraphKnowledgeAssetMetadataRows(store, input.contextGraphId, input.ual);
  return parseConfirmedGraphKnowledgeAssetMetadataRecord(rows, input);
}

/** Preserve valid tentative state for consumers which do not require confirmation. */
export async function readGraphKnowledgeAssetMetadataEnvelope(
  store: TripleStore,
  input: { contextGraphId: string; ual: string },
): Promise<GraphKnowledgeAssetMetadataRead> {
  const rows = await readGraphKnowledgeAssetMetadataRows(store, input.contextGraphId, input.ual);
  return parseGraphKnowledgeAssetMetadataEnvelope(rows, input);
}
