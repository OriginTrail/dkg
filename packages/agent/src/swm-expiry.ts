// SPDX-License-Identifier: Apache-2.0

/**
 * Removes expired shared-memory operations from one shared-memory meta graph
 * and the data graphs it describes.
 *
 * The store is asked where the data is before anything is deleted: a store
 * commits every delete, even one that matches nothing, so trying each root in
 * every graph of a large Context Graph keeps it busy without removing anything.
 *
 * A share made with 10.0.6 or earlier has no record of its own
 * (`#dkg-swm-head`): its operation names entities only, and nothing here tells
 * whether its asset was published. It may be all this node has of a published
 * asset, so what it put into the graph of one asset stays, with the operation.
 */

import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, Logger, WORKSPACE_OWNER_PREDICATE, createOperationContext, isSafeIri, sparqlIri, sparqlString,
} from '@origintrail-official/dkg-core';
import { deleteByPatternWithoutCount, tryUpdateWithTouchedGraphs, type QueryResult, type TripleStore } from '@origintrail-official/dkg-storage';
import {
  STORAGE_ACK_LEDGER_GRAPH, STORAGE_ACK_LEDGER_PREDICATES, deletePublishedRootData, readUnfinishedPublishShares, swmKaWriteLockKey,
  unfinishedPublishPattern, withKeyedLocks, xsdDateTimeLiteral,
} from '@origintrail-official/dkg-publisher';
import { stripLiteral } from './dkg-agent-utils.js';
import { unsettledTransactionPattern } from './open-publish-retention.js';
import type { RunningPublishes } from './running-publishes.js';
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
/** Graphs named in one request: a common entity can be in any number of shares. */
const GRAPHS_PER_REQUEST = 256;
/** `…/_shared_memory/<author>/<number>`: the shared-memory rows of one asset. */
const ASSET_GRAPH = /\/0x[0-9a-fA-F]{40}\/\d+$/;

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
  /** The assets that this node publishes at this moment. */
  readonly running: RunningPublishes<unknown>;
}

interface ExpiredOperation {
  readonly subject: string;
  readonly roots: string[];
  scopeVersion?: number;
  kaUal?: string;
  readonly shareOperationIds: string[];
  snapshotGraph?: string;
}

function* slices<T>(values: readonly T[], size: number): Generator<T[]> {
  for (let at = 0; at < values.length; at += size) yield values.slice(at, at + size);
}

/** The rows of an answer. One of another kind says nothing about what is stored, and nothing is removed on it. */
function rowsOf(answer: QueryResult): Array<Record<string, string>> {
  if (answer.type !== 'bindings') throw new Error('The store gave no rows for a question about expired shares');
  return answer.bindings;
}

const iris = (values: readonly string[]): string => values.map(sparqlIri).join(' ');

/**
 * Remove `operations` with their data, a few at a time; `onRemoved` hears of
 * every step that is complete. Those that stay are not counted. The ones that
 * came into use since they were listed are returned, the others are marked.
 */
