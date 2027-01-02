import type { PreparedSubjectProjection } from './subject-projection.js';
import type { MeasuredGraphInventory } from './graph-inventory-materialization.js';
import { configureStoreGraphCatalogMaxBytes } from './graph-catalog-internal-limit.js';
/**
 * TripleStore — pure SPARQL 1.1 interface for any RDF repository.
 * No vendor-specific methods. Any SPARQL-capable store (Oxigraph, Blazegraph,
 * Neptune, GraphDB, Jena, etc.) can implement this interface.
 */
import { SharedMemoryLiteralBlobStore } from './shared-memory-literal-blob-store.js';
import {
  resolveAdapterOptions,
  resolveLargeLiteralStorageOptions,
  wrapChangelog,
  wrapGraphSetIndex,
  type TripleStoreConfig,
} from './triple-store-composition.js';
import { UnsupportedTripleStoreCapabilityError } from './unsupported-capability-error.js';
import type { StoreOperation } from './store-operation-outcome.js';
import type {
  Rfc64AuthorCommitCasInputV1,
  Rfc64AuthorCommitCasResultV1,
} from './rfc64-author-commit-cas.js';
import type {
  CanonicalAuthorSealStoreRowV1,
  Rfc64SharedProjectionStreamOperationV1,
  Rfc64SemanticReadOperationV1,
} from '@origintrail-official/dkg-core';
import type {
  Rfc64ExactBindingsReadOperationV1,
  Rfc64SemanticReadCapabilityResultV1,
} from './rfc64-exact-bindings-read-capability.js';
import { getManagedOxigraphRuntimeConstructionAuthorityV1 } from './managed-oxigraph-runtime-store.js';
import { guardReadGraphPartition } from './read-graph-partition-store.js';
import { wrapReadGraphLayer } from './read-graph/read-graph-store.js';

import type { AtomicAssetReplacement } from './atomic-asset-group.js';

export interface Quad {
  subject: string;
  predicate: string;
  object: string;
  graph: string;
}

export interface SelectResult {
  type: 'bindings';
  bindings: Array<Record<string, string>>;
  /** SELECT projection reported by the backend when it exposes one. */
  variables?: string[];
}

export interface ConstructResult {
  type: 'quads';
  quads: Quad[];
}

export interface AskResult {
  type: 'boolean';
  value: boolean;
}

export type QueryResult = SelectResult | ConstructResult | AskResult;
export type QueryCancellationMode = 'interruptible' | 'pre-dispatch';
export const STORE_WORK_PRIORITIES = Object.freeze([
  'ack',
  'health',
  'normal',
  'background',
] as const);
export type StoreWorkPriority = (typeof STORE_WORK_PRIORITIES)[number];
export type StoreControlQueue = 'share' | 'publisher' | 'preflight';

export function isStoreWorkPriority(value: unknown): value is StoreWorkPriority {
  return typeof value === 'string'
    && (STORE_WORK_PRIORITIES as readonly string[]).includes(value);
}

export interface StorePressureSnapshot {
  ackInflight: number;
  healthInflight?: number;
  normalInflight: number;
  backgroundInflight: number;
  ackQueued: number;
  healthQueued?: number;
  normalQueued: number;
  backgroundQueued: number;
  maxConcurrent: number;
  ackReservedSlots: number;
  normalReservedSlots?: number;
  healthReservedSlots?: number;
  backgroundReservedSlots?: number;
  /** Operations of the normal lane admitted at once. */
  normalInflightLimit?: number;
  /** Operations of the background lane admitted at once. */
  backgroundInflightLimit?: number;
}

