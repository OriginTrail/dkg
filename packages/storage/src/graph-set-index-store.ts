import { dispatchSubjectProjection, PreparedSubjectProjection } from './subject-projection.js';
import { boundGraphInventory, filterGraphInventory, measureGraphInventory, readCompleteGraphInventory, readGraphInventory, readGraphInventoryByPrefix, type MeasuredGraphInventory } from './graph-inventory-materialization.js';
import { graphCatalogFlightKey } from './graph-catalog-flight-key.js';
import { assertGraphCatalogWithinInternalLimit, internalCatalogReadOptions, isStoreInternalLimitError, readCompleteGraphCatalog } from './graph-catalog-internal-limit.js';
import { graphCatalogRefreshKind, recordGraphCatalogSize, timeGraphCatalogRefresh } from './graph-catalog-metrics.js';
import { composeGraphEnumerationVisibility, isStorageHiddenGraph, storeGraphEnumerationVisibility } from './graph-enumeration-visibility.js';
import { namedGraphsFromQuads, endsWithHighSurrogate, normalizeGraphUris, queryOptionsFromUpdateOptions } from "./graph-set-index-utils.js";
import type { AtomicAssetReplacement } from './atomic-asset-group.js';
import type { GraphSetMutationSource, GraphSetRefreshSource, PendingFullRefreshSource, GraphSetMutationEvent, GraphSetDiagnosticEvent } from './graph-set-index-types.js';
export type { GraphSetMutationSource, GraphSetMutationEvent } from './graph-set-index-types.js';
import { assertSubjectAndInsertPayload } from './atomic-subject-insert.js';
import { performance } from 'node:perf_hooks';
import {
  codePointLowerBound,
  createSortedUniqueStringCatalog,
  isSparqlUpdateOperation,
  type SortedUniqueStringCatalog,
} from '@origintrail-official/dkg-core';
import type {
  Quad,
  QueryOptions,
  QueryResult,
  StorePressureSnapshot,
  StoreWorkPriority,
  TripleStore,
  TripleStoreDecorator,
  UpdateOptions,
} from './triple-store.js';
import { deleteByPatternWithoutCount, findTripleStoreCapability, runLogicalStoreMutation } from './triple-store.js';
import { RefreshCoordinator, type RefreshFlight } from './graph-set-refresh-coordinator.js';
import {
  UnsupportedTripleStoreCapabilityError,
} from './unsupported-capability-error.js';
import { GraphSetCatalogState } from './graph-set-catalog-state.js';
import type {
  Rfc64AuthorCommitCasInputV1,
  Rfc64AuthorCommitCasResultV1,
} from './rfc64-author-commit-cas.js';
import {
  normalizeRfc64AuthorCommitCasV1,
  sourceFromNormalizedRfc64AuthorCommitCasV1,
} from './rfc64-author-commit-cas.js';
import { isStoreOperationNotStarted } from './store-operation-outcome.js';
import { raceStoreWorkAgainstAbort } from './abortable-store-work-lifecycle.js';
import { assertGraphCatalogWithinResponseLimit } from './graph-catalog-response-limit.js';
import { graphSetRevalidationDelayMs, type GraphSetRevalidation } from './graph-set-refresh.js';
import {
  DELETE_POLICY, DROP_POLICY, GraphPresenceTracker, INSERT_POLICY, REPLACE_POLICY, UPDATE_POLICY,
  type GraphPresence, type SettlingGraphs, type WritePolicy,
} from './graph-presence-tracking.js';

export const DEFAULT_GRAPH_SET_REVALIDATE_MS = 30_000;
export const DEFAULT_GRAPH_SET_REVALIDATE_FAILURE_MAX_BACKOFF_MS = 5 * 60_000;
const MIN_GRAPH_SET_REVALIDATE_FAILURE_BACKOFF_MS = 1_000;
// Max times a bounded hasGraph probe is repeated because a concurrent write to the same graph may contradict it.
// After that the index falls back to one O(store) rebuild.
const MAINTAIN_INDEX_MAX_PROBE_RETRIES = 4;
// How many graphs in doubt one flight reads at once. An insert can leave hundreds, and a read for each would fill the
// store's queue and have other work refused.
const MAX_DOUBTS_READ_AT_ONCE = 8;
// A caller needs an answer only about writes that ended before it called. It can join reads, or a listing, that began
// before such a write, so it waits for up to three rounds of reads. Later doubts are left to the next caller.
const MAX_DOUBT_ROUNDS_PER_CALLER = 3;
// A warm catalog revalidates on the background lane, carrying no caller's options.
const BACKGROUND_REVALIDATION: QueryOptions = { priority: 'background', source: 'graph-set-index.revalidate' };

