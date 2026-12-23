// SPDX-License-Identifier: Apache-2.0

/**
 * The read-graph layer: the decorator directly above the adapter, under the
 * read-graph partition guard and under every decorator that changes how a term
 * is stored. It therefore sees each write with the terms as stored, and the
 * graph catalog and the change log above it never see a read-graph write.
 * `createTripleStore` puts it on every store it builds.
 *
 * The layer keeps each read graph that has a row in its backend's state mirror
 * equal to the union of its member graphs. For every write it finds the read
 * graphs whose member graphs the write touches, takes their locks, and has the
 * adapter send the read-graph operations in the same request as the change
 * (`./adapter-contract.ts`, `./write-plan.ts`). An insert carries the
 * read-graph quads in the same call instead. A backend whose mirror holds no
 * row gets exactly the requests it gets without the layer.
 *
 * A write to a `_meta` graph can register or unregister a sub-graph or a
 * child context graph, which changes membership (`./registry-recognition.ts`).
 * The layer works out the registry a write leaves from the write's own
 * arguments and marks the read graphs whose membership changes dirty, under
 * their locks, before the write is sent; a mark the store does not take
 * refuses the write. An `update` names only the graphs it writes, so for one
 * that writes a `_meta` graph the registry is read again after it, under the
 * same locks, and so it is after a delete whose effect depends on how the
 * store compares literals. If that reading fails, as when it waits too long in
 * the store's queue, or if the write itself got no answer and may still run,
 * nothing shows that a read graph is wrong: the context graph's read graphs
 * stay out of service, still maintained, until a later reading, which marks
 * only those whose membership changed (`./registry-fences.ts`).
 *
 * While its backend holds read graphs the layer refuses, before anything is
 * sent, every write it cannot maintain: an `update` that does not declare the
 * graphs it writes, a SPARQL UPDATE sent through `query`, a pattern delete
 * without a graph, and a write whose adapter has not declared that it can send
 * read-graph operations with it. A delete that names a blank node, on an
 * adapter that cannot send those operations with one (its engine deletes a
 * stored blank node by identity), marks its read graphs dirty under their
 * locks and goes without them.
 *
 * Its state (locks, state mirror, registry snapshots, the writes in flight)
 * lives in the backend's {@link ReadGraphBackendRuntime}, which every store
 * object over the same backend shares. Storage-owned work on read graphs (the
 * start-up rule, rebuilds and checks) runs on the store below the layer, which
 * `readGraphPartitionMaintenanceStore` returns, under the same locks. Work that
 * starts on a read graph first waits for the writes that were in flight before
 * its row existed (`runtime.writes.settled()`): they were sent unmaintained.
 */

import { dispatchSubjectProjection, PreparedSubjectProjection } from '../subject-projection.js';
import { compareCodePoint, isSparqlUpdateOperation, parseReadGraphIri, readGraphIri, SparqlTermValidationError, type ReadGraphKey } from '@origintrail-official/dkg-core';
import { createSparqlTermPolicy, legacyStrippedIriValue, type SparqlTermRenderer, type SparqlTermSite } from '../adapters/sparql-term-policy.js';
import {
  STORE_OPERATION_OUTCOME_TAG,
  hasStoreOperationOutcome,
  type StoreOperation,
  type StoreOperationOutcomeErrorLike,
} from '../store-operation-outcome.js';
import { isStoreOperationTimeoutError } from '../store-operation-timeout.js';
import {
  deleteByPatternWithoutCount,
  findTripleStoreCapability,
  type Quad,
  type QueryOptions,
  type QueryResult,
  type StorePressureSnapshot,
  type TripleStore,
  type TripleStoreDecorator,
  type UpdateOptions,
} from '../triple-store.js';
import type { TripleStoreConfig } from '../triple-store-composition.js';
import {
  missingReadGraphMethods,
  readGraphCapabilitiesOf,
  type ReadGraphAdapterCapabilities,
  type ReadGraphPlannedMethod,
  type ReadGraphWriteOptions,
  type ReadGraphWritePlan,
} from './adapter-contract.js';
import { readGraphMembership, readGraphsOfMemberGraph, type ReadGraphRegistrySnapshot, type WorkingMemoryIdentityRule } from './membership.js';
import { fenceReadGraphs, isReadGraphPaused, liftReadGraphFences } from './registry-fences.js';
import { readGraphMembershipDiffers } from './registry-record.js';
import {
  isExactRegistryWrite,
  readNamesOfNewSubGraphs,
  readReadGraphRegistryFacts,
  registryFactsAfter,
  registryGraphsOfWrite,
  registryOwnersOfGraph,
  registrySnapshotOfFacts,
  sameRegistry,
  sameRegistryFacts,
  type ReadGraphRegistryFact,
  type ReadGraphRegistryWrite,
} from './registry-recognition.js';
import { readGraphBackendIdentity, readGraphBackendRuntime, type ReadGraphBackendRuntime } from './runtime.js';
import { keepsAnyReadGraph, type ReadGraphModes, type ViewSemanticsSettings } from './settings.js';
import { dirtyMarksUnderLock, markReadGraphDirtyUnderLock, noteUnstoredDirtyMark } from './dirty-mark.js';
import { syncReadGraphRuntimeWithRecovery } from './recovery.js';
import { installReadGraphRegistry, outlastWritesGivenUpOn } from './registry-reconciliation.js';
import { REGISTRY_CHANGED, logReadGraphs, logReadGraphsMarkedDirty, logReadGraphsResumed, reasonOf } from './service-log.js';
import { refreshReadyReadGraphState } from './stored-lifecycle.js';
import { withReadGraphImportWrite, type ReadGraphImportWrite } from './snapshot-import-state.js';
import { ReadGraphsUnsupportedError } from './read-graphs-unsupported.js';
import {
  assetGroupGraphs,
  authorCommitGraphs,
  joinReadGraphWriteChanges,
  namesBlankNode,
  readGraphWriteChange,
  readGraphWriteGraphs,
  readGraphWriteTargets,
  replaceOf,
  type MaintainedReadGraph,
  type ReadGraphWriteTarget,
  type ReadGraphWrite,
  type ReadGraphWriteChange,
} from './write-plan.js';

