import { classifyStoreReadTransport, StoreReadHttpResponseError } from '../store-read-transport-failure.js';
import { withAdmittedReadCancellation, type AdmittedReadDeadline } from '../admitted-read-cancellation.js';
import { refuseWithheldGraphQuery } from '../withheld-graph-query.js';
import { executeReceiptConfirmedPublication } from '../receipt-confirmed-execution.js';
import { buildBulkAssetGroupPlan } from './bulk-asset-group.js';
import { buildAtomicAssetGroupUpdate, type AtomicAssetReplacement } from '../atomic-asset-group.js';
import { prepareAtomicGraphReplace, prepareAtomicGraphAndSubjectReplace, prepareAtomicSubjectReplace, prepareAtomicSubjectAndInsert } from './atomic-write-plans.js';
import { performance } from 'node:perf_hooks';
import { QueryReadAdmission } from '../query-read-admission.js';
import type {
  TripleStore,
  BoundedQueryResponseCapability,
  Quad as DKGQuad,
  QueryOptions,
  UpdateOptions,
  StorePressureSnapshot,
  TripleStoreQueryOptions,
  QueryResult,
  SelectResult,
  ConstructResult,
} from '../triple-store.js';
import { registerTripleStoreAdapter } from '../triple-store.js';
import { decodeSparqlJsonQueryResult } from '../sparql-json-query-result.js';
import { quadToBlazegraphNQuad } from './blazegraph-nquads.js';
import { SPARQL_QUERY_CONTENT_TYPE, SPARQL_UPDATE_CONTENT_TYPE } from './sparql-content-types.js';
import {
  assertQuadLiteralsMutf8Safe,
  classifySparqlOperation,
  getMetrics,
  JAVA_WRITE_UTF_MAX_BYTES,
  type Rfc64SemanticReadOperationV1,
} from '@origintrail-official/dkg-core';
import {
  executeRfc64ExactBindingsReadCapabilityV1,
  executeRfc64SemanticReadCapabilityV1,
  type Rfc64ExactBindingsReadOperationV1,
} from '../rfc64-exact-bindings-read-capability.js';
import { blazegraphSchedulers, type BlazegraphStoreOptions } from './blazegraph-scheduler.js';
export type { BlazegraphStoreOptions } from './blazegraph-scheduler.js';
import { storeGraphEnumerationVisibility } from '../graph-enumeration-visibility.js';
import {
  buildRfc64AuthorCommitCasUpdateV1,
  executeRfc64AuthorCommitCasV1,
  type Rfc64AuthorCommitCasInputV1,
  type Rfc64AuthorCommitCasResultV1,
} from '../rfc64-author-commit-cas.js';
import {
  sparqlStatements,
  type SparqlQueryPlan,
  type SparqlUpdatePlan,
} from './sparql-statements.js';
import { readResponseTextBounded } from '../http-response-limit.js';
import { parseBlazegraphConstructNQuads } from './blazegraph-construct-nquads.js';
import { readCompleteGraphCatalog } from '../graph-catalog-internal-limit.js';
import { operationsOf, withReadGraphOperations, withReadGraphOperationsAroundCallerUpdate } from './read-graph-request.js';
import type { ReadGraphAdapterCapabilities, ReadGraphCapableAdapter, SelectRowStream } from '../read-graph/adapter-contract.js';
import { BLAZEGRAPH_GRAPH_LIST_QUERY, decodeBlazegraphGraphList, GRAPH_LIST_ACCEPT } from './blazegraph-graph-list.js';
import { StoreOperationTimeoutError } from '../store-operation-timeout.js';
import { openBlazegraphSelectStream, readBlazegraphLongSelect, type BlazegraphSelectRequest } from './blazegraph-select-stream.js';
import { blazegraphUpdateRequest, cancelBlazegraphUpdate } from './blazegraph-update-cancel.js';
import { noteStoreRequestFailure } from '../store-request-failure.js';
import { isReadOnlyStoreOperation, type StoreOperation, type StoreOperationOutcome } from '../store-operation-outcome.js';
import {
  createRfc64HttpSharedProjectionRunnerV1,
  RFC64_BLAZEGRAPH_PROJECTION_RESPONSE_STRATEGY_V1,
  type Rfc64HttpProjectionRequestV1,
} from '../rfc64-http-shared-projection-runner.js';

/** Every SPARQL statement this adapter builds by interpolation. */
const statements = sparqlStatements('blazegraph');
// Stock Blazegraph 2.1.5 recognizes this MIME type for both native write paths.
const NQUADS_CONTENT_TYPE = 'text/x-nquads';

export const DEFAULT_BLAZEGRAPH_OPERATION_TIMEOUT_MS = 30_000;

/**
 * Every planned write sends its read-graph operations in one request; the engine runs one update at a time, and those
 * that wait for it in the order they came (the lock its journal gives a writer, `AccessSemaphore`, is fair). A build
 * copies a large member graph from one streamed read of it (`streamSelect`): the engine keeps no position in a graph.
 * Batches aim at one second: one member graph's count and copy take Blazegraph about 80 ms, more than a quarter of the
 * default 200 ms, so at that target a build copies one member graph a batch and drops 500 triples a batch.
 */
