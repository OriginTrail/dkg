import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readGraphIri, readGraphStateGraphIri, type ReadGraphKey } from '@origintrail-official/dkg-core';
import type { OxigraphStoreOptions } from '../src/adapters/oxigraph-read-only.js';
import { missingReadGraphMethods, streamingAdapterOf, type ReadGraphStreamingAdapter } from '../src/read-graph/adapter-contract.js';
import {
  READ_GRAPH_BUILD_PROGRESS_PREDICATE,
  mayResumeReadGraphBuild,
  parseReadGraphBuildProgress,
  readGraphBuildProgressDelete,
  readGraphBuildProgressRecordsQuery,
  readGraphBuildProgressUpdate,
  readGraphMembershipFingerprint,
  readStoredReadGraphBuildProgress,
  resumableReadGraphBuildProgress,
  resumeReadGraphBuildsAtStart,
  type ReadGraphBuildProgress,
} from '../src/read-graph/build-progress.js';
import { ReadGraphBuilder } from '../src/read-graph/builder.js';
import { checkReadGraph } from '../src/read-graph/check.js';
import {
  READ_GRAPH_DATA_DIRECTORY_TOKEN_FILE, addReadGraphDataDirectory, makeReadGraphDataDirectoryId, readGraphDataDirectoryId,
} from '../src/read-graph/data-directories.js';
import {
  READ_GRAPH_MARK_JOURNAL, READ_GRAPH_MARK_JOURNAL_INCOMPLETE, noteUnstoredReadGraphMark, readGraphMarkJournalIds, readGraphMarkJournalPath,
  readUnstoredReadGraphMarks, useReadGraphMarkJournal,
} from '../src/read-graph/mark-journal.js';
import { readGraphMembership } from '../src/read-graph/membership.js';
import { wrapReadGraphLayer, type ReadGraphStore } from '../src/read-graph/read-graph-store.js';
import { guardReadGraphPartition } from '../src/read-graph-partition-store.js';
import {
  buildReadGraph,
  markReadGraphDirty,
  readStoredReadGraphRow,
  removeReadGraph,
  type ReadGraphBatching,
  type ReadGraphJobContext,
} from '../src/read-graph/rebuild.js';
import {
  CURRENT_READ_GRAPH_VERSIONS,
  MAX_READ_GRAPH_GENERATION,
  parseReadGraphStateRows,
  readGraphStateCompareAndSet,
  readGraphStateRowsQuery,
  servingReadGraphGeneration,
  type ReadGraphStateRow,
} from '../src/read-graph/state.js';
import { startReadGraphs } from '../src/read-graph/startup.js';
import { readGraphHeldTripleCount, readGraphMemberStreamQuery } from '../src/read-graph/statements.js';
import { noteReadGraphStoreRestored } from '../src/read-graph/store-restored.js';
import { StoreOperationTimeoutError } from '../src/store-operation-timeout.js';
import type { TripleStore, UpdateOptions } from '../src/triple-store.js';
import {
  READ_GRAPH_WORKING_MEMORY_IDENTITY_FILE,
  installWorkingMemoryIdentity,
  type WorkingMemoryNodeIdentity,
} from '../src/read-graph/working-memory-identity.js';
import { copiedGraphs } from './helpers/read-graph-build-resume.js';
import { streamAsBlazegraphDoes } from './helpers/read-graph-builder-qualification.js';
import { AGENT, isLayerMember, layerFixture, q, readyRow, type LayerFixture } from './helpers/read-graph-layer-conformance.js';
import { PlanningOxigraphStore } from './helpers/read-graph-planning-store.js';

/**
 * An adapter that offers only the methods it plans, and lets a test act on each update before it is sent. With
 * `persistPath`, it writes its snapshot there, as the embedded store does, some time after an update returns.
 */
class HookedStore extends PlanningOxigraphStore {
  onUpdate: ((sparql: string) => Promise<void> | void) | undefined;
  constructor(persistPath?: string, options?: OxigraphStoreOptions) {
    super(persistPath, options);
    for (const method of missingReadGraphMethods(this, this.readGraphCapabilities)) {
      Object.defineProperty(this, method, { value: undefined, configurable: true, writable: true });
    }
  }
  override async update(sparql: string, options?: UpdateOptions): Promise<void> {
    await this.onUpdate?.(sparql);
    return super.update(sparql, options);
  }
}

/** One member graph per copy batch, and a record of progress after each. */
const BATCHING: Partial<ReadGraphBatching> = { pauseRatio: 0, graphsPerBatch: 1, maxGraphsPerBatch: 1, checkpointMs: 0, retryDelayMs: 1 };
const FINGERPRINT = 'a'.repeat(64);
const [JOURNAL_A, JOURNAL_B] = ['0123456789abcdef', 'fedcba9876543210'];

let sequence = 0;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A fresh context graph with six more verifiable-memory graphs. Its whole verifiable-memory read graph copies, one
 * per batch: the root and the `code` sub-graph, then `/1`, `/2`, `/r10` … `/r15` and the sub-graph's `/3`.
 */
async function open(adapter = new HookedStore()) {
  const fixture = layerFixture(`progress-${sequence += 1}`);
  const layer = wrapReadGraphLayer(adapter, { backend: 'oxigraph' });
  const store = guardReadGraphPartition(layer);
  const extra = Array.from({ length: 6 }, (_, i) => `${fixture.root}/_verifiable_memory/${AGENT}/r${10 + i}`);
  await adapter.insert([
    ...fixture.facts,
    ...[...fixture.graphs, ...extra].flatMap((graph, i) => [q('urn:s:shared', '"both"', graph), q(`urn:s:${i}`, `"v${i}"`, graph)]),
  ]);
  const dataDir = mkdtempSync(join(tmpdir(), 'read-graph-progress-'));
  dirs.push(dataDir);
  // Its journal takes the marks the store refuses, as a start-up in it makes it: the records of this process name it.
  useReadGraphMarkJournal(layer.runtime, dataDir);
  const context: ReadGraphJobContext = { store, dataDir, batching: BATCHING };
  const order = [
    fixture.root, `${fixture.root}/code`, `${fixture.root}/_verifiable_memory/${AGENT}/1`, `${fixture.root}/_verifiable_memory/${AGENT}/2`,
    ...extra, `${fixture.root}/code/_verifiable_memory/${AGENT}/3`,
  ];
  const [vm] = fixture.keys as [ReadGraphKey];
  return { adapter, fixture, layer, store, context, dataDir, extra, order, vm, wholeVm: fixture.readGraphs.wholeVm };
}
type Opened = Awaited<ReturnType<typeof open>>;

/** Fail copy batch `failing` of a build with an error that is not a timeout: the build stops, its row `building`. */
async function stopAt(opened: Opened, failing: number): Promise<ReadGraphStateRow> {
  let copies = 0;
  opened.adapter.onUpdate = (sparql) => {
    if (copiedGraphs(sparql) !== undefined && (copies += 1) === failing) throw new Error('connection reset');
  };
  await expect(buildReadGraph(opened.context, opened.vm)).rejects.toThrow('connection reset');
  opened.adapter.onUpdate = undefined;
  const stopped = (await readStoredReadGraphRow(opened.adapter, opened.wholeVm)).row!;
  expect(stopped.state).toBe('building');
  return stopped;
}

/** The member graphs of every copy batch the adapter is asked to send from now on. */
function watchCopies(adapter: HookedStore): string[] {
  const sent: string[] = [];
  adapter.onUpdate = (sparql) => { sent.push(...(copiedGraphs(sparql) ?? [])); };
  return sent;
}

/** A new process over the same store: a new layer and runtime. */
function restart(adapter: HookedStore) {
  const layer = wrapReadGraphLayer(adapter, { backend: 'oxigraph' });
  return { layer, store: guardReadGraphPartition(layer) };
}

async function storedRows(adapter: TripleStore): Promise<Record<string, string>> {
  const result = await adapter.query(readGraphStateRowsQuery());
  const rows = parseReadGraphStateRows(result.type === 'bindings' ? result.bindings : []).rows;
  return Object.fromEntries(rows.map((row) => [row.readGraph, `${row.state}@${row.generation}`]));
}

/** The read graph of `key` holds exactly the union of its member graphs, and the full check agrees. */
async function expectUnion(adapter: TripleStore, layer: ReadGraphStore, store: TripleStore, fixture: LayerFixture, key: ReadGraphKey): Promise<void> {
  const result = await adapter.query(`SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } FILTER(STRSTARTS(STR(?g), "${fixture.root}")) }`);
  const quads = result.type === 'bindings' ? result.bindings : [];
  const triple = (b: Record<string, string>) => `${b.s} ${b.p} ${b.o}`;
  const readGraph = readGraphIri(key);
  const expected = [...new Set(quads.filter((b) => isLayerMember(layer, fixture, key, b.g!)).map(triple))].sort();
  expect([...new Set(quads.filter((b) => b.g === readGraph).map(triple))].sort()).toEqual(expected);
  expect(await checkReadGraph(store, readGraph, 'full')).toMatchObject({ outcome: 'consistent' });
}

const row = (readGraph: string, state: ReadGraphStateRow['state'], generation: number): ReadGraphStateRow => ({ ...readyRow(readGraph, generation), state });
const timeout = (outcome: 'not_started' | 'indeterminate') => new StoreOperationTimeoutError({ backend: 'oxigraph', operation: 'update', outcome });
const records = async (adapter: TripleStore, readGraph: string) => {
  const result = await adapter.query(`SELECT ?r WHERE { GRAPH ?g { <${readGraph}> <${READ_GRAPH_BUILD_PROGRESS_PREDICATE}> ?r } }`);
  return result.type === 'bindings' ? result.bindings.length : -1;
};