export async function removeExpiredSwmOperations(
  scope: SwmExpiryScope,
  operations: readonly string[],
  onRemoved: (count: number) => void,
): Promise<string[]> {
  const { store, metaGraph } = scope;
  const dataGraph = dataGraphOf(scope);
  const inUse: string[] = [];
  let kept = 0;
  for (const subjects of slices(operations, OPERATIONS_PER_STEP)) {
    const expired = await readOperations(scope, subjects.filter(isSafeIri));
    const unread = subjects.filter(subject => isSafeIri(subject) && !expired.some(operation => operation.subject === subject));
    // An entity that cannot be written as an IRI cannot be a subject in the store.
    const rootsOf = (part: readonly ExpiredOperation[]) => [...new Set(part.flatMap(operation => operation.roots))].filter(isSafeIri);
    const { inSharedGraph, inAssetGraph } = await findRoots(scope, rootsOf(expired));
    const stays = expired.filter(operation => operation.roots.some(root => inAssetGraph.has(root)));
    const free = expired.filter(operation => !stays.includes(operation));
    const goes: ExpiredOperation[] = [];
    const used: string[] = [...unread];
    // First: only here is it certain that a share can go. One of an asset is asked for under the lock of that asset.
    for (const operation of free.filter(lockedAsset)) {
      if (await deleteGraphScopedCopy(scope, operation, goes)) goes.push(operation);
      else used.push(operation.subject);
    }
    // The others have no lock, and are asked for together.
    const others = free.filter(operation => !lockedAsset(operation));
    const needed = new Set(await readUnfinishedPublishShares(
      store, 'agent.openPublishes.otherShares', others.flatMap(operation => operation.shareOperationIds)));
    for (const operation of others) {
      if (!operation.shareOperationIds.some(id => needed.has(id)) && await deleteGraphScopedCopy(scope, operation, goes)) goes.push(operation);
      else used.push(operation.subject);
    }
    // An entity goes with the last operation that names it: one that stays, now
    // or since an earlier run, and one that has not expired keep all they name.
    const named = await namedByOthers(scope, rootsOf(goes), goes.map(operation => operation.subject));
    const gone = rootsOf(goes).filter(root => !named.has(root));
    // The roots go with the skolemized children below them. A child is found
    // through its root: one whose root is no longer in the graph stays.
    await deletePublishedRootData(store, [dataGraph], gone.filter(root => inSharedGraph.has(root)), 'agent.swmCleanup.rootData');
    for (const part of slices(gone, ROOTS_PER_REQUEST)) await deleteSubjects(store, metaGraph, part, WORKSPACE_OWNER_PREDICATE);
    await markKept(scope, stays.map(operation => operation.subject));
    // Last: until its metadata is gone, a run that was cut short finds the operation again.
    await deleteOperationMetadata(scope, goes);
    const owned = scope.ownedEntities.get(sharedMemoryOwnershipKeyFromGraph(scope.contextGraphId, dataGraph) ?? '');
    for (const root of gone) owned?.delete(root);
    kept += stays.length;
    inUse.push(...used);
    onRemoved(subjects.length - stays.length - used.length);
  }
  if (kept > 0) {
    log.info(
      createOperationContext('share'),
      `SWM cleanup for "${scope.contextGraphId}": kept ${kept} expired operation(s) from before 10.0.7, as nothing here tells whether their assets were published`,
    );
  }
  return inUse;
}

/** The asset whose write lock covers this operation. */
const lockedAsset = ({ scopeVersion, kaUal }: ExpiredOperation): string | undefined =>
  scopeVersion === GRAPH_KA_CONTENT_SCOPE_VERSION && kaUal && isSafeIri(`${kaUal}#dkg-swm-head`) ? kaUal : undefined;

/** `…/_shared_memory_meta` describes `…/_shared_memory` and the per-asset graphs below it. */
const dataGraphOf = (scope: SwmExpiryScope): string => scope.metaGraph.slice(0, -'_meta'.length);

/** What each operation is and holds. One without any row is not in the answer: it stays, as nothing says what belongs to it. */
async function readOperations(scope: SwmExpiryScope, subjects: readonly string[]): Promise<ExpiredOperation[]> {
  if (subjects.length === 0) return [];
  const operations = new Map<string, ExpiredOperation>();
  // The predicates are a FILTER: with a VALUES of their own, which shares no variable
  // with the first, Oxigraph goes through the whole graph.
  // sparql-scan-allow: R4 -- exact meta graph; at most 50 operations are bound by VALUES, so only their rows are read
  const result = await scope.store.query(
    `SELECT ?op ?p ?o WHERE {
      VALUES ?op { ${iris(subjects)} }
      GRAPH <${scope.metaGraph}> { ?op ?p ?o }
      FILTER(?p IN (<${DKG}rootEntity>, <${DKG}contentScopeVersion>, <${DKG}kaUal>, <${DKG}shareOperationId>, <${DKG}publicSnapshotGraph>, <${DKG}publishedAt>))
    }`,
    { source: 'agent.swmCleanup.graphScopedMetadata' },
  );
  for (const { op, p, o } of rowsOf(result)) {
    if (!op || !o) continue;
    const operation = operations.get(op) ?? { subject: op, roots: [], shareOperationIds: [] };
    operations.set(op, operation);
    if (p === `${DKG}rootEntity`) operation.roots.push(o);
    else if (p === `${DKG}contentScopeVersion`) operation.scopeVersion ??= Number(stripLiteral(o));
    else if (p === `${DKG}kaUal`) operation.kaUal ??= o;
    else if (p === `${DKG}shareOperationId`) operation.shareOperationIds.push(stripLiteral(o));
    else if (p === `${DKG}publicSnapshotGraph`) operation.snapshotGraph ??= o;
  }
  return [...operations.values()];
}

/**
 * Where the roots are: in the shared graph, or in the graph of one asset, put
 * there by a share that has no record of its own. The current copy of a
 * graph-scoped share may name the same root. It is that share's data, goes as
 * a whole when the share itself expires, and does not count here.
 */