/** The read-graph part of a store configuration. */
export interface ReadGraphStoreConfig {
  /**
   * The node's working-memory identity rule, for every store object over the
   * same backend. The agent can also set it later on the runtime.
   */
  readonly workingMemoryIdentity?: WorkingMemoryIdentityRule;
  /** Where the node keeps read graphs (`query.readGraphs`); all `off` when absent. */
  readonly modes?: ReadGraphModes;
  /** What a view query without `semantics` gets (`query.viewSemantics`); `per-asset` when absent. */
  readonly viewSemantics?: ViewSemanticsSettings;
}

export const READ_GRAPH_WRITE_REFUSED_CODE = 'READ_GRAPH_WRITE_REFUSED';
export const READ_GRAPH_MAINTENANCE_FAILED_CODE = 'READ_GRAPH_MAINTENANCE_FAILED';

/**
 * The term policy of the read-graph operations. A valid term renders exactly
 * as in the adapter's own statement; a term that fails validation refuses the
 * write before anything is sent, whatever the adapter's own policy does.
 */
const READ_GRAPH_TERM_POLICY = createSparqlTermPolicy('reject');

/** A write the read-graph layer cannot maintain, refused before anything was sent. */
export class ReadGraphWriteRefusedError extends Error implements StoreOperationOutcomeErrorLike {
  readonly code = READ_GRAPH_WRITE_REFUSED_CODE;
  readonly storeOperationOutcomeTag = STORE_OPERATION_OUTCOME_TAG;
  readonly outcome = 'not_started' as const;

  constructor(readonly storeOperation: StoreOperation, reason: string, options?: ErrorOptions) {
    super(`${storeOperation}() is refused while the store holds read graphs: ${reason}`, options);
    this.name = 'ReadGraphWriteRefusedError';
  }
}

/**
 * A write that completed, whose read-graph maintenance after it failed: it
 * changed a registry, and the store did not take the dirty mark of a read
 * graph whose member graphs that moved. None of the context graph's read
 * graphs serves until the mark is sent again. The outcome is `indeterminate`
 * for the write itself, so no caller takes it for a write that never started
 * and sends it again; the failure of the maintenance step is the `cause`.
 */
export class ReadGraphMaintenanceError extends Error implements StoreOperationOutcomeErrorLike {
  readonly code = READ_GRAPH_MAINTENANCE_FAILED_CODE;
  readonly storeOperationOutcomeTag = STORE_OPERATION_OUTCOME_TAG;
  readonly outcome = 'indeterminate' as const;

  constructor(readonly storeOperation: StoreOperation, cause: unknown) {
    super(`${storeOperation}() ran, but a read graph whose members it changed could not be marked dirty: ${reasonOf(cause)}`, { cause });
    this.name = 'ReadGraphMaintenanceError';
  }
}

/** The read-graph layer over one adapter. See the module documentation. */
export class ReadGraphStore implements TripleStoreDecorator {
  readonly innerStore: TripleStore;
  /** The backend's shared state: locks, state mirror and registry snapshots. */
  readonly runtime: ReadGraphBackendRuntime;
  /** What the adapter below declares about read graphs; `undefined` when it declares nothing. */
  readonly adapterCapabilities: ReadGraphAdapterCapabilities | undefined;
  readonly graphEnumerationVisibility?: (graph: string) => boolean;
  readonly deleteByPatternWithoutCount?: TripleStore['deleteByPatternWithoutCount'];
  readonly replaceGraph?: TripleStore['replaceGraph'];
  readonly replaceAssetGroup?: TripleStore['replaceAssetGroup'];
  readonly replaceGraphAndSubject?: TripleStore['replaceGraphAndSubject'];
  readonly replaceSubject?: TripleStore['replaceSubject'];
  readonly replaceSubjectAndInsert?: TripleStore['replaceSubjectAndInsert'];
  readonly rfc64AuthorCommitCasV1?: TripleStore['rfc64AuthorCommitCasV1'];
  readonly replaceSubjectProjection?: TripleStore['replaceSubjectProjection'];
  readonly update?: TripleStore['update'];
  readonly readGraphInventory?: TripleStore['readGraphInventory'];
  readonly listGraphsByPrefix?: TripleStore['listGraphsByPrefix'];
  readonly flush?: TripleStore['flush'];