export interface QueryOptions {
  /** Internal durable membership fence: a catalog must have scanned after observing this revision. */
  graphInventoryRevision?: Readonly<{ key: string; revision: string }>;
  /** Wait for a due graph-catalog revalidation even when warm reads normally refresh in the background. */
  currentCatalog?: boolean;
  /** Human-readable caller tag used by adapters for diagnostics/telemetry. */
  source?: string;
  /**
   * Store admission priority. ACK verification uses `ack` so it can bypass
   * queued background scans; liveness probes use `health`; sync/catch-up work
   * may use `background`.
   */
  priority?: StoreWorkPriority;
  /** Control work of this async queue: runs on its own scheduler when that path is on (store-control-path.ts). */
  controlQueue?: StoreControlQueue;
  /**
   * Best-effort caller cancellation. Async backends should reject promptly when
   * aborted; synchronous embedded backends may only observe the signal before
   * dispatching or after returning from their blocking native call.
   */
  signal?: AbortSignal;
  /**
   * Optional cap for one query response. HTTP adapters reject while streaming
   * before JSON/N-Quads materialization; local worker adapters reject before
   * copying a normalized result into the daemon process.
   */
  maxResponseBytes?: number;
  /** Independent bound on hydrated literal bytes; defaults to maxResponseBytes. */
  maxLiteralHydrationBytes?: number;
  /**
   * Named graphs the query must not read: each IRI and every graph below it. The query
   * runs over the default graph and every other visible named graph, replacing any
   * dataset it names. A store that cannot restrict its dataset refuses a non-empty list.
   */
  withheldGraphRoots?: readonly string[];
}

export type TripleStoreQueryOptions = QueryOptions;

/** Optional backend-owned admission spanning a mutation and decorator bookkeeping.
 * Each backend request retains its own scheduler slot. Query options remain
 * telemetry/cancellation values and never confer continuation authority.
 */
export interface LogicalStoreMutationCapability {
  runLogicalMutation<T>(
    operation: StoreOperation,
    options: QueryOptions | undefined,
    work: (options: QueryOptions | undefined) => Promise<T>,
  ): Promise<T>;
}

/**
 * Enforces query maxResponseBytes while reading the response body, before
 * JSON or RDF result materialization. Successful SELECT/ASK/CONSTRUCT/DESCRIBE
 * responses above the supplied byte limit reject with StoreResponseTooLargeError.
 * Error response bodies must also stay bounded before failure formatting.
 */
export interface BoundedQueryResponseCapability {
  readonly queryResponseLimitMode: 'pre-materialization';
  query(sparql: string, options?: QueryOptions): Promise<QueryResult>;
}

export interface Rfc64SharedProjectionStreamCapabilityOptionsV1 {
  /** Gateway-derived minimum of signed, operator, and protocol ceilings. */
  readonly byteCeiling: number;
  readonly signal?: AbortSignal;
}

/**
 * Options for a server-side `update()`. A superset of {@link QueryOptions} with an
 * index-maintenance hint — kept OFF the read-path `QueryOptions` so it can't be set
 * on `listGraphs`/`query` reads where it is meaningless.
 */
export interface UpdateOptions extends QueryOptions {
  /**
   * The named graphs whose membership (existence) this UPDATE may change — the graphs
   * it creates, or empties/drops. When supplied, a graph-set index can maintain itself
   * INCREMENTALLY (a bounded `hasGraph` per graph) instead of marking the whole index
   * dirty and forcing a full `SELECT DISTINCT ?g` rebuild on the next read. Omit it for
   * opaque updates whose affected graphs are not derivable at the call site (those fall
   * back to a lazy full rebuild).
   */
  touchedGraphs?: readonly string[];
  /**
   * Every named graph whose triples this UPDATE may change. A store that holds
   * read graphs refuses an update without it, and an empty list declares that
   * the update changes no graph's triples. Unlike `touchedGraphs`, which names
   * only the graphs whose existence changes, this names every graph written.
   */
  writtenGraphs?: readonly string[];
  /**
   * All that this UPDATE may remove (by graph and subject) and insert, if the caller can say. A store that keeps
   * something by content then forgets only that. Without it, it has to forget everything.
   */
  change?: { readonly removals: readonly { readonly graph: string; readonly subject: string }[]; readonly quads: readonly Quad[] };
}