async function findRoots(scope: SwmExpiryScope, roots: readonly string[]): Promise<{
  readonly inSharedGraph: ReadonlySet<string>;
  readonly inAssetGraph: ReadonlySet<string>;
}> {
  const { store, metaGraph } = scope;
  const dataGraph = dataGraphOf(scope);
  const inSharedGraph = new Set<string>();
  const rootsByGraph = new Map<string, string[]>();
  for (const part of slices(roots, ROOTS_PER_REQUEST)) {
    // sparql-scan-allow: R2 -- ?re is VALUES-bound to at most 64 roots, so the store looks up only these subjects
    const found = await store.query(
      `SELECT DISTINCT ?re ?g WHERE { VALUES ?re { ${iris(part)} } GRAPH ?g { ?re ?p ?o } }`,
      { source: 'agent.swmCleanup.rootGraphs' },
    );
    for (const { re, g } of rowsOf(found)) {
      if (!re || !g || !isSafeIri(g)) continue;
      if (g === dataGraph) inSharedGraph.add(re);
      if (!g.startsWith(`${dataGraph}/`) || !ASSET_GRAPH.test(g)) continue;
      const held = rootsByGraph.get(g);
      if (held) held.push(re);
      else rootsByGraph.set(g, [re]);
    }
  }
  for (const graphs of slices([...rootsByGraph.keys()], GRAPHS_PER_REQUEST)) {
    const current = await store.query(
      `SELECT DISTINCT ?g WHERE {
        VALUES ?g { ${iris(graphs)} }
        GRAPH <${metaGraph}> { ?head <${DKG}assertionGraph> ?g ; <${DKG}shareOperationId> ?opId }
      }`,
      { source: 'agent.swmCleanup.currentCopies' },
    );
    for (const { g } of rowsOf(current)) rootsByGraph.delete(g ?? '');
  }
  return { inSharedGraph, inAssetGraph: new Set([...rootsByGraph.values()].flat()) };
}

