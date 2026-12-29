import {
  DEFAULT_MAX_READ_BYTES,
  assertSafeIri,
} from '@origintrail-official/dkg-core';
import type {
  Quad,
  QueryResult,
  QueryOptions,
  TripleStore,
} from './triple-store.js';
import { asBoundedQueryResponseCapability } from './triple-store.js';
import { isStoreResponseTooLargeError } from './http-response-limit.js';
import { ROW_ORDER } from './row-order.js';

const DEFAULT_EXACT_GRAPH_PAGE_SIZE = 256;
const DEFAULT_EXACT_GRAPH_MAX_QUADS = 100_000;
const DEFAULT_EXACT_GRAPH_MAX_NQUADS_BYTES = DEFAULT_MAX_READ_BYTES - 1024;
const UTF8_ENCODER = new TextEncoder();
/** Strategy ceilings do not expand the caller's accepted graph size. */
export const EXACT_GRAPH_EXPORT_MAX_ROWS = 16_384;
export const EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const EXACT_GRAPH_EXPORT_MAX_HEAP_BYTES = 32 * 1024 * 1024;

export interface ReadExactGraphPagedOptions {
  expectedQuadCount: number;
  pageSize?: number;
  maxQuadCount?: number;
  maxNQuadsBytes?: number;
  outputGraph?: string;
  queryOptions?: QueryOptions;
}

export interface ReadExactGraphOptions extends ReadExactGraphPagedOptions {
  /** Unsupported or over-profile single results restart through the paged reader. */
  profile?: 'paged' | 'bounded-single-result';
  /** Ask a store that cannot limit its answers how large the graph is, and read it in one answer, or in large pages, when it fits. */
  askSizeFirst?: boolean;
}

/** Limits for one materialized payload; callers may shrink the strategy ceilings. */
export interface BoundedGraphPayloadProfile {
  readonly maxRows: number;
  readonly maxResponseBytes: number;
  readonly maxNQuadsBytes: number;
  readonly maxHeapBytes: number;
  readonly rowOverheadBytes: number;
  /** Estimate the representation retained by the caller after validation. */
  readonly heapAccounting: 'canonical-lines' | 'output-graph';
}

export interface ReadBoundedGraphPayloadOptions {
  readonly expectedQuadCount: number;
  readonly profile: BoundedGraphPayloadProfile;
  readonly outputGraph?: string;
  /** Canonical proof bytes may omit the graph retained in the returned quads. */
  readonly canonicalGraph?: string;
  readonly queryOptions?: QueryOptions;
  /** Observation after the physical query settles, before payload validation. */
  readonly onQuerySettled?: () => unknown;
}

export type BoundedGraphPayloadRefusalReason = 'store-capability' | 'row-profile'
  | 'store-byte-profile' | 'blank-nodes' | 'heap-profile' | 'canonical-byte-profile';

export type BoundedGraphPayloadResult = {
  readonly status: 'read';
  readonly quads: Quad[];
  readonly canonicalBytes: number;
  readonly heapBytes: number;
} | {
  readonly status: 'refused';
  readonly reason: BoundedGraphPayloadRefusalReason;
};

/** Whether the store enforces response limits before materializing RDF. */
export function supportsBoundedExactGraphExport(store: TripleStore): boolean {
  return asBoundedQueryResponseCapability(store) !== null;
}

/**
 * Read and validate one bounded SELECT payload. This owns no count queries,
 * fallback, cache, or authority fences. Resource refusals retain no prefix;
 * malformed or count-inconsistent results throw ExactGraphReadError.
 */
export async function readBoundedGraphPayload(
  store: TripleStore,
  graphIri: string,
  options: ReadBoundedGraphPayloadOptions,
): Promise<BoundedGraphPayloadResult> {
  return readGraphPayload(store, graphIri, options, supportsBoundedExactGraphExport(store));
}

