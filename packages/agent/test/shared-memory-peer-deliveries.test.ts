// What a catch-up asks the agent about a peer still answering, or one whose
// answer broke off part-way: did it deliver any row of the graph, and how long
// has it left a request of the graph unanswered? The agent notes the rows it
// accepts page by page and each attempt of a request, from when the transport
// writes it to a stream to the peer until it ends, and a phase the peer began
// to answer that then broke off is counted apart from one it never answered.
import { describe, expect, it } from 'vitest';
import { runSyncSingleFlight } from '../src/sync-single-flight.js';
import type { OperationContext } from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';
import {
  SHARED_MEMORY_DELIVERY_LOOKBACK_MS,
  SHARED_MEMORY_DELIVERY_MAX_ENTRIES,
  SHARED_MEMORY_DELIVERY_RETENTION_MS,
  SharedMemoryPeerDeliveries, SharedMemoryRequestScope,
  sharedMemoryPeerDeliveriesFor,
} from '../src/sync/shared-memory-peer-deliveries.js';
import { fetchSyncPages } from '../src/sync/requester/page-fetch.js';
import type { SingleUseSyncSendHooks } from '../src/p2p/sync-transport.js';
import { MemorySyncCheckpointStore } from '../src/sync/checkpoint/state.js';
import {
  emptySharedMemorySyncResult,
  mergeFleetSharedMemoryDiagnostics,
  mergeSamePeerSharedMemoryDiagnostics,
  recordInterruptedAnswerPhase,
  recordMetadataContinuationYield,
  recordSharedMemoryPhaseFailure,
} from '../src/sync/shared-memory-diagnostics.js';

const CG = 'cg-deliveries';

function clock(startMs = 1_000_000) {
  let nowMs = startMs;
  return {
    now: () => nowMs,
    advance: (ms: number) => { nowMs += ms; },
    at: () => nowMs,
  };
}