describe('the record of a read-graph build\'s progress', () => {
  it('is written only under its row, replaces the one before, and reads back as written', async () => {
    const { adapter, wholeVm, order } = await open();
    await adapter.update(readGraphStateCompareAndSet(undefined, row(wholeVm, 'building', 5)));
    const progress: ReadGraphBuildProgress = { generation: 5, membership: FINGERPRINT, constants: 1 };
    await adapter.update(readGraphBuildProgressUpdate(wholeVm, 'building', progress, []));
    expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toEqual({ ...progress, journals: [] });
    const further = { ...progress, constants: 2, after: order[3]! };
    // The data directories go in sorted, each once.
    await adapter.update(readGraphBuildProgressUpdate(wholeVm, 'building', further, [JOURNAL_B, JOURNAL_A, JOURNAL_B]));
    // The same record again changes nothing.
    await adapter.update(readGraphBuildProgressUpdate(wholeVm, 'building', further, [JOURNAL_A, JOURNAL_B]));
    expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toEqual({ ...further, journals: [JOURNAL_A, JOURNAL_B] });
    expect(await records(adapter, wholeVm)).toBe(1);
    // Another generation or state is not the row's: the record stays.
    await adapter.update(readGraphBuildProgressUpdate(wholeVm, 'building', { ...further, generation: 6 }, []));
    await adapter.update(readGraphBuildProgressUpdate(wholeVm, 'rebuilding', { ...further, constants: 0 }, []));
    expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toEqual({ ...further, journals: [JOURNAL_A, JOURNAL_B] });
    // Counts due go under their own tag, which an earlier builder does not read, with the last listed graph copied or without.
    for (const due of [{ ...further, counting: [order[4]!] }, { ...progress, counting: [order[2]!] }, { ...further, counting: [order[5]!, order[4]!] }]) {
      const update = readGraphBuildProgressUpdate(wholeVm, 'building', due, [JOURNAL_A]);
      expect(update).toContain('"v2-count 5 ');
      await adapter.update(update);
      expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toEqual({ ...due, journals: [JOURNAL_A] });
      expect(await records(adapter, wholeVm)).toBe(1);
    }
    // With none due, the record is the one an earlier builder reads.
    const none = readGraphBuildProgressUpdate(wholeVm, 'building', { ...further, counting: [] }, [JOURNAL_A]);
    expect(none).toBe(readGraphBuildProgressUpdate(wholeVm, 'building', further, [JOURNAL_A]));
    expect(none).toContain('"v2 5 ');
    await adapter.update(none);
    expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toEqual({ ...further, journals: [JOURNAL_A] });
    await adapter.update(readGraphBuildProgressDelete(wholeVm));
    expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toBeUndefined();
  });

  it('refuses progress the record cannot carry, and a name that is not a read graph\'s', () => {
    const { readGraphs } = layerFixture('progress-refused');
    const progress: ReadGraphBuildProgress = { generation: 5, membership: FINGERPRINT, constants: 1 };
    for (const bad of [
      { ...progress, generation: 0 }, { ...progress, generation: 1.5 }, { ...progress, constants: -1 }, { ...progress, membership: 'abc' },
      { ...progress, after: 'urn:a b' }, { ...progress, after: 'urn:a"b' }, { ...progress, after: 'urn:a\\b' }, { ...progress, after: 'urn:a<b' },
      ...[['urn:a b'], ['urn:a<b'], [''], ['urn:g:2', ''], ['urn:g:2|urn:g:3']].map((counting) => ({ ...progress, counting, after: 'urn:g:1' })),
    ]) expect(() => readGraphBuildProgressUpdate(readGraphs.wholeVm, 'building', bad, []), JSON.stringify(bad)).toThrow();
    for (const journals of [['abc'], [JOURNAL_A.toUpperCase()], [`${JOURNAL_A},${JOURNAL_B}`], ['-']]) {
      expect(() => readGraphBuildProgressUpdate(readGraphs.wholeVm, 'building', progress, journals), journals.join()).toThrow('Invalid read-graph data directory digest');
    }
    expect(() => readGraphBuildProgressUpdate('urn:not-a-read-graph', 'building', progress, [])).toThrow('Not a read-graph IRI');
    expect(() => readGraphBuildProgressDelete('urn:not-a-read-graph')).toThrow('Not a read-graph IRI');
  });

  it('reads a read graph with no single sound record as having none', () => {
    const { readGraphs, contextGraphId } = layerFixture('progress-parse');
    const own = readGraphStateGraphIri(contextGraphId);
    const { wholeVm, wholeSwm, codeVm, agentWm } = readGraphs;
    const parse = (progress: string, readGraph = wholeVm, stateGraph: string | undefined = own) => parseReadGraphBuildProgress([{ stateGraph, readGraph, progress }]).get(readGraph);
    expect(parse(`"v2 5 2 ${FINGERPRINT} ${JOURNAL_A} urn:g:1"`)).toEqual({ generation: 5, constants: 2, membership: FINGERPRINT, journals: [JOURNAL_A], after: 'urn:g:1' });
    expect(parse(`"v2 5 0 ${FINGERPRINT} -"^^<http://www.w3.org/2001/XMLSchema#string>`)).toEqual({ generation: 5, constants: 0, membership: FINGERPRINT, journals: [] });
    // A plain form, as a store may hand a simple literal back.
    expect(parse(`v2 5 2 ${FINGERPRINT} ${JOURNAL_A},${JOURNAL_B}`, wholeVm, undefined))
      .toEqual({ generation: 5, constants: 2, membership: FINGERPRINT, journals: [JOURNAL_A, JOURNAL_B] });
    // Counts due: their graphs, then the last listed graph copied, where there is one.
    expect(parse(`"v2-count 5 2 ${FINGERPRINT} - urn:g:2"`))
      .toEqual({ generation: 5, constants: 2, membership: FINGERPRINT, journals: [], counting: ['urn:g:2'] });
    expect(parse(`"v2-count 5 2 ${FINGERPRINT} ${JOURNAL_A} urn:g:3|urn:g:2 urn:g:1"`))
      .toEqual({ generation: 5, constants: 2, membership: FINGERPRINT, journals: [JOURNAL_A], counting: ['urn:g:3', 'urn:g:2'], after: 'urn:g:1' });
    for (const bad of [
      `"v2 5 2 ${FINGERPRINT} -"@en`, `"v1 5 2 ${FINGERPRINT}"`, `"v1 5 2 ${FINGERPRINT} - urn:g:1"`, `"v2 5 2 ${FINGERPRINT}"`,
      `"v2 5 2 ${FINGERPRINT} - urn:g:1 urn:g:2"`, `"v2 05 2 ${FINGERPRINT} -"`, `"v2 0 2 ${FINGERPRINT} -"`, `"v2 5 01 ${FINGERPRINT} -"`,
      `"v2 5 -1 ${FINGERPRINT} -"`, `"v2 99999999999999999999 2 ${FINGERPRINT} -"`, '"v2 5 2 abc -"', '"v2 5"',
      `"v2 5 2 ${FINGERPRINT} - urn:a<b"`, `"v2 5 2 ${FINGERPRINT} - "`, '"unterminated',
      // Counts due: always a graph to count, plain names only, and nothing after the last listed graph.
      `"v2-count 5 2 ${FINGERPRINT} -"`, `"v2-count 5 2 ${FINGERPRINT} - "`, `"v2-count 5 2 ${FINGERPRINT}"`, `"v2-count 5 2 ${FINGERPRINT} - urn:a<b"`,
      `"v2-count 5 2 ${FINGERPRINT} - urn:g:2 urn:a<b"`, `"v2-count 5 2 ${FINGERPRINT} - urn:g:2 "`, `"v2-count 5 2 ${FINGERPRINT} - urn:g:2 urn:g:1 x"`,
      `"v2-count 5 2 ${FINGERPRINT} - urn:g:2|"`, `"v2-count 5 2 ${FINGERPRINT} - |urn:g:2 urn:g:1"`, `"v2-count 5 2 ${FINGERPRINT} - urn:g:2||urn:g:3"`,
      `"v2-counts 5 2 ${FINGERPRINT} - urn:g:2"`, `"v2 5 2 ${FINGERPRINT} - urn:g:2|urn:g:1"`,
      // Data directories: digests only, comma-separated, `-` alone for none.
      `"v2 5 2 ${FINGERPRINT} urn:g:1"`, `"v2 5 2 ${FINGERPRINT} abc"`, `"v2 5 2 ${FINGERPRINT} ${JOURNAL_A},"`,
      `"v2 5 2 ${FINGERPRINT} ,${JOURNAL_A}"`, `"v2 5 2 ${FINGERPRINT} ${JOURNAL_A.toUpperCase()}"`, `"v2 5 2 ${FINGERPRINT} -,${JOURNAL_A}"`,
    ]) expect(parse(bad), bad).toBeUndefined();
    // In another context graph's state graph, it is no record of this read graph.
    expect(parse(`"v2 5 2 ${FINGERPRINT} -"`, wholeVm, readGraphStateGraphIri('elsewhere'))).toBeUndefined();
    const parsed = parseReadGraphBuildProgress([
      { stateGraph: own, readGraph: wholeSwm, progress: `"v2 5 2 ${FINGERPRINT} -"` },
      { stateGraph: own, readGraph: wholeSwm, progress: `"v2 6 2 ${FINGERPRINT} -"` },
      { stateGraph: own, readGraph: codeVm, progress: `"v2 7 1 ${FINGERPRINT} -"` },
      { stateGraph: own, readGraph: 'urn:not-a-read-graph', progress: `"v2 7 1 ${FINGERPRINT} -"` },
      { stateGraph: own, readGraph: agentWm },
    ]);
    expect([...parsed]).toEqual([[wholeSwm, undefined], [codeVm, { generation: 7, constants: 1, membership: FINGERPRINT, journals: [] }]]);
  });

  it('identifies a data directory by its path and the token it keeps, and names a joined one only while it keeps it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'read-graph-progress-'));
    dirs.push(dir);
    expect(readGraphDataDirectoryId(dir)).toBeUndefined();
    const id = makeReadGraphDataDirectoryId(dir)!;
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect([makeReadGraphDataDirectoryId(dir), readGraphDataDirectoryId(dir)]).toEqual([id, id]);
    // A copy keeps the token at another path; the directory made again at its path keeps another token.
    const copy = mkdtempSync(join(tmpdir(), 'read-graph-progress-'));
    dirs.push(copy);
    cpSync(dir, copy, { recursive: true });
    expect(readGraphDataDirectoryId(copy)).not.toBe(id);
    rmSync(dir, { recursive: true });
    mkdirSync(dir);
    expect(makeReadGraphDataDirectoryId(dir)).not.toBe(id);
    // A token that is not one is replaced; a directory that takes no file has no identity.
    writeFileSync(join(dir, READ_GRAPH_DATA_DIRECTORY_TOKEN_FILE), 'not a token\n');
    expect(readGraphDataDirectoryId(dir)).toBeUndefined();
    expect(makeReadGraphDataDirectoryId(dir)).toMatch(/^[0-9a-f]{16}$/);
    expect(makeReadGraphDataDirectoryId(join(dir, 'missing', 'deeper'))).toBeUndefined();
    // A joined data directory is named while it keeps the identity it joined with, and not once it lost it.
    const { layer, dataDir } = await open();
    const joined = readGraphDataDirectoryId(dataDir)!;
    expect(readGraphMarkJournalIds(layer.runtime)).toEqual([joined]);
    rmSync(join(dataDir, READ_GRAPH_DATA_DIRECTORY_TOKEN_FILE));
    expect(readGraphMarkJournalIds(layer.runtime)).toEqual([]);
    expect(makeReadGraphDataDirectoryId(dataDir)).not.toBe(joined);
    expect(readGraphMarkJournalIds(layer.runtime)).toEqual([]);
  });

  it('is found in every context graph\'s state graph, and read only as bindings', async () => {
    const START = { own: JOURNAL_A, all: [JOURNAL_A] };
    const first = await open();
    const second = layerFixture(`progress-other-${sequence += 1}`);
    const progress: ReadGraphBuildProgress = { generation: 3, membership: FINGERPRINT, constants: 1 };
    for (const readGraph of [first.wholeVm, second.readGraphs.codeVm]) {
      await first.adapter.update(readGraphStateCompareAndSet(undefined, row(readGraph, 'building', 3)));
      await first.adapter.update(readGraphBuildProgressUpdate(readGraph, 'building', progress, [JOURNAL_A]));
    }
    const result = await first.adapter.query(readGraphBuildProgressRecordsQuery());
    const found = parseReadGraphBuildProgress(result.type === 'bindings' ? result.bindings : []);
    expect(found.get(first.wholeVm)).toEqual({ ...progress, journals: [JOURNAL_A] });
    expect(found.get(second.readGraphs.codeVm)).toEqual({ ...progress, journals: [JOURNAL_A] });
    const quads = { query: async () => ({ type: 'quads' as const, quads: [] }) } as unknown as TripleStore;
    await expect(readStoredReadGraphBuildProgress(quads, first.wholeVm)).rejects.toThrow('expected bindings');
    await expect(resumeReadGraphBuildsAtStart(Object.assign(quads, { update: async () => {} }), [row(first.wholeVm, 'building', 3)], CURRENT_READ_GRAPH_VERSIONS, async () => { throw new Error('not asked'); }, {}, START))
      .rejects.toThrow('expected progress bindings');
    // A store that cannot update, or no row that may go on, sends nothing.
    expect(await resumeReadGraphBuildsAtStart(first.adapter, [row(first.wholeVm, 'dirty', 3)], CURRENT_READ_GRAPH_VERSIONS, async () => { throw new Error('not asked'); }, {}, START)).toBe(0);
    expect(await resumeReadGraphBuildsAtStart({ query: first.adapter.query.bind(first.adapter) } as unknown as TripleStore, [row(first.wholeVm, 'building', 3)], CURRENT_READ_GRAPH_VERSIONS, async () => { throw new Error('not asked'); }, {}, START)).toBe(0);
  });
});