/** `mayAsk`: the store limits its answers itself, or its answer is known to be small enough. */
async function readGraphPayload(
  store: TripleStore,
  graphIri: string,
  options: ReadBoundedGraphPayloadOptions,
  mayAsk: boolean,
): Promise<BoundedGraphPayloadResult> {
  const graph = assertSafeIri(graphIri);
  const expected = nonNegativeSafeInteger(options.expectedQuadCount, 'expectedQuadCount');
  const profile = options.profile;
  const maxRows = Math.min(nonNegativeSafeInteger(profile.maxRows, 'maxRows'), EXACT_GRAPH_EXPORT_MAX_ROWS);
  const maxResponseBytes = Math.min(positiveSafeInteger(profile.maxResponseBytes, 'maxResponseBytes'),
    EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES);
  const maxNQuadsBytes = Math.min(nonNegativeSafeInteger(profile.maxNQuadsBytes, 'maxNQuadsBytes'),
    DEFAULT_EXACT_GRAPH_MAX_NQUADS_BYTES);
  const maxHeapBytes = Math.min(nonNegativeSafeInteger(profile.maxHeapBytes, 'maxHeapBytes'),
    EXACT_GRAPH_EXPORT_MAX_HEAP_BYTES);
  const rowOverheadBytes = nonNegativeSafeInteger(profile.rowOverheadBytes, 'rowOverheadBytes');
  if (profile.heapAccounting !== 'canonical-lines' && profile.heapAccounting !== 'output-graph') {
    throw new RangeError('heapAccounting must select a supported representation');
  }
  const refuse = (reason: BoundedGraphPayloadRefusalReason): BoundedGraphPayloadResult => ({ status: 'refused', reason });
  throwIfPayloadAborted(options.queryOptions?.signal);
  if (!mayAsk) return refuse('store-capability');
  if (expected > maxRows) return refuse('row-profile');
  let result: QueryResult;
  try {
    // Keep decorators in the query path so they own term translation and policy.
    result = await store.query(
      `SELECT ?s ?p ?o WHERE { GRAPH <${graph}> { ?s ?p ?o } } LIMIT ${expected + 1}`,
      { ...options.queryOptions, maxResponseBytes: Math.min(
        options.queryOptions?.maxResponseBytes ?? maxResponseBytes, maxResponseBytes,
      ) },
    );
  } catch (error) {
    throwIfPayloadAborted(options.queryOptions?.signal);
    if (isStoreResponseTooLargeError(error)) return refuse('store-byte-profile');
    throw error;
  }
  // Observations must never change validation or cancellation ownership.
  try { void Promise.resolve(options.onQuerySettled?.()).catch(() => {}); } catch { /* observation only */ }
  throwIfPayloadAborted(options.queryOptions?.signal);
  const bindings = exactGraphBindings(graph, result, expected + 1);
  assertQuadCount(graph, expected, bindings.length);
  const outputGraph = options.outputGraph ?? graph;
  const canonicalGraph = options.canonicalGraph ?? outputGraph;
  const collector = exactGraphCollector(graph, outputGraph, maxNQuadsBytes, canonicalGraph);
  let heapBytes = 0;
  for (const rawRow of bindings) {
    const { subject, predicate, object } = exactGraphBinding(graph, rawRow);
    // Blank-node identity belongs to the bounded single-document fallback.
    if (subject.startsWith('_:') || object.startsWith('_:')) return refuse('blank-nodes');
    const line = quadToNQuad({ subject, predicate, object, graph: canonicalGraph });
    heapBytes += rowOverheadBytes + 2 * (subject.length + predicate.length + object.length
      + (profile.heapAccounting === 'canonical-lines' ? line.length : outputGraph.length));
    if (heapBytes > maxHeapBytes) return refuse('heap-profile');
    try {
      collector.appendQuad(subject, predicate, object, line);
    } catch (error) {
      if (error instanceof ExactGraphReadError && error.code === 'NQUADS_BYTE_LIMIT_EXCEEDED') {
        return refuse('canonical-byte-profile');
      }
      throw error;
    }
  }
  return { status: 'read', quads: collector.quads, canonicalBytes: collector.nquadsBytes, heapBytes };
}

function throwIfPayloadAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new DOMException('Graph payload read cancelled', 'AbortError');
}

type ReadExactGraphPagedWithDiscoveredCountOptions = Omit<
  ReadExactGraphPagedOptions,
  'expectedQuadCount'
>;

type ReadExactGraphWithDiscoveredCountOptions = ReadExactGraphPagedWithDiscoveredCountOptions
  & Pick<ReadExactGraphOptions, 'askSizeFirst'>;

export type ExactGraphReadErrorKind = 'limit' | 'integrity';

export type ExactGraphReadErrorCode =
  | 'QUAD_COUNT_LIMIT_EXCEEDED'
  | 'NQUADS_BYTE_LIMIT_EXCEEDED'
  | 'QUAD_COUNT_MISMATCH'
  | 'INVALID_QUERY_RESULT';

