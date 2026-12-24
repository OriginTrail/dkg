// SPDX-License-Identifier: Apache-2.0
import { GRAPH_KNOWLEDGE_ASSET_METADATA_PREDICATES, parseGraphKnowledgeAssetMetadataBindings } from '@origintrail-official/dkg-core';
import { XSD_STRING_DATATYPE, parseRdfLiteralTerm } from '@origintrail-official/dkg-rdf-utils';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { parseStoredGraphKnowledgeAssetMetadataEnvelope, type ConfirmedGraphKnowledgeAssetMetadataRead } from './graph-metadata-envelope.js';
import { readGraphKnowledgeAssetMetadataRows } from './graph-metadata-reader.js';
import { resolveGraphPublishAccess } from './graph-publish-envelope.js';

type StoredMetadataRow = Pick<Quad, 'predicate' | 'object' | 'graph'>;

/**
 * Read the confirmed envelope of a KA, as `readConfirmedGraphKnowledgeAssetMetadataEnvelope`
 * does, but only from metadata that queries, private access, catalog and sync all
 * accept. For a caller that will not come back to the KA; the others recognize a
 * confirmed copy whatever its context binding, publisher or access state.
 */
export async function readServableGraphKnowledgeAssetMetadataEnvelope(
  store: TripleStore,
  input: { contextGraphId: string; ual: string },
): Promise<ConfirmedGraphKnowledgeAssetMetadataRead> {
  return parseServableGraphKnowledgeAssetMetadataEnvelope(
    await readGraphKnowledgeAssetMetadataRows(store, input.contextGraphId, input.ual), input);
}

/**
 * It takes every row stored for the KA. Two parsers of the readers decide, so a
 * rule added to one of them holds here too: the strictest envelope parser, by
 * which sync checks held copies, and the parser in core that queries and private
 * access share. Catalog uses a weaker parser over the same decoder, and the sync
 * responder has checks of its own. None of them checks that policy and peers fit
 * together, so the rule that admits a publish does.
 */
export function parseServableGraphKnowledgeAssetMetadataEnvelope(
  rows: readonly StoredMetadataRow[], input: { contextGraphId: string; ual: string },
): ConfirmedGraphKnowledgeAssetMetadataRead {
  const stored = parseStoredGraphKnowledgeAssetMetadataEnvelope(rows, input);
  if (stored.state === 'absent') return stored;
  return stored.state === 'confirmed' && isServedByUal(rows, input.ual) && hasCoherentAccess(rows)
    ? stored : { state: 'invalid' };
}

function isServedByUal(rows: readonly StoredMetadataRow[], ual: string): boolean {
  try {
    return parseGraphKnowledgeAssetMetadataBindings(ual, rows
      .filter(row => GRAPH_KNOWLEDGE_ASSET_METADATA_PREDICATES.has(row.predicate))
      .map(row => ({ g: row.graph, predicate: row.predicate, value: row.object }))).kind === 'graph';
  } catch {
    return false;
  }
}

/** One known policy, and peers exactly when it is an allow list. Metadata from before policies were stored per asset has neither. */
function hasCoherentAccess(rows: readonly StoredMetadataRow[]): boolean {
  const stringsOf = (field: string) => rows
    .filter(row => row.predicate === `http://dkg.io/ontology/${field}`).map(row => rdfStringValue(row.object));
  const policies = stringsOf('accessPolicy');
  const peers = stringsOf('allowedPeer');
  if (policies.length === 0 && peers.length === 0) return true;
  if (policies.length !== 1 || !peers.every(peer => peer !== undefined)) return false;
  // Readers match a peer id as stored, so one that needs trimming names nobody.
  return resolveGraphPublishAccess(policies[0], peers)?.allowedPeers
    .every((peer, index) => peer === peers[index]) ?? false;
}

/** The value of an RDF string literal, plain or typed as one; `undefined` for any other term. */
function rdfStringValue(term: string): string | undefined {
  const literal = parseRdfLiteralTerm(term);
  return literal?.kind === 'plain' || (literal?.kind === 'typed' && literal.datatype === XSD_STRING_DATATYPE)
    ? literal.value
    : undefined;
}
