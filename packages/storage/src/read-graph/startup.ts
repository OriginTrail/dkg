// SPDX-License-Identifier: Apache-2.0

/**
 * The start-up of a release that maintains read graphs: once per process,
 * after the store is built and before anything writes.
 *
 * It reads every row once. The read graphs the process maintains (their mode
 * is `build` or `serve`, and the adapter declares every method the layer
 * plans) keep a `ready` row built under versions this release accepts, whose
 * membership the registry recorded for its context graph still gives
 * (`./registry-record.ts`): the layer maintained every write since it was
 * published, no registry change went unmarked, and no dirty mark of it
 * stayed unstored (`./mark-journal.ts`); without a data directory, where no
 * journal can keep such a mark, none stays ready. Every other row of
 * theirs gets a new generation and the state `dirty`, whatever its state, so
 * nothing an earlier process left in flight passes a fence; a damaged row, or
 * one whose generation cannot grow, is replaced by a dirty row at a new random
 * generation. A working-memory read graph is kept the same way only when the
 * node's data directory records the identity it was built under: start-up
 * installs that rule, and the agent's own installation then marks dirty those
 * whose agent owns other addresses (`installWorkingMemoryIdentity`). Without
 * a record it is marked dirty. The rows it does not
 * maintain take the rule of a release that does not maintain read graphs:
 * dirty, unless they already are. A build an earlier process left in the
 * middle goes on from its record of progress (`./build-progress.ts`) only on
 * a store where no copy that process sent can land past the fences start-up
 * moves: one that applies one update at a time, or the Oxigraph server the
 * daemon runs itself, which each start replaces (`settlesEarlierProcessUpdates`).
 * With a data directory the record names, whose journal names its read graph
 * at no generation, start-up starts its rebuild after the mark and carries the
 * record over.
 *
 * It then reads the rows back, makes the backend's mirror hold exactly the
 * maintained ones, reads the registry of each context graph that has one, so
 * the layer maintains every write from the first, and records that registry.
 * A store that went back to an earlier state as start-up ran may have lost the
 * marks it stored, and a mirror that holds nothing yet has none the runtime
 * could mark again: start-up then loads again, at most three times in all,
 * and the journal stays until the store keeps the marks.
 * Without anything to
 * maintain it is the start-up of a release that does not maintain read graphs
 * (`markReadGraphsDirtyAtStart`), after a look for registry records that
 * outlived their state rows.
 */

import { MemoryLayer, parseReadGraphIri, type ReadGraphKey } from '@origintrail-official/dkg-core';
import { isReadGraphStateGraph } from '../graph-enumeration-visibility.js';
import { mayHoldReadGraphPartitions, noteReadGraphPartitions } from '../read-graph-partition-marker.js';
import { markReadGraphsDirtyAtStart } from '../read-graph-partition-startup.js';
import { noteStoreMayHoldReadGraphPartitions, readGraphPartitionMaintenanceStore } from '../read-graph-partition-store.js';
import type { QueryOptions, TripleStore } from '../triple-store.js';
import { missingReadGraphMethods } from './adapter-contract.js';
import { noteReadGraphPartitionsOfRuntime, readGraphDataDirectoryId } from './data-directories.js';
import {
  clearUnstoredReadGraphMarks, readGraphMarkJournalIds, readGraphMarksAtStart, unstoredReadGraphMarksText, useReadGraphMarkJournal,
} from './mark-journal.js';
import { readGraphRecoveryGeneration } from './recovery.js';
import { endReadGraphFences } from './registry-fences.js';
import type { ReadGraphBackendRuntime } from './runtime.js';
import { REGISTRY_CHANGED, logReadGraphs, logReadGraphsMarkedDirty } from './service-log.js';
import { resumeReadGraphBuildsAtStart } from './build-progress.js';
import { readGraphLayerOf, type ReadGraphStore } from './read-graph-store.js';
import { readStoredReadGraphRow } from './rebuild.js';
import { keepsAnyReadGraph, readGraphModeOf } from './settings.js';
import { readReadGraphRegistryFacts, registrySnapshotOfFacts, sameRegistry, type ReadGraphRegistryFact } from './registry-recognition.js';
import {
  noteReadGraphRegistryRecord,
  parseReadGraphRegistryRecords,
  readGraphMembershipDiffers,
  readGraphRegistryRecordsQuery,
  recordReadGraphRegistry,
} from './registry-record.js';
import { readGraphMembership, type ReadGraphRegistrySnapshot } from './membership.js';
import { installRecordedWorkingMemoryIdentity, noteWorkingMemoryIdentityDirectory } from './working-memory-identity.js';
import {
  CURRENT_READ_GRAPH_VERSIONS,
  MAX_READ_GRAPH_GENERATION,
  isReadGraphRowAccepted,
  newReadGraphGeneration,
  parseReadGraphStateRows,
  nextReadGraphState,
  readGraphStateMarkDirty,
  readGraphStateMarkDirtyAtStart,
  readGraphStateReset,
  readGraphStateRowsQuery,
  type ReadGraphStateRow,
  type ReadGraphVersions,
} from './state.js';

