// SPDX-License-Identifier: Apache-2.0

/**
 * Checks that a read graph equals the union of its member graphs, in both
 * directions, with the statements of `./statements.ts`:
 *
 * - `missing`: a member graph holds a triple the read graph lacks
 *   ({@link readGraphMissingTripleAsk}, per member graph);
 * - `unheld`: the read graph holds a triple no member holds. The sampled check
 *   probes subjects ({@link readGraphUnheldSubjectAsk}); the full check
 *   compares the read graph's size ({@link readGraphSizeQuery}) with the
 *   number of distinct member triples ({@link readGraphFirstHolderCountQuery}
 *   summed over the members).
 *
 * A result counts only if no write touched the read graph while it ran. Every
 * write that touches a member graph holds the read graph's lock while it is
 * sent, so the sampled check holds that lock for its probes, and the full
 * check observes one member probe at a time. A write invalidates that probe,
 * which runs again up to `attempts` times. The final distinct count still
 * needs one uninterrupted window across all members and the read graph.
 *
 * Only a `ready` read graph is checked. A mismatch marks it dirty under its
 * lock, in the state mirror first and then with a compare-and-set in the
 * store, and raises an alert: a log line and `dkg.store.read_graph_mismatches_total`.
 * Checks read the store below the read-graph layer, on the background lane.
 *
 * Blazegraph holds the whole outer side of an anti-join in memory, so an
 * anti-join over a large member graph can run it out of heap. There the check
 * counts joins instead, which Blazegraph streams: how many of a member graph's
 * triples the read graph holds ({@link readGraphHeldTripleCount}), and how
 * many distinct triples of it an earlier member holds
 * ({@link readGraphEarlierHeldCount}), which holds only that overlap, in
 * Blazegraph's native memory. The sampled check probes a subject on a head of
 * the read graph's triples of it ({@link readGraphUnheldSubjectHead}), at most
 * `subjectHead` of them; the full check counts all of them.
 */

import { assertSafeIri, compareCodePoint, contextGraphDataUri, escapeSparqlLiteral, getMetrics, MemoryLayer, parseReadGraphIri } from '@origintrail-official/dkg-core';
import { BLAZEGRAPH_GRAPH_LIST_QUERY } from '../adapters/blazegraph-graph-list.js';
import { BlazegraphStore } from '../adapters/blazegraph.js';
import { nonEmptyNamedGraphEnumerationPattern } from '../adapters/graph-enumeration-query.js';
import { readCompleteGraphCatalog } from '../graph-catalog-internal-limit.js';
import { readGraphInventoryByPrefix } from '../graph-inventory-materialization.js';
import { readGraphPartitionMaintenanceStore } from '../read-graph-partition-store.js';
import { withDefaultStoreWorkPriority } from '../store-priority-scheduler.js';
import { findTripleStoreCapability, type QueryOptions, type TripleStore } from '../triple-store.js';
import { matchesGraphNameTest, readGraphMembership } from './membership.js';
import { readGraphLayerOf, type ReadGraphStore } from './read-graph-store.js';
import { markReadGraphDirtyUnderLock } from './dirty-mark.js';
import { readReadGraphRegistry } from './registry.js';
import type { ReadGraphStateRow } from './state.js';
import {
  readGraphEarlierHeldCount,
  readGraphFirstHolderCountQuery,
  readGraphHeldTripleCount,
  readGraphMissingTripleAsk,
  readGraphSizeQuery,
  readGraphUnheldSubjectAsk,
  readGraphUnheldSubjectHead,
  type ReadGraphCheckEngine,
  type ReadGraphTarget,
} from './statements.js';

export type ReadGraphCheckMode = 'sampled' | 'full';
export type ReadGraphCheckOutcome = 'consistent' | 'mismatch' | 'skipped' | 'interrupted';
/** `missing`: a member holds a triple the read graph lacks. `unheld`: the read graph holds one no member holds. */
export type ReadGraphCheckDirection = 'missing' | 'unheld';

export interface ReadGraphCheckResult {
  readonly readGraph: string;
  readonly mode: ReadGraphCheckMode;
  readonly outcome: ReadGraphCheckOutcome;
  readonly direction?: ReadGraphCheckDirection;
}

