import { fullHistoryCursorPolicy, liveTailCursorPolicy } from '../src/chain-event-cursor-policy.js';
import type { ChainEventCursorPolicy } from '../src/chain-event-cursor-state.js';
import { describe, expect, it } from 'vitest';
import type { EventScanHorizonLease } from '@origintrail-official/dkg-chain';
import { ChainEventPoller } from '../src/chain-event-poller.js';
import type { ChainEventPollerLane, LaneCursorPersistence } from '../src/chain-event-poller.js';
import { ChainEventLaneRunner } from '../src/chain-event-lane-runner.js';
import type {
  ChainEventPollerLaneSpec,
} from '../src/chain-event-lane-runner.js';
import { makeChain, makeHandler } from './helpers/chain-event-lane-fixture.js';

/**
 * A lane may only move its cursor up to a head it has actually read.
 *
 * When every head read failed, the runner used to scan the next maxRange
 * blocks blind. A provider that answers a future range with [] then let it
 * save a cursor past the chain, and from there every poll read as "no work".
 */

function laneStore(initial: Partial<Record<ChainEventPollerLane, number>>) {
  const saved: Array<{ lane: ChainEventPollerLane; block: number }> = [];
  const persistence: LaneCursorPersistence = {
    loadLane: async (lane) => initial[lane],
    saveLane: async (lane, block) => { saved.push({ lane, block }); },
  };
  return { persistence, saved };
}

function recordingLog() {
  const warnings: string[] = [];
  const log = {
    info() {},
    warn(_ctx: unknown, message: string) { warnings.push(message); },
    error() {},
  };
  return { warnings, log: log as any };
}

function lane(
  name: ChainEventPollerLane,
  cursorPolicy: ChainEventCursorPolicy,
  eventTypes: readonly string[] = ['ContextGraphCreated'],
): ChainEventPollerLaneSpec {
  return {
    name,
    enabled: () => true,
    eventTypes: () => eventTypes,
    cursorPolicy: () => cursorPolicy,
    cadenceMs: 20,
    dispatch: async () => { /* sink */ },
  };
}

const scanLease = (throughBlockNumber: number): EventScanHorizonLease => ({
  throughBlockNumber,
  holds: async () => true,
});

const ranges = (filters: ReadonlyArray<{ fromBlock?: number; toBlock?: number }>) =>
  filters.map((f) => [f.fromBlock, f.toBlock]);

