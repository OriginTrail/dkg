// One peer, several Context Graphs. A transfer waits only for the earlier
// transfers of its peer that share a graph with it: one graph's transfer that
// stalls on a peer no longer holds the next graph's transfer to that peer, as
// a testnet catch-up met it when a peer's stream for one graph hung 82 s
// before it reset. A transfer that runs beside the busy peer owner keeps its
// prefix for the next run of its graphs, until it expires or the coordinator
// closes. A run goes on the free owner that keeps the most of its graphs, and
// the peer's other owners let those graphs go, since the peer keeps one
// session of a graph. While a peer's transfers keep a continuation of a
// graph, a prefix or a completed manifest naming snapshots this node does not
// hold yet, a catch-up counts that peer as having delivered rows of the graph.
import { describe, expect, it, vi } from 'vitest';
import type { OperationContext } from '@origintrail-official/dkg-core';
import { createSelectedSwmMetaFetcher, type SelectedSwmMetaFetcher } from '../src/sync/selected-swm-meta-fetcher.js';
import { SelectedSwmMetaTransferCoordinator } from '../src/sync/selected-swm-meta-transfer-coordinator.js';
import { getSyncCheckpointKey, type SelectedSwmMetaRetentionScope } from '../src/sync/checkpoint/state.js';
import { createSelectedSwmMetaRetentionBudget } from '../src/sync/selected-swm-meta-budget.js';
import {
  SHARED_MEMORY_DELIVERY_LOOKBACK_MS,
  SHARED_MEMORY_DELIVERY_MAX_ENTRIES,
  SharedMemoryPeerDeliveries,
  sharedMemoryPeerDeliveriesFor,
} from '../src/sync/shared-memory-peer-deliveries.js';
import { DKGAgentBase } from '../src/dkg-agent-base.js';
import { DURABLE_DATA_SYNC_SESSION_TTL_MS } from '../src/sync/durable-session.js';
import { UNRESTRICTED_SYNC_WORK } from '../src/sync/work-admission.js';

const PEER = 'peer-one';

function fetcherFactory(deleteCheckpoint: (key: string) => void = () => {}) {
  return vi.fn(() => createSelectedSwmMetaFetcher({
    remotePeerId: PEER,
    requesterScope: 'selected-swm-meta:retained:graphs',
    retentionBudget: createSelectedSwmMetaRetentionBudget({
      maxRows: 100,
      maxBytesEstimate: 1024 * 1024,
      maxPrefixRows: 100,
      maxPrefixBytesEstimate: 1024 * 1024,
    }),
    deleteCheckpoint,
    fetchPage: async (request) => ({
      quads: [{ subject: `urn:${request.contextGraphId}`, predicate: 'urn:p', object: '"o"', graph: 'urn:meta' }],
      bytesReceived: 1,
      resumedFromOffset: 0,
      nextOffset: 1,
      checkpointKey: `${request.contextGraphId}:checkpoint`,
      completed: false,
      timedOut: true,
    }),
  }));
}

/**
 * A peer that resumes each graph's metadata where the requester's checkpoint
 * stopped, one row a page: its Nth page of a graph resumes from offset N - 1.
 * A fetcher that does not hold that prefix rejects the page, so a run on a
 * fresh fetcher cannot pass for one that resumed.
 */
function resumingFetcherFactory(options: {
  readonly deleteCheckpoint?: (key: string) => void;
  readonly now?: () => number;
  readonly retentionTtlMs?: number;
} = {}) {
  const pages = new Map<string, number>();
  return vi.fn(() => createSelectedSwmMetaFetcher({
    remotePeerId: PEER,
    requesterScope: 'selected-swm-meta:retained:graphs-resume',
    retentionBudget: createSelectedSwmMetaRetentionBudget({
      maxRows: 100,
      maxBytesEstimate: 1024 * 1024,
      maxPrefixRows: 100,
      maxPrefixBytesEstimate: 1024 * 1024,
    }),
    deleteCheckpoint: options.deleteCheckpoint ?? (() => {}),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.retentionTtlMs === undefined ? {} : { retentionTtlMs: options.retentionTtlMs }),
    fetchPage: async (request) => {
      const page = (pages.get(request.contextGraphId) ?? 0) + 1;
      pages.set(request.contextGraphId, page);
      return {
        quads: [{ subject: `urn:${request.contextGraphId}:${page}`, predicate: 'urn:p', object: '"o"', graph: 'urn:meta' }],
        bytesReceived: 1,
        resumedFromOffset: page - 1,
        nextOffset: page,
        checkpointKey: `${request.contextGraphId}:checkpoint`,
        completed: false,
        timedOut: true,
      };
    },
  }));
}