export interface TripleStore {
  /** Execute a fresh read plan in one admission, at the supplied priority and
   * original deadline. Reads still go through this store's decorators; no
   * authorization or results may be cached by this capability. Implementations
   * serialize underlying reads and retain ownership through cancellation.
   */
  withQueryReadAdmission?<T>(work: () => Promise<T>, options?: QueryOptions): Promise<T>;
  readonly runLogicalMutation?: LogicalStoreMutationCapability['runLogicalMutation'];
  /** Present only when query response limits are enforced before decoding. */
  readonly queryResponseLimitMode?: BoundedQueryResponseCapability['queryResponseLimitMode'];

  /**
   * Whether `query(..., { signal })` can reject while a query is already in
   * flight (`interruptible`) or can only observe cancellation before dispatch
   * and after a blocking call returns (`pre-dispatch`).
   */
  readonly queryCancellation?: QueryCancellationMode;

  /**
   * Optional live pressure snapshot for stores that own or wrap an admission
   * scheduler. ACK deadline diagnostics use this capability instead of
   * reaching into a specific adapter's process-global scheduler.
   */
  getPressureSnapshot?(): StorePressureSnapshot | undefined;

  insert(quads: Quad[], options?: QueryOptions): Promise<void>;
  delete(quads: Quad[], options?: QueryOptions): Promise<void>;
  deleteByPattern(pattern: Partial<Quad>, options?: QueryOptions): Promise<number>;
  /**
   * Delete every matching quad without calculating the exact number removed.
   *
   * Remote SPARQL adapters can execute this as one UPDATE instead of the
   * count-before / update / count-after sequence required by
   * {@link deleteByPattern}. Optional so third-party stores remain compatible;
   * callers should use {@link deleteByPatternWithoutCount}, which falls back to
   * the counted operation when this capability is unavailable.
   */
  deleteByPatternWithoutCount?(
    pattern: Partial<Quad>,
    options?: QueryOptions,
  ): Promise<void>;
  query(sparql: string, options?: QueryOptions): Promise<QueryResult>;
  /** Execute one member of the certified closed RFC-64 exact-bindings union. */
  readonly rfc64ExactBindingsReadCertifiedV1?: boolean;
  rfc64ExactBindingsReadV1?(
    operation: Rfc64ExactBindingsReadOperationV1,
    options?: Pick<QueryOptions, 'signal'>,
  ): Promise<readonly CanonicalAuthorSealStoreRowV1[]>;
  /** Legacy semantic-only capability retained for the V1 compatibility window. */
  readonly rfc64SemanticReadCertifiedV1?: boolean;
  rfc64SemanticReadV1?(
    operation: Rfc64SemanticReadOperationV1,
    options?: Pick<QueryOptions, 'signal'>,
  ): Promise<Rfc64SemanticReadCapabilityResultV1>;
  /** Certified exact, non-materialized RFC-64 shared-projection stream. */
  readonly rfc64SharedProjectionStreamCertifiedV1?: boolean;
  rfc64SharedProjectionStreamV1?(
    operation: Rfc64SharedProjectionStreamOperationV1,
    options: Rfc64SharedProjectionStreamCapabilityOptionsV1,
  ): Promise<AsyncIterable<Uint8Array>>;

  hasGraph(graphUri: string, options?: QueryOptions): Promise<boolean>;
  createGraph(graphUri: string): Promise<void>;
  dropGraph(graphUri: string, options?: QueryOptions): Promise<void>;
  /**
   * Atomically replace one named graph with the supplied complete quad set.
   *
   * Every quad MUST target `graphUri`. On success readers observe the complete
   * new graph (or no graph for an empty set); on failure they observe either the
   * complete prior graph or the complete new graph, never a DROP/INSERT prefix.
   * Optional because third-party adapters may not provide a transactional
   * SPARQL Update boundary. Rootless KA mutation paths require this capability
   * and fail closed when it is unavailable.
   */
  replaceGraph?(graphUri: string, quads: Quad[], options?: QueryOptions): Promise<void>;
  /** One transaction for distinct assertion/metadata pairs. Refusal must precede mutation. */
  replaceAssetGroup?(assets: readonly AtomicAssetReplacement[], options?: QueryOptions): Promise<void>;