export interface ReadGraphCheckOptions {
  readonly signal?: AbortSignal;
  /** Sampled check: member graphs probed. */
  readonly sampleGraphs?: number;
  /** Sampled check: subjects probed in each sampled member graph. */
  readonly sampleSubjects?: number;
  /** Full check: member probes between yields to the background lane. */
  readonly chunkGraphs?: number;
  /** Full check: attempts per member probe or complete count before `interrupted`. */
  readonly attempts?: number;
  readonly random?: () => number;
  /** Receives the alert of a mismatch. */
  readonly alert?: (message: string) => void;
  /**
   * Whether the check counts joins in place of anti-joins over whole member
   * graphs, and probes a sampled subject on a head of its triples, which keeps
   * Blazegraph's memory in bounds. Unless set, on Blazegraph only.
   */
  readonly counting?: boolean;
  /** How many of the read graph's triples of a sampled subject a counting probe reads (50,000 unless set). */
  readonly subjectHead?: number;
}

const DEFAULTS = { sampleGraphs: 8, sampleSubjects: 4, chunkGraphs: 64, attempts: 3, subjectHead: 50_000 } as const;
const SOURCE = 'storage.readGraphCheck';

type CheckRead = Pick<CheckContext, 'readGraph' | 'query' | 'options' | 'read' | 'counting'>;

interface CheckContext {
  readonly readGraph: string;
  readonly layer: ReadGraphStore;
  /** The adapter below the layer: probes, counts and the dirty mark go here. */
  readonly target: TripleStore;
  /** All verification reads pass through the current observation's checkpoint. */
  readonly query: TripleStore['query'];
  /** The store as given: its catalog lists member graphs cheaply, for samples only, since it may lag behind the store. */
  readonly catalog: TripleStore;
  readonly row: ReadGraphStateRow;
  readonly read: ReadGraphTarget;
  readonly root: string;
  readonly options: QueryOptions;
  /** How the check probes: by counting, or, absent, with anti-joins over whole graphs. */
  readonly counting: ReadGraphCheckCounting | undefined;
}

/** A check's counting forms, in those of the store's engine, with the head of a sampled subject. */
export interface ReadGraphCheckCounting {
  readonly subjectHead: number;
  readonly engine: ReadGraphCheckEngine;
}

/**
 * How a check probes on `target`: by counting on Blazegraph unless `counting`
 * is `false`, and elsewhere only when it is `true`; `undefined` for anti-joins.
 */
export function readGraphCheckCounting(target: TripleStore, options: Pick<ReadGraphCheckOptions, 'counting' | 'subjectHead'> = {}): ReadGraphCheckCounting | undefined {
  const { subjectHead = DEFAULTS.subjectHead } = options;
  if (!Number.isSafeInteger(subjectHead) || subjectHead < 1) throw new Error(`Invalid read-graph check subject head: ${subjectHead}`);
  const blazegraph = isBlazegraph(target);
  if (!(options.counting ?? blazegraph)) return undefined;
  return { subjectHead, engine: blazegraph ? 'blazegraph' : 'standard' };
}

/**
 * Check one read graph. A store without the read-graph layer, or a read graph
 * that is not `ready`, is `skipped`. A store error ends the check and is
 * thrown, after it is counted.
 */
export async function checkReadGraph(
  store: TripleStore,
  readGraph: string,
  mode: ReadGraphCheckMode,
  options: ReadGraphCheckOptions = {},
): Promise<ReadGraphCheckResult> {
  const startedAt = performance.now();
  const layerLabel = layerOf(readGraph);
  try {
    const result = await withDefaultStoreWorkPriority('background', () => runCheck(store, readGraph, mode, options));
    record(mode, result.outcome, layerLabel, startedAt, result.direction);
    return result;
  } catch (error) {
    record(mode, 'error', layerLabel, startedAt);
    throw error;
  }
}