function metadataRequest(contextGraphId: string, deadline = Date.now() + 1_000) {
  return {
    ctx: { operationId: 'graphs-test', operationName: 'sync' } as OperationContext,
    remotePeerId: PEER,
    contextGraphId,
    graphUri: 'urn:meta',
    deadline,
    workAdmission: UNRESTRICTED_SYNC_WORK,
  };
}

/**
 * A peer whose first page of a graph carries one row of it and whose later
 * pages carry only rows of other graphs, which the requester filters out:
 * the cursor moves on and the prefix keeps that one row.
 */
function filteredPagesFetcherFactory(now: () => number) {
  const pages = new Map<string, number>();
  return vi.fn(() => createSelectedSwmMetaFetcher({
    remotePeerId: PEER,
    requesterScope: 'selected-swm-meta:retained:graphs-filtered',
    retentionBudget: createSelectedSwmMetaRetentionBudget({
      maxRows: 100,
      maxBytesEstimate: 1024 * 1024,
      maxPrefixRows: 100,
      maxPrefixBytesEstimate: 1024 * 1024,
    }),
    deleteCheckpoint: () => {},
    now,
    fetchPage: async (request) => {
      const page = (pages.get(request.contextGraphId) ?? 0) + 1;
      pages.set(request.contextGraphId, page);
      return {
        quads: page === 1
          ? [{ subject: `urn:${request.contextGraphId}:1`, predicate: 'urn:p', object: '"o"', graph: 'urn:meta' }]
          : [],
        bytesReceived: 1,
        resumedFromOffset: page - 1,
        nextOffset: page,
        checkpointKey: `${request.contextGraphId}:checkpoint`,
        completed: false,
        timedOut: true,
      };
    },
  }));
}

/**
 * A peer whose metadata of each graph is one completed page: the graph's
 * manifest, whose named snapshots the test marks as held through the walk.
 */
function completedManifestFetcherFactory(now: () => number) {
  return vi.fn(() => createSelectedSwmMetaFetcher({
    remotePeerId: PEER,
    requesterScope: 'selected-swm-meta:retained:graphs-manifest',
    retentionBudget: createSelectedSwmMetaRetentionBudget({
      maxRows: 100,
      maxBytesEstimate: 1024 * 1024,
      maxPrefixRows: 100,
      maxPrefixBytesEstimate: 1024 * 1024,
    }),
    deleteCheckpoint: () => {},
    now,
    fetchPage: async (request) => ({
      quads: [{ subject: `urn:${request.contextGraphId}:manifest`, predicate: 'urn:p', object: '"o"', graph: 'urn:meta' }],
      bytesReceived: 1,
      resumedFromOffset: 0,
      nextOffset: 1,
      checkpointKey: `${request.contextGraphId}:checkpoint`,
      completed: true,
      timedOut: false,
    }),
  }));
}

/** A transfer the test holds open until it releases it. */
function heldTransfer() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let started = false;
  return {
    operation: async () => {
      started = true;
      await released;
    },
    started: () => started,
    release,
  };
}

const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });

describe('selected SWM metadata transfers of one peer across Context Graphs', () => {
  it('does not hold one graph\'s transfer behind a stalled transfer of another graph', async () => {
    const coordinator = new SelectedSwmMetaTransferCoordinator();
    const createFetcher = fetcherFactory();
    const stalled = heldTransfer();
    const next = heldTransfer();
    try {
      const first = coordinator.run(PEER, createFetcher, stalled.operation, ['cg-p2p']);
      const second = coordinator.run(PEER, createFetcher, next.operation, ['cg-chain']);
      await settle();

      expect(stalled.started()).toBe(true);
      expect(next.started()).toBe(true);

      next.release();
      await second;
      expect(stalled.started()).toBe(true);
      stalled.release();
      await first;
    } finally {
      stalled.release();
      next.release();
      await coordinator.close();
    }
  });

  it('still runs the transfers of one graph one after another, in the order they came', async () => {
    const coordinator = new SelectedSwmMetaTransferCoordinator();
    const createFetcher = fetcherFactory();
    const first = heldTransfer();
    const sameGraph = heldTransfer();
    const otherGraph = heldTransfer();
    try {
      const firstRun = coordinator.run(PEER, createFetcher, first.operation, ['cg-a']);
      const sameGraphRun = coordinator.run(PEER, createFetcher, sameGraph.operation, ['cg-b', 'cg-a']);
      const otherGraphRun = coordinator.run(PEER, createFetcher, otherGraph.operation, ['cg-c']);
      await settle();

      expect(first.started()).toBe(true);
      expect(sameGraph.started()).toBe(false);
      expect(otherGraph.started()).toBe(true);

      first.release();
      await firstRun;
      await settle();
      expect(sameGraph.started()).toBe(true);

      sameGraph.release();
      otherGraph.release();
      await Promise.all([sameGraphRun, otherGraphRun]);
    } finally {
      first.release();
      sameGraph.release();
      otherGraph.release();
      await coordinator.close();
    }
  });

  it('runs a transfer that names no graph after every earlier one, and every later one after it', async () => {
    const coordinator = new SelectedSwmMetaTransferCoordinator();
    const createFetcher = fetcherFactory();
    const first = heldTransfer();
    const everyGraph = heldTransfer();
    const later = heldTransfer();
    try {
      const firstRun = coordinator.run(PEER, createFetcher, first.operation, ['cg-a']);
      const everyGraphRun = coordinator.run(PEER, createFetcher, everyGraph.operation);
      const laterRun = coordinator.run(PEER, createFetcher, later.operation, ['cg-b']);
      await settle();
      expect([first.started(), everyGraph.started(), later.started()]).toEqual([true, false, false]);

      first.release();
      await firstRun;
      await settle();
      expect([everyGraph.started(), later.started()]).toEqual([true, false]);

      everyGraph.release();
      await everyGraphRun;
      await settle();
      expect(later.started()).toBe(true);
      later.release();
      await laterRun;
    } finally {
      first.release();
      everyGraph.release();
      later.release();
      await coordinator.close();
    }
  });

  it('runs beside a busy peer owner on a fetcher of its own, and leaves the peer owner\'s prefix alone', async () => {
    const deleteCheckpoint = vi.fn();
    const coordinator = new SelectedSwmMetaTransferCoordinator();
    const createFetcher = fetcherFactory(deleteCheckpoint);
    const busy = heldTransfer();
    const request = (contextGraphId: string) => metadataRequest(contextGraphId);
    try {
      // The peer's owner keeps the prefix of a transfer that ran out of time.
      await coordinator.run(PEER, createFetcher, (fetcher) => fetcher.strategy.fetch(request('cg-a')), ['cg-a']);
      expect(createFetcher).toHaveBeenCalledTimes(1);

      const busyRun = coordinator.run(PEER, createFetcher, busy.operation, ['cg-a']);
      await settle();
      let besideFetcher: ReturnType<typeof createSelectedSwmMetaFetcher> | undefined;
      await coordinator.run(PEER, createFetcher, async (fetcher) => {
        besideFetcher = fetcher as ReturnType<typeof createSelectedSwmMetaFetcher>;
        await fetcher.strategy.fetch(request('cg-b'));
      }, ['cg-b']);

      expect(createFetcher).toHaveBeenCalledTimes(2);
      expect(besideFetcher).toBeDefined();
      expect(deleteCheckpoint).not.toHaveBeenCalledWith('cg-a:checkpoint');

      busy.release();
      await busyRun;
    } finally {
      busy.release();
      await coordinator.close();
    }
  });

  it('keeps the prefix of a transfer that ran beside a busy peer owner, and the next runs of its graph resume it', async () => {
    const deleteCheckpoint = vi.fn();
    const coordinator = new SelectedSwmMetaTransferCoordinator();
    const createFetcher = resumingFetcherFactory({ deleteCheckpoint });
    const busy = heldTransfer();
    const fetchB = () => coordinator.run(
      PEER, createFetcher, (fetcher) => fetcher.strategy.fetch(metadataRequest('cg-b')), ['cg-b'],
    );
    try {
      const busyRun = coordinator.run(PEER, createFetcher, busy.operation, ['cg-a']);
      await settle();

      const first = await fetchB();
      const second = await fetchB();
      expect(busy.started()).toBe(true);
      // The peer owner's fetcher, and one beside it that both runs of cg-b used.
      expect(createFetcher).toHaveBeenCalledTimes(2);
      expect(first.result).toMatchObject({ resumedFromOffset: 0, nextOffset: 1 });
      expect(second.result).toMatchObject({ resumedFromOffset: 1, nextOffset: 2 });
      expect(second.result.quads).toHaveLength(2);
      expect(deleteCheckpoint).not.toHaveBeenCalledWith('cg-b:checkpoint');

      // Once the peer owner is free, cg-b still goes where its prefix is.
      busy.release();
      await busyRun;
      const third = await fetchB();
      expect(createFetcher).toHaveBeenCalledTimes(2);
      expect(third.result).toMatchObject({ resumedFromOffset: 2, nextOffset: 3 });
      expect(third.result.quads).toHaveLength(3);

      // Closing releases it.
      await coordinator.close();
      expect(deleteCheckpoint).toHaveBeenCalledWith('cg-b:checkpoint');
    } finally {
      busy.release();
      await coordinator.close();
    }
  });

  it('releases a prefix kept beside the peer owner when it expires, and the next run of its graph starts afresh', async () => {
    const baseNow = Date.now();
    let elapsedMs = 0;
    const clock = () => baseNow + elapsedMs;
    const deleteCheckpoint = vi.fn();
    const coordinator = new SelectedSwmMetaTransferCoordinator({ now: clock });
    const createFetcher = resumingFetcherFactory({ deleteCheckpoint, now: clock, retentionTtlMs: 20 });
    const busy = heldTransfer();
    try {
      const busyRun = coordinator.run(PEER, createFetcher, busy.operation, ['cg-a']);
      await settle();
      await coordinator.run(
        PEER, createFetcher, (fetcher) => fetcher.strategy.fetch(metadataRequest('cg-b', clock() + 1_000)), ['cg-b'],
      );
      expect(createFetcher).toHaveBeenCalledTimes(2);
      expect(deleteCheckpoint).not.toHaveBeenCalledWith('cg-b:checkpoint');

      elapsedMs = 21;
      await vi.waitFor(() => expect(deleteCheckpoint).toHaveBeenCalledWith('cg-b:checkpoint'), { timeout: 250 });

      let afresh: ReturnType<typeof createSelectedSwmMetaFetcher> | undefined;
      await coordinator.run(PEER, createFetcher, async (fetcher) => {
        afresh = fetcher as ReturnType<typeof createSelectedSwmMetaFetcher>;
      }, ['cg-b']);
      expect(createFetcher).toHaveBeenCalledTimes(3);
      expect(afresh?.continuation('cg-b').progress).toBeUndefined();

      busy.release();
      await busyRun;
    } finally {
      busy.release();
      await coordinator.close();
    }
  });

  it('drains a transfer running beside the peer owner when it closes, and refuses any later one', async () => {
    const coordinator = new SelectedSwmMetaTransferCoordinator();
    const createFetcher = fetcherFactory();
    const busy = heldTransfer();
    const beside = heldTransfer();
    const busyRun = coordinator.run(PEER, createFetcher, busy.operation, ['cg-a']);
    const besideRun = coordinator.run(PEER, createFetcher, beside.operation, ['cg-b']);
    const waiting = coordinator.run(PEER, createFetcher, async () => 'ran', ['cg-b']);
    await settle();
    expect(beside.started()).toBe(true);

    let closed = false;
    const closing = coordinator.close().then(() => { closed = true; });
    await settle();
    expect(closed).toBe(false);

    busy.release();
    beside.release();
    await closing;
    await Promise.all([busyRun, besideRun]);
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    await expect(coordinator.run(PEER, createFetcher, async () => 'late', ['cg-c']))
      .rejects.toMatchObject({ name: 'AbortError' });
  });
});

