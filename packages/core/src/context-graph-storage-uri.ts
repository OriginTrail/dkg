// SPDX-License-Identifier: Apache-2.0

import {
  contextGraphDataUri, contextGraphMetaUri, contextGraphPrivateUri, contextGraphSharedMemoryMetaUri,
  contextGraphRulesUri, contextGraphCatalogUri, validateSubGraphName,
  parseContextGraphAssertionStorageUri,
  parseContextGraphContextStorageUri,
  validateContextGraphId,
} from './constants.js';
import { MemoryLayer, memoryLayerSlug } from './memory-model.js';
import { assertionScopedGraphParentUri } from './assertion-scoped-graphs.js';
import {
  AuthorCatalogCodecError,
  parseCatalogAssertionScopeV1,
} from './author-catalog-codec.js';
import { parseWorkspaceSnapshotContextGraphId } from './context-graph-snapshot-uri.js';
import {
  legacyContextGraphScopeCandidates,
  legacyContextGraphStorageScopes,
} from './legacy-context-graph-storage.js';

const CONTEXT_GRAPH_PREFIX = 'did:dkg:context-graph:';

/** Parse one exact legacy CG URI; RDF term delimiters are not part of an IRI. */
export function parseContextGraphUri(uri: string): string | undefined {
  if (!uri.startsWith(CONTEXT_GRAPH_PREFIX)) return undefined;
  const id = uri.slice(CONTEXT_GRAPH_PREFIX.length);
  return validateContextGraphId(id).valid ? id : undefined;
}

/**
 * Enumerate every legal owner interpretation of a stored CG graph URI.
 *
 * Existing IDs may contain slashes and reserved partition names. Consequently
 * a URI can simultaneously be a bare legacy root, a named subgraph, and a
 * partition of another root. Metadata presence cannot discard an interpretation.
 * Read admission must authorize every returned owner, including when authority
 * for an interpretation is unavailable. New-root validation is deliberately not
 * used: its stricter reserved-segment rule does not apply to existing data.
 * Tagged RFC-64 scopes use the catalog codec's exact canonical inverse. An
 * invalid tagged interpretation does not invalidate an independent legacy one.
 * Undefined means no legal interpretation; callers must fail closed for a
 * recognized CG URI with no owner candidates.
 */
export function contextGraphStorageOwnerCandidates(uri: string): readonly string[] | undefined {
  if (!uri.startsWith(CONTEXT_GRAPH_PREFIX)) return undefined;
  const owners = new Set<string>();
  const legacyScopes = legacyContextGraphStorageScopes(uri);
  const assertionGraphs = new Set(legacyScopes.map((scope) => `${CONTEXT_GRAPH_PREFIX}${scope}`));

  const addOwner = (id: string) => {
    if (validateContextGraphId(id).valid) owners.add(id);
  };
  const addExactScope = (scope: string) => {
    addOwner(scope);
    if (!scope.startsWith('v1/')) return;
    try {
      owners.add(parseCatalogAssertionScopeV1(scope).contextGraphId);
    } catch (error) {
      // A legal legacy root/subgraph may resemble an invalid tagged scope,
      // including percent sequences that are ordinary subgraph-name bytes.
      if (!(error instanceof AuthorCatalogCodecError)) throw error;
    }
  };
  const addScope = (scope: string) => {
    for (const candidate of legacyContextGraphScopeCandidates(scope)) addExactScope(candidate);
  };

  for (const scope of legacyScopes) addScope(scope);

  const context = parseContextGraphContextStorageUri(uri);
  if (context) addExactScope(context.contextGraphId);

  const namedGraphParent = assertionScopedGraphParentUri(uri);
  if (namedGraphParent !== undefined) assertionGraphs.add(namedGraphParent);
  // Historical assertion coordinates can also precede legacy child partitions.
  for (const graph of assertionGraphs) {
    const assertion = parseContextGraphAssertionStorageUri(graph);
    if (assertion) addScope(assertion.scope);
  }

  const snapshotOwner = parseWorkspaceSnapshotContextGraphId(uri);
  if (snapshotOwner !== undefined) owners.add(snapshotOwner);

  return owners.size === 0 ? undefined : Object.freeze([...owners]);
}

/** Classify an explicitly linked graph. Callers must separately check local
 * ownership, including independent graph roots nested within the URI. */
export function isContextGraphReadPartition(id: string, graph: string): boolean {
  const prefix = contextGraphDataUri(id) + '/';
  if (!graph.startsWith(prefix)) return false;
  const parent = assertionScopedGraphParentUri(graph);
  const base = parent ?? graph;
  const assertion = parseContextGraphAssertionStorageUri(base);
  if (assertion) {
    const sub = assertion.scope.slice(id.length + 1);
    return assertion.scope === id || (assertion.scope.startsWith(id + '/')
      && !sub.includes('/') && validateSubGraphName(sub).valid);
  }
  const path = base.slice(prefix.length).split('/');
  const named = path.length >= 2 && path.length <= 4 && validateSubGraphName(path[0]).valid;
  const partition = named ? path.slice(1) : path;
  const [layer, identity, number] = partition;
  const vm = memoryLayerSlug(MemoryLayer.VerifiableMemory);
  const swm = memoryLayerSlug(MemoryLayer.SharedWorkingMemory);
  if (parent && (layer !== memoryLayerSlug(MemoryLayer.WorkingMemory) || partition.length !== 3)) return false;
  const known = [contextGraphMetaUri(id), contextGraphPrivateUri(id), contextGraphSharedMemoryMetaUri(id),
    contextGraphRulesUri(id), contextGraphCatalogUri(id)];
  if (!known.includes(graph)) {
    if (![vm, swm, memoryLayerSlug(MemoryLayer.WorkingMemory)].includes(layer)) return false;
    if (partition.length > 3 || partition.includes('') || (layer === swm && identity === 'staging')) return false;
    // A bare bucket, a legacy one-segment graph (including its metadata), or a per-KA graph.
    if (partition.length === 3 && (named || number !== '_meta') && !/^\d+$/.test(number)) return false;
  }
  return true;
}
