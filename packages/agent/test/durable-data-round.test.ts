import { ContextGraphResolveMethods } from '../src/dkg-agent-cg-resolve.js';
import { registerTestSyncHandler, TEST_SYNC_PROTOCOL } from './_helpers/sync-responder.js';
import { parseAndFilterNQuads } from '../src/sync-verify-worker-impl.js';
import { runDurableSync, type DurableSyncContext } from '../src/sync/requester/durable-sync.js';
import { uniformDurableSyncBudget } from './durable-sync-test-helpers.js';
import { describe, expect, it, vi } from 'vitest';
import type { OperationContext } from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';
import { SYNC_REQUEST_PAGE_SIZE } from '../src/dkg-agent-constants.js';
import { MemorySyncCheckpointStore, getSyncCheckpointKey } from '../src/sync/checkpoint/state.js';
import type { GraphScopedDurableManifestPlan } from '../src/sync/durable-integrity.js';
import {
  createDurableDataRoundBoundary,

  DEFAULT_DURABLE_DATA_ROUND_BUDGET,
  manifestGraphsAfter,
} from '../src/sync/requester/durable-data-round.js';
import { planBoundedGraphScopedDurableBatch } from '../src/sync/durable-integrity.js';
import { estimateQuadHeapBytes } from '../src/sync/memory-telemetry.js';
import { DKGNode, ProtocolRouter } from '@origintrail-official/dkg-core';
import { multiaddr } from '@multiformats/multiaddr';
import { encodeSyncRefusal, formatSyncNotServable } from '../src/sync/not-servable.js';
import { OxigraphStore, StoreOperationTimeoutError } from '@origintrail-official/dkg-storage';
import { createSyncResponderCooling, SyncCoolingFailure } from '../src/sync/responder/serve-cooling.js';
import { SyncPeerGraphHeldError, trackSyncWalk, SyncPeerGraphHolds } from '../src/sync/requester/peer-graph-holds.js';
import { fetchSyncPages, type SyncPageProgress } from '../src/sync/requester/page-fetch.js';

const CG_ID = 'durable-round-cg';
const PEER = '12D3KooWDurableRoundPeer';
const DIGEST = `sha256:${'ab'.repeat(32)}` as const;
const PREFIX = `sha256:${'cd'.repeat(32)}` as const;

function graphOf(index: number): string {
  return `did:dkg:context-graph:${CG_ID}/assertion/${String(index).padStart(6, '0')}`;
}

/** A rootless manifest of `graphCount` graphs with `rowsPerGraph` public rows each. */
function syntheticManifest(graphCount: number, rowsPerGraph: number): GraphScopedDurableManifestPlan {
  return manifestOfSizes(Array.from({ length: graphCount }, () => rowsPerGraph));
}

/** A rootless manifest whose graphs have the given public row counts, in order. */
function manifestOfSizes(rowCounts: readonly number[]): GraphScopedDurableManifestPlan {
  return {
    contextGraphId: CG_ID,
    manifestDigest: DIGEST,
    descriptors: rowCounts.map((publicTripleCount, index) => ({
      assertionGraph: graphOf(index),
      publicTripleCount,
    })),
    manifestRowCount: rowCounts.reduce((total, count) => total + count, 0),
  } as unknown as GraphScopedDurableManifestPlan;
}

/** `count` retained rows of graph `index`, each with a literal of `literalLength` characters. */
function rowsOf(index: number, count: number, literalLength = 1): Quad[] {
  return Array.from({ length: count }, (_, row) => ({
    subject: `urn:durable-round:${index}:${row}`,
    predicate: 'urn:durable-round:value',
    object: `"${'v'.repeat(literalLength)}"`,
    graph: graphOf(index),
  }));
}

/**
 * Feed one round's pages to its boundary. Each page retains `quads` and moves
 * the responder's raw offset past them and past `filtered` rows it dropped.
 */
function roundOf(boundary: ReturnType<typeof createDurableDataRoundBoundary>, resumedFromOffset = 0) {
  let nextOffset = resumedFromOffset;
  let acceptedQuads = 0;
  let acceptedHeapBytesEstimate = 0;
  return (quads: Quad[], filtered = 0): boolean => {
    nextOffset += quads.length + filtered;
    acceptedQuads += quads.length;
    acceptedHeapBytesEstimate += quads.reduce((total, quad) => total + estimateQuadHeapBytes(quad), 0);
    return boundary({ resumedFromOffset, nextOffset, acceptedQuads, acceptedHeapBytesEstimate, pageQuads: quads });
  };
}

const ROW_BUDGET = { softRows: 10, softHeapBytes: 1e12, maxRows: 30, maxHeapBytes: 1e12 };
const HEAP_BUDGET = { softRows: 1e12, softHeapBytes: 1_000, maxRows: 1e12, maxHeapBytes: 3_000 };

/**
 * A responder for one rootless snapshot: DATA row `i` belongs to the manifest
 * graph whose range holds it, served in pages of the requested size. Rows are
 * built only when a page is asked for, so a test of a multi-million-row graph
 * costs only the pages the requester fetches.
 */
function syntheticResponder(manifest: GraphScopedDurableManifestPlan) {
  const requests: Array<{ offset: number; limit: number }> = [];
  const encoder = new TextEncoder();
  const graphEnds: number[] = [];
  for (const descriptor of manifest.descriptors) {
    graphEnds.push((graphEnds.at(-1) ?? 0) + descriptor.publicTripleCount);
  }
  let graphIndex = 0;
  const graphOfRow = (row: number): string => {
    while (graphEnds[graphIndex]! <= row) graphIndex += 1;
    while (graphIndex > 0 && graphEnds[graphIndex - 1]! > row) graphIndex -= 1;
    return manifest.descriptors[graphIndex]!.assertionGraph;
  };
  return {
    requests,
    buildSyncRequest: async (_cg: string, offset: number, limit: number) => (
      encoder.encode(JSON.stringify({ offset, limit }))
    ),
    send: async (_peer: string, _protocol: string, data: Uint8Array) => {
      const { offset, limit } = JSON.parse(new TextDecoder().decode(data)) as { offset: number; limit: number };
      requests.push({ offset, limit });
      const end = Math.min(manifest.manifestRowCount, offset + limit);
      const lines: string[] = [];
      for (let row = offset; row < end; row += 1) {
        lines.push(`${row}\t${graphOfRow(row)}`);
      }
      return encoder.encode(lines.join('\n'));
    },
    parseAndFilter: async (text: string) => {
      const quads: Quad[] = text.split('\n').map((line) => {
        const [row, graph] = line.split('\t');
        return {
          subject: `urn:durable-round:subject:${row}`,
          predicate: 'urn:durable-round:value',
          object: `"synthetic literal value of row ${row}"`,
          graph: graph!,
        };
      });
      return { quads, totalQuads: quads.length };
    },
  };
}