export interface GraphSetIndexStoreOptions {
  enabled?: boolean;
  /**
   * Revalidate after this interval, or after twenty times the last refresh
   * when that is longer. Use 0 to revalidate on every read, blocking.
   */
  revalidateMs?: number;
  /**
   * How a warm catalog revalidates once it is due: `blocking` (the default)
   * makes the caller that finds it due wait for the refresh; `background`
   * answers callers from it while one background flight refreshes it. A
   * warm answer can miss graphs written outside this index since the last
   * refresh, and a node reading its own just-synced metadata must see it,
   * so `background` is opt-in.
   */
  revalidate?: GraphSetRevalidation;
  /**
   * Initial retry delay after a failed warm periodic revalidation.
   * Ignored when revalidateMs is 0.
   */
  revalidateFailureBackoffMs?: number;
  /**
   * Maximum exponential retry delay after failed warm periodic revalidations.
   * Ignored when revalidateMs is 0.
   */
  revalidateFailureMaxBackoffMs?: number;
  now?: () => number;
  onMutation?: (event: GraphSetMutationEvent) => void;
}

/** Immutable graph catalog maintained in Unicode code-point order. */
export interface SortedGraphSetSource {
  listGraphsSorted(options?: QueryOptions): Promise<SortedGraphCatalog>;
}

export type SortedGraphCatalog = SortedUniqueStringCatalog;

/**
 * Load one immutable, unique, code-point-sorted catalog at the supplied store
 * boundary. Capability discovery deliberately does not traverse decorators:
 * an outer store may own graph-visibility semantics that its inner store does
 * not, so only the supplied object may provide the sorted fast path.
 */
export async function loadSortedGraphCatalog(
  store: TripleStore,
  options?: QueryOptions,
): Promise<SortedGraphCatalog> {
  const sortedSource = typeof (store as Partial<SortedGraphSetSource>).listGraphsSorted
    === 'function'
    ? store as TripleStore & SortedGraphSetSource
    : null;
  const graphs = await readCompleteGraphCatalog(options, async internal => sortedSource
    ? sortedSource.listGraphsSorted(internal)
    : createSortedUniqueStringCatalog(await store.listGraphs(internal)));
  // The ceiling bounds the list even if a store ignores byte options. The caller receives the complete
  // list, so its own limit bounds that list too.
  assertGraphCatalogWithinInternalLimit(graphs);
  assertGraphCatalogWithinResponseLimit(graphs, options?.maxResponseBytes);
  return graphs;
}

/** Internal/test-only observation seam; intentionally absent from the package API. */
type GraphSetIndexStoreInternalOptions = GraphSetIndexStoreOptions & {
  onDiagnostic?: (event: GraphSetDiagnosticEvent) => void;
};

/**
 * Write-through named-graph index for stores whose `listGraphs()` implementation
 * is a full-store scan. The index follows the repo's existing graph semantics:
 * only graphs containing at least one quad are listed; empty `createGraph()`
 * calls are not visible until data is inserted.
 */
export class GraphSetIndexStore implements TripleStoreDecorator {
  get queryCancellation() {
    return this.inner.queryCancellation;
  }

  getPressureSnapshot(): StorePressureSnapshot | undefined {
    return this.inner.getPressureSnapshot?.();
  }

  private readonly inner: TripleStore;
  readonly innerStore: TripleStore;
  private readonly enabled: boolean;
  private readonly revalidateMs: number;
  private readonly revalidate: GraphSetRevalidation;
  private readonly revalidateFailureBackoffMs: number;
  private readonly revalidateFailureMaxBackoffMs: number;
  private readonly now: () => number;
  private readonly onMutation?: (event: GraphSetMutationEvent) => void;
  private readonly onDiagnostic?: (event: GraphSetDiagnosticEvent) => void;

  private readonly catalog = new GraphSetCatalogState();
  private nextRevalidateAt = 0;
  /** When a current read next revalidates: `revalidateMs` after a refresh, without the cadence. */
  private nextCurrentRevalidateAt = 0;
  private revalidateFailureCount = 0;
  /** Why the last revalidation failed, and which listing that was. Kept until a listing answers. */
  private revalidateFailure: { error: unknown; scan: number } | null = null;
  private readonly presence = new GraphPresenceTracker();
  private readonly doubtReads = new RefreshCoordinator<boolean>();
  private readonly refreshCoordinator = new RefreshCoordinator<ReadonlySet<string>>();
  /**
   * Pending full rebuild requested by a mutation whose exact graph effects can't
   * be applied incrementally. The stored source preserves the observer contract
   * while deferring expensive full-store scans until the next graph read.
   */
  private pendingFullRefresh: PendingFullRefreshSource | null = null;
  readonly graphEnumerationVisibility;
  private readonly deleteCountsAreEstimated: boolean;
  private readonly deleteChanged = (removed: number) => this.deleteCountsAreEstimated || removed > 0;
  constructor(inner: TripleStore, options: GraphSetIndexStoreOptions = {}) {
    this.deleteCountsAreEstimated = findTripleStoreCapability(inner, (candidate): candidate is { readonly estimatedDeleteCounts: true } =>
      (candidate as Partial<TripleStore>)?.estimatedDeleteCounts === true) !== null;
    this.inner = inner;
    this.innerStore = inner;
    this.graphEnumerationVisibility = composeGraphEnumerationVisibility(inner, graph => !isStorageHiddenGraph(graph));
    this.enabled = options.enabled !== false;
    this.revalidateMs = Math.max(0, options.revalidateMs ?? DEFAULT_GRAPH_SET_REVALIDATE_MS);
    this.revalidate = options.revalidate ?? 'blocking';
    this.revalidateFailureBackoffMs = positiveFiniteMs(
      options.revalidateFailureBackoffMs,
      Math.max(MIN_GRAPH_SET_REVALIDATE_FAILURE_BACKOFF_MS, this.revalidateMs),
    );
    this.revalidateFailureMaxBackoffMs = Math.max(
      this.revalidateFailureBackoffMs,
      positiveFiniteMs(
        options.revalidateFailureMaxBackoffMs,
        DEFAULT_GRAPH_SET_REVALIDATE_FAILURE_MAX_BACKOFF_MS,
      ),
    );
    this.now = options.now ?? (() => performance.now());
    this.onMutation = options.onMutation;
    this.onDiagnostic = (options as GraphSetIndexStoreInternalOptions).onDiagnostic;
  }