/** A machine-classifiable failure from a bounded exact-graph read. */
export class ExactGraphReadError extends Error {
  readonly kind: ExactGraphReadErrorKind;
  readonly code: ExactGraphReadErrorCode;
  readonly graphIri: string;
  readonly expected?: number;
  readonly actual?: number | bigint;
  readonly limit?: number;

  constructor(params: {
    kind: ExactGraphReadErrorKind;
    code: ExactGraphReadErrorCode;
    graphIri: string;
    message: string;
    expected?: number;
    actual?: number | bigint;
    limit?: number;
  }) {
    super(params.message);
    this.name = 'ExactGraphReadError';
    this.kind = params.kind;
    this.code = params.code;
    this.graphIri = params.graphIri;
    this.expected = params.expected;
    this.actual = params.actual;
    this.limit = params.limit;
  }
}

/** Render one storage {@link Quad} as a canonical N-Quads line. */
export function quadToNQuad(quad: Quad): string {
  const graph = quad.graph ? ` ${termToNQuad(quad.graph)}` : '';
  return `${termToNQuad(quad.subject)} ${iriToNQuad(quad.predicate)} ${termToNQuad(quad.object)}${graph} .`;
}

/** Render storage quads as newline-delimited N-Quads without a trailing newline. */
export function quadsToNQuads(quads: readonly Quad[]): string {
  return quads.map(quadToNQuad).join('\n');
}

/** Read an exact graph using storage-owned validation and bounded strategies. */
export async function readExactGraph(
  store: TripleStore,
  graphIri: string,
  options: ReadExactGraphOptions,
): Promise<Quad[]> {
  if (options.profile !== 'bounded-single-result') return readExactGraphPagedInternal(store, graphIri, options);
  const { graph } = exactGraphReadLimits(graphIri, options);
  const size = !supportsBoundedExactGraphExport(store) && options.askSizeFirst
    ? await askGraphSize(store, graph, options) : undefined;
  const largeAnswers = mayHoldLargeAnswers(store, size);
  const quads = largeAnswers ? await readExactGraphInOneAnswer(store, graph, options) : null;
  return quads ?? readExactGraphPagedInternal(store, graph, options, largeAnswers);
}

/**
 * Whether one answer may hold as many rows as the single result does: the store
 * limits its answers itself, or the whole graph is known to be small enough.
 */
function mayHoldLargeAnswers(store: TripleStore, size?: GraphSize): boolean {
  return supportsBoundedExactGraphExport(store)
    || (size !== undefined && size.rows < Infinity && size.characters <= EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES);
}

/** The same for a caller that reads the graph in pages of its own. Only a store that cannot limit its answers is asked. */
export async function mayReadExactGraphInLargeAnswers(
  store: TripleStore,
  graphIri: string,
  queryOptions?: QueryOptions,
): Promise<boolean> {
  return mayHoldLargeAnswers(store, supportsBoundedExactGraphExport(store)
    ? undefined : await askGraphSize(store, assertSafeIri(graphIri), { queryOptions }));
}

/** For a graph that fits, as far as the store or its caller knows. */
async function readExactGraphInOneAnswer(
  store: TripleStore,
  graphIri: string,
  options: ReadExactGraphPagedOptions,
): Promise<Quad[] | null> {
  const { graph, expectedQuadCount, maxQuadCount, maxNQuadsBytes } = exactGraphReadLimits(graphIri, options);
  // The bounded SELECT validates the exact row count with an overflow sentinel.
  // A separate preflight COUNT would repeat that check. Keep the postflight count
  // to detect changes after the payload; fallback restarts with its own fences.
  const payload = await readGraphPayload(store, graph, {
    expectedQuadCount: expectedQuadCount!, outputGraph: options.outputGraph,
    queryOptions: options.queryOptions,
    profile: {
      maxRows: EXACT_GRAPH_EXPORT_MAX_ROWS, maxResponseBytes: EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES,
      maxNQuadsBytes, maxHeapBytes: EXACT_GRAPH_EXPORT_MAX_HEAP_BYTES,
      rowOverheadBytes: 256, heapAccounting: 'canonical-lines',
    },
  }, true);
  if (payload.status === 'refused') return null;
  await verifyExactGraphCount(store, graph, expectedQuadCount, maxQuadCount, exactGraphCountOptions(options));
  return payload.quads;
}