/**
 * A peer that keeps one metadata session of each graph for this node, as a
 * real peer does. A fetch from a fetcher that keeps no checkpoint of the graph
 * starts a session at offset zero, which replaces the graph's session there;
 * a fetcher whose checkpoint belongs to a replaced session has its resume
 * refused. Each fetcher asks under a requester scope of its own, as an
 * agent's fetchers do.
 */
function oneSessionPeer() {
  const sessions = new Map<string, string>();
  const checkpoints = new Map<string, { readonly contextGraphId: string; readonly nextOffset: number }>();
  const refused: string[] = [];
  let fetchers = 0;
  const createFetcher = vi.fn((): SelectedSwmMetaFetcher => {
    fetchers += 1;
    const requesterScope: SelectedSwmMetaRetentionScope = `selected-swm-meta:retained:one-session-${fetchers}`;
    return createSelectedSwmMetaFetcher({
      remotePeerId: PEER,
      requesterScope,
      retentionBudget: createSelectedSwmMetaRetentionBudget({
        maxRows: 100,
        maxBytesEstimate: 1024 * 1024,
        maxPrefixRows: 100,
        maxPrefixBytesEstimate: 1024 * 1024,
      }),
      deleteCheckpoint: (key) => { checkpoints.delete(key); },
      fetchPage: async (request) => {
        const { contextGraphId } = request;
        const checkpointKey = getSyncCheckpointKey(
          PEER, contextGraphId, true, 'meta', undefined, undefined, undefined, undefined, request.requesterScope,
        );
        const resumeFrom = checkpoints.get(checkpointKey)?.nextOffset;
        if (resumeFrom !== undefined && sessions.get(contextGraphId) !== request.requesterScope) {
          refused.push(contextGraphId);
          throw new Error('Shared memory meta sync session was superseded before page completion');
        }
        if (resumeFrom === undefined) sessions.set(contextGraphId, request.requesterScope);
        const offset = resumeFrom ?? 0;
        checkpoints.set(checkpointKey, { contextGraphId, nextOffset: offset + 1 });
        return {
          quads: [{ subject: `urn:${contextGraphId}:${offset + 1}`, predicate: 'urn:p', object: '"o"', graph: 'urn:meta' }],
          bytesReceived: 1,
          resumedFromOffset: offset,
          nextOffset: offset + 1,
          checkpointKey,
          completed: false,
          timedOut: true,
        };
      },
    });
  });
  /** How many of this node's fetchers keep a checkpoint of the graph. */
  const keeping = (contextGraphId: string): number => [...checkpoints.values()]
    .filter((checkpoint) => checkpoint.contextGraphId === contextGraphId).length;
  return { createFetcher, refused, keeping };
}