  async insert(quads: Quad[], options?: QueryOptions): Promise<void> {
    return runLogicalStoreMutation(this.inner, 'insert', options, options =>
      this.runMutation('insert', INSERT_POLICY, namedGraphsFromQuads(quads), options, () => this.inner.insert(quads, options)));
  }

  async delete(quads: Quad[], options?: QueryOptions): Promise<void> {
    return runLogicalStoreMutation(this.inner, 'delete', options, options =>
      this.runMutation('delete', DELETE_POLICY, namedGraphsFromQuads(quads), options, () => this.inner.delete(quads, options)));
  }

  async deleteByPattern(pattern: Partial<Quad>, options?: QueryOptions): Promise<number> {
    return runLogicalStoreMutation(this.inner, 'deleteByPattern', options, options =>
      this.runMutation('deleteByPattern', DELETE_POLICY, pattern.graph ? [pattern.graph] : undefined, options,
        () => this.inner.deleteByPattern(pattern, options), this.deleteChanged));
  }

  async deleteByPatternWithoutCount(
    pattern: Partial<Quad>,
    options?: QueryOptions,
  ): Promise<void> {
    // Without an exact count, the pattern is taken to have matched. This preserves graph membership
    // correctness without reintroducing count-before/count-after scans.
    return runLogicalStoreMutation(this.inner, 'deleteByPattern', options, options =>
      this.runMutation('deleteByPattern', DELETE_POLICY, pattern.graph ? [pattern.graph] : undefined, options,
        () => deleteByPatternWithoutCount(this.inner, pattern, options)));
  }

  async query(sparql: string, options?: QueryOptions): Promise<QueryResult> {
    const execute = () => this.inner.query(sparql, options);
    // A SPARQL UPDATE through query() may create/drop named graphs we can't
    // derive incrementally — query() is the READ-path type and carries no
    // index-maintenance hint (that lives on `update(…, UpdateOptions.touchedGraphs)`).
    return this.enabled && isSparqlUpdateOperation(sparql)
      ? this.runMutation('query', UPDATE_POLICY, undefined, options, execute)
      : execute();
  }

  async update(sparql: string, options?: UpdateOptions): Promise<void> {
    return runLogicalStoreMutation(this.inner, 'update', options, async scoped => {
      const scopedUpdateOptions: UpdateOptions = { ...options, ...scoped };
      if (typeof this.inner.update !== 'function') {
        throw new UnsupportedTripleStoreCapabilityError('update', 'GraphSetIndexStore');
      }
      // A server-side SPARQL UPDATE (e.g. the RS heal's INSERT…WHERE) can create or
      // drop named graphs the index must learn about. When the caller declares the
      // touched graphs (#1549: RS-heal + agents-meta prune write statically-known
      // URIs), maintain the index INCREMENTALLY — a bounded per-graph `hasGraph`
      // (which correctly handles an ASK-guarded INSERT that matched zero rows) —
      // instead of marking the whole index dirty. That keeps the index warm so
      // graph enumeration stays O(1) rather than forcing a full store scan on the
      // next read. Only opaque updates (no `touchedGraphs`) fall back to the lazy
      // full rebuild.
      // Normalize the caller-supplied hint once at the boundary (filter falsy +
      // de-dupe), matching the `namedGraphsFromQuads` pattern — keeps the incremental
      // path predictable and avoids repeated `hasGraph` calls on duplicates.
      const touched = normalizeGraphUris(scopedUpdateOptions.touchedGraphs ?? []);
      // Strip the update-only `touchedGraphs` hint before the maintenance READS
      // (`hasGraph`) — it is meaningless on the read path and must not be smuggled
      // through the `QueryOptions` boundary into read-path wrappers/diagnostics.
      return this.runMutation('update', UPDATE_POLICY, touched.length > 0 ? touched : undefined,
        queryOptionsFromUpdateOptions(scopedUpdateOptions), () => this.inner.update!(sparql, scopedUpdateOptions));
    });
  }