/**
 * Read one exact named graph in deterministic pages.
 *
 * The returned graph term is caller-selectable because private access serves
 * graphless N-Quads while sync/query callers retain the source named graph.
 */
export async function readExactGraphPaged(
  store: TripleStore,
  graphIri: string,
  options: ReadExactGraphPagedOptions,
): Promise<Quad[]> {
  return readExactGraphPagedInternal(store, graphIri, options);
}

/** Internal compatibility path for callers that do not yet own a trusted count. */
export async function readExactGraphPagedWithDiscoveredCount(
  store: TripleStore,
  graphIri: string,
  options: ReadExactGraphPagedWithDiscoveredCountOptions = {},
): Promise<Quad[]> {
  return readExactGraphPagedInternal(store, graphIri, options);
}

/**
 * The same for a caller that wants the graph in one unsorted answer. The rows
 * have no order. A graph beyond the limits of one answer is read in pages. So
 * is every graph of a store that cannot limit its answers before it builds
 * them, and in small ones, unless `askSizeFirst` finds that the graph fits.
 */
export async function readExactGraphWithDiscoveredCount(
  store: TripleStore,
  graphIri: string,
  options: ReadExactGraphWithDiscoveredCountOptions = {},
): Promise<Quad[]> {
  const { graph, maxQuadCount } = exactGraphReadLimits(graphIri, options);
  if (supportsBoundedExactGraphExport(store)) {
    const expectedQuadCount = await verifyExactGraphCount(store, graph, undefined, maxQuadCount, exactGraphCountOptions(options));
    return readExactGraph(store, graph, { ...options, expectedQuadCount, profile: 'bounded-single-result' });
  }
  const size = options.askSizeFirst ? await askGraphSize(store, graph, options) : undefined;
  const largeAnswers = mayHoldLargeAnswers(store, size);
  const quads = largeAnswers && size!.rows <= Math.min(maxQuadCount, EXACT_GRAPH_EXPORT_MAX_ROWS)
    ? await readExactGraphInOneAnswer(store, graph, { ...options, expectedQuadCount: size!.rows }) : null;
  // The pages find the count themselves.
  return quads ?? readExactGraphPagedInternal(store, graph, options, largeAnswers);
}

/** A number that the store did not give is infinite. */
interface GraphSize { readonly rows: number; readonly characters: number }

/**
 * The store goes through the graph once and hands out two numbers. A blank
 * node has no text, so the sum has no value then, and the graph is read in
 * small pages.
 */
async function askGraphSize(
  store: TripleStore,
  graph: string,
  options: Pick<ReadExactGraphPagedOptions, 'queryOptions'>,
): Promise<GraphSize> {
  const result = await store.query(
    `SELECT (COUNT(*) AS ?rows) (SUM(STRLEN(STR(?s)) + STRLEN(STR(?p)) + STRLEN(STR(?o))
      + IF(isLITERAL(?o), STRLEN(STR(DATATYPE(?o))), 0)) AS ?characters) WHERE {
      GRAPH <${graph}> { ?s ?p ?o }
    }`,
    exactGraphCountOptions(options),
  );
  const row = result.type === 'bindings' ? result.bindings[0] : undefined;
  const [rows, characters] = [row?.['rows'], row?.['characters']].map(value => {
    const digits = /^"?([0-9]{1,15})(?:"|$)/.exec(value ?? '')?.[1];
    return digits === undefined ? Infinity : Number(digits);
  }) as [number, number];
  return { rows, characters };
}

function exactGraphCountOptions({ queryOptions }: Pick<ReadExactGraphPagedOptions, 'queryOptions'>): QueryOptions {
  return { ...queryOptions, maxResponseBytes: Math.min(queryOptions?.maxResponseBytes ?? 64 * 1024, 64 * 1024) };
}