async function runCheck(store: TripleStore, readGraph: string, mode: ReadGraphCheckMode, options: ReadGraphCheckOptions): Promise<ReadGraphCheckResult> {
  const context = await contextOf(store, readGraph, options, mode === 'full');
  if (!context) return { readGraph, mode, outcome: 'skipped' };
  const verdict = mode === 'sampled' ? await sampled(context, options) : await full(context, options);
  if (verdict === 'consistent' || verdict === 'skipped' || verdict === 'interrupted') return { readGraph, mode, outcome: verdict };
  return { readGraph, mode, outcome: 'mismatch', direction: verdict.direction };
}

/**
 * What a check measures against. A full check reads the registry the store
 * holds, not the cached one, so a registration made past the layer cannot
 * leave a union of the old members certified; the cache keeps its own,
 * which the layer and the builder bring up to date with their marks.
 */
async function contextOf(store: TripleStore, readGraph: string, options: ReadGraphCheckOptions, fresh: boolean): Promise<CheckContext | undefined> {
  const layer = readGraphLayerOf(store);
  const key = parseReadGraphIri(readGraph);
  if (!layer || !key || layer.runtime.mirror.get(readGraph)?.state !== 'ready') return undefined;
  const target = readGraphPartitionMaintenanceStore(store);
  const queryOptions: QueryOptions = { signal: options.signal, priority: 'background', source: SOURCE };
  const contextGraphId = key.scope.contextGraphId;
  const cached = layer.runtime.registries.get(contextGraphId);
  const registry = cached && !fresh ? cached : await readReadGraphRegistry(target, contextGraphId, queryOptions);
  if (!cached) layer.runtime.registries.set(registry);
  // The row as it is once the registry is read: one that left service meanwhile is not checked.
  const row = layer.runtime.mirror.get(readGraph);
  if (row?.state !== 'ready') return undefined;
  const membership = readGraphMembership(key, registry, layer.runtime.workingMemoryIdentity);
  return {
    readGraph, layer, target, query: target.query.bind(target), catalog: store, row,
    read: { readGraph, membership },
    root: contextGraphDataUri(contextGraphId),
    options: queryOptions,
    counting: readGraphCheckCounting(target, options),
  };
}

type Verdict = 'consistent' | 'skipped' | 'interrupted' | { readonly direction: ReadGraphCheckDirection };

/**
 * Probe a sample of member graphs, and a sample of their subjects, under the
 * read graph's lock. The sample comes from the catalog: a member it has not
 * seen yet waits for a later sample or the full check.
 */
async function sampled(context: CheckContext, options: ReadGraphCheckOptions): Promise<Verdict> {
  const members = await memberGraphs(context, context.catalog);
  const sample = pick(members, options.sampleGraphs ?? DEFAULTS.sampleGraphs, options.random ?? Math.random);
  return context.layer.runtime.locks.withLocks([context.readGraph], async (): Promise<Verdict> => {
    if (!unchanged(context)) return 'skipped';
    for (const graph of sample) {
      if (await lacksTriple(context, graph)) return mismatch(context, 'missing', 'sampled', options);
      for (const subject of await subjects(context, graph, options.sampleSubjects ?? DEFAULTS.sampleSubjects)) {
        if (await holdsUnheld(context, subject)) return mismatch(context, 'unheld', 'sampled', options);
      }
    }
    // Probe rows from the read graph itself too: a vanished subject cannot be
    // selected from any member. No DISTINCT, ordering or offset: at most this
    // many rows are consumed, even when one subject has millions of triples.
    for (const subject of await readGraphSubjects(context, options.sampleSubjects ?? DEFAULTS.sampleSubjects)) {
      if (await holdsUnheld(context, subject)) return mismatch(context, 'unheld', 'sampled', options);
    }
    return 'consistent';
  });
}

/**
 * Equal sizes prove equality only once every member counted is known to hold
 * no triple the read graph lacks. Both phases therefore list the members from
 * the store itself, never from a catalog that may lag behind it, and a member
 * that appears after the first listing is probed in the window of the count.
 */
async function full(context: CheckContext, options: ReadGraphCheckOptions): Promise<Verdict> {
  return context.layer.runtime.locks.trackRequests(context.readGraph, (requests) =>
    verifyMembers(context, options, requests));
}