describe('the rows each peer delivered of a graph', () => {
  it('answers whether the peer delivered a row of the graph at or after a time', () => {
    const time = clock();
    const deliveries = new SharedMemoryPeerDeliveries({ now: time.now });
    const before = time.at();
    time.advance(1_000);
    deliveries.record('peer-a', CG, 3);
    const deliveredAt = time.at();
    time.advance(1_000);

    expect(deliveries.deliveredSince('peer-a', CG, before)).toBe(true);
    expect(deliveries.deliveredSince('peer-a', CG, deliveredAt)).toBe(true);
    expect(deliveries.deliveredSince('peer-a', CG, deliveredAt + 1)).toBe(false);
    expect(deliveries.deliveredSince('peer-a', 'cg-other', before)).toBe(false);
    expect(deliveries.deliveredSince('peer-b', CG, before)).toBe(false);
  });

  it('notes only pages that carried rows', () => {
    const deliveries = new SharedMemoryPeerDeliveries({ now: clock().now });

    deliveries.record('peer-a', CG, 0);
    deliveries.record('peer-a', CG, -1);
    deliveries.record('peer-a', CG, Number.NaN);

    expect(deliveries.deliveredSince('peer-a', CG, 0)).toBe(false);
  });

  it('keeps peers and graphs apart, whatever their ids hold', () => {
    const deliveries = new SharedMemoryPeerDeliveries({ now: clock().now });

    deliveries.record('peer-a', 'b/cg', 1);

    expect(deliveries.deliveredSince('peer-a/b', 'cg', 0)).toBe(false);
    expect(deliveries.deliveredSince('peer-a', 'b/cg', 0)).toBe(true);
  });

  it('counts a peer whose continuation of the graph is kept, however old its rows, until told to stop', () => {
    const time = clock();
    const deliveries = new SharedMemoryPeerDeliveries({ now: time.now });
    deliveries.record('peer-a', CG, 1);
    time.advance(2 * SHARED_MEMORY_DELIVERY_LOOKBACK_MS);
    const since = time.at() - SHARED_MEMORY_DELIVERY_LOOKBACK_MS;
    expect(deliveries.deliveredSince('peer-a', CG, since)).toBe(false);

    const stopCounting = deliveries.countRetained(
      (peerId, contextGraphId) => peerId === 'peer-a' && contextGraphId === CG,
    );

    expect(deliveries.deliveredSince('peer-a', CG, since)).toBe(true);
    expect(deliveries.deliveredSince('peer-a', 'cg-other', since)).toBe(false);
    expect(deliveries.deliveredSince('peer-b', CG, since)).toBe(false);
    stopCounting();
    expect(deliveries.deliveredSince('peer-a', CG, since)).toBe(false);
  });

  it('forgets a delivery past its retention, and answers for what it forgot as delivered', () => {
    const time = clock();
    const deliveries = new SharedMemoryPeerDeliveries({ now: time.now });
    deliveries.record('peer-a', CG, 1);
    const deliveredAt = time.at();
    time.advance(SHARED_MEMORY_DELIVERY_RETENTION_MS + 1);

    // A question about a window after it: the peer is quiet.
    expect(deliveries.deliveredSince('peer-a', CG, deliveredAt + 1)).toBe(false);
    // A question about a window that held it: forgetting never makes a peer quiet.
    expect(deliveries.deliveredSince('peer-a', CG, deliveredAt)).toBe(true);
    expect(deliveries.deliveredSince('peer-b', CG, deliveredAt)).toBe(true);
  });

  it('keeps a bounded number of peers and graphs, forgetting the oldest first', () => {
    const time = clock();
    const deliveries = new SharedMemoryPeerDeliveries({ now: time.now });
    deliveries.record('peer-oldest', CG, 1);
    const oldestAt = time.at();
    time.advance(1);
    deliveries.record('peer-refreshed', CG, 1);
    time.advance(1);
    for (let index = 0; index < SHARED_MEMORY_DELIVERY_MAX_ENTRIES - 2; index += 1) {
      deliveries.record(`peer-${index}`, CG, 1);
    }
    // Delivering again keeps a peer among the newest.
    deliveries.record('peer-refreshed', CG, 1);
    time.advance(1);
    const afterAll = time.at();

    deliveries.record('peer-newest', CG, 1);

    expect(deliveries.deliveredSince('peer-refreshed', CG, afterAll - 1)).toBe(true);
    expect(deliveries.deliveredSince('peer-newest', CG, afterAll)).toBe(true);
    // The oldest was forgotten; a window that held it answers as delivered for any peer.
    expect(deliveries.deliveredSince('peer-oldest', CG, oldestAt)).toBe(true);
    expect(deliveries.deliveredSince('peer-never', CG, oldestAt)).toBe(true);
    expect(deliveries.deliveredSince('peer-never', CG, oldestAt + 1)).toBe(false);
  });

  it('keeps one registry per agent', () => {
    const agent = {};
    const other = {};

    sharedMemoryPeerDeliveriesFor(agent).record('peer-a', CG, 2);

    expect(sharedMemoryPeerDeliveriesFor(agent)).toBe(sharedMemoryPeerDeliveriesFor(agent));
    expect(sharedMemoryPeerDeliveriesFor(agent).deliveredSince('peer-a', CG, 0)).toBe(true);
    expect(sharedMemoryPeerDeliveriesFor(other).deliveredSince('peer-a', CG, 0)).toBe(false);
  });

  it('looks back past the ten minutes a retained metadata prefix is kept', () => {
    expect(SHARED_MEMORY_DELIVERY_LOOKBACK_MS).toBeGreaterThan(10 * 60_000);
    expect(SHARED_MEMORY_DELIVERY_RETENTION_MS).toBeGreaterThan(SHARED_MEMORY_DELIVERY_LOOKBACK_MS);
  });
});