  /**
   * Atomically replace one complete named graph and every row for one subject
   * in a second named graph. Implementations MUST guarantee one commit boundary
   * for both replacements; generic update() support is not sufficient.
   */
  replaceGraphAndSubject?(
    graphUri: string,
    graphQuads: Quad[],
    metaGraphUri: string,
    metadataSubject: string,
    metadataQuads: Quad[],
    options?: QueryOptions,
  ): Promise<void>;
  /** Decorators can preserve the typed target of a prepared, single-graph MODIFY. */
  replaceSubjectProjection?(projection: PreparedSubjectProjection, options?: QueryOptions): Promise<void>;

  /**
   * Atomically replace every row for one subject inside a shared named graph,
   * leaving all other subjects in that graph untouched. Implementations MUST
   * guarantee ONE commit boundary, so a concurrent reader observes the subject
   * fully in its prior or its new state, never transiently empty (#1863).
   *
   * STRICT single-subject payload: EVERY quad in `quads` MUST target `graphUri`
   * and carry `subject` as its subject (implementations reject anything else),
   * and `subject` must be a canonical skolem IRI (not a blank node). Co-located
   * writes for another subject (e.g. an immutable request record re-asserted
   * beside a mutable job record) are the caller's own separate write, sequenced
   * so the reader never observes a dangling reference. Optional because generic
   * `update()` support is NOT sufficient — a non-transactional SPARQL endpoint
   * would apply the delete and the insert sequentially — so callers fall back
   * (delete-then-insert) when it is absent or refuses.
   */
  replaceSubject?(
    graphUri: string,
    subject: string,
    quads: Quad[],
    options?: QueryOptions,
  ): Promise<void>;
  /**
   * Replace one subject and add disjoint companion subjects in the same graph
   * in ONE transaction. Companion rows are additive, never replaced. Both groups
   * must be blank-node free and validated before mutation. Unsupported backends
   * refuse before dispatch; execution failures propagate without fallback.
   */
  replaceSubjectAndInsert?(
    graphUri: string,
    subject: string,
    replacementQuads: Quad[],
    insertQuads: Quad[],
    options?: QueryOptions,
  ): Promise<void>;
  /**
   * RFC-64 `SYNC_AUTHOR_COMMIT_CAS_V1`: atomically replace one complete shared
   * projection, its author-seal subject, the guarded author current-head
   * pointer, and bounded mutation/applied-set subjects.
   *
   * Implementations MUST refuse before mutation unless the whole generated
   * update is one backend transaction. `conflict` proves no semantic target was
   * changed; execution failures remain indeterminate and propagate.
   */
  rfc64AuthorCommitCasV1?(
    input: Rfc64AuthorCommitCasInputV1,
    options?: QueryOptions,
  ): Promise<Rfc64AuthorCommitCasResultV1>;
  /** Optional projection of a freshly queried nonempty graph inventory into
   * this store's enumeration visibility. Every decorator must compose its own
   * rules and its inner store's predicate; never unwrap to discover this capability.
   * Absence requires normal filtered enumeration. Visibility changes must obey
   * the same all-writers revision contract as enumeration when revisions exist.
   */
  readonly graphEnumerationVisibility?: (graph: string) => boolean;
  listGraphs(options?: QueryOptions): Promise<string[]>;
  /**
   * Work needed for a prefix inventory. The outermost explicit scope wins.
   * Omit on forwarding decorators to inherit the inner strategy. A legacy
   * backend without a scope is prefix-scoped only if it implements a prefix read.
   */
  readonly graphPrefixReadScope?: 'catalog' | 'prefix';
  /** Measured enumeration: the graphs returned, sized as returned; its full reads run under the internal ceiling. */
  readGraphInventory?(prefix: string | undefined, options?: QueryOptions): Promise<MeasuredGraphInventory>;
  listGraphsByPrefix?(prefix: string, options?: QueryOptions): Promise<string[]>;

  deleteBySubjectPrefix(graphUri: string, prefix: string, options?: QueryOptions): Promise<number>;