async function verifyMembers(context: CheckContext, options: ReadGraphCheckOptions, requests: () => number): Promise<Verdict> {
  const attempts = options.attempts ?? DEFAULTS.attempts;
  const chunk = options.chunkGraphs ?? DEFAULTS.chunkGraphs;
  // Probes are independent. Keep the normal yield cadence, but never make a
  // successful probe compete with the next member for the same retry budget.
  const listing = memberGraphListingQuery(context.target, context.root);
  const members = await storedMemberGraphs(context, listing);
  // A lock request may have changed any earlier member, even if the total
  // stayed equal. Reuse only coverage obtained after the last such request.
  const probed = new Map<string, number>();
  for (const [index, graph] of members.entries()) {
    const found = await withoutWrites(context, attempts, (attempt) => {
      probed.set(graph, requests());
      return lacksTriple(attempt, graph);
    });
    if (found === 'interrupted' || found === 'skipped') return found;
    if (found) return markUnderLock(context, 'missing', options);
    if ((index + 1) % chunk === 0 || index + 1 === members.length) await yieldLane(options.signal);
  }

  // Distinct contributions depend on earlier holders. Never carry a subtotal
  // across a write, or keep issuing expensive queries for a discarded pass.
  const counted = await withoutWrites(context, attempts, async (attempt) => {
    const graphs = await storedMemberGraphs(attempt, listing);
    // An expensive or interrupted count must not mask a missing triple.
    let refreshed = 0;
    for (const graph of graphs) {
      if (probed.get(graph) === requests()) continue;
      if (await lacksTriple(attempt, graph)) return 'missing' as const;
      if (++refreshed % chunk === 0) await yieldLane(options.signal);
    }
    let distinct = 0;
    for (const graph of graphs) {
      distinct += await firstHeld(attempt, graph);
      await yieldLane(options.signal);
    }
    return { distinct, size: await count(attempt, readGraphSizeQuery(attempt.readGraph)) };
  });
  if (counted === 'interrupted' || counted === 'skipped') return counted;
  if (counted === 'missing') return markUnderLock(context, 'missing', options);
  if (counted.size === counted.distinct) return 'consistent';
  return markUnderLock(context, counted.size > counted.distinct ? 'unheld' : 'missing', options);
}

/**
 * Run `work` until one run overlaps no write to the read graph: its lock was
 * free when the run started and when it ended, and nobody took it in between.
 */
async function withoutWrites<T>(
  context: CheckContext,
  attempts: number,
  work: (attempt: CheckRead) => Promise<T>,
): Promise<T | 'skipped' | 'interrupted'> {
  const { locks } = context.layer.runtime;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    context.options.signal?.throwIfAborted();
    const pending = locks.pendingWrites(context.readGraph);
    if (pending) {
      await pending;
      context.options.signal?.throwIfAborted();
      if (!unchanged(context)) return 'skipped';
    }
    const observed = await locks.observeWithCheckpoint(context.readGraph, (checkpoint) => work({
      readGraph: context.readGraph, options: context.options, read: context.read, counting: context.counting,
      query(sparql, options) {
        checkpoint();
        return context.query(sparql, options);
      },
    }));
    context.options.signal?.throwIfAborted();
    if (!unchanged(context)) return 'skipped';
    if (!observed.overlapped) return observed.value;
  }
  return 'interrupted';
}

/** Mark the read graph dirty for a mismatch found without its lock, if its row has not moved on since. */
async function markUnderLock(context: CheckContext, direction: ReadGraphCheckDirection, options: ReadGraphCheckOptions): Promise<Verdict> {
  return context.layer.runtime.locks.withLocks([context.readGraph], async () =>
    unchanged(context) ? mismatch(context, direction, 'full', options) : 'skipped');
}

/** Under the read graph's lock: mark it dirty, in the mirror first, then in the store, and alert. */
async function mismatch(context: CheckContext, direction: ReadGraphCheckDirection, mode: ReadGraphCheckMode, options: ReadGraphCheckOptions): Promise<Verdict> {
  const mark = await markReadGraphDirtyUnderLock(context.layer.runtime, context.target, context.row, context.options);
  const stored = mark.stored
    ? 'it is marked dirty'
    : `it is marked dirty in this process, but its stored state could not be changed (${mark.error instanceof Error ? mark.error.message : String(mark.error)})`;
  const what = direction === 'missing'
    ? 'a member graph holds a triple it lacks'
    : 'it holds a triple that no member graph holds';
  (options.alert ?? ((message: string) => console.error(message)))(
    `[read-graph-check] Read graph <${context.readGraph}> does not equal the union of its member graphs `
      + `(${mode} check): ${what}. ${stored[0]!.toUpperCase()}${stored.slice(1)}, and is rebuilt before it serves again.`,
  );
  return { direction };
}

