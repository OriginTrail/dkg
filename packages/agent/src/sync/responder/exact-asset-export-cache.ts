import { createEncodedResponseLease } from './encoded-response-lease.js';
import type { PreparedContentCache } from './prepared-content-cache.js';
import { EXACT_EXPORT_METADATA_OPERATION, EXACT_EXPORT_PAYLOAD_OPERATION, pause,
  retryExactMetadataAdmission, retryExactPayloadAdmission, type ExactExportReadPriority } from './exact-metadata-admission.js';
import { assertSafeIri, compareCodePoint, contextGraphMetaGraphUri } from '@origintrail-official/dkg-core';
import {
  StoreResponseTooLargeError,
  ExactGraphReadError,
  asGraphWriteRevisionSource,
  supportsBoundedExactGraphExport,
  readBoundedGraphPayload,
  type TripleStore,
} from '@origintrail-official/dkg-storage';
import {
  computeFlatKCRootV10,
  type ConfirmedGraphKnowledgeAssetMetadataEnvelope,
} from '@origintrail-official/dkg-publisher';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { SyncRow } from './snapshot-cache.js';
import { SyncRowSnapshotBudgetError, type SyncResponderSnapshotBudget } from './snapshot-budget.js';
import { observeExactBatch } from '../exact-batch-observation.js';
import { EXACT_BATCH_MAX_FRAME_BYTES } from '../exact-batch-stream-contract.js';
import {
  EXACT_SYNC_GZIP_ENCODING,
  EXACT_SYNC_GZIP_MAX_COMPRESSED_BYTES,
  EXACT_SYNC_GZIP_MAX_INFLATED_BYTES,
  encodeNegotiatedExactSyncResponse,
} from '../wire-compression.js';
import { serializeResponderRows } from './row-serialization.js';
import { parseResponderAssetMetadata, type ResponderAssetMetadata, type ResponderAssetMetadataBinding } from './asset-metadata.js';

/** Separate from the broad snapshot loader: unsigned public hints cannot raise these. */
export const EXACT_ASSET_EXPORT_MAX_ROWS = 16_384;
export const EXACT_ASSET_EXPORT_MAX_STORE_BYTES = 8 * 1024 * 1024;
export const EXACT_ASSET_EXPORT_MAX_HEAP_BYTES = 32 * 1024 * 1024;
export const EXACT_ASSET_EXPORT_CANONICAL_BYTES = 4 * 1024 * 1024;
const BUILD_RESERVATION_BYTES = 80 * 1024 * 1024;
// Two UTF-16 serialization copies, encoded bytes and the codec's owned input;
// retain this through the physical encoder and final metadata fence.
const RESPONSE_RESERVATION_BYTES = 96 * 1024 * 1024;
const METADATA_MAX_ROWS = 128;
const METADATA_MAX_BYTES = 64 * 1024;
/**
 * A check looks again when something was written meanwhile, each time after one of these pauses.
 * At the end of a publish the writes follow each other for a few tenths of a second.
 */
const CURRENT_CHECK_PAUSES_MS = [10, 20, 40, 80, 160, 320, 640];
const ENCODER = new TextEncoder();
// Compressed performance copies share the ordinary responder budget. These
// bounds are local construction limits, never unsigned request allowances.
export const EXACT_ASSET_ENCODED_CACHE_MAX_BYTES = 192 * 1024 * 1024;
export const EXACT_ASSET_ENCODED_CACHE_MAX_ENTRIES = 1_024;
export const EXACT_ASSET_ENCODED_CACHE_TTL_MS = 6 * 60 * 60 * 1_000;
const ENCODED_ENTRY_OVERHEAD_BYTES = 4_096;
const ENCODED_CACHE_FORMAT = 'exact-asset-body-nquads-v1';

export interface ExactAssetExportLease {
  readonly rows: readonly SyncRow[];
  readonly identity: string;
  /** Observational count for this successful lease; absent on custom fixtures. */
  readonly wholePayloadExports?: 0 | 1;
  /** Source/metadata fence after the handler's last asynchronous encoding boundary. */
  assertCurrent(): Promise<void>;
  /** The handler holds the charge through serialization and physical compression. */
  release(): void;
}