function dataFetchParams(
  responder: ReturnType<typeof syntheticResponder>,
  overrides: Partial<Parameters<typeof fetchSyncPages>[0]> = {},
): Parameters<typeof fetchSyncPages>[0] {
  return {
    ctx: { kind: 'system', id: 'durable-round-test', startedAt: Date.now() } as unknown as OperationContext,
    remotePeerId: `${PEER}-default`,
    contextGraphId: CG_ID,
    includeSharedMemory: false,
    phase: 'data',
    graphUri: `did:dkg:context-graph:${CG_ID}`,
    deadline: Date.now() + 60_000,
    syncPageTimeoutMs: 5_000,
    syncRouterAttempts: 1,
    syncPageRetryAttempts: 1,
    syncPageSize: SYNC_REQUEST_PAGE_SIZE,
    syncDeniedResponse: '#DENIED',
    debugSyncProgress: false,
    protocolSync: '/dkg/test/sync',
    checkpointStore: new MemorySyncCheckpointStore(),
    buildSyncRequest: responder.buildSyncRequest,
    parseAndFilter: responder.parseAndFilter,
    send: responder.send,
    logWarn: () => {},
    logInfo: () => {},
    logDebug: () => {},
    ...overrides,
  };
}

function settleDelta(
  params: Parameters<typeof fetchSyncPages>[0],
  graphs = [CG_ID],
  visited: string[] = [],
  stored: Quad[] = [],
) {
  const checkpoints = params.checkpointStore;
  const context: DurableSyncContext = {
    ctx: params.ctx, remotePeerId: params.remotePeerId, contextGraphIds: graphs,
    stopOnBackoffWorthyFailure: true, sinceBatchIdFor: () => '5',
    durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 120_000),
    fetchSyncPages: async ({ phase, contextGraphId, sinceBatchId }) => {
      if (phase === 'data') {
        visited.push(contextGraphId);
        if (contextGraphId === CG_ID) {
          expect(sinceBatchId).toBe('5');
          return fetchSyncPages(params);
        }
      }
      return {
        quads: [], bytesReceived: 0, resumedFromOffset: 0, nextOffset: 0,
        checkpointKey: contextGraphId + phase, completed: true, timedOut: false,
      };
    },
    processDurableBatchInWorker: async data => ({
      verifiedData: data, verifiedMeta: [], consumedUnpersistedMetaTriples: 0,
      totalFetchedDataQuads: data.length, totalFetchedMetaQuads: 0,
      rejectedKcs: 0, emptyResponses: 0, metaOnlyResponses: 0, verifiedPrivateOnlyResponses: 0, dataRejectedMissingMeta: 0,
    }),
    storeInsert: async ({ quads }) => { stored.push(...quads); },
    deleteCheckpoint: key => checkpoints.delete(key),
    setCheckpoint: (key, checkpoint) => checkpoints.set(key, checkpoint.offset, Date.now(), checkpoint.responderSessionOffset),
    logDebug: () => {}, logInfo: () => {}, logWarn: () => {},
  };
  return runDurableSync(context);
}

