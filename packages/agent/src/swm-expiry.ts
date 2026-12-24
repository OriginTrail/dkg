// SPDX-License-Identifier: Apache-2.0

/**
 * Removes expired shared-memory operations from one shared-memory meta graph
 * and the data graphs it describes.
 *
 * The store is asked where the data is before anything is deleted: a store
 * commits every delete, even one that matches nothing, so trying each root in
 * every graph of a large Context Graph keeps it busy without removing anything.
 *
 * A share from before shares had a record of their own (`#dkg-swm-head`) names
 * its entities only, and nothing on this node tells whether its asset was
 * published. It may be all this node has of a published asset, so it goes only
 * when the published copy is here and holds every row of it.
 */

import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, Logger, MemoryLayer, WORKSPACE_OWNER_PREDICATE, contextGraphLayerUriCandidates, createOperationContext,
  isSafeIri, sparqlIri,
} from '@origintrail-official/dkg-core';
import { deleteByPatternWithoutCount, tryUpdateWithTouchedGraphs, type TripleStore } from '@origintrail-official/dkg-storage';
import {
  STORAGE_ACK_LEDGER_GRAPH, STORAGE_ACK_LEDGER_PREDICATES, deletePublishedRootData, swmKaWriteLockKey, withKeyedLocks, xsdDateTimeLiteral,
} from '@origintrail-official/dkg-publisher';
import { stripLiteral } from './dkg-agent-utils.js';
import { SWM_EXPIRY_KEPT_AT } from './storage-ack-retention.js';
import { sharedMemoryOwnershipKeyFromGraph } from './sync/shared-memory-graphs.js';

const DKG = 'http://dkg.io/ontology/';
const XSD_DATE_TIME = 'http://www.w3.org/2001/XMLSchema#dateTime';
/** Most operations one cleanup run removes; the next run goes on with the rest. */
export const SWM_CLEANUP_RUN_LIMIT = 1_000;
/** Operations whose metadata is read, and at the end deleted, together. */
const OPERATIONS_PER_STEP = 50;
/** Roots named in one request. */
const ROOTS_PER_REQUEST = 64;
/** `…/_shared_memory/<author>/<number>`: the shared-memory rows of one asset. */
const ASSET_GRAPH = /\/(0x[0-9a-fA-F]{40})\/(\d+)$/;

const log = new Logger('SwmExpiry');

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

/**
 * Remove `operations` with their data, a few at a time; `onRemoved` hears of
 * every step that is complete. Those that stay are marked and not counted.
 */