  async hasGraph(graphUri: string, options?: QueryOptions): Promise<boolean> {
    if (isStorageHiddenGraph(graphUri)) return false;
    if (!this.enabled) {
      return this.inner.hasGraph(graphUri, options);
    }
    if (this.pendingFullRefresh) {
      // A dirty catalog cannot answer presence, but the backend can. Do not
      // make an exact probe wait for a full inventory scan under write load.
      // Leave the dirty catalog and its mutation source for the next listing.
      throwIfAborted(options?.signal);
      return raceStoreWorkAgainstAbort(this.inner.hasGraph(graphUri, options), options?.signal);
    }
    const observation = this.presence.beginRead([graphUri]);
    try {
      const present = await this.inner.hasGraph(graphUri, options);
      const answer = { graph: graphUri, present };
      if (graphUri && this.catalog.initialized && this.catalog.has(graphUri) !== present && observation.trusts(answer)) {
        this.settleGraphs(this.presence.noteFinished([graphUri]), [answer], 'revalidate');
      }
      return present;
    } finally {
      this.presence.end(observation);
    }
  }

  async createGraph(graphUri: string): Promise<void> {
    await this.inner.createGraph(graphUri);
  }

  async dropGraph(graphUri: string, options?: QueryOptions): Promise<void> {
    return runLogicalStoreMutation(this.inner, 'dropGraph', options, options =>
      this.runMutation('dropGraph', DROP_POLICY, [graphUri], options, () => this.inner.dropGraph(graphUri, options)));
  }

  async replaceGraph(
    graphUri: string,
    quads: Quad[],
    options?: QueryOptions,
  ): Promise<void> {
    return runLogicalStoreMutation(this.inner, 'replaceGraph', options, async options => {
      if (typeof this.inner.replaceGraph !== 'function') {
        throw new UnsupportedTripleStoreCapabilityError('replaceGraph', 'GraphSetIndexStore');
      }
      return this.runMutation('replaceGraph', REPLACE_POLICY, [graphUri], options,
        () => this.inner.replaceGraph!(graphUri, quads, options));
    });
  }

  async replaceAssetGroup(assets: readonly AtomicAssetReplacement[], options?: QueryOptions): Promise<void> {
    return runLogicalStoreMutation(this.inner, 'replaceAssetGroup', options, async options => {
      if (!this.inner.replaceAssetGroup) throw new UnsupportedTripleStoreCapabilityError('replaceAssetGroup', 'group-decorator');
      return this.runMutation('replaceAssetGroup', REPLACE_POLICY, assets.flatMap(a => [a.graphUri, a.metaGraphUri]), options,
        () => this.inner.replaceAssetGroup!(assets, options));
    });
  }

  async replaceGraphAndSubject(
    graphUri: string,
    graphQuads: Quad[],
    metaGraphUri: string,
    metadataSubject: string,
    metadataQuads: Quad[],
    options?: QueryOptions,
  ): Promise<void> {
    return runLogicalStoreMutation(this.inner, 'replaceGraphAndSubject', options, async options => {
      if (typeof this.inner.replaceGraphAndSubject !== 'function') {
        throw new UnsupportedTripleStoreCapabilityError(
          'replaceGraphAndSubject',
          'GraphSetIndexStore',
        );
      }
      return this.runMutation('replaceGraphAndSubject', REPLACE_POLICY, [graphUri, metaGraphUri], options,
        () => this.inner.replaceGraphAndSubject!(graphUri, graphQuads, metaGraphUri, metadataSubject, metadataQuads, options));
    });
  }

  async replaceSubjectProjection(projection: PreparedSubjectProjection, options?: QueryOptions): Promise<void> {
    const { graph } = PreparedSubjectProjection.read(projection);
    return runLogicalStoreMutation(this.inner, 'update', options, scoped =>
      this.runMutation('update', REPLACE_POLICY, [graph], scoped,
        () => dispatchSubjectProjection(this.inner, projection, scoped)));
  }

  async replaceSubject(
    graphUri: string,
    subject: string,
    quads: Quad[],
    options?: QueryOptions,
  ): Promise<void> {
    return runLogicalStoreMutation(this.inner, 'replaceSubject', options, async options => {
      if (typeof this.inner.replaceSubject !== 'function') {
        throw new UnsupportedTripleStoreCapabilityError('replaceSubject', 'GraphSetIndexStore');
      }
      return this.runMutation('replaceSubject', REPLACE_POLICY, [graphUri], options,
        () => this.inner.replaceSubject!(graphUri, subject, quads, options));
    });
  }

  async replaceSubjectAndInsert(
    graphUri: string, subject: string, replacementQuads: Quad[], insertQuads: Quad[],
    options?: QueryOptions,
  ): Promise<void> {
    assertSubjectAndInsertPayload(graphUri, subject, replacementQuads, insertQuads);
    return runLogicalStoreMutation(this.inner, 'replaceSubjectAndInsert', options, async options => {
      if (typeof this.inner.replaceSubjectAndInsert !== 'function') {
        throw new UnsupportedTripleStoreCapabilityError('replaceSubjectAndInsert', 'GraphSetIndexStore');
      }
      return this.runMutation('replaceSubjectAndInsert', REPLACE_POLICY, [graphUri], options,
        () => this.inner.replaceSubjectAndInsert!(graphUri, subject, replacementQuads, insertQuads, options));
    });
  }