  /**
   * Run a SPARQL UPDATE (e.g. a server-side `INSERT { GRAPH dst {…} } WHERE
   * { GRAPH src {…} }` graph-to-graph copy) entirely inside the backend, so
   * terms NEVER get serialized to JS and re-parsed. This is required for any
   * byte-stable copy: the `insert(quads)` path round-trips object terms through
   * `termToString`→`parseTerm`, which doubles backslashes for literals bearing
   * `\`/newline/quote/CR/tab and therefore changes the bytes a content-bound
   * hash (e.g. RS proof leaves) is computed over. Optional: only the embedded
   * `oxigraph` and the `oxigraph-server`/`sparql-http` adapters implement it;
   * callers needing a byte-stable copy MUST guard on its presence and never
   * fall back to `insert(quads)` for already-stored terms.
   */
  update?(sparql: string, options?: UpdateOptions): Promise<void>;
  /** One SPARQL DELETE/INSERT WHERE passed to update() evaluates and commits as one backend transaction. */
  readonly atomicSparqlModify?: true;

  countQuads(graphUri?: string, options?: QueryOptions): Promise<number>;

  /**
   * Force any pending writes to durable storage and resolve only once the
   * persistence step is complete (or no-op for non-persistent backends).
   * Callers that need at-least-once durability for a specific write — e.g.
   * context-graph creation, where the SQLite cache survives crashes but the
   * triple store's debounced flush does not — should `await store.flush?.()`
   * after the relevant `insert(...)` call. Optional so HTTP-backed and
   * memory-only adapters can omit it without breaking the interface.
   */
  flush?(options?: QueryOptions): Promise<void>;

  close(): Promise<void>;
}

/**
 * Public boundary implemented by every TripleStore decorator. Capability
 * discovery may traverse only this accessor; decorator-private fields are not
 * part of the contract.
 */
export interface TripleStoreDecorator extends TripleStore {
  readonly innerStore: TripleStore;
}

/** Resolve one optional capability through the documented decorator chain. */
export function findTripleStoreCapability<T>(
  store: unknown,
  isCapability: (candidate: unknown) => candidate is T,
): T | null {
  let candidate = store;
  const seen = new Set<unknown>();
  for (let depth = 0; candidate && depth < 16; depth += 1) {
    if (isCapability(candidate)) return candidate;
    if (typeof candidate !== 'object' || seen.has(candidate)) return null;
    seen.add(candidate);
    if (!('innerStore' in candidate)) return null;
    candidate = (candidate as { innerStore?: unknown }).innerStore;
  }
  return null;
}

function exposesGraphPrefixRead(store: object): boolean {
  return ('readGraphInventory' in store && typeof store.readGraphInventory === 'function')
    || ('listGraphsByPrefix' in store && typeof store.listGraphsByPrefix === 'function');
}

/** Discover cost through decorators. Execute all reads on the original store. */
export function resolveGraphPrefixReadScope(store: TripleStore): 'catalog' | 'prefix' {
  if (!exposesGraphPrefixRead(store)) return 'catalog';
  const owner = findTripleStoreCapability(store, (entry): entry is Pick<TripleStore, 'graphPrefixReadScope'> => {
    if (typeof entry !== 'object' || entry === null) return false;
    if ('graphPrefixReadScope' in entry && entry.graphPrefixReadScope !== undefined) return true;
    return !('innerStore' in entry) && exposesGraphPrefixRead(entry);
  });
  return owner ? owner.graphPrefixReadScope ?? 'prefix' : 'catalog';
}

/** Discover backend atomicity, but retain the outer mutation and persistence boundaries. */
export function supportsAtomicSparqlModify(store: TripleStore): boolean {
  const owner = findTripleStoreCapability(store, (candidate): candidate is TripleStore =>
    typeof candidate === 'object' && candidate !== null
    && (candidate as Partial<TripleStore>).atomicSparqlModify === true);
  return !!owner && typeof store.update === 'function' && (!owner.flush || typeof store.flush === 'function');
}