  /**
   * `termSite` names the adapter whose renderer the delta forms use, so they
   * name each term exactly as the adapter's own statement does.
   */
  constructor(inner: TripleStore, runtime: ReadGraphBackendRuntime, private readonly termSite: SparqlTermSite['adapter'] = 'oxigraph') {
    this.innerStore = inner;
    this.runtime = runtime;
    RUNTIME_BELOW_LAYER.set(inner, runtime);
    this.adapterCapabilities = readGraphCapabilitiesOf(inner);
    // The layer hides nothing itself; the adapter's own rule passes through.
    if (inner.graphEnumerationVisibility) this.graphEnumerationVisibility = inner.graphEnumerationVisibility.bind(inner);
    // Each optional capability exists exactly when the store below has it.
    if (inner.deleteByPatternWithoutCount) this.deleteByPatternWithoutCount = (pattern, options) =>
      this.deleteMatching('deleteByPatternWithoutCount', pattern, options, (sent) => deleteByPatternWithoutCount(inner, pattern, sent));
    if (inner.replaceGraph) this.replaceGraph = (graphUri, quads, options) =>
      this.maintain('replaceGraph', replaceOf([graphUri], quads), options, (sent) => inner.replaceGraph!(graphUri, quads, sent),
        { kind: 'graph', graph: graphUri, quads });
    if (inner.replaceAssetGroup) this.replaceAssetGroup = (assets, options) =>
      this.maintain('replaceAssetGroup', replaceOf(assetGroupGraphs(assets), []), options, (sent) => inner.replaceAssetGroup!(assets, sent), {
        kind: 'all',
        parts: assets.flatMap((asset): ReadGraphRegistryWrite[] => [
          { kind: 'graph', graph: asset.graphUri, quads: asset.graphQuads },
          { kind: 'subject', graph: asset.metaGraphUri, subject: asset.metadataSubject, quads: asset.metadataQuads },
        ]),
      });
    if (inner.replaceGraphAndSubject) this.replaceGraphAndSubject = (graphUri, graphQuads, metaGraphUri, subject, metadataQuads, options) =>
      this.maintain('replaceGraphAndSubject', replaceOf([graphUri, metaGraphUri], [...graphQuads, ...metadataQuads]), options,
        (sent) => inner.replaceGraphAndSubject!(graphUri, graphQuads, metaGraphUri, subject, metadataQuads, sent), {
          kind: 'all',
          // The adapters replace the subject first and the graph last, which wins when both are one graph.
          parts: [{ kind: 'subject', graph: metaGraphUri, subject, quads: metadataQuads }, { kind: 'graph', graph: graphUri, quads: graphQuads }],
        });
    if (inner.replaceSubject) this.replaceSubject = (graphUri, subject, quads, options) =>
      this.maintain('replaceSubject', { kind: 'replace-subject', graph: graphUri, subject }, options,
        (sent) => inner.replaceSubject!(graphUri, subject, quads, sent), { kind: 'subject', graph: graphUri, subject, quads });
    if (inner.replaceSubjectAndInsert) this.replaceSubjectAndInsert = (graphUri, subject, replacement, inserts, options) =>
      this.maintain('replaceSubjectAndInsert', { kind: 'replace-subject', graph: graphUri, subject, companions: inserts.map((quad) => quad.subject) },
        options, (sent) => inner.replaceSubjectAndInsert!(graphUri, subject, replacement, inserts, sent), {
          kind: 'all',
          parts: [{ kind: 'subject', graph: graphUri, subject, quads: replacement }, { kind: 'quads', added: inserts, removed: [] }],
        });
    // A commit can lose its guard and change nothing, so its registry effect is read after it.
    if (inner.rfc64AuthorCommitCasV1) this.rfc64AuthorCommitCasV1 = (input, options) =>
      this.maintain('rfc64AuthorCommitCasV1', replaceOf(authorCommitGraphs(input), []), options, (sent) => inner.rfc64AuthorCommitCasV1!(input, sent),
        { kind: 'opaque', graphs: authorCommitGraphs(input) });
    if (inner.replaceSubjectProjection || inner.update) {
      this.replaceSubjectProjection = (projection, options) => {
        const { graph } = PreparedSubjectProjection.read(projection);
        const method = inner.replaceSubjectProjection ? 'replaceSubjectProjection' : 'update';
        return this.declaredUpdate({ ...options, writtenGraphs: [graph], touchedGraphs: [graph] },
          sent => dispatchSubjectProjection(inner, projection, sent), method);
      };
    }
    if (inner.update) this.update = (sparql, options) => this.declaredUpdate(options, (sent) => inner.update!(sparql, sent));
    if (inner.readGraphInventory) this.readGraphInventory = (prefix, options) => inner.readGraphInventory!(prefix, options);
    if (inner.listGraphsByPrefix) this.listGraphsByPrefix = (prefix, options) => inner.listGraphsByPrefix!(prefix, options);
    if (inner.flush) this.flush = (options) => inner.flush!(options);
  }

  get queryCancellation() {
    return this.innerStore.queryCancellation;
  }

  getPressureSnapshot(): StorePressureSnapshot | undefined {
    return this.innerStore.getPressureSnapshot?.();
  }

  /** Refresh a stale ready mirror after a merged reader observes an external lifecycle change. */
  refreshReadyState(readGraph: string, options?: QueryOptions): Promise<void> {
    this.syncRecovery();
    return refreshReadyReadGraphState(this, readGraph, options);
  }

  insert(quads: Quad[], options?: QueryOptions): Promise<void> {
    return this.maintain('insert', { kind: 'insert', quads }, options,
      (sent, inserted) => this.innerStore.insert([...quads, ...inserted], sent),
      { kind: 'quads', added: quads, removed: [] });
  }