  /**
   * Runs one write and brings the index up to date with it. A graph that the write leaves unsettled is in doubt, and
   * is read before the next list. A write that names no graph (`undefined`) has the store listed again by the next
   * reader, once, instead of now: a listing for every such write thrashed large stores.
   */
  private async runMutation<T>(
    source: PendingFullRefreshSource, policy: WritePolicy, named: readonly string[] | undefined,
    options: QueryOptions | undefined, execute: () => Promise<T>, changed: (result: T) => boolean = () => true,
  ): Promise<T> {
    if (!this.enabled) return execute();
    // A graph that is never listed has no place in the index.
    const graphs = named?.filter(storeGraphEnumerationVisibility);
    const observation = this.presence.beginOwnAnswer(graphs ?? []);
    let result: T;
    try {
      result = await execute();
    } catch (error) {
      // A rejected write may have committed. Only a not-started outcome
      // bound to this dispatch is clean; a nested post-commit probe is not.
      if (!isStoreOperationNotStarted(error, source)) {
        if (graphs && !policy.relistWhenLost) this.presence.noteUnsettled(new Set(graphs), policy);
        else this.scheduleFullRefresh(source);
      }
      throw error;
    } finally {
      this.presence.end(observation);
    }
    if (!changed(result)) return result;
    if (!graphs) {
      this.scheduleFullRefresh(source);
      return result;
    }
    const settling = this.presence.noteFinished(graphs);
    const { leaves } = policy;
    if (leaves !== undefined) {
      this.settleGraphs(settling, graphs.map((graph) => ({ graph, present: leaves })).filter((answer) => observation.trusts(answer)), source);
    } else {
      const outcome = await this.settleByReading(settling, source, options);
      // This write did commit, so the list is known to be out of date.
      if (outcome === 'unread') this.clearIndex();
      if (outcome === 'overtaken') {
        this.emitDiagnostic({ type: 'probe-retry-exhausted', source, probeCount: MAINTAIN_INDEX_MAX_PROBE_RETRIES });
        this.scheduleFullRefresh(source);
      }
    }
    this.presence.noteUnsettled(settling, policy);
    return result;
  }

  async rfc64AuthorCommitCasV1(
    input: Rfc64AuthorCommitCasInputV1,
    options?: QueryOptions,
  ): Promise<Rfc64AuthorCommitCasResultV1> {
    return runLogicalStoreMutation(this.inner, 'rfc64AuthorCommitCasV1', options, async options => {
      if (typeof this.inner.rfc64AuthorCommitCasV1 !== 'function') {
        throw new UnsupportedTripleStoreCapabilityError(
          'rfc64AuthorCommitCasV1',
          'GraphSetIndexStore',
        );
      }
      const manifest = normalizeRfc64AuthorCommitCasV1(input);
      const source = sourceFromNormalizedRfc64AuthorCommitCasV1(manifest);
      // Prepare every fallible index-maintenance input before dispatch. Once the
      // inner capability reports `committed`, only best-effort observation and
      // index maintenance may remain; malformed caller input must never create a
      // committed backend mutation that this decorator cannot account for.
      const touchedGraphs = [...manifest.touchedGraphs];
      return this.runMutation('rfc64AuthorCommitCasV1', REPLACE_POLICY, touchedGraphs, options,
        () => this.inner.rfc64AuthorCommitCasV1!(source, options), (result) => result !== 'conflict');
    });
  }

  async listGraphs(options?: QueryOptions): Promise<string[]> {
    return [...(await this.readGraphInventory(undefined, options)).graphs];
  }

  async listGraphsSorted(options?: QueryOptions): Promise<SortedGraphCatalog> {
    if (this.enabled) return boundGraphInventory(await this.loadCurrentSortedGraphs(options), options).graphs;
    return createSortedUniqueStringCatalog((await this.readGraphInventory(undefined, options)).graphs.filter(Boolean));
  }

  async listGraphsByPrefix(prefix: string, options?: QueryOptions): Promise<string[]> {
    return [...(await this.readGraphInventory(prefix, options)).graphs];
  }

  async readGraphInventory(prefix: string | undefined, options?: QueryOptions): Promise<MeasuredGraphInventory> {
    // A caller pays for, and is bounded by, what it receives; the full read under it is node work.
    if (!this.enabled) {
      const inventory = prefix === undefined ? await readGraphInventory(this.inner, options) : await readGraphInventoryByPrefix(this.inner, prefix, options);
      return filterGraphInventory(inventory, graph => !isStorageHiddenGraph(graph));
    }
    const inventory = await this.loadCurrentSortedGraphs(options);
    if (prefix === undefined) return boundGraphInventory(inventory, options);
    // A split surrogate need not occupy a contiguous code-point-sorted range.
    if (endsWithHighSurrogate(prefix)) return boundGraphInventory(filterGraphInventory(inventory, graph => graph.startsWith(prefix)), options);
    const matches: string[] = [];
    for (let index = codePointLowerBound(inventory.graphs, prefix); index < inventory.graphs.length; index += 1) {
      const graph = inventory.graphs[index]!;
      if (!graph.startsWith(prefix)) break;
      matches.push(graph);
    }
    return boundGraphInventory(measureGraphInventory(matches), options);
  }