describe('which read-graph build may go on', () => {
  const { readGraphs, keys, registry } = layerFixture('progress-which');
  const versions = CURRENT_READ_GRAPH_VERSIONS;
  const building = row(readGraphs.wholeVm, 'building', 7);

  it('is a build under the current rule and builder, short of the last generations', () => {
    expect(mayResumeReadGraphBuild(building, versions)).toBe(true);
    expect(mayResumeReadGraphBuild({ ...building, state: 'rebuilding' }, versions)).toBe(true);
    for (const state of ['ready', 'dirty', 'repairing'] as const) expect(mayResumeReadGraphBuild({ ...building, state }, versions)).toBe(false);
    expect(mayResumeReadGraphBuild({ ...building, ruleVersion: versions.ruleVersion + 1 }, versions)).toBe(false);
    expect(mayResumeReadGraphBuild({ ...building, builderVersion: versions.builderVersion + 1 }, versions)).toBe(false);
    expect(mayResumeReadGraphBuild({ ...building, generation: MAX_READ_GRAPH_GENERATION - 2 }, versions)).toBe(true);
    expect(mayResumeReadGraphBuild({ ...building, generation: MAX_READ_GRAPH_GENERATION - 1 }, versions)).toBe(false);
  });

  it('goes on from a record made under the stored row, into the rebuild two generations on, under the same membership', () => {
    const membership = readGraphMembership(keys[0]!, registry, { addressesOf: () => [], ownerOf: () => undefined });
    const recorded: ReadGraphBuildProgress = { generation: 7, membership: readGraphMembershipFingerprint(membership), constants: 2, after: 'urn:g:1' };
    const started = row(readGraphs.wholeVm, 'rebuilding', 9);
    expect(resumableReadGraphBuildProgress(recorded, building, started, membership, versions)).toEqual({ ...recorded, generation: 9 });
    expect(resumableReadGraphBuildProgress(undefined, building, started, membership, versions)).toBeUndefined();
    expect(resumableReadGraphBuildProgress(recorded, undefined, started, membership, versions)).toBeUndefined();
    expect(resumableReadGraphBuildProgress(recorded, { ...building, state: 'dirty' }, started, membership, versions)).toBeUndefined();
    expect(resumableReadGraphBuildProgress({ ...recorded, generation: 6 }, building, started, membership, versions)).toBeUndefined();
    expect(resumableReadGraphBuildProgress(recorded, building, { ...started, state: 'building' }, membership, versions)).toBeUndefined();
    expect(resumableReadGraphBuildProgress(recorded, building, { ...started, generation: 10 }, membership, versions)).toBeUndefined();
    expect(resumableReadGraphBuildProgress({ ...recorded, membership: FINGERPRINT }, building, started, membership, versions)).toBeUndefined();
  });
});