const READ_GRAPH_CAPABILITIES: ReadGraphAdapterCapabilities = Object.freeze({
  methods: Object.freeze([
    'insert', 'delete', 'deleteByPattern', 'deleteByPatternWithoutCount', 'deleteBySubjectPrefix', 'dropGraph', 'replaceAssetGroup',
    'replaceGraph', 'replaceGraphAndSubject', 'replaceSubject', 'replaceSubjectAndInsert', 'rfc64AuthorCommitCasV1', 'update',
  ] as const),
  serialUpdates: true,
  memberPages: 'stream',
  batchTargetMs: 1_000,
});

/**
 * Blazegraph's per-request server-side query deadline. The deployed 2.1.x
 * engine honours this header (`BigdataRDFContext$AbstractQueryTask` reads it
 * via `getQueryTimeout`); `web.xml`'s `queryTimeout` context-param is the
 * global equivalent and ships as `0` — unbounded.
 */
const MAX_QUERY_MILLIS_HEADER = 'X-BIGDATA-MAX-QUERY-MILLIS';

/**
 * Slack added to the client deadline to derive the server-side bound.
 *
 * The server deadline must be WIDER than the client's, never tighter. Two
 * reasons, and the second is a correctness trap:
 *
 * 1. The problem being solved is *abandoned* work. When the client aborts at
 *    its deadline the HTTP connection goes away but Blazegraph keeps executing
 *    the query — observed on mainnet running 10-32+ minutes past a 30s client
 *    abort, with `queryErrorCount = 0` across 20,953 queries confirming the
 *    server never cancelled anything. A handful of these saturate a core. Any
 *    finite server bound caps that work.
 *
 * 2. A tight bound introduces silent data loss. Blazegraph commits `200 OK`
 *    and begins streaming before the deadline fires, then appends its error
 *    into the already-committed body. A CONSTRUCT killed mid-stream therefore
 *    returns a SHORT BUT STRUCTURALLY VALID n-quads document. If the client
 *    were still reading at that point, it would parse the truncated result as
 *    a complete one — a sync page that looks whole and is not. The server
 *    bound must therefore expire after the client deadline, so the client
 *    always aborts first and no caller ever parses a truncated body.
 *    ({@link parseBlazegraphConstructNQuads} is the belt-and-braces guard for the
 *    residual case.)
 *
 * A fixed slack is enough for that ordering. The client deadline starts before
 * store admission and covers every request sent under it, while Blazegraph
 * starts its own clock only when a request arrives, so any server bound of at
 * least the client budget expires after the client has aborted; a body that
 * completes later is rejected by the deadline check. Width beyond that only
 * buys abandoned work: a read the client gave up on keeps running until the
 * server bound, and under overload those reads pile up behind the retries
 * that replace them (a loop retrying the same read every 30s can keep up to
 * four copies running under a 4x bound), which can keep a degraded store
 * saturated. With the slack, an abandoned read outlives its client by roughly
 * its admission wait plus five seconds, whatever the configured timeout; the
 * 30s default yields a 35s server bound.
 */
const SERVER_QUERY_DEADLINE_SLACK_MS = 5_000;

interface StoreOperationDeadline extends AdmittedReadDeadline {
  markStarted(): void;
  dispose(): void;
}

function parsePositiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveOperationTimeout(configured: number | undefined): number {
  if (configured === undefined) {
    return parsePositiveIntegerEnv(
      'DKG_BLAZEGRAPH_OPERATION_TIMEOUT_MS',
      DEFAULT_BLAZEGRAPH_OPERATION_TIMEOUT_MS,
    );
  }
  if (!Number.isInteger(configured) || configured <= 0) {
    throw new Error('BlazegraphStore timeout must be a positive integer in milliseconds');
  }
  return configured;
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  return reason instanceof Error ? reason : new Error(String(reason ?? 'aborted'));
}