/** Rows per start-up mark: on Blazegraph one operation costs about as much for one row as for a thousand. */
const ROWS_PER_MARK = 1_000;
/** Loads of a backend's mirror one start-up makes while the store keeps going back to an earlier state as it loads. */
const LOAD_ATTEMPTS = 3;
/** Operations per request when rows are replaced; one row's two operations are never split. */
const OPERATIONS_PER_REQUEST = 256;
/** Why a start-up marks a read graph its journal names (`./mark-journal.ts`), for the node's log. */
const UNSTORED_MARK = 'the store did not take an earlier mark of it';

export interface ReadGraphStartOptions {
  readonly dataDir?: string;
  readonly signal?: AbortSignal;
  readonly log?: (message: string) => void;
  /**
   * Whether this process maintains the read graph of a key: its mode is
   * `build` or `serve`. Without it, those that the runtime's settings
   * (`query.readGraphs`) keep; with no setting other than `off`, none.
   */
  readonly maintains?: (key: ReadGraphKey) => boolean;
  readonly versions?: ReadGraphVersions;
}

export interface ReadGraphStartResult {
  /** Rows marked dirty or replaced. */
  readonly marked: number;
  /** Rows the mirror holds afterwards: the read graphs the layer maintains from now on. */
  readonly maintained: number;
}

/** Start read graphs on a store before anything writes. See the module documentation. */
export async function startReadGraphs(store: TripleStore, options: ReadGraphStartOptions = {}): Promise<ReadGraphStartResult> {
  const layer = readGraphLayerOf(store);
  const modes = layer?.runtime.modes;
  const maintains = options.maintains
    ?? (modes && keepsAnyReadGraph(modes) ? (key: ReadGraphKey) => readGraphModeOf(modes, key) !== 'off' : undefined);
  if (!maintains || !layer || missingReadGraphMethods(layer.innerStore, layer.adapterCapabilities).length > 0) {
    await noteRecordOnlyPartitions(store, options);
    return { marked: await markReadGraphsDirtyAtStart(store, options), maintained: 0 };
  }
  const target = readGraphPartitionMaintenanceStore(store);
  const versions = options.versions ?? CURRENT_READ_GRAPH_VERSIONS;
  const queryOptions: QueryOptions = { priority: 'background', source: 'storage.readGraphStartup', ...(options.signal ? { signal: options.signal } : {}) };
  // Another start-up of this process loads or loaded the backend's mirror, and its store objects maintain their writes
  // by it: clearing it would let those writes pass unmaintained. This one waits for it, and applies only its own data
  // directory's journal. Its agent may start alone next time, so from now on the marks the store refuses go there too.
  // A failed load is tried again by the first start-up that finds it still the latest; the others wait for that one.
  const loaded = LOADS.get(layer.runtime);
  if (loaded !== undefined && await loaded) {
    if (options.dataDir !== undefined) useReadGraphMarkJournal(layer.runtime, options.dataDir);
    if (options.dataDir !== undefined) noteWorkingMemoryIdentityDirectory(layer.runtime, options.dataDir);
    const marked = options.dataDir === undefined ? 0 : await markJournaledRows(store, target, layer.runtime, options.dataDir, queryOptions);
    return { marked, maintained: layer.runtime.mirror.size };
  }
  if (loaded !== undefined && LOADS.get(layer.runtime) !== loaded) return startReadGraphs(store, options);
  const loading = loadReadGraphs(store, layer, options, maintains, target, versions, queryOptions);
  LOADS.set(layer.runtime, loading.then(() => true, () => false));
  return loading;
}