describe('a read-graph build that goes on', () => {
  it('sends a timed-out batch again only where nothing of it can land later', async () => {
    const adapter = new HookedStore();
    // An engine that may still apply a request whose answer was lost.
    Object.defineProperty(adapter, 'readGraphCapabilities', { value: Object.freeze({ ...adapter.readGraphCapabilities, serialUpdates: false }) });
    const opened = await open(adapter);
    const { context, vm, order } = opened;
    const batching = { ...BATCHING, batchAttempts: 3 };
    const sent: string[] = [];
    // The sends of the third member graph time out, each with the next of these outcomes.
    let failures = [timeout('not_started'), timeout('not_started'), timeout('not_started')];
    adapter.onUpdate = (sparql) => {
      const graphs = copiedGraphs(sparql);
      if (graphs === undefined) return;
      sent.push(...graphs);
      if (graphs.includes(order[2]!) && failures.length > 0) throw failures.shift()!;
    };
    // A request the store never started is sent again, up to the job's attempts; the build then stops, and the next
    // goes on from its progress.
    await expect(buildReadGraph({ ...context, batching }, vm)).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT', outcome: 'not_started' });
    expect(sent).toEqual([...order.slice(0, 2), order[2], order[2], order[2]]);
    sent.length = 0;
    // An answer lost on such an engine: the batch is not sent again, and the build stops.
    failures = [timeout('indeterminate')];
    await expect(buildReadGraph({ ...context, batching }, vm)).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT', outcome: 'indeterminate' });
    expect(sent).toEqual([order[2]]);
    sent.length = 0;
    // That batch may still land, after any later write: the next build starts over.
    const result = await buildReadGraph({ ...context, batching }, vm);
    expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(result.resumed).toBeUndefined();
    expect(sent).toEqual(order);
    await expectUnion(adapter, opened.layer, opened.store, opened.fixture, vm);
  });

  it('starts over after a copy whose outcome is unknown, which lands from an older snapshot past a later write', async () => {
    for (const mark of ['stored', 'refused'] as const) {
      const adapter = new HookedStore();
      Object.defineProperty(adapter, 'readGraphCapabilities', { value: Object.freeze({ ...adapter.readGraphCapabilities, serialUpdates: false }) });
      const opened = await open(adapter);
      const { context, dataDir, fixture, vm, order, extra, wholeVm } = opened;
      // A triple only the fourth member graph holds.
      const at = [...fixture.graphs, ...extra].indexOf(order[3]!);
      const only = q(`urn:s:${at}`, `"v${at}"`, order[3]!);
      // The copy of the fourth member graph times out with its outcome unknown; the store refuses the dirty mark that
      // follows when `mark` says so.
      let copies = 0;
      let refuse = false;
      adapter.onUpdate = (sparql) => {
        if (refuse) throw new Error('connection reset');
        if (copiedGraphs(sparql) === undefined || (copies += 1) !== 4) return;
        refuse = mark === 'refused';
        throw timeout('indeterminate');
      };
      await expect(buildReadGraph(context, vm), mark).rejects.toMatchObject({ outcome: 'indeterminate' });
      adapter.onUpdate = undefined;
      // A write takes the triple out of its member graph; then the copy lands, with the triple it read before.
      await opened.store.delete([only]);
      await adapter.insert([{ ...only, graph: wholeVm }]);
      // The next build in this process, or in the next one.
      let next = { layer: opened.layer, store: opened.store };
      if (mark === 'refused') {
        next = restart(adapter);
        await startReadGraphs(next.store, { dataDir, maintains: (key) => key.scope.contextGraphId === fixture.contextGraphId });
      }
      const sent = watchCopies(adapter);
      const result = await buildReadGraph({ store: next.store, dataDir, batching: BATCHING }, vm);
      expect(result, mark).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
      expect(result.resumed, mark).toBeUndefined();
      expect(sent, mark).toEqual(order);
      await expectUnion(adapter, next.layer, next.store, fixture, vm);
    }
  });

  it('starts over after an unknown copy whose dirty mark the store refuses, and refuses again as the next build reconciles', async () => {
    const adapter = new HookedStore();
    Object.defineProperty(adapter, 'readGraphCapabilities', { value: Object.freeze({ ...adapter.readGraphCapabilities, serialUpdates: false }) });
    const opened = await open(adapter);
    const { context, fixture, vm, order, extra, wholeVm } = opened;
    const at = [...fixture.graphs, ...extra].indexOf(order[3]!);
    const only = q(`urn:s:${at}`, `"v${at}"`, order[3]!);
    // The copy of the fourth member graph times out with its outcome unknown, and the store refuses every request after
    // it: the dirty mark that follows, and the one the next build makes as it reconciles.
    let copies = 0;
    let refuse = false;
    adapter.onUpdate = (sparql) => {
      if (refuse) throw new Error('connection reset');
      if (copiedGraphs(sparql) === undefined || (copies += 1) !== 4) return;
      refuse = true;
      throw timeout('indeterminate');
    };
    await expect(buildReadGraph(context, vm)).rejects.toMatchObject({ outcome: 'indeterminate' });
    await expect(buildReadGraph(context, vm)).rejects.toThrow('connection reset');
    // The stored build shows only that the marks did not land: this process keeps the read graph dirty.
    expect((await readStoredReadGraphRow(adapter, wholeVm)).row?.state).toBe('building');
    expect(opened.layer.runtime.mirror.get(wholeVm)?.state).toBe('dirty');
    adapter.onUpdate = undefined;
    // A write takes the triple out of its member graph; then the copy lands, with the triple it read before.
    await opened.store.delete([only]);
    await adapter.insert([{ ...only, graph: wholeVm }]);
    const sent = watchCopies(adapter);
    const result = await buildReadGraph(context, vm);
    expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(result.resumed).toBeUndefined();
    expect(sent).toEqual(order);
    await expectUnion(adapter, opened.layer, opened.store, fixture, vm);
  });

  it('keeps a stopped build out of service, with its mark noted, when the store refuses to mark it dirty', async () => {
    const opened = await open();
    const { adapter, context, dataDir, vm, order, wholeVm } = opened;
    const stopped = await stopAt(opened, 4);
    adapter.onUpdate = () => { throw new Error('connection reset'); };
    await expect(markReadGraphDirty(context, wholeVm)).rejects.toThrow('connection reset');
    adapter.onUpdate = undefined;
    // The stored build shows only that the mark did not land, not that its copies are fit to build on.
    expect(opened.layer.runtime.mirror.get(wholeVm)).toMatchObject({ state: 'dirty', generation: stopped.generation + 1 });
    expect(readUnstoredReadGraphMarks(dataDir).get(wholeVm)).toEqual(new Set([stopped.generation]));
    const sent = watchCopies(adapter);
    const result = await buildReadGraph(context, vm);
    expect(result.resumed).toBeUndefined();
    expect(sent).toEqual(order);
  });

  it('starts over from the record of a read graph whose dirty mark this process could not store', async () => {
    const opened = await open();
    const { adapter, context, vm, order, wholeVm } = opened;
    const stopped = await stopAt(opened, 4);
    // A mark of the stored build that the store refused, while the mirror holds the stored build again.
    noteUnstoredReadGraphMark(opened.layer.runtime, wholeVm, stopped.generation);
    expect(opened.layer.runtime.mirror.get(wholeVm)).toMatchObject({ state: 'building', generation: stopped.generation });
    const sent = watchCopies(adapter);
    const result = await buildReadGraph(context, vm);
    expect(result.resumed).toBeUndefined();
    expect(sent).toEqual(order);
    await expectUnion(adapter, opened.layer, opened.store, opened.fixture, vm);
  });

  it('sends a drop batch the store timed out on again, with half as many triples', async () => {
    const opened = await open();
    const { adapter, layer, context, vm, wholeVm } = opened;
    const dirty = row(wholeVm, 'dirty', 4);
    await adapter.update(readGraphStateCompareAndSet(undefined, dirty));
    layer.runtime.mirror.set(dirty);
    await adapter.insert(Array.from({ length: 1_500 }, (_, i) => q(`urn:s:old${i}`, '"old"', wholeVm)));
    const limits: number[] = [];
    adapter.onUpdate = (sparql) => {
      const limit = sparql.includes(`GRAPH <${wholeVm}> { ?s ?p ?o }`) ? /LIMIT (\d+) \}/.exec(sparql)?.[1] : undefined;
      if (limit === undefined) return;
      limits.push(Number(limit));
      if (limits.length === 1) throw timeout('not_started');
    };
    expect(await buildReadGraph({ ...context, batching: { ...BATCHING, triplesPerDrop: 1_000 } }, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(limits.slice(0, 2)).toEqual([1_000, 500]);
    await expectUnion(adapter, layer, opened.store, opened.fixture, vm);
  });

  it('sends a copy batch the store timed out on again as its first half, and goes on after the last half that landed', async () => {
    const opened = await open();
    const { adapter, context, vm, wholeVm, order } = opened;
    const listed = order.slice(2);
    // Five member graphs in the first batch, then twice the last batch's, up to five.
    const batching = { ...BATCHING, graphsPerBatch: 5, maxGraphsPerBatch: 5, targetBatchMs: 1e9 };
    // The store times out on every batch of more than two member graphs, four times in all, more than the sends one batch
    // may take; the connection drops at the fourth listed batch it would take.
    const batches: string[][] = [];
    let taking = 0;
    adapter.onUpdate = (sparql) => {
      const graphs = copiedGraphs(sparql);
      if (graphs === undefined) return;
      batches.push(graphs);
      if (graphs.length > 2) throw timeout('indeterminate');
      if (listed.includes(graphs[0]!) && (taking += 1) === 4) throw new Error('connection reset');
    };
    await expect(buildReadGraph({ ...context, batching }, vm)).rejects.toThrow('connection reset');
    expect(batches).toEqual([
      [order[0]], [order[1]],
      listed.slice(0, 5), listed.slice(0, 2),
      listed.slice(2, 6), listed.slice(2, 4),
      listed.slice(4, 8), listed.slice(4, 6),
      listed.slice(6, 9), listed.slice(6, 7),
    ]);
    expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toMatchObject({ constants: 2, after: listed[5] });
    const sent = watchCopies(adapter);
    expect(await buildReadGraph({ ...context, batching }, vm)).toMatchObject({ outcome: 'done', resumed: 8 });
    expect(sent).toEqual(listed.slice(6));
    await expectUnion(adapter, opened.layer, opened.store, opened.fixture, vm);
  });

  it('ends at once when aborted while it waits to send a batch again, and goes on later', async () => {
    const opened = await open();
    const { adapter, layer, context, vm, wholeVm, order } = opened;
    const controller = new AbortController();
    let copies = 0;
    adapter.onUpdate = (sparql) => {
      if (copiedGraphs(sparql) === undefined || (copies += 1) !== 4) return;
      setTimeout(() => controller.abort(new Error('closing')), 20);
      throw timeout('not_started');
    };
    const began = performance.now();
    await expect(buildReadGraph({ ...context, signal: controller.signal, batching: { ...BATCHING, retryDelayMs: 600_000 } }, vm)).rejects.toThrow();
    expect(performance.now() - began).toBeLessThan(5_000);
    expect(servingReadGraphGeneration(layer.runtime.mirror.get(wholeVm))).toBeUndefined();
    const sent = watchCopies(adapter);
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', resumed: 3 });
    expect(sent).toEqual(order.slice(3));
  });

  it('builds on when it cannot record its progress, and records it at most every checkpoint interval', async () => {
    const opened = await open();
    const { adapter, context, vm, wholeVm } = opened;
    let written = 0;
    adapter.onUpdate = (sparql) => {
      if (!sparql.includes(READ_GRAPH_BUILD_PROGRESS_PREDICATE) || !sparql.includes('INSERT')) return;
      written += 1;
      throw new Error('the store refused the write');
    };
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(written).toBe(opened.order.length + 1);
    expect(await records(adapter, wholeVm)).toBe(0);
    await expectUnion(adapter, opened.layer, opened.store, opened.fixture, vm);

    // Once a minute at most: a new build records its empty read graph, one that goes on its new row, and none after.
    const other = await open();
    await stopAt(other, 4);
    let counted = 0;
    other.adapter.onUpdate = (sparql) => { if (sparql.includes(READ_GRAPH_BUILD_PROGRESS_PREDICATE) && sparql.includes('INSERT')) counted += 1; };
    expect(await buildReadGraph({ ...other.context, batching: { ...BATCHING, checkpointMs: 60_000 } }, other.vm)).toMatchObject({ outcome: 'done', resumed: 3 });
    expect(counted).toBe(1);
    expect(await records(other.adapter, other.wholeVm)).toBe(0);
  });

  it('records its progress again each time the checkpoint interval passes, and goes on from the last record', async () => {
    const opened = await open();
    const { adapter, context, vm, wholeVm, order } = opened;
    // Each copy batch takes 400 ms of a clock the test keeps, and a record is due 1 s after the one before.
    let clock = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const recordedAt: number[] = [];
    let copies = 0;
    adapter.onUpdate = (sparql) => {
      if (sparql.includes(READ_GRAPH_BUILD_PROGRESS_PREDICATE) && sparql.includes('INSERT')) recordedAt.push(clock);
      if (copiedGraphs(sparql) === undefined) return;
      clock += 400;
      if ((copies += 1) === 7) throw new Error('connection reset');
    };
    try {
      await expect(buildReadGraph({ ...context, batching: { ...BATCHING, checkpointMs: 1_000 } }, vm)).rejects.toThrow('connection reset');
    } finally {
      now.mockRestore();
    }
    // One record as the build begins, then one after the third and the sixth batch, the first to end 1 s after a record.
    expect(recordedAt).toEqual([0, 1_200, 2_400]);
    expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toMatchObject({ constants: 2, after: order[5] });
    const sent = watchCopies(adapter);
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', resumed: 6 });
    expect(sent).toEqual(order.slice(6));
    await expectUnion(adapter, opened.layer, opened.store, opened.fixture, vm);
  });

  it('starts over when its record no longer matches its membership', async () => {
    const opened = await open();
    const { adapter, fixture, context, vm, order } = opened;
    await stopAt(opened, 5);
    // The sub-graph's registration goes: its graphs leave the membership, and a refresh marks the read graph dirty.
    await adapter.delete(fixture.facts.filter((quad) => quad.subject === `${fixture.root}/code`));
    const sent = watchCopies(adapter);
    const result = await buildReadGraph(context, vm);
    expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(result.resumed).toBeUndefined();
    expect(sent).toEqual(order.filter((graph) => !graph.startsWith(`${fixture.root}/code`)));
    await expectUnion(adapter, opened.layer, opened.store, { ...fixture, registry: { ...fixture.registry, subGraphNames: [] } }, vm);
  });

  it('publishes when it cannot remove its record, which no later build takes up', async () => {
    const opened = await open();
    const { adapter, context, vm, wholeVm, order } = opened;
    adapter.onUpdate = (sparql) => {
      if (sparql.startsWith('DELETE WHERE') && sparql.includes(READ_GRAPH_BUILD_PROGRESS_PREDICATE)) throw new Error('the store refused the write');
    };
    const built = await buildReadGraph(context, vm);
    expect(built).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toMatchObject({ generation: built.row!.generation, constants: 2, after: order.at(-1) });
    await markReadGraphDirty(context, wholeVm);
    const sent = watchCopies(adapter);
    const rebuilt = await buildReadGraph(context, vm);
    expect(rebuilt).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(rebuilt.resumed).toBeUndefined();
    expect(sent).toEqual(order);
    expect(await records(adapter, wholeVm)).toBe(0);
  });

  it('forgets its record when the read graph is removed', async () => {
    const opened = await open();
    const { adapter, context, wholeVm } = opened;
    await stopAt(opened, 4);
    expect(await records(adapter, wholeVm)).toBe(1);
    await removeReadGraph(context, wholeVm);
    expect(await records(adapter, wholeVm)).toBe(0);
    expect(await storedRows(adapter)).toEqual({});
  });

  it('is built by the builder\'s next attempt from where the failed one stopped, and logged so', async () => {
    const opened = await open();
    const { adapter, store, vm, wholeVm } = opened;
    let failing = true;
    let copies = 0;
    adapter.onUpdate = (sparql) => {
      if (failing && copiedGraphs(sparql) !== undefined && (copies += 1) === 4) throw new Error('store unavailable');
    };
    let now = 1_000_000;
    const logs: string[] = [];
    const builder = new ReadGraphBuilder({ store, wanted: () => [vm], batching: BATCHING, now: () => now, log: (line) => logs.push(line), warn: () => undefined });
    builder.start();
    await builder.whenIdle();
    expect(builder.status().retrying).toHaveLength(1);
    failing = false;
    now += 1_000;
    builder.request();
    await builder.whenIdle();
    expect(builder.status().retrying).toEqual([]);
    expect(logs.find((line) => line.includes(wholeVm))).toMatch(/, going on past 3 member graph\(s\) an earlier attempt copied$/);
    await builder.close();
  });
});

describe('a start-up after a build an earlier process left', () => {
  const ours = (fixture: LayerFixture) => (key: ReadGraphKey) => key.scope.contextGraphId === fixture.contextGraphId;

  it('lets the build go on, with a data directory whose journal names no mark of its row', async () => {
    const opened = await open();
    const { adapter, fixture, dataDir, vm, wholeVm, extra, order } = opened;
    const stopped = await stopAt(opened, 6);
    const recorded = await readStoredReadGraphBuildProgress(adapter, wholeVm);
    expect(recorded).toMatchObject({ generation: stopped.generation, constants: 2, after: extra[0] });
    const next = restart(adapter);
    const logs: string[] = [];
    expect(await startReadGraphs(next.store, { dataDir, maintains: ours(fixture), log: (line) => logs.push(line) })).toEqual({ marked: 1, maintained: 1 });
    expect(logs).toContain('1 read-graph build(s) an earlier process left go on where they stopped');
    expect(await storedRows(adapter)).toEqual({ [wholeVm]: `rebuilding@${stopped.generation + 2}` });
    expect(next.layer.runtime.mirror.get(wholeVm)).toMatchObject({ state: 'rebuilding', generation: stopped.generation + 2 });
    expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toEqual({ ...recorded, generation: stopped.generation + 2 });
    // A write while nothing builds: the layer maintains the read graph, which is not served.
    await next.store.insert([q('urn:s:new', '"new"', order[2]!)]);
    expect(servingReadGraphGeneration(next.layer.runtime.mirror.get(wholeVm))).toBeUndefined();
    const sent = watchCopies(adapter);
    const result = await buildReadGraph({ store: next.store, dataDir, batching: BATCHING }, vm);
    expect(result).toMatchObject({ outcome: 'done', resumed: 5, row: { state: 'ready', generation: stopped.generation + 4 } });
    expect(sent).toEqual(order.slice(5));
    await expectUnion(adapter, next.layer, next.store, fixture, vm);
  });

  it('lets a build that ended in the count of a member it read in one stream go on with that count, and not read the member again', async () => {
    const adapter = new HookedStore();
    streamAsBlazegraphDoes(adapter);
    const { fixture, store, dataDir, vm, wholeVm, extra, order } = await open(adapter);
    const big = extra[1]!;
    await adapter.insert(Array.from({ length: 20 }, (_, i) => q(`urn:s:big${i}`, `"b${i}"`, big)));
    const batching = { ...BATCHING, triplesPerCopy: 6 };
    // What the store is asked of that graph: to read it, to copy a window of it, and to count it.
    const asked: string[] = [];
    const { streamSelect, longSelect } = streamingAdapterOf(adapter)!;
    let ends = true;
    const watched: ReadGraphStreamingAdapter = {
      streamSelect(sparql, options) {
        if (sparql === readGraphMemberStreamQuery(big)) asked.push('read');
        return streamSelect(sparql, options);
      },
      async longSelect(sparql, options) {
        if (sparql === readGraphHeldTripleCount(wholeVm, big)) asked.push('count');
        if (ends) throw new Error('the process ends');
        return longSelect!(sparql, options);
      },
    };
    Object.assign(adapter, watched);
    const sent: string[] = [];
    adapter.onUpdate = (sparql) => {
      sent.push(...(copiedGraphs(sparql) ?? []));
      if (sparql.startsWith('INSERT { GRAPH <') && sparql.includes(`GRAPH <${big}>`)) asked.push('window');
    };
    await expect(buildReadGraph({ store, dataDir, batching }, vm)).rejects.toThrow('the process ends');
    expect(asked).toEqual(['read', ...Array.from({ length: asked.length - 2 }, () => 'window'), 'count']);
    expect(asked.length).toBeGreaterThan(5);
    const left = (await readStoredReadGraphBuildProgress(adapter, wholeVm))!;
    expect(left).toMatchObject({ constants: 2, after: extra[0], counting: [big] });

    ends = false;
    asked.length = 0;
    sent.length = 0;
    const next = restart(adapter);
    expect(await startReadGraphs(next.store, { dataDir, maintains: ours(fixture) })).toEqual({ marked: 1, maintained: 1 });
    expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toEqual({ ...left, generation: left.generation + 2 });
    const result = await buildReadGraph({ store: next.store, dataDir, batching }, vm);
    expect(result).toMatchObject({ outcome: 'done', resumed: 5, row: { state: 'ready', generation: left.generation + 4 } });
    expect(asked).toEqual(['count']);
    // Every graph after it, once.
    expect(sent).toEqual(order.slice(6));
    await expectUnion(adapter, next.layer, next.store, fixture, vm);
  });

  it('leaves the record of a newer rebuild alone when the store runs the start-up\'s request only after that', async () => {
    const opened = await open();
    const { adapter, fixture, dataDir, vm, wholeVm, order } = opened;
    const stopped = await stopAt(opened, 6);
    // The start-up gives up on the request that lets the build go on, and the store still has it waiting.
    let late = '';
    adapter.onUpdate = (sparql) => {
      if (!sparql.includes(READ_GRAPH_BUILD_PROGRESS_PREDICATE) || !sparql.includes('"rebuilding"')) return;
      late = sparql;
      throw timeout('indeterminate');
    };
    const next = restart(adapter);
    await startReadGraphs(next.store, { dataDir, maintains: ours(fixture) });
    expect(await storedRows(adapter)).toEqual({ [wholeVm]: `dirty@${stopped.generation + 1}` });
    // A rebuild from empty takes the generation that request was to take, and stops at its third copy.
    const context: ReadGraphJobContext = { store: next.store, dataDir, batching: BATCHING };
    adapter.onUpdate = (sparql) => { if (copiedGraphs(sparql)?.includes(order[2]!)) throw new Error('connection reset'); };
    await expect(buildReadGraph(context, vm)).rejects.toThrow('connection reset');
    adapter.onUpdate = undefined;
    expect(await storedRows(adapter)).toEqual({ [wholeVm]: `rebuilding@${stopped.generation + 2}` });
    const recorded = await readStoredReadGraphBuildProgress(adapter, wholeVm);
    expect(recorded).toMatchObject({ generation: stopped.generation + 2, constants: 2 });
    expect(late).toContain(`readGraphGeneration> ${stopped.generation + 2} .`);
    await adapter.update(late);
    expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toEqual(recorded);
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', resumed: 2, row: { state: 'ready' } });
    await expectUnion(adapter, next.layer, next.store, fixture, vm);
  });

  it('starts the build over without a data directory, with a mark journaled at its generation, under a moved membership, or from another generation\'s record', async () => {
    const cases: Record<string, (opened: Opened, stopped: ReadGraphStateRow) => Promise<{ readonly dataDir?: string }>> = {
      'no data directory': async () => ({}),
      'a journaled mark': async (opened, stopped) => {
        useReadGraphMarkJournal(opened.layer.runtime, opened.dataDir);
        noteUnstoredReadGraphMark(opened.layer.runtime, opened.wholeVm, stopped.generation);
        return { dataDir: opened.dataDir };
      },
      'a moved membership': async (opened) => {
        await opened.adapter.delete(opened.fixture.facts.filter((quad) => quad.subject === `${opened.fixture.root}/code`));
        return { dataDir: opened.dataDir };
      },
      'another generation': async (opened, stopped) => {
        await opened.adapter.update(readGraphBuildProgressDelete(opened.wholeVm));
        await opened.adapter.insert([{
          subject: opened.wholeVm, predicate: READ_GRAPH_BUILD_PROGRESS_PREDICATE, graph: readGraphStateGraphIri(opened.fixture.contextGraphId),
          object: `"v2 ${stopped.generation - 1} 2 ${FINGERPRINT} ${readGraphDataDirectoryId(opened.dataDir)!}"`,
        }]);
        return { dataDir: opened.dataDir };
      },
    };
    for (const [name, arrange] of Object.entries(cases)) {
      const opened = await open();
      const stopped = await stopAt(opened, 6);
      const { dataDir } = await arrange(opened, stopped);
      const next = restart(opened.adapter);
      await startReadGraphs(next.store, { ...(dataDir === undefined ? {} : { dataDir }), maintains: ours(opened.fixture) });
      expect(await storedRows(opened.adapter), name).toEqual({ [opened.wholeVm]: `dirty@${stopped.generation + 1}` });
      const sent = watchCopies(opened.adapter);
      const result = await buildReadGraph({ store: next.store, batching: BATCHING }, opened.vm);
      expect(result, name).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
      expect(result.resumed, name).toBeUndefined();
      expect(sent[0], name).toBe(opened.fixture.root);
    }
  });

  it('starts the build over in a data directory that took no journal in the process that recorded it', async () => {
    // Two agents over one backend. The earlier process ran only the second (`dataDir`, whose journal `open` set up): only
    // its journal holds the evidence of a write the layer did not maintain, in a member graph the build had copied.
    const evidence: Record<string, (opened: Opened, stopped: ReadGraphStateRow) => void> = {
      'a journaled mark': (opened, stopped) => noteUnstoredReadGraphMark(opened.layer.runtime, opened.wholeVm, stopped.generation),
      'a note that the journal is incomplete': (opened) => writeFileSync(join(opened.dataDir, READ_GRAPH_MARK_JOURNAL_INCOMPLETE), 'incomplete\n'),
    };
    for (const [name, leave] of Object.entries(evidence)) {
      const opened = await open();
      const { adapter, fixture, dataDir, vm, order } = opened;
      const stopped = await stopAt(opened, 4);
      await adapter.insert([q('urn:s:late', '"late"', order[2]!)]);
      leave(opened, stopped);
      // The next process starts the first agent, whose data directory took no journal then, and the second after it.
      const first = mkdtempSync(join(tmpdir(), 'read-graph-progress-'));
      dirs.push(first);
      const next = restart(adapter);
      const logs: string[] = [];
      await startReadGraphs(next.store, { dataDir: first, maintains: ours(fixture), log: (line) => logs.push(line) });
      await startReadGraphs(next.store, { dataDir, maintains: ours(fixture) });
      expect(logs, name).not.toContain('1 read-graph build(s) an earlier process left go on where they stopped');
      const sent = watchCopies(adapter);
      const result = await buildReadGraph({ store: next.store, dataDir: first, batching: BATCHING }, vm);
      expect(result, name).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
      expect(result.resumed, name).toBeUndefined();
      expect(sent, name).toEqual(order);
      await expectUnion(adapter, next.layer, next.store, fixture, vm);
    }
  });

  it('names in its record only the data directories whose journals hold every mark the process could not store', async () => {
    // A mark the store refused at the build's generation, of a write the layer did not maintain in a member graph the
    // build copied, misses the other data directory: one the runtime holds without its journal (as a record of the
    // working-memory identity adds one) that the mark came before, or one whose journal and note could not take it.
    const ways: Record<string, { before?: (opened: Opened, other: string) => void; after?: (opened: Opened, other: string) => void }> = {
      'a data directory added without its journal': { after: (opened, other) => addReadGraphDataDirectory(opened.layer.runtime, other) },
      'a data directory whose journal could not take the mark': {
        before: (opened, other) => {
          useReadGraphMarkJournal(opened.layer.runtime, other);
          for (const name of [READ_GRAPH_MARK_JOURNAL, READ_GRAPH_MARK_JOURNAL_INCOMPLETE]) mkdirSync(join(other, name));
        },
        // The failure passes: by the next process the directory could take both again.
        after: (_opened, other) => {
          for (const name of [READ_GRAPH_MARK_JOURNAL, READ_GRAPH_MARK_JOURNAL_INCOMPLETE]) rmSync(join(other, name), { recursive: true });
        },
      },
    };
    for (const [name, way] of Object.entries(ways)) {
      const opened = await open();
      const { adapter, fixture, dataDir, vm, order, wholeVm } = opened;
      const other = mkdtempSync(join(tmpdir(), 'read-graph-progress-'));
      dirs.push(other);
      way.before?.(opened, other);
      let copies = 0;
      adapter.onUpdate = (sparql) => {
        if (copiedGraphs(sparql) === undefined) return;
        copies += 1;
        if (copies === 3) {
          noteUnstoredReadGraphMark(opened.layer.runtime, wholeVm, opened.layer.runtime.mirror.get(wholeVm)!.generation);
          way.after?.(opened, other);
        }
        if (copies === 5) throw new Error('connection reset');
      };
      await expect(buildReadGraph(opened.context, vm)).rejects.toThrow('connection reset');
      adapter.onUpdate = undefined;
      await adapter.insert([q('urn:s:late', '"late"', order[2]!)]);
      expect((await readStoredReadGraphBuildProgress(adapter, wholeVm))?.journals, name).toEqual([readGraphDataDirectoryId(dataDir)!]);
      // The next process starts the agent of the other data directory first, whose journal holds no mark.
      const next = restart(adapter);
      const logs: string[] = [];
      await startReadGraphs(next.store, { dataDir: other, maintains: ours(fixture), log: (line) => logs.push(line) });
      await startReadGraphs(next.store, { dataDir, maintains: ours(fixture) });
      expect(logs, name).not.toContain('1 read-graph build(s) an earlier process left go on where they stopped');
      const sent = watchCopies(adapter);
      const result = await buildReadGraph({ store: next.store, dataDir: other, batching: BATCHING }, vm);
      expect(result, name).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
      expect(result.resumed, name).toBeUndefined();
      expect(sent, name).toEqual(order);
      await expectUnion(adapter, next.layer, next.store, fixture, vm);
    }
  });

  it('names a data directory that joined the journal while the build went on, which took the marks noted before', async () => {
    const opened = await open();
    const { adapter, fixture, dataDir, vm, order, wholeVm } = opened;
    const joined = mkdtempSync(join(tmpdir(), 'read-graph-progress-'));
    dirs.push(joined);
    let copies = 0;
    adapter.onUpdate = (sparql) => {
      if (copiedGraphs(sparql) === undefined) return;
      copies += 1;
      if (copies === 3) {
        noteUnstoredReadGraphMark(opened.layer.runtime, wholeVm, opened.layer.runtime.mirror.get(wholeVm)!.generation);
        useReadGraphMarkJournal(opened.layer.runtime, joined);
      }
      if (copies === 5) throw new Error('connection reset');
    };
    await expect(buildReadGraph(opened.context, vm)).rejects.toThrow('connection reset');
    adapter.onUpdate = undefined;
    await adapter.insert([q('urn:s:late', '"late"', order[2]!)]);
    expect((await readStoredReadGraphBuildProgress(adapter, wholeVm))?.journals)
      .toEqual([readGraphDataDirectoryId(dataDir)!, readGraphDataDirectoryId(joined)!].sort());
    // Its journal took the mark as it joined: a start-up in it starts the build over.
    const next = restart(adapter);
    await startReadGraphs(next.store, { dataDir: joined, maintains: ours(fixture) });
    const sent = watchCopies(adapter);
    const result = await buildReadGraph({ store: next.store, dataDir: joined, batching: BATCHING }, vm);
    expect(result.resumed).toBeUndefined();
    expect(sent).toEqual(order);
    await expectUnion(adapter, next.layer, next.store, fixture, vm);
  });

  it('marks dirty a build its journal names, when the agent starts again in the same process', async () => {
    // Two agents over one backend, both started, so the build's record names both data directories. A write the layer
    // did not maintain, in a member graph the build copied, leaves its mark in both journals; then the second agent
    // starts again, and its start-up applies its journal to the stored build.
    const opened = await open();
    const { adapter, fixture, dataDir, vm, order, wholeVm } = opened;
    const second = mkdtempSync(join(tmpdir(), 'read-graph-progress-'));
    dirs.push(second);
    await startReadGraphs(opened.store, { dataDir, maintains: ours(fixture) });
    await startReadGraphs(opened.store, { dataDir: second, maintains: ours(fixture) });
    const stopped = await stopAt(opened, 4);
    expect((await readStoredReadGraphBuildProgress(adapter, wholeVm))?.journals)
      .toEqual([readGraphDataDirectoryId(dataDir)!, readGraphDataDirectoryId(second)!].sort());
    await adapter.insert([q('urn:s:late', '"late"', order[2]!)]);
    noteUnstoredReadGraphMark(opened.layer.runtime, wholeVm, stopped.generation);
    expect(await startReadGraphs(opened.store, { dataDir: second, maintains: ours(fixture) })).toEqual({ marked: 1, maintained: 1 });
    expect(await storedRows(adapter)).toEqual({ [wholeVm]: `dirty@${stopped.generation + 1}` });
    expect(opened.layer.runtime.mirror.get(wholeVm)).toMatchObject({ state: 'dirty', generation: stopped.generation + 1 });
    expect(readUnstoredReadGraphMarks(second)).toEqual(new Map());
    // The next process starts the second agent first.
    const next = restart(adapter);
    const logs: string[] = [];
    await startReadGraphs(next.store, { dataDir: second, maintains: ours(fixture), log: (line) => logs.push(line) });
    expect(logs).not.toContain('1 read-graph build(s) an earlier process left go on where they stopped');
    const sent = watchCopies(adapter);
    const result = await buildReadGraph({ store: next.store, dataDir: second, batching: BATCHING }, vm);
    expect(result.resumed).toBeUndefined();
    expect(sent).toEqual(order);
    await expectUnion(adapter, next.layer, next.store, fixture, vm);
  });

  it('marks dirty a build that went on through one data directory, once another joins with evidence against the copies it kept', async () => {
    // Two agents over one backend: the build's record names both data directories. Only the second's journal holds the
    // evidence of a write the layer did not maintain, in a member graph the build had copied, as a process that ran it
    // alone left it. The next process starts the first agent, whose journal is clean, and the build goes on; then the
    // second joins. Going on moved the generation, but not the copies the evidence is against.
    const evidence: Record<string, (opened: Opened, stopped: ReadGraphStateRow) => void> = {
      'a note that the journal is incomplete': (opened) => writeFileSync(join(opened.dataDir, READ_GRAPH_MARK_JOURNAL_INCOMPLETE), 'incomplete\n'),
      'a mark at the generation whose copies it kept': (opened, stopped) =>
        writeFileSync(readGraphMarkJournalPath(opened.dataDir), `${stopped.generation} ${opened.wholeVm}\n`),
    };
    for (const [name, leave] of Object.entries(evidence)) {
      const opened = await open();
      const { adapter, fixture, dataDir, vm, order, wholeVm } = opened;
      const first = mkdtempSync(join(tmpdir(), 'read-graph-progress-'));
      dirs.push(first);
      useReadGraphMarkJournal(opened.layer.runtime, first);
      const stopped = await stopAt(opened, 4);
      expect((await readStoredReadGraphBuildProgress(adapter, wholeVm))?.journals, name)
        .toEqual([readGraphDataDirectoryId(dataDir)!, readGraphDataDirectoryId(first)!].sort());
      await adapter.insert([q('urn:s:late', '"late"', order[2]!)]);
      leave(opened, stopped);
      const next = restart(adapter);
      const logs: string[] = [];
      await startReadGraphs(next.store, { dataDir: first, maintains: ours(fixture), log: (line) => logs.push(line) });
      expect(logs, name).toContain('1 read-graph build(s) an earlier process left go on where they stopped');
      await startReadGraphs(next.store, { dataDir, maintains: ours(fixture) });
      expect(await storedRows(adapter), name).toEqual({ [wholeVm]: `dirty@${stopped.generation + 3}` });
      expect(readUnstoredReadGraphMarks(dataDir), name).toEqual(new Map());
      const sent = watchCopies(adapter);
      const result = await buildReadGraph({ store: next.store, dataDir: first, batching: BATCHING }, vm);
      expect(result, name).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
      expect(result.resumed, name).toBeUndefined();
      expect(sent, name).toEqual(order);
      await expectUnion(adapter, next.layer, next.store, fixture, vm);
    }
  });

  it('starts the build over when its journal names the read graph at the generation whose copies the build kept', async () => {
    // A build stopped, and went on at the next start, which stopped too. The data directory's journal names the read
    // graph at the generation whose copies the build kept, with a write the layer did not maintain in a member graph it
    // had copied: a newer generation is no newer copy.
    const opened = await open();
    const { adapter, fixture, dataDir, vm, order, wholeVm } = opened;
    const stopped = await stopAt(opened, 4);
    await adapter.insert([q('urn:s:late', '"late"', order[2]!)]);
    await startReadGraphs(restart(adapter).store, { dataDir, maintains: ours(fixture) });
    expect(await storedRows(adapter)).toEqual({ [wholeVm]: `rebuilding@${stopped.generation + 2}` });
    writeFileSync(readGraphMarkJournalPath(dataDir), `${stopped.generation} ${wholeVm}\n`);
    const next = restart(adapter);
    const logs: string[] = [];
    await startReadGraphs(next.store, { dataDir, maintains: ours(fixture), log: (line) => logs.push(line) });
    expect(logs).not.toContain('1 read-graph build(s) an earlier process left go on where they stopped');
    expect(await storedRows(adapter)).toEqual({ [wholeVm]: `dirty@${stopped.generation + 3}` });
    const sent = watchCopies(adapter);
    const result = await buildReadGraph({ store: next.store, dataDir, batching: BATCHING }, vm);
    expect(result.resumed).toBeUndefined();
    expect(sent).toEqual(order);
    await expectUnion(adapter, next.layer, next.store, fixture, vm);
  });

  it('starts the build over when a restore of the store overlapped the record of its copies', async () => {
    // The store went back to a snapshot with the first constant's copy and not the second's, as the record counting both
    // was on its way: the record landed under the row the snapshot kept. The process stopped before its next pass.
    const opened = await open();
    const { adapter, fixture, dataDir, vm, order, wholeVm, store } = opened;
    adapter.onUpdate = async (sparql) => {
      if (!sparql.includes(READ_GRAPH_BUILD_PROGRESS_PREDICATE) || !/"v2 \d+ 2 /.test(sparql)) return;
      adapter.onUpdate = undefined;
      await adapter.update(`DELETE { GRAPH <${wholeVm}> { ?s ?p ?o } } WHERE { GRAPH <${order[1]}> { ?s ?p ?o } FILTER(?s != <urn:s:shared>) }`);
      noteReadGraphStoreRestored(store);
    };
    expect(await buildReadGraph(opened.context, vm)).toMatchObject({ outcome: 'lost', row: { state: 'building' } });
    const stopped = (await readStoredReadGraphRow(adapter, wholeVm)).row!;
    expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toMatchObject({ generation: stopped.generation, constants: 2 });
    const next = restart(adapter);
    const logs: string[] = [];
    await startReadGraphs(next.store, { dataDir, maintains: ours(fixture), log: (line) => logs.push(line) });
    expect(logs).not.toContain('1 read-graph build(s) an earlier process left go on where they stopped');
    const sent = watchCopies(adapter);
    const result = await buildReadGraph({ store: next.store, dataDir, batching: BATCHING }, vm);
    expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(result.resumed).toBeUndefined();
    expect(sent).toEqual(order);
    await expectUnion(adapter, next.layer, next.store, fixture, vm);
  });

  it('starts the build over at a second start, when the first stopped before the store wrote to disk the marks its journal named', async () => {
    // The restore above, on a store that writes its snapshot to disk some time after an update returns. The first
    // start-up marks the read graph its journal names dirty, and the process stops before the next snapshot: the second
    // start-up finds the store as that snapshot left it, with no journal.
    const dir = mkdtempSync(join(tmpdir(), 'read-graph-progress-'));
    dirs.push(dir);
    const file = join(dir, 'store.nq');
    const opened = await open(new HookedStore(file, { flushDelayMs: 5_000 }));
    const { adapter, fixture, dataDir, vm, order, wholeVm, store } = opened;
    adapter.onUpdate = async (sparql) => {
      if (!sparql.includes(READ_GRAPH_BUILD_PROGRESS_PREDICATE) || !/"v2 \d+ 2 /.test(sparql)) return;
      adapter.onUpdate = undefined;
      await adapter.update(`DELETE { GRAPH <${wholeVm}> { ?s ?p ?o } } WHERE { GRAPH <${order[1]}> { ?s ?p ?o } FILTER(?s != <urn:s:shared>) }`);
      noteReadGraphStoreRestored(store);
    };
    expect(await buildReadGraph(opened.context, vm)).toMatchObject({ outcome: 'lost', row: { state: 'building' } });
    await adapter.flush();
    const stopped = join(dir, 'stopped.nq');
    let reopened: HookedStore | undefined;
    try {
      await startReadGraphs(restart(adapter).store, { dataDir, maintains: ours(fixture) });
      cpSync(file, stopped);
      reopened = new HookedStore(stopped);
      const next = restart(reopened);
      const logs: string[] = [];
      await startReadGraphs(next.store, { dataDir, maintains: ours(fixture), log: (line) => logs.push(line) });
      expect(logs).not.toContain('1 read-graph build(s) an earlier process left go on where they stopped');
      const sent = watchCopies(reopened);
      const result = await buildReadGraph({ store: next.store, dataDir, batching: BATCHING }, vm);
      expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
      expect(result.resumed).toBeUndefined();
      expect(sent).toEqual(order);
      await expectUnion(reopened, next.layer, next.store, fixture, vm);
    } finally {
      await reopened?.close();
      await adapter.close();
    }
  });

  it('loads again when the store goes back to an earlier state during start-up, and a build in that process starts over', async () => {
    // The restore above. As the next process starts, its store restarts before it writes the start-up's mark to disk, and
    // comes back as it was: the row in the middle of its build, with the record that overstates it.
    const opened = await open();
    const { adapter, fixture, dataDir, vm, order, wholeVm, store } = opened;
    adapter.onUpdate = async (sparql) => {
      if (!sparql.includes(READ_GRAPH_BUILD_PROGRESS_PREDICATE) || !/"v2 \d+ 2 /.test(sparql)) return;
      adapter.onUpdate = undefined;
      await adapter.update(`DELETE { GRAPH <${wholeVm}> { ?s ?p ?o } } WHERE { GRAPH <${order[1]}> { ?s ?p ?o } FILTER(?s != <urn:s:shared>) }`);
      noteReadGraphStoreRestored(store);
    };
    expect(await buildReadGraph(opened.context, vm)).toMatchObject({ outcome: 'lost', row: { state: 'building' } });
    const stopped = (await readStoredReadGraphRow(adapter, wholeVm)).row!;
    const next = restart(adapter);
    const flush = adapter.flush.bind(adapter);
    let flushes = 0;
    let restored: ReadGraphStateRow | undefined;
    adapter.flush = async () => {
      if ((flushes += 1) === 1) {
        await adapter.update(readGraphStateCompareAndSet({ ...stopped, state: 'dirty', generation: stopped.generation + 1 }, stopped));
        restored = (await readStoredReadGraphRow(adapter, wholeVm)).row;
        noteReadGraphStoreRestored(next.store);
      }
      return flush();
    };
    const logs: string[] = [];
    await startReadGraphs(next.store, { dataDir, maintains: ours(fixture), log: (line) => logs.push(line) });
    const [loaded, journal, flushedAtStart] = [next.layer.runtime.mirror.get(wholeVm), readUnstoredReadGraphMarks(dataDir), flushes];
    const sent = watchCopies(adapter);
    const result = await buildReadGraph({ store: next.store, dataDir, batching: BATCHING }, vm);
    expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(result.resumed).toBeUndefined();
    expect(sent).toEqual(order);
    await expectUnion(adapter, next.layer, next.store, fixture, vm);
    // The restart took the start-up's mark away. The start-up loaded again, and its journal went once the store kept the
    // second load's mark.
    expect(restored).toEqual(stopped);
    expect(loaded).toMatchObject({ state: 'dirty' });
    expect(logs).toContain('The store went back to an earlier state while read graphs loaded; they load again');
    expect(flushedAtStart).toBe(2);
    expect(journal).toEqual(new Map());
  });

  it('fails a start-up with its journal kept, when the store goes back to an earlier state during each of its loads', async () => {
    const opened = await open();
    const { adapter, fixture, dataDir, wholeVm } = opened;
    const stopped = await stopAt(opened, 4);
    noteUnstoredReadGraphMark(opened.layer.runtime, wholeVm, stopped.generation);
    const next = restart(adapter);
    const flush = adapter.flush.bind(adapter);
    adapter.flush = async () => {
      noteReadGraphStoreRestored(next.store);
      return flush();
    };
    await expect(startReadGraphs(next.store, { dataDir, maintains: ours(fixture) })).rejects.toThrow('during each of 3 loads');
    expect(readUnstoredReadGraphMarks(dataDir).has(wholeVm)).toBe(true);
    expect(next.layer.runtime.mirror.size).toBe(0);
  });

  it('keeps its journal at start while the store cannot write the marks to disk', async () => {
    const opened = await open();
    const { adapter, fixture, dataDir, wholeVm } = opened;
    const stopped = await stopAt(opened, 4);
    noteUnstoredReadGraphMark(opened.layer.runtime, wholeVm, stopped.generation);
    const flush = adapter.flush.bind(adapter);
    adapter.flush = () => Promise.reject(new Error('disk full'));
    await startReadGraphs(restart(adapter).store, { dataDir, maintains: ours(fixture) });
    expect(await storedRows(adapter)).toEqual({ [wholeVm]: `dirty@${stopped.generation + 1}` });
    expect(readUnstoredReadGraphMarks(dataDir).has(wholeVm)).toBe(true);
    // A start-up whose marks the store keeps lets the journal go.
    adapter.flush = flush;
    await startReadGraphs(restart(adapter).store, { dataDir, maintains: ours(fixture) });
    expect(readUnstoredReadGraphMarks(dataDir)).toEqual(new Map());
  });

  it('keeps out of service at start a read graph that a build which went on published, when its journal names the generation whose copies it kept', async () => {
    const opened = await open();
    const { adapter, fixture, dataDir, vm, order, wholeVm } = opened;
    const stopped = await stopAt(opened, 4);
    await adapter.insert([q('urn:s:late', '"late"', order[2]!)]);
    const second = restart(adapter);
    await startReadGraphs(second.store, { dataDir, maintains: ours(fixture) });
    const published = await buildReadGraph({ store: second.store, dataDir, batching: BATCHING }, vm);
    expect(published).toMatchObject({ outcome: 'done', resumed: 3, row: { state: 'ready' } });
    writeFileSync(readGraphMarkJournalPath(dataDir), `${stopped.generation} ${wholeVm}\n`);
    const next = restart(adapter);
    expect(await startReadGraphs(next.store, { dataDir, maintains: ours(fixture) })).toEqual({ marked: 1, maintained: 1 });
    expect(await storedRows(adapter)).toEqual({ [wholeVm]: `dirty@${published.row!.generation + 1}` });
    expect(servingReadGraphGeneration(next.layer.runtime.mirror.get(wholeVm))).toBeUndefined();
    const sent = watchCopies(adapter);
    const result = await buildReadGraph({ store: next.store, dataDir, batching: BATCHING }, vm);
    expect(result.resumed).toBeUndefined();
    expect(sent).toEqual(order);
    await expectUnion(adapter, next.layer, next.store, fixture, vm);
  });

  it('starts the build over at start on an engine that may still apply a copy a dead process sent', async () => {
    // The process stops while a copy it sent is still running, as a killed one does, with a record of the copies before
    // it. The next process starts; a write takes a triple out of the member graph the copy read; then the copy lands,
    // with the triple from the snapshot it read.
    const adapter = new HookedStore();
    Object.defineProperty(adapter, 'readGraphCapabilities', { value: Object.freeze({ ...adapter.readGraphCapabilities, serialUpdates: false }) });
    const opened = await open(adapter);
    const { fixture, dataDir, vm, order, extra, wholeVm } = opened;
    const at = [...fixture.graphs, ...extra].indexOf(order[3]!);
    const only = q(`urn:s:${at}`, `"v${at}"`, order[3]!);
    let copies = 0;
    adapter.onUpdate = (sparql) => {
      if (copiedGraphs(sparql) !== undefined && (copies += 1) === 4) throw timeout('not_started');
    };
    await expect(buildReadGraph({ ...opened.context, batching: { ...BATCHING, batchAttempts: 1 } }, vm)).rejects.toMatchObject({ outcome: 'not_started' });
    adapter.onUpdate = undefined;
    const stopped = (await readStoredReadGraphRow(adapter, wholeVm)).row!;
    expect(await readStoredReadGraphBuildProgress(adapter, wholeVm)).toMatchObject({ generation: stopped.generation, after: order[2] });
    const next = restart(adapter);
    const logs: string[] = [];
    await startReadGraphs(next.store, { dataDir, maintains: ours(fixture), log: (line) => logs.push(line) });
    expect(logs).not.toContain('1 read-graph build(s) an earlier process left go on where they stopped');
    await next.store.delete([only]);
    await adapter.insert([{ ...only, graph: wholeVm }]);
    const sent = watchCopies(adapter);
    const result = await buildReadGraph({ store: next.store, dataDir, batching: BATCHING }, vm);
    expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(result.resumed).toBeUndefined();
    expect(sent).toEqual(order);
    await expectUnion(adapter, next.layer, next.store, fixture, vm);
  });

  /** A store like the Oxigraph server the daemon runs itself: it runs updates side by side, and each start replaces it. */
  const daemonOwnedServer = () => {
    const adapter = new HookedStore();
    Object.defineProperty(adapter, 'readGraphCapabilities', {
      value: Object.freeze({ ...adapter.readGraphCapabilities, serialUpdates: false, settlesEarlierProcessUpdates: true }),
    });
    return adapter;
  };

  /** Stop the build on such a store at its fourth copy, which the store never received: the record counts the three before. */
  async function stopBeforeFourthCopy(opened: Opened): Promise<ReadGraphStateRow> {
    let copies = 0;
    opened.adapter.onUpdate = (sparql) => {
      if (copiedGraphs(sparql) !== undefined && (copies += 1) === 4) throw timeout('not_started');
    };
    await expect(buildReadGraph({ ...opened.context, batching: { ...BATCHING, batchAttempts: 1 } }, opened.vm)).rejects.toMatchObject({ outcome: 'not_started' });
    opened.adapter.onUpdate = undefined;
    const stopped = (await readStoredReadGraphRow(opened.adapter, opened.wholeVm)).row!;
    expect(await readStoredReadGraphBuildProgress(opened.adapter, opened.wholeVm)).toMatchObject({ generation: stopped.generation, after: opened.order[2] });
    return stopped;
  }

  it('goes on at start on the Oxigraph server the daemon runs itself, though that server runs updates side by side', async () => {
    // Each start of the daemon replaces that server, so a copy the earlier process sent has landed or ended before the
    // next process reads the record.
    const opened = await open(daemonOwnedServer());
    const { adapter, fixture, dataDir, vm, order } = opened;
    await stopBeforeFourthCopy(opened);
    const next = restart(adapter);
    const logs: string[] = [];
    await startReadGraphs(next.store, { dataDir, maintains: ours(fixture), log: (line) => logs.push(line) });
    expect(logs).toContain('1 read-graph build(s) an earlier process left go on where they stopped');
    const sent = watchCopies(adapter);
    const result = await buildReadGraph({ store: next.store, dataDir, batching: BATCHING }, vm);
    expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready' }, resumed: 3 });
    expect(sent).toEqual(order.slice(3));
    await expectUnion(adapter, next.layer, next.store, fixture, vm);
  });

  it('goes on at start on that server past a journal that names another read graph, and loads again when the server restarts', async () => {
    // The journal names another read graph, so start-up flushes before the journal may go. The server restarts at that
    // flush, as after a request past its client deadline, and keeps what it took. Start-up loads again, and the build
    // goes on in each load; the journal goes once the second load's flush finds the server as it was.
    const opened = await open(daemonOwnedServer());
    const { adapter, fixture, dataDir, vm, order, wholeVm } = opened;
    const codeVm = fixture.readGraphs.codeVm;
    expect(await buildReadGraph(opened.context, fixture.keys[2]!)).toMatchObject({ outcome: 'done' });
    const code = (await readStoredReadGraphRow(adapter, codeVm)).row!;
    noteUnstoredReadGraphMark(opened.layer.runtime, codeVm, code.generation);
    const stopped = await stopBeforeFourthCopy(opened);
    const next = restart(adapter);
    const flush = adapter.flush.bind(adapter);
    let flushes = 0;
    adapter.flush = async () => {
      if ((flushes += 1) === 1) noteReadGraphStoreRestored(next.store);
      return flush();
    };
    const logs: string[] = [];
    await startReadGraphs(next.store, { dataDir, maintains: ours(fixture), log: (line) => logs.push(line) });
    expect(logs).toContain('The store went back to an earlier state while read graphs loaded; they load again');
    expect(logs.filter((line) => line === '1 read-graph build(s) an earlier process left go on where they stopped')).toHaveLength(2);
    expect(flushes).toBe(2);
    expect(readUnstoredReadGraphMarks(dataDir)).toEqual(new Map());
    // Start-up leaves the journaled read graph dirty and the other one rebuilding, each on a later generation.
    expect(await storedRows(adapter)).toEqual({ [codeVm]: expect.stringMatching(/^dirty@/), [wholeVm]: expect.stringMatching(/^rebuilding@/) });
    const journaled = (await readStoredReadGraphRow(adapter, codeVm)).row!;
    const loaded = (await readStoredReadGraphRow(adapter, wholeVm)).row!;
    expect(journaled.generation).toBeGreaterThan(code.generation);
    expect(loaded.generation).toBeGreaterThan(stopped.generation);
    const sent = watchCopies(adapter);
    const result = await buildReadGraph({ store: next.store, dataDir, batching: BATCHING }, vm);
    // The build takes the record over two generations on from the row start-up left, as after a start-up with one load.
    expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready', generation: loaded.generation + 2 }, resumed: 3 });
    expect(sent).toEqual(order.slice(3));
    await expectUnion(adapter, next.layer, next.store, fixture, vm);
  });

  it('lets a build go on only in the data directory that recorded it, not in one made again at its path or a copy', async () => {
    // Another volume mounted at the path, or the directory made again there, lost the journal and its mark of a write
    // the layer did not maintain, in a member graph the build copied. A copy made before the mark never had it.
    for (const way of ['made again at its path', 'copied to another path'] as const) {
      const opened = await open();
      const { adapter, fixture, dataDir, vm, order, wholeVm } = opened;
      const stopped = await stopAt(opened, 4);
      await adapter.insert([q('urn:s:late', '"late"', order[2]!)]);
      let startIn = dataDir;
      if (way === 'copied to another path') {
        startIn = mkdtempSync(join(tmpdir(), 'read-graph-progress-'));
        dirs.push(startIn);
        cpSync(dataDir, startIn, { recursive: true });
      }
      noteUnstoredReadGraphMark(opened.layer.runtime, wholeVm, stopped.generation);
      if (way === 'made again at its path') {
        rmSync(dataDir, { recursive: true });
        mkdirSync(dataDir);
      }
      const next = restart(adapter);
      const logs: string[] = [];
      await startReadGraphs(next.store, { dataDir: startIn, maintains: ours(fixture), log: (line) => logs.push(line) });
      expect(logs, way).not.toContain('1 read-graph build(s) an earlier process left go on where they stopped');
      const sent = watchCopies(adapter);
      const result = await buildReadGraph({ store: next.store, dataDir: startIn, batching: BATCHING }, vm);
      expect(result.resumed, way).toBeUndefined();
      expect(sent, way).toEqual(order);
      await expectUnion(adapter, next.layer, next.store, fixture, vm);
    }
  });

  it('leaves the row dirty, and says so, when the request that lets the build go on fails', async () => {
    const opened = await open();
    const { adapter, fixture, dataDir, wholeVm } = opened;
    const stopped = await stopAt(opened, 6);
    adapter.onUpdate = (sparql) => { if (sparql.includes(READ_GRAPH_BUILD_PROGRESS_PREDICATE)) throw new Error('connection reset'); };
    const logs: string[] = [];
    await startReadGraphs(restart(adapter).store, { dataDir, maintains: ours(fixture), log: (line) => logs.push(line) });
    expect(logs).toContain('Read-graph builds could not go on from their progress (connection reset); they start over');
    expect(await storedRows(adapter)).toEqual({ [wholeVm]: `dirty@${stopped.generation + 1}` });
  });
});

describe('a start-up after a working-memory build an earlier process left', () => {
  const PEER = 'peer-1';
  const OTHER = `0x${'cd'.repeat(20)}`;
  const ours = (fixture: LayerFixture) => (key: ReadGraphKey) => key.scope.contextGraphId === fixture.contextGraphId;
  const resumedLine = '1 read-graph build(s) an earlier process left go on where they stopped';

  /**
   * AGENT's working-memory read graph, built under `identity`, which the data directory records, and stopped at copy
   * batch `failing`. It copies AGENT's own drafts `/5`, `/w10` … `/w12`, then, where the identity gives AGENT the peer
   * ID's drafts, the peer's `/p0` and `/p1`.
   */
  async function stoppedWorkingMemoryBuild(identity: WorkingMemoryNodeIdentity, failing: number) {
    const opened = await open();
    const { adapter, fixture, context } = opened;
    const own = ['5', 'w10', 'w11', 'w12'].map((name) => `${fixture.root}/_working_memory/${AGENT}/${name}`);
    const peers = ['p0', 'p1'].map((name) => `${fixture.root}/_working_memory/${PEER}/${name}`);
    await adapter.insert([...own.slice(1), ...peers].map((graph, i) => q(`urn:s:wm${i}`, `"wm${i}"`, graph)));
    expect(await installWorkingMemoryIdentity(context, identity)).toEqual({ marked: [], recorded: true });
    const wm = fixture.keys[3]!;
    const agentWm = fixture.readGraphs.agentWm;
    let copies = 0;
    adapter.onUpdate = (sparql) => {
      if (copiedGraphs(sparql) !== undefined && (copies += 1) === failing) throw new Error('connection reset');
    };
    await expect(buildReadGraph(context, wm)).rejects.toThrow('connection reset');
    adapter.onUpdate = undefined;
    const stopped = (await readStoredReadGraphRow(adapter, agentWm)).row!;
    expect(stopped.state).toBe('building');
    const members = identity.peerId === undefined ? own : [...own, ...peers];
    expect(await readStoredReadGraphBuildProgress(adapter, agentWm)).toMatchObject({ generation: stopped.generation, constants: 0, after: members[failing - 2] });
    return { ...opened, wm, agentWm, stopped, own, peers };
  }

  it('starts the build over without a readable identity record, even under the same membership', async () => {
    // With no peer ID, AGENT owns only its own drafts, as under the rule a start-up without a record keeps.
    const records: Record<string, (path: string) => void> = {
      'no record': (path) => rmSync(path),
      'an unreadable record': (path) => writeFileSync(path, '{'),
    };
    for (const [name, spoil] of Object.entries(records)) {
      const { adapter, fixture, dataDir, wm, agentWm, stopped, own } = await stoppedWorkingMemoryBuild({ defaultAgentAddress: AGENT }, 3);
      spoil(join(dataDir, READ_GRAPH_WORKING_MEMORY_IDENTITY_FILE));
      const next = restart(adapter);
      const logs: string[] = [];
      await startReadGraphs(next.store, { dataDir, maintains: ours(fixture), log: (line) => logs.push(line) });
      expect(logs, name).not.toContain(resumedLine);
      expect(await storedRows(adapter), name).toEqual({ [agentWm]: `dirty@${stopped.generation + 1}` });
      const sent = watchCopies(adapter);
      const result = await buildReadGraph({ store: next.store, dataDir, batching: BATCHING }, wm);
      expect(result, name).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
      expect(result.resumed, name).toBeUndefined();
      expect(sent, name).toEqual(own);
      await expectUnion(adapter, next.layer, next.store, fixture, wm);
    }
  });

  it('lets the build go on under the identity the data directory records, which the agent then installs again', async () => {
    const identity = { defaultAgentAddress: AGENT, peerId: PEER };
    const { adapter, fixture, dataDir, wm, agentWm, stopped, peers } = await stoppedWorkingMemoryBuild(identity, 6);
    const next = restart(adapter);
    const logs: string[] = [];
    await startReadGraphs(next.store, { dataDir, maintains: ours(fixture), log: (line) => logs.push(line) });
    expect(logs).toContain(resumedLine);
    expect(await storedRows(adapter)).toEqual({ [agentWm]: `rebuilding@${stopped.generation + 2}` });
    expect(await installWorkingMemoryIdentity({ store: next.store, dataDir }, identity)).toEqual({ marked: [], recorded: true });
    const sent = watchCopies(adapter);
    const result = await buildReadGraph({ store: next.store, dataDir, batching: BATCHING }, wm);
    expect(result).toMatchObject({ outcome: 'done', resumed: 5, row: { state: 'ready', generation: stopped.generation + 4 } });
    expect(sent).toEqual([peers[1]]);
    await expectUnion(adapter, next.layer, next.store, fixture, wm);
  });

  it('starts the build over once the agent installs an identity that gives the peer ID\'s drafts to another agent', async () => {
    const { adapter, fixture, dataDir, wm, agentWm, stopped, own } = await stoppedWorkingMemoryBuild({ defaultAgentAddress: AGENT, peerId: PEER }, 6);
    const next = restart(adapter);
    await startReadGraphs(next.store, { dataDir, maintains: ours(fixture) });
    expect(await storedRows(adapter)).toEqual({ [agentWm]: `rebuilding@${stopped.generation + 2}` });
    // The read graph holds the peer's `/p0`, which is no longer AGENT's: the mark moves the row past its record.
    expect(await installWorkingMemoryIdentity({ store: next.store, dataDir }, { defaultAgentAddress: OTHER, peerId: PEER }))
      .toEqual({ marked: [agentWm], recorded: true });
    expect(await storedRows(adapter)).toEqual({ [agentWm]: `dirty@${stopped.generation + 3}` });
    const sent = watchCopies(adapter);
    const result = await buildReadGraph({ store: next.store, dataDir, batching: BATCHING }, wm);
    expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(result.resumed).toBeUndefined();
    expect(sent).toEqual(own);
    await expectUnion(adapter, next.layer, next.store, fixture, wm);
  });
});