describe('the requests of a graph a peer has left unanswered', () => {
  it('shares an outstanding request only with callers that join its flight', async () => {
    const agent = {};
    const deliveries = new SharedMemoryPeerDeliveries({ now: () => 10 });
    const owner = new SharedMemoryRequestScope();
    const joined = new SharedMemoryRequestScope();
    const queued = new SharedMemoryRequestScope();
    let finish!: () => void;
    const barrier = new Promise<void>((resolve) => { finish = resolve; });
    const flight = (scope: SharedMemoryRequestScope, key: string, run: () => Promise<void>) =>
      scope.run(() => runSyncSingleFlight(agent, key, run, { scope: 'shared-memory' }));
    const first = flight(owner, 'A+B', async () => {
      const end = deliveries.asking('peer', 'A');
      await barrier;
      end();
    });
    await Promise.resolve();
    const second = flight(joined, 'A+B', async () => { throw new Error('expected a join'); });
    const third = flight(queued, 'A', () => barrier);
    try {
      expect(deliveries.unansweredForMs('peer', 'A', owner)).toBe(0);
      expect(deliveries.unansweredForMs('peer', 'A', joined)).toBe(0);
      expect(deliveries.unansweredForMs('peer', 'A', queued)).toBeUndefined();
    } finally {
      finish();
      await Promise.all([first, second, third]);
    }
    expect(deliveries.unansweredForMs('peer', 'A', joined)).toBeUndefined();
  });

  it('tells how long, from the oldest request still open, and nothing once none is', () => {
    const time = clock();
    const deliveries = new SharedMemoryPeerDeliveries({ now: time.now });
    expect(deliveries.unansweredForMs('peer-a', CG)).toBeUndefined();

    const first = deliveries.asking('peer-a', CG);
    time.advance(4_000);
    const second = deliveries.asking('peer-a', CG);
    time.advance(3_000);
    expect(deliveries.unansweredForMs('peer-a', CG)).toBe(7_000);

    first();
    expect(deliveries.unansweredForMs('peer-a', CG)).toBe(3_000);
    // Ending a request twice ends nothing more.
    first();
    expect(deliveries.unansweredForMs('peer-a', CG)).toBe(3_000);
    second();
    expect(deliveries.unansweredForMs('peer-a', CG)).toBeUndefined();
  });

  it('keeps peers and graphs apart, and leaves the rows a peer delivered alone', () => {
    const time = clock();
    const deliveries = new SharedMemoryPeerDeliveries({ now: time.now });
    const sinceMs = time.at();
    deliveries.asking('peer-a', CG);
    time.advance(1_000);

    expect(deliveries.unansweredForMs('peer-a', 'cg-other')).toBeUndefined();
    expect(deliveries.unansweredForMs('peer-b', CG)).toBeUndefined();
    // A request is not a delivery.
    expect(deliveries.deliveredSince('peer-a', CG, sinceMs)).toBe(false);
  });
});