export async function removeExpiredSwmOperations(
  scope: SwmExpiryScope,
  operations: readonly string[],
  onRemoved: (count: number) => void,
): Promise<void> {
  let kept = 0;
  for (const subjects of slices(operations, OPERATIONS_PER_STEP)) {
    const expired = await readOperations(scope, subjects.filter(isSafeIri));
    // An entity that cannot be written as an IRI cannot be a subject in the store.
    const roots = [...new Set(expired.flatMap(operation => operation.roots))].filter(isSafeIri);
    const keptRoots = new Set<string>();
    for (const part of slices(roots, ROOTS_PER_REQUEST)) {
      for (const root of await deleteRoots(scope, part)) keptRoots.add(root);
    }
    const stays = new Set(expired.filter(operation => operation.roots.some(root => keptRoots.has(root))));
    const goes = expired.filter(operation => !stays.has(operation));
    for (const operation of goes) {
      if (operation.scopeVersion === GRAPH_KA_CONTENT_SCOPE_VERSION) await deleteGraphScopedCopy(scope, operation);
    }
    await markKept(scope, [...stays].map(operation => operation.subject));
    // Last: until its metadata is gone, a run that was cut short finds the operation again.
    await deleteOperationMetadata(scope, goes.map(operation => operation.subject));
    const owned = scope.ownedEntities.get(sharedMemoryOwnershipKeyFromGraph(scope.contextGraphId, dataGraphOf(scope)) ?? '');
    for (const root of goes.flatMap(operation => operation.roots)) if (!keptRoots.has(root)) owned?.delete(root);
    kept += stays.size;
    onRemoved(subjects.length - stays.size);
  }
  if (kept > 0) {
    log.info(
      createOperationContext('share'),
      `SWM cleanup for "${scope.contextGraphId}": kept ${kept} expired operation(s), as this node holds no complete published copy of their assets`,
    );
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
 * whose root is no longer in the graph stays. Returns the roots with rows in a
 * graph that was left alone (see `graphsOnlyHere`).
 */
async function deleteRoots(scope: SwmExpiryScope, roots: readonly string[]): Promise<ReadonlySet<string>> {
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
  const kept = new Set<string>();
  const onlyHere = await graphsOnlyHere(scope, [...rootsByGraph.keys()]);
  for (const [graph, held] of rootsByGraph) {
    if (!onlyHere.has(graph)) {
      await deletePublishedRootData(store, [graph], held, 'agent.swmCleanup.rootData');
    } else {
      for (const root of held) kept.add(root);
    }
  }
  await deleteSubjects(store, metaGraph, roots.filter(root => !kept.has(root)), WORKSPACE_OWNER_PREDICATE);
  return kept;
}

/**
 * Those of `graphs` that belong to one asset and hold a row this node's
 * published copy of the asset lacks, or that have no published copy here. The
 * shared graph is never among them: no asset has it to itself.
 */
async function graphsOnlyHere(scope: SwmExpiryScope, graphs: readonly string[]): Promise<ReadonlySet<string>> {
  const { store, contextGraphId, subGraphName } = scope;
  const copiesByGraph = new Map<string, string[]>();
  for (const graph of graphs) {
    const [, author, number] = ASSET_GRAPH.exec(graph) ?? [];
    if (!author || !number) continue;
    copiesByGraph.set(graph, [subGraphName, undefined].flatMap(name =>
      contextGraphLayerUriCandidates(contextGraphId, MemoryLayer.VerifiableMemory, author, number, name)));
  }
  if (copiesByGraph.size === 0) return new Set();
  const found = await store.query(
    // sparql-scan-allow: R2 -- an existence probe per graph that VALUES names, two or four for each asset
    `SELECT ?g WHERE { VALUES ?g { ${iris([...new Set([...copiesByGraph.values()].flat())])} } FILTER EXISTS { GRAPH ?g { ?s ?p ?o } } }`,
    { source: 'agent.swmCleanup.publishedCopies' },
  );
  const published = new Set((found.type === 'bindings' ? found.bindings : []).map(({ g }) => g));
  const onlyHere = new Set(copiesByGraph.keys());
  for (const [graph, copies] of copiesByGraph) {
    for (const copy of copies) {
      if (!published.has(copy) || !onlyHere.has(graph)) continue;
      const missing = await store.query(
        `ASK { GRAPH <${graph}> { ?s ?p ?o } FILTER NOT EXISTS { GRAPH <${copy}> { ?s ?p ?o } } }`,
        { source: 'agent.swmCleanup.missingInPublishedCopy' },
      );
      if (missing.type === 'boolean' && !missing.value) onlyHere.delete(graph);
    }
  }
  return onlyHere;
}

/** Record in the node-local ledger that these operations stay, so that the next run does not list them again. */
async function markKept({ store, metaGraph }: SwmExpiryScope, subjects: readonly string[]): Promise<void> {
  if (subjects.length === 0) return;
  const keptAt = xsdDateTimeLiteral(new Date());
  await store.insert(subjects.flatMap(subject => [
    { graph: STORAGE_ACK_LEDGER_GRAPH, subject, predicate: SWM_EXPIRY_KEPT_AT, object: keptAt },
    // With this row the ledger drops the mark once the operation itself is gone.
    { graph: STORAGE_ACK_LEDGER_GRAPH, subject, predicate: STORAGE_ACK_LEDGER_PREDICATES.metaGraph, object: metaGraph },
  ]), { source: 'agent.swmCleanup.keep' });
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
