import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryLayer, readGraphIri, readScope, createOperationContext } from '@origintrail-official/dkg-core';
import { OxigraphStore, ReadGraphStore, readGraphBackendRuntime, CURRENT_READ_GRAPH_VERSIONS, readGraphStateReset, buildReadGraph, type TripleStore } from '@origintrail-official/dkg-storage';

vi.mock('../src/sync/requester/swm-recovery.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/sync/requester/swm-recovery.js')>(),
  recoverContextGraphSwm: vi.fn(),
  recoverContextGraphSwmWithProgressRetries: vi.fn(),
}));

vi.mock('../src/sync/requester/shared-memory-sync.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/sync/requester/shared-memory-sync.js')>(),
  runSharedMemorySync: vi.fn(),
}));
const publicSync = await import('../src/sync/requester/shared-memory-sync.js');
const recovery = await import('../src/sync/requester/swm-recovery.js');
const { createSwmRecoveryMutationRuntimeV1 } = await import('../src/sync/requester/swm-recovery-apply.js');
const { SwmTargetExecutorV1 } = await import('../src/sync/requester/swm-target-executor.js');
type Ports = ConstructorParameters<typeof SwmTargetExecutorV1>[0];
type RoundResult = Awaited<ReturnType<typeof recovery.recoverContextGraphSwm>>;

const CG = 'private-read-graph-pass';
const SNAPSHOT_GRAPH = `did:dkg:context-graph:${CG}/_shared_memory/0x${'ab'.repeat(20)}/1`;

const round = (replacedGraphs: number, completed = true) => ({
  completed, replacedRoots: 0, replacedGraphs, insertedDataQuads: 0, insertedMetaQuads: 0,
  droppedDataTriples: 0, readySnapshots: 0, totalSnapshots: 0,
  ...(completed ? {} : { phaseFailureCause: 'timeout' }),
}) as unknown as RoundResult;

/** The retry runner: it calls the executor's own round callback `rounds` times, then fails with `error` if given. */
function retries(rounds: number, error?: Error): void {
  vi.mocked(recovery.recoverContextGraphSwmWithProgressRetries).mockImplementationOnce(async (params) => {
    let last: RoundResult | undefined;
    for (let index = 1; index <= rounds; index += 1) last = await params.recover(index, {} as never, Number.MAX_SAFE_INTEGER);
    if (error) throw error;
    return last!;
  });
}

const stores: TripleStore[] = [];
function executorForStore(store: TripleStore) {
  stores.push(store);
  const requestReadGraphBuild = vi.fn();
  const ports = {
    store,
    writeLocks: new Map(),
    createContextGraphSyncDeadline: () => Number.MAX_SAFE_INTEGER,
    recoveryMutation: createSwmRecoveryMutationRuntimeV1({
      store, recordDrops: () => undefined, invalidateListContextGraphsCache: () => undefined,
    }),
    invalidateListContextGraphsCache: () => undefined,
    requestReadGraphBuild,
    logWarn: () => {}, logInfo: () => {},
  } as unknown as Ports;
  const target = new SwmTargetExecutorV1(ports);
  return { store, requestReadGraphBuild,
    recover: () => target.recoverPrivateTarget({ remotePeerId: 'peer', contextGraphId: CG }),
    syncPublic: () => target.syncPublicTarget({ ctx: createOperationContext('sync'), remotePeerId: 'peer', contextGraphId: CG,
      remainingContextGraphs: 1, mode: { kind: 'ordinary' } }),
  };
}