/** Keep the outer decorator path, discovering only the backend's lifetime owner. */
export function runLogicalStoreMutation<T>(
  store: unknown, operation: StoreOperation, options: QueryOptions | undefined,
  work: (options: QueryOptions | undefined) => Promise<T>,
): Promise<T> {
  const owner = findTripleStoreCapability(store, (candidate): candidate is LogicalStoreMutationCapability =>
    typeof candidate === 'object' && candidate !== null
      && typeof (candidate as Partial<LogicalStoreMutationCapability>).runLogicalMutation === 'function');
  return owner ? owner.runLogicalMutation(operation, options, work) : work(options);
}

/** Discover response-limit enforcement without bypassing the outer query path. */
export function asBoundedQueryResponseCapability(store: unknown): BoundedQueryResponseCapability | null {
  return findTripleStoreCapability(store, (candidate): candidate is BoundedQueryResponseCapability => (
    typeof candidate === 'object'
    && candidate !== null
    && (candidate as Partial<BoundedQueryResponseCapability>).queryResponseLimitMode === 'pre-materialization'
    && typeof (candidate as Partial<BoundedQueryResponseCapability>).query === 'function'
  ));
}

/**
 * Delete matching quads when the caller does not consume an exact count.
 *
 * The call deliberately stays on the outermost decorator so graph indexes,
 * changelogs, literal translation, and cache invalidation still observe the
 * mutation. Stores that have not implemented the optional fast path retain
 * the old semantics through the counted fallback.
 */
export async function deleteByPatternWithoutCount<Pattern>(
  store: {
    deleteByPattern(pattern: Pattern, options?: QueryOptions): Promise<unknown>;
    deleteByPatternWithoutCount?(
      pattern: Pattern,
      options?: QueryOptions,
    ): Promise<void>;
  },
  pattern: Pattern,
  options?: QueryOptions,
): Promise<void> {
  if (typeof store.deleteByPatternWithoutCount === 'function') {
    await store.deleteByPatternWithoutCount(pattern, options);
    return;
  }
  await store.deleteByPattern(pattern, options);
}

/**
 * Run a server-side update whose affected named graphs are known by the caller.
 * `options.writtenGraphs` names every graph whose triples the update may change:
 * a store that holds read graphs refuses an update without it. `touchedGraphs`
 * names the graphs whose existence it may change, for the graph-set index.
 * Returns `false` when the store does not support `update()` directly, or when
 * a decorator reports that its wrapped store lacks the capability. Genuine
 * update execution errors propagate so feature code cannot mask an outage or
 * partially executed mutation as a compatibility fallback.
 */
export async function tryUpdateWithTouchedGraphs(
  store: TripleStore,
  sparql: string,
  touchedGraphs: readonly string[],
  options: QueryOptions & Pick<UpdateOptions, 'change'> & { readonly writtenGraphs: readonly string[] },
): Promise<boolean> {
  const update = store.update;
  if (typeof update !== 'function') return false;
  try {
    await update.call(store, sparql, { ...options, touchedGraphs });
    return true;
  } catch (error) {
    if (
      error instanceof UnsupportedTripleStoreCapabilityError &&
      error.capability === 'update'
    ) {
      return false;
    }
    throw error;
  }
}

/**
 * Attempt an atomic complete named-graph replacement.
 *
 * `false` means the capability is genuinely unavailable and no mutation was
 * started. Execution failures propagate, including indeterminate remote-store
 * failures, so callers never mistake an outage for a safe compatibility path.
 */
export async function tryReplaceGraphAtomically(
  store: TripleStore,
  graphUri: string,
  quads: Quad[],
  options: QueryOptions = {},
): Promise<boolean> {
  const replaceGraph = store.replaceGraph;
  if (typeof replaceGraph !== 'function') return false;
  try {
    await replaceGraph.call(store, graphUri, quads, options);
    return true;
  } catch (error) {
    if (
      error instanceof UnsupportedTripleStoreCapabilityError &&
      error.capability === 'replaceGraph'
    ) {
      return false;
    }
    throw error;
  }
}