  async deleteBySubjectPrefix(graphUri: string, prefix: string, options?: QueryOptions): Promise<number> {
    return runLogicalStoreMutation(this.inner, 'deleteBySubjectPrefix', options, options =>
      this.runMutation('deleteBySubjectPrefix', DELETE_POLICY, [graphUri], options,
        () => this.inner.deleteBySubjectPrefix(graphUri, prefix, options), this.deleteChanged));
  }

  async countQuads(graphUri?: string, options?: QueryOptions): Promise<number> {
    return this.inner.countQuads(graphUri, options);
  }

  async flush(options?: QueryOptions): Promise<void> {
    await this.inner.flush?.(options);
  }

  async close(): Promise<void> {
    await this.inner.close();
  }

  private async ensureGraphSet(options?: QueryOptions): Promise<ReadonlySet<string>> {
    throwIfAborted(options?.signal);
    if (this.catalog.initialized && !this.pendingFullRefresh && this.revalidateMs > 0) {
      const current = options?.currentCatalog === true;
      const due = this.now() >= (current ? this.nextCurrentRevalidateAt : this.nextRevalidateAt);
      const warm = this.revalidate === 'background' && !current;
      if (due && warm) this.revalidateInBackground();
      if (!due || warm) return this.catalog.current!;
    }
    return raceStoreWorkAgainstAbort(
      this.refreshIndex(
        this.pendingFullRefresh ?? (this.catalog.initialized ? 'revalidate' : 'seed'),
        options,
      ),
      options?.signal,
    );
  }

  /** One background flight; past the internal limit it drops the catalog unless a newer one was published meanwhile, so the next read seeds cold and fails as a seed does. */
  private revalidateInBackground(): void {
    void this.refreshCoordinator.runInBackground(() => this.refreshIndex('revalidate', BACKGROUND_REVALIDATION), (error) => {
      if (isStoreInternalLimitError(error)) this.clearIndex();
    });
  }

  private async refreshIndex(
    source: GraphSetRefreshSource,
    options?: QueryOptions,
  ): Promise<ReadonlySet<string>> {
    const priority = refreshPriority(source, options);
    // A full catalog read is node work under the internal ceiling: one flight for every caller. It carries
    // no caller's signal; each caller races its own cancellation in ensureGraphSet.
    const scanOptions = internalCatalogReadOptions({ ...options, signal: undefined });
    // The coordinator owns the complete promotion policy: lower-priority cold
    // seeds/revalidations cannot capture later normal or ACK readers, while
    // equal/lower-priority callers reuse the best in-flight scan.
    return this.refreshCoordinator.run(priority, async (flight) => {
      try {
        return await this.refreshIndexLoop(source, scanOptions, flight);
      } catch (error: unknown) {
        // A warm revalidation over the internal ceiling fails closed, like a cold seed; any
        // other failed warm revalidation keeps the last catalog (below).
        if (options?.graphInventoryRevision || source !== 'revalidate' || isStoreInternalLimitError(error)) throw error;
        // Cold seeds and mutation-dirty rebuilds are strict correctness paths
        // even if another refresh published in parallel.
        if (!this.catalog.initialized || this.pendingFullRefresh) {
          throw error;
        }
        // A newer promoted refresh already published a usable graph set. Do
        // not let this older failed scan overwrite its healthy schedule with
        // failure backoff.
        if (!this.refreshCoordinator.shouldApplyFailureBackoff(flight)) return this.catalog.current!;
        // Periodic discovery of out-of-contract writers is advisory once the
        // write-through index is warm. Preserve that last known set and back
        // off after a store failure instead of making every graph reader repeat
        // the same expensive scan. Cold seeds and mutation-dirty rebuilds are
        // correctness paths: if either condition applies by the time the scan
        // fails, keep the original strict rejection behavior.
        this.noteRevalidationFailure(error, flight.lastScanSequence);
        return this.catalog.current!;
      }
    }, graphCatalogFlightKey(scanOptions));
  }