describe.each(['layered', 'unlayered'] as const)('the read-graph build pass on a %s store', kind => {
  const executor = (store?: TripleStore) => executorForStore(store ?? (kind === 'layered'
    ? new ReadGraphStore(new OxigraphStore(), readGraphBackendRuntime(undefined), 'oxigraph') : new OxigraphStore()));
  afterEach(async () => {
    vi.mocked(publicSync.runSharedMemorySync).mockReset();
    vi.mocked(recovery.recoverContextGraphSwm).mockReset();
    vi.mocked(recovery.recoverContextGraphSwmWithProgressRetries).mockReset();
    await Promise.all(stores.splice(0).map((store) => store.close()));
  });

  it('is not asked for after rounds that replaced no graph', async () => {
    const { requestReadGraphBuild, recover } = executor();
    vi.mocked(recovery.recoverContextGraphSwm).mockResolvedValueOnce(round(0));
    retries(1);
    await recover();
    expect(requestReadGraphBuild).not.toHaveBeenCalled();
  });

  it('is asked for once after a retry that replaced graphs through the recovery store, though a later one replaced none', async () => {
    const { requestReadGraphBuild, recover } = executor();
    vi.mocked(recovery.recoverContextGraphSwm).mockImplementationOnce(async options => {
      await options.store.replaceGraph(SNAPSHOT_GRAPH, [{ subject: 'urn:snapshot:s', predicate: 'urn:snapshot:p', object: '"written"', graph: SNAPSHOT_GRAPH }]);
      return round(1, false);
    }).mockResolvedValueOnce(round(0));
    retries(2);
    await expect(recover()).resolves.toMatchObject({ completed: true, replacedGraphs: 0 });
    expect(requestReadGraphBuild).toHaveBeenCalledTimes(1);
  });

  it('is asked for once when a retry wrote and the recovery then failed, and the failure stands', async () => {
    const { requestReadGraphBuild, recover } = executor();
    vi.mocked(recovery.recoverContextGraphSwm).mockImplementationOnce(async options => {
      await options.store.replaceGraph(SNAPSHOT_GRAPH, [{ subject: 'urn:snapshot:s', predicate: 'urn:snapshot:p', object: '"written"', graph: SNAPSHOT_GRAPH }]);
      return round(1, false);
    });
    retries(1, new Error('peer went away'));
    await expect(recover()).rejects.toThrow('peer went away');
    expect(requestReadGraphBuild).toHaveBeenCalledTimes(1);
  });

  it('is asked for once when the materializer wrote a snapshot graph before its round failed', async () => {
    const { store, requestReadGraphBuild, recover } = executor();
    vi.mocked(recovery.recoverContextGraphSwm).mockImplementationOnce(async (options) => {
      await options.snapshotMaterializer!.replaceGraph(SNAPSHOT_GRAPH,
        [{ subject: 'urn:snapshot:s', predicate: 'urn:snapshot:p', object: '"written"', graph: SNAPSHOT_GRAPH }]);
      throw new Error('the next snapshot fetch failed');
    });
    retries(1);
    await expect(recover()).rejects.toThrow('the next snapshot fetch failed');
    expect(await store.countQuads(SNAPSHOT_GRAPH)).toBe(1);
    expect(requestReadGraphBuild).toHaveBeenCalledTimes(1);
  });

  it('does not infer a write from already-held assets counted as replaced', async () => {
    const { requestReadGraphBuild, recover } = executor();
    vi.mocked(recovery.recoverContextGraphSwm).mockResolvedValueOnce(round(10));
    retries(1);
    await recover();
    expect(requestReadGraphBuild).not.toHaveBeenCalled();
  });

  it.each(['materializer', 'recovery store'] as const)('wakes after a committed %s replacement whose wrapper throws', async path => {
    const { store, requestReadGraphBuild, recover } = executor();
    const replace = store.replaceGraph!.bind(store);
    vi.spyOn(store, 'replaceGraph').mockImplementation(async (...args) => {
      await replace(...args); throw new Error('committed but response failed');
    });
    vi.mocked(recovery.recoverContextGraphSwm).mockImplementationOnce(async options => {
      const writer = path === 'materializer' ? options.snapshotMaterializer! : options.store;
      await writer.replaceGraph(SNAPSHOT_GRAPH, [{ subject: 'urn:snapshot:s', predicate: 'urn:snapshot:p', object: '"written"', graph: SNAPSHOT_GRAPH }]);
      return round(0);
    });
    retries(1);
    await expect(recover()).rejects.toThrow('committed but response failed');
    expect(await store.countQuads(SNAPSHOT_GRAPH)).toBe(1);
    expect(requestReadGraphBuild).toHaveBeenCalledOnce();
  });

  it('holds the actual read graph during a bulk recovery and wakes one full rebuild afterwards', async () => {
    const raw = new OxigraphStore();
    const store = new ReadGraphStore(raw, readGraphBackendRuntime(undefined), 'oxigraph');
    const readGraph = readGraphIri({ scope: readScope(CG), layer: MemoryLayer.SharedWorkingMemory });
    const row = { readGraph, state: 'ready' as const, generation: 1, ...CURRENT_READ_GRAPH_VERSIONS };
    await raw.update(readGraphStateReset(row));
    store.runtime.mirror.set(row);
    const { requestReadGraphBuild, recover } = executor(store);
    vi.mocked(recovery.recoverContextGraphSwm).mockImplementationOnce(async options => {
      for (let n = 1; n <= 20; n++) {
        const graph = `${SNAPSHOT_GRAPH}${n}`;
        await options.snapshotMaterializer!.replaceGraph(graph, [{
          subject: `urn:recovered:${n}`, predicate: 'urn:snapshot:p', object: '"written"', graph,
        }]);
      }
      expect(store.runtime.mirror.get(readGraph)?.state).toBe('dirty');
      expect(await raw.countQuads(readGraph)).toBe(16);
      expect((await buildReadGraph({ store, batching: { pauseRatio: 0 } }, {
        scope: readScope(CG), layer: MemoryLayer.SharedWorkingMemory,
      })).outcome).toBe('deferred');
      expect(requestReadGraphBuild).not.toHaveBeenCalled();
      return round(20);
    });
    retries(1);
    await recover();
    expect(requestReadGraphBuild).toHaveBeenCalledOnce();
    expect((await buildReadGraph({ store, batching: { pauseRatio: 0 } }, {
      scope: readScope(CG), layer: MemoryLayer.SharedWorkingMemory,
    })).outcome).toBe('done');
    expect(await raw.countQuads(readGraph)).toBe(20);
    expect(store.runtime.mirror.get(readGraph)?.state).toBe('ready');
  });

  it.each(['snapshot', 'legacy insert'] as const)('wakes once after public %s writes followed by a failed round', async path => {
    const { store, requestReadGraphBuild, syncPublic } = executor();
    vi.mocked(publicSync.runSharedMemorySync).mockImplementationOnce(async options => {
      const quads = [{ subject: 'urn:public:s', predicate: 'urn:snapshot:p', object: '"written"', graph: SNAPSHOT_GRAPH }];
      if (path === 'snapshot') await options.snapshotMaterializer!.replaceGraph(SNAPSHOT_GRAPH, quads);
      else await options.storeInsert(quads);
      throw new Error('public round failed after writing');
    });
    await expect(syncPublic()).rejects.toThrow('public round failed after writing');
    expect(await store.countQuads(SNAPSHOT_GRAPH)).toBe(1);
    expect(requestReadGraphBuild).toHaveBeenCalledOnce();
  });

  it.each(['insert', 'deleteByPattern', 'deleteBySubjectPrefix'] as const)('observes a private %s mutation even when recovery reports no replacement graphs', async method => {
    const { store, requestReadGraphBuild, recover } = executor();
    const quad = { subject: 'urn:cleanup:s', predicate: 'urn:snapshot:p', object: '"held"', graph: SNAPSHOT_GRAPH };
    if (method !== 'insert') await store.insert([quad]);
    vi.mocked(recovery.recoverContextGraphSwm).mockImplementationOnce(async options => {
      if (method === 'insert') await options.store.insert([quad]);
      else if (method === 'deleteByPattern') await options.store.deleteByPattern({ graph: SNAPSHOT_GRAPH, subject: quad.subject });
      else await options.store.deleteBySubjectPrefix(SNAPSHOT_GRAPH, 'urn:cleanup:');
      return round(0);
    });
    retries(1); await recover();
    expect(await store.countQuads(SNAPSHOT_GRAPH)).toBe(method === 'insert' ? 1 : 0);
    expect(requestReadGraphBuild).toHaveBeenCalledOnce();
  });

  it('does not wake for an empty private insert', async () => {
    const { requestReadGraphBuild, recover } = executor();
    vi.mocked(recovery.recoverContextGraphSwm).mockImplementationOnce(async options => {
      await options.store.insert([]); return round(0);
    });
    retries(1); await recover();
    expect(requestReadGraphBuild).not.toHaveBeenCalled();
  });

  it('lets the layered storage scope drain a write started before the round throws', async () => {
    const raw = new OxigraphStore();
    const store = new ReadGraphStore(raw, readGraphBackendRuntime(undefined), 'oxigraph');
    const { requestReadGraphBuild, recover } = executor(store);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const sending = new Promise<void>(resolve => { started = resolve; });
    const insert = raw.insert.bind(raw);
    vi.spyOn(raw, 'insert').mockImplementation(async (...args) => {
      started(); await gate; await insert(...args); throw new Error('committed but response failed');
    });
    let write: Promise<unknown> | undefined;
    vi.mocked(recovery.recoverContextGraphSwm).mockImplementationOnce(async options => {
      write = Promise.allSettled([options.store.insert([{
        subject: 'urn:pending:s', predicate: 'urn:p', object: '"written"', graph: SNAPSHOT_GRAPH,
      }])]);
      await sending;
      throw new Error('round failed with a pending write');
    });
    retries(1);
    const result = Promise.allSettled([recover()]);
    try {
      await sending;
      expect(requestReadGraphBuild).not.toHaveBeenCalled();
      release();
      expect(await result).toMatchObject([{ status: 'rejected', reason: new Error('round failed with a pending write') }]);
      expect(await raw.countQuads(SNAPSHOT_GRAPH)).toBe(1);
      expect(requestReadGraphBuild).toHaveBeenCalledOnce();
    } finally { release(); await result; await write; }
  });

  it('is not asked for when the recovery failed before writing', async () => {
    const { requestReadGraphBuild, recover } = executor();
    retries(0, new Error('peer went away'));
    await expect(recover()).rejects.toThrow('peer went away');
    expect(requestReadGraphBuild).not.toHaveBeenCalled();
  });
});