/** Load a backend's mirror: the start-up proper, once per process and backend. See the module documentation. */
async function loadReadGraphs(
  store: TripleStore,
  layer: ReadGraphStore,
  options: ReadGraphStartOptions,
  maintains: (key: ReadGraphKey) => boolean,
  target: TripleStore,
  versions: ReadGraphVersions,
  queryOptions: QueryOptions,
  attempt = 1,
): Promise<ReadGraphStartResult> {
  const { mirror, registries } = layer.runtime;
  // Only the start-up that loads the mirror installs the recorded identity. A later one leaves the running rule to the
  // store objects already using it, and its data directory records that identity from then on.
  const recorded = options.dataDir === undefined ? undefined : installRecordedWorkingMemoryIdentity(layer.runtime, options.dataDir);
  // The backend's recovery generation now is the one later restarts are told by, and the one the marks this start-up
  // stores have to outlast before the journal that named them goes.
  const recovery = readGraphRecoveryGeneration(store, layer.runtime);
  for (const row of mirror.rows()) mirror.remove(row.readGraph);

  const found = await stateRows(target, queryOptions);
  // A registry record can outlive the last state row of its context graph: the partition exists all the same.
  const records = await registryRecords(target, queryOptions);
  const holdsPartitions = found.count > 0 || records.size > 0;
  if (holdsPartitions) noteReadGraphPartitionsOfRuntime(layer.runtime, options.dataDir);
  if (holdsPartitions || (options.dataDir !== undefined && mayHoldReadGraphPartitions(options.dataDir))) {
    noteStoreMayHoldReadGraphPartitions(target);
  }
  // The marks a process could not store from here on go to the data directory's journal.
  const journaled = options.dataDir !== undefined ? readGraphMarksAtStart(options.dataDir, found.rows) : new Map<string, Set<number>>();
  if (options.dataDir !== undefined) useReadGraphMarkJournal(layer.runtime, options.dataDir);
  if (found.count === 0) return { marked: 0, maintained: 0 };

  const maintained = (readGraph: string) => {
    const key = parseReadGraphIri(readGraph);
    return key !== undefined && maintains(key);
  };
  // The registry of each context graph with a row that could stay ready, and the one recorded for its ready rows.
  const current = new Map<string, { readonly snapshot: ReadGraphRegistrySnapshot; readonly facts: ReadGraphRegistryFact[] }>();
  const readRegistry = async (contextGraphId: string) => {
    let read = current.get(contextGraphId);
    if (!read) {
      const facts = await readReadGraphRegistryFacts(target, contextGraphId, queryOptions);
      read = { snapshot: registrySnapshotOfFacts(contextGraphId, facts), facts };
      current.set(contextGraphId, read);
    }
    return read;
  };
  // A maintained row that may stay ready, if its registry did not move. Without a data directory, no journal kept
  // the dirty marks the store refused, so no ready row can be trusted across a start. A mark at any generation counts:
  // a build that went on from the copies of a marked generation publishes them under a newer one.
  const mayKeep = (row: ReadGraphStateRow) => options.dataDir !== undefined && maintained(row.readGraph) && keepsReady(row, versions, recorded !== undefined)
    && !journaled.has(row.readGraph);
  for (const row of found.rows) if (mayKeep(row)) await readRegistry(parseReadGraphIri(row.readGraph)!.scope.contextGraphId);
  const followsRecord = (row: ReadGraphStateRow) => {
    const key = parseReadGraphIri(row.readGraph)!;
    const record = records.get(key.scope.contextGraphId);
    return record !== undefined
      && !readGraphMembershipDiffers(key, record, current.get(key.scope.contextGraphId)!.snapshot, layer.runtime.workingMemoryIdentity);
  };
  const marked: string[] = [];
  const replaced = found.damaged.filter((readGraph) => parseReadGraphIri(readGraph) !== undefined);
  // Why each maintained ready row does not stay ready, for the node's log.
  const reasons = new Map<string, string[]>();
  for (const row of found.rows) {
    if (maintained(row.readGraph) ? mayKeep(row) && followsRecord(row) : row.state === 'dirty') continue;
    (row.generation < MAX_READ_GRAPH_GENERATION ? marked : replaced).push(row.readGraph);
    if (row.state !== 'ready' || !maintained(row.readGraph)) continue;
    const reason = options.dataDir === undefined ? 'this start names no data directory, where marks the store did not take are kept'
      : journaled.has(row.readGraph) ? UNSTORED_MARK
        : !isReadGraphRowAccepted(row, versions) ? 'another version of the node built it'
          : !mayKeep(row) ? 'the working-memory identity it was built under is not on record'
            : `${REGISTRY_CHANGED} while no process kept it, or is not on record`;
    reasons.set(reason, [...(reasons.get(reason) ?? []), row.readGraph]);
  }
  for (const [reason, readGraphs] of reasons) logReadGraphs(`Marked dirty at start, to be rebuilt (${reason})`, readGraphs);
  if (marked.length + replaced.length > 0) {
    if (!target.update) throw new Error('This store cannot mark its read graphs dirty: it has no update()');
    for (let at = 0; at < marked.length; at += ROWS_PER_MARK) {
      await target.update(readGraphStateMarkDirtyAtStart(marked.slice(at, at + ROWS_PER_MARK)), queryOptions);
    }
    const resets = replaced.map((readGraph) => readGraphStateReset({
      readGraph,
      state: 'dirty',
      generation: newReadGraphGeneration(),
      ruleVersion: versions.ruleVersion,
      builderVersion: versions.builderVersion,
    }));
    const perRequest = OPERATIONS_PER_REQUEST / 2;
    for (let at = 0; at < resets.length; at += perRequest) {
      await target.update(resets.slice(at, at + perRequest).join(';\n'), queryOptions);
    }
  }
  // Only where the journal kept every mark the store refused and names none of the read graph, and in working memory
  // only under a recorded identity. A store that runs updates side by side may still apply a copy the earlier process
  // sent, from the snapshot it read, after the fences moved: there every build starts over, unless the store is a
  // process the node replaces at each start, so the earlier process's updates ended with the process that ran them.
  const markedNow = new Set(marked);
  const own = options.dataDir === undefined ? undefined : readGraphDataDirectoryId(options.dataDir);
  const all = readGraphMarkJournalIds(layer.runtime);
  const settled = layer.adapterCapabilities?.serialUpdates === true || layer.adapterCapabilities?.settlesEarlierProcessUpdates === true;
  const journals = own !== undefined && all.includes(own) && settled ? { own, all } : undefined;
  const resumable = journals === undefined ? [] : found.rows.filter((row) => markedNow.has(row.readGraph) && maintained(row.readGraph)
    && !journaled.has(row.readGraph)
    && (recorded !== undefined || parseReadGraphIri(row.readGraph)?.layer !== MemoryLayer.WorkingMemory));
  try {
    const resumed = journals === undefined ? 0 : await resumeReadGraphBuildsAtStart(target, resumable, versions, async (key) =>
      readGraphMembership(key, (await readRegistry(key.scope.contextGraphId)).snapshot, layer.runtime.workingMemoryIdentity), queryOptions, journals);
    if (resumed > 0) options.log?.(`${resumed} read-graph build(s) an earlier process left go on where they stopped`);
  } catch (error) {
    // Such a row stays dirty, or reads back as the request left it: its build starts over, as it would have.
    options.signal?.throwIfAborted();
    options.log?.(`Read-graph builds could not go on from their progress (${error instanceof Error ? error.message : String(error)}); they start over`);
  }

  // Every read graph the journal named is dirty now: none stays ready or goes on from a record. The journal goes once
  // the store keeps those marks.
  if (options.dataDir !== undefined && journaled.size > 0 && await marksKept(store, target, layer.runtime, recovery, queryOptions)) {
    clearUnstoredReadGraphMarks(options.dataDir);
  }
  const after = await stateRows(target, queryOptions);
  // The store went back to an earlier state while this load ran: the rows may have lost the marks it stored, and the
  // runtime took note of it while the mirror was empty. The load goes again, from the journal that restart left.
  if (readGraphRecoveryGeneration(store, layer.runtime) !== recovery) {
    if (attempt >= LOAD_ATTEMPTS) {
      throw new Error(`Read graphs could not load: the store went back to an earlier state during each of ${attempt} loads`);
    }
    options.log?.('The store went back to an earlier state while read graphs loaded; they load again');
    return loadReadGraphs(store, layer, options, maintains, target, versions, queryOptions, attempt + 1);
  }
  for (const row of after.rows) if (maintained(row.readGraph)) mirror.set(row);
  // Before anything writes: the facts go in with the snapshot, so the layer predicts its first registry write from them.
  // Every row that does not follow this registry is dirty now, so it is the one to record.
  for (const contextGraphId of mirror.contextGraphIds()) {
    const { snapshot, facts } = await readRegistry(contextGraphId);
    registries.set(snapshot, facts);
    const record = records.get(contextGraphId);
    if (record !== undefined && sameRegistry(record, snapshot)) noteReadGraphRegistryRecord(layer.runtime, record);
    else await recordReadGraphRegistry(target, layer.runtime, snapshot, queryOptions, options.dataDir);
  }
  const count = marked.length + replaced.length;
  if (count > 0) options.log?.(`Marked ${count} read graph(s) dirty at start; ${mirror.size} are maintained`);
  return { marked: count, maintained: mirror.size };
}