  private async refreshIndexLoop(
    source: GraphSetRefreshSource,
    options: QueryOptions | undefined,
    flight: RefreshFlight<ReadonlySet<string>>,
  ): Promise<ReadonlySet<string>> {
    for (;;) {
      const dirtyRebuildSource = this.pendingFullRefresh;
      const isDirtyRebuild = dirtyRebuildSource != null;
      const sourceForScan = dirtyRebuildSource ?? source;
      // #1549: force the bulk full-store `SELECT DISTINCT ?g` rebuild onto the
      // BACKGROUND lane ONLY when it is a DIRTY rebuild (an opaque server-side UPDATE
      // marked the index dirty). Such a rebuild would otherwise inherit an
      // `ack`-priority reader's `options` and run the full scan on the scarce reserved
      // ACK slot, head-of-line-blocking other ACK work. A SEED (cold start) or
      // REVALIDATE refresh is genuinely part of serving the caller — an `ack` read's
      // seed scan SHOULD use the reserved ACK lane — so it keeps the caller's
      // priority/source. Cancellation (`signal`) is preserved either way. (With L1
      // keeping the index warm at source, dirty rebuilds are rare.)
      const scanOptions: QueryOptions | undefined = isDirtyRebuild
        ? { ...options, priority: 'background', source: 'graph-set-index.rebuild' }
        : options;
      const scan = this.refreshCoordinator.beginScan(flight);
      const scanStarted = this.now();
      const listing = this.presence.beginListing();
      let discovered: MeasuredGraphInventory;
      try {
        discovered = await timeGraphCatalogRefresh(graphCatalogRefreshKind(sourceForScan),
          () => readCompleteGraphInventory(this.inner, scanOptions));
        this.revalidateFailure = null;
      } finally {
        this.presence.end(listing);
      }
      const next = new Set(
        discovered.graphs.filter(
          (graph) => Boolean(graph) && !isStorageHiddenGraph(graph),
        ),
      );
      // A write of unknown scope is not in this listing: repeat it. Every other write
      // that finished meanwhile settled its own graphs, so a listing that such writes
      // keep overtaking still ends. A required revision certifies only what the store listed.
      if (listing.discarded) continue;
      if (!listing.applyTo(next) && options?.graphInventoryRevision) continue;
      // Priority promotion intentionally permits overlapping scans. Fence the
      // shared cache by scan start order so an older, slower background response
      // cannot overwrite a later ACK/normal snapshot that already published.
      if (!this.refreshCoordinator.tryPublish(scan)) {
        // Keep retry ownership beside scan-order fencing. A required revision
        // cannot certify a competing publication with different membership.
        if (options?.graphInventoryRevision) continue;
        return this.catalog.current ?? next;
      }
      // This catalog reflects every finished mutation (synchronous since the
      // listing — no await — so a concurrent write can't slip between the check
      // and the clear; an opaque one would have discarded the listing above,
      // preserving the pending refresh source for the next scan attempt).
      this.pendingFullRefresh = null;
      if (isDirtyRebuild) {
        this.emitDiagnostic({
          type: 'dirty-rebuild',
          source: dirtyRebuildSource,
          graphCount: next.size,
        });
      }
      // This listing may have discovered changes made outside this decorator.
      // A probe that started before it must re-read before modifying the catalog.
      this.presence.notePublished(next, listing);
      this.replaceGraphSet(next, sourceForScan, this.now() - scanStarted, options?.graphInventoryRevision);
      return this.catalog.current!;
    }
  }

  private scheduleFullRefresh(source: PendingFullRefreshSource): void {
    this.presence.noteUnscopedWrite();
    this.pendingFullRefresh ??= source;
  }

  /** Reads whether these graphs hold a triple, until a read fails or other writes have overtaken too many of them. */
  private async settleByReading(
    settling: SettlingGraphs, source: GraphSetMutationSource, options: QueryOptions | undefined, inDoubt = false,
  ): Promise<'settled' | 'unread' | 'overtaken'> {
    // hasGraph is the only operation inside this retry boundary. Applying a
    // stable result in this same continuation leaves no await/microtask boundary
    // where a concurrent mutation could contradict it after the check.
    for (let attempt = 0; attempt < MAINTAIN_INDEX_MAX_PROBE_RETRIES; attempt++) {
      // An answer goes to the catalog, or to a listing in flight that will publish one.
      if (!this.catalog.initialized && !this.presence.listing) return 'unread';
      const graphs = [...settling];
      const observation = this.presence.beginRead(graphs);
      try {
        const answers = await Promise.all(graphs.map(async (graph) => ({ graph, present: await this.inner.hasGraph(graph, options) })));
        this.settleGraphs(settling, answers.filter((answer) => observation.trusts(answer)), source, inDoubt);
        if (settling.size === 0) return 'settled';
      } catch {
        return 'unread';
      } finally {
        this.presence.end(observation);
      }
    }
    return 'overtaken';
  }

  /** Reads the graphs that writes left in doubt. Returns whether that settled all of them. */
  private async settleDoubts(options: QueryOptions): Promise<boolean> {
    const graphs = this.presence.inDoubt(this.catalog.current ?? new Set());
    for (let next = 0; next < graphs.length; next += MAX_DOUBTS_READ_AT_ONCE) {
      const settling = new Set(graphs.slice(next, next + MAX_DOUBTS_READ_AT_ONCE));
      if (await this.settleByReading(settling, 'revalidate', options, true) !== 'settled') return false;
    }
    return true;
  }

  private clearIndex(): void {
    this.catalog.clear();
    this.resetRevalidationSchedule();
  }