async function readExactGraphPagedInternal(
  store: TripleStore,
  graphIri: string,
  options: ReadExactGraphPagedOptions | ReadExactGraphPagedWithDiscoveredCountOptions,
  largeAnswers = supportsBoundedExactGraphExport(store),
): Promise<Quad[]> {
  const { graph, expectedQuadCount: configuredExpectedQuadCount, maxQuadCount, maxNQuadsBytes }
    = exactGraphReadLimits(graphIri, options);
  // The store sorts the whole graph again for every page, so a page holds as
  // many rows as one answer may. A store that cannot limit its answers
  // materializes the whole page before this function can inspect its byte size:
  // its pages stay small, unless the whole graph is known to be small enough.
  const largestPage = largeAnswers ? EXACT_GRAPH_EXPORT_MAX_ROWS : DEFAULT_EXACT_GRAPH_PAGE_SIZE;
  let pageSize = Math.min(positiveSafeInteger(options.pageSize ?? largestPage, 'pageSize'), largestPage);
  const maxPageResponseBytes = Math.min(
    options.queryOptions?.maxResponseBytes ?? DEFAULT_MAX_READ_BYTES,
    DEFAULT_MAX_READ_BYTES,
    Math.max(64 * 1024, maxNQuadsBytes + 64 * 1024),
  );
  const boundedQueryOptions: QueryOptions = {
    ...options.queryOptions,
    maxResponseBytes: maxPageResponseBytes,
  };
  const preflightQuadCount = await verifyExactGraphCount(
    store,
    graph,
    configuredExpectedQuadCount,
    maxQuadCount,
    boundedQueryOptions,
  );
  const expectedQuadCount = configuredExpectedQuadCount ?? preflightQuadCount;
  const collector = exactGraphCollector(graph, options.outputGraph ?? graph, maxNQuadsBytes);
  const { quads, appendQuad } = collector;
  const verifyPostflightCount = async (): Promise<void> => {
    await verifyExactGraphCount(
      store,
      graph,
      expectedQuadCount,
      maxQuadCount,
      boundedQueryOptions,
    );
  };
  const readBlankNodeGraph = async (): Promise<Quad[]> => {
    const maxSingleDocumentQuadCount = Math.min(
      maxQuadCount,
      DEFAULT_EXACT_GRAPH_PAGE_SIZE,
    );
    if (expectedQuadCount > maxSingleDocumentQuadCount) {
      throw new ExactGraphReadError({
        kind: 'limit',
        code: 'QUAD_COUNT_LIMIT_EXCEEDED',
        graphIri: graph,
        message: `Exact blank-node graph read exceeds the single-document quad limit: expected ${expectedQuadCount}, limit ${maxSingleDocumentQuadCount}`,
        actual: expectedQuadCount,
        limit: maxSingleDocumentQuadCount,
      });
    }
    collector.reset();
    const result = await store.query(
      `CONSTRUCT { ?s ?p ?o } WHERE {
        GRAPH <${graph}> { ?s ?p ?o }
      }
      LIMIT ${expectedQuadCount + 1}`,
      boundedQueryOptions,
    );
    if (result.type !== 'quads' || !Array.isArray(result.quads)) {
      throw invalidQueryResult(graph, 'Exact blank-node graph read expected CONSTRUCT quads');
    }
    for (const rawQuad of result.quads) {
      if (typeof rawQuad !== 'object' || rawQuad === null) {
        throw invalidQueryResult(graph, 'Exact blank-node graph read received an invalid quad');
      }
      const { subject, predicate, object } = rawQuad as Partial<Quad>;
      if (
        typeof subject !== 'string'
        || typeof predicate !== 'string'
        || typeof object !== 'string'
      ) {
        throw invalidQueryResult(graph, 'Exact blank-node graph read received an incomplete quad');
      }
      appendQuad(subject, predicate, object);
      if (quads.length > expectedQuadCount) {
        throw quadCountMismatch(graph, expectedQuadCount, quads.length);
      }
    }
    assertQuadCount(graph, expectedQuadCount, quads.length);
    await verifyPostflightCount();
    return quads;
  };

  let offset = 0;
  for (;;) {
    const remainingWithOverflowSentinel = expectedQuadCount - quads.length + 1;
    const pageLimit = Math.min(pageSize, remainingWithOverflowSentinel);
    let result: QueryResult;
    try {
      // sparql-scan-allow: R3 -- one exact graph whose size is known and within maxQuadCount; pages are as large as one answer, so most assets need a single one
      result = await store.query(
        `SELECT ?s ?p ?o WHERE {
        GRAPH <${graph}> { ?s ?p ?o }
      }
      ORDER BY ${ROW_ORDER}
      LIMIT ${pageLimit}
      OFFSET ${offset}`,
        pageLimit <= DEFAULT_EXACT_GRAPH_PAGE_SIZE ? boundedQueryOptions : {
          ...boundedQueryOptions,
          maxResponseBytes: Math.min(maxPageResponseBytes, EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES),
        },
      );
    } catch (error) {
      // Long rows: ask at the same place again, for half as many of them.
      if (pageLimit <= DEFAULT_EXACT_GRAPH_PAGE_SIZE || !isStoreResponseTooLargeError(error)) throw error;
      pageSize = Math.max(DEFAULT_EXACT_GRAPH_PAGE_SIZE, Math.floor(pageLimit / 2));
      continue;
    }
    const bindings = exactGraphBindings(graph, result, pageLimit);
    for (const rawRow of bindings) {
      const { subject, predicate, object } = exactGraphBinding(graph, rawRow);
      if (subject.startsWith('_:') || object.startsWith('_:')) {
        return readBlankNodeGraph();
      }
      appendQuad(subject, predicate, object);
    }
    if (quads.length > expectedQuadCount) {
      throw quadCountMismatch(graph, expectedQuadCount, quads.length);
    }
    if (bindings.length < pageLimit) break;
    offset += pageLimit;
  }

  assertQuadCount(graph, expectedQuadCount, quads.length);
  await verifyPostflightCount();
  return quads;
}

