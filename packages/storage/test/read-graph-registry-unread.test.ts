import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readGraphIri, type ReadGraphKey } from '@origintrail-official/dkg-core';
import { missingReadGraphMethods } from '../src/read-graph/adapter-contract.js';
import { guardReadGraphPartition } from '../src/read-graph-partition-store.js';
import { ReadGraphBuilder } from '../src/read-graph/builder.js';
import { readGraphMembership } from '../src/read-graph/membership.js';
import { noteUnstoredReadGraphMark, readUnstoredReadGraphMarks } from '../src/read-graph/mark-journal.js';
import { wrapReadGraphLayer } from '../src/read-graph/read-graph-store.js';
import {
  buildReadGraph, markReadGraphDirty, readStoredReadGraphRow, refreshReadGraphRegistry, repairReadGraph, type ReadGraphJobContext, type ReadGraphJobResult,
} from '../src/read-graph/rebuild.js';
import { logReadGraphs, reasonOf } from '../src/read-graph/service-log.js';
import { startReadGraphs } from '../src/read-graph/startup.js';
import { CURRENT_READ_GRAPH_VERSIONS, servingReadGraphGeneration } from '../src/read-graph/state.js';
import { noteReadGraphStoreRestored } from '../src/read-graph/store-restored.js';
import { installWorkingMemoryIdentity } from '../src/read-graph/working-memory-identity.js';
import { isStoreOperationNotStarted } from '../src/store-operation-outcome.js';
import { StoreOperationTimeoutError } from '../src/store-operation-timeout.js';
import { StoreSchedulerBusyError } from '../src/store-priority-scheduler.js';
import type { Quad, QueryOptions, QueryResult, UpdateOptions } from '../src/triple-store.js';
import { childFact, memberData, readGraphTriples, subGraphFacts } from './helpers/read-graph-builder-qualification.js';
import { AGENT, isLayerMember, layerFixture, P, q, type LayerFixture } from './helpers/read-graph-layer-conformance.js';
import { PlanningOxigraphStore } from './helpers/read-graph-planning-store.js';
import { authorCommitInput, quad } from './rfc64-author-commit-cas-harness.js';

/**
 * After a write that may have changed a context graph's registry, the layer reads the registry again. These tests are
 * about that reading failing, as when it waits too long for a slot of a busy store: nothing then shows that a read
 * graph is wrong, so none may be rebuilt for it, and none may serve until the registry is read.
 */

/** The reading of the registry expires in the store's queue, as under sustained writes. */
const expired = () => new StoreSchedulerBusyError('queue_wait_timeout', 'normal', 'storage.readGraphRegistry', { storeOperation: 'query' });

/** An adapter that offers only the methods it plans, whose registry reads a test can refuse, and whose updates it sees. */
class UnreadStore extends PlanningOxigraphStore {
  /** How many of the next registry reads expire. */
  refuse = 0;
  registryReads = 0;
  onQuery: ((sparql: string, options: QueryOptions | undefined) => Promise<void> | void) | undefined;
  onUpdate: ((sparql: string, options: UpdateOptions | undefined) => Promise<void> | void) | undefined;
  afterUpdate: ((sparql: string) => Promise<void> | void) | undefined;
  /** Whether the client gives up on a write before the store answers, at its deadline or for the error returned. */
  givesUpOn: ((write: string) => boolean | Error) | undefined;
  /** The writes it gave up on. The store runs one update at a time, so each of them still runs, before the next one it is sent. */
  private readonly waiting: Array<() => Promise<void>> = [];
  /** How many of the next updates overtake those, as when a stalled store takes in what piled up at its door. */
  overtaken = 0;

  constructor() {
    super();
    for (const method of missingReadGraphMethods(this, this.readGraphCapabilities)) {
      Object.defineProperty(this, method, { value: undefined, configurable: true, writable: true });
    }
  }

  override async query(sparql: string, options?: QueryOptions): Promise<QueryResult> {
    await this.onQuery?.(sparql, options);
    if (options?.source === 'storage.readGraphRegistry') {
      this.registryReads += 1;
      if (this.refuse > 0) {
        this.refuse -= 1;
        throw expired();
      }
    }
    return super.query(sparql, options);
  }

  override async update(sparql: string, options?: UpdateOptions): Promise<void> {
    await this.onUpdate?.(sparql, options);
    await this.inTurn('update', sparql, () => super.update(sparql, options));
    await this.afterUpdate?.(sparql);
  }

  override insert(quads: Quad[], options?: QueryOptions): Promise<void> {
    return this.inTurn('insert', JSON.stringify(quads), () => super.insert(quads, options));
  }

  private async inTurn(operation: 'insert' | 'update', write: string, run: () => Promise<void>): Promise<void> {
    const givenUp = this.givesUpOn?.(write);
    if (givenUp) {
      this.waiting.push(run);
      throw givenUp === true ? new StoreOperationTimeoutError({ backend: 'blazegraph', operation, timeoutMs: 30_000 }) : givenUp;
    }
    if (this.waiting.length > 0 && this.overtaken > 0) this.overtaken -= 1;
    else await this.runWaiting();
    await run();
  }

  async runWaiting(): Promise<void> {
    for (const earlier of this.waiting.splice(0)) await earlier();
  }
}