  delete(quads: Quad[], options?: QueryOptions): Promise<void> {
    return this.maintain('delete', { kind: 'delete', quads }, options, (sent) => this.innerStore.delete(quads, sent),
      { kind: 'quads', added: [], removed: quads });
  }

  deleteByPattern(pattern: Partial<Quad>, options?: QueryOptions): Promise<number> {
    return this.deleteMatching('deleteByPattern', pattern, options, (sent) => this.innerStore.deleteByPattern(pattern, sent));
  }

  query(sparql: string, options?: QueryOptions): Promise<QueryResult> {
    this.syncRecovery();
    if (!isSparqlUpdateOperation(sparql)) return this.innerStore.query(sparql, options);
    if (this.runtime.mirror.size > 0) {
      return Promise.reject(new ReadGraphWriteRefusedError('query', 'send it through update() and declare the graphs it writes'));
    }
    return this.runtime.writes.track(this.innerStore.query(sparql, options));
  }

  hasGraph(graphUri: string, options?: QueryOptions): Promise<boolean> {
    return this.innerStore.hasGraph(graphUri, options);
  }

  createGraph(graphUri: string): Promise<void> {
    return this.innerStore.createGraph(graphUri);
  }

  dropGraph(graphUri: string, options?: QueryOptions): Promise<void> {
    return this.maintain('dropGraph', { kind: 'replace', graphs: [graphUri], dropped: true }, options,
      (sent) => this.innerStore.dropGraph(graphUri, sent), { kind: 'graph', graph: graphUri, quads: [] });
  }

  listGraphs(options?: QueryOptions): Promise<string[]> {
    return this.innerStore.listGraphs(options);
  }

  deleteBySubjectPrefix(graphUri: string, prefix: string, options?: QueryOptions): Promise<number> {
    return this.maintain('deleteBySubjectPrefix', { kind: 'delete-prefix', graph: graphUri, prefix }, options,
      (sent) => this.innerStore.deleteBySubjectPrefix(graphUri, prefix, sent), { kind: 'prefix', graph: graphUri, prefix });
  }

  countQuads(graphUri?: string, options?: QueryOptions): Promise<number> {
    return this.innerStore.countQuads(graphUri, options);
  }

  close(): Promise<void> {
    return this.innerStore.close();
  }

  private deleteMatching<T>(
    method: 'deleteByPattern' | 'deleteByPatternWithoutCount',
    pattern: Partial<Quad>,
    options: QueryOptions | undefined,
    send: (options: QueryOptions | undefined) => Promise<T>,
  ): Promise<T> {
    this.syncRecovery();
    if (this.runtime.mirror.size === 0 && !pattern.graph) return this.runtime.writes.track(send(options));
    if (!pattern.graph) return Promise.reject(new ReadGraphWriteRefusedError('deleteByPattern', 'a pattern delete must name its graph'));
    const { subject, predicate, object } = pattern;
    return this.maintain(method, { kind: 'delete-matching', graph: pattern.graph, pattern: { subject, predicate, object } }, options, send,
      { kind: 'match', graph: pattern.graph, ...(subject ? { subject } : {}), ...(predicate ? { predicate } : {}), ...(object ? { object } : {}) });
  }

  private declaredUpdate(
    options: UpdateOptions | undefined,
    send: (options: UpdateOptions | undefined) => Promise<void>,
    method: 'update' | 'replaceSubjectProjection' = 'update',
  ): Promise<void> {
    this.syncRecovery();
    const written = options?.writtenGraphs;
    if (this.runtime.mirror.size === 0 && written === undefined) return this.runtime.writes.track(send(options));
    if (written === undefined) {
      return Promise.reject(new ReadGraphWriteRefusedError('update', 'it does not declare the graphs it writes (writtenGraphs)'));
    }
    return this.maintain(method, { kind: 'replace', graphs: written }, options, send, { kind: 'opaque', graphs: written });
  }

  /**
   * Send a planned write with the operations of every read graph it touches.
   * Every write is tracked from here, before it finds its read graphs, until it settles.
   */
  private maintain<T, O extends QueryOptions>(
    method: ReadGraphPlannedMethod,
    write: ReadGraphWrite,
    options: O | undefined,
    send: (options: O | undefined, inserted: readonly Quad[]) => Promise<T>,
    registry?: ReadGraphRegistryWrite,
  ): Promise<T> {
    this.syncRecovery();
    return this.runtime.writes.track(withReadGraphImportWrite(this.runtime, write, importWrite =>
      this.sendMaintained(method, write, options, (sent, inserted) => {
        importWrite?.dispatched();
        return send(sent, inserted);
      }, registry, importWrite)));
  }

  /** A backend that restarted from a snapshot since the last look leaves nothing of the mirror to trust (`./recovery.ts`). */
  private syncRecovery(): void {
    syncReadGraphRuntimeWithRecovery(this.innerStore, this.runtime);
  }