/**
 * Attempt one atomic complete-graph + metadata-subject replacement.
 *
 * `false` is a clean capability refusal raised before mutation. Execution
 * failures propagate because a remote response can be indeterminate.
 */
export async function tryReplaceGraphAndSubjectAtomically(
  store: TripleStore,
  graphUri: string,
  graphQuads: Quad[],
  metaGraphUri: string,
  metadataSubject: string,
  metadataQuads: Quad[],
  options: QueryOptions = {},
): Promise<boolean> {
  const replace = store.replaceGraphAndSubject;
  if (typeof replace !== 'function') return false;
  try {
    await replace.call(
      store,
      graphUri,
      graphQuads,
      metaGraphUri,
      metadataSubject,
      metadataQuads,
      options,
    );
    return true;
  } catch (error) {
    if (
      error instanceof UnsupportedTripleStoreCapabilityError &&
      error.capability === 'replaceGraphAndSubject'
    ) {
      return false;
    }
    throw error;
  }
}

/**
 * Attempt one atomic single-subject replace inside a shared named graph.
 *
 * Returns `false` when the store does not implement `replaceSubject`, or when a
 * decorator reports the wrapped store cannot guarantee it (a clean preflight
 * capability refusal raised before mutation) — the caller then takes its
 * non-atomic delete-then-insert fallback. Genuine execution failures propagate
 * so a caller never mistakes an outage or a partial mutation for "unsupported".
 */
export async function tryReplaceSubjectAtomically(
  store: TripleStore,
  graphUri: string,
  subject: string,
  quads: Quad[],
  options: QueryOptions = {},
): Promise<boolean> {
  const replaceSubject = store.replaceSubject;
  if (typeof replaceSubject !== 'function') return false;
  try {
    await replaceSubject.call(store, graphUri, subject, quads, options);
    return true;
  } catch (error) {
    if (
      error instanceof UnsupportedTripleStoreCapabilityError &&
      error.capability === 'replaceSubject'
    ) {
      return false;
    }
    throw error;
  }
}

/**
 * Attempt the certified RFC-64 author-publication CAS boundary.
 *
 * `null` is a clean capability refusal raised before mutation. A returned
 * `conflict` is also known not to have mutated semantic targets. Every other
 * failure propagates because the backend may have committed before its
 * response was lost.
 */
export async function tryRfc64AuthorCommitCasV1(
  store: TripleStore,
  input: Rfc64AuthorCommitCasInputV1,
  options: QueryOptions = {},
): Promise<Rfc64AuthorCommitCasResultV1 | null> {
  const commit = store.rfc64AuthorCommitCasV1;
  if (typeof commit !== 'function') return null;
  try {
    return await commit.call(store, input, options);
  } catch (error) {
    if (
      error instanceof UnsupportedTripleStoreCapabilityError
      && error.capability === 'rfc64AuthorCommitCasV1'
    ) {
      return null;
    }
    throw error;
  }
}

export type { LargeLiteralStorageConfig, TripleStoreBackend, TripleStoreConfig } from './triple-store-composition.js';

// Backends that talk to a remote SPARQL endpoint over HTTP rather than
// owning local files. The local/external split governs three pieces of
// daemon behaviour:
//   1. Store-size metric — local backends report file bytes, external
//      backends have no file to stat (`getStoreBytes` returns null).
//   2. Chain-reset wipe — local backends `rm` files, external backends
//      issue SPARQL UPDATE (scoped DELETE for operator-provided URLs to
//      avoid clobbering V6/V8 data sharing the instance; DROP ALL only
//      when the namespace is owned by the CLI, signalled via
//      `storeConfig.options.managedByDkg`).
//   3. Boot health check — for external backends, an ASK probe runs at
//      daemon start; an unreachable endpoint exits the daemon with an
//      actionable message rather than booting half-broken.
const EXTERNAL_BACKENDS: ReadonlySet<string> = new Set(['blazegraph', 'sparql-http']);