/** A maintained row that stays `ready`: built under accepted versions, and in working memory only under a recorded identity. */
function keepsReady(row: ReadGraphStateRow, versions: ReadGraphVersions, identityRecorded: boolean): boolean {
  return row.state === 'ready' && isReadGraphRowAccepted(row, versions)
    && (identityRecorded || parseReadGraphIri(row.readGraph)?.layer !== MemoryLayer.WorkingMemory);
}

/**
 * With read graphs off, start-up looks for state rows only. A registry record
 * can outlive every state row of its context graph, so the records are looked
 * for too, and a store that holds one is noted as holding read-graph
 * partitions. A store that cannot be asked is noted all the same: unscoped
 * reads leaving out a partition that does not exist cost little.
 */
async function noteRecordOnlyPartitions(store: TripleStore, options: ReadGraphStartOptions): Promise<void> {
  const target = readGraphPartitionMaintenanceStore(store);
  const queryOptions: QueryOptions = { priority: 'background', source: 'storage.readGraphStartup', ...(options.signal ? { signal: options.signal } : {}) };
  try {
    if ((await registryRecords(target, queryOptions)).size === 0) return;
  } catch (error) {
    options.signal?.throwIfAborted();
    options.log?.(`Read-graph registry records could not be listed at start (${error instanceof Error ? error.message : String(error)}); unscoped reads leave the read-graph partition out`);
  }
  if (options.dataDir !== undefined) noteReadGraphPartitions(options.dataDir);
  noteStoreMayHoldReadGraphPartitions(target);
}

