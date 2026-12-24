// SPDX-License-Identifier: Apache-2.0

/**
 * Removes expired shared-memory operations from one shared-memory meta graph
 * and the data graphs it describes.
 *
 * The store is asked where the data is before anything is deleted: a store
 * commits every delete, even one that matches nothing, so trying each root in
 * every graph of a large Context Graph keeps it busy without removing anything.
 */

import { GRAPH_KA_CONTENT_SCOPE_VERSION, WORKSPACE_OWNER_PREDICATE, isSafeIri, sparqlIri } from '@origintrail-official/dkg-core';
import { deleteByPatternWithoutCount, tryUpdateWithTouchedGraphs, type TripleStore } from '@origintrail-official/dkg-storage';
import { STORAGE_ACK_LEDGER_GRAPH, deletePublishedRootData, swmKaWriteLockKey, withKeyedLocks } from '@origintrail-official/dkg-publisher';
import { stripLiteral } from './dkg-agent-utils.js';
import { sharedMemoryOwnershipKeyFromGraph } from './sync/shared-memory-graphs.js';

const DKG = 'http://dkg.io/ontology/';
const XSD_DATE_TIME = 'http://www.w3.org/2001/XMLSchema#dateTime';
/** Most operations one cleanup run removes; the next run goes on with the rest. */
export const SWM_CLEANUP_RUN_LIMIT = 1_000;
/** Operations whose metadata is read, and at the end deleted, together. */
const OPERATIONS_PER_STEP = 50;
/** Roots named in one request. */
const ROOTS_PER_REQUEST = 64;

export interface SwmExpiryScope {
  readonly store: TripleStore;
  readonly writeLocks: Map<string, Promise<void>>;
  readonly ownedEntities: ReadonlyMap<string, { delete(root: string): boolean }>;
  readonly contextGraphId: string;
  readonly subGraphName?: string;
  /** `…/_shared_memory_meta` of the Context Graph or of one sub-graph. */
  readonly metaGraph: string;
  /** Operations published before this instant (ISO 8601) have expired. */
  readonly cutoff: string;
  /** The filters that keep StorageACK copies this core still owes. */
  readonly storageAckNotRetained: (binding: string, opVar: string, tsVar: string, suffix: string) => string;
}

interface ExpiredOperation {
  readonly subject: string;
  readonly roots: string[];
  scopeVersion?: number;
  kaUal?: string;
  snapshotGraph?: string;
}

function* slices<T>(values: readonly T[], size: number): Generator<T[]> {
  for (let at = 0; at < values.length; at += size) yield values.slice(at, at + size);
}

const iris = (values: readonly string[]): string => values.map(sparqlIri).join(' ');

/** Remove `operations` with their data, a few at a time; `onRemoved` hears of every step that is complete. */
export async function removeExpiredSwmOperations(
  scope: SwmExpiryScope,
  operations: readonly string[],
  onRemoved: (count: number) => void,
): Promise<void> {
  for (const subjects of slices(operations, OPERATIONS_PER_STEP)) {
    const expired = await readOperations(scope, subjects.filter(isSafeIri));
    // An entity that cannot be written as an IRI cannot be a subject in the store.
    const roots = [...new Set(expired.flatMap(operation => operation.roots))].filter(isSafeIri);
    for (const part of slices(roots, ROOTS_PER_REQUEST)) await deleteRoots(scope, part);
    for (const operation of expired) {
      if (operation.scopeVersion === GRAPH_KA_CONTENT_SCOPE_VERSION) await deleteGraphScopedCopy(scope, operation);
    }
    // Last: until its metadata is gone, a run that was cut short finds the operation again.
    await deleteOperationMetadata(scope, expired.map(operation => operation.subject));
    const owned = scope.ownedEntities.get(sharedMemoryOwnershipKeyFromGraph(scope.contextGraphId, dataGraphOf(scope)) ?? '');
    for (const operation of expired) for (const root of operation.roots) owned?.delete(root);
    onRemoved(subjects.length);
  }
}