  private async sendMaintained<T, O extends QueryOptions>(
    method: ReadGraphPlannedMethod,
    write: ReadGraphWrite,
    options: O | undefined,
    send: (options: O | undefined, inserted: readonly Quad[]) => Promise<T>,
    registry?: ReadGraphRegistryWrite,
    importWrite?: ReadGraphImportWrite,
  ): Promise<T> {
    const bulk = importWrite?.bulk && this.adapterCapabilities?.serialUpdates === true
      && this.adapterCapabilities.methods.includes(method) ? importWrite : undefined;
    if (this.runtime.mirror.size === 0 && !bulk) return send(options, []);
    refuseRewrittenGraphNames(method, write);
    return this.withMaintainedReadGraphs(storeOperationOf(method), write, options, async (targets) => {
      const readGraphs = targets.map(t => t.readGraph);
      const invalidated = targets.flatMap(t => t.kind === 'bulk' ? [t.readGraph] : []);
      bulk?.hold(invalidated);
      if (targets.length > 0 && this.adapterCapabilities?.plansBlankNodeDeletes === false && namesBlankNode(write)) {
        // The adapter deletes a stored blank node by its identity, which no read-graph operation can name: the
        // read graphs are marked dirty first, and the delete goes without a plan, with its own exact semantics.
        await this.markDirtyStrict(readGraphs, 'a delete names a blank node, which its maintenance cannot', storeOperationOf(method));
        return send(options, []);
      }
      const fences = dirtyMarksUnderLock(this.runtime, invalidated, 'a large import writes its member graphs without maintaining it').map(mark => mark.update);
      const change = this.changeOf(method, write, targets.flatMap(t => t.kind === 'incremental' ? [t.maintenance] : []));
      if (fences.length + change.before.length + change.after.length === 0) return send(options, []);
      if (!this.adapterCapabilities?.methods.includes(method)) {
        throw new ReadGraphWriteRefusedError(storeOperationOf(method), 'its adapter cannot send read-graph operations with it');
      }
      const plan: ReadGraphWritePlan = {
        readGraphs,
        before: [...fences, ...change.before],
        after: change.after,
      };
      return this.dispatch(method, readGraphs, () => send({ ...options, readGraphPlan: plan } as O & ReadGraphWriteOptions, change.insertQuads));
    }, registry, bulk?.readGraphs);
  }