/** Each backend's load by a start-up of this process: whether it succeeded. */
const LOADS = new WeakMap<ReadGraphBackendRuntime, Promise<boolean>>();

/**
 * Apply a data directory's journal to a running mirror. Under each journaled
 * read graph's lock, a row stored in any state but dirty is marked dirty, in
 * the mirror and then in the store, at whatever generation the journal names
 * it: a newer one does not show the contents were copied afresh, as a build
 * that went on from its record carries an earlier generation's copies to it.
 * A journal noted incomplete counts every read graph of the mirror. The
 * journal is removed once every such mark is stored and the store keeps it
 * ({@link marksKept}), and only if nothing was added to it meanwhile.
 */
async function markJournaledRows(
  store: TripleStore,
  target: TripleStore,
  runtime: ReadGraphBackendRuntime,
  dataDir: string,
  options: QueryOptions,
): Promise<number> {
  const recovery = readGraphRecoveryGeneration(store, runtime);
  const journal = unstoredReadGraphMarksText(dataDir);
  let marked = 0;
  let unstored = false;
  for (const readGraph of readGraphMarksAtStart(dataDir, runtime.mirror.rows()).keys()) {
    await runtime.locks.withLocks([readGraph], async () => {
      const stored = await readStoredReadGraphRow(target, readGraph, options);
      if (stored.row === undefined || stored.row.state === 'dirty') return;
      // A paused one is dirty in the mirror already, and its registry's next read must not put it back.
      logReadGraphsMarkedDirty(runtime, [readGraph], UNSTORED_MARK);
      endReadGraphFences(runtime, [readGraph]);
      const row = runtime.mirror.get(readGraph);
      if (row && row.state !== 'dirty') runtime.mirror.set(nextReadGraphState(row, { kind: 'mark-dirty' })!);
      try {
        await target.update!(readGraphStateMarkDirty(readGraph), options);
        marked += 1;
      } catch {
        unstored = true;
      }
    });
  }
  if (journal !== undefined && !unstored && await marksKept(store, target, runtime, recovery, options)) clearUnstoredReadGraphMarks(dataDir, journal);
  return marked;
}