describe('full-graph durable data round boundary', () => {
  it('keeps reading until the round holds a graph it can checkpoint, then stops at a soft limit', () => {
    const page = roundOf(createDurableDataRoundBoundary({ manifest: syntheticManifest(10, 4), budget: ROW_BUDGET }));
    expect(page(rowsOf(0, 3))).toBe(false);
    expect(page(rowsOf(0, 1))).toBe(false);
    // Ten rows: the soft limit, with two whole graphs.
    expect(page([...rowsOf(1, 4), ...rowsOf(2, 2)])).toBe(true);
  });

  it('never stops at the end of the only whole graph, which an incomplete round replays', () => {
    const budget = { ...ROW_BUDGET, softRows: 4 };
    const page = roundOf(createDurableDataRoundBoundary({ manifest: syntheticManifest(3, 4), budget }));
    expect(page(rowsOf(0, 4))).toBe(false);
    expect(page(rowsOf(1, 1))).toBe(true);
  });

  it('keeps the raw checkpoint exact without copying a whole phase of offsets', () => {
    const rows = [...rowsOf(0, 2), ...rowsOf(1, 1)];
    const plan = (end: number, offsets?: number[]) =>
      planBoundedGraphScopedDurableBatch(rows, manifestOfSizes([2, 2]), 0, end, false, 7, offsets);
    expect(plan(10)).toMatchObject({ safeNextOffset: 2, safeRawNextOffset: 9 });
    expect(plan(14, [8, 10, 13])).toMatchObject({ safeNextOffset: 2, safeRawNextOffset: 11 });
    expect(plan(14)).toBeNull();
    const sparse = [8, 10, 13];
    delete sparse[1];
    for (const invalid of [sparse, [8, 8, 13], [8, 10, 14], [6, 10, 13]]) expect(plan(14, invalid)).toBeNull();
  });

  it('counts the rows a round retains, not the raw responder offset, when rows are filtered', () => {
    const onHardLimit = vi.fn();
    const page = roundOf(createDurableDataRoundBoundary({
      manifest: manifestOfSizes([300, 10]), budget: ROW_BUDGET, onHardLimit,
    }));
    // 30 filtered rows and 280 rows of the first graph: the raw offset (310) is past
    // that graph's end, but the graph is not whole yet.
    expect(page(rowsOf(0, 280), 30)).toBe(false);
    expect(page(rowsOf(0, 20))).toBe(true);
    expect(onHardLimit).not.toHaveBeenCalled();
  });

  it('reads a first graph larger than the hard limits whole, and stops just past it', () => {
    const onHardLimit = vi.fn();
    const page = roundOf(createDurableDataRoundBoundary({
      manifest: manifestOfSizes([100, 4, 4]), budget: ROW_BUDGET, onHardLimit,
    }));
    // Inside its first graph a round reads on past every limit: that graph is its allowance.
    expect(page(rowsOf(0, 50))).toBe(false);
    expect(page(rowsOf(0, 50))).toBe(false);
    expect(page(rowsOf(1, 1))).toBe(true);
    // A resumed round starts at a verified graph boundary: its first graph is the one starting there.
    const resumed = roundOf(createDurableDataRoundBoundary({
      manifest: manifestOfSizes([4, 100, 4]), budget: ROW_BUDGET, onHardLimit,
    }), 4);
    expect(resumed(rowsOf(1, 60))).toBe(false);
    expect(resumed(rowsOf(1, 40))).toBe(false);
    expect(resumed(rowsOf(2, 1))).toBe(true);
    // The same holds for the heap estimate of a few very large rows.
    const heavy = roundOf(createDurableDataRoundBoundary({
      manifest: manifestOfSizes([3, 1, 1]), budget: HEAP_BUDGET, onHardLimit,
    }));
    expect(heavy(rowsOf(0, 2, 20_000))).toBe(false);
    expect(heavy(rowsOf(0, 1, 20_000))).toBe(false);
    expect(heavy(rowsOf(1, 1))).toBe(true);
    expect(onHardLimit).not.toHaveBeenCalled();
  });

  it('keeps the soft deadline of a recovery slice', () => {
    let now = 1_000;
    const boundary = () => createDurableDataRoundBoundary({
      manifest: syntheticManifest(10, 4), budget: ROW_BUDGET, settlementSliceDeadline: 2_000, now: () => now,
    });
    const page = roundOf(boundary());
    expect(page([...rowsOf(0, 4), ...rowsOf(1, 1)])).toBe(false);
    now = 2_000;
    expect(page(rowsOf(1, 1))).toBe(true);
    // A round with no whole graph reads on past the deadline.
    expect(roundOf(boundary())(rowsOf(0, 3))).toBe(false);
  });

  it('ends a round at the hard limit for rows outside its first graph\'s allowance', () => {
    const onHardLimit = vi.fn();
    const boundary = () => createDurableDataRoundBoundary({ manifest: manifestOfSizes([100, 50, 50]), budget: ROW_BUDGET, onHardLimit });
    // More rows of the first graph than it declares.
    expect(roundOf(boundary())(rowsOf(0, 101))).toBe(true);
    // Rows of later graphs while the first is still incomplete: graphs come in manifest
    // order, so the responder lacks the rest of the first graph.
    const gap = roundOf(boundary());
    expect(gap([...rowsOf(0, 5), ...rowsOf(1, 29)])).toBe(false);
    expect(gap(rowsOf(1, 1))).toBe(true);
    // Read to the end of the phase, such a round would still keep nothing.
    const wholePhase = [...rowsOf(0, 5), ...rowsOf(1, 50), ...rowsOf(2, 50)];
    expect(planBoundedGraphScopedDurableBatch(
      wholePhase, manifestOfSizes([100, 50, 50]), 0, wholePhase.length, true,
    )?.completedGraphCount ?? 0).toBe(0);
    // Rows past the manifest's end.
    const pastEnd = roundOf(boundary(), 200);
    expect(pastEnd(rowsOf(7, 29))).toBe(false);
    expect(pastEnd(rowsOf(7, 1))).toBe(true);
    const heavyPastEnd = roundOf(createDurableDataRoundBoundary({
      manifest: manifestOfSizes([4]), budget: HEAP_BUDGET, onHardLimit,
    }), 4);
    expect(heavyPastEnd(rowsOf(7, 1, 3_000))).toBe(true);
    expect(onHardLimit).toHaveBeenCalledTimes(4);
  });

  it('reads on to the end of the phase once every remaining graph is whole, past filtered rows too', () => {
    const budget = { ...ROW_BUDGET, softRows: 4 };
    // A filtered row before a round's only remaining graph moves the raw offset one past its end.
    expect(roundOf(createDurableDataRoundBoundary({ manifest: manifestOfSizes([100]), budget }))(rowsOf(0, 100), 1))
      .toBe(false);
    // Both remaining graphs whole, with a filtered row between them.
    const both = roundOf(createDurableDataRoundBoundary({ manifest: manifestOfSizes([4, 8]), budget }));
    expect(both(rowsOf(0, 4))).toBe(false);
    expect(both(rowsOf(1, 8), 1)).toBe(false);
    // A resumed round whose only remaining graph is the last one.
    expect(roundOf(createDurableDataRoundBoundary({ manifest: manifestOfSizes([4, 8]), budget }), 4)(rowsOf(1, 8), 1))
      .toBe(false);
    // An incomplete round that stops there anyway keeps the last graph for the next round,
    // whatever the raw offset: no graph starts at the manifest's end to resume from.
    const rows = [...rowsOf(0, 4), ...rowsOf(1, 8)];
    const rawOffsets = [0, 1, 2, 3, ...Array.from({ length: 8 }, (_, index) => 5 + index)];
    expect(planBoundedGraphScopedDurableBatch(rows, manifestOfSizes([4, 8]), 0, 13, false, 0, rawOffsets))
      .toMatchObject({ safeNextOffset: 4, safeRawNextOffset: 4, completedGraphCount: 1 });
  });

  it('bounds a non-leading graph without borrowing the first graph allowance', () => {
    const hard = vi.fn();
    const page = roundOf(createDurableDataRoundBoundary({ manifest: manifestOfSizes([100, 50, 50]), budget: ROW_BUDGET, onHardLimit: hard }));
    expect(page(rowsOf(1, 30))).toBe(true);
    expect(hard).toHaveBeenCalledOnce();
  });

  it('lists the graphs with rows a round reads after its resume offset', () => {
    const manifest = manifestOfSizes([0, 5, 0, 7]);
    expect(manifestGraphsAfter(manifest, 0)).toEqual([{ graph: graphOf(1), rows: 5 }, { graph: graphOf(3), rows: 7 }]);
    expect(manifestGraphsAfter(manifest, 5)).toEqual([{ graph: graphOf(3), rows: 7 }]);
    expect(manifestGraphsAfter(manifest, 12)).toEqual([]);
  });

  it('holds one asset larger than the hard limit whole and checkpoints it, then resumes after it', async () => {
    const budget = DEFAULT_DURABLE_DATA_ROUND_BUDGET;
    // One valid asset of 300,000 public rows (over the 262,144-row hard limit), then small ones.
    const largeRows = 300_000;
    expect(largeRows).toBeGreaterThan(budget.maxRows);
    const manifest = manifestOfSizes([largeRows, 20_000, 20_000, 20_000]);
    const responder = syntheticResponder(manifest);
    const remotePeerId = `${PEER}-large`;
    const checkpointStore = new MemorySyncCheckpointStore();

    const first = await fetchSyncPages(dataFetchParams(responder, {
      remotePeerId,
      checkpointStore,
      manifestDigest: DIGEST,
      manifestPrefixDigestAtOffset: () => PREFIX,
      shouldStopAfterPage: createDurableDataRoundBoundary({ manifest }),
    }));

    // The round read the whole asset and stopped on the next page.
    expect(first.completed).toBe(false);
    expect(first.quads.length).toBeGreaterThan(largeRows);
    expect(first.quads.length).toBeLessThanOrEqual(largeRows + SYNC_REQUEST_PAGE_SIZE);
    const planned = planBoundedGraphScopedDurableBatch(
      first.quads, manifest, 0, first.nextOffset, false, 0, first.quadRawOffsets,
    );
    expect(planned?.safeNextOffset).toBe(largeRows);
    expect(planned?.completedGraphCount).toBe(1);

    // Fetch has retained the token without advancing its durable cursor.
    expect(checkpointStore.get(first.checkpointKey)).toMatchObject({ offset: 0, responderSessionOffset: 0 });
    // The next round continues after the asset: the durable layer checkpoints its
    // boundary and advances the held responder session to it.
    checkpointStore.setManifestBoundOffset(
      getSyncCheckpointKey(remotePeerId, CG_ID, false, 'data'), largeRows, DIGEST, Date.now(), PREFIX, false, largeRows,
    );
    responder.requests.length = 0;
    const second = await fetchSyncPages(dataFetchParams(responder, {
      remotePeerId,
      checkpointStore,
      manifestDigest: DIGEST,
      manifestPrefixDigestAtOffset: () => PREFIX,
      shouldStopAfterPage: createDurableDataRoundBoundary({ manifest }),
    }));
    expect(second.resumedFromOffset).toBe(largeRows);
    expect(responder.requests[0]!.offset).toBe(largeRows);
    expect(second.completed).toBe(true);
    expect(second.quads.length).toBe(60_000);
  });

  it('ends a round of a multi-million-row graph at a checkpointable graph within its budget', async () => {
    // 565 assets of about 11,000 public rows each.
    const rowsPerGraph = 11_287;
    const manifest = syntheticManifest(565, rowsPerGraph);
    expect(manifest.manifestRowCount).toBeGreaterThan(6_000_000);
    const responder = syntheticResponder(manifest);
    const observed: SyncPageProgress[] = [];
    const boundary = createDurableDataRoundBoundary({ manifest });

    const round = await fetchSyncPages(dataFetchParams(responder, {
      shouldStopAfterPage: (page) => {
        observed.push(page);
        return boundary(page);
      },
    }));

    const budget = DEFAULT_DURABLE_DATA_ROUND_BUDGET;
    const retainedHeap = round.quads.reduce((sum, quad) => sum + estimateQuadHeapBytes(quad), 0);
    expect(round.completed).toBe(false);
    expect(round.timedOut).toBe(false);
    expect(round.quads.length).toBeLessThan(budget.maxRows);
    expect(retainedHeap).toBeLessThan(budget.maxHeapBytes);
    expect(round.quads.length).toBe(observed.at(-1)!.acceptedQuads);
    expect(retainedHeap).toBe(observed.at(-1)!.acceptedHeapBytesEstimate);
    // It ended at the first page past a soft limit that holds a whole graph.
    const last = observed.at(-1)!;
    expect(last.acceptedQuads >= budget.softRows || last.acceptedHeapBytesEstimate >= budget.softHeapBytes).toBe(true);
    const planned = planBoundedGraphScopedDurableBatch(
      round.quads, manifest, 0, round.nextOffset, false, 0, round.quadRawOffsets,
    );
    expect(planned?.completedGraphCount).toBeGreaterThan(0);
    // Replayed page by page, the same boundary decides to stop only on the last page.
    const replay = createDurableDataRoundBoundary({ manifest });
    expect(observed.map((page) => replay(page))).toEqual([...observed.slice(1).map(() => false), true]);
    expect(responder.requests.at(-1)!.offset + responder.requests.at(-1)!.limit)
      .toBeLessThan(manifest.manifestRowCount);
  });

  it.each(['complete', 'bounded', 'transport', 'refused', 'abort', 'parse'] as const)(
    'retains the verified raw cursor before settlement after %s fetch', async (ending) => {
      const responder = syntheticResponder(syntheticManifest(6, 5));
      const checkpointStore = new MemorySyncCheckpointStore();
      const holds = new SyncPeerGraphHolds({ now: () => 100, random: () => 0 });
      const remotePeerId = `${PEER}-unsettled-${ending}`;
      const key = getSyncCheckpointKey(remotePeerId, CG_ID, false, 'data');
      checkpointStore.setManifestBoundOffset(key, 5, DIGEST, Date.now(), PREFIX);
      checkpointStore.setResponderSession(key, 'stored-session', Date.now() + 60_000,
        Date.now(), DIGEST, PREFIX, 7);
      const controller = new AbortController();
      let calls = 0;
      const pending = fetchSyncPages(dataFetchParams(responder, {
        remotePeerId, checkpointStore, manifestDigest: DIGEST,
        pageHold: trackSyncWalk(holds, remotePeerId, CG_ID, { phase: 'data', includeSharedMemory: false }).page,
        manifestPrefixDigestAtOffset: () => PREFIX, syncPageSize: 5, signal: controller.signal,
        shouldStopAfterPage: ending === 'bounded' ? () => true : undefined,
        send: async (...args) => {
          if (++calls === 2) {
            if (ending === 'refused') throw new Error(formatSyncNotServable('too-large', 25 * 60_000));
            if (ending === 'transport') throw new Error('stream reset');
            if (ending === 'abort') { controller.abort(new Error('caller cancelled')); throw controller.signal.reason; }
          }
          return responder.send(args[0], args[1], args[2]);
        },
        parseAndFilter: async (text) => {
          if (calls === 2 && ending === 'parse') throw new Error('invalid page');
          return responder.parseAndFilter(text);
        },
      }));
      if (ending === 'abort' || ending === 'parse') await expect(pending).rejects.toThrow();
      else {
        const result = await pending;
        expect(result.resumedFromOffset).toBe(5);
        expect(result.rawResumedFromOffset).toBe(7);
        expect(result.rawNextOffset).toBeGreaterThan(7);
        expect(result.completed).toBe(ending === 'complete');

        if (ending === 'refused') {
          expect(result.quads.length).toBeGreaterThan(0);
          expect(holds.current({ peerId: remotePeerId, contextGraphId: CG_ID, phase: 'data', selection: 'full', stage: 'continuation' })).toMatchObject({ reason: 'too-large', refusals: 1, heldUntil: 100 + 25 * 60_000 });
        } else {
          expect(holds.snapshot()).toEqual([]);
        }
      }
      expect(checkpointStore.get(key)).toMatchObject({ offset: 5, responderSessionOffset: 7,
        manifestDigest: DIGEST, manifestPrefixDigest: PREFIX, responderSessionId: 'stored-session' });
    },
  );

  it('negotiates a real delta continuation refusal over the one-shot router', async () => {
    const store = new OxigraphStore();
    const client = new DKGNode({ listenAddresses: ['/ip4/127.0.0.1/tcp/0'], enableMdns: false });
    const server = new DKGNode({ listenAddresses: ['/ip4/127.0.0.1/tcp/0'], enableMdns: false });
    try {
      const graph = `did:dkg:context-graph:${CG_ID}/context/1`;
      await store.insert(rowsOf(0, 12).map(row => ({ ...row, graph })));
      await Promise.all([client.start(), server.start()]);
      const router = new ProtocolRouter(client);
      const target = new ProtocolRouter(server);
      await client.libp2p.dial(multiaddr(server.multiaddrs.find(a => a.includes('/tcp/'))!));
      const api = ContextGraphResolveMethods.prototype;
      const agent = Object.assign(Object.create(api), {
        peerId: client.peerId, chain: {}, isPrivateContextGraph: async () => false,
        subscribedContextGraphs: new Map([[CG_ID, { synced: true, metaSynced: true }]]),
        hasConfirmedMetaState: async () => true, findLocalAgentForContextGraph: async () => undefined,
      });
      // Before the responder exists: it takes its clock when it is registered.
      vi.useFakeTimers({ toFake: ['Date'] });
      const parsed: ReturnType<typeof api.parseSyncRequest>[] = [];
      const responder = registerTestSyncHandler(store, {
        parseSyncRequest: bytes => {
          const request = api.parseSyncRequest.call(agent, bytes);
          parsed.push(request);
          return request;
        },
      });
      const listing = vi.spyOn(store, 'listGraphs');
      target.register(TEST_SYNC_PROTOCOL, async (bytes, peer) => {
        if (parsed.length === 1) {
          // Expire only the graph list memo. The responder session is live.
          vi.setSystemTime(Date.now() + 11_000);
          listing.mockRejectedValueOnce(new StoreOperationTimeoutError({
            backend: 'oxigraph-server', operation: 'query', storeOperation: 'query', timeoutMs: 30_000,
          }));
        }
        return new TextEncoder().encode(await responder.invokeBytes(bytes, peer.toString()));
      });
      const holds = new SyncPeerGraphHolds();
      const params = dataFetchParams(syntheticResponder(syntheticManifest(1, 12)), {
        remotePeerId: server.peerId, protocolSync: TEST_SYNC_PROTOCOL, sinceBatchId: '5', syncPageSize: 5,
        syncPageRetryAttempts: 3,
        pageHold: trackSyncWalk(holds, server.peerId, CG_ID, { phase: 'data', includeSharedMemory: false, sinceBatchId: '5' }).page,
        buildSyncRequest: api.buildSyncRequest.bind(agent),
        parseAndFilter: async (...args) => parseAndFilterNQuads(...args),
        send: (peer, protocol, data) => router.send(peer, protocol, data, { payloadReuse: 'single-use' }),
      });
      const result = await fetchSyncPages({ ...params, forceFreshSession: true });
      expect(result).toMatchObject({ completed: false, nextOffset: 5 });
      expect(parsed.map(p => p.offset)).toEqual([0, 5]);
      expect(parsed[0]?.syncSessionId).toBeTruthy();
      expect(parsed[1]).toMatchObject({
        phase: 'data', sinceBatchId: '5', syncSessionId: parsed[0]!.syncSessionId, refusalV1: true,
      });
      expect(holds.current({ peerId: server.peerId, contextGraphId: CG_ID, phase: 'data', selection: 'batch', stage: 'continuation' }))
        .toMatchObject({ reason: 'store-deadline', heldUntil: Date.now() + 60_000 });
      expect(holds.current({ peerId: server.peerId, contextGraphId: CG_ID, phase: 'data', selection: 'batch', stage: 'start' })).toBeUndefined();

      // The caller stored the five rows. After the pause the same responder goes on with the same session.
      const key = getSyncCheckpointKey(server.peerId, CG_ID, false, 'data', undefined, '5');
      params.checkpointStore.set(key, 5, Date.now(), 5);
      vi.setSystemTime(Date.now() + 60_000);
      const resumed = await fetchSyncPages({ ...params, deadline: Date.now() + 60_000 });
      expect(parsed[2]).toMatchObject({ offset: 5, syncSessionId: parsed[0]!.syncSessionId });
      expect(resumed.completed).toBe(true);
      expect(new Set([...result.quads, ...resumed.quads].map(quad => quad.subject)).size).toBe(12);
    } finally {
      vi.useRealTimers();
      await Promise.allSettled([client.stop(), server.stop(), store.close()]);
    }
  }, 30_000);

  it('distinguishes a one-shot refusal from a bare reset after a successful page', async () => {
    const [client, server] = [0, 1].map(() => new DKGNode({
      listenAddresses: ['/ip4/127.0.0.1/tcp/0'], enableMdns: false,
    }));
    try {
      await Promise.all([client.start(), server.start()]);
      const router = new ProtocolRouter(client);
      const target = new ProtocolRouter(server);
      await client.libp2p.dial(multiaddr(server.multiaddrs.find(a => a.includes('/tcp/'))!));
      for (const refused of [true, false]) {
        const responder = syntheticResponder(syntheticManifest(6, 5));
        const protocolSync = `/dkg/test/one-shot/${refused}`;
        const offsets: number[] = [];
        target.register(protocolSync, async (bytes, peer) => {
          offsets.push(JSON.parse(new TextDecoder().decode(bytes)).offset);
          if (!responder.requests.length) return responder.send(peer.toString(), protocolSync, bytes);
          if (!refused) throw new Error('stream reset');
          return encodeSyncRefusal({ reason: 'too-large', retryAfterMs: 900_000 });
        });
        const holds = new SyncPeerGraphHolds();
        const pending = fetchSyncPages(dataFetchParams(responder, {
          remotePeerId: server.peerId, syncPageSize: 5, protocolSync, forceFreshSession: true, syncPageRetryAttempts: 3,
          pageHold: trackSyncWalk(holds, server.peerId, CG_ID, { phase: 'data', includeSharedMemory: false }).page,
          send: (peer, protocol, data) => router.send(peer, protocol, data, { payloadReuse: 'single-use' }),
        }));

        expect(await pending).toMatchObject({ completed: false, nextOffset: 5, timedOut: !refused });
        expect(holds.snapshot()).toHaveLength(refused ? 1 : 0);
        expect(offsets).toEqual(refused ? [0, 5] : [0, 5, 5, 5]);
      }
    } finally {
      await Promise.allSettled([client.stop(), server.stop()]);
    }
  }, 30_000);

  it('resumes a batch-ID walk after the first advertised cooldown, before session expiry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const responder = syntheticResponder(syntheticManifest(6, 5));
      const remotePeerId = PEER + '-delta';
      const checkpointStore = new MemorySyncCheckpointStore();
      let token: string | undefined;
      const expires = Date.now() + 600_000;
      const params: Partial<Parameters<typeof fetchSyncPages>[0]> = {
        remotePeerId, checkpointStore, sinceBatchId: '5', syncPageSize: 5,
        buildSyncRequest: async (cg, offset, limit, _swm, _peer, _phase, _ref, _batch, session) => {
          if (offset === 0) {
            expect(token).toBeUndefined();
            expect(session).toBeTruthy();
            token = session;
          } else if (!token || token !== session || Date.now() >= expires) {
            throw new Error('unknown or expired responder token');
          }
          return responder.buildSyncRequest(cg, offset, limit);
        },
      };
      const cooling = createSyncResponderCooling({ logWarn: () => {} });
      const key = getSyncCheckpointKey(remotePeerId, CG_ID, false, 'data', undefined, '5');
      const holds = new SyncPeerGraphHolds();
      params.pageHold = trackSyncWalk(holds, remotePeerId, CG_ID, { phase: 'data', includeSharedMemory: false, sinceBatchId: '5' }).page;
      let calls = 0;
      const pending = settleDelta(dataFetchParams(responder, {
        ...params,
        send: async (...args) => {
          if (++calls === 2) {
            vi.setSystemTime(Date.now() + 5_000);
            let frame: Uint8Array | undefined;
            await cooling.run({ phase: 'data', stage: 'continuation', selection: 'delta', plane: 'durable', contextGraphId: CG_ID },
              async () => { throw new StoreOperationTimeoutError({
                backend: 'oxigraph-server', operation: 'query', storeOperation: 'query', timeoutMs: 30_000,
              }); }).catch(error => {
                if (!(error instanceof SyncCoolingFailure)) throw error;
                frame = encodeSyncRefusal(error.refusal);
              });
            return frame!;
          }
          vi.setSystemTime(Date.now() + 10_000);
          return responder.send(args[0], args[1], args[2]);
        },
      }));

      const first = await pending;
      expect(first.complete).toBe(false);
      expect(checkpointStore.get(key)).toMatchObject({ offset: 5, responderSessionOffset: 5, responderSessionId: token });
      expect(holds.current({ peerId: remotePeerId, contextGraphId: CG_ID, phase: 'data', selection: 'batch', stage: 'continuation' })?.heldUntil).toBe(Date.now() + 60_000);
      expect(checkpointStore.get(key)?.responderSessionExpiresAtMs).toBe(expires);
      expect(holds.current({ peerId: remotePeerId, contextGraphId: CG_ID, phase: 'data', selection: 'batch', stage: 'continuation' })).toBeDefined();
      vi.setSystemTime(Date.now() + 60_000);
      expect(holds.current({ peerId: remotePeerId, contextGraphId: CG_ID, phase: 'data', selection: 'batch', stage: 'continuation' })).toBeUndefined();
      responder.requests.length = 0;
      const resumed = await settleDelta(dataFetchParams(responder, params));
      expect(resumed.resumedPhases).toBe(1);
      expect(responder.requests[0]!.offset).toBe(5);
      expect(resumed.complete).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rechecks graph holds between physical attempts', async () => {
    const responder = syntheticResponder(syntheticManifest(6, 5));
    const holds = new SyncPeerGraphHolds();
    const remotePeerId = PEER + '-retry';
    const pageHold = trackSyncWalk(holds, remotePeerId, CG_ID, { phase: 'data', includeSharedMemory: false }).page;
    let sent = 0;
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const built: number[] = [];
    const walk = fetchSyncPages(dataFetchParams(responder, {
      remotePeerId, pageHold, syncPageSize: 5, syncPageRetryAttempts: 3,
      buildSyncRequest: async (cg, offset, limit) => {
        built.push(offset);
        if (sent === 2) { ready.resolve(); await resume.promise; }
        return responder.buildSyncRequest(cg, offset, limit);
      },
      send: async (peer, protocol, bytes) => {
        if (++sent === 1) return responder.send(peer, protocol, bytes);
        throw new Error('stream reset');
      },
    }));
    await ready.promise;
    holds.refused({ peerId: remotePeerId, contextGraphId: CG_ID, phase: 'data', selection: 'full', stage: 'continuation' }, { reason: 'store-deadline' });
    resume.resolve();
    const result = await walk;
    expect(result).toMatchObject({ completed: false, timedOut: false, nextOffset: 5 });
    expect(sent).toBe(2);
    // No further request is built, which can read the store and sign.
    expect(built).toEqual([0, 5, 5]);
  });

  it('sends nothing before the checkpoint of the resume plan is stored', async () => {
    const responder = syntheticResponder(syntheticManifest(6, 5));
    const remotePeerId = `${PEER}-checkpoint-busy`;
    const checkpointStore = new MemorySyncCheckpointStore();
    const key = getSyncCheckpointKey(remotePeerId, CG_ID, false, 'data');
    checkpointStore.setManifestBoundOffset(key, 5, `sha256:${'ef'.repeat(32)}`, Date.now(), PREFIX);
    const rebind = vi.spyOn(checkpointStore, 'setManifestBoundOffset')
      .mockImplementationOnce(() => { throw new Error('SQLITE_BUSY: database is locked'); });
    const boundAtSend: Array<string | undefined> = [];
    const result = await fetchSyncPages(dataFetchParams(responder, {
      remotePeerId, checkpointStore, manifestDigest: DIGEST, manifestPrefixDigestAtOffset: () => PREFIX,
      syncPageRetryAttempts: 2,
      send: async (...args) => {
        boundAtSend.push(checkpointStore.get(key)?.manifestDigest);
        return responder.send(args[0], args[1], args[2]);
      },
    }));
    expect(rebind).toHaveBeenCalledTimes(2);
    expect(boundAtSend.length).toBeGreaterThan(0);
    expect(new Set(boundAtSend)).toEqual(new Set([DIGEST]));
    expect(result).toMatchObject({ completed: true, resumedFromOffset: 5 });
  });

  it('does not prime a new session while the rows after its boundary are held', async () => {
    const responder = syntheticResponder(syntheticManifest(6, 5));
    const remotePeerId = `${PEER}-prime-held`;
    const checkpointStore = new MemorySyncCheckpointStore();
    checkpointStore.setManifestBoundOffset(getSyncCheckpointKey(remotePeerId, CG_ID, false, 'data'), 15, DIGEST, Date.now(), PREFIX);
    const holds = new SyncPeerGraphHolds();
    holds.refused({ peerId: remotePeerId, contextGraphId: CG_ID, phase: 'data', selection: 'full', stage: 'continuation' }, { reason: 'store-deadline' });
    await expect(fetchSyncPages(dataFetchParams(responder, {
      remotePeerId, checkpointStore, manifestDigest: DIGEST, manifestPrefixDigestAtOffset: () => PREFIX,
      pageHold: trackSyncWalk(holds, remotePeerId, CG_ID, { phase: 'data', includeSharedMemory: false }).page,
    }))).rejects.toBeInstanceOf(SyncPeerGraphHeldError);
    expect(responder.requests).toEqual([]);
  });

  it.each(['refusal', 'transport'])('accounts for a first-page %s across graphs', async mode => {
    const responder = syntheticResponder(syntheticManifest(6, 5));
    const holds = new SyncPeerGraphHolds();
    const remotePeerId = PEER + '-initial-' + mode;
    const pageHold = trackSyncWalk(holds, remotePeerId, CG_ID, { phase: 'data', includeSharedMemory: false, sinceBatchId: '5' }).page;
    const visited: string[] = [];
    const round = await settleDelta(dataFetchParams(responder, {
      remotePeerId, pageHold, sinceBatchId: '5', syncPageRetryAttempts: 1,
      send: async () => {
        if (mode === 'transport') throw new Error('stream reset');
        return encodeSyncRefusal({ reason: 'store-deadline' });
      },
    }), [CG_ID, 'another-graph'], visited);
    expect(round.backoffWorthyFailures).toBe(mode === 'transport' ? 1 : 0);
    if (mode === 'refusal') expect(visited).toEqual([CG_ID, 'another-graph']);
  });

  it('a continuation hold accepts offset zero and prevents the next send', async () => {
    const responder = syntheticResponder(syntheticManifest(6, 5));
    const holds = new SyncPeerGraphHolds();
    const remotePeerId = `${PEER}-held`;
    holds.refused({ peerId: remotePeerId, contextGraphId: CG_ID, phase: 'data', selection: 'full', stage: 'continuation' }, { reason: 'store-deadline' });
    const pageHold = trackSyncWalk(holds, remotePeerId, CG_ID, { phase: 'data', includeSharedMemory: false }).page;
    const prefix = await fetchSyncPages(dataFetchParams(responder, { remotePeerId, pageHold, syncPageSize: 5 }));
    expect(prefix).toMatchObject({ completed: false, timedOut: false, nextOffset: 5 });
    expect(responder.requests.map(request => request.offset)).toEqual([0]);
  });

  it.each(['local', 'wire'])('settles a %s held continuation and continues to the next graph without peer backoff', async mode => {
    const responder = syntheticResponder(syntheticManifest(6, 5));
    const holds = new SyncPeerGraphHolds();
    const remotePeerId = PEER + '-held-delta';
    if (mode === 'local') holds.refused({ peerId: remotePeerId, contextGraphId: CG_ID, phase: 'data', selection: 'batch', stage: 'continuation' }, { reason: 'store-deadline' });
    const pageHold = trackSyncWalk(holds, remotePeerId, CG_ID, { phase: 'data', includeSharedMemory: false, sinceBatchId: '5' }).page;
    const params = dataFetchParams(responder, { remotePeerId, pageHold, syncPageSize: 5, sinceBatchId: '5',
      send: async (peer, protocol, bytes) => responder.requests.length
        ? encodeSyncRefusal({ reason: 'store-deadline' }) : responder.send(peer, protocol, bytes),
    });
    const visited: string[] = [];
    const stored: Quad[] = [];
    const save = params.checkpointStore.set.bind(params.checkpointStore);
    const key = getSyncCheckpointKey(remotePeerId, CG_ID, false, 'data', undefined, '5');
    const subjects = Array.from({ length: 5 }, (_, i) => `urn:durable-round:subject:${i}`);
    const beforeSave: string[][] = [];
    vi.spyOn(params.checkpointStore, 'set').mockImplementation((...args) => {
      if (args[0] === key && args[1] === 5) beforeSave.push(stored.map(quad => quad.subject));
      return save(...args);
    });
    const round = await settleDelta(params, [CG_ID, 'another-graph'], visited, stored);
    expect(beforeSave).toEqual([subjects]);
    expect(stored.map(quad => quad.subject)).toEqual(subjects);
    expect(visited).toEqual([CG_ID, 'another-graph']);
    expect(round).toMatchObject({ complete: false, timedOutPhases: 0, backoffWorthyFailures: 0 });
    expect(params.checkpointStore.get(getSyncCheckpointKey(remotePeerId, CG_ID, false, 'data', undefined, '5')))
      .toMatchObject({ offset: 5, responderSessionOffset: 5 });
  });

  it('replays uncommitted delta rows with the same token after a refusal and a failed insert', async () => {
    const responder = syntheticResponder(syntheticManifest(6, 5));
    const remotePeerId = PEER + '-failed-delta';
    const key = getSyncCheckpointKey(remotePeerId, CG_ID, false, 'data', undefined, '5');
    const checkpointStore = new MemorySyncCheckpointStore();
    const token = 'uncommitted-delta';
    checkpointStore.set(key, 5, Date.now(), 5);
    checkpointStore.setResponderSession(key, token, Date.now() + 480_000, Date.now(), undefined, undefined, 5);
    const attempts: Array<[number, string | undefined]> = [];
    const params = dataFetchParams(responder, {
      remotePeerId, checkpointStore, sinceBatchId: '5', syncPageSize: 5,
      buildSyncRequest: async (cg, offset, limit, _swm, _peer, _phase, _ref, _batch, session) => {
        attempts.push([offset, session]);
        return responder.buildSyncRequest(cg, offset, limit);
      },
      send: async (peer, protocol, bytes) => attempts.length === 2
        ? encodeSyncRefusal({ reason: 'store-deadline' }) : responder.send(peer, protocol, bytes),
    });
    const stored: Quad[] = [];
    const insert = vi.spyOn(stored, 'push').mockImplementationOnce(() => { throw new Error('insert failed'); });
    await settleDelta(params, [CG_ID], [], stored);
    expect(insert).toHaveBeenCalledOnce();
    expect(stored).toHaveLength(0);
    expect(checkpointStore.get(key)).toMatchObject({ offset: 5, responderSessionOffset: 5, responderSessionId: token });
    await settleDelta(params, [CG_ID], [], stored);
    expect(attempts.slice(0, 3)).toEqual([[5, token], [10, token], [5, token]]);
    expect(stored[0]?.subject).toBe('urn:durable-round:subject:5');
  });

  it.each(['held', 'refused'])('keeps a saved delta cursor on the first resumed page (%s)', async mode => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const remotePeerId = PEER + '-resume-' + mode;
      const key = getSyncCheckpointKey(remotePeerId, CG_ID, false, 'data', undefined, '5');
      const checkpointStore = new MemorySyncCheckpointStore();
      const expiry = Date.now() + 480_000;
      const token = 'existing-delta-' + mode;
      checkpointStore.set(key, 5, Date.now(), 5);
      checkpointStore.setResponderSession(key, token, expiry, Date.now(), undefined, undefined, 5);
      const holds = new SyncPeerGraphHolds();
      const responder = syntheticResponder(syntheticManifest(3, 5));
      const refusal = { reason: 'store-deadline' as const, retryAfterMs: 60_000 };
      if (mode === 'held') holds.refused({ peerId: remotePeerId, contextGraphId: CG_ID, phase: 'data', selection: 'batch', stage: 'continuation' }, refusal, expiry - 1000);
      const attempts: Array<[number, string | undefined]> = [];
      const params = dataFetchParams(responder, {
        checkpointStore, remotePeerId, sinceBatchId: '5', syncPageSize: 5,
        pageHold: trackSyncWalk(holds, remotePeerId, CG_ID, { phase: 'data', includeSharedMemory: false, sinceBatchId: '5' }).page,
        buildSyncRequest: async (cg, offset, limit, _swm, _peer, _phase, _ref, _batch, session) => {
          attempts.push([offset, session]);
          return responder.buildSyncRequest(cg, offset, limit);
        },
        send: async () => encodeSyncRefusal(refusal),
      });
      await expect(fetchSyncPages(params)).rejects.toThrow();
      expect(holds.current({ peerId: remotePeerId, contextGraphId: CG_ID, phase: 'data', selection: 'batch', stage: 'continuation' })?.heldUntil).toBe(Date.now() + 60_000);
      expect(attempts).toEqual(mode === 'held' ? [] : [[5, token]]);
      expect(checkpointStore.get(key)).toMatchObject({
        offset: 5, responderSessionOffset: 5, responderSessionId: token, responderSessionExpiresAtMs: expiry,
      });
      vi.setSystemTime(Date.now() + 60_000);
      attempts.length = 0;
      const next = await fetchSyncPages({ ...params, deadline: Date.now() + 60_000, send: responder.send });
      expect(next.completed).toBe(true);
      expect(attempts[0]).toEqual([5, token]);
    } finally { vi.useRealTimers(); }
  });

  it.each([true, false])('preserves the saved checkpoint if held before construction=%s', async early => {
    const remotePeerId = PEER + '-fresh-held';
    const checkpointStore = new MemorySyncCheckpointStore();
    const key = getSyncCheckpointKey(remotePeerId, CG_ID, false, 'data');
    checkpointStore.setManifestBoundOffset(key, 5, DIGEST, Date.now(), PREFIX);
    checkpointStore.setResponderSession(key, 'stored-session', Date.now() + 60_000, Date.now(), DIGEST, PREFIX, 7);
    const saved = { ...checkpointStore.get(key) };
    const holds = new SyncPeerGraphHolds();
    const hold = () => holds.refused({ peerId: remotePeerId, contextGraphId: CG_ID, phase: 'data', selection: 'full', stage: 'start' },
      { reason: 'store-deadline' });
    const responder = syntheticResponder(syntheticManifest(3, 5));
    if (early) hold();
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const pending = fetchSyncPages(dataFetchParams(responder, {
      remotePeerId, checkpointStore, forceFreshSession: true,
      pageHold: trackSyncWalk(holds, remotePeerId, CG_ID, { phase: 'data', includeSharedMemory: false }).page,
      buildSyncRequest: async (cg, offset, limit) => {
        ready.resolve(); await resume.promise;
        return responder.buildSyncRequest(cg, offset, limit);
      },
    }));
    if (!early) {
      await ready.promise;
      hold();
      resume.resolve();
    }
    await expect(pending).rejects.toBeInstanceOf(SyncPeerGraphHeldError);
    expect(responder.requests).toHaveLength(0);
    expect(checkpointStore.get(key)).toEqual(saved);
  });

  it.each(['denied', 'malformed', 'accepted', 'empty'])('settles a DATA probe only on accepted input (%s)', async mode => {
    let now = 0;
    const holds = new SyncPeerGraphHolds({ now: () => now, baseMs: 10, random: () => 0 });
    const remotePeerId = PEER + '-probe-' + mode;
    const target = { peerId: remotePeerId, contextGraphId: CG_ID, phase: 'data', selection: 'full', stage: 'start' } as const;
    holds.refused(target, { reason: 'store-deadline' });
    now = 10;
    const responder = syntheticResponder(syntheticManifest(1, 5));
    const attempt = fetchSyncPages(dataFetchParams(responder, {
      remotePeerId, pageHold: trackSyncWalk(holds, remotePeerId, CG_ID, { phase: 'data', includeSharedMemory: false }).page,
      send: mode === 'malformed' ? async () => new TextEncoder().encode('garbage') : mode === 'denied' || mode === 'empty'
        ? async () => new TextEncoder().encode(mode === 'denied' ? '#DENIED' : '') : responder.send,
      parseAndFilter: mode === 'malformed' ? async (...args) => parseAndFilterNQuads(...args) : responder.parseAndFilter,
    }));
    const failed = mode === 'denied' || mode === 'malformed';
    if (failed) await expect(attempt).rejects.toThrow();
    else await expect(attempt).resolves.toMatchObject({ completed: true });
    expect(holds.refused(target, { reason: 'store-deadline' })?.refusals).toBe(failed ? 2 : 1);
  });

  it('clears a served start and protects a newer overlapping refusal', async () => {
    let now = 10;
    const holds = new SyncPeerGraphHolds({ now: () => now, baseMs: 10, random: () => 0 });
    const peer = `${PEER}-new`;
    const refuse = () => holds.refused({ peerId: peer, contextGraphId: CG_ID, phase: 'data', selection: 'full', stage: 'start' }, { reason: 'store-deadline' });
    const page = trackSyncWalk(holds, peer, CG_ID, { phase: 'data', includeSharedMemory: false }).page!;
    refuse();
    now += 10;
    page(5).served();
    expect(refuse()?.refusals).toBe(2);
    now += 20;
    page(0).served();
    page(5).served();
    expect(refuse()?.refusals).toBe(1);
    now += 10;
    const admitted = page(0);
    refuse();
    admitted.served();
    expect(holds.current({ peerId: peer, contextGraphId: CG_ID, phase: 'data', selection: 'full', stage: 'start' })?.refusals).toBe(2);
  });

  it('primes a fresh responder session to a proven boundary whose token is gone', async () => {
    const rowsPerGraph = 5;
    const manifest = syntheticManifest(6, rowsPerGraph);
    const responder = syntheticResponder(manifest);
    const checkpointStore = new MemorySyncCheckpointStore();
    const remotePeerId = `${PEER}-prime`;
    let now = 10;
    const holds = new SyncPeerGraphHolds({ now: () => now, baseMs: 10, random: () => 0 });
    const pageHold = trackSyncWalk(holds, remotePeerId, CG_ID, { phase: 'data', includeSharedMemory: false }).page;
    const checkpointKey = getSyncCheckpointKey(remotePeerId, CG_ID, false, 'data');
    // A verified boundary of this generation, written without a responder
    // token (an expired session, a restart, or another peer's prefix).
    checkpointStore.setManifestBoundOffset(checkpointKey, 15, DIGEST, Date.now(), PREFIX);
    const info: string[] = [];
    holds.refused({ peerId: remotePeerId, contextGraphId: CG_ID, phase: 'data', selection: 'full', stage: 'start' }, { reason: 'store-deadline' });
    await expect(fetchSyncPages(dataFetchParams(responder, {
      remotePeerId, checkpointStore, pageHold, manifestDigest: DIGEST,
      manifestPrefixDigestAtOffset: offset => offset === 15 ? PREFIX : undefined,
    }))).rejects.toBeInstanceOf(SyncPeerGraphHeldError);
    expect(responder.requests).toHaveLength(0);
    expect(checkpointStore.get(checkpointKey)?.offset).toBe(15);
    expect(checkpointStore.get(checkpointKey)?.responderSessionId).toBeUndefined();
    now += 10;
    const sessions: [number, string | undefined][] = [];
    const capture: Parameters<typeof fetchSyncPages>[0]['buildSyncRequest'] = async (cg, offset, limit, _shared, _peer, _phase, _ref, _batch, session) => {
      sessions.push([offset, session]);
      return responder.buildSyncRequest(cg, offset, limit);
    };
    for (const mode of ['malformed', 'refused']) {
      await expect(fetchSyncPages(dataFetchParams(responder, {
        remotePeerId, pageHold, checkpointStore, manifestDigest: DIGEST, buildSyncRequest: capture,
        manifestPrefixDigestAtOffset: offset => offset === 15 ? PREFIX : undefined,
        send: async () => mode === 'malformed' ? new TextEncoder().encode('garbage') : encodeSyncRefusal({ reason: 'store-deadline' }),
        parseAndFilter: async (...args) => parseAndFilterNQuads(...args),
      }))).rejects.toThrow();
      expect(checkpointStore.get(checkpointKey)?.offset).toBe(15);
      expect(checkpointStore.get(checkpointKey)?.responderSessionId).toBeUndefined();
    }
    expect(holds.snapshot()[0]?.refusals).toBe(2);
    now += 20;

    const result = await fetchSyncPages(dataFetchParams(responder, {
      remotePeerId, pageHold, buildSyncRequest: capture,
      checkpointStore,
      manifestDigest: DIGEST,
      manifestPrefixDigestAtOffset: (offset) => (offset === 15 ? PREFIX : undefined),
      logInfo: (_ctx, message) => { info.push(message); },
    }));

    expect(sessions.slice(0, 4).map(([offset]) => offset)).toEqual([0, 0, 0, 15]);
    expect(sessions[2]![1]).toBeTruthy();
    expect(sessions[2]![1]).not.toBe(sessions[1]![1]);
    expect(sessions[3]![1]).toBe(sessions[2]![1]);
    expect(holds.snapshot()).toHaveLength(0);
    // One discarded prime page at zero, then the verified boundary onward.
    expect(responder.requests[0]!.offset).toBe(0);
    expect(responder.requests.slice(1).map(({ offset }) => offset)[0]).toBe(15);
    expect(info).toContainEqual(expect.stringContaining('before reusing verified offset 15'));
    expect(result.resumedFromOffset).toBe(15);
    expect(result.completed).toBe(true);
    expect(result.quads.map((quad) => quad.graph)).toEqual(
      Array.from({ length: 15 }, (_, index) => graphOf(3 + Math.floor(index / rowsPerGraph))),
    );
  });
});
