import { dispatchSubjectProjection, PreparedSubjectProjection } from './subject-projection.js';
import { boundGraphInventory, filterGraphInventory, measureGraphInventory, readCompleteGraphInventory, readGraphInventory, readGraphInventoryByPrefix, type MeasuredGraphInventory } from './graph-inventory-materialization.js';
import { graphCatalogFlightKey } from './graph-catalog-flight-key.js';
import { assertGraphCatalogWithinInternalLimit, internalCatalogReadOptions, isStoreInternalLimitError, readCompleteGraphCatalog } from './graph-catalog-internal-limit.js';
import { graphCatalogRefreshKind, recordGraphCatalogSize, timeGraphCatalogRefresh } from './graph-catalog-metrics.js';
import { composeGraphEnumerationVisibility, isStorageHiddenGraph, storeGraphEnumerationVisibility } from './graph-enumeration-visibility.js';
import { namedGraphsFromQuads, endsWithHighSurrogate, normalizeGraphUris, queryOptionsFromUpdateOptions } from "./graph-set-index-utils.js";
import type { AtomicAssetReplacement } from './atomic-asset-group.js';
import type { GraphSetMutationSource, TouchedGraphMutationSource, GraphSetRefreshSource, PendingFullRefreshSource, GraphSetMutationEvent, GraphSetDiagnosticEvent } from './graph-set-index-types.js';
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
import { deleteByPatternWithoutCount, runLogicalStoreMutation } from './triple-store.js';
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
import { GraphPresenceTracker, OwnAnswerProbes, readPresence, type GraphPresence, type SettlingGraphs } from './graph-presence-tracking.js';