describe('a page fetch tells the rows it accepts', () => {
  const quad = (index: number): Quad => ({
    subject: `urn:s:${index}`, predicate: 'urn:p', object: '"o"', graph: 'urn:g',
  });
  /** Each page as the responder sends it, and what the requester keeps of it. */
  const PAGES: Record<string, { quads: Quad[]; totalQuads: number }> = {
    'page-1': { quads: [quad(1), quad(2)], totalQuads: 3 },
    // Every row of this page was filtered out.
    'page-2': { quads: [], totalQuads: 3 },
    // The last page names no rows yet carries an accepted one.
    'page-3': { quads: [quad(3)], totalQuads: 0 },
  };

  it('tells each page\'s accepted rows, and not the rows it filtered out', async () => {
    const told: number[] = [];
    let sent = 0;

    const result = await fetchSyncPages({
      ctx: { operationId: 'page-fetch-rows', operationName: 'sync' } as OperationContext,
      remotePeerId: 'peer-a',
      contextGraphId: CG,
      includeSharedMemory: true,
      phase: 'meta',
      graphUri: 'urn:g',
      deadline: Date.now() + 60_000,
      syncPageTimeoutMs: 5_000,
      syncRouterAttempts: 1,
      syncPageRetryAttempts: 1,
      syncPageSize: 3,
      syncDeniedResponse: '#DENIED',
      debugSyncProgress: false,
      protocolSync: '/dkg/test/sync',
      checkpointStore: new MemorySyncCheckpointStore(),
      buildSyncRequest: async () => new TextEncoder().encode('request'),
      send: async () => {
        sent += 1;
        return new TextEncoder().encode(`page-${sent}`);
      },
      parseAndFilter: async (text: string) => PAGES[text] ?? { quads: [], totalQuads: 0 },
      onRowsAccepted: (rows: number) => { told.push(rows); },
      logWarn: () => {},
      logInfo: () => {},
      logDebug: () => {},
    });

    expect(sent).toBe(3);
    expect(told).toEqual([2, 1]);
    expect(result.quads).toHaveLength(3);
  });

  /** A shared-memory metadata fetch from one peer that tells each request as it goes and ends. */
  function fetchTellingRequests(
    send: (open: number) => Promise<Uint8Array>,
    options: {
      /** Also notes each request told in this registry. */
      deliveries?: SharedMemoryPeerDeliveries;
      /** Runs as this node builds each request. */
      build?: () => void;
      /** Runs as the transport admits, routes and queues each request, before it puts it on a stream. */
      prepare?: (hooks?: SingleUseSyncSendHooks) => void;
      retryAttempts?: number;
      /** Runs before the pause ahead of each retry. */
      beforeRetry?: () => void;
    } = {},
  ) {
    let open = 0;
    let told = 0;
    const fetched = fetchSyncPages({
      ctx: { operationId: 'page-fetch-requests', operationName: 'sync' } as OperationContext,
      remotePeerId: 'peer-a',
      contextGraphId: CG,
      includeSharedMemory: true,
      phase: 'meta',
      graphUri: 'urn:g',
      deadline: Date.now() + 60_000,
      syncPageTimeoutMs: 5_000,
      syncRouterAttempts: 1,
      syncPageRetryAttempts: options.retryAttempts ?? 1,
      syncPageSize: 3,
      syncDeniedResponse: '#DENIED',
      debugSyncProgress: false,
      protocolSync: '/dkg/test/sync',
      checkpointStore: new MemorySyncCheckpointStore(),
      buildSyncRequest: async () => {
        options.build?.();
        return new TextEncoder().encode('request');
      },
      send: async (_peerId, _protocolId, _data, _timeoutMs, _messageId, _signal, hooks) => {
        options.prepare?.(hooks);
        hooks?.onSubmitted?.();
        return send(open);
      },
      parseAndFilter: async (text: string) => PAGES[text] ?? { quads: [], totalQuads: 0 },
      onRequestSent: () => {
        told += 1;
        open += 1;
        const noted = options.deliveries?.asking('peer-a', CG);
        return () => { open -= 1; noted?.(); };
      },
      logWarn: (_ctx, message) => {
        if (message.startsWith('Sync page retry')) options.beforeRetry?.();
      },
      logInfo: () => {},
      logDebug: () => {},
    });
    return { fetched, open: () => open, told: () => told };
  }

  it('tells each request while the peer has it, and its end once the peer answered', async () => {
    const openWhileSent: number[] = [];
    let sent = 0;
    const fetch = fetchTellingRequests(async (open) => {
      openWhileSent.push(open);
      sent += 1;
      return new TextEncoder().encode(`page-${sent}`);
    });

    expect((await fetch.fetched).quads).toHaveLength(3);
    expect(openWhileSent).toEqual([1, 1, 1]);
    expect(fetch.told()).toBe(3);
    expect(fetch.open()).toBe(0);
  });

  it('tells the end of a request the peer failed to answer', async () => {
    const openWhileSent: number[] = [];
    const fetch = fetchTellingRequests(async (open) => {
      openWhileSent.push(open);
      throw new Error('stream reset');
    });

    await fetch.fetched.catch(() => undefined);
    expect(openWhileSent).toEqual([1]);
    expect(fetch.told()).toBe(1);
    expect(fetch.open()).toBe(0);
  });

  it('tells no request while this node still builds it, however long that takes', async () => {
    const time = clock();
    const deliveries = new SharedMemoryPeerDeliveries({ now: time.now });
    const unanswered = () => deliveries.unansweredForMs('peer-a', CG);
    const whileBuilding: Array<number | undefined> = [];
    const whenSent: Array<number | undefined> = [];
    let sent = 0;
    const fetch = fetchTellingRequests(async () => {
      whenSent.push(unanswered());
      time.advance(1_000);
      sent += 1;
      return new TextEncoder().encode(`page-${sent}`);
    }, {
      deliveries,
      // Local reads or signing outlast a straggler's grace.
      build: () => {
        time.advance(30_000);
        whileBuilding.push(unanswered());
      },
    });

    expect((await fetch.fetched).quads).toHaveLength(3);
    expect(whileBuilding).toEqual([undefined, undefined, undefined]);
    expect(whenSent).toEqual([0, 0, 0]);
    expect(unanswered()).toBeUndefined();
  });

  it('tells no request while the transport still admits, routes or queues it, however long that takes', async () => {
    const time = clock();
    const deliveries = new SharedMemoryPeerDeliveries({ now: time.now });
    const unanswered = () => deliveries.unansweredForMs('peer-a', CG);
    const whilePreparing: Array<number | undefined> = [];
    const whenSubmitted: Array<number | undefined> = [];
    let sent = 0;
    const fetch = fetchTellingRequests(async () => {
      whenSubmitted.push(unanswered());
      time.advance(1_000);
      sent += 1;
      return new TextEncoder().encode(`page-${sent}`);
    }, {
      deliveries,
      // Admission, a dial, or the wait behind another request to the same peer
      // outlasts a straggler's grace.
      prepare: () => {
        time.advance(30_000);
        whilePreparing.push(unanswered());
      },
    });

    expect((await fetch.fetched).quads).toHaveLength(3);
    expect(whilePreparing).toEqual([undefined, undefined, undefined]);
    expect(whenSubmitted).toEqual([0, 0, 0]);
    expect(unanswered()).toBeUndefined();
  });

  it('tells no request the transport failed before it put the request on a stream', async () => {
    const fetch = fetchTellingRequests(async () => new Uint8Array(0), {
      prepare: () => { throw new Error('dial failed'); },
    });

    await fetch.fetched.catch(() => undefined);
    expect(fetch.told()).toBe(0);
    expect(fetch.open()).toBe(0);
  });

  it('tells no request the transport writes only after the send gave up on it', async () => {
    let lateHooks: SingleUseSyncSendHooks | undefined;
    const fetch = fetchTellingRequests(async () => new Uint8Array(0), {
      prepare: (hooks) => {
        lateHooks = hooks;
        throw new Error('timed out behind an earlier request');
      },
    });

    await fetch.fetched.catch(() => undefined);
    expect(lateHooks?.onSubmitted).toBeDefined();
    lateHooks!.onSubmitted!();
    expect(fetch.told()).toBe(0);
    expect(fetch.open()).toBe(0);
  });

  it('tells each attempt on its own, and no request in the pause before a retry', async () => {
    const time = clock();
    const deliveries = new SharedMemoryPeerDeliveries({ now: time.now });
    const unanswered = () => deliveries.unansweredForMs('peer-a', CG);
    const whenSent: Array<number | undefined> = [];
    const beforeRetry: Array<number | undefined> = [];
    const fetch = fetchTellingRequests(async () => {
      whenSent.push(unanswered());
      // Each attempt is out for 4 s, and the first then breaks off.
      time.advance(4_000);
      if (whenSent.length === 1) throw new Error('stream reset');
      // An empty answer ends the fetch.
      return new Uint8Array(0);
    }, {
      deliveries,
      retryAttempts: 2,
      beforeRetry: () => {
        beforeRetry.push(unanswered());
        // The pause, on the registry's clock: with the attempt before it,
        // longer than a straggler's grace.
        time.advance(8_000);
      },
    });

    expect((await fetch.fetched).quads).toHaveLength(0);
    expect(whenSent).toEqual([0, 0]);
    expect(beforeRetry).toEqual([undefined]);
    expect(fetch.told()).toBe(2);
    expect(unanswered()).toBeUndefined();
  });
});