  /**
   * Run `work` with the read graphs whose member graphs a write touches, under
   * their locks, together with the locks of every read graph of a context
   * graph whose registry the write may change. The read graphs are found again
   * after the locks are taken; a row created while the write waited adds its
   * lock, and the write tries again.
   */
  private async withMaintainedReadGraphs<T>(
    operation: StoreOperation,
    write: ReadGraphWrite,
    options: QueryOptions | undefined,
    work: (targets: readonly ReadGraphWriteTarget[]) => Promise<T>,
    registry?: ReadGraphRegistryWrite,
    bulkCandidates: readonly string[] = [],
  ): Promise<T> {
    const graphs = readGraphWriteGraphs(write);
    const registryGraphs = registry ? registryGraphsOfWrite(registry) : [];
    const locked = new Set<string>();
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await this.loadRegistries(options);
      const outcome = await this.runtime.locks.withLocks(locked, async (): Promise<{ readonly missing: readonly string[] } | { readonly done: T }> => {
        const targets = readGraphWriteTargets(this.maintainedReadGraphs(graphs), bulkCandidates);
        const owners = this.registryOwnersWithRows(registryGraphs);
        const missing = [...targets.map(t => t.readGraph), ...owners.flatMap((owner) => this.readGraphsOf(owner))]
          .filter((readGraph) => !locked.has(readGraph));
        if (missing.length > 0) return { missing };
        const run = () => work(targets);
        return { done: await (owners.length === 0 ? run() : this.withRecognizedRegistry(operation, owners, registry!, options, run)) };
      });
      if ('done' in outcome) return outcome.done;
      for (const readGraph of outcome.missing) locked.add(readGraph);
    }
    throw new Error('The read graphs of a write kept changing while it waited for their locks');
  }

  /**
   * Read the registry of every context graph with read graphs that has no
   * snapshot yet. It runs without locks, so what it read is installed only if
   * no write set or forgot the entry meanwhile: that write's entry is newer.
   * Facts forgotten under a snapshot are read again under the locks, after the
   * next write that may change the registry or by the builder.
   */
  private async loadRegistries(options: QueryOptions | undefined): Promise<void> {
    for (const contextGraphId of this.runtime.mirror.contextGraphIds()) {
      if (this.runtime.registries.get(contextGraphId)) continue;
      const version = this.runtime.registries.version(contextGraphId);
      const facts = await readReadGraphRegistryFacts(this.innerStore, contextGraphId, options);
      if (this.runtime.registries.version(contextGraphId) === version) {
        this.runtime.registries.set(registrySnapshotOfFacts(contextGraphId, facts), facts);
      }
    }
  }

  /** The context graphs with read graphs whose registry facts can sit in one of `graphs`. */
  private registryOwnersWithRows(graphs: readonly string[]): string[] {
    if (graphs.length === 0) return [];
    const withRows = new Set(this.runtime.mirror.contextGraphIds());
    return [...new Set(graphs.flatMap(registryOwnersOfGraph))].filter((owner) => withRows.has(owner)).sort(compareCodePoint);
  }

  /** The read graphs of one context graph that have a row. */
  private readGraphsOf(contextGraphId: string): string[] {
    return this.runtime.mirror.rows().map((row) => row.readGraph)
      .filter((readGraph) => parseReadGraphIri(readGraph)?.scope.contextGraphId === contextGraphId);
  }

  /**
   * Send a write that may change the registry of context graphs with read
   * graphs. Where its arguments show the registry it leaves, the read graphs
   * whose membership changes are marked dirty before it is sent, and the
   * write is refused if the store does not take a mark. Where they do not,
   * the context graph's ready read graphs leave service in this process, so
   * no query takes a union the store's new registry no longer gives, until
   * the registry is read again after the write, whether it succeeded or not.
   * One the node gave up on may still wait in the store, so a reading counts
   * only after the store acknowledged an update it was sent later
   * (`./registry-reconciliation.ts`).
   */
  private async withRecognizedRegistry<T>(
    operation: StoreOperation,
    owners: readonly string[],
    registry: ReadGraphRegistryWrite,
    options: QueryOptions | undefined,
    send: () => Promise<T>,
  ): Promise<T> {
    const predicted = new Map<string, readonly ReadGraphRegistryFact[]>();
    /** The read graphs this write takes out of service, by context graph. */
    const fenced = new Map<string, readonly string[]>();
    const unfence = () => { for (const readGraphs of fenced.values()) liftReadGraphFences(this.runtime, readGraphs); };
    try {
      for (const owner of owners) {
        const { after, exact } = await this.predictRegistry(operation, owner, registry, options);
        // Marked from the prediction either way; one that may over-count, or lacks a name, is read again after the write.
        if (after !== undefined) await this.markMembershipChange(owner, registrySnapshotOfFacts(owner, after), operation);
        if (after !== undefined && exact) predicted.set(owner, after);
        else fenced.set(owner, fenceReadGraphs(this.runtime, this.readGraphsOf(owner)));
      }
    } catch (error) {
      unfence();
      throw error;
    }
    const { registries } = this.runtime;
    let result: T;
    try {
      result = await send();
    } catch (error) {
      const notStarted = hasStoreOperationOutcome(error, operation, 'not_started');
      if (notStarted && operation !== 'rfc64AuthorCommitCasV1') {
        // Nothing was sent, so no registry changed.
        unfence();
      } else if (notStarted) {
        // An author commit that ran reports a failed read of its receipt as if it had not started.
        await this.settleRegistries(operation, owners, fenced, options);
      } else if (this.adapterCapabilities?.serialUpdates) {
        // It may have run, or may still run, and change any registry but one it was shown to leave as it is.
        const open = owners.filter((owner) => {
          const [before, after] = [registries.facts(owner), predicted.get(owner)];
          return before === undefined || after === undefined || !sameRegistryFacts(before, after);
        });
        for (const owner of open) registries.giveUpOnWrite(owner);
        // One without an answer can still wait in the store, with everything behind it: what it left is read later, without these locks.
        if (isStoreOperationTimeoutError(error) || options?.signal?.aborted) {
          for (const owner of open) this.logPaused(fenced.get(owner), `${operation}() got no answer`, error);
        } else await this.settleRegistries(operation, open, fenced, options);
      } else {
        // On an engine that may run it beside later requests, a write whose outcome is unknown can still change the
        // registry after any reading of it: every read graph of its context graphs goes dirty, and the facts are read
        // again before anything is predicted from them.
        for (const owner of owners) {
          await this.markDirty(this.readGraphsOf(owner), unknownOutcomeOf(operation, error));
          registries.leaveUnread(owner);
        }
      }
      throw error;
    }
    const failure = await this.settleRegistries(operation, owners, fenced, options, predicted);
    // The write ran: whatever classified the failure of this step does not describe the write.
    if (failure) throw new ReadGraphMaintenanceError(operation, failure.error);
    return result;
  }

  /** The registry facts a write leaves, where its arguments and the cached facts show them, and whether they are `exact`. */
  private async predictRegistry(operation: StoreOperation, owner: string, registry: ReadGraphRegistryWrite, options: QueryOptions | undefined): Promise<{
    readonly after?: readonly ReadGraphRegistryFact[]; readonly exact?: boolean;
  }> {
    const cached = this.runtime.registries.facts(owner);
    if (cached === undefined) return {};
    const names = await readNamesOfNewSubGraphs(this.innerStore, owner, cached, registry, options).catch(() => {
      if (options?.signal?.aborted) throw new ReadGraphWriteRefusedError(operation, 'its caller gave up before it was sent', { cause: options.signal.reason });
      // As where no query can name the sub-graph: no write is refused for it, and the registry is read again after it.
      return undefined;
    });
    return { after: registryFactsAfter(owner, [...cached, ...(names ?? [])], registry), exact: names !== undefined && isExactRegistryWrite(owner, registry) };
  }

  /**
   * Settle the registry of each context graph a write may have changed, under
   * the locks of its read graphs: the `predicted` one where the write
   * succeeded, otherwise as it reads now, once no write given up on can
   * change it any more. Read graphs whose membership moved are marked dirty,
   * and the others return to service.
   *
   * Where the registry cannot be read, it is left unread and its read graphs
   * stay out of service, paused, until a later reading settles what the write
   * changed: the write itself is done. The same goes where the store does not
   * take a mark, and the cached registry then stays the one the marks are
   * measured against, so the later reading marks again. That failure is
   * returned, once every context graph was tried.
   */
  private async settleRegistries(
    operation: StoreOperation,
    owners: readonly string[],
    fenced: ReadonlyMap<string, readonly string[]>,
    options: QueryOptions | undefined,
    predicted?: ReadonlyMap<string, readonly ReadGraphRegistryFact[]>,
  ): Promise<{ readonly error: unknown } | undefined> {
    const { registries } = this.runtime;
    let failure: { readonly error: unknown } | undefined;
    for (const owner of owners) {
      const after = predicted?.get(owner);
      if (after !== undefined) {
        registries.set(registrySnapshotOfFacts(owner, after), after);
        continue;
      }
      let facts: readonly ReadGraphRegistryFact[] | undefined;
      try {
        await outlastWritesGivenUpOn(this.innerStore, this.runtime, owner, options);
        facts = await readReadGraphRegistryFacts(this.innerStore, owner, options);
        const back = await installReadGraphRegistry(this.runtime, owner, facts, this.readGraphsOf(owner), (moved) => this.markDirtyStrict(moved, REGISTRY_CHANGED));
        // Those this write fenced itself were out of service only while it ran.
        logReadGraphsResumed((back ?? []).filter((readGraph) => !fenced.get(owner)?.includes(readGraph)));
      } catch (error) {
        registries.leaveUnread(owner);
        this.logPaused(fenced.get(owner), facts === undefined ? `reading it after ${operation}() failed`
          : `${operation}() changed it, and the store did not take a dirty mark`, error);
        if (facts !== undefined) failure ??= { error };
      }
    }
    return failure;
  }

  /** Log the read graphs among `fenced` that stay out of service until their registry is read, and why. */
  private logPaused(fenced: readonly string[] | undefined, why: string, error: unknown): void {
    logReadGraphs(`Paused until the registry of its context graph is read again (${why}: ${reasonOf(error)})`,
      (fenced ?? []).filter((readGraph) => isReadGraphPaused(this.runtime, readGraph)));
  }

  /**
   * Before a write, mark dirty the read graphs of a context graph whose
   * membership changes with the registry `next` that it leaves: in the mirror,
   * then in the store from whatever row it holds, so a mark an earlier attempt
   * could not store is sent again. A mark the store does not take refuses the
   * write (`unsent`, its operation), so no stored `ready` row outlives a
   * change it misses.
   */
  private async markMembershipChange(contextGraphId: string, next: ReadGraphRegistrySnapshot, unsent: StoreOperation): Promise<void> {
    const current = this.runtime.registries.get(contextGraphId);
    if (!current || sameRegistry(current, next)) return;
    const identity = this.runtime.workingMemoryIdentity;
    const moved = this.readGraphsOf(contextGraphId).filter((readGraph) =>
      readGraphMembershipDiffers(parseReadGraphIri(readGraph)!, current, next, identity));
    await this.markDirtyStrict(moved, REGISTRY_CHANGED, unsent);
  }

  /**
   * Mark read graphs dirty: in the mirror first, then in the store from
   * whatever row it holds, so a mark an earlier attempt could not store is
   * sent again. Before a write (`unsent`, its operation) a mark the store does
   * not take refuses the write; otherwise every mark is tried, the journal
   * keeps each one refused for a start-up, and the first failure is thrown.
   */
  private async markDirtyStrict(readGraphs: readonly string[], reason: string, unsent?: StoreOperation): Promise<void> {
    let failure: { readonly error: unknown } | undefined;
    for (const { row, update } of dirtyMarksUnderLock(this.runtime, readGraphs, reason)) {
      try {
        if (!this.innerStore.update) throw new Error('its adapter has no update()');
        await this.innerStore.update(update, { source: 'storage.readGraphDirtyMark' });
      } catch (error) {
        if (unsent !== undefined) {
          throw new ReadGraphWriteRefusedError(unsent, `a read graph it changes could not be marked dirty: ${reasonOf(error)}`);
        }
        // The registry changed already, by a write or apart from one: a start-up must not keep the stored row ready.
        if (row) noteUnstoredDirtyMark(this.runtime, row);
        failure ??= { error };
      }
    }
    if (failure) throw failure.error;
  }

  /** The read graphs with a row whose membership holds one of `graphs`, in code-point order. */
  private maintainedReadGraphs(graphs: readonly string[]): MaintainedReadGraph[] {
    const registryOf = (contextGraphId: string) => this.runtime.registries.get(contextGraphId);
    const identity = this.runtime.workingMemoryIdentity;
    const found = new Map<string, { readonly key: ReadGraphKey; readonly members: Set<string> }>();
    for (const graph of graphs) {
      for (const key of readGraphsOfMemberGraph(graph, registryOf, identity)) {
        const readGraph = readGraphIri(key);
        if (!this.runtime.mirror.get(readGraph)) continue;
        const entry = found.get(readGraph) ?? { key, members: new Set<string>() };
        entry.members.add(graph);
        found.set(readGraph, entry);
      }
    }
    return [...found.entries()].sort(([left], [right]) => compareCodePoint(left, right)).map(([readGraph, { key, members }]) => ({
      target: { readGraph, membership: readGraphMembership(key, registryOf(key.scope.contextGraphId)!, identity) },
      members,
    }));
  }

  /**
   * Send a maintained write. A write whose outcome is unknown can still be
   * running; on an engine that may run it beside a later request, its read
   * graphs are marked dirty.
   */
  private async dispatch<T>(method: ReadGraphPlannedMethod, readGraphs: readonly string[], send: () => Promise<T>): Promise<T> {
    try {
      return await send();
    } catch (error) {
      if (!this.adapterCapabilities?.serialUpdates && !hasStoreOperationOutcome(error, storeOperationOf(method), 'not_started')) {
        await this.markDirty(readGraphs, unknownOutcomeOf(storeOperationOf(method), error));
      }
      throw error;
    }
  }

  /** Mark read graphs dirty: in the mirror first, then in the store. */
  private async markDirty(readGraphs: readonly string[], reason: string): Promise<void> {
    logReadGraphsMarkedDirty(this.runtime, readGraphs, reason);
    for (const readGraph of readGraphs) {
      const row = this.runtime.mirror.get(readGraph);
      if (row) await markReadGraphDirtyUnderLock(
        this.runtime, this.innerStore, row, { source: 'storage.readGraphDirtyMark' }, 'stored',
      );
    }
  }

  /** The read-graph operations of a write. A term they cannot name refuses the write before anything is sent. */
  private changeOf(method: ReadGraphPlannedMethod, write: ReadGraphWrite, maintained: readonly MaintainedReadGraph[]): ReadGraphWriteChange {
    try {
      return joinReadGraphWriteChanges(maintained.map(({ target, members }) =>
        readGraphWriteChange(write, target, members, this.renderer(method), this.adapterCapabilities?.serialUpdates === true)));
    } catch (error) {
      if (!(error instanceof SparqlTermValidationError)) throw error;
      throw new ReadGraphWriteRefusedError(storeOperationOf(method), 'it has a term its read-graph operations cannot name');
    }
  }

  private renderer(method: ReadGraphPlannedMethod): SparqlTermRenderer {
    // The adapter reports an invalid term for its own statement; the same term here is not reported twice.
    return READ_GRAPH_TERM_POLICY.renderer({ adapter: this.termSite, operation: storeOperationOf(method) }, () => {});
  }
}