/** The row this check started from is still the mirror's. */
function unchanged(context: CheckContext): boolean {
  const row = context.layer.runtime.mirror.get(context.readGraph);
  return row !== undefined && row.state === 'ready' && row.generation === context.row.generation;
}

/**
 * The member graphs the store holds now, enumerated by one query rather than
 * read from any graph list an adapter or a decorator may cache: the adapter's
 * own listing form ({@link memberGraphListingQuery}), narrowed to the context
 * graph, under the internal catalog ceiling.
 */
async function storedMemberGraphs(context: CheckRead, query: string): Promise<string[]> {
  const result = await readCompleteGraphCatalog(context.options, (internal) => context.query(query, internal));
  if (result.type !== 'bindings') throw new Error('A read-graph check expected graph bindings');
  const graphs = result.bindings.map((row) => row['g']).filter((graph): graph is string => typeof graph === 'string');
  return [...new Set(graphs)].filter((graph) => matchesGraphNameTest(context.read.membership, graph)).sort(compareCodePoint);
}

/**
 * The query that lists the context graph's graphs that hold a quad: its root
 * graph and the graphs under `root/`, not those of a context graph whose ID
 * extends this one. It takes the form the store's adapter lists its graphs
 * with, so that the store itself narrows the list. Blazegraph applies that
 * narrowing to the graph names of its quads, but not to its named-graph
 * enumeration, which the other adapters read.
 */
export function memberGraphListingQuery(target: TripleStore, root: string): string {
  const under = `FILTER(?g = <${assertSafeIri(root)}> || STRSTARTS(STR(?g), "${escapeSparqlLiteral(`${root}/`)}"))`;
  if (isBlazegraph(target)) {
    // Materialize distinct graph names before filtering. Filtering the quad pattern
    // directly prevents Blazegraph from using its fast distinct graph enumeration.
    return `SELECT ?g WITH { ${BLAZEGRAPH_GRAPH_LIST_QUERY} } AS %names WHERE { INCLUDE %names . ${under} }`;
  }
  return `SELECT ?g WHERE { ${nonEmptyNamedGraphEnumerationPattern('g')} ${under} }`;
}

/** The member graphs of the read graph in `store`'s graph list, in code-point order. */
async function memberGraphs(context: CheckContext, store: TripleStore): Promise<string[]> {
  const listed = await readGraphInventoryByPrefix(store, `${context.root}/`, context.options);
  return [...new Set([context.root, ...listed.graphs])]
    .filter((graph) => matchesGraphNameTest(context.read.membership, graph))
    .sort(compareCodePoint);
}

/** Up to `limit` IRI subjects of one member graph. */
async function subjects(context: CheckContext, graph: string, limit: number): Promise<string[]> {
  if (limit < 1) return [];
  const result = await context.query(
    `SELECT DISTINCT ?s WHERE { GRAPH <${assertSafeIri(graph)}> { ?s ?p ?o } FILTER(isIRI(?s)) } LIMIT ${Math.floor(limit)}`,
    context.options,
  );
  if (result.type !== 'bindings') return [];
  return result.bindings.map((row) => row['s']).filter((value): value is string => typeof value === 'string');
}

/** A bounded row sample; duplicates reduce coverage but never increase scan work. */
async function readGraphSubjects(context: CheckContext, limit: number): Promise<string[]> {
  if (!Number.isFinite(limit) || limit < 1) return [];
  const result = await context.query(
    `SELECT ?s WHERE { GRAPH <${assertSafeIri(context.readGraph)}> { ?s ?p ?o } } LIMIT ${Math.floor(limit)}`,
    context.options,
  );
  if (result.type !== 'bindings') throw new Error('A read-graph subject sample expected bindings');
  return [...new Set(result.bindings.map((row) => row['s']).filter((value): value is string => typeof value === 'string'))];
}