describe('a phase the peer began to answer and that broke off', () => {
  it('is counted for a transport failure, and not for a failure of this node', () => {
    const transport = emptySharedMemorySyncResult();
    recordSharedMemoryPhaseFailure(transport, 'transport');
    recordSharedMemoryPhaseFailure(transport, 'transport', 2);
    expect(transport).toMatchObject({ failedPhases: 3, interruptedAnswerPhases: 3 });

    const materialization = emptySharedMemorySyncResult();
    recordSharedMemoryPhaseFailure(materialization, 'materialization');
    expect(materialization.failedPhases).toBe(1);
    expect(materialization.interruptedAnswerPhases).toBeUndefined();
  });

  it('is counted for a metadata phase that yielded on time out after bytes came, and not before', () => {
    const answered = emptySharedMemorySyncResult();
    recordMetadataContinuationYield(answered, { timedOut: true, bytesReceived: 2_048 });
    expect(answered).toMatchObject({
      bytesReceived: 2_048,
      replayPhaseBytesReceived: 2_048,
      metadataContinuationYields: 1,
      interruptedAnswerPhases: 1,
    });

    // A round that yielded its turn before it asked the peer received nothing.
    const neverAsked = emptySharedMemorySyncResult();
    recordMetadataContinuationYield(neverAsked, { timedOut: true, bytesReceived: 0 });
    expect(neverAsked).toMatchObject({ bytesReceived: 0, metadataContinuationYields: 1 });
    expect(neverAsked.interruptedAnswerPhases).toBeUndefined();

    const notTimedOut = emptySharedMemorySyncResult();
    recordInterruptedAnswerPhase(notTimedOut, { timedOut: false, bytesReceived: 512 });
    expect(notTimedOut.interruptedAnswerPhases).toBeUndefined();
  });

  it('is summed when results merge, and absent when there was none', () => {
    const one = emptySharedMemorySyncResult();
    recordInterruptedAnswerPhase(one);
    const two = emptySharedMemorySyncResult();
    recordInterruptedAnswerPhase(two, undefined, 2);
    const none = emptySharedMemorySyncResult();

    expect(mergeSamePeerSharedMemoryDiagnostics(one, two).interruptedAnswerPhases).toBe(3);
    expect(mergeFleetSharedMemoryDiagnostics(one, none).interruptedAnswerPhases).toBe(1);
    expect(mergeFleetSharedMemoryDiagnostics(none, emptySharedMemorySyncResult()))
      .not.toHaveProperty('interruptedAnswerPhases');
  });
});