describe('one continuation of a graph per peer, since the peer keeps one session of it', () => {
  /** A run of the graphs, a page of each, giving each graph's cursor after its page. */
  const fetchGraphs = (
    coordinator: SelectedSwmMetaTransferCoordinator,
    createFetcher: () => SelectedSwmMetaFetcher,
    contextGraphIds: string[],
  ) => coordinator.run(PEER, createFetcher, async (fetcher) => {
    const cursors: Array<number | undefined> = [];
    for (const contextGraphId of contextGraphIds) {
      await fetcher.strategy.fetch(metadataRequest(contextGraphId));
      cursors.push(fetcher.continuation(contextGraphId).progress);
    }
    return cursors;
  }, contextGraphIds);

  it('resumes a prefix kept by a run of more graphs when a later run names fewer of them', async () => {
    const peer = oneSessionPeer();
    const coordinator = new SelectedSwmMetaTransferCoordinator();
    const busy = heldTransfer();
    try {
      const busyRun = coordinator.run(PEER, peer.createFetcher, busy.operation, ['cg-c']);
      await settle();
      // While the peer owner is busy, a run of [A, B] keeps both prefixes beside it.
      expect(await fetchGraphs(coordinator, peer.createFetcher, ['cg-a', 'cg-b'])).toEqual([1, 1]);
      busy.release();
      await busyRun;

      // A run of A alone resumes A's prefix where it is kept, not afresh on the free peer owner.
      expect(await fetchGraphs(coordinator, peer.createFetcher, ['cg-a'])).toEqual([2]);
      // So the next run of [A, B] resumes both, and the peer refuses no resume.
      expect(await fetchGraphs(coordinator, peer.createFetcher, ['cg-a', 'cg-b'])).toEqual([3, 2]);
      expect(peer.refused).toEqual([]);
      expect(peer.createFetcher).toHaveBeenCalledTimes(2);
    } finally {
      busy.release();
      await coordinator.close();
    }
  });

  it('resumes a prefix kept beside the peer owner when a later run names more graphs', async () => {
    const peer = oneSessionPeer();
    const coordinator = new SelectedSwmMetaTransferCoordinator();
    const busy = heldTransfer();
    try {
      const busyRun = coordinator.run(PEER, peer.createFetcher, busy.operation, ['cg-a']);
      await settle();
      // While the peer owner is busy with A, a run of B keeps B's prefix beside it.
      expect(await fetchGraphs(coordinator, peer.createFetcher, ['cg-b'])).toEqual([1]);
      busy.release();
      await busyRun;

      // A run of [B, C] resumes B where it is kept, not afresh on the free peer owner,
      // and a later run of B alone resumes it again.
      expect(await fetchGraphs(coordinator, peer.createFetcher, ['cg-b', 'cg-c'])).toEqual([2, 1]);
      expect(await fetchGraphs(coordinator, peer.createFetcher, ['cg-b'])).toEqual([3]);
      expect(peer.refused).toEqual([]);
      expect(peer.createFetcher).toHaveBeenCalledTimes(2);
    } finally {
      busy.release();
      await coordinator.close();
    }
  });

  it('starts a graph afresh beside the busy owner that keeps its prefix, and that owner lets only that prefix go', async () => {
    const peer = oneSessionPeer();
    const coordinator = new SelectedSwmMetaTransferCoordinator();
    const busy = heldTransfer();
    try {
      expect(await fetchGraphs(coordinator, peer.createFetcher, ['cg-a', 'cg-c'])).toEqual([1, 1]);
      const busyRun = coordinator.run(PEER, peer.createFetcher, busy.operation, ['cg-b']);
      await settle();

      // A's next run does not wait for B's transfer on the peer owner. It starts afresh beside
      // it, which replaces A's session at the peer, so the peer owner lets A's prefix go at once
      // and keeps C's.
      expect(await fetchGraphs(coordinator, peer.createFetcher, ['cg-a'])).toEqual([1]);
      expect(peer.keeping('cg-a')).toBe(1);
      expect(peer.keeping('cg-c')).toBe(1);

      busy.release();
      await busyRun;
      expect(await fetchGraphs(coordinator, peer.createFetcher, ['cg-a'])).toEqual([2]);
      expect(await fetchGraphs(coordinator, peer.createFetcher, ['cg-c'])).toEqual([2]);
      expect(peer.refused).toEqual([]);
      expect(peer.createFetcher).toHaveBeenCalledTimes(2);
    } finally {
      busy.release();
      await coordinator.close();
    }
  });

  it('takes a run to the owner that keeps the most of its graphs, and the other owners let those graphs go', async () => {
    const peer = oneSessionPeer();
    const coordinator = new SelectedSwmMetaTransferCoordinator();
    const busy = heldTransfer();
    try {
      expect(await fetchGraphs(coordinator, peer.createFetcher, ['cg-b', 'cg-c'])).toEqual([1, 1]);
      const busyRun = coordinator.run(PEER, peer.createFetcher, busy.operation, ['cg-d']);
      await settle();
      expect(await fetchGraphs(coordinator, peer.createFetcher, ['cg-a'])).toEqual([1]);
      busy.release();
      await busyRun;

      // The peer owner keeps B and C, the owner beside it A. A run of all three goes to the
      // peer owner and starts A afresh there, and the owner beside it lets its A go.
      expect(await fetchGraphs(coordinator, peer.createFetcher, ['cg-a', 'cg-b', 'cg-c'])).toEqual([1, 2, 2]);
      expect(peer.keeping('cg-a')).toBe(1);
      expect(await fetchGraphs(coordinator, peer.createFetcher, ['cg-a'])).toEqual([2]);
      expect(peer.refused).toEqual([]);
      expect(peer.createFetcher).toHaveBeenCalledTimes(2);
    } finally {
      busy.release();
      await coordinator.close();
    }
  });
});