export interface ExactAssetEncodedExportLease {
  /** Response-owned bounded META bytes from the same initial snapshot as the body. */
  readonly metadata: Uint8Array;
  /** Response-owned bytes. Mutating them cannot change the retained copy. */
  readonly body: Uint8Array;
  readonly plainBytes: number;
  readonly identity: string;
  readonly wholePayloadExports: 0 | 1;
  /** Local observation only; a warm copy performs no serialization/codec. */
  readonly encodingDurationMs: number;
  /** Fresh full metadata before ASSET_END. A write to the store meanwhile also asks about the graph again. */
  assertCurrent(): Promise<void>;
  release(): void;
}

export type ExactAssetExportStage = 'export-metadata-before' | 'export-metadata-admission-retry' | 'export-store-payload-query'
  | 'export-payload-admission-retry' | 'export-canonical-preparation-root' | 'export-metadata-after';

export interface ExactAssetExportRequest {
  /** Local admitted exports use normal capacity; other readers remain background. */
  readonly readPriority?: ExactExportReadPriority;
  readonly contextGraphId: string;
  readonly assetUal: string;
  readonly graph: string;
  readonly expectedRows: number;
  readonly expectedIdentity?: string;
  readonly signal?: AbortSignal;
  /** Optional local observation; never controls export ownership or proof. */
  readonly onStage?: (stage: ExactAssetExportStage, durationMs: number) => unknown;
  /** Request-scoped bounded reason; never exposes a selector or budget key. */
  readonly onFallback?: (reason: ExactAssetExportFallbackReason, budgetReason?: SyncRowSnapshotBudgetError['reason']) => unknown;
  /**
   * Trusted local authority read: is the graph public? It decides two things.
   * Legacy metadata with no KA accessPolicy is served only with it, and every
   * fence reads it again; explicit policy or private commitments can never use
   * this exception. And a write to the graph's metadata or to the asset makes
   * the fence ask and look again. Without it, any such write ends the lease.
   */
  readonly checkGraphPublic?: () => Promise<boolean>;
}

/** Encoded exports derive graph/count/identity from their own bounded metadata read. */
export type ExactAssetEncodedExportRequest = Omit<ExactAssetExportRequest, 'graph' | 'expectedRows' | 'expectedIdentity'>;

export interface ExactAssetExportCache {
  /** null is a resource/capability refusal; the existing conservative reader remains available. */
  acquire(request: ExactAssetExportRequest): Promise<ExactAssetExportLease | null>;
  /** Experimental batch only; legacy row export ownership remains unchanged. */
  acquireEncoded(request: ExactAssetEncodedExportRequest): Promise<ExactAssetEncodedExportLease | null>;
  stats(): Readonly<{
    exports: number;
    cacheHits: number;
    encodedCacheHits: number;
    preparedCacheHits: number;
    encodedCacheEntries: number;
    encodedCacheBytes: number;
    fallbacks: Readonly<Partial<Record<ExactAssetExportFallbackReason, number>>>;
  }>;
}

export type ExactAssetExportFallbackReason = 'store-capability' | 'row-profile'
  | 'metadata-profile' | 'non-public' | 'private-commitments' | 'blank-nodes'
  | 'heap-profile' | 'canonical-byte-profile' | 'store-byte-profile'
  | 'build-admission' | 'response-admission';

interface ExportEntry {
  readonly id: symbol;
  readonly key: string;
  readonly rows: readonly SyncRow[];
  readonly identity: string;
  readonly heapBytes: number;
  readonly cachedAt: number;
  active: number;
}

interface VerifiedMetadata {
  readonly identity: string;
  /** Absent: the asset has no access settings of its own, so only the graph says that it is public. */
  readonly accessPolicy: 'public' | 'absent';
  readonly envelope: ConfirmedGraphKnowledgeAssetMetadataEnvelope;
  readonly metaGraph: string;
  readonly bindings: readonly ResponderAssetMetadataBinding[];
}

interface SourceRevision {
  readonly metaGraph: string;
  /** The store's write counters for the asset's graph and the whole graph's metadata. Null: it keeps none. */
  readonly key: string | null;
  readonly reusable: boolean;
}

/** The store when a request began, and what a write after that means for the copies. */
interface ExportSource extends SourceRevision {
  /** With somebody to ask, a write is a reason to look again. Otherwise it ends the copy. */
  readonly checkGraphPublic: ExactAssetExportRequest['checkGraphPublic'];
  /** The counters in the key of an encoded copy. Null: the copy is also found after a write. */
  readonly encodedRevision: string | null;
}

interface EncodedEntry {
  readonly id: symbol;
  readonly key: string;
  readonly body: Uint8Array;
  readonly digest: string;
  readonly plainBytes: number;
  readonly identity: string;
  readonly heapBytes: number;
  lastUsedAt: number;
  active: number;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error('Exact asset export cancelled'), { name: 'AbortError' });
}