function createStoreOperationDeadline(
  timeoutMs: number,
  callerSignal?: AbortSignal,
  operation: StoreOperation = 'query',
): StoreOperationDeadline {
  const controller = new AbortController();
  const deadlineAt = performance.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let callerAttached = false;
  let outcome: StoreOperationOutcome = 'not_started';

  const timeoutError = () => new StoreOperationTimeoutError({
    backend: 'blazegraph',
    operation,
    timeoutMs,
    outcome,
  });
  const detachCaller = () => {
    if (!callerAttached) return;
    callerAttached = false;
    callerSignal?.removeEventListener('abort', onCallerAbort);
  };
  const onCallerAbort = () => {
    detachCaller();
    controller.abort(callerSignal?.reason);
  };

  if (callerSignal?.aborted) {
    controller.abort(callerSignal.reason);
  } else {
    if (callerSignal) {
      callerAttached = true;
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    timer = setTimeout(() => {
      timer = undefined;
      detachCaller();
      controller.abort(timeoutError());
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  const check = () => {
    if (controller.signal.aborted) throw abortError(controller.signal);
    if (performance.now() < deadlineAt) return;
    const error = timeoutError();
    detachCaller();
    controller.abort(error);
    throw error;
  };
  const waitFor = async <T>(work: Promise<T>): Promise<T> => {
    let result: T;
    try {
      // Do not race the operation against the abort signal here. The signal is
      // already passed to fetch (and therefore to its response body), so the
      // underlying promise settles only after the HTTP stack has processed the
      // cancellation. Racing would reject the scheduler task immediately and
      // release its admission slot while the prior Blazegraph request could
      // still be unwinding server-side, allowing a retry to overlap it.
      result = await work;
    } catch (error) {
      // The timer callback may be delayed by synchronous response processing.
      // Re-check the monotonic deadline before preserving an underlying error
      // so elapsed operations still surface the deadline's TimeoutError.
      check();
      throw error;
    }
    check();
    return result;
  };

  return {
    signal: controller.signal,
    markStarted: () => { outcome = 'indeterminate'; },
    waitFor,
    check,
    dispose: () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      detachCaller();
    },
  };
}

/**
 * BlazegraphStore — TripleStore adapter backed by a remote Blazegraph
 * SPARQL endpoint over HTTP.  Works with any Blazegraph 2.x instance (standalone JAR, Docker, or embedded NanoSparqlServer).
 *
 * All operations are translated to standard SPARQL 1.1 Query / Update
 * plus Blazegraph's N-Quads bulk-insert endpoint.
 */
export class BlazegraphStore implements TripleStore, BoundedQueryResponseCapability, ReadGraphCapableAdapter {
  readonly sparqlEngine = 'blazegraph' as const;
  readonly atomicSparqlModify = true as const;
  private readonly queryAdmission = new QueryReadAdmission<AdmittedReadDeadline>();

  withQueryReadAdmission<T>(work: () => Promise<T>, options?: QueryOptions): Promise<T> {
    if (this.queryAdmission.active) return Promise.reject(new Error('Nested query read admission is not supported'));
    return this.runStoreWork('query', options, deadline => this.queryAdmission.run(deadline, work));
  }
  readonly queryResponseLimitMode = 'pre-materialization' as const;
  readonly graphEnumerationVisibility = storeGraphEnumerationVisibility;
  readonly defaultGraphIsGraphUnion = true as const;
  readonly queryCancellation = 'interruptible' as const;
  readonly readGraphCapabilities = READ_GRAPH_CAPABILITIES;
  readonly rfc64ExactBindingsReadCertifiedV1 = true as const;
  readonly rfc64SemanticReadCertifiedV1 = true as const;
  readonly rfc64SharedProjectionStreamCertifiedV1 = true as const;
  readonly rfc64SharedProjectionStreamV1;
  private readonly url: string;
  private readonly operationTimeoutMs: number;
  private readonly schedulers: ReturnType<typeof blazegraphSchedulers>;
  constructor(url: string, options: BlazegraphStoreOptions = {}) {
    this.url = url.replace(/\/$/, '');
    this.operationTimeoutMs = resolveOperationTimeout(options.timeout);
    this.schedulers = blazegraphSchedulers(options);
    this.rfc64SharedProjectionStreamV1 = createRfc64HttpSharedProjectionRunnerV1({
      runConstruct: (request, consume) => this.runStreamingConstruct(request, consume),
      responseError: (status, excerpt) => new Error(
        `Blazegraph construct failed (${status}): ${excerpt}`,
      ),
    }, RFC64_BLAZEGRAPH_PROJECTION_RESPONSE_STRATEGY_V1);
  }

  private runStreamingConstruct<T>(
    request: Rfc64HttpProjectionRequestV1,
    consume: (
      response: Response,
      lifecycleSignal: AbortSignal | undefined,
    ) => Promise<T>,
  ): Promise<T> {
    return this.runStoreWork(
      'construct',
      {
        priority: request.priority,
        signal: request.signal,
        source: request.source,
      },
      async (deadline) => {
        const response = await this.postReadRequest(
          request.sparql,
          request.accept,
          deadline,
        );
        return deadline.waitFor(consume(response, deadline.signal));
      },
    );
  }

  rfc64ExactBindingsReadV1(
    operation: Rfc64ExactBindingsReadOperationV1,
    options?: Pick<QueryOptions, 'signal'>,
  ) {
    return executeRfc64ExactBindingsReadCapabilityV1(this, operation, options);
  }

  rfc64SemanticReadV1(
    operation: Rfc64SemanticReadOperationV1,
    options?: Pick<QueryOptions, 'signal'>,
  ) {
    return executeRfc64SemanticReadCapabilityV1(this, operation, options);
  }

  private runStoreWork<T>(
    operation: StoreOperation,
    options: QueryOptions | undefined,
    work: (deadline: AdmittedReadDeadline) => Promise<T>,
  ): Promise<T> {
    if (this.queryAdmission.active && isReadOnlyStoreOperation(operation)) {
      return this.queryAdmission.read(deadline => withAdmittedReadCancellation(deadline, options?.signal, work));
    }
    return this.withStoreAdmission(operation, options, async deadline => {
      const result = await work(deadline);
      deadline.check();
      return result;
    });
  }

  /** Own physical admission independently of the bounded operation outcome. */
  private withStoreAdmission<T>(
    operation: StoreOperation,
    options: QueryOptions | undefined,
    work: (deadline: StoreOperationDeadline) => Promise<T>,
  ): Promise<T> {
    if (this.queryAdmission.active) {
      return Promise.reject(new Error('Mutations are not allowed inside a query read admission'));
    }
    const deadline = createStoreOperationDeadline(
      this.operationTimeoutMs,
      options?.signal,
      operation,
    );
    const source = options?.source ?? `blazegraph.${operation}`;
    const scheduled = this.schedulers.select(options).run(
      options?.priority,
      source,
      async () => {
        deadline.markStarted();
        try {
          deadline.check();
          return await work(deadline);
        } finally {
          // The admitted transport/body promise has settled before this metric
          // and before the scheduler releases its slot.
          if (deadline.signal.aborted) {
            getMetrics().storeCancellationCompletedTotal.add(1, { operation, source });
          }
        }
      },
      deadline.signal,
      { storeOperation: operation },
    );
    return scheduled.finally(deadline.dispose);
  }

  getPressureSnapshot(): StorePressureSnapshot {
    return this.schedulers.shared.snapshot;
  }

  // -------------------------------------------------------------------
  // Mutations
  // -------------------------------------------------------------------

  async insert(quads: DKGQuad[], options?: QueryOptions): Promise<void> {
    if (quads.length === 0) return;
    // The N-Quads body bypasses the SPARQL builders, and Blazegraph stores an
    // RFC 3987-invalid IRI verbatim: every term is checked before admission.
    statements.checkIris.insert(quads);
    await this.runStoreWork('insert', {
      ...options,
      source: options?.source ?? 'blazegraph.insert',
    }, async (deadline) => {
      assertQuadLiteralsMutf8Safe(quads, {
        maxBytes: JAVA_WRITE_UTF_MAX_BYTES,
        label: 'BlazegraphStore.insert',
      });
      // Serialize only after scheduler admission. A blocked store therefore
      // retains the caller's quad array, not an additional potentially-large
      // N-Quads copy for every waiting insert.
      const planned = operationsOf(options);
      const body = planned ? withReadGraphOperations(statements.insertData(quads).update!, options)
        : quads.map(quadToBlazegraphNQuad).join('\n') + '\n';
      await this.postWriteRequest(body, planned ? SPARQL_UPDATE_CONTENT_TYPE : NQUADS_CONTENT_TYPE, deadline, 'insert');
    });
  }

  async delete(quads: DKGQuad[], options?: QueryOptions): Promise<void> {
    if (quads.length === 0) return;
    // Blazegraph is SPARQL 1.1, so blank nodes are illegal in `DELETE DATA`
    // (same constraint as Oxigraph). Reuse the shared blank-node-safe builder
    // so blank-node quads are removed via `DELETE { … } WHERE { … }`.
    await this.runUpdatePlan(statements.deleteData(quads), options);
  }

  async deleteByPattern(pattern: Partial<DKGQuad>, options?: QueryOptions): Promise<number> {
    const before = await this.countQuads(pattern.graph, {
      ...options,
      source: options?.source ?? 'blazegraph.deleteByPattern.countBefore',
    });
    await this.applyDeleteByPattern(pattern, options);
    const after = await this.countQuads(pattern.graph, {
      ...options,
      source: options?.source ?? 'blazegraph.deleteByPattern.countAfter',
    });
    return Math.max(0, before - after);
  }

  async deleteByPatternWithoutCount(
    pattern: Partial<DKGQuad>,
    options?: QueryOptions,
  ): Promise<void> {
    await this.applyDeleteByPattern(pattern, options);
  }

  private async applyDeleteByPattern(
    pattern: Partial<DKGQuad>,
    options?: QueryOptions,
  ): Promise<void> {
    await this.runUpdatePlan(statements.deleteByPattern(pattern), options);
  }

  async deleteBySubjectPrefix(graphUri: string, prefix: string, options?: QueryOptions): Promise<number> {
    const before = await this.countQuads(graphUri, {
      ...options,
      source: options?.source ?? 'blazegraph.deleteBySubjectPrefix.countBefore',
    });
    await this.runUpdatePlan(statements.deleteBySubjectPrefix(graphUri, prefix), options);
    const after = await this.countQuads(graphUri, {
      ...options,
      source: options?.source ?? 'blazegraph.deleteBySubjectPrefix.countAfter',
    });
    return Math.max(0, before - after);
  }

  /**
   * Server-side SPARQL UPDATE — POSTs the update verbatim to the endpoint so a
   * `DELETE { … } WHERE { … }` (or `INSERT … WHERE`) runs entirely inside
   * Blazegraph with NO client-side COUNT scans. Uniform with the
   * oxigraph/sparql-http `update()` (`See {@link TripleStore.update}`) so callers
   * can issue one count-free UPDATE instead of a per-pattern
   * `deleteByPattern`/`deleteBySubjectPrefix` loop — each of those brackets its
   * delete with two full-graph `countQuads` scans (see above), which is
   * prohibitive on a CPU-pegged core.
   */
  async update(sparql: string, options?: UpdateOptions): Promise<void> {
    await this.sparqlUpdate(
      withReadGraphOperationsAroundCallerUpdate(sparql, options),
      { ...options, source: options?.source ?? 'blazegraph.update' },
      'update',
    );
  }

  async replaceGraph(
    graphUri: string,
    quads: DKGQuad[],
    options?: QueryOptions,
  ): Promise<void> {
    const plan = prepareAtomicGraphReplace('blazegraph', graphUri, quads);
    try {
      await this.sparqlUpdate(
        withReadGraphOperations(plan.update, options),
        { ...options, source: options?.source ?? 'blazegraph.replaceGraph' },
        'replaceGraph',
      );
    } catch (error) {
      if (plan.cleanup) {
        await this.sparqlUpdate(
          plan.cleanup,
          { ...options, source: 'blazegraph.replaceGraph.cleanup' },
          'replaceGraph',
        ).catch(() => undefined);
      }
      throw error;
    }
  }

  async replaceAssetGroup(assets: readonly AtomicAssetReplacement[], options?: QueryOptions): Promise<void> {
    statements.checkIris.replaceAssetGroup(assets);
    await this.withStoreAdmission('replaceAssetGroup', options, async deadline => {
      // Choose the write strategy after admission. Receipt confirmation ends
      // publication; reclamation drains under the same physical scheduler slot.
      const bulk = buildBulkAssetGroupPlan(assets);
      if (!bulk) return deadline.waitFor(this.postWriteRequest(withReadGraphOperations(buildAtomicAssetGroupUpdate(assets).update, options),
        SPARQL_UPDATE_CONTENT_TYPE, deadline, 'bulk group'));
      await executeReceiptConfirmedPublication({
        publish: async () => {
          await this.postWriteRequest(bulk.nquads, NQUADS_CONTENT_TYPE, deadline, 'bulk group');
          await this.postWriteRequest(withReadGraphOperations(bulk.update, options), SPARQL_UPDATE_CONTENT_TYPE, deadline, 'bulk group');
        },
        readReceipt: async () => {
          const response = await this.postReadQuery(bulk.receiptQuery,
            'application/sparql-results+json', deadline, 64 * 1024, 'query');
          const receipt = decodeSparqlJsonQueryResult(
            await deadline.waitFor(readResponseTextBounded(response, 64 * 1024)), 'ask');
          if (receipt.type !== 'boolean' || !receipt.value) throw new Error('Bulk group publication receipt missing');
          deadline.check();
        },
        cleanup: async () => {
          // The publication outcome has settled (success or failure). Detach its
          // caller and timer before best-effort reclamation under a fresh bound.
          deadline.dispose();
          const cleanupDeadline = createStoreOperationDeadline(this.operationTimeoutMs, undefined, 'replaceAssetGroup');
          try {
            await this.postWriteRequest(bulk.cleanup, SPARQL_UPDATE_CONTENT_TYPE, cleanupDeadline, 'bulk group');
          } finally { cleanupDeadline.dispose(); }
        },
      });
    });
  }

  async replaceGraphAndSubject(
    graphUri: string,
    graphQuads: DKGQuad[],
    metaGraphUri: string,
    metadataSubject: string,
    metadataQuads: DKGQuad[],
    options?: QueryOptions,
  ): Promise<void> {
    const plan = prepareAtomicGraphAndSubjectReplace(
      'blazegraph', graphUri, graphQuads, metaGraphUri, metadataSubject, metadataQuads,
    );
    try {
      await this.sparqlUpdate(
        withReadGraphOperations(plan.update, options),
        { ...options, source: options?.source ?? 'blazegraph.replaceGraphAndSubject' },
        'replaceGraphAndSubject',
      );
    } catch (error) {
      if (plan.cleanup) await this.sparqlUpdate(
        plan.cleanup,
        { ...options, source: 'blazegraph.replaceGraphAndSubject.cleanup' },
        'replaceGraphAndSubject',
      ).catch(() => undefined);
      throw error;
    }
  }

  async replaceSubject(
    graphUri: string,
    subject: string,
    quads: DKGQuad[],
    options?: QueryOptions,
  ): Promise<void> {
    // Blazegraph runs one UPDATE request (DELETE WHERE + INSERT DATA) as a single
    // transaction, so the subject is replaced atomically. No staging/cleanup: a
    // failed request commits nothing.
    const update = prepareAtomicSubjectReplace('blazegraph', graphUri, subject, quads);
    await this.sparqlUpdate(
      withReadGraphOperations(update, options),
      { ...options, source: options?.source ?? 'blazegraph.replaceSubject' },
      'replaceSubject',
    );
  }

  async replaceSubjectAndInsert(
    graphUri: string,
    subject: string,
    replacementQuads: DKGQuad[],
    insertQuads: DKGQuad[],
    options?: QueryOptions,
  ): Promise<void> {
    const update = prepareAtomicSubjectAndInsert(
      'blazegraph', graphUri, subject, replacementQuads, insertQuads,
    );
    await this.sparqlUpdate(
      withReadGraphOperations(update, options),
      { ...options, source: options?.source ?? 'blazegraph.replaceSubjectAndInsert' },
      'replaceSubjectAndInsert',
    );
  }

  async rfc64AuthorCommitCasV1(
    input: Rfc64AuthorCommitCasInputV1,
    options?: QueryOptions,
  ): Promise<Rfc64AuthorCommitCasResultV1> {
    const plan = buildRfc64AuthorCommitCasUpdateV1(input);
    const { signal: _callerSignal, ...cleanupOptions } = options ?? {};
    assertQuadLiteralsMutf8Safe(plan.semanticQuads, {
      maxBytes: JAVA_WRITE_UTF_MAX_BYTES,
      label: 'BlazegraphStore.rfc64AuthorCommitCasV1',
    });
    statements.checkIris.rfc64AuthorCommitCasV1(plan);
    return executeRfc64AuthorCommitCasV1({
      executeUpdate: () => this.sparqlUpdate(
        withReadGraphOperations(plan.update, options),
        { ...options, source: options?.source ?? 'blazegraph.rfc64AuthorCommitCasV1' },
        'rfc64AuthorCommitCasV1',
      ),
      readReceipt: () => this.queryWithOperation(plan.receiptAsk, {
        ...options,
        source: 'blazegraph.rfc64AuthorCommitCasV1.receipt',
      }, 'rfc64AuthorCommitCasV1'),
      cleanup: () => this.sparqlUpdate(
        plan.cleanup,
        { ...cleanupOptions, source: 'blazegraph.rfc64AuthorCommitCasV1.cleanup' },
        'rfc64AuthorCommitCasV1',
      ),
    });
  }

  // -------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------

  async query(sparql: string, options?: TripleStoreQueryOptions): Promise<QueryResult> {
    refuseWithheldGraphQuery(options, 'BlazegraphStore');
    return this.queryWithOperation(sparql, options);
  }

  async streamSelect(sparql: string, options?: QueryOptions): Promise<SelectRowStream> {
    return openBlazegraphSelectStream(this.selectRequest(sparql, options, 'headers'));
  }

  /** Admission checks the ordinary deadline before dispatch. Only the count timer and caller apply after dispatch. */
  async longSelect(sparql: string, options?: QueryOptions): Promise<SelectResult> {
    return readBlazegraphLongSelect(this.selectRequest(sparql, options, 'dispatch'), this.operationTimeoutMs);
  }

  private selectRequest(sparql: string, options: QueryOptions | undefined, releaseAt: 'dispatch' | 'headers'): BlazegraphSelectRequest {
    refuseWithheldGraphQuery(options, 'BlazegraphStore');
    // Such a read goes on once its slot is back, and an admission promises that its reads have ended when it does.
    if (this.queryAdmission.active) throw new Error('Streamed reads are not supported inside a query read admission');
    return { url: this.url, sparql, signal: options?.signal, maxResponseBytes: options?.maxResponseBytes,
      admit: send => releaseAt === 'dispatch'
        ? this.withStoreAdmission('query', options, deadline => send(deadline.signal))
        : this.runStoreWork('query', options, deadline => send(deadline.signal)) };
  }

  private async queryWithOperation(
    sparql: string,
    options: TripleStoreQueryOptions | undefined,
    storeOperation?: StoreOperation,
  ): Promise<QueryResult> {
    const trimmed = sparql.trim();
    // PREFIX / BASE prologues precede the query form. Classify through the
    // shared scanner so graph-producing queries still negotiate N-Quads
    // instead of being sent with the SELECT/ASK JSON Accept header.
    const operation = classifySparqlOperation(trimmed);
    if (this.queryAdmission.active && operation.kind !== 'read') throw new Error('Mutations are not allowed inside a query read admission');
    const isAsk = operation.kind === 'read' && operation.form === 'ASK';
    const isConstruct = operation.kind === 'read'
      && (operation.form === 'CONSTRUCT' || operation.form === 'DESCRIBE');
    const result = this.runStoreWork(
      storeOperation ?? (isConstruct ? 'construct' : 'query'),
      options,
      async (deadline) => {

      if (isConstruct) {
        return this.queryConstruct(trimmed, deadline, options);
      }

      // Direct POST (W3C SPARQL 1.1 Protocol): send the query as the raw
      // request body with `application/sparql-query` rather than URL-encoded
      // form data. Form-encoded bodies (`query=...`) are parsed by Jetty's
      // form handler, which caps at `maxFormContentSize` (~200 KB by default
      // on stock Blazegraph) and rejects larger payloads with HTTP 400
      // "Unable to parse form content". The direct-POST body is not form
      // parsed, so large queries (e.g. CONSTRUCT/VALUES) are not capped.
      // SPARQL_QUERY_CONTENT_TYPE carries charset=utf-8 (see sparql-content-types.ts).
      const res = await this.postReadQuery(
        trimmed,
        'application/sparql-results+json',
        deadline,
        options?.maxResponseBytes,
        'query',
      );

      const text = options?.maxResponseBytes === undefined
        ? await deadline.waitFor(res.text())
        : await deadline.waitFor(readResponseTextBounded(res, options.maxResponseBytes));
      const last = ((globalThis as any).__lastReads ??= [] as string[]) as string[];
      last.push(JSON.stringify({ at: Date.now(), sparql: trimmed.replace(/\s+/g, ' ').slice(0, 400), text: text.replace(/\s+/g, ' ').slice(0, 900) }));
      if (last.length > 6) last.shift();
      if (!isAsk && !/OPTIONAL|UNION|MINUS/i.test(trimmed)) {
        const parsed = JSON.parse(text) as { head: { vars: string[] }; results: { bindings: Array<Record<string, unknown>> } };
        if (parsed.results.bindings.some(row => parsed.head.vars.some(name => !(name in row)))) {
          console.log('MISSING-VALUE raw ' + JSON.stringify(text));
          for (const read of last) console.log('MISSING-VALUE last ' + read);
          for (const ms of [0, 5, 20, 100, 500, 2000]) {
            await new Promise(done => setTimeout(done, ms));
            const again = await (await fetch(this.url, { method: 'POST', headers: { 'Content-Type': SPARQL_QUERY_CONTENT_TYPE, Accept: 'application/sparql-results+json' }, body: trimmed })).text();
            console.log(`MISSING-VALUE again after ${ms} ms ` + JSON.stringify(again.replace(/\s+/g, ' ')));
          }
        }
      }
      return decodeSparqlJsonQueryResult(text, isAsk ? 'ask' : 'select');
      },
    );
    return operation.kind === 'read' && (storeOperation === undefined || isReadOnlyStoreOperation(storeOperation)) ? classifyStoreReadTransport(result) : result;
  }

  /**
   * Server-side query bound sent with every read. See
   * {@link SERVER_QUERY_DEADLINE_SLACK_MS} for why this is wider than the
   * client deadline, and by a fixed slack rather than a multiple.
   */
  private serverQueryDeadlineMs(): number {
    return this.operationTimeoutMs + SERVER_QUERY_DEADLINE_SLACK_MS;
  }

  /**
   * Canonical request boundary for Blazegraph reads. Keeping transport and
   * deadline setup here makes it impossible for SELECT/ASK and
   * CONSTRUCT/DESCRIBE to drift on the server-side cancellation policy while
   * leaving their distinct response decoding in the callers.
   */
  private async postReadQuery(
    sparql: string,
    accept: string,
    deadline: AdmittedReadDeadline,
    errorResponseByteCeiling: number | undefined,
    failureLabel: 'query' | 'construct',
  ): Promise<Response> {
    const res = await this.postReadRequest(sparql, accept, deadline);
    if (!res.ok) {
      const text = await deadline.waitFor((errorResponseByteCeiling === undefined
        ? res.text()
        : readResponseTextBounded(res, errorResponseByteCeiling)
      ).catch(() => ''));
      throw new StoreReadHttpResponseError(res.status, `Blazegraph ${failureLabel} failed (${res.status}): ${text.slice(0, 300)}`);
    }
    return res;
  }

  private async postReadRequest(
    sparql: string,
    accept: string,
    deadline: AdmittedReadDeadline,
  ): Promise<Response> {
    return deadline.waitFor(fetch(this.url, {
      method: 'POST',
      headers: {
        'Content-Type': SPARQL_QUERY_CONTENT_TYPE,
        Accept: accept,
        [MAX_QUERY_MILLIS_HEADER]: String(this.serverQueryDeadlineMs()),
      },
      body: sparql,
      signal: deadline.signal,
    }));
  }

  private async queryConstruct(
    sparql: string,
    deadline: AdmittedReadDeadline,
    options?: TripleStoreQueryOptions,
  ): Promise<ConstructResult> {
    const res = await this.postReadQuery(
      sparql,
      'text/x-nquads, application/n-quads',
      deadline,
      options?.maxResponseBytes,
      'construct',
    );
    const text = await deadline.waitFor(options?.maxResponseBytes === undefined
      ? res.text()
      : readResponseTextBounded(res, options.maxResponseBytes));
    const quads = parseBlazegraphConstructNQuads(text);
    deadline.check();
    return { type: 'quads', quads };
  }

  // -------------------------------------------------------------------
  // Graph management
  // -------------------------------------------------------------------

  async hasGraph(graphUri: string, options?: QueryOptions): Promise<boolean> {
    const r = await this.runQueryPlan(statements.hasGraph(graphUri), options);
    return r.type === 'boolean' && r.value;
  }

  async createGraph(_graphUri: string): Promise<void> {
    // Blazegraph creates graphs implicitly on insert.
  }

  async dropGraph(graphUri: string, options?: QueryOptions): Promise<void> {
    await this.runUpdatePlan(statements.dropGraph(graphUri), options);
  }

  async listGraphs(options?: TripleStoreQueryOptions): Promise<string[]> {
    // The complete list is node state: the internal catalog ceiling bounds the read, not a caller's limit.
    // It is read one graph per line and decoded as a stream (blazegraph-graph-list.ts).
    return readCompleteGraphCatalog(options, internal => classifyStoreReadTransport(this.runStoreWork('listGraphs', internal,
      async (deadline) => decodeBlazegraphGraphList(await this.postReadQuery(BLAZEGRAPH_GRAPH_LIST_QUERY, GRAPH_LIST_ACCEPT,
        deadline, internal.maxResponseBytes, 'query'), deadline, internal.maxResponseBytes, this.graphEnumerationVisibility))));
  }

  // -------------------------------------------------------------------
  // Counts
  // -------------------------------------------------------------------

  async countQuads(graphUri?: string, options?: QueryOptions): Promise<number> {
    const r = await this.runQueryPlan(statements.countQuads(graphUri), options);
    if (r.type === 'bindings' && r.bindings.length > 0) {
      const cell = r.bindings[0].c ?? '';
      const digits = cell.match(/\d+/)?.[0];
      return digits ? parseInt(digits, 10) : 0;
    }
    return 0;
  }

  // -------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------

  async close(): Promise<void> {
    // Blazegraph is an external service — nothing to close.
  }

  // -------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------

  /**
   * Send a statement plan under its own operation; nothing for a null plan.
   * Blazegraph keeps no write-scope bookkeeping, so the plan's scope is not
   * needed here.
   */
  private async runUpdatePlan(plan: SparqlUpdatePlan | null, options?: QueryOptions): Promise<void> {
    if (plan === null) return;
    await this.sparqlUpdate(
      withReadGraphOperations(plan.update, options),
      { ...options, source: options?.source ?? `blazegraph.${plan.operation}` },
      plan.operation,
    );
  }

  /** Run a statement plan's query under its own operation. */
  private runQueryPlan(plan: SparqlQueryPlan, options?: QueryOptions): Promise<QueryResult> {
    return this.queryWithOperation(
      plan.sparql,
      { ...options, source: options?.source ?? `blazegraph.${plan.operation}` },
      plan.operation,
    );
  }

  /** One HTTP write boundary under an existing scheduler slot and original deadline. */
  private async postWriteRequest(
    body: string,
    contentType: string,
    deadline: AdmittedReadDeadline,
    responsePolicy: 'insert' | 'update' | 'bulk group',
  ): Promise<void> {
    deadline.check();
    // A SPARQL update carries an ID, so that one given up on before its response can be cancelled (./blazegraph-update-cancel.ts).
    const update = contentType === SPARQL_UPDATE_CONTENT_TYPE ? blazegraphUpdateRequest(this.url) : undefined;
    const sent = performance.now();
    let response: Response;
    try {
      response = await deadline.waitFor(fetch(update?.url ?? this.url, {
        method: 'POST', headers: { 'Content-Type': contentType }, body, signal: deadline.signal,
      }));
    } catch (error) {
      if (update) {
        // For the log of whoever gave up on it: how long it ran, its ID and how its cancel went (../store-request-failure.ts).
        const ranMs = Math.round(performance.now() - sent);
        noteStoreRequestFailure(error, { ranMs, queryId: update.id, cancel: await cancelBlazegraphUpdate(this.url, update.id) });
      }
      throw error;
    }
    if (responsePolicy === 'bulk group') {
      // Bulk staging bounds and drains every response before the next write.
      await deadline.waitFor(readResponseTextBounded(response, 64 * 1024));
      if (!response.ok) throw new Error(`Blazegraph bulk group failed (${response.status})`);
    } else if (!response.ok) {
      const text = await deadline.waitFor(response.text().catch(() => ''));
      const excerpt = text.slice(0, responsePolicy === 'insert' ? 200 : 300);
      throw new Error(`Blazegraph ${responsePolicy} failed (${response.status}): ${excerpt}`);
    }
  }

  private async sparqlUpdate(
    update: string,
    options?: QueryOptions,
    operation: StoreOperation = 'update',
  ): Promise<void> {
    // Direct POST (W3C SPARQL 1.1 Protocol): send the update as the raw
    // request body with `application/sparql-update` rather than URL-encoded
    // form data (`update=...`). Form-encoded bodies hit Jetty's
    // `maxFormContentSize` cap (~200 KB on stock Blazegraph) and fail with
    // HTTP 400 "Unable to parse form content" — which broke large publishes
    // (a publish issues a DELETE DATA / INSERT over the full quad set). The
    // raw body is not form parsed, so large updates succeed.
    //
    // SPARQL_UPDATE_CONTENT_TYPE carries charset=utf-8 (see sparql-content-types.ts).
    await this.runStoreWork(operation, options, async (deadline) => {
      await this.postWriteRequest(update, SPARQL_UPDATE_CONTENT_TYPE, deadline, 'update');
    });
  }
}

// =====================================================================
// Adapter registration
// =====================================================================

registerTripleStoreAdapter('blazegraph', async (opts) => {
  const url = opts?.url as string | undefined;
  if (!url) throw new Error('blazegraph adapter requires options.url (SPARQL endpoint)');
  const timeout = opts?.timeout as number | undefined;
  return new BlazegraphStore(url, { timeout });
});
