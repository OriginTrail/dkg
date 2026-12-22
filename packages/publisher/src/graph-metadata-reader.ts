import { assertSafeGraphIriForSparql } from './metadata-iri.js';
// SPDX-License-Identifier: Apache-2.0
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { parseConfirmedGraphKnowledgeAssetMetadataEnvelope, parseGraphKnowledgeAssetMetadataEnvelope,
  type ConfirmedGraphKnowledgeAssetMetadataRead, type GraphKnowledgeAssetMetadataRead,
} from './graph-metadata-envelope.js';

async function readGraphKnowledgeAssetMetadataRows(
  store: TripleStore,
  contextGraphId: string,
  ual: string,
  metaGraph = `did:dkg:context-graph:${contextGraphId}/_meta`,
): Promise<ReadonlyArray<Pick<Quad, 'predicate' | 'object'>>> {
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
  }));
}

/**
 * Read the immutable subset needed to recognize an exact, already-confirmed
 * graph-scoped Verifiable Memory assertion after its mutable workspace head has been lost.
 * Structural drift is reported separately from absence; store failures throw.
 */
export async function readConfirmedGraphKnowledgeAssetMetadataEnvelope(
  store: TripleStore,
  input: { contextGraphId: string; ual: string; targetMetaGraphUri?: string },
): Promise<ConfirmedGraphKnowledgeAssetMetadataRead> {
  const rows = await readGraphKnowledgeAssetMetadataRows(store, input.contextGraphId, input.ual, input.targetMetaGraphUri);
  return parseConfirmedGraphKnowledgeAssetMetadataEnvelope(rows, input);
}

/** Preserve valid tentative state for consumers which do not require confirmation. */
export async function readGraphKnowledgeAssetMetadataEnvelope(
  store: TripleStore,
  input: { contextGraphId: string; ual: string; targetMetaGraphUri?: string },
): Promise<GraphKnowledgeAssetMetadataRead> {
  const rows = await readGraphKnowledgeAssetMetadataRows(store, input.contextGraphId, input.ual, input.targetMetaGraphUri);
  return parseGraphKnowledgeAssetMetadataEnvelope(rows, input);
}