/** `…/_shared_memory_meta` describes `…/_shared_memory` and the per-asset graphs below it. */
const dataGraphOf = (scope: SwmExpiryScope): string => scope.metaGraph.slice(0, -'_meta'.length);

async function readOperations(scope: SwmExpiryScope, subjects: readonly string[]): Promise<ExpiredOperation[]> {
  const operations = new Map(subjects.map((subject): [string, ExpiredOperation] => [subject, { subject, roots: [] }]));
  if (operations.size === 0) return [];
  // sparql-scan-allow: R4 -- exact meta graph; at most 50 operations and four predicates are bound by VALUES
  const result = await scope.store.query(
    `SELECT ?op ?p ?o WHERE {
      VALUES ?op { ${iris(subjects)} }
      VALUES ?p { <${DKG}rootEntity> <${DKG}contentScopeVersion> <${DKG}kaUal> <${DKG}publicSnapshotGraph> }
      GRAPH <${scope.metaGraph}> { ?op ?p ?o }
    }`,
    { source: 'agent.swmCleanup.graphScopedMetadata' },
  );
  for (const { op, p, o } of result.type === 'bindings' ? result.bindings : []) {
    const operation = operations.get(op ?? '');
    if (!operation || !o) continue;
    if (p === `${DKG}rootEntity`) operation.roots.push(o);
    else if (p === `${DKG}contentScopeVersion`) operation.scopeVersion ??= Number(stripLiteral(o));
    else if (p === `${DKG}kaUal`) operation.kaUal ??= o;
    else if (p === `${DKG}publicSnapshotGraph`) operation.snapshotGraph ??= o;
  }
  return [...operations.values()];
}

/**
 * Delete the roots, and the skolemized children below them, from the graphs of
 * this shared memory that hold them. Children are found through their root: one
 * whose root is no longer in the graph stays.
 */
async function deleteRoots(scope: SwmExpiryScope, roots: readonly string[]): Promise<void> {
  const { store, metaGraph } = scope;
  const dataGraph = dataGraphOf(scope);
  // sparql-scan-allow: R2 -- ?re is VALUES-bound to at most 64 roots, so the store looks up only these subjects
  const found = await store.query(
    `SELECT DISTINCT ?re ?g WHERE { VALUES ?re { ${iris(roots)} } GRAPH ?g { ?re ?p ?o } }`,
    { source: 'agent.swmCleanup.rootGraphs' },
  );
  const rootsByGraph = new Map<string, string[]>();
  for (const { re, g } of found.type === 'bindings' ? found.bindings : []) {
    if (!re || !g || !isSafeIri(g) || !(g === dataGraph || g.startsWith(`${dataGraph}/`))) continue;
    const held = rootsByGraph.get(g);
    if (held) held.push(re);
    else rootsByGraph.set(g, [re]);
  }
  if (rootsByGraph.size > 0) {
    // The current copy of a graph-scoped share may name the same root. It is
    // that share's data, and goes as a whole when the share itself expires.
    const current = await store.query(
      `SELECT DISTINCT ?g WHERE {
        VALUES ?g { ${iris([...rootsByGraph.keys()])} }
        GRAPH <${metaGraph}> { ?head <${DKG}assertionGraph> ?g ; <${DKG}shareOperationId> ?opId }
      }`,
      { source: 'agent.swmCleanup.currentCopies' },
    );
    for (const { g } of current.type === 'bindings' ? current.bindings : []) rootsByGraph.delete(g ?? '');
  }
  for (const [graph, held] of rootsByGraph) {
    await deletePublishedRootData(store, [graph], held, 'agent.swmCleanup.rootData');
  }
  await deleteSubjects(store, metaGraph, roots, WORKSPACE_OWNER_PREDICATE);
}

/**
 * Discard what a graph-scoped (V2) operation keeps outside its own metadata:
 * its public snapshot graph always, the per-asset data graph and the head
 * subject only while the head still points at THIS operation. When a newer
 * operation owns the head they carry live data, and a head whose operation is
 * gone reads as CORRUPT in resolveKnowledgeAssetWorkspaceHead.
 */
