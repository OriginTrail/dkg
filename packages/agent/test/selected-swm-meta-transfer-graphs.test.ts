// One peer, several Context Graphs. A transfer waits only for the earlier
// transfers of its peer that share a graph with it: one graph's transfer that
// stalls on a peer no longer holds the next graph's transfer to that peer, as
// a testnet catch-up met it when a peer's stream for one graph hung 82 s
// before it reset.
import { describe, expect, it, vi } from 'vitest';
import type { OperationContext } from '@origintrail-official/dkg-core';
import { createSelectedSwmMetaFetcher } from '../src/sync/selected-swm-meta-fetcher.js';
import { SelectedSwmMetaTransferCoordinator } from '../src/sync/selected-swm-meta-transfer-coordinator.js';
import { createSelectedSwmMetaRetentionBudget } from '../src/sync/selected-swm-meta-budget.js';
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

  it('runs beside a busy peer owner on a fetcher of its own, and leaves no prefix behind it', async () => {
    const deleteCheckpoint = vi.fn();
    const coordinator = new SelectedSwmMetaTransferCoordinator();
    const createFetcher = fetcherFactory(deleteCheckpoint);
    const busy = heldTransfer();
    const request = (contextGraphId: string) => ({
      ctx: { operationId: 'graphs-test', operationName: 'sync' } as OperationContext,
      remotePeerId: PEER,
      contextGraphId,
      graphUri: 'urn:meta',
      deadline: Date.now() + 1_000,
      workAdmission: UNRESTRICTED_SYNC_WORK,
    });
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
      expect(besideFetcher?.continuation('cg-b').progress).toBeUndefined();
      expect(deleteCheckpoint).toHaveBeenCalledWith('cg-b:checkpoint');
      expect(deleteCheckpoint).not.toHaveBeenCalledWith('cg-a:checkpoint');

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