/** Those of `roots` that an operation other than `operations` names as well. */
async function namedByOthers(
  { store, metaGraph }: SwmExpiryScope, roots: readonly string[], operations: readonly string[],
): Promise<ReadonlySet<string>> {
  const named = new Set<string>();
  for (const part of slices(roots, ROOTS_PER_REQUEST)) {
    const found = await store.query(
      `SELECT ?re WHERE {
        VALUES ?re { ${iris(part)} }
        FILTER EXISTS { GRAPH <${metaGraph}> { ?op <${DKG}rootEntity> ?re } FILTER(?op NOT IN (${operations.map(sparqlIri).join(', ')})) }
      }`,
      { source: 'agent.swmCleanup.otherOperations' },
    );
    for (const { re } of rowsOf(found)) if (re) named.add(re);
  }
  return named;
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
 * subject only while the head still points at THIS operation and no other
 * operation needs them. When a newer operation owns the head they carry live
 * data, and a head whose operation is gone reads as CORRUPT in
 * resolveKnowledgeAssetWorkspaceHead.
 *
 * Returns false, and leaves all of it, when the operation stays: it was stored
 * anew, or something needs it by now. Those of `going` have had their turn, and
 * their rows are deleted at the end of the step: none of them gets the copy.
 */
async function deleteGraphScopedCopy(scope: SwmExpiryScope, operation: ExpiredOperation, going: readonly ExpiredOperation[]): Promise<boolean> {
  const { store, metaGraph, cutoff } = scope;
  const { subject, scopeVersion, shareOperationIds, snapshotGraph } = operation;
  if (scopeVersion !== GRAPH_KA_CONTENT_SCOPE_VERSION) return true;
  const dropSnapshot = async () => { if (snapshotGraph && isSafeIri(snapshotGraph)) await store.dropGraph(snapshotGraph); };
  const kaUal = lockedAsset(operation);
  if (kaUal) {
    const headSubject = `${kaUal}#dkg-swm-head`;
    // Checked and torn down under the per-KA write lock, so an ACK or share
    // that repoints the head in between is never deleted with the operation.
    return withKeyedLocks(scope.writeLocks, [swmKaWriteLockKey(scope.contextGraphId, scope.subGraphName, kaUal)], () => scope.running.watch(kaUal, async (hasRun) => {
      // Both dkg:shareOperationId literals are written by the same serializer.
      // The timestamp is checked again: the same operation can be stored anew
      // while this run is on its way. So is what keeps an expired operation. An
      // open publish is an OPTIONAL: beside a UNION, Blazegraph takes a copy that
      // was published for one that is still owed.
      const found = await store.query(
        `SELECT ?opTs ?opId ?assertionGraph ?unsettled ?shareInUse WHERE {
          GRAPH <${metaGraph}> {
            <${subject}> <${DKG}publishedAt> ?opTs .
            OPTIONAL {
              <${subject}> <${DKG}shareOperationId> ?opId .
              <${headSubject}> <${DKG}shareOperationId> ?opId .
              OPTIONAL { <${headSubject}> <${DKG}assertionGraph> ?assertionGraph }
            }
            FILTER(?opTs < "${cutoff}"^^<${XSD_DATE_TIME}>)
          }
          ${scope.storageAckNotRetained('', `<${subject}>`, '?opTs', 'Owned')}
          OPTIONAL ${unsettledTransactionPattern(kaUal)}
          ${shareOperationIds.length > 0 ? `OPTIONAL { ${unfinishedPublishPattern(shareOperationIds)} }` : ''}
        }`,
        { source: 'agent.swmCleanup.currentHeadOwner' },
      );
      const rows = rowsOf(found);
      if (rows.length === 0 || rows.some(row => row['unsettled'] || row['shareInUse'])) return false;
      const { opId, assertionGraph } = rows.find(row => row['opId']) ?? {};
      const heir = opId ? await operationThatNeedsTheCopy(scope, { subject, kaUal, headSubject }, going.map(operation => operation.subject)) : undefined;
      // Last, with no wait in between: a publish that starts from here on finds no share. One that has ended
      // since the question may have sent a transaction that the answer does not have.
      // A publish that is only queued since the answer is not seen: it fails, as its share has expired.
      if (hasRun()) return false;
      if (heir !== undefined) await passHeadOn(scope, headSubject, opId!, heir);
      else if (opId) {
        if (assertionGraph && isSafeIri(assertionGraph)) await store.dropGraph(assertionGraph);
        await deleteByPatternWithoutCount(store, { graph: metaGraph, subject: headSubject });
      }
      // Under the lock as well: the same share can be stored anew as soon as it is free.
      await dropSnapshot();
      return true;
    }));
  }
  await dropSnapshot();
  return true;
}

/** An operation that a copy stays for, by its share operation id; `onHead` when the copy's head names it already. */
interface HeadHeir { readonly id: string; readonly onHead: boolean }

/**
 * The operation beside `subject` that needs the same copy, by its share
 * operation id: one that has not expired, a StorageACK copy this core still
 * owes, or one that a queued publish needs. The head names it as well, or it
 * has the version and the content of `subject`: an update of a shared version,
 * and this node's own confirmation of its share, are stored beside a head that
 * goes on naming the share. One that the head names comes first, then the newest.
 *
 * The operations are asked for by themselves first, and there are none as a
 * rule: Oxigraph goes through the operations of the whole graph when it has to
 * join them inside a `NOT EXISTS`.
 */
async function operationThatNeedsTheCopy(
  scope: SwmExpiryScope, { subject, kaUal, headSubject }: { subject: string; kaUal: string; headSubject: string }, going: readonly string[],
): Promise<HeadHeir | undefined> {
  const others = async (source: string, condition = '') => {
    const found = await scope.store.query(
      `SELECT DISTINCT ?aliasOp ?aliasOpId ?aliasTs ?onHead ?shareInUse WHERE {
        GRAPH <${scope.metaGraph}> {
          {
            <${headSubject}> <${DKG}shareOperationId> ?aliasOpId .
            ?aliasOp <${DKG}shareOperationId> ?aliasOpId ; <${DKG}publishedAt> ?aliasTs .
            BIND(true AS ?onHead)
          } UNION {
            <${subject}> <${DKG}assertionVersion> ?version ; <${DKG}publicQuadsDigest> ?digest .
            ?aliasOp <${DKG}kaUal> <${kaUal}> ; <${DKG}assertionVersion> ?version ; <${DKG}publicQuadsDigest> ?digest ;
              <${DKG}shareOperationId> ?aliasOpId ; <${DKG}publishedAt> ?aliasTs .
            OPTIONAL { <${subject}> <${DKG}privateMerkleRoot> ?privateRoot }
            OPTIONAL { ?aliasOp <${DKG}privateMerkleRoot> ?aliasPrivateRoot }
            FILTER(COALESCE(STR(?privateRoot), "") = COALESCE(STR(?aliasPrivateRoot), ""))
          }
          FILTER(?aliasOp != <${subject}>)
        }
        ${condition}
      }`,
      { source },
    );
    const rows = rowsOf(found);
    const inUse = new Set(rows.flatMap(({ shareInUse }) => (shareInUse ? [stripLiteral(shareInUse)] : [])));
    return rows.filter(({ aliasOp, aliasOpId }) => aliasOp && !inUse.has(stripLiteral(aliasOpId!))).map(({ aliasOp, aliasOpId, aliasTs, onHead }) => ({
      operation: aliasOp!, id: aliasOpId!, time: Date.parse(stripLiteral(aliasTs!)), onHead: Boolean(onHead),
    }));
  };
  const all = (await others('agent.swmCleanup.headOperations')).filter(({ operation }) => !going.includes(operation));
  const isOver = ({ time }: { time: number }) => time < Date.parse(scope.cutoff);
  // An operation can have two times. This run removes it when one of them is over and nothing keeps it.
  const over = [...new Set(all.filter(isOver).map(({ id }) => stripLiteral(id)))];
  const free = over.length > 0
    ? (await others('agent.swmCleanup.freeHeadOperations', scope.storageAckNotRetained('', '?aliasOp', '?aliasTs', 'Alias')
      + ` OPTIONAL { ${unfinishedPublishPattern(over)} }`)).filter(isOver)
    : [];
  return all
    .filter(({ operation }) => !free.some((gone) => gone.operation === operation))
    .sort((a, b) => Number(b.onHead) - Number(a.onHead) || b.time - a.time)[0];
}

/**
 * Take the operation `expired` off the head. A head that names `heir` keeps its other names, as a queued publish
 * or a confirmation can count on each of them. Any other head names `heir` alone from then on. That is written in
 * one request, as a head that names two operations with different settings cannot be read. A store without updates
 * gets the new name first, so that a run that is cut short leaves a head that the next one completes.
 */
async function passHeadOn({ store, metaGraph }: SwmExpiryScope, headSubject: string, expired: string, heir: HeadHeir): Promise<void> {
  const predicate = `${DKG}shareOperationId`;
  const name = (object: string) => [{ graph: metaGraph, subject: headSubject, predicate, object }];
  const source = 'agent.swmCleanup.passHeadOn';
  if (!heir.onHead) {
    const row = (id: string) => `GRAPH <${metaGraph}> { <${headSubject}> <${predicate}> ${id} }`;
    if (await tryUpdateWithTouchedGraphs(
      store,
      `DELETE { ${row('?old')} } INSERT { ${row(sparqlString(stripLiteral(heir.id)))} } WHERE { ${row('?old')} }`,
      [metaGraph],
      { source, writtenGraphs: [metaGraph] },
    )) return;
    await store.insert(name(heir.id), { source });
  }
  await store.delete(name(expired), { source });
}

/** The operations' own rows, then this core's signed-ACK records of them. */
async function deleteOperationMetadata(scope: SwmExpiryScope, operations: readonly ExpiredOperation[]): Promise<void> {
  const { store, metaGraph, cutoff } = scope;
  const subjects = operations.map(operation => operation.subject);
  // An operation stored anew since it was selected keeps its rows and its record. With its old time, only the head
  // tells that: none named it any more when its copy went. The next round finds it again, whole.
  const heads = operations.map(operation => {
    const kaUal = lockedAsset(operation);
    return `(${sparqlIri(operation.subject)} ${sparqlIri(kaUal ? `${kaUal}#dkg-swm-head` : operation.subject + '#none')} ${sparqlString(operation.shareOperationIds[0] ?? '')})`;
  });
  await deleteSubjects(store, metaGraph, subjects, undefined,
    `GRAPH <${metaGraph}> { ?s <${DKG}publishedAt> ?ts } FILTER(?ts < "${cutoff}"^^<${XSD_DATE_TIME}>)
    FILTER NOT EXISTS { GRAPH <${metaGraph}> { ?head <${DKG}shareOperationId> ?id } }`, `(?s ?head ?id) { ${heads.join(' ')} }`);
  await deleteSubjects(store, STORAGE_ACK_LEDGER_GRAPH, subjects, undefined,
    `FILTER NOT EXISTS { GRAPH <${metaGraph}> { ?s <${DKG}publishedAt> ?ts } }`);
}

/** Delete the rows of whole subjects, or of one predicate, in one request; one by one on a store without updates. */
async function deleteSubjects(
  store: TripleStore, graph: string, subjects: readonly string[], predicate?: string, condition = '', values = `?s { ${iris(subjects)} }`,
): Promise<void> {
  if (subjects.length === 0) return;
  const rows = `GRAPH <${graph}> { ?s ${predicate ? `<${predicate}>` : '?p'} ?o }`;
  const updated = await tryUpdateWithTouchedGraphs(
    store,
    `DELETE { ${rows} } WHERE { VALUES ${values} ${rows} ${condition} }`,
    [graph],
    { source: 'agent.swmCleanup.metadata', writtenGraphs: [graph] },
  );
  if (updated) return;
  for (const subject of subjects) await deleteByPatternWithoutCount(store, { graph, subject, ...(predicate ? { predicate } : {}) });
}