let sequence = 0;
const dirs: string[] = [];
/** The read-graph lines of the node's log. */
let logged: string[] = [];
const PAUSED = /^Paused until the registry of its context graph is read again \(reading it after update\(\) failed: .+\): </;
const RESUMED = /^Back in service with nothing rebuilt \(.+\): </;
const CHANGED = 'Marked dirty, to be rebuilt (the sub-graphs or child context graphs registered in its context graph changed): ';
beforeEach(() => {
  logged = [];
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (line.startsWith('[read-graph] ')) logged.push(line.slice('[read-graph] '.length));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A context graph whose whole-graph VM, whole-graph SWM and sub-graph VM read graphs a build published. */
async function open(adapter = new UnreadStore(), options: { readonly wm?: boolean } = {}) {
  logged.length = 0;
  const fixture = layerFixture(`unread-${sequence += 1}`);
  const dataDir = mkdtempSync(join(tmpdir(), 'read-graph-unread-'));
  dirs.push(dataDir);
  const backend = { backend: 'oxigraph-persistent', options: { path: join(dataDir, 'store') } } as const;
  const layer = wrapReadGraphLayer(adapter, backend);
  const store = guardReadGraphPartition(layer);
  await adapter.insert([...fixture.facts, ...memberData(fixture)]);
  await startReadGraphs(store, { dataDir, maintains: () => true });
  const context: ReadGraphJobContext = { store, dataDir, batching: { pauseRatio: 0, graphsPerBatch: 1, checkpointMs: 0, retryDelayMs: 1 } };
  if (options.wm) await installWorkingMemoryIdentity(context, { defaultAgentAddress: AGENT, peerId: 'peer-1' });
  const [vm, swm, code, wm] = fixture.keys as [ReadGraphKey, ReadGraphKey, ReadGraphKey, ReadGraphKey];
  const keys = options.wm ? [vm, swm, code, wm] : [vm, swm, code];
  for (const key of keys) expect(await buildReadGraph(context, key)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
  const meta = `${fixture.root}/_meta`;
  const { mirror } = layer.runtime;
  expect(logged).toEqual([]);
  return {
    adapter, backend, fixture, dataDir, layer, store, context, vm, swm, code, wm, meta,
    /** Whether this process serves a read graph. */
    serves: (readGraph: string) => servingReadGraphGeneration(mirror.get(readGraph)) !== undefined,
    stored: async (readGraph: string) => {
      const { row } = await readStoredReadGraphRow(adapter, readGraph);
      return row === undefined ? undefined : `${row.state}@${row.generation}`;
    },
    /** An update of the context graph's metadata that registers nothing, as a publish sends. */
    publish: (n: number) => store.update!(`INSERT DATA { GRAPH <${meta}> { <urn:asset:${n}> <${P}> "m" } }`, { writtenGraphs: [meta] }),
    register: (name: string) => store.update!(`INSERT DATA { GRAPH <${meta}> { ${triples(subGraphFacts(fixture, name))} } }`, { writtenGraphs: [meta] }),
    unregister: (name: string) => store.update!(`DELETE DATA { GRAPH <${meta}> { ${triples(subGraphFacts(fixture, name))} } }`, { writtenGraphs: [meta] }),
  };
}

type Opened = Awaited<ReturnType<typeof open>>;

function triples(quads: readonly Quad[]): string {
  const term = (value: string) => (value.startsWith('"') ? value : `<${value}>`);
  return quads.map((quad) => `${term(quad.subject)} ${term(quad.predicate)} ${term(quad.object)} .`).join(' ');
}

/** The read graph of `key` holds exactly the triples of its members under the registry this process maintains with. */
async function expectUnion({ adapter, layer, fixture }: Opened, key: ReadGraphKey): Promise<void> {
  const result = await adapter.query(`SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } FILTER(STRSTARTS(STR(?g), "${fixture.root}")) }`);
  const quads = result.type === 'bindings' ? result.bindings : [];
  const registry = layer.runtime.registries.get(fixture.contextGraphId)!;
  const members = quads.filter((b) => isLayerMember(layer, { ...fixture, registry } as LayerFixture, key, b.g!));
  const expected = [...new Set(members.map((b) => `${b.s} ${b.p} ${b.o}`))].sort();
  expect(await readGraphTriples(adapter, fixture, readGraphIri(key))).toEqual(expected);
}

/** The batches that empty a read graph among the updates sent. */
const dropsOf = (updates: readonly string[], readGraph: string) =>
  updates.filter((sparql) => sparql.includes('DELETE') && sparql.includes('LIMIT') && sparql.includes(`<${readGraph}>`)).length;

describe('a registry that cannot be read again after a write', () => {
  it('maintains a replacement and its metadata in one update while the registry is unread', async () => {
    const opened = await open();
    const { adapter, store, vm, fixture, meta, stored, serves, publish } = opened;
    const member = fixture.graphs[1]!;
    const { wholeVm } = fixture.readGraphs;
    const before = await stored(wholeVm);
    const rows = () => readGraphTriples(adapter, fixture, wholeVm);
    await store.insert([q('urn:s:combined', '"old"', member)]);
    expect(await rows()).toContain(`urn:s:combined ${P} "old"`);
    adapter.refuse = 1;
    await store.update!(`DELETE DATA { GRAPH <${member}> { <urn:s:combined> <${P}> "old" } };
      INSERT DATA { GRAPH <${member}> { <urn:s:combined> <${P}> "new" }
                    GRAPH <${meta}> { <urn:asset:combined> <${P}> "published" } }`,
      { writtenGraphs: [member, meta] });
    expect(serves(wholeVm)).toBe(false);
    const check = async () => {
      const triples = await rows();
      expect(triples).toContain(`urn:s:combined ${P} "new"`);
      expect(triples).not.toContain(`urn:s:combined ${P} "old"`);
      expect(await stored(wholeVm)).toBe(before);
      await expectUnion(opened, vm);
    };
    await check();
    await publish(2);
    expect(serves(wholeVm)).toBe(true);
    await check();
  });

  it('rebuilds nothing: the read graphs leave service, go on being maintained, and return once the registry is read', async () => {
    const opened = await open();
    const { adapter, fixture, store, vm, swm, code, serves, stored, publish, dataDir } = opened;
    const { wholeVm, wholeSwm, codeVm } = fixture.readGraphs;
    const before = await Promise.all([wholeVm, wholeSwm, codeVm].map(stored));
    expect(before.every((row) => row?.startsWith('ready@'))).toBe(true);
    adapter.refuse = 1;
    // The write ran, and it is not reported as failed.
    await publish(1);
    for (const readGraph of [wholeVm, wholeSwm, codeVm]) expect(serves(readGraph), readGraph).toBe(false);
    // No mark: not in the store, and not in the journal a start-up reads.
    expect(await Promise.all([wholeVm, wholeSwm, codeVm].map(stored))).toEqual(before);
    expect(readUnstoredReadGraphMarks(dataDir)).toEqual(new Map());
    // Writes to the members go on being maintained, each in every read graph that holds its member.
    await store.insert([
      q('urn:s:later', '"root"', fixture.graphs[1]!), q('urn:s:later', '"code"', fixture.graphs[4]!), q('urn:s:later', '"shared"', fixture.graphs[6]!),
    ]);
    const later = async (readGraph: string) => (await readGraphTriples(adapter, fixture, readGraph)).filter((triple) => triple.startsWith('urn:s:later '));
    const held = { wholeVm: [`urn:s:later ${P} "code"`, `urn:s:later ${P} "root"`], wholeSwm: [`urn:s:later ${P} "shared"`], codeVm: [`urn:s:later ${P} "code"`] };
    const expectHeld = async () => expect({ wholeVm: await later(wholeVm), wholeSwm: await later(wholeSwm), codeVm: await later(codeVm) }).toEqual(held);
    await expectHeld();
    for (const key of [vm, swm, code]) await expectUnion(opened, key);
    // The next write's reading settles it: the same rows serve again.
    adapter.requests.length = 0;
    expect(logged).toEqual([expect.stringMatching(PAUSED)]);
    for (const readGraph of [wholeVm, wholeSwm, codeVm]) expect(logged[0]).toContain(`<${readGraph}>`);
    await publish(2);
    expect(logged).toEqual([expect.stringMatching(PAUSED), expect.stringMatching(RESUMED)]);
    for (const readGraph of [wholeVm, wholeSwm, codeVm]) expect(logged[1]).toContain(`<${readGraph}>`);
    for (const readGraph of [wholeVm, wholeSwm, codeVm]) expect(serves(readGraph), readGraph).toBe(true);
    expect(await Promise.all([wholeVm, wholeSwm, codeVm].map(stored))).toEqual(before);
    expect(adapter.requests.some((sparql) => sparql.includes('"dirty"'))).toBe(false);
    await expectHeld();
    for (const key of [vm, swm, code]) await expectUnion(opened, key);
    // A publish whose registry is read at once takes them out of service only while it runs, and logs nothing.
    await publish(3);
    expect(serves(wholeVm)).toBe(true);
    expect(logged).toHaveLength(2);
  });

  it('is read by the builder\'s next pass, which then builds nothing', async () => {
    const opened = await open();
    const { adapter, fixture, store, context, dataDir, vm, serves, stored, publish } = opened;
    const { wholeVm } = fixture.readGraphs;
    const before = await stored(wholeVm);
    adapter.refuse = 1;
    await publish(1);
    expect(serves(wholeVm)).toBe(false);
    const warnings: string[] = [];
    adapter.requests.length = 0;
    const builder = new ReadGraphBuilder({ store, dataDir, wanted: () => [vm], intervalMs: 0, batching: context.batching, warn: (line) => warnings.push(line) });
    // The first pass cannot read the registry either: it leaves the read graph alone, without a job, a delay or an alarm about it.
    adapter.refuse = 1;
    builder.start();
    await builder.whenIdle();
    expect(serves(wholeVm)).toBe(false);
    expect(builder.status()).toMatchObject({ retrying: [], pending: 0 });
    expect(warnings.filter((line) => line.includes('could not be built'))).toEqual([]);
    builder.request();
    await builder.whenIdle();
    await builder.close();
    expect(serves(wholeVm)).toBe(true);
    expect(await stored(wholeVm)).toBe(before);
    expect(dropsOf(adapter.requests, wholeVm)).toBe(0);
    await expectUnion(opened, vm);
  });

  it('is read by the builder beside a build in progress, which may take hours', async () => {
    const opened = await open();
    const { adapter, fixture, store, context, dataDir, vm, swm, serves, stored, publish } = opened;
    const { wholeVm, wholeSwm } = fixture.readGraphs;
    const before = await stored(wholeVm);
    await markReadGraphDirty(context, wholeSwm);
    // The rebuild of another read graph stands still at its first step, under no lock.
    let reached!: () => void;
    let release!: () => void;
    const building = new Promise<void>((resolve) => { reached = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    adapter.onQuery = async (sparql) => {
      if (!sparql.startsWith('ASK') || !sparql.includes(`<${wholeSwm}>`)) return;
      reached();
      await held;
    };
    const builder = new ReadGraphBuilder({ store, dataDir, wanted: () => [vm, swm], intervalMs: 60_000, registryIntervalMs: 1, batching: context.batching });
    builder.start();
    await building;
    logged.length = 0;
    // The builder's first look does not read it either.
    adapter.refuse = 2;
    await publish(1);
    await vi.waitFor(() => expect(logged).toEqual([expect.stringMatching(PAUSED), expect.stringMatching(RESUMED)]));
    expect(serves(wholeVm)).toBe(true);
    expect(await stored(wholeVm)).toBe(before);
    expect(builder.status()).toMatchObject({ running: true, building: wholeSwm });
    release();
    await builder.whenIdle();
    await builder.close();
    expect(serves(wholeSwm)).toBe(true);
    await expectUnion(opened, vm);
    await expectUnion(opened, swm);
  });

  it('only waits for the next reading when the caller gave up once the write had run', async () => {
    const { adapter, fixture, store, meta, serves, stored, publish } = await open();
    const { wholeVm } = fixture.readGraphs;
    const before = await stored(wholeVm);
    const caller = new AbortController();
    adapter.afterUpdate = () => caller.abort(new Error('the caller gave up'));
    adapter.onQuery = (_sparql, options) => options?.signal?.throwIfAborted();
    await store.update!(`INSERT DATA { GRAPH <${meta}> { <urn:asset:1> <${P}> "m" } }`, { writtenGraphs: [meta], signal: caller.signal });
    expect(serves(wholeVm)).toBe(false);
    expect(await stored(wholeVm)).toBe(before);
    await publish(2);
    expect(serves(wholeVm)).toBe(true);
    expect(await stored(wholeVm)).toBe(before);
  });

  it('does not refuse a registration whose stored name cannot be read before it, unless the caller gave up', async () => {
    const { adapter, fixture, store, serves, stored } = await open();
    const { wholeVm, codeVm } = fixture.readGraphs;
    const [type, name] = subGraphFacts(fixture, 'later') as [Quad, Quad];
    // The name is stored while its subject is no sub-graph yet.
    await store.insert([name]);
    const caller = new AbortController();
    const gaveUp = new Error('the caller gave up');
    adapter.onQuery = (_sparql, options) => {
      if (options?.source === 'storage.readGraphRegistry') caller.abort(gaveUp);
      caller.signal.throwIfAborted();
    };
    // The caller learns that its write was never sent: nothing has to find out later whether it ran.
    await expect(store.insert([type], { signal: caller.signal })).rejects.toSatisfy((error) =>
      isStoreOperationNotStarted(error, 'insert') && (error as Error).cause === gaveUp);
    adapter.onQuery = undefined;
    expect(await adapter.hasGraph(type.graph)).toBe(true);
    const typed = await adapter.query(`ASK { GRAPH <${type.graph}> { <${type.subject}> <${type.predicate}> <${type.object}> } }`);
    expect(typed).toMatchObject({ value: false });
    expect(serves(wholeVm)).toBe(true);
    // Nobody gave up: the write runs, and the registry read after it tells what it changed.
    adapter.refuse = 1;
    await store.insert([type]);
    expect(adapter.refuse).toBe(0);
    expect(await stored(wholeVm)).toMatch(/^dirty@/);
    expect(serves(codeVm)).toBe(true);
    expect(logged).toEqual([expect.stringContaining(CHANGED)]);
  });

  it('does not refuse or fail the writes that follow while it stays unread', async () => {
    const { adapter, fixture, store, meta, serves, publish } = await open();
    const { wholeVm } = fixture.readGraphs;
    adapter.refuse = 4;
    await publish(1);
    await publish(2);
    await store.insert([q('urn:asset:3', '"m"', meta)]);
    await store.deleteByPattern({ graph: meta, subject: 'urn:asset:1' });
    expect(adapter.refuse).toBe(0);
    const held = await adapter.query(`SELECT ?s WHERE { GRAPH <${meta}> { ?s <${P}> "m" } }`);
    expect((held.type === 'bindings' ? held.bindings : []).map((b) => b.s).sort()).toEqual(['urn:asset:2', 'urn:asset:3']);
    expect(serves(wholeVm)).toBe(false);
    await store.insert([q('urn:asset:4', '"m"', meta)]);
    expect(serves(wholeVm)).toBe(true);
  });

  it('marks dirty, once it is read, the read graphs whose members did change, and no others', async () => {
    const opened = await open();
    const { adapter, fixture, context, vm, code, serves, stored, publish, register } = opened;
    const { wholeVm, codeVm } = fixture.readGraphs;
    const codeBefore = await stored(codeVm);
    adapter.refuse = 1;
    await register('docs');
    // Nothing serves a union the registration may have changed, though no mark is stored yet.
    expect(serves(wholeVm)).toBe(false);
    expect(await stored(wholeVm)).toMatch(/^ready@/);
    await opened.store.insert([q('urn:s:docs', '"d"', `${fixture.root}/docs/_verifiable_memory/${AGENT}/9`)]);
    await publish(1);
    expect(serves(wholeVm)).toBe(false);
    expect(await stored(wholeVm)).toMatch(/^dirty@/);
    expect(serves(codeVm)).toBe(true);
    expect(await stored(codeVm)).toBe(codeBefore);
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(await readGraphTriples(adapter, fixture, wholeVm)).toContain(`urn:s:docs ${P} "d"`);
    for (const key of [vm, code]) await expectUnion(opened, key);
  });

  it('marks dirty, once it is read, those a new child context graph takes members out of, and their rebuild leaves its graphs out', async () => {
    const opened = await open();
    const { adapter, fixture, context, store, vm, serves, stored, publish } = opened;
    const { wholeVm, wholeSwm } = fixture.readGraphs;
    // A triple that only the sub-graph `code` gives to the read graph of the whole context graph.
    const ofCode = `urn:s:4 ${P} "v4"`;
    expect(await readGraphTriples(adapter, fixture, wholeVm)).toContain(ofCode);
    // `code` becomes a child context graph by an update of its own metadata, which its parent's registry is read again after.
    const meta = `${fixture.root}/code/_meta`;
    adapter.refuse = 1;
    await store.update!(`INSERT DATA { GRAPH <${meta}> { ${triples([childFact(fixture, 'code')])} } }`, { writtenGraphs: [meta] });
    expect(adapter.refuse).toBe(0);
    for (const readGraph of [wholeVm, wholeSwm]) {
      expect(serves(readGraph), readGraph).toBe(false);
      expect(await stored(readGraph), readGraph).toMatch(/^ready@/);
    }
    await publish(1);
    for (const readGraph of [wholeVm, wholeSwm]) {
      expect(serves(readGraph), readGraph).toBe(false);
      expect(await stored(readGraph), readGraph).toMatch(/^dirty@/);
    }
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(await readGraphTriples(adapter, fixture, wholeVm)).not.toContain(ofCode);
    await expectUnion(opened, vm);
  });

  it('marks dirty those whose members changed when the builder reads it, and puts none of them back by an older row', async () => {
    const opened = await open();
    const { adapter, fixture, context, vm, code, serves, stored, publish, register, unregister } = opened;
    const { wholeVm, wholeSwm, codeVm } = fixture.readGraphs;
    const codeBefore = await stored(codeVm);
    adapter.refuse = 1;
    await register('docs');
    logged.length = 0;
    expect(await refreshReadGraphRegistry(context, fixture.contextGraphId)).toBe(true);
    for (const readGraph of [wholeVm, wholeSwm]) expect(await stored(readGraph)).toMatch(/^dirty@/);
    expect(serves(codeVm)).toBe(true);
    expect(await stored(codeVm)).toBe(codeBefore);
    expect(logged).toEqual([expect.stringContaining(CHANGED), expect.stringMatching(RESUMED)]);
    expect(logged[0]).not.toContain(`<${codeVm}>`);
    expect(logged[1]).toContain(`<${codeVm}>`);
    expect(logged[1]).not.toContain(`<${wholeVm}>`);
    // The registration goes again: the registry is the one the fences were set under, and the marks stand.
    await unregister('docs');
    await publish(1);
    for (const readGraph of [wholeVm, wholeSwm]) {
      expect(serves(readGraph), readGraph).toBe(false);
      expect(await stored(readGraph)).toMatch(/^dirty@/);
    }
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    for (const key of [vm, code]) await expectUnion(opened, key);
  });

  it('marks dirty a read graph whose row appears while the reading waits for the locks of the others', async () => {
    const { adapter, fixture, context, layer, serves, stored } = await open();
    const { wholeVm, wholeSwm } = fixture.readGraphs;
    const { locks, mirror } = layer.runtime;
    const row = mirror.get(wholeSwm)!;
    mirror.remove(wholeSwm);
    // Registered past the layer, as by another process: only a reading tells.
    await adapter.insert(subGraphFacts(fixture, 'docs'));
    adapter.registryReads = 0;
    let reading!: Promise<boolean>;
    await locks.withLocks([wholeVm], async () => {
      reading = refreshReadGraphRegistry(context, fixture.contextGraphId);
      await vi.waitFor(() => expect(adapter.registryReads).toBe(1));
      for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      // Built under the registry the reading is about to replace.
      mirror.set(row);
    });
    expect(await reading).toBe(true);
    for (const readGraph of [wholeVm, wholeSwm]) {
      expect(serves(readGraph), readGraph).toBe(false);
      expect(await stored(readGraph)).toMatch(/^dirty@/);
    }
  });

  it('puts a read graph back when the registry changed and changed back unread', async () => {
    const opened = await open();
    const { adapter, fixture, vm, serves, stored, register, unregister } = opened;
    const { wholeVm } = fixture.readGraphs;
    const before = await stored(wholeVm);
    adapter.refuse = 1;
    await register('docs');
    await unregister('docs');
    expect(serves(wholeVm)).toBe(true);
    expect(await stored(wholeVm)).toBe(before);
    await expectUnion(opened, vm);
  });

  it('never puts back a read graph marked dirty meanwhile, whatever marked it', async () => {
    const marks: ReadonlyArray<readonly [string, (opened: Opened, readGraph: string) => Promise<void>]> = [
      ['on request', async ({ context }, readGraph) => { await markReadGraphDirty(context, readGraph); }],
      ['a later start-up that finds it journaled', async ({ store, dataDir, layer }, readGraph) => {
        noteUnstoredReadGraphMark(layer.runtime, readGraph, layer.runtime.mirror.get(readGraph)!.generation - 1);
        expect(await startReadGraphs(store, { dataDir, maintains: () => true })).toMatchObject({ marked: 1 });
      }],
      ['a restore of the store', async ({ store }) => { noteReadGraphStoreRestored(store); }],
    ];
    for (const [what, mark] of marks) {
      const opened = await open();
      const { adapter, fixture, serves, publish } = opened;
      const { wholeVm } = fixture.readGraphs;
      adapter.refuse = 1;
      await publish(1);
      await mark(opened, wholeVm);
      await publish(2);
      expect(serves(wholeVm), what).toBe(false);
    }
  });

  it('leaves a later start to the recorded registry: ready where the members are the same, dirty where they moved', async () => {
    for (const moved of [false, true]) {
      const { adapter, backend, fixture, dataDir, serves, publish, register } = await open();
      const { wholeVm, codeVm } = fixture.readGraphs;
      adapter.refuse = 1;
      await (moved ? register('docs') : publish(1));
      expect(serves(wholeVm)).toBe(false);
      // Another process over the same store and data directory, which knows nothing of the unread registry.
      const restarted = wrapReadGraphLayer(adapter, { ...backend, options: { path: join(dataDir, 'restarted') } });
      await startReadGraphs(guardReadGraphPartition(restarted), { dataDir, maintains: () => true });
      expect(restarted.runtime.mirror.get(wholeVm)?.state).toBe(moved ? 'dirty' : 'ready');
      expect(restarted.runtime.mirror.get(codeVm)?.state).toBe('ready');
    }
  });
});

describe('a registry write that never reached the store', () => {
  it('leaves the read graphs in service, and reads nothing again', async () => {
    const { adapter, fixture, meta, store, serves, stored, publish } = await open();
    const { wholeVm } = fixture.readGraphs;
    const before = await stored(wholeVm);
    adapter.onUpdate = (sparql) => {
      if (sparql.includes('urn:asset:')) throw new StoreSchedulerBusyError('queue_wait_timeout', 'normal', 'test.publish', { storeOperation: 'update' });
    };
    adapter.refuse = Number.POSITIVE_INFINITY;
    adapter.registryReads = 0;
    await expect(publish(1)).rejects.toMatchObject({ code: 'STORE_SCHEDULER_BUSY', outcome: 'not_started' });
    expect(adapter.registryReads).toBe(0);
    expect(serves(wholeVm)).toBe(true);
    expect(await stored(wholeVm)).toBe(before);
    // What the layer knows of the registry stands too: the next exact write is predicted from it.
    adapter.onUpdate = undefined;
    await store.insert([q('urn:asset:2', '"m"', meta)]);
    expect(adapter.registryReads).toBe(0);
    expect(serves(wholeVm)).toBe(true);
  });

  it('is told from one that ran and failed only at its response, which reads the registry again', async () => {
    const { adapter, fixture, serves, stored, register } = await open();
    const { wholeVm } = fixture.readGraphs;
    adapter.afterUpdate = (sparql) => {
      if (sparql.includes('/docs')) throw new Error('socket hang up');
    };
    await expect(register('docs')).rejects.toThrow('socket hang up');
    expect(serves(wholeVm)).toBe(false);
    expect(await stored(wholeVm)).toMatch(/^dirty@/);
  });

  it('is told from an author commit that ran and could not read its receipt, which reports that read as one not started', async () => {
    const adapter = new UnreadStore();
    const methods = [...adapter.readGraphCapabilities.methods, 'rfc64AuthorCommitCasV1'] as const;
    Object.defineProperty(adapter, 'readGraphCapabilities', { value: { ...adapter.readGraphCapabilities, methods } });
    let registration = '';
    adapter.rfc64AuthorCommitCasV1 = async () => {
      await adapter.update(registration);
      throw new StoreSchedulerBusyError('queue_wait_timeout', 'normal', 'test.receipt', { storeOperation: 'rfc64AuthorCommitCasV1' });
    };
    const { fixture, store, meta, serves, stored } = await open(adapter);
    const { wholeVm, codeVm } = fixture.readGraphs;
    registration = `INSERT DATA { GRAPH <${meta}> { ${triples(subGraphFacts(fixture, 'docs'))} } }`;
    const commit = authorCommitInput({ authorSealGraph: meta, authorSealQuads: [quad('urn:test:rfc64:seal:alice', P, '"seal"', meta)] });
    await expect(store.rfc64AuthorCommitCasV1!(commit)).rejects.toMatchObject({ code: 'STORE_SCHEDULER_BUSY', outcome: 'not_started' });
    expect(await stored(wholeVm)).toMatch(/^dirty@/);
    expect(serves(wholeVm)).toBe(false);
    expect(serves(codeVm)).toBe(true);
  });
});

describe('a registry write that got no answer', () => {
  /** The updates sent only to see every earlier write end. */
  const outlasting = (adapter: UnreadStore) => adapter.requests.filter((sparql) => sparql.includes('readGraphNothing')).length;
  const registered = async ({ adapter, fixture, meta }: Opened) => {
    const answer = await adapter.query(`ASK { GRAPH <${meta}> { <${subGraphFacts(fixture, 'docs')[0]!.subject}> ?p ?o } }`);
    return answer.type === 'boolean' && answer.value;
  };
  const sends: ReadonlyArray<readonly [string, (opened: Opened) => Promise<void>]> = [
    ['an update', ({ register }) => register('docs')],
    // The layer cannot tell what it changes: it does not know the registry the insert adds to.
    ['an insert sent while the registry is unread', ({ fixture, store }) => store.insert(subGraphFacts(fixture, 'docs'))],
  ];

  for (const [what, send] of sends) {
    it(`may still run, so no reading puts a read graph back before the store answered later updates (${what})`, async () => {
      const opened = await open();
      const { adapter, fixture, context, vm, code, serves, stored, publish } = opened;
      const { wholeVm, wholeSwm, codeVm } = fixture.readGraphs;
      const codeBefore = await stored(codeVm);
      if (what !== 'an update') {
        adapter.refuse = 1;
        await publish(1);
      }
      adapter.givesUpOn = (write) => write.includes('/docs');
      adapter.registryReads = 0;
      await expect(send(opened)).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
      adapter.givesUpOn = undefined;
      // It waits in the store: a reading now would miss what it registers, so none is made.
      expect(await registered(opened)).toBe(false);
      expect(adapter.registryReads).toBe(0);
      for (const readGraph of [wholeVm, wholeSwm, codeVm]) expect(serves(readGraph), readGraph).toBe(false);
      expect(logged).toEqual([expect.stringMatching(what === 'an update'
        ? /^Paused until the registry of its context graph is read again \(update\(\) got no answer: blazegraph update exceeded its store deadline after 30000ms\): </ : PAUSED)]);
      // The builder's next look has it run first.
      adapter.requests.length = 0;
      expect(await refreshReadGraphRegistry(context, fixture.contextGraphId)).toBe(true);
      expect(outlasting(adapter)).toBe(2);
      expect(await registered(opened)).toBe(true);
      for (const readGraph of [wholeVm, wholeSwm]) {
        expect(serves(readGraph), readGraph).toBe(false);
        expect(await stored(readGraph)).toMatch(/^dirty@/);
      }
      expect(serves(codeVm)).toBe(true);
      expect(await stored(codeVm)).toBe(codeBefore);
      expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
      for (const key of [vm, code]) await expectUnion(opened, key);
      // It is settled: later looks send nothing for it.
      expect(outlasting(adapter)).toBe(2);
    });
  }

  it('may still run when its caller is gone before the store answered: the caller gets its own error, and the next look reads what the write left', async () => {
    const opened = await open();
    const { adapter, fixture, context, meta, store, serves, stored } = opened;
    const { wholeVm, codeVm } = fixture.readGraphs;
    const codeBefore = await stored(codeVm);
    const caller = new AbortController();
    const gone = new Error('caller disconnected');
    adapter.givesUpOn = (write) => {
      if (!write.includes('/docs')) return false;
      caller.abort(gone);
      return gone;
    };
    adapter.registryReads = 0;
    const registration = `INSERT DATA { GRAPH <${meta}> { ${triples(subGraphFacts(fixture, 'docs'))} } }`;
    await expect(store.update!(registration, { writtenGraphs: [meta], signal: caller.signal })).rejects.toBe(gone);
    adapter.givesUpOn = undefined;
    // Nothing is read for a caller that is gone, and nothing serves meanwhile.
    expect([adapter.registryReads, await registered(opened)]).toEqual([0, false]);
    for (const readGraph of [wholeVm, codeVm]) expect(serves(readGraph), readGraph).toBe(false);
    expect(logged).toEqual([expect.stringMatching(/^Paused until the registry of its context graph is read again \(update\(\) got no answer: caller disconnected\): </)]);
    expect(await refreshReadGraphRegistry(context, fixture.contextGraphId)).toBe(true);
    expect(await registered(opened)).toBe(true);
    expect(serves(wholeVm)).toBe(false);
    expect(await stored(wholeVm)).toMatch(/^dirty@/);
    expect(serves(codeVm)).toBe(true);
    expect(await stored(codeVm)).toBe(codeBefore);
  });

  it('is waited out by the next registry write, before that reads the registry', async () => {
    const opened = await open();
    const { adapter, fixture, serves, stored, publish, register } = opened;
    const { wholeVm, codeVm } = fixture.readGraphs;
    adapter.givesUpOn = (write) => write.includes('/docs');
    await expect(register('docs')).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
    adapter.givesUpOn = undefined;
    await publish(1);
    expect(outlasting(adapter)).toBe(2);
    expect(await stored(wholeVm)).toMatch(/^dirty@/);
    expect(serves(codeVm)).toBe(true);
  });

  it('may be overtaken by the next update the store takes in after a stall, so a second one has to be answered', async () => {
    const opened = await open();
    const { adapter, fixture, context, serves, stored, register } = opened;
    const { wholeVm, codeVm } = fixture.readGraphs;
    adapter.givesUpOn = (write) => write.includes('/docs');
    await expect(register('docs')).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
    adapter.givesUpOn = undefined;
    adapter.overtaken = 1;
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    adapter.afterUpdate = (sparql) => (sparql.includes('readGraphNothing') && outlasting(adapter) === 1 ? answered : undefined);
    adapter.registryReads = 0;
    const reading = refreshReadGraphRegistry(context, fixture.contextGraphId);
    await vi.waitFor(() => expect(outlasting(adapter)).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The first one overtook the write, and only its answer sends the second: one sent beside it could overtake the write too.
    expect([outlasting(adapter), adapter.registryReads, await registered(opened)]).toEqual([1, 0, false]);
    answer();
    expect(await reading).toBe(true);
    expect(outlasting(adapter)).toBe(2);
    expect(await registered(opened)).toBe(true);
    expect(serves(wholeVm)).toBe(false);
    expect(await stored(wholeVm)).toMatch(/^dirty@/);
    expect(serves(codeVm)).toBe(true);
  });

  it('is found by the builder when it reaches the store only after all that, beside a build in progress', async () => {
    const opened = await open();
    const { adapter, fixture, store, context, dataDir, swm, serves, stored, register } = opened;
    const { wholeVm, wholeSwm, codeVm } = fixture.readGraphs;
    await markReadGraphDirty(context, wholeSwm);
    // The rebuild of another read graph stands still at its first step, under no lock.
    let reached!: () => void;
    let release!: () => void;
    const building = new Promise<void>((resolve) => { reached = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    adapter.onQuery = async (sparql) => {
      if (!sparql.startsWith('ASK') || !sparql.includes(`<${wholeSwm}>`)) return;
      reached();
      await held;
    };
    const builder = new ReadGraphBuilder({ store, dataDir, wanted: () => [swm], intervalMs: 60_000, registryIntervalMs: 1, batching: context.batching });
    builder.start();
    await building;
    adapter.givesUpOn = (write) => write.includes('/docs');
    adapter.overtaken = Infinity;
    await expect(register('docs')).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
    adapter.givesUpOn = undefined;
    // Both updates overtake it, so the registry reads as it was before.
    await vi.waitFor(() => expect(serves(wholeVm)).toBe(true));
    expect([outlasting(adapter), await registered(opened)]).toEqual([2, false]);
    // Late in the minute for which the registry is watched from then on.
    let now = Date.now() + 55_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    await adapter.runWaiting();
    expect(await registered(opened)).toBe(true);
    await vi.waitFor(async () => expect(await stored(wholeVm)).toMatch(/^dirty@/));
    expect(serves(wholeVm)).toBe(false);
    expect(serves(codeVm)).toBe(true);
    expect(builder.status()).toMatchObject({ running: true, building: wholeSwm });
    // The looks at a registry that is read end after a while.
    const look = () => new Promise((resolve) => setTimeout(resolve, 25));
    adapter.registryReads = 0;
    await look();
    expect(adapter.registryReads).toBeGreaterThan(0);
    now += 5_001;
    await look();
    adapter.registryReads = 0;
    await look();
    expect(adapter.registryReads).toBe(0);
    release();
    await builder.close();
  });

  it('keeps the registry unread while the store does not take the updates that wait it out', async () => {
    const opened = await open();
    const { adapter, fixture, context, serves, publish } = opened;
    const { wholeVm } = fixture.readGraphs;
    adapter.givesUpOn = (write) => write.includes('urn:asset:1');
    await expect(publish(1)).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
    adapter.givesUpOn = undefined;
    adapter.registryReads = 0;
    const busy = new StoreSchedulerBusyError('queue_wait_timeout', 'background', 'storage.readGraphRegistry', { storeOperation: 'update' });
    adapter.onUpdate = (sparql) => { if (sparql.includes('readGraphNothing')) throw busy; };
    await expect(refreshReadGraphRegistry(context, fixture.contextGraphId)).rejects.toBe(busy);
    expect(adapter.registryReads).toBe(0);
    expect(serves(wholeVm)).toBe(false);
    adapter.onUpdate = undefined;
    expect(await refreshReadGraphRegistry(context, fixture.contextGraphId)).toBe(false);
    expect(serves(wholeVm)).toBe(true);
  });

  it('is not waited out by the first of the two updates alone, when the second finds no slot', async () => {
    const opened = await open();
    const { adapter, fixture, context, serves, stored, register } = opened;
    const { wholeVm, codeVm } = fixture.readGraphs;
    adapter.givesUpOn = (write) => write.includes('/docs');
    await expect(register('docs')).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
    adapter.givesUpOn = undefined;
    // The first overtakes the registration, which the store still has waiting.
    adapter.overtaken = 1;
    const busy = new StoreSchedulerBusyError('queue_wait_timeout', 'background', 'storage.readGraphRegistry', { storeOperation: 'update' });
    adapter.onUpdate = (sparql) => { if (sparql.includes('readGraphNothing') && outlasting(adapter) === 1) throw busy; };
    adapter.registryReads = 0;
    await expect(refreshReadGraphRegistry(context, fixture.contextGraphId)).rejects.toBe(busy);
    expect([outlasting(adapter), adapter.registryReads, await registered(opened)]).toEqual([1, 0, false]);
    expect([serves(wholeVm), serves(codeVm)]).toEqual([false, false]);
    expect(await stored(wholeVm)).toMatch(/^ready@/);
    // The next look needs both answers again.
    adapter.onUpdate = undefined;
    expect(await refreshReadGraphRegistry(context, fixture.contextGraphId)).toBe(true);
    expect([outlasting(adapter), adapter.registryReads, await registered(opened)]).toEqual([3, 1, true]);
    expect(await stored(wholeVm)).toMatch(/^dirty@/);
    expect([serves(wholeVm), serves(codeVm)]).toEqual([false, true]);
  });

  it('is waited out too when it is given up on while an earlier one is', async () => {
    const opened = await open();
    const { adapter, fixture, context, serves, stored, publish, register } = opened;
    const { wholeVm, codeVm } = fixture.readGraphs;
    adapter.givesUpOn = (write) => write.includes('urn:asset:1') || write.includes('/docs');
    await expect(publish(1)).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
    let later = 0;
    adapter.afterUpdate = async (sparql) => {
      if (!sparql.includes('readGraphNothing') || (later += 1) > 1) return;
      await expect(register('docs')).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
    };
    expect(await refreshReadGraphRegistry(context, fixture.contextGraphId)).toBe(true);
    expect(outlasting(adapter)).toBe(4);
    expect(serves(wholeVm)).toBe(false);
    expect(await stored(wholeVm)).toMatch(/^dirty@/);
    expect(serves(codeVm)).toBe(true);
  });

  it('pauses nothing when its arguments show that it registers nothing', async () => {
    const { adapter, fixture, store, meta, serves } = await open();
    const { wholeVm, wholeSwm, codeVm } = fixture.readGraphs;
    adapter.givesUpOn = (write) => write.includes('urn:asset:1');
    adapter.registryReads = 0;
    await expect(store.insert([q('urn:asset:1', '"m"', meta)])).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
    for (const readGraph of [wholeVm, wholeSwm, codeVm]) expect(serves(readGraph), readGraph).toBe(true);
    // What the layer knows of the registry stands: the next write is predicted from it.
    await store.insert([q('urn:asset:2', '"m"', meta)]);
    expect(adapter.registryReads).toBe(0);
    expect(outlasting(adapter)).toBe(0);
    expect(logged).toEqual([]);
  });

  it('leaves in service what it cannot change, and the rebuild of the rest counts what it registered', async () => {
    const opened = await open();
    const { adapter, fixture, store, context, layer, vm, code, serves, stored } = opened;
    const { wholeVm, codeVm } = fixture.readGraphs;
    adapter.givesUpOn = (write) => write.includes('/docs');
    await expect(store.insert(subGraphFacts(fixture, 'docs'))).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
    adapter.givesUpOn = undefined;
    // Its arguments show what it registers, so what that changes was marked dirty before it was sent.
    expect(await stored(wholeVm)).toMatch(/^dirty@/);
    expect(serves(codeVm)).toBe(true);
    expect(layer.runtime.registries.facts(fixture.contextGraphId)).toBeUndefined();
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(layer.runtime.registries.get(fixture.contextGraphId)?.subGraphNames).toContain('docs');
    expect(serves(codeVm)).toBe(true);
    for (const key of [vm, code]) await expectUnion(opened, key);
  });

  it('is told from one the store answered with an error, after which the read graphs serve at once', async () => {
    const { adapter, fixture, serves, publish } = await open();
    const { wholeVm } = fixture.readGraphs;
    adapter.onUpdate = (sparql) => { if (sparql.includes('urn:asset:1')) throw new Error('Blazegraph update failed (400)'); };
    await expect(publish(1)).rejects.toThrow('Blazegraph update failed (400)');
    expect(outlasting(adapter)).toBe(2);
    expect(serves(wholeVm)).toBe(true);
    expect(logged).toEqual([]);
  });

  it('fails with its own error when the store went back to an earlier state meanwhile', async () => {
    const { adapter, fixture, store, meta, layer, serves } = await open();
    adapter.givesUpOn = (write) => {
      if (!write.includes('urn:asset:1')) return false;
      noteReadGraphStoreRestored(store);
      return true;
    };
    await expect(store.insert([q('urn:asset:1', '"m"', meta)])).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
    expect(layer.runtime.registries.mayStillChange(fixture.contextGraphId)).toBe(true);
    expect(serves(fixture.readGraphs.wholeVm)).toBe(false);
  });
});

describe('the node\'s log', () => {
  it('names each read graph to be rebuilt once, and says why', async () => {
    const { adapter, backend, fixture, context, dataDir, store, stored, register } = await open();
    const { wholeVm, wholeSwm, codeVm } = fixture.readGraphs;
    await markReadGraphDirty(context, codeVm);
    await markReadGraphDirty(context, codeVm);
    expect(logged.splice(0)).toEqual([`Marked dirty, to be rebuilt (on request): <${codeVm}>`]);
    await register('docs');
    expect(logged).toEqual([expect.stringContaining(CHANGED)]);
    for (const readGraph of [wholeVm, wholeSwm]) expect(logged[0]).toContain(`<${readGraph}>`);
    expect(logged[0]).not.toContain(`<${codeVm}>`);
    for (const key of fixture.keys.slice(0, 3)) await buildReadGraph(context, key);
    logged.length = 0;
    noteReadGraphStoreRestored(store);
    expect(logged).toEqual([expect.stringMatching(/^Marked dirty, to be rebuilt \(the store went back to an earlier state\): <.+>, <.+>, <.+>$/)]);
    // Starts over the store as it is, which still holds them ready.
    expect(await stored(wholeVm)).toMatch(/^ready@/);
    const starts = [
      [{}, 'this start names no data directory, where marks the store did not take are kept'],
      [{ dataDir, versions: { ...CURRENT_READ_GRAPH_VERSIONS, ruleVersion: CURRENT_READ_GRAPH_VERSIONS.ruleVersion + 1 } }, 'another version of the node built it'],
    ] as const;
    for (const [i, [options, reason]] of starts.entries()) {
      logged.length = 0;
      const marked = new UnreadStore();
      const held = await adapter.query('SELECT ?s ?p ?o ?g WHERE { GRAPH ?g { ?s ?p ?o } }');
      await marked.insert((held.type === 'bindings' ? held.bindings : []).map((b) => ({ subject: b.s!, predicate: b.p!, object: b.o!, graph: b.g! })));
      const restarted = wrapReadGraphLayer(marked, { ...backend, options: { path: join(dataDir, `start-${i}`) } });
      expect(await startReadGraphs(guardReadGraphPartition(restarted), { ...options, maintains: () => true })).toMatchObject({ marked: 3 });
      expect(logged).toEqual([expect.stringContaining(`Marked dirty at start, to be rebuilt (${reason}): `)]);
    }
  });

  it('names five read graphs of one event and counts the rest, and gives the text of any failure', () => {
    logReadGraphs('Nothing', []);
    expect(logged).toEqual([]);
    logReadGraphs('Seven', ['urn:1', 'urn:2', 'urn:3', 'urn:4', 'urn:5', 'urn:6', 'urn:7']);
    expect(logged).toEqual(['Seven: <urn:1>, <urn:2>, <urn:3>, <urn:4>, <urn:5> and 2 more']);
    expect([reasonOf(new Error('connection reset')), reasonOf('refused')]).toEqual(['connection reset', 'refused']);
  });
});

describe('a build while the registry cannot be read', () => {
  /** Mark the whole-graph VM read graph dirty, and run `during` once its rebuild has copied a member. */
  async function rebuilding(opened: Opened, during: () => Promise<void>) {
    const { adapter, context, fixture, vm } = opened;
    const { wholeVm } = fixture.readGraphs;
    await markReadGraphDirty(context, wholeVm);
    let copies = 0;
    let running: Promise<void> | undefined;
    adapter.requests.length = 0;
    adapter.afterUpdate = (sparql) => {
      if (!sparql.includes(`INSERT { GRAPH <${wholeVm}>`)) return;
      copies += 1;
      // Not awaited here: the copy holds the read graph's lock, which the write waits for.
      if (copies === 1) running = during();
    };
    const result = await buildReadGraph(context, vm);
    adapter.afterUpdate = undefined;
    await running;
    expect(copies).toBeGreaterThan(0);
    return result;
  }

  it('goes on to its end, and serves once the registry is read', async () => {
    const opened = await open();
    const { adapter, fixture, vm, context, serves, stored, publish } = opened;
    const { wholeVm } = fixture.readGraphs;
    const result = await rebuilding(opened, async () => {
      adapter.refuse = 1;
      await publish(1);
    });
    expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    const built = await stored(wholeVm);
    expect(built).toMatch(/^ready@/);
    expect(serves(wholeVm)).toBe(false);
    expect(logged.at(-1)).toBe(`Built, and paused until the registry of its context graph can be read: <${wholeVm}>`);
    // Neither a second build nor a repair has anything to do while it waits.
    adapter.requests.length = 0;
    adapter.refuse = Infinity;
    await expect(buildReadGraph(context, vm)).rejects.toMatchObject({ code: 'STORE_SCHEDULER_BUSY' });
    expect(await repairReadGraph(context, vm, { joined: [], leaving: [], membership: readGraphMembership(vm, fixture.registry, opened.layer.runtime.workingMemoryIdentity) }))
      .toMatchObject({ outcome: 'deferred' });
    expect(adapter.requests).toEqual([]);
    adapter.refuse = 0;
    await publish(2);
    expect(serves(wholeVm)).toBe(true);
    expect(await stored(wholeVm)).toBe(built);
    await expectUnion(opened, vm);
  });

  it('does not serve before that either when it had ended, and only the next build learns of it', async () => {
    const opened = await open();
    const { adapter, context, fixture, layer, vm, serves, stored, publish } = opened;
    const { wholeVm } = fixture.readGraphs;
    await markReadGraphDirty(context, wholeVm);
    // The store publishes the read graph, and answers neither the build nor the read that would confirm it.
    let published = false;
    adapter.afterUpdate = (sparql) => {
      if (!sparql.includes(`<${wholeVm}>`) || !sparql.includes('"ready"') || sparql.includes('SELECT')) return;
      published = true;
      throw new Error('socket hang up');
    };
    adapter.onQuery = (sparql) => {
      if (published && sparql.includes(`<${wholeVm}>`)) throw new Error('socket hang up');
    };
    await expect(buildReadGraph(context, vm)).rejects.toThrow('socket hang up');
    adapter.afterUpdate = undefined;
    adapter.onQuery = undefined;
    const built = await stored(wholeVm);
    expect(built).toMatch(/^ready@/);
    expect(serves(wholeVm)).toBe(false);
    // A publish leaves the registry unread after the next build has read it, before that takes the read graph's lock.
    logged.length = 0;
    adapter.onQuery = (_sparql, options) => {
      if (options?.source === 'storage.readGraphRegistry') return;
      layer.runtime.registries.leaveUnread(fixture.contextGraphId);
    };
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'current', batches: 0 });
    adapter.onQuery = undefined;
    expect(serves(wholeVm)).toBe(false);
    expect(logged).toEqual([`Built, and paused until the registry of its context graph can be read: <${wholeVm}>`]);
    await publish(1);
    expect(serves(wholeVm)).toBe(true);
    expect(await stored(wholeVm)).toBe(built);
    await expectUnion(opened, vm);
  });

  it('does nothing to a read graph that was paused while it waited for the lock', async () => {
    const opened = await open();
    const { adapter, fixture, vm, context, serves, stored, publish } = opened;
    const { wholeVm } = fixture.readGraphs;
    const before = await stored(wholeVm);
    let building: Promise<ReadGraphJobResult> | undefined;
    adapter.afterUpdate = async (sparql) => {
      if (building !== undefined || !sparql.includes('<urn:asset:1>')) return;
      // The publish holds the locks, with its own reading of the registry still to come. The build's succeeds.
      const { registryReads } = adapter;
      building = buildReadGraph(context, vm);
      await vi.waitFor(() => expect(adapter.registryReads).toBe(registryReads + 1));
      adapter.refuse = 1;
    };
    adapter.requests.length = 0;
    await publish(1);
    expect(await building).toMatchObject({ outcome: 'deferred' });
    expect(adapter.requests.filter((sparql) => sparql.includes(`<${wholeVm}>`))).toEqual([]);
    expect(await stored(wholeVm)).toBe(before);
    expect(serves(wholeVm)).toBe(false);
    await publish(2);
    expect(serves(wholeVm)).toBe(true);
    expect(await stored(wholeVm)).toBe(before);
  });

  it('does not serve when it was built under members that changed unread', async () => {
    const opened = await open();
    const { adapter, fixture, context, vm, serves, stored, publish, register } = opened;
    const { wholeVm } = fixture.readGraphs;
    await rebuilding(opened, async () => {
      adapter.refuse = 1;
      await register('docs');
      await opened.store.insert([q('urn:s:docs', '"d"', `${fixture.root}/docs/_verifiable_memory/${AGENT}/9`)]);
    });
    expect(serves(wholeVm)).toBe(false);
    await publish(1);
    expect(serves(wholeVm)).toBe(false);
    expect(await stored(wholeVm)).toMatch(/^dirty@/);
    expect(await buildReadGraph(context, vm)).toMatchObject({ outcome: 'done' });
    expect(serves(wholeVm)).toBe(true);
    expect(await readGraphTriples(adapter, fixture, wholeVm)).toContain(`urn:s:docs ${P} "d"`);
    await expectUnion(opened, vm);
  });

  it('that fails leaves its progress to the next one, which goes on from it', async () => {
    const opened = await open();
    const { adapter, context, fixture, vm, publish } = opened;
    const { wholeVm } = fixture.readGraphs;
    await markReadGraphDirty(context, wholeVm);
    let copies = 0;
    adapter.onUpdate = (sparql) => {
      if (!sparql.includes(`INSERT { GRAPH <${wholeVm}>`)) return;
      copies += 1;
      if (copies === 3) throw new Error('connection reset');
    };
    await expect(buildReadGraph(context, vm)).rejects.toThrow('connection reset');
    adapter.onUpdate = undefined;
    // A publish whose reading of the registry expires, between the two attempts.
    adapter.refuse = 1;
    await publish(1);
    adapter.requests.length = 0;
    const result = await buildReadGraph(context, vm);
    expect(result).toMatchObject({ outcome: 'done', row: { state: 'ready' } });
    expect(result.resumed).toBeGreaterThan(0);
    expect(dropsOf(adapter.requests, wholeVm)).toBe(0);
    await expectUnion(opened, vm);
  });
});

describe('the node\'s identity, installed again by each builder pass', () => {
  it('puts back a working-memory read graph whose agent owns the same addresses', async () => {
    const opened = await open(undefined, { wm: true });
    const { adapter, context, fixture, wm, serves, publish } = opened;
    const { agentWm } = fixture.readGraphs;
    expect(serves(agentWm)).toBe(true);
    let installing: Promise<unknown> | undefined;
    adapter.onUpdate = (sparql) => {
      // A builder pass installs the node's identity, unchanged, while a publish is on its way.
      if (sparql.includes('urn:asset:1')) installing = installWorkingMemoryIdentity(context, { defaultAgentAddress: AGENT, peerId: 'peer-1' });
    };
    await publish(1);
    expect(await installing).toMatchObject({ marked: [] });
    expect(serves(agentWm)).toBe(true);
    await expectUnion(opened, wm);
  });

  it('keeps one out whose agent owns other addresses now', async () => {
    const { adapter, context, fixture, serves, publish } = await open(undefined, { wm: true });
    const { agentWm, wholeVm } = fixture.readGraphs;
    adapter.refuse = 1;
    await publish(1);
    await installWorkingMemoryIdentity(context, { defaultAgentAddress: AGENT, peerId: 'peer-2' });
    await publish(2);
    expect(serves(wholeVm)).toBe(true);
    expect(serves(agentWm)).toBe(false);
  });
});