  private replaceGraphSet(next: Set<string>, source: GraphSetRefreshSource, refreshMs: number, stamp?: QueryOptions['graphInventoryRevision']): void {
    const { added, removed } = this.catalog.replace(next, stamp);
    recordGraphCatalogSize(this.catalog.measure());
    this.revalidateFailureCount = 0;
    this.nextRevalidateAt = this.now() + graphSetRevalidationDelayMs(this.revalidateMs, refreshMs);
    this.nextCurrentRevalidateAt = this.now() + this.revalidateMs;
    if (added.length > 0 || removed.length > 0 || source !== 'seed') {
      this.emit({ type: 'graph-set-revalidated', added, removed, source });
    }
  }

  private noteRevalidationFailure(error: unknown, scan: number): void {
    this.revalidateFailure = { error, scan };
    // revalidateMs=0 is the strict-freshness opt-out from both cached reads and
    // failure backoff: every read must attempt another scan, even after failure.
    if (this.revalidateMs === 0) {
      this.resetRevalidationSchedule();
      return;
    }
    // Cap the exponent before multiplication as an additional overflow guard;
    // the configured maximum is the externally visible bound.
    const exponent = Math.min(this.revalidateFailureCount, 30);
    const delay = Math.min(
      this.revalidateFailureMaxBackoffMs,
      this.revalidateFailureBackoffMs * (2 ** exponent),
    );
    this.revalidateFailureCount++;
    this.nextRevalidateAt = this.now() + delay;
    this.nextCurrentRevalidateAt = this.nextRevalidateAt;
  }

  private resetRevalidationSchedule(): void {
    this.revalidateFailureCount = 0;
    this.nextRevalidateAt = 0;
    this.nextCurrentRevalidateAt = 0;
  }

  /** Answers that hold go to the catalog and to any listing in flight. */
  private settleGraphs(settling: SettlingGraphs, answers: readonly GraphPresence[], source: GraphSetMutationSource, inDoubt = false): void {
    this.presence.noteSettled(settling, answers, inDoubt);
    const { added, removed } = this.catalog.reconcile(answers);
    for (const graph of added) {
      this.emit({ type: 'graph-added', graph, source });
    }
    for (const graph of removed) {
      this.emit({ type: 'graph-removed', graph, source });
    }
  }

  private async loadCurrentSortedGraphs(options?: QueryOptions): Promise<MeasuredGraphInventory<SortedGraphCatalog>> {
    const cameAt = this.refreshCoordinator.lastScan;
    let rounds = 0;
    for (;;) {
      const stamp = options?.graphInventoryRevision;
      let members = stamp && !this.catalog.hasRevision(stamp)
        ? await raceStoreWorkAgainstAbort(this.refreshIndex('revalidate', options), options?.signal)
        : await this.ensureGraphSet(options);
      while (rounds < MAX_DOUBT_ROUNDS_PER_CALLER && this.catalog.current === members && this.presence.inDoubt(members).length > 0) {
        rounds++;
        const priority = options?.priority ?? 'normal';
        const settled = await raceStoreWorkAgainstAbort(this.doubtReads.run(priority,
          () => this.settleDoubts({ priority, source: 'graph-set-index.presence' })), options?.signal);
        if (settled) continue;
        // Only a listing can settle them now. One that began after this caller came has every write it must know of.
        if (this.refreshCoordinator.publishedSince(cameAt)) break;
        const failed = this.revalidateFailure;
        if (stamp || !failed || (failed.scan <= cameAt && this.now() >= this.nextRevalidateAt)) {
          members = await raceStoreWorkAgainstAbort(this.refreshIndex('revalidate', { ...options, ...BACKGROUND_REVALIDATION }), options?.signal);
          if (stamp || !this.revalidateFailure) continue;
        }
        // Neither reads nor listings answer: the last list has to do, but not for a caller that asked for the current one.
        if (options?.currentCatalog) throw this.revalidateFailure!.error;
        break;
      }
      if (stamp && !this.catalog.hasRevision(stamp)) { throwIfAborted(options?.signal); continue; }
      // No async boundary exists between the identity check and projection.
      // If another continuation invalidated/replaced the catalog after
      // ensureGraphSet() resolved, retry instead of manufacturing an empty or
      // stale enumeration from unrelated mutable state.
      const sorted = this.catalog.measuredFor(members);
      if (sorted) return sorted;
      throwIfAborted(options?.signal);
    }
  }

  private emit(event: GraphSetMutationEvent): void {
    try {
      this.onMutation?.(event);
    } catch {
      // Observability hooks must not make already-committed store writes fail.
    }
  }

  private emitDiagnostic(event: GraphSetDiagnosticEvent): void {
    try {
      this.onDiagnostic?.(event);
    } catch {
      // Observability hooks must not make already-committed store writes fail.
    }
  }
}

function positiveFiniteMs(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && (value as number) > 0 ? value as number : fallback;
}

function refreshPriority(
  source: GraphSetRefreshSource,
  options: QueryOptions | undefined,
): StoreWorkPriority {
  return source === 'seed' || source === 'revalidate'
    ? options?.priority ?? 'normal'
    : 'background';
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  throw reason instanceof Error ? reason : new Error(String(reason ?? 'aborted'));
}