function changed(): Error {
  return Object.assign(new Error('Sync session exact asset export expired: metadata or source changed before page completion'), {
    code: 'SYNC_EXACT_EXPORT_CHANGED',
  });
}

function invalid(): Error {
  return Object.assign(new Error('Exact asset export does not match its confirmed count or Merkle root'), {
    code: 'SYNC_EXACT_EXPORT_INVALID',
  });
}

/** An absent confirmed envelope cannot be served by the exact profile. */
export class ExactBatchAssetMissingError extends Error {
  readonly code = 'SYNC_EXACT_ASSET_MISSING';
  constructor() { super('Exact asset has no confirmed export envelope'); }
}

function compareRows(a: SyncRow, b: SyncRow): number {
  return compareCodePoint(a.s, b.s) || compareCodePoint(a.p, b.p) || compareCodePoint(a.o, b.o);
}

/**
 * Bounded, per-KA export. Cached rows are performance data, never chain authority.
 * The legacy row path recomputes every page on stores lacking stable revisions.
 * The experimental encoded path may retain an earlier root-verified immutable
 * assertion copy, always fenced by fresh full public metadata. Neither copy
 * establishes chain authority or proves present physical DATA.
 */
export function createBoundedExactAssetExportCache(params: {
  readonly store: TripleStore;
  readonly budget: SyncResponderSnapshotBudget;
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  /** Test/operator construction may shrink, never raise, encoded retention. */
  readonly preparedContentCache?: PreparedContentCache;
  readonly encodedTtlMs?: number;
  readonly encodedMaxEntries?: number;
  readonly encodedMaxBytes?: number;
}): ExactAssetExportCache {
  const { store, budget } = params;
  const ttlMs = params.ttlMs ?? 60_000;
  const maxEntries = params.maxEntries ?? 8;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || !Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError('Exact asset export cache limits must be positive safe integers');
  }
  const revisions = asGraphWriteRevisionSource(store);
  const cache = new Map<string, ExportEntry>();
  const encodedCache = new Map<string, EncodedEntry>();
  const encodedTtlMs = params.encodedTtlMs ?? EXACT_ASSET_ENCODED_CACHE_TTL_MS;
  const encodedMaxEntries = params.encodedMaxEntries ?? EXACT_ASSET_ENCODED_CACHE_MAX_ENTRIES;
  const encodedMaxBytes = params.encodedMaxBytes ?? EXACT_ASSET_ENCODED_CACHE_MAX_BYTES;
  for (const [value, limit] of [
    [encodedTtlMs, EXACT_ASSET_ENCODED_CACHE_TTL_MS],
    [encodedMaxEntries, EXACT_ASSET_ENCODED_CACHE_MAX_ENTRIES],
    [encodedMaxBytes, EXACT_ASSET_ENCODED_CACHE_MAX_BYTES],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1 || value > limit) {
      throw new RangeError('Exact asset encoded cache limits must be positive bounded safe integers');
    }
  }
  let encodedCacheBytes = 0;
  const canReadWholeAsset = supportsBoundedExactGraphExport(store);
  let exports = 0;
  let cacheHits = 0;
  let encodedCacheHits = 0;
  let preparedCacheHits = 0;
  const fallbacks: Partial<Record<ExactAssetExportFallbackReason, number>> = {};
  const refuse = (
    reason: ExactAssetExportFallbackReason,
    request: ExactAssetEncodedExportRequest,
    budgetReason?: SyncRowSnapshotBudgetError['reason'],
  ): null => {
    fallbacks[reason] = (fallbacks[reason] ?? 0) + 1;
    observeExactBatch(() => request.onFallback?.(reason, budgetReason));
    return null;
  };

  const discard = (entry: ExportEntry) => {
    if (entry.active !== 0) return false;
    if (cache.get(entry.key) === entry) cache.delete(entry.key);
    budget.remove(entry.id);
    return true;
  };
  const prune = () => {
    for (const entry of cache.values()) {
      if (Date.now() - entry.cachedAt >= ttlMs) discard(entry);
    }
    while (cache.size > maxEntries) {
      const idle = [...cache.values()].find((entry) => entry.active === 0);
      if (!idle || !discard(idle)) break;
    }
  };
  const reserve = (id: symbol, key: string, rows: number, bytesEstimate: number, onEvict: () => void) => {
    try {
      budget.admit({ id, key, rows, bytesEstimate, phase: 'durable_data', onEvict });
      return null;
    } catch (error) {
      if (error instanceof SyncRowSnapshotBudgetError) return error;
      throw error;
    }
  };

  const reserveResponseLease = (entry: Pick<ExportEntry, 'id' | 'key' | 'active'>, responseId: symbol) => {
    budget.touch(entry.id);
    const rejected = reserve(responseId, `${entry.key}:response`, 0, RESPONSE_RESERVATION_BYTES, () => {});
    if (rejected) {
      if (entry.active === 0) budget.release(entry.id);
      return rejected;
    }
    entry.active += 1;
    let released = false;
    return {
      get released() { return released; },
      release(retainIdleEntry: () => boolean) {
        if (released) return;
        released = true;
        budget.remove(responseId);
        entry.active -= 1;
        // Retention policy belongs to the row or encoded cache caller.
        if (entry.active === 0 && retainIdleEntry()) budget.release(entry.id);
      },
    };
  };

  /**
   * The asset's metadata as the store has it now. With the identity of an earlier read, all of
   * it has to be the same: its content, its access settings and whether it is confirmed.
   */
  const readProfile = async (
    request: ExactAssetEncodedExportRequest,
    expectedIdentity?: string,
  ): Promise<ResponderAssetMetadata | null> => {
    throwIfAborted(request.signal);
    const metaGraph = contextGraphMetaGraphUri(request.contextGraphId);
    let result;
    try { result = await retryExactMetadataAdmission(() => store.query(`
      SELECT ?predicate ?object WHERE {
        GRAPH <${assertSafeIri(metaGraph)}> { <${assertSafeIri(request.assetUal)}> ?predicate ?object }
      } LIMIT ${METADATA_MAX_ROWS + 1}
    `, {
      source: EXACT_EXPORT_METADATA_OPERATION, priority: request.readPriority ?? 'background',
      signal: request.signal, maxResponseBytes: METADATA_MAX_BYTES,
    }), request.signal, waitMs => observeExactBatch(() => request.onStage?.('export-metadata-admission-retry', waitMs)), request.readPriority); } catch (error) {
      if (error instanceof StoreResponseTooLargeError) {
        if (expectedIdentity !== undefined) throw changed();
        return refuse('metadata-profile', request);
      }
      throw error;
    }
    throwIfAborted(request.signal);
    if (result.type !== 'bindings' || result.bindings.length > METADATA_MAX_ROWS) {
      if (expectedIdentity !== undefined) throw changed();
      return refuse('metadata-profile', request);
    }
    const metadata = parseResponderAssetMetadata(result.bindings,
      { contextGraphId: request.contextGraphId, ual: request.assetUal });
    if (!metadata) {
      if (expectedIdentity !== undefined) throw changed();
      throw invalid();
    }
    // A retained export must never silently downgrade into the paged fallback
    // after its metadata changes, including a new private/over-limit profile.
    if (expectedIdentity !== undefined && metadata.identity !== expectedIdentity) throw changed();
    return metadata;
  };

  /** Reads the metadata for a new copy, and decides whether the asset may be served. */
  const readMetadata = async (
    request: ExactAssetEncodedExportRequest,
    expected?: Pick<ExactAssetExportRequest, 'graph' | 'expectedRows' | 'expectedIdentity'>,
  ): Promise<VerifiedMetadata | null> => {
    const metadata = await readProfile(request, expected?.expectedIdentity);
    if (!metadata) return null;
    const { identity, confirmed: parsed } = metadata;
    if (parsed.state !== 'confirmed') {
      if (parsed.state === 'absent' && expected === undefined) {
        throw new ExactBatchAssetMissingError();
      }
      throw invalid();
    }
    if (metadata.accessPolicy !== 'public') {
      if (metadata.accessPolicy !== 'absent' || parsed.envelope.privateTripleCount !== 0
        || !request.checkGraphPublic || (await request.checkGraphPublic()) !== true) {
        return refuse('non-public', request);
      }
      // Authorization is mandatory control flow, never an observation. Its
      // rejection propagates, and cancellation cannot turn it into a grant.
      throwIfAborted(request.signal);
    }
    if (parsed.envelope.privateTripleCount !== 0) return refuse('private-commitments', request);
    if (expected && (parsed.envelope.assertionGraph !== expected.graph || parsed.envelope.publicTripleCount !== expected.expectedRows)) {
      throw changed();
    }
    return { identity, accessPolicy: metadata.accessPolicy, envelope: parsed.envelope,
      metaGraph: contextGraphMetaGraphUri(request.contextGraphId), bindings: metadata.bindings };
  };

  const sourceRevision = (graph: string, metaGraph: string): SourceRevision => {
    if (!revisions) return { metaGraph, key: null, reusable: true };
    const meta = revisions.getWriteRevision(metaGraph);
    const body = revisions.getWriteRevision(graph);
    // An indeterminate remote write never proves quiescence. Keep its token
    // as a local-write fence, but only fresh count/root-verified assertion
    // bytes may be served: neither row nor encoded caches may replay it.
    return { metaGraph, key: JSON.stringify([meta.generation, body.generation, meta.stable, body.stable]),
      reusable: meta.stable && body.stable };
  };
  /** The only place that decides what a write means. The key and the fence below go by it. */
  const captureSource = (request: ExactAssetExportRequest, metaGraph: string): ExportSource => {
    const { checkGraphPublic } = request, revision = sourceRevision(request.graph, metaGraph);
    return { ...revision, checkGraphPublic, encodedRevision: checkGraphPublic ? null : revision.key };
  };
  const writtenSince = (request: ExactAssetExportRequest, source: SourceRevision): boolean => (
    sourceRevision(request.graph, source.metaGraph).key !== source.key
  );
  /**
   * A copy was checked against the root in the asset's metadata. It is current while that
   * metadata is the same, which is read afresh here, and while the graph is public. The
   * write counters cannot decide it: they also move when the node publishes another asset
   * or signs a confirmation. They tell when to ask about the graph again, and whether both
   * answers belong together: after a write between them, both are asked for once more. An
   * asset without access settings of its own is asked for every time.
   */
  const assertSourceCurrent = async (request: ExactAssetExportRequest, metadata: VerifiedMetadata, source: ExportSource): Promise<void> => {
    const { checkGraphPublic } = source;
    if (!checkGraphPublic) {
      // Nobody can say whether the graph is still public, so any write ends the copy.
      await readProfile(request, metadata.identity);
      if (writtenSince(request, source)) throw changed();
      return;
    }
    for (let look = 0; look <= CURRENT_CHECK_PAUSES_MS.length; look += 1) {
      if (look > 0) await pause(CURRENT_CHECK_PAUSES_MS[look - 1]!, request.signal);
      const start = sourceRevision(request.graph, source.metaGraph);
      if ((metadata.accessPolicy === 'absent' || start.key !== source.key) && (await checkGraphPublic()) !== true) throw changed();
      await readProfile(request, metadata.identity);
      if (!writtenSince(request, start)) { observeExactBatch(() => request.onStage?.(`looks-${look + 1}-${start.key === source.key ? 'quiet' : 'written'}` as never, 0)); return; }
    }
    observeExactBatch(() => request.onStage?.('looks-over-written' as never, 0));
    throw changed();
  };

  const lease = (
    entry: ExportEntry,
    keep: boolean,
    request: ExactAssetExportRequest,
    metadata: VerifiedMetadata,
    source: ExportSource,
    wholePayloadExports: 0 | 1,
  ): ExactAssetExportLease | null => {
    const response = reserveResponseLease(entry, Symbol('exact-export-response'));
    if (response instanceof SyncRowSnapshotBudgetError) {
      if (!keep) discard(entry);
      return refuse('response-admission', request, response.reason);
    }
    return Object.freeze({
      rows: entry.rows,
      identity: entry.identity,
      wholePayloadExports,
      async assertCurrent() {
        if (response.released) throw changed();
        await assertSourceCurrent(request, metadata, source);
      },
      release() {
        response.release(() => {
          if (keep && cache.get(entry.key) === entry) return true;
          discard(entry);
          return false;
        });
      },
    });
  };

  const acquireRows = async (
    request: ExactAssetExportRequest,
    knownMetadata?: VerifiedMetadata,
  ): Promise<ExactAssetExportLease | null> => {
      const observeStage = (stage: ExactAssetExportStage, started: number): void => {
        observeExactBatch(() => request.onStage?.(stage, performance.now() - started));
      };
      throwIfAborted(request.signal);
      if (!canReadWholeAsset) return refuse('store-capability', request);
      if (!Number.isSafeInteger(request.expectedRows) || request.expectedRows < 1
        || request.expectedRows > EXACT_ASSET_EXPORT_MAX_ROWS) return refuse('row-profile', request);
      let stageStarted = performance.now();
      const metadata = knownMetadata ?? await readMetadata(request, request);
      if (!knownMetadata) observeStage('export-metadata-before', stageStarted);
      if (!metadata) return null;
      const source = captureSource(request, metadata.metaGraph);
      const { key: revision, reusable } = source;
      const key = JSON.stringify([request.graph, metadata.identity, revision]);
      prune();
      if (reusable && revision !== null) {
        const hit = cache.get(key);
        if (hit && Date.now() - hit.cachedAt < ttlMs) {
          throwIfAborted(request.signal);
          if (writtenSince(request, source)) throw changed();
          cacheHits += 1;
          return lease(hit, true, request, metadata, source, 0);
        }
      }
      const id = Symbol('exact-asset-export');
      const rejected = reserve(id, key, request.expectedRows + 1, BUILD_RESERVATION_BYTES, () => {});
      if (rejected) return refuse('build-admission', request, rejected.reason);
      let retained = false;
      try {
        stageStarted = performance.now();
        const payload = await retryExactPayloadAdmission(() => readBoundedGraphPayload(store, request.graph, {
          expectedQuadCount: request.expectedRows, outputGraph: request.graph, canonicalGraph: '',
          profile: {
            maxRows: EXACT_ASSET_EXPORT_MAX_ROWS, maxResponseBytes: EXACT_ASSET_EXPORT_MAX_STORE_BYTES,
            maxNQuadsBytes: EXACT_ASSET_EXPORT_CANONICAL_BYTES, maxHeapBytes: EXACT_ASSET_EXPORT_MAX_HEAP_BYTES,
            rowOverheadBytes: 160, heapAccounting: 'output-graph',
          },
          queryOptions: {
            source: EXACT_EXPORT_PAYLOAD_OPERATION, priority: request.readPriority ?? 'background', signal: request.signal,
          },
          onQuerySettled: () => {
            // Includes scheduler wait, HTTP/body settlement and JSON decoding.
            observeStage('export-store-payload-query', stageStarted);
            stageStarted = performance.now();
          },
        }), request.signal, ms => observeExactBatch(() => request.onStage?.('export-payload-admission-retry', ms)), request.readPriority);
        throwIfAborted(request.signal);
        if (payload.status === 'refused') return refuse(payload.reason, request);
        const { heapBytes } = payload;
        const rows: SyncRow[] = payload.quads.map((quad) => Object.freeze({
          s: quad.subject, p: quad.predicate, o: quad.object, g: quad.graph,
        }));
        rows.sort(compareRows);
        const root = computeFlatKCRootV10(rows.map((row) => ({
          subject: row.s, predicate: row.p, object: row.o, graph: '',
        })), []);
        if (!sameRoot(root, metadata.envelope)) throw invalid();
        observeStage('export-canonical-preparation-root', stageStarted);
        stageStarted = performance.now();
        await assertSourceCurrent(request, metadata, source);
        observeStage('export-metadata-after', stageStarted);
        exports += 1;
        const entry: ExportEntry = {
          id, key, rows: Object.freeze(rows), identity: metadata.identity,
          heapBytes, cachedAt: Date.now(), active: 0,
        };
        budget.admit({ id, replaceId: id, key, rows: rows.length, bytesEstimate: heapBytes,
          phase: 'durable_data', onEvict: () => { if (cache.get(key) === entry) cache.delete(key); } });
        if (reusable && revision !== null && !writtenSince(request, source)) {
          while (cache.size >= maxEntries) {
            const idle = [...cache.values()].find((value) => value.active === 0);
            if (!idle || !discard(idle)) break;
          }
          if (cache.size < maxEntries) cache.set(key, entry);
        }
        const acquired = lease(entry, cache.get(key) === entry, request, metadata, source, 1);
        if (!acquired) discard(entry);
        retained = acquired !== null;
        return acquired;
      } catch (error) {
        if (error instanceof ExactGraphReadError) throw invalid();
        if (error instanceof SyncRowSnapshotBudgetError) return refuse('build-admission', request, error.reason);
        throw error;
      } finally {
        // Cancellation waits for the actual query promise above before its charge disappears.
        if (!retained) budget.remove(id);
      }
  };

  const discardEncoded = (entry: EncodedEntry): boolean => {
    if (entry.active !== 0) return false;
    if (encodedCache.get(entry.key) === entry) {
      encodedCache.delete(entry.key);
      encodedCacheBytes -= entry.heapBytes;
    }
    budget.remove(entry.id);
    return true;
  };
  const pruneEncoded = () => {
    for (const entry of encodedCache.values()) {
      if (Date.now() - entry.lastUsedAt >= encodedTtlMs) discardEncoded(entry);
    }
  };
  const encodedKey = (request: ExactAssetExportRequest, metadata: VerifiedMetadata, revision: string | null) => (
    JSON.stringify([ENCODED_CACHE_FORMAT, request.contextGraphId, request.assetUal, request.graph,
      metadata.identity, metadata.envelope.assertionVersion, bytesToHex(metadata.envelope.merkleRoot),
      metadata.envelope.publicTripleCount, metadata.envelope.privateTripleCount, EXACT_SYNC_GZIP_ENCODING, revision])
  );
  const retainEncoded = (key: string, body: Uint8Array, plainBytes: number, identity: string): void => {
    // This is opportunistic retention after a completed source fence. A cache
    // admission failure must not turn a valid current response into refusal.
    if (encodedCache.has(key)) return;
    pruneEncoded();
    const heapBytes = body.byteLength + ENCODED_ENTRY_OVERHEAD_BYTES + 2 * key.length;
    if (heapBytes > encodedMaxBytes) return;
    while (encodedCache.size >= encodedMaxEntries || encodedCacheBytes + heapBytes > encodedMaxBytes) {
      const idle = [...encodedCache.values()].find(entry => entry.active === 0);
      if (!idle || !discardEncoded(idle)) return;
    }
    const id = Symbol('exact-asset-encoded-cache');
    // Reserve before taking ownership of an extra physical copy.
    if (reserve(id, key, 0, heapBytes, () => {
      const entry = encodedCache.get(key);
      if (entry?.id !== id) return;
      encodedCache.delete(key);
      encodedCacheBytes -= entry.heapBytes;
    })) return;
    try {
      const owned = body.slice();
      const entry: EncodedEntry = { id, key, body: owned, digest: bytesToHex(sha256(owned)),
        plainBytes, identity, heapBytes, lastUsedAt: Date.now(), active: 0 };
      encodedCache.set(key, entry);
      encodedCacheBytes += heapBytes;
      budget.release(id);
    } catch (error) {
      budget.remove(id);
      throw error;
    }
  };

  return {
    stats() {
      pruneEncoded();
      return Object.freeze({ exports, cacheHits, encodedCacheHits, preparedCacheHits,
        encodedCacheEntries: encodedCache.size, encodedCacheBytes,
        fallbacks: Object.freeze({ ...fallbacks }) });
    },
    acquire: request => acquireRows({ ...request, readPriority: request.readPriority ?? 'background' }),
    async acquireEncoded(input) {
      // Capture scheduling policy so later lease callbacks do not depend on
      // the caller's async scope or subsequent mutation of its request object.
      const scope = { ...input, readPriority: input.readPriority ?? 'background' };
      throwIfAborted(scope.signal);
      if (!canReadWholeAsset) return refuse('store-capability', scope);
      const started = performance.now();
      const metadata = await readMetadata(scope);
      observeExactBatch(() => scope.onStage?.('export-metadata-before', performance.now() - started));
      if (!metadata) return null;
      const request: ExactAssetExportRequest = { ...scope, graph: metadata.envelope.assertionGraph,
        expectedRows: metadata.envelope.publicTripleCount, expectedIdentity: metadata.identity };
      if (!Number.isSafeInteger(request.expectedRows) || request.expectedRows < 1
        || request.expectedRows > EXACT_ASSET_EXPORT_MAX_ROWS) return refuse('row-profile', request);
      const metaBytes = ENCODER.encode(serializeResponderRows(metadata.bindings.map(row => ({
        s: request.assetUal, p: row.predicate, o: row.object, g: metadata.metaGraph,
      }))));
      if (metaBytes.byteLength > EXACT_BATCH_MAX_FRAME_BYTES) return refuse('metadata-profile', request);
      const source = captureSource(request, metadata.metaGraph);
      const { reusable } = source;
      const key = encodedKey(request, metadata, source.encodedRevision);
      pruneEncoded();
      // Disk keys exclude process-local write generations. The full confirmed
      // metadata identity selects an immutable assertion across restarts; fresh
      // authority and the source fence still apply.
      const diskKey = encodedKey(request, metadata, null);
      const hit = reusable ? encodedCache.get(key) : undefined;
      if (!hit && reusable && params.preparedContentCache) {
        const readId = Symbol('prepared-content-read');
        const rejected = reserve(readId, `${key}:prepared-read`, 0, RESPONSE_RESERVATION_BYTES, () => {});
        if (rejected) return refuse('response-admission', request, rejected.reason);
        let transferred = false;
        try {
          const prepared = await params.preparedContentCache.get(diskKey);
          throwIfAborted(request.signal);
          if (prepared) {
            if (writtenSince(request, source)) await assertSourceCurrent(request, metadata, source);
            // Keep the read reservation as response ownership even if memory retention declines.
            const body = prepared.body; // get() transfers ownership; retention below makes its own copy.
            retainEncoded(key, body, prepared.plainBytes, metadata.identity);
            const response = createEncodedResponseLease({ metadata: metaBytes, body, plainBytes: prepared.plainBytes,
              identity: metadata.identity, wholePayloadExports: 0, encodingDurationMs: 0 }, {
              assertCurrent: () => assertSourceCurrent(request, metadata, source),
              release: () => { budget.remove(readId); },
            }, { changed, invalid });
            preparedCacheHits++;
            transferred = true;
            return response;
          }
        } finally { if (!transferred) budget.remove(readId); }
      }
      if (hit && Date.now() - hit.lastUsedAt < encodedTtlMs) {
        // Only the independently verified immutable assertion copy is reused.
        // This is not evidence that present physical DATA remains unchanged.
        // Fresh metadata/public profile and the final fence still apply, and
        // the receiver still authenticates chain truth.
        if (writtenSince(request, source)) throw changed();
        if (bytesToHex(sha256(hit.body)) !== hit.digest) {
          discardEncoded(hit);
          throw invalid();
        }
        const response = reserveResponseLease(hit, Symbol('exact-encoded-response'));
        if (response instanceof SyncRowSnapshotBudgetError) {
          return refuse('response-admission', request, response.reason);
        }
        try {
          const body = hit.body.slice();
          hit.lastUsedAt = Date.now();
          encodedCache.delete(key); encodedCache.set(key, hit);
          encodedCacheHits += 1;
          return createEncodedResponseLease({ metadata: metaBytes, body, plainBytes: hit.plainBytes, identity: hit.identity,
            wholePayloadExports: 0, encodingDurationMs: 0 }, {
            assertCurrent: () => assertSourceCurrent(request, metadata, source),
            release: () => response.release(() => {
              if (Date.now() - hit.lastUsedAt >= encodedTtlMs) { discardEncoded(hit); return false; }
              return true;
            }),
          }, { changed, invalid });
        } catch (error) {
          response.release(() => true);
          throw error;
        }
      }

      const rows = await acquireRows(request, metadata);
      if (!rows) return null;
      let transferred = false;
      try {
        const encodeStarted = performance.now();
        const plain = ENCODER.encode(serializeResponderRows(rows.rows));
        const plainBytes = plain.byteLength;
        const body = await encodeNegotiatedExactSyncResponse(plain, {
          request: { phase: 'data', assetUals: [request.assetUal], responseEncoding: EXACT_SYNC_GZIP_ENCODING },
          signal: request.signal,
        });
        throwIfAborted(request.signal);
        // Keep the physical codec's existing compressed and plaintext bounds.
        if (body.byteLength < 1 || body.byteLength > EXACT_SYNC_GZIP_MAX_COMPRESSED_BYTES
          || plainBytes > EXACT_SYNC_GZIP_MAX_INFLATED_BYTES) throw invalid();
        const encodingDurationMs = performance.now() - encodeStarted;
        const encoded = createEncodedResponseLease({ metadata: metaBytes, body, plainBytes, identity: rows.identity,
          wholePayloadExports: rows.wholePayloadExports ?? 1, encodingDurationMs }, {
          assertCurrent: () => rows.assertCurrent(), release: () => rows.release(),
          publish: reusable ? () => {
            retainEncoded(key, body, plainBytes, rows.identity);
            // Disk publication must not alias the caller's mutable response buffer.
            return params.preparedContentCache?.put(diskKey, { body: body.slice(), plainBytes });
          } : undefined,
        }, { changed, invalid });
        transferred = true;
        return encoded;
      } finally {
        // The physical encoder settles before its row/response charge ends.
        if (!transferred) rows.release();
      }
    },
  };
}

function sameRoot(root: Uint8Array, envelope: ConfirmedGraphKnowledgeAssetMetadataEnvelope): boolean {
  return root.length === envelope.merkleRoot.length
    && root.every((byte, index) => byte === envelope.merkleRoot[index]);
}