async function deleteGraphScopedCopy(scope: SwmExpiryScope, operation: ExpiredOperation): Promise<void> {
  const { store, metaGraph, cutoff } = scope;
  const { subject, kaUal, snapshotGraph } = operation;
  const headSubject = kaUal ? `${kaUal}#dkg-swm-head` : '';
  if (kaUal && isSafeIri(headSubject)) {
    // Checked and torn down under the per-KA write lock, so an ACK or share
    // that repoints the head in between is never deleted with the operation.
    await withKeyedLocks(scope.writeLocks, [swmKaWriteLockKey(scope.contextGraphId, scope.subGraphName, kaUal)], async () => {
      // Both dkg:shareOperationId literals are written by the same serializer.
      // The timestamp is checked again: the same operation can be stored anew
      // while this run is on its way. A head shared with a retained StorageACK
      // copy stays.
      const owned = await store.query(
        `SELECT ?assertionGraph WHERE {
          GRAPH <${metaGraph}> {
            <${subject}> <${DKG}shareOperationId> ?opId ; <${DKG}publishedAt> ?opTs .
            <${headSubject}> <${DKG}shareOperationId> ?opId .
            OPTIONAL { <${headSubject}> <${DKG}assertionGraph> ?assertionGraph }
            FILTER(?opTs < "${cutoff}"^^<${XSD_DATE_TIME}>)
          }
          ${scope.storageAckNotRetained(`GRAPH <${metaGraph}> {
              <${headSubject}> <${DKG}shareOperationId> ?aliasOpId .
              ?aliasOp <${DKG}shareOperationId> ?aliasOpId ; <${DKG}publishedAt> ?aliasTs .
              FILTER(?aliasOp != <${subject}>)
            }`, '?aliasOp', '?aliasTs', 'Alias')}
        } LIMIT 1`,
        { source: 'agent.swmCleanup.currentHeadOwner' },
      );
      if (owned.type !== 'bindings' || owned.bindings.length === 0) return;
      const assertionGraph = owned.bindings[0]?.['assertionGraph'];
      if (assertionGraph && isSafeIri(assertionGraph)) await store.dropGraph(assertionGraph);
      await deleteByPatternWithoutCount(store, { graph: metaGraph, subject: headSubject });
    });
  }
  if (snapshotGraph && isSafeIri(snapshotGraph)) await store.dropGraph(snapshotGraph);
}

/** The operations' own rows, then this core's signed-ACK records of them. */
async function deleteOperationMetadata(scope: SwmExpiryScope, subjects: readonly string[]): Promise<void> {
  const { store, metaGraph, cutoff } = scope;
  // An operation stored anew since it was selected keeps its rows and its record.
  await deleteSubjects(store, metaGraph, subjects, undefined,
    `GRAPH <${metaGraph}> { ?s <${DKG}publishedAt> ?ts } FILTER(?ts < "${cutoff}"^^<${XSD_DATE_TIME}>)`);
  await deleteSubjects(store, STORAGE_ACK_LEDGER_GRAPH, subjects, undefined,
    `FILTER NOT EXISTS { GRAPH <${metaGraph}> { ?s <${DKG}publishedAt> ?ts } }`);
}

/** Delete the rows of whole subjects, or of one predicate, in one request; one by one on a store without updates. */
async function deleteSubjects(
  store: TripleStore, graph: string, subjects: readonly string[], predicate?: string, condition = '',
): Promise<void> {
  if (subjects.length === 0) return;
  const rows = `GRAPH <${graph}> { ?s ${predicate ? `<${predicate}>` : '?p'} ?o }`;
  const updated = await tryUpdateWithTouchedGraphs(
    store,
    `DELETE { ${rows} } WHERE { VALUES ?s { ${iris(subjects)} } ${rows} ${condition} }`,
    [graph],
    { source: 'agent.swmCleanup.metadata', writtenGraphs: [graph] },
  );
  if (updated) return;
  for (const subject of subjects) await deleteByPatternWithoutCount(store, { graph, subject, ...(predicate ? { predicate } : {}) });
}