export { READ_GRAPHS_UNSUPPORTED_CODE, ReadGraphsUnsupportedError } from './read-graphs-unsupported.js';

/**
 * Put the read-graph layer directly above an adapter. Store objects whose
 * configurations name the same backend share one runtime. Settings that keep
 * read graphs are refused unless the adapter sends
 * read-graph operations with every planned write it implements.
 */
export function wrapReadGraphLayer(adapter: TripleStore, config: TripleStoreConfig): ReadGraphStore {
  const { workingMemoryIdentity, modes, viewSemantics } = config.readGraphs ?? {};
  const missing = keepsAnyReadGraph(modes) ? missingReadGraphMethods(adapter, readGraphCapabilitiesOf(adapter)) : [];
  if (missing.length > 0) {
    throw new ReadGraphsUnsupportedError(config.backend, missing);
  }
  const runtime = readGraphBackendRuntime(readGraphBackendIdentity(config));
  if (workingMemoryIdentity) runtime.workingMemoryIdentity = workingMemoryIdentity;
  if (modes) runtime.modes = modes;
  if (viewSemantics) runtime.viewSemantics = viewSemantics;
  return new ReadGraphStore(adapter, runtime, termSiteOf(config.backend));
}

/** The read-graph layer of a store's decorator chain, or `null` when it has none. */
export function readGraphLayerOf(store: unknown): ReadGraphStore | null {
  return findTripleStoreCapability(store, (candidate): candidate is ReadGraphStore => candidate instanceof ReadGraphStore);
}