function exactGraphReadLimits(
  graphIri: string,
  options: ReadExactGraphPagedOptions | ReadExactGraphPagedWithDiscoveredCountOptions,
) {
  const graph = assertSafeIri(graphIri);
  const maxQuadCount = nonNegativeSafeInteger(
    options.maxQuadCount ?? DEFAULT_EXACT_GRAPH_MAX_QUADS, 'maxQuadCount',
  );
  const maxNQuadsBytes = nonNegativeSafeInteger(
    options.maxNQuadsBytes ?? DEFAULT_EXACT_GRAPH_MAX_NQUADS_BYTES, 'maxNQuadsBytes',
  );
  const expectedQuadCount = 'expectedQuadCount' in options
    ? nonNegativeSafeInteger(options.expectedQuadCount, 'expectedQuadCount') : undefined;
  if (expectedQuadCount !== undefined && expectedQuadCount > maxQuadCount) {
    throw new ExactGraphReadError({
      kind: 'limit', code: 'QUAD_COUNT_LIMIT_EXCEEDED', graphIri: graph,
      message: `Exact graph read exceeds quad limit: expected ${expectedQuadCount}, limit ${maxQuadCount}`,
      actual: expectedQuadCount, limit: maxQuadCount,
    });
  }
  return { graph, expectedQuadCount, maxQuadCount, maxNQuadsBytes };
}

function exactGraphBindings(graph: string, result: QueryResult, limit: number): unknown[] {
  if (result === null || typeof result !== 'object' || result.type !== 'bindings') {
    throw invalidQueryResult(graph, 'Exact graph read expected SELECT bindings');
  }
  if (!Array.isArray(result.bindings)) {
    throw invalidQueryResult(graph, 'Exact graph read bindings are not an array');
  }
  if (result.bindings.length > limit) {
    throw invalidQueryResult(graph,
      `Exact graph read page exceeded LIMIT ${limit}: found ${result.bindings.length} bindings`);
  }
  return result.bindings;
}

function exactGraphBinding(graph: string, rawRow: unknown) {
  if (typeof rawRow !== 'object' || rawRow === null) {
    throw invalidQueryResult(graph, 'Exact graph read received an invalid binding');
  }
  const row = rawRow as Record<string, unknown>;
  const subject = row['s'];
  const predicate = row['p'];
  const object = row['o'];
  if (typeof subject !== 'string' || typeof predicate !== 'string' || typeof object !== 'string') {
    throw invalidQueryResult(graph, 'Exact graph read received an incomplete binding');
  }
  return { subject, predicate, object };
}

function exactGraphCollector(graph: string, outputGraph: string, maxNQuadsBytes: number, canonicalGraph = outputGraph) {
  const quads: Quad[] = [];
  const seenNQuadLines = new Set<string>();
  let nquadsBytes = 0;
  return {
    quads,
    get nquadsBytes() { return nquadsBytes; },
    reset: () => { quads.length = 0; seenNQuadLines.clear(); nquadsBytes = 0; },
    appendQuad: (subject: string, predicate: string, object: string, canonicalLine?: string): string => {
      const quad: Quad = { subject, predicate, object, graph: outputGraph };
      const line = canonicalLine ?? quadToNQuad({ ...quad, graph: canonicalGraph });
      if (seenNQuadLines.has(line)) {
        throw invalidQueryResult(graph, 'Exact graph read received a duplicate triple');
      }
      seenNQuadLines.add(line);
      nquadsBytes += (quads.length === 0 ? 0 : 1) + UTF8_ENCODER.encode(line).byteLength;
      if (nquadsBytes > maxNQuadsBytes) {
        throw new ExactGraphReadError({
          kind: 'limit', code: 'NQUADS_BYTE_LIMIT_EXCEEDED', graphIri: graph,
          message: `Exact graph read exceeds N-Quads byte limit: found ${nquadsBytes}, limit ${maxNQuadsBytes}`,
          actual: nquadsBytes, limit: maxNQuadsBytes,
        });
      }
      quads.push(quad);
      return line;
    },
  };
}