describe('what the transfers of a peer keep, as a catch-up asks about it', () => {
  it('counts the peer as having delivered rows of a graph while its prefix is kept, past the lookback', async () => {
    let nowMs = Date.now();
    const now = () => nowMs;
    const deliveries = new SharedMemoryPeerDeliveries({ now });
    const coordinator = new SelectedSwmMetaTransferCoordinator({ now, deliveries });
    const createFetcher = filteredPagesFetcherFactory(now);
    const fetchA = () => coordinator.run(
      PEER, createFetcher, (fetcher) => fetcher.strategy.fetch(metadataRequest('cg-a', nowMs + 1_000)), ['cg-a'],
    );
    try {
      // Minute 0 brings the graph's one row; minutes 8 and 16 bring only rows
      // of other graphs, and each keeps the prefix 10 minutes more.
      await fetchA();
      nowMs += 8 * 60_000;
      await fetchA();
      nowMs += 8 * 60_000;
      const last = await fetchA();
      expect(last.result).toMatchObject({ resumedFromOffset: 2, nextOffset: 3 });
      expect(last.result.quads).toHaveLength(1);
      const jobStartedAtMs = nowMs;

      // The row came 16 minutes before the job, before its lookback.
      expect(deliveries.deliveredSince(PEER, 'cg-a', jobStartedAtMs - SHARED_MEMORY_DELIVERY_LOOKBACK_MS)).toBe(true);
      expect(deliveries.deliveredSince(PEER, 'cg-b', jobStartedAtMs - SHARED_MEMORY_DELIVERY_LOOKBACK_MS)).toBe(false);
      expect(deliveries.deliveredSince('peer-two', 'cg-a', jobStartedAtMs - SHARED_MEMORY_DELIVERY_LOOKBACK_MS)).toBe(false);

      // Once the prefix expires, the peer is quiet.
      nowMs += DURABLE_DATA_SYNC_SESSION_TTL_MS + 1;
      expect(deliveries.deliveredSince(PEER, 'cg-a', nowMs - SHARED_MEMORY_DELIVERY_LOOKBACK_MS)).toBe(false);
    } finally {
      await coordinator.close();
    }
  });

  it('counts the peer while a completed manifest of the graph names a snapshot this node does not hold yet, until it does or the walk expires', async () => {
    let nowMs = Date.now();
    const now = () => nowMs;
    const deliveries = new SharedMemoryPeerDeliveries({ now });
    const coordinator = new SelectedSwmMetaTransferCoordinator({ now, deliveries });
    const createFetcher = completedManifestFetcherFactory(now);
    const manifest = [
      { ref: 'ref-a', digest: 'digest-a', count: 1 },
      { ref: 'ref-b', digest: 'digest-b', count: 1 },
    ];
    /** A run reads the graph's manifest, or replays the one kept, and this node then holds the snapshots named. */
    const walkGraph = (contextGraphId: string, held: readonly string[]) => coordinator.run(
      PEER,
      createFetcher,
      async (fetcher) => {
        await fetcher.strategy.fetch(metadataRequest(contextGraphId, nowMs + 1_000));
        const walk = fetcher.strategy.snapshotWalk!(contextGraphId, manifest);
        for (const ref of held) walk.markResolved(ref);
      },
      [contextGraphId],
    );
    const since = () => nowMs - SHARED_MEMORY_DELIVERY_LOOKBACK_MS;
    try {
      // Both graphs' manifests name ref-a and ref-b, and this node holds ref-a.
      await walkGraph('cg-held', ['ref-a']);
      await walkGraph('cg-expires', ['ref-a']);

      // The registry holds no row of either graph: the walks alone count the peer.
      expect(deliveries.deliveredSince(PEER, 'cg-held', since())).toBe(true);
      expect(deliveries.deliveredSince(PEER, 'cg-expires', since())).toBe(true);
      expect(deliveries.deliveredSince(PEER, 'cg-other', since())).toBe(false);
      expect(deliveries.deliveredSince('peer-two', 'cg-held', since())).toBe(false);

      // Once this node holds ref-b of one graph, that graph's walk is done and
      // stops counting the peer; the other one still counts it.
      await walkGraph('cg-held', ['ref-b']);
      expect(deliveries.deliveredSince(PEER, 'cg-held', since())).toBe(false);
      expect(deliveries.deliveredSince(PEER, 'cg-expires', since())).toBe(true);

      // It counts the peer until it expires.
      nowMs += DURABLE_DATA_SYNC_SESSION_TTL_MS + 1;
      expect(deliveries.deliveredSince(PEER, 'cg-expires', since())).toBe(false);
      expect(createFetcher).toHaveBeenCalledOnce();
    } finally {
      await coordinator.close();
    }
  });

  it('still counts a peer as having delivered after newer deliveries pushed its entry out', () => {
    let nowMs = 1_000;
    const deliveries = new SharedMemoryPeerDeliveries({ now: () => nowMs });
    deliveries.record(PEER, 'cg-a', 1);
    for (let i = 0; i < SHARED_MEMORY_DELIVERY_MAX_ENTRIES; i += 1) {
      nowMs += 1;
      deliveries.record(`newer-peer-${i}`, 'cg-a', 1);
    }

    expect(deliveries.deliveredSince(PEER, 'cg-a', 1_000)).toBe(true);
    expect(deliveries.deliveredSince(PEER, 'cg-a', 1_001)).toBe(false);
  });

  it('does not count a peer for a graph it keeps nothing of, nor for any graph once it closes', async () => {
    const deliveries = new SharedMemoryPeerDeliveries();
    const coordinator = new SelectedSwmMetaTransferCoordinator({ deliveries });
    const createFetcher = resumingFetcherFactory();
    await coordinator.run(PEER, createFetcher, (fetcher) => fetcher.strategy.fetch(metadataRequest('cg-a')), ['cg-a']);

    expect(deliveries.deliveredSince(PEER, 'cg-a', Date.now())).toBe(true);
    expect(deliveries.deliveredSince(PEER, 'cg-empty', Date.now())).toBe(false);
    await coordinator.close();
    expect(deliveries.deliveredSince(PEER, 'cg-a', Date.now())).toBe(false);
  });

  it('counts what the peer owner keeps and what a transfer beside it keeps, each for its own graph', async () => {
    const deliveries = new SharedMemoryPeerDeliveries();
    const coordinator = new SelectedSwmMetaTransferCoordinator({ deliveries });
    const createFetcher = resumingFetcherFactory();
    const busy = heldTransfer();
    try {
      // cg-a keeps a prefix on the peer owner. cg-b then holds that owner, and
      // cg-c runs beside it and keeps a prefix there.
      await coordinator.run(PEER, createFetcher, (fetcher) => fetcher.strategy.fetch(metadataRequest('cg-a')), ['cg-a']);
      const busyRun = coordinator.run(PEER, createFetcher, busy.operation, ['cg-b']);
      await settle();
      await coordinator.run(PEER, createFetcher, (fetcher) => fetcher.strategy.fetch(metadataRequest('cg-c')), ['cg-c']);
      expect(createFetcher).toHaveBeenCalledTimes(2);

      expect(deliveries.deliveredSince(PEER, 'cg-a', Date.now())).toBe(true);
      expect(deliveries.deliveredSince(PEER, 'cg-c', Date.now())).toBe(true);
      // cg-b's transfer has kept nothing, and no other peer counts.
      expect(deliveries.deliveredSince(PEER, 'cg-b', Date.now())).toBe(false);
      expect(deliveries.deliveredSince('peer-two', 'cg-c', Date.now())).toBe(false);
      busy.release();
      await busyRun;
    } finally {
      busy.release();
      await coordinator.close();
    }
  });

  it('counts what an agent\'s own transfers keep in that agent\'s registry, until they close', async () => {
    const agent = Object.create(DKGAgentBase.prototype) as {
      getSelectedSwmMetaTransfers(): SelectedSwmMetaTransferCoordinator;
      closeSelectedSwmMetaTransfers(): Promise<void>;
    };
    const deliveries = sharedMemoryPeerDeliveriesFor(agent);
    await agent.getSelectedSwmMetaTransfers().run(
      PEER, resumingFetcherFactory(), (fetcher) => fetcher.strategy.fetch(metadataRequest('cg-a')), ['cg-a'],
    );

    expect(deliveries.deliveredSince(PEER, 'cg-a', Date.now())).toBe(true);
    expect(sharedMemoryPeerDeliveriesFor({}).deliveredSince(PEER, 'cg-a', Date.now())).toBe(false);
    await agent.closeSelectedSwmMetaTransfers();
    expect(deliveries.deliveredSince(PEER, 'cg-a', Date.now())).toBe(false);
  });
});