/** The runtime of each store a layer wraps, so the store below the layer finds its backend's runtime too. */
const RUNTIME_BELOW_LAYER = new WeakMap<object, ReadGraphBackendRuntime>();

/**
 * The read-graph runtime of a store: the runtime of the layer in its chain,
 * or, for the store a layer wraps (what `readGraphPartitionMaintenanceStore`
 * returns), that layer's. `undefined` for a store no layer is above or in.
 */
export function readGraphRuntimeOf(store: unknown): ReadGraphBackendRuntime | undefined {
  const layer = readGraphLayerOf(store);
  if (layer) return layer.runtime;
  return typeof store === 'object' && store !== null ? RUNTIME_BELOW_LAYER.get(store) : undefined;
}

function termSiteOf(backend: TripleStoreConfig['backend']): SparqlTermSite['adapter'] {
  return backend === 'blazegraph' || backend === 'sparql-http' ? backend : 'oxigraph';
}

/**
 * Refuse a write that names a graph its adapter would write under another
 * name. The adapter's renderer deletes the characters that break an IRI from a
 * name that fails validation (`legacyStrippedIriValue`), angle brackets among
 * them. No read graph would know the graph it writes as a member, so the write
 * would skip maintenance.
 */
function refuseRewrittenGraphNames(method: ReadGraphPlannedMethod, write: ReadGraphWrite): void {
  if (readGraphWriteGraphs(write).some((graph) => legacyStrippedIriValue(graph) !== graph)) {
    throw new ReadGraphWriteRefusedError(storeOperationOf(method), 'a graph name must be an IRI its adapter writes as given');
  }
}

/** Why a write that failed marks read graphs dirty, where it can still change their member graphs. */
function unknownOutcomeOf(operation: StoreOperation, error: unknown): string {
  return `${operation}() failed and may still change its member graphs: ${reasonOf(error)}`;
}

function storeOperationOf(method: ReadGraphPlannedMethod): StoreOperation {
  if (method === 'replaceSubjectProjection') return 'update';
  return method === 'deleteByPatternWithoutCount' ? 'deleteByPattern' : method;
}