describe('chain event lane head bound', () => {
  it('neither scans, advances nor saves a lane while every head read fails', async () => {
    let headUp = false;
    let now = 0;
    const { adapter, filters } = makeChain({
      head: () => {
        if (!headUp) throw new Error('head read failed on every endpoint');
        return 5_000;
      },
    });
    const store = laneStore({ contextGraphDiscovery: 4_000 });
    const { log, warnings } = recordingLog();
    const runner = new ChainEventLaneRunner({
      chain: adapter,
      lanes: [lane('contextGraphDiscovery', liveTailCursorPolicy({ legacyAggregateCursor: true }))],
      maxRange: 9_000,
      clock: () => now,
      log,
      cursorPersistence: store.persistence,
    });

    await runner.poll();
    // Before the fix this read [4_001, 13_000] blind and, answered with [],
    // saved 13_000.
    expect(filters).toEqual([]);
    expect(store.saved).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining('chain head unknown')]);

    // It backs off like any failed lane instead of retrying on its cadence.
    now = 20;
    await runner.poll();
    expect(filters).toEqual([]);

    headUp = true;
    now = 60_000;
    await runner.poll();
    expect(ranges(filters)).toEqual([[4_001, 5_000]]);
    expect(store.saved).toEqual([{ lane: 'contextGraphDiscovery', block: 5_000 }]);
  });

  it('keeps the bounded page scan on an adapter with no head read at all', async () => {
    // The in-memory mock chain has no getBlockNumber; agent suites rely on its
    // first page scan to discover graphs created before the agent started.
    const { adapter, filters } = makeChain({ head: 0 });
    delete (adapter as { getBlockNumber?: unknown }).getBlockNumber;
    const runner = new ChainEventLaneRunner({
      chain: adapter,
      lanes: [lane('contextGraphDiscovery', liveTailCursorPolicy({ legacyAggregateCursor: true }))],
      maxRange: 9_000,
      clock: () => 0,
      log: recordingLog().log,
    });

    await runner.poll();

    expect(ranges(filters)).toEqual([[1, 9_000]]);
  });

  it.each([
    {
      kind: 'live-tail' as const,
      name: 'contextGraphDiscovery' as const,
      strategy: liveTailCursorPolicy({ legacyAggregateCursor: true, liveSeedLookbackBlocks: 300 }),
      resetTo: 49_700,
      firstScans: [[49_701, 50_000]],
    },
    {
      kind: 'full-history' as const,
      name: 'allocatorReconcile' as const,
      strategy: fullHistoryCursorPolicy({ legacyAggregateCursor: false }),
      resetTo: 50_000,
      firstScans: [],
    },
  ])('resets a saved $kind cursor above head, saves it, and then advances normally', async ({
    name,
    strategy,
    resetTo,
    firstScans,
  }) => {
    let head = 50_000;
    let now = 0;
    const { adapter, filters } = makeChain({ head: () => head });
    const store = laneStore({ [name]: 95_000 });
    const { log, warnings } = recordingLog();
    const runner = new ChainEventLaneRunner({
      chain: adapter,
      lanes: [lane(name, strategy)],
      maxRange: 9_000,
      clock: () => now,
      log,
      cursorPersistence: store.persistence,
    });

    await runner.poll();
    expect(warnings).toEqual([
      `Poll lane ${name} cursor 95000 is past chain head 50000; reset to ${resetTo}`,
    ]);
    expect(ranges(filters)).toEqual(firstScans);
    expect(store.saved).toEqual([{ lane: name, block: 50_000 }]);

    head = 50_100;
    now = 20;
    await runner.poll();
    expect(ranges(filters)).toEqual([...firstScans, [50_001, 50_100]]);
    expect(store.saved).toEqual([
      { lane: name, block: 50_000 },
      { lane: name, block: 50_100 },
    ]);
    expect(warnings).toHaveLength(1);
  });

  it('persists a reset independently of discovery success when a matching event precedes a failed tail', async () => {
    let now = 0;
    let failScan = true;
    const { adapter } = makeChain({ head: 50_000 });
    let delivered = 0;
    const filters: number[] = [];
    adapter.listenForEvents = async function* (filter) {
      filters.push(filter.fromBlock!);
      yield { type: 'ContextGraphCreated', data: { contextGraphId: '14', accessPolicy: 0 }, blockNumber: 49_998 };
      if (failScan) throw new Error('rpc down');
    };
    const store = laneStore({ contextGraphDiscovery: 95_000 });
    const runner = new ChainEventLaneRunner({
      chain: adapter,
      lanes: [{
        name: 'contextGraphDiscovery', enabled: () => true, eventTypes: () => ['ContextGraphCreated'],
        cursorPolicy: () => liveTailCursorPolicy({ legacyAggregateCursor: true }), cadenceMs: 20,
        dispatch: async event => { expect(event.data.contextGraphId).toBe('14'); delivered++; },
      }],
      maxRange: 9_000, clock: () => now, log: recordingLog().log, cursorPersistence: store.persistence,
    });
    const initial = await runner.poll();
    expect(delivered).toBe(1);
    expect(initial.has('contextGraphDiscovery')).toBe(false);
    expect(store.saved).toEqual([{ lane: 'contextGraphDiscovery', block: 49_500 }]);
    failScan = false;
    now = 60_000;
    expect((await runner.poll()).has('contextGraphDiscovery')).toBe(true);
    expect(initial.has('contextGraphDiscovery')).toBe(false);
    expect(filters).toEqual([49_501, 49_501]);
    expect(store.saved).toEqual([
      { lane: 'contextGraphDiscovery', block: 49_500 },
      { lane: 'contextGraphDiscovery', block: 50_000 },
    ]);
  });

  it.each(['NameClaimed', 'ContextGraphCreated'] as const)('dispatches %s but attests only creation', async type => {
    const data = { contextGraphId: '14', accessPolicy: 0, nameHash: '0x' + 'AB'.repeat(32) };
    const { adapter } = makeChain({ head: 50_000, events: [{ type, blockNumber: 49_998, data }] });
    const seen: string[] = [];
    const poller = new ChainEventPoller({
      chain: adapter, publishHandler: makeHandler(), intervalMs: 60_000,
      cursorPersistence: laneStore({ contextGraphDiscovery: 49_900 }).persistence,
      onContextGraphCreated: async ({ contextGraphId, nameHash, signal }) => {
        seen.push(contextGraphId);
        poller.recordAdmittedContextGraph({ onChainId: contextGraphId, nameHash: nameHash ?? null, accessPolicy: 0 }, signal);
      },
    });
    try {
      await poller.start();
      expect(await poller.initialContextGraphDiscovery()).toEqual({
        completed: true, observations: type === 'NameClaimed' ? [] : [
          { onChainId: '14', accessPolicy: 0, nameHash: data.nameHash.toLowerCase() },
        ],
      });
      expect(seen).toEqual(['14']);
    } finally { await poller.stop(); }
  });

  it('keeps a retired creation out when a same-name duplicate arrives in the same scan', async () => {
    const data = { contextGraphId: '14', accessPolicy: 0, nameHash: '0x' + 'ab'.repeat(32) };
    const { adapter } = makeChain({ head: 50_000, events: [49_997, 49_998].map(blockNumber =>
      ({ type: 'ContextGraphCreated' as const, blockNumber, data })) });
    let deliveries = 0;
    const poller = new ChainEventPoller({
      chain: adapter, publishHandler: makeHandler(), intervalMs: 60_000,
      cursorPersistence: laneStore({ contextGraphDiscovery: 49_900 }).persistence,
      onContextGraphCreated: async ({ contextGraphId, signal }) => {
        poller.recordAdmittedContextGraph({ onChainId: contextGraphId, nameHash: data.nameHash, accessPolicy: 0 }, signal);
        if (++deliveries === 1) poller.retireInitialContextGraph(contextGraphId);
      },
    });
    try {
      await poller.start();
      expect(await poller.initialContextGraphDiscovery()).toEqual({ completed: true, observations: [] });
      expect(deliveries).toBe(2);
    } finally { await poller.stop(); }
  });

  it('cannot resume a cancelled poll on the next generation after recovery initialization', async () => {
    const { adapter, filters } = makeChain({ head: 50_000, events: [] });
    const store = laneStore({ contextGraphDiscovery: 49_900 });
    const handler = makeHandler();
    let unblock!: () => void;
    const pending = new Promise<void>(resolve => { unblock = resolve; });
    let initializations = 0;
    handler.initializePendingConfirmationRecovery = async () => {
      // The poll begins after start's separate initialization.
      if (++initializations === 2) await pending;
    };
    const poller = new ChainEventPoller({
      chain: adapter, publishHandler: handler, intervalMs: 60_000,
      cursorPersistence: store.persistence, onContextGraphCreated: async () => {},
    });
    try {
      await poller.start();
      const cancelled = poller.initialContextGraphDiscovery();
      const stopping = poller.stop();
      const restarting = poller.start();
      unblock();
      await Promise.all([stopping, restarting]);
      expect(await cancelled).toEqual({ completed: false });
      expect(await poller.initialContextGraphDiscovery()).toEqual({ completed: true, observations: [] });
      expect(filters.filter(f => f.eventTypes?.includes('ContextGraphCreated'))).toHaveLength(1);
      expect(store.saved.filter(x => x.lane === 'contextGraphDiscovery')).toEqual([{ lane: 'contextGraphDiscovery', block: 50_000 }]);
    } finally { unblock(); await poller.stop(); }
  });

  it.each(['complete', 'fail', 'stop'])('keeps startup discovery pending during initialization until %s', async outcome => {
    const { adapter } = makeChain({ head: () => 50_000, events: [] });
    const store = laneStore({ contextGraphDiscovery: 49_900 });
    const handler = makeHandler();
    function gate() {
      let resolve!: () => void;
      const promise = new Promise<void>(done => { resolve = done; });
      return { promise, resolve };
    }
    const entered = gate();
    const resume = gate();
    if (outcome === 'fail') {
      handler.initializePendingConfirmationRecovery = async () => {
        entered.resolve();
        await resume.promise;
        throw new Error('init failed');
      };
    } else {
      const read = store.persistence.loadLane;
      store.persistence.loadLane = async (...args) => {
        entered.resolve();
        await resume.promise;
        return read(...args);
      };
    }
    const poller = new ChainEventPoller({
      chain: adapter, publishHandler: handler, intervalMs: 60_000, cursorPersistence: store.persistence,
      onContextGraphCreated: async () => {},
    });
    const starting = poller.start();
    try {
      await entered.promise;
      const waiting = poller.initialContextGraphDiscovery();
      expect(await Promise.race([waiting, new Promise(resolve => setImmediate(() => resolve('pending')))])).toBe('pending');
      if (outcome === 'stop') {
        await poller.stop();
        expect(await waiting).toEqual({ completed: false });
      }
      resume.resolve();
      if (outcome === 'fail') await expect(starting).rejects.toThrow('init failed');
      else await starting;
      expect((await waiting).completed).toBe(outcome === 'complete');
    } finally { resume.resolve(); await poller.stop(); }
  });

  it('keeps a callback failure after an admitted event out of startup evidence even after a later poll', async () => {
    const events = ['14', '15'].map(contextGraphId => ({
      type: 'ContextGraphCreated' as const, blockNumber: 49_998, data: { contextGraphId, accessPolicy: 0 },
    }));
    let head = 50_000;
    const { adapter, filters } = makeChain({ head: () => head, events });
    const seen: string[] = [];
    const store = laneStore({ contextGraphDiscovery: 49_900 });
    let now = 0;
    const poller = new ChainEventPoller({
      chain: adapter, publishHandler: makeHandler(), intervalMs: 60_000, clock: () => now,
      cursorPersistence: store.persistence,
      onContextGraphCreated: async ({ contextGraphId, signal }) => {
        seen.push(contextGraphId);
        if (contextGraphId === '15') throw new Error('callback failed');
        poller.recordAdmittedContextGraph({ onChainId: contextGraphId, nameHash: null, accessPolicy: 0 }, signal);
      },
    });
    try {
      await poller.start();
      expect(await poller.initialContextGraphDiscovery()).toEqual({ completed: false });
      expect(seen).toEqual(['14', '15']);
      expect(store.saved).toContainEqual({ lane: 'contextGraphDiscovery', block: 50_000 });
      now = 120_000;
      head = 50_001;
      events.push({ type: 'ContextGraphCreated', blockNumber: head, data: { contextGraphId: '16', accessPolicy: 0 } });
      await (poller as unknown as { poll(): Promise<unknown> }).poll();
      expect(ranges(filters)).toContainEqual([50_001, 50_001]);
      expect(seen).toEqual(['14', '15', '16']);
      expect(store.saved).toContainEqual({ lane: 'contextGraphDiscovery', block: head });
      expect(await poller.initialContextGraphDiscovery()).toEqual({ completed: false });
    } finally { await poller.stop(); }
  });

  it('resets a legacy aggregate cursor above head for the poller lanes that share it', async () => {
    const cursor = {
      saved: [] as number[],
      async load() { return 95_000; },
      async save(n: number) { this.saved.push(n); },
    };
    const { adapter, filters } = makeChain({ head: 50_000 });
    const poller = new ChainEventPoller({
      chain: adapter,
      publishHandler: makeHandler(),
      intervalMs: 20,
      clock: () => 0,
      cursorPersistence: cursor,
      onContextGraphCreated: async () => { /* sink */ },
      onKARegisteredToContextGraph: async () => { /* sink */ },
    });

    await (poller as unknown as { poll(): Promise<void> }).poll();

    expect(filters.map((f) => [f.eventTypes, f.fromBlock, f.toBlock])).toEqual([
      [['NameClaimed', 'ContextGraphCreated'], 49_501, 50_000],
      [['KnowledgeAssetRegisteredToContextGraph'], 49_501, 50_000],
    ]);
    expect(cursor.saved).toEqual([50_000]);
  });

  it('resets a cursor above a lease horizon against the live head that proves it past the chain', async () => {
    const { adapter, filters } = makeChain({
      head: 50_000,
      eventScanLease: () => scanLease(49_990),
    });
    const store = laneStore({ vmReconcile: 95_000 });
    const { log, warnings } = recordingLog();
    const runner = new ChainEventLaneRunner({
      chain: adapter,
      lanes: [lane(
        'vmReconcile',
        liveTailCursorPolicy({ legacyAggregateCursor: true }),
        ['KnowledgeAssetRegisteredToContextGraph'],
      )],
      maxRange: 9_000,
      clock: () => 0,
      log,
      cursorPersistence: store.persistence,
    });

    await runner.poll();

    expect(warnings).toEqual([
      'Poll lane vmReconcile cursor 95000 is past chain head 50000; reset to 49500',
    ]);
    expect(ranges(filters)).toEqual([[49_501, 50_000]]);
    expect(store.saved).toEqual([{ lane: 'vmReconcile', block: 50_000 }]);
  });

  it('leaves a cursor above a lagging lease horizon alone while the live head is past it', async () => {
    let liveHeadCalls = 0;
    const { adapter, filters } = makeChain({
      head: 50_010,
      eventScanLease: () => scanLease(49_990),
      onHead: () => { liveHeadCalls += 1; },
    });
    const store = laneStore({ vmReconcile: 50_000 });
    const { log, warnings } = recordingLog();
    const runner = new ChainEventLaneRunner({
      chain: adapter,
      lanes: [lane(
        'vmReconcile',
        liveTailCursorPolicy({ legacyAggregateCursor: true }),
        ['KnowledgeAssetRegisteredToContextGraph'],
      )],
      maxRange: 9_000,
      clock: () => 0,
      log,
      cursorPersistence: store.persistence,
    });

    await runner.poll();

    // The lane scanned past the horizon on the live head earlier; it waits for
    // the horizon to catch up, as before.
    expect(liveHeadCalls).toBe(1);
    expect(warnings).toEqual([]);
    expect(filters).toEqual([]);
    expect(store.saved).toEqual([]);
  });

  it('still bounds each scan by a known head', async () => {
    const { adapter, filters } = makeChain({ head: 50_000 });
    const store = laneStore({ contextGraphDiscovery: 1_000, vmReconcile: 49_900 });
    const runner = new ChainEventLaneRunner({
      chain: adapter,
      lanes: [
        lane('contextGraphDiscovery', liveTailCursorPolicy({ legacyAggregateCursor: true })),
        lane(
          'vmReconcile',
          liveTailCursorPolicy({ legacyAggregateCursor: true }),
          ['KnowledgeAssetRegisteredToContextGraph'],
        ),
      ],
      maxRange: 9_000,
      clock: () => 0,
      log: recordingLog().log,
      cursorPersistence: store.persistence,
    });

    await runner.poll();

    expect(ranges(filters)).toEqual([[1_001, 10_000], [49_901, 50_000]]);
    expect(store.saved).toEqual([
      { lane: 'contextGraphDiscovery', block: 10_000 },
      { lane: 'vmReconcile', block: 50_000 },
    ]);
  });
});