/**
 * Whether the store keeps the marks a start-up stored, so that the journal
 * which named them may go: it has them on disk, where it writes its snapshot
 * later than an update returns (`flush()`), and it did not go back to an
 * earlier state since `recovery`. Where not, the journal stays, and the next
 * start-up marks those read graphs dirty again.
 */
async function marksKept(
  store: TripleStore,
  target: TripleStore,
  runtime: ReadGraphBackendRuntime,
  recovery: number,
  options: QueryOptions,
): Promise<boolean> {
  try {
    await target.flush?.(options);
  } catch {
    return false;
  }
  return readGraphRecoveryGeneration(store, runtime) === recovery;
}

async function registryRecords(store: TripleStore, options: QueryOptions) {
  const result = await store.query(readGraphRegistryRecordsQuery(), options);
  if (result.type !== 'bindings') throw new Error('Read-graph start-up expected registry-record bindings');
  return parseReadGraphRegistryRecords(result.bindings);
}

async function stateRows(store: TripleStore, options: QueryOptions) {
  const result = await store.query(readGraphStateRowsQuery(), options);
  if (result.type !== 'bindings') throw new Error('Read-graph start-up expected state-row bindings');
  const bindings = result.bindings.filter((binding) => binding.stateGraph !== undefined && isReadGraphStateGraph(binding.stateGraph));
  return { count: bindings.length, ...parseReadGraphStateRows(bindings) };
}