function assertQuadCount(graph: string, expected: number, actual: number): void {
  if (actual !== expected) throw quadCountMismatch(graph, expected, actual);
}

async function verifyExactGraphCount(
  store: TripleStore,
  graph: string,
  expected: number | undefined,
  maxQuadCount: number,
  queryOptions: QueryOptions,
): Promise<number> {
  const count = await queryExactGraphCount(store, graph, maxQuadCount, queryOptions);
  if (expected !== undefined) assertQuadCount(graph, expected, count);
  return count;
}

function termToNQuad(term: string): string {
  if (term.startsWith('"')) return normalizeBareLiteralDatatype(term);
  if (term.startsWith('_:')) return term;
  return iriToNQuad(term);
}

function iriToNQuad(iri: string): string {
  return iri.startsWith('<') && iri.endsWith('>') ? iri : `<${iri}>`;
}

function normalizeBareLiteralDatatype(term: string): string {
  const bareDatatype = term.match(/^("(?:[^"\\]|\\.)*")\^\^(?!<)(.+)$/);
  return bareDatatype
    ? `${bareDatatype[1]}^^${iriToNQuad(bareDatatype[2])}`
    : term;
}

function nonNegativeSafeInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative safe integer`);
  }
  return value;
}

function positiveSafeInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${field} must be a positive safe integer`);
  }
  return value;
}

function quadCountMismatch(
  graphIri: string,
  expected: number,
  actual: number,
): ExactGraphReadError {
  return new ExactGraphReadError({
    kind: 'integrity',
    code: 'QUAD_COUNT_MISMATCH',
    graphIri,
    message: `Exact graph read count mismatch: expected ${expected}, found ${actual}`,
    expected,
    actual,
  });
}

function invalidQueryResult(graphIri: string, message: string): ExactGraphReadError {
  return new ExactGraphReadError({
    kind: 'integrity',
    code: 'INVALID_QUERY_RESULT',
    graphIri,
    message,
  });
}

async function queryExactGraphCount(
  store: TripleStore,
  graphIri: string,
  maxQuadCount: number,
  queryOptions: QueryOptions | undefined,
): Promise<number> {
  const result = await store.query(
    `SELECT (COUNT(*) AS ?count) WHERE {
      GRAPH <${graphIri}> { ?s ?p ?o }
    }`,
    queryOptions,
  );
  if (
    result.type !== 'bindings'
    || !Array.isArray(result.bindings)
    || result.bindings.length !== 1
  ) {
    throw invalidQueryResult(graphIri, 'Exact graph count expected one SELECT binding');
  }
  const row: unknown = result.bindings[0];
  if (typeof row !== 'object' || row === null) {
    throw invalidQueryResult(graphIri, 'Exact graph count received an invalid binding');
  }
  const raw = (row as Record<string, unknown>)['count'];
  if (typeof raw !== 'string') {
    throw invalidQueryResult(graphIri, 'Exact graph count binding is not a string');
  }
  const match = raw.match(/^(?:([0-9]+)|"([0-9]+)"(?:\^\^<[^>]+>)?)$/);
  const digits = match?.[1] ?? match?.[2];
  if (digits === undefined) {
    throw invalidQueryResult(graphIri, `Exact graph count is not a non-negative integer: ${raw}`);
  }
  const count = BigInt(digits);
  if (count > BigInt(maxQuadCount)) {
    const actual = count <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(count) : count;
    throw new ExactGraphReadError({
      kind: 'limit',
      code: 'QUAD_COUNT_LIMIT_EXCEEDED',
      graphIri,
      message: `Exact graph read exceeds quad limit: found ${count}, limit ${maxQuadCount}`,
      actual,
      limit: maxQuadCount,
    });
  }
  return Number(count);
}