/** Whether member graph `graph` holds a triple that R lacks. */
async function lacksTriple(context: CheckRead, graph: string): Promise<boolean> {
  if (context.counting === undefined) return ask(context, readGraphMissingTripleAsk(context.readGraph, graph));
  const row = await firstRow(context, readGraphHeldTripleCount(context.readGraph, graph));
  return countOf(row['n']) < countOf(row['size']);
}

/** The triples of member graph `graph` that no member earlier in code-point order holds. */
async function firstHeld(context: CheckRead, graph: string): Promise<number> {
  if (context.counting === undefined) return count(context, readGraphFirstHolderCountQuery(context.read, graph));
  const row = await firstRow(context, readGraphEarlierHeldCount(context.read, graph, context.counting.engine));
  return countOf(row['size']) - countOf(row['n']);
}

/**
 * Whether R holds a triple of `subject` that no member holds, among the head
 * of its triples when counting; `false` for a subject the probe cannot name
 * (a blank node, an unsafe IRI).
 */
async function holdsUnheld(context: CheckContext, subject: string): Promise<boolean> {
  const { counting } = context;
  let probe: string;
  try {
    probe = counting === undefined
      ? readGraphUnheldSubjectAsk(context.read, subject)
      : readGraphUnheldSubjectHead(context.read, subject, { engine: counting.engine, limit: counting.subjectHead });
  } catch {
    return false;
  }
  if (counting === undefined) return ask(context, probe);
  return (await count(context, probe)) > 0;
}

async function ask(context: CheckRead, sparql: string): Promise<boolean> {
  const result = await context.query(sparql, context.options);
  if (result.type !== 'boolean') throw new Error('A read-graph check expected a boolean answer');
  return result.value;
}

async function count(context: CheckRead, sparql: string): Promise<number> {
  return countOf((await firstRow(context, sparql))['n']);
}

async function firstRow(context: CheckRead, sparql: string): Promise<Readonly<Record<string, string>>> {
  const result = await context.query(sparql, context.options);
  return (result.type === 'bindings' ? result.bindings[0] : undefined) ?? {};
}

function countOf(value: string | undefined): number {
  const match = value === undefined ? null : /^"?(\d+)/.exec(value);
  if (!match) throw new Error('A read-graph check expected a count');
  return Number(match[1]);
}

function isBlazegraph(target: TripleStore): boolean {
  return findTripleStoreCapability(target, (candidate): candidate is BlazegraphStore => candidate instanceof BlazegraphStore) !== null;
}

function pick<T>(items: readonly T[], limit: number, random: () => number): T[] {
  if (items.length <= limit) return [...items];
  const pool = [...items];
  for (let at = 0; at < limit; at += 1) {
    const swap = at + Math.floor(random() * (pool.length - at));
    [pool[at], pool[swap]] = [pool[swap]!, pool[at]!];
  }
  return pool.slice(0, limit);
}

async function yieldLane(signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve) => setImmediate(resolve));
  signal?.throwIfAborted();
}

const LAYER_LABELS: Record<MemoryLayer, string> = {
  [MemoryLayer.WorkingMemory]: 'wm',
  [MemoryLayer.SharedWorkingMemory]: 'swm',
  [MemoryLayer.VerifiableMemory]: 'vm',
};

function layerOf(readGraph: string): string {
  const key = parseReadGraphIri(readGraph);
  return key ? LAYER_LABELS[key.layer] : 'other';
}

function record(mode: ReadGraphCheckMode, outcome: ReadGraphCheckOutcome | 'error', layer: string, startedAt: number, direction?: ReadGraphCheckDirection): void {
  try {
    const metrics = getMetrics();
    metrics.storeReadGraphChecksTotal.add(1, { mode, outcome, layer });
    metrics.storeReadGraphCheckMs.record(Math.max(0, performance.now() - startedAt), { mode, outcome });
    if (direction) metrics.storeReadGraphMismatchesTotal.add(1, { mode, direction, layer });
  } catch {
    // Telemetry must never change a check's result.
  }
}