export function isExternalBackend(backend: string | undefined | null): boolean {
  return typeof backend === 'string' && EXTERNAL_BACKENDS.has(backend);
}

/**
 * Shape-normalised SPARQL endpoint extracted from a TripleStoreConfig.
 *
 * `blazegraph` adapters use a single `options.url`; `sparql-http`
 * adapters use distinct `options.queryEndpoint` / `options.updateEndpoint`
 * with an optional auth header. Callers that need to issue raw SPARQL
 * (chain-reset wipe, boot health check, namespace identity tag) use this
 * helper instead of duplicating the options-shape logic in three places.
 */
export interface SparqlEndpoint {
  queryUrl: string;
  updateUrl: string;
  headers: Record<string, string>;
}

export function getSparqlEndpoint(storeConfig: TripleStoreConfig): SparqlEndpoint {
  if (!isExternalBackend(storeConfig.backend)) {
    throw new Error(
      `getSparqlEndpoint called for non-external backend "${storeConfig.backend}"`,
    );
  }
  const opts = (storeConfig.options ?? {}) as Record<string, unknown>;
  if (storeConfig.backend === 'blazegraph') {
    const url = typeof opts.url === 'string' ? opts.url : '';
    if (!url) {
      throw new Error('blazegraph storeConfig requires options.url');
    }
    return { queryUrl: url, updateUrl: url, headers: {} };
  }
  // sparql-http
  const queryEndpoint = typeof opts.queryEndpoint === 'string' ? opts.queryEndpoint : '';
  if (!queryEndpoint) {
    throw new Error('sparql-http storeConfig requires options.queryEndpoint');
  }
  const updateEndpoint =
    typeof opts.updateEndpoint === 'string' && opts.updateEndpoint
      ? opts.updateEndpoint
      : queryEndpoint;
  const headers: Record<string, string> = {};
  if (typeof opts.auth === 'string' && opts.auth) {
    headers['Authorization'] = opts.auth;
  }
  return { queryUrl: queryEndpoint, updateUrl: updateEndpoint, headers };
}

type AdapterFactory = (
  options?: Record<string, unknown>,
  constructionAuthority?: object,
) => Promise<TripleStore>;

const adapterRegistry = new Map<string, AdapterFactory>();

export function registerTripleStoreAdapter(
  name: string,
  factory: AdapterFactory,
): void {
  adapterRegistry.set(name, factory);
}

export async function createTripleStore(
  config: TripleStoreConfig,
): Promise<TripleStore> {
  const factory = adapterRegistry.get(config.backend);
  if (!factory) throw new Error(`Unknown TripleStore backend: "${config.backend}". Registered: [${[...adapterRegistry.keys()].join(', ')}]`);
  // Before the adapter exists, so its first catalog read is bounded by the configured ceiling.
  if (config.graphCatalog?.maxBytes !== undefined) configureStoreGraphCatalogMaxBytes(config.graphCatalog.maxBytes);
  const constructionAuthority = getManagedOxigraphRuntimeConstructionAuthorityV1(config);
  // The read-graph layer sits directly above the adapter and under the partition guard.
  const adapter = await factory(resolveAdapterOptions(config), constructionAuthority);
  let store: TripleStore;
  try {
    store = guardReadGraphPartition(wrapReadGraphLayer(adapter, config));
  } catch (error) {
    // Construction owns the adapter until it can return a usable store.
    try { await adapter.close(); } catch { /* preserve the construction refusal */ }
    throw error;
  }
  const largeLiteralStorage = resolveLargeLiteralStorageOptions(config);
  const withLargeLiteralStorage = largeLiteralStorage
    ? new SharedMemoryLiteralBlobStore(store, largeLiteralStorage)
    : store;
  const withGraphSetIndex = wrapGraphSetIndex(withLargeLiteralStorage, config);
  // Changelog is the OUTERMOST decorator: it observes logical mutations first,
  // reuses the graph-set index's fast listGraphs() for reconcile, and hides its
  // own reserved graph from everything above.
  return wrapChangelog(withGraphSetIndex, config);
}