export const DEFAULT_GRAPH_SET_REVALIDATE_MS = 30_000;
export const DEFAULT_GRAPH_SET_REVALIDATE_FAILURE_MAX_BACKOFF_MS = 5 * 60_000;
const MIN_GRAPH_SET_REVALIDATE_FAILURE_BACKOFF_MS = 1_000;
// Max times a bounded hasGraph probe is repeated because a concurrent write to the same graph may contradict it.
// After that the index falls back to one O(store) rebuild, or to the own answer of an insert or a drop.
const MAINTAIN_INDEX_MAX_PROBE_RETRIES = 4;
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
  private readonly presence = new GraphPresenceTracker();
  private readonly ownAnswerProbes = new OwnAnswerProbes();
  private readonly refreshCoordinator = new RefreshCoordinator<ReadonlySet<string>>();
  /**
   * Pending full rebuild requested by a mutation whose exact graph effects can't
   * be applied incrementally. The stored source preserves the observer contract
   * while deferring expensive full-store scans until the next graph read.
   */
  private pendingFullRefresh: PendingFullRefreshSource | null = null;

  readonly graphEnumerationVisibility;
  constructor(inner: TripleStore, options: GraphSetIndexStoreOptions = {}) {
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
      this.runSettledMutation('insert', namedGraphsFromQuads(quads), true, options, () => this.inner.insert(quads, options)));
  }

  async delete(quads: Quad[], options?: QueryOptions): Promise<void> {
    return runLogicalStoreMutation(this.inner, 'delete', options, async options => {
      if (!this.enabled) {
        await this.inner.delete(quads, options);
        return;
      }
      await this.inner.delete(quads, options);
      const touched = namedGraphsFromQuads(quads);
      if (touched.length === 0) return;
      await this.maintainTouchedGraphs(touched, 'delete', options);
    });
  }

  async deleteByPattern(pattern: Partial<Quad>, options?: QueryOptions): Promise<number> {
    return runLogicalStoreMutation(this.inner, 'deleteByPattern', options, async options => {
      if (!this.enabled) {
        return this.inner.deleteByPattern(pattern, options);
      }
      const removed = await this.inner.deleteByPattern(pattern, options);
      if (removed <= 0) return removed;
      const graph = pattern.graph;
      if (graph) {
        await this.maintainTouchedGraphs([graph], 'deleteByPattern', options);
      } else {
        // No target graph → can't know which graphs emptied; defer to a single
        // lazy rebuild on the next read instead of a full scan now.
        this.scheduleFullRefresh('deleteByPattern');
      }
      return removed;
    });
  }

  async deleteByPatternWithoutCount(
    pattern: Partial<Quad>,
    options?: QueryOptions,
  ): Promise<void> {
    return runLogicalStoreMutation(this.inner, 'deleteByPattern', options, async options => {
      if (!this.enabled) {
        await deleteByPatternWithoutCount(this.inner, pattern, options);
        return;
      }
      await deleteByPatternWithoutCount(this.inner, pattern, options);
      const graph = pattern.graph;
      if (graph) {
        await this.maintainTouchedGraphs([graph], 'deleteByPattern', options);
      } else {
        // Without an exact count, conservatively invalidate even when the
        // pattern may have matched no rows. This preserves graph membership
        // correctness without reintroducing count-before/count-after scans.
        this.scheduleFullRefresh('deleteByPattern');
      }
    });
  }

  async query(sparql: string, options?: QueryOptions): Promise<QueryResult> {
    if (!this.enabled) {
      return this.inner.query(sparql, options);
    }
    const result = await this.inner.query(sparql, options);
    if (isSparqlUpdateOperation(sparql)) {
      // A SPARQL UPDATE through query() may create/drop named graphs we can't
      // derive incrementally — query() is the READ-path type and carries no
      // index-maintenance hint (that lives on `update(…, UpdateOptions.touchedGraphs)`).
      // Mark dirty for a single lazy rebuild on the next read instead of re-scanning
      // the whole store now (the eager per-UPDATE scan thrashed large stores).
      this.scheduleFullRefresh('query');
    }
    return result;
  }

  async update(sparql: string, options?: UpdateOptions): Promise<void> {
    return runLogicalStoreMutation(this.inner, 'update', options, async scoped => {
      const scopedUpdateOptions: UpdateOptions = { ...options, ...scoped };
      if (typeof this.inner.update !== 'function') {
        throw new UnsupportedTripleStoreCapabilityError('update', 'GraphSetIndexStore');
      }
      if (!this.enabled) {
        await this.inner.update(sparql, scopedUpdateOptions);
        return;
      }
      await this.presence.refill('update', scopedUpdateOptions.touchedGraphs ?? [], () => this.inner.update!(sparql, scopedUpdateOptions));
      // A server-side SPARQL UPDATE (e.g. the RS heal's INSERT…WHERE) can create or
      // drop named graphs the index must learn about. When the caller declares the
      // touched graphs (#1549: RS-heal + agents-meta prune write statically-known
      // URIs), maintain the index INCREMENTALLY — a bounded per-graph `hasGraph`
      // (which correctly handles an ASK-guarded INSERT that matched zero rows) —
      // instead of marking the whole index dirty. That keeps the index warm so
      // graph enumeration stays O(1) rather than forcing a full store scan on the
      // next read. Only opaque updates (no `touchedGraphs`) fall back to the lazy
      // full rebuild.
      if (scopedUpdateOptions?.touchedGraphs) {
        // Normalize the caller-supplied hint once at the boundary (filter falsy +
        // de-dupe), matching the `namedGraphsFromQuads` pattern — keeps the incremental
        // path predictable and avoids repeated `hasGraph` calls on duplicates.
        const touched = normalizeGraphUris(scopedUpdateOptions.touchedGraphs);
        if (touched.length > 0) {
          // Strip the update-only `touchedGraphs` hint before the maintenance READS
          // (`hasGraph`) — it is meaningless on the read path and must not be smuggled
          // through the `QueryOptions` boundary into read-path wrappers/diagnostics.
          const readOptions = queryOptionsFromUpdateOptions(scopedUpdateOptions);
          await this.maintainTouchedGraphs(touched, 'update', readOptions);
          return;
        }
      }
      this.scheduleFullRefresh('update');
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
        this.settleGraphs(this.presence.noteWritten([graphUri]), [answer], 'revalidate');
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
      this.runSettledMutation('dropGraph', [graphUri], false, options, () => this.inner.dropGraph(graphUri, options)));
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
      return this.runReplacementMutation('replaceGraph', [graphUri], options,
        () => this.inner.replaceGraph!(graphUri, quads, options));
    });
  }

  async replaceAssetGroup(assets: readonly AtomicAssetReplacement[], options?: QueryOptions): Promise<void> {
    return runLogicalStoreMutation(this.inner, 'replaceAssetGroup', options, async options => {
      if (!this.inner.replaceAssetGroup) throw new UnsupportedTripleStoreCapabilityError('replaceAssetGroup', 'group-decorator');
      try { await this.inner.replaceAssetGroup(assets, options); }
      catch (error) {
        if (!isStoreOperationNotStarted(error, 'replaceAssetGroup')) this.scheduleFullRefresh('replaceAssetGroup');
        throw error;
      }
      if (!this.enabled) return;
      await this.maintainTouchedGraphs([...new Set(assets.flatMap(a => [a.graphUri, a.metaGraphUri]))], 'replaceAssetGroup', options);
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
      try {
        await this.inner.replaceGraphAndSubject(
          graphUri,
          graphQuads,
          metaGraphUri,
          metadataSubject,
          metadataQuads,
          options,
        );
      } catch (error) {
        if (!isStoreOperationNotStarted(error, 'replaceGraphAndSubject')) {
          this.scheduleFullRefresh('replaceGraphAndSubject');
        }
        throw error;
      }
      if (!this.enabled) return;
      await this.maintainTouchedGraphs(
        [graphUri, metaGraphUri],
        'replaceGraphAndSubject',
        options,
      );
    });
  }

  async replaceSubjectProjection(projection: PreparedSubjectProjection, options?: QueryOptions): Promise<void> {
    const { graph } = PreparedSubjectProjection.read(projection);
    return runLogicalStoreMutation(this.inner, 'update', options, scoped =>
      this.runReplacementMutation('update', [graph], scoped,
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
      return this.runReplacementMutation('replaceSubject', [graphUri], options,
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
      return this.runReplacementMutation('replaceSubjectAndInsert', [graphUri], options,
        () => this.inner.replaceSubjectAndInsert!(graphUri, subject, replacementQuads, insertQuads, options));
    });
  }

  private async runReplacementMutation(
    operation: 'replaceGraph' | 'replaceSubject' | 'replaceSubjectAndInsert' | 'update',
    touchedGraphs: string[],
    options: QueryOptions | undefined,
    execute: () => Promise<void>,
  ): Promise<void> {
    if (!this.enabled) {
      await execute();
      return;
    }
    try {
      await execute();
    } catch (error) {
      // A rejected replacement may have committed. Only a not-started outcome
      // bound to this dispatch is clean; a nested post-commit probe is not.
      if (!isStoreOperationNotStarted(error, operation)) {
        this.scheduleFullRefresh(operation);
      }
      throw error;
    }
    await this.maintainTouchedGraphs(touchedGraphs, operation, options);
  }

  /**
   * A write that leaves each of its graphs with a triple (an insert) or without one (a drop). It reads only the
   * graphs that another write may have emptied or refilled meanwhile: the store alone knows which came last.
   */
  private async runSettledMutation(
    source: 'insert' | 'dropGraph', written: string[], present: boolean,
    options: QueryOptions | undefined, execute: () => Promise<void>,
  ): Promise<void> {
    if (!this.enabled) return execute();
    const graphs = written.filter(storeGraphEnumerationVisibility);
    const observation = this.presence.beginOwnAnswer(graphs);
    try {
      await (present ? this.presence.refill('insert', graphs, execute) : execute());
    } finally {
      this.presence.end(observation);
    }
    const settling = this.presence.noteWritten(graphs);
    this.settleGraphs(settling, graphs.map((graph) => ({ graph, present })).filter((answer) => observation.trusts(answer)), source);
    if (settling.size > 0) await this.maintainStableGraphPresence(settling, source, options);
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
      if (!this.enabled) return this.inner.rfc64AuthorCommitCasV1(source, options);
      // Prepare every fallible index-maintenance input before dispatch. Once the
      // inner capability reports `committed`, only best-effort observation and
      // index maintenance may remain; malformed caller input must never create a
      // committed backend mutation that this decorator cannot account for.
      const touchedGraphs = [...manifest.touchedGraphs];
      let result: Rfc64AuthorCommitCasResultV1;
      try {
        result = await this.inner.rfc64AuthorCommitCasV1(source, options);
      } catch (error) {
        if (!isStoreOperationNotStarted(error, 'rfc64AuthorCommitCasV1')) {
          this.scheduleFullRefresh('rfc64AuthorCommitCasV1');
        }
        throw error;
      }
      if (result === 'conflict') return result;
      await this.maintainTouchedGraphs(
        touchedGraphs,
        'rfc64AuthorCommitCasV1',
        options,
      );
      return result;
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
    return runLogicalStoreMutation(this.inner, 'deleteBySubjectPrefix', options, async options => {
      if (!this.enabled) {
        return this.inner.deleteBySubjectPrefix(graphUri, prefix, options);
      }
      const removed = await this.inner.deleteBySubjectPrefix(graphUri, prefix, options);
      if (removed <= 0) return removed;
      await this.maintainTouchedGraphs([graphUri], 'deleteBySubjectPrefix', options);
      return removed;
    });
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
        this.noteRevalidationFailure();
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
      this.replaceGraphSet(next, sourceForScan, this.now() - scanStarted, options?.graphInventoryRevision);
      return this.catalog.current!;
    }
  }

  private scheduleFullRefresh(source: PendingFullRefreshSource): void {
    this.presence.noteUnscopedWrite();
    this.pendingFullRefresh ??= source;
  }

  private async maintainStableGraphPresence(
    settling: SettlingGraphs,
    source: TouchedGraphMutationSource,
    options?: QueryOptions,
  ): Promise<void> {
    const ownAnswer = source === 'insert' || source === 'dropGraph';
    // An answer goes to the catalog, or to a listing in flight that will publish one. An insert or a drop sends no
    // read for a catalog that the next reader rebuilds anyway.
    const wanted = () => this.presence.listing || (this.catalog.initialized && !(ownAnswer && this.pendingFullRefresh));
    // hasGraph is the only operation inside this retry boundary. Applying a
    // stable result in this same continuation leaves no await/microtask boundary
    // where a concurrent mutation could contradict it after the check.
    for (let attempt = 0; attempt <= MAINTAIN_INDEX_MAX_PROBE_RETRIES && wanted(); attempt++) {
      const exhausted = attempt === MAINTAIN_INDEX_MAX_PROBE_RETRIES;
      if (exhausted) {
        this.emitDiagnostic({ type: 'probe-retry-exhausted', source, probeCount: attempt });
        if (!ownAnswer) return this.scheduleFullRefresh(source);
      }
      const graphs = [...settling];
      const observation = this.presence.beginRead(graphs);
      try {
        const probe = (graph: string) => this.inner.hasGraph(graph, options);
        const answers = await (ownAnswer ? this.ownAnswerProbes.readPresence(exhausted ? [] : graphs, probe) : readPresence(graphs, probe));
        if (!wanted()) continue;
        this.settleGraphs(settling, answers.filter((answer) => observation.trusts(answer)), source);
        if (answers.length < graphs.length) {
          // An insert or a drop has its own answer, so probes that fail or are always overtaken are not worth a full
          // listing. Until the next one, list what was inserted: an empty graph is harmless, a missing one hides data.
          const unread = graphs.filter((graph) => !answers.some((answer) => answer.graph === graph));
          if (source === 'insert') this.applyToCatalog(unread.map((graph) => ({ graph, present: true })), source);
          this.presence.noteUnread(settling, source !== 'insert');
          for (const graph of unread) settling.delete(graph);
        }
        if (settling.size === 0) return;
      } catch {
        this.clearIndex();
        break;
      } finally {
        this.presence.end(observation);
      }
    }
    // The effect on these graphs was not read. A later listing finds it; an answer given before it may not hold.
    this.presence.noteUnread(settling, source !== 'insert');
  }

  private clearIndex(): void {
    this.catalog.clear();
    this.resetRevalidationSchedule();
  }

  private replaceGraphSet(next: Set<string>, source: GraphSetRefreshSource, refreshMs: number, stamp?: QueryOptions['graphInventoryRevision']): void {
    // A fresh catalog may have discovered changes made outside this decorator.
    // A probe that started before it must re-read before modifying that catalog.
    this.presence.notePublished(next);
    const { added, removed } = this.catalog.replace(next, stamp);
    recordGraphCatalogSize(this.catalog.measure());
    this.revalidateFailureCount = 0;
    this.nextRevalidateAt = this.now() + graphSetRevalidationDelayMs(this.revalidateMs, refreshMs);
    this.nextCurrentRevalidateAt = this.now() + this.revalidateMs;
    if (added.length > 0 || removed.length > 0 || source !== 'seed') {
      this.emit({ type: 'graph-set-revalidated', added, removed, source });
    }
  }

  private noteRevalidationFailure(): void {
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

  /** Answers that hold for graphs a write has yet to settle: they go to the catalog and to any listing in flight. */
  private settleGraphs(settling: SettlingGraphs, answers: readonly GraphPresence[], source: GraphSetMutationSource): void {
    for (const { graph } of answers) settling.delete(graph);
    this.presence.noteSettled(answers);
    this.applyToCatalog(answers, source);
  }

  private applyToCatalog(answers: readonly GraphPresence[], source: GraphSetMutationSource): void {
    const { added, removed } = this.catalog.reconcile(answers);
    for (const graph of added) {
      this.emit({ type: 'graph-added', graph, source });
    }
    for (const graph of removed) {
      this.emit({ type: 'graph-removed', graph, source });
    }
  }

  private async loadCurrentSortedGraphs(options?: QueryOptions): Promise<MeasuredGraphInventory<SortedGraphCatalog>> {
    for (;;) {
      const stamp = options?.graphInventoryRevision;
      const members = stamp && !this.catalog.hasRevision(stamp)
        ? await raceStoreWorkAgainstAbort(this.refreshIndex('revalidate', options), options?.signal)
        : await this.ensureGraphSet(options);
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

  private async maintainTouchedGraphs(
    graphs: string[],
    source: TouchedGraphMutationSource,
    options?: QueryOptions,
  ): Promise<void> {
    // A graph that is never listed has no place in the index.
    const settling = this.presence.noteWritten(graphs.filter(storeGraphEnumerationVisibility));
    await this.maintainStableGraphPresence(settling, source, options);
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
