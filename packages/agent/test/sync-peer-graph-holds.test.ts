import { describe, expect, it, vi } from 'vitest';
import { toSyncTransportFailureError } from '../src/sync/error-tags.js';
import { readSyncNotServableReply } from '../src/sync/error-tags.js';
import { formatSyncNotServable } from '../src/sync/not-servable.js';
import { sendSyncRequest } from '../src/p2p/sync-transport.js';
import {
  describeSyncPeerGraphHold,
  trackSyncWalk,
  syncPeerGraphHoldScope,
  syncPeerGraphHoldsFor,
  SyncPeerGraphHeldError,
  SyncPeerGraphHolds,
  SYNC_PEER_GRAPH_HOLD_BASE_MS,
  SYNC_PEER_GRAPH_HOLD_JITTER,
  SYNC_PEER_GRAPH_HOLD_MAX_MS,
  type SyncPeerGraphHold,
} from '../src/sync/requester/peer-graph-holds.js';
import { isKnownRetryableSyncTransportInterruption, isSyncBackoffWorthyError } from '../src/sync/error-tags.js';

/**
 * A peer that cannot serve one whole-graph fetch is held for that fetch only:
 * the hold grows with each consecutive refusal up to a cap, ends by itself, and
 * clears once the fetch completes from that peer.
 */

const PEER = '12D3KooWHoldsTestResponderPeerAAAAAAAA';
const OTHER_PEER = '12D3KooWHoldsTestResponderPeerBBBBBBBB';
const META = 'meta';

function holds(random = 0) {
  let now = 5_000_000;
  const ledger = new SyncPeerGraphHolds({ now: () => now, random: () => random });
  return { ledger, now: () => now, advance: (ms: number) => { now += ms; } };
}

function observeSyncPageFetch(
  ledger: SyncPeerGraphHolds, fetch: { peerId: string; contextGraphId: string; scope: string | undefined },
  promise: Promise<{ completed: boolean }>, report: (hold: SyncPeerGraphHold) => void,
) {
  return trackSyncWalk(ledger, fetch.peerId, fetch.contextGraphId, {
    includeSharedMemory: fetch.scope === undefined, phase: fetch.scope ?? 'meta',
  }, report).observe(promise);
}

describe('per-peer graph holds', () => {
  it('holds one graph for one peer and leaves other graphs and peers alone', () => {
    const { ledger, now } = holds();
    const hold = ledger.refused({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline' });
    expect(hold).toEqual({
      peerId: PEER,
      contextGraphId: 'big',
      scope: META, phase: META, selection: 'full', stage: 'walk',
      reason: 'store-deadline',
      refusals: 1,
      heldUntil: now() + SYNC_PEER_GRAPH_HOLD_BASE_MS,
    });
    expect(ledger.current({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' })).toEqual(hold);
    expect(ledger.current({ peerId: PEER, contextGraphId: 'small', phase: 'meta', selection: 'full', stage: 'walk' })).toBeUndefined();
    expect(ledger.current({ peerId: OTHER_PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' })).toBeUndefined();
    // Another fetch of the same graph from the same peer is not held either.
    expect(ledger.current({ peerId: PEER, contextGraphId: 'big', phase: 'data', selection: 'full', stage: 'continuation' })).toBeUndefined();
    expect(ledger.snapshot()).toEqual([hold]);
  });

  it('names the fetches a hold applies to, and none for the others', () => {
    const wholeGraph = { includeSharedMemory: false, phase: 'meta' };
    expect(syncPeerGraphHoldScope(wholeGraph)).toEqual({ phase: 'meta', selection: 'full' });
    expect(syncPeerGraphHoldScope({ ...wholeGraph, phase: 'data' })).toEqual({ phase: 'data', selection: 'full' });
    expect(syncPeerGraphHoldScope({ ...wholeGraph, sinceBatchId: '7' })).toEqual({ phase: 'meta', selection: 'batch' });
    expect(syncPeerGraphHoldScope({ ...wholeGraph, includeSharedMemory: true })).toBeUndefined();
    expect(syncPeerGraphHoldScope({ ...wholeGraph, assetUals: ['did:dkg:x/0x1/1'] })).toBeUndefined();
    expect(syncPeerGraphHoldScope({ ...wholeGraph, recovery: true })).toBeUndefined();
  });

  it('ends by itself, and doubles up to the cap while the peer keeps refusing', () => {
    const { ledger, now, advance } = holds();
    const periods: number[] = [];
    for (let refusal = 1; refusal <= 5; refusal += 1) {
      const hold = ledger.refused({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline' })!;
      expect(hold.refusals).toBe(refusal);
      periods.push(hold.heldUntil - now());
      advance(hold.heldUntil - now() - 1);
      expect(ledger.current({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' })).toEqual(hold);
      advance(1);
      // The hold is over: the fetch is sent again.
      expect(ledger.current({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' })).toBeUndefined();
      expect(ledger.snapshot()).toEqual([]);
    }
    expect(periods).toEqual([
      SYNC_PEER_GRAPH_HOLD_BASE_MS,
      2 * SYNC_PEER_GRAPH_HOLD_BASE_MS,
      4 * SYNC_PEER_GRAPH_HOLD_BASE_MS,
      SYNC_PEER_GRAPH_HOLD_MAX_MS,
      SYNC_PEER_GRAPH_HOLD_MAX_MS,
    ]);
  });

  it('starts over once the graph syncs from the peer', () => {
    const { ledger, now, advance } = holds();
    ledger.refused({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline' });
    advance(SYNC_PEER_GRAPH_HOLD_BASE_MS);
    ledger.refused({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline' });
    ledger.begin({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' }).served();
    expect(ledger.current({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' })).toBeUndefined();
    const hold = ledger.refused({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'too-large' })!;
    expect(hold.refusals).toBe(1);
    expect(hold.heldUntil - now()).toBe(SYNC_PEER_GRAPH_HOLD_BASE_MS);
  });

  it('treats a refusal that arrives during a hold as the same refusal', () => {
    const { ledger, advance } = holds();
    const first = ledger.refused({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline' })!;
    advance(1_000);
    expect(ledger.refused({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline' })).toBeUndefined();
    expect(ledger.snapshot()).toEqual([first]);
  });

  describe('asking before the hold ends', () => {
    const fetch = { peerId: PEER, contextGraphId: 'big', phase: 'data', selection: 'full', stage: 'start' } as const;
    const refuse = (admission: ReturnType<SyncPeerGraphHolds['begin']>) => {
      admission.failed(toSyncTransportFailureError(new Error(formatSyncNotServable('store-deadline', 1_000))));
    };

    it('lets a catch-up of the user ask once a minute, and goes on to the same end if the peer refuses again', () => {
      const { ledger, advance } = holds();
      const hold = ledger.refused(fetch, { reason: 'store-deadline' })!;
      const user = () => ledger.begin(fetch, undefined, true);
      expect(ledger.begin(fetch).held).toBeInstanceOf(SyncPeerGraphHeldError);

      const asked = user();
      expect(asked.held).toBeUndefined();
      expect(() => asked.assertAvailable()).not.toThrow();
      refuse(asked);
      // Neither longer nor counted as one more of the rounds that double it.
      expect(ledger.current(fetch)).toMatchObject({ refusals: 1, heldUntil: hold.heldUntil });
      expect(user().held).toBeInstanceOf(SyncPeerGraphHeldError);
      advance(59_999);
      expect(user().held).toBeInstanceOf(SyncPeerGraphHeldError);
      advance(1);
      expect(user().held).toBeUndefined();
    });

    it('asks a peer again that has a new connection, and no other one', () => {
      const { ledger } = holds();
      ledger.refused(fetch, { reason: 'store-deadline' });
      ledger.refused({ ...fetch, stage: 'continuation' }, { reason: 'store-deadline' });
      ledger.refused({ ...fetch, peerId: OTHER_PEER }, { reason: 'store-deadline' });
      ledger.peerConnected(PEER);
      expect(ledger.snapshot().map(({ peerId }) => peerId)).toEqual([OTHER_PEER]);
      refuse(ledger.begin(fetch));
      expect(ledger.current(fetch)).toMatchObject({ refusals: 1 });
      // A connection that comes and goes does not lift it again within the minute.
      ledger.peerConnected(PEER);
      expect(ledger.current(fetch)).toBeDefined();
    });

    it('forgets the refusals once the peer serves', () => {
      const { ledger } = holds();
      ledger.refused(fetch, { reason: 'store-deadline' });
      ledger.begin(fetch, undefined, true).served();
      expect(ledger.refused(fetch, { reason: 'store-deadline' })).toMatchObject({ refusals: 1 });
    });
  });

  it('honours the time the responder asks for, up to its own cap', () => {
    const { ledger, now } = holds();
    const longer = ledger.refused({ peerId: PEER, contextGraphId: 'a', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline', retryAfterMs: 25 * 60_000 })!;
    expect(longer.heldUntil - now()).toBe(25 * 60_000);
    const shorter = ledger.refused({ peerId: PEER, contextGraphId: 'b', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline', retryAfterMs: 1_000 })!;
    expect(shorter.heldUntil - now()).toBe(SYNC_PEER_GRAPH_HOLD_BASE_MS);
    const absurd = ledger.refused({ peerId: PEER, contextGraphId: 'c', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline', retryAfterMs: 10 ** 11 })!;
    expect(absurd.heldUntil - now()).toBe(SYNC_PEER_GRAPH_HOLD_MAX_MS);
  });

  it('only ever lengthens a hold with jitter', () => {
    const { ledger, now } = holds(1);
    const hold = ledger.refused({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline' })!;
    expect(hold.heldUntil - now()).toBe(SYNC_PEER_GRAPH_HOLD_BASE_MS * (1 + SYNC_PEER_GRAPH_HOLD_JITTER));
  });

  it('forgets a hold that was not followed by another attempt within a whole cap', () => {
    const { ledger, advance } = holds();
    ledger.refused({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline' });
    advance(SYNC_PEER_GRAPH_HOLD_BASE_MS + SYNC_PEER_GRAPH_HOLD_MAX_MS);
    // Any later refusal prunes the stale record.
    ledger.refused({ peerId: PEER, contextGraphId: 'another', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline' });
    expect(ledger.refused({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline' })!.refusals).toBe(1);
  });

  it('stays bounded: the oldest hold is dropped once more are recorded than it keeps', () => {
    const { ledger } = holds();
    for (let index = 0; index <= 4_096; index += 1) {
      ledger.refused({ peerId: PEER, contextGraphId: `graph-${index}`, phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline' });
    }
    expect(ledger.snapshot()).toHaveLength(4_096);
    expect(ledger.current({ peerId: PEER, contextGraphId: 'graph-0', phase: 'meta', selection: 'full', stage: 'walk' })).toBeUndefined();
    expect(ledger.current({ peerId: PEER, contextGraphId: 'graph-1', phase: 'meta', selection: 'full', stage: 'walk' })).toBeDefined();
    expect(ledger.current({ peerId: PEER, contextGraphId: 'graph-4096', phase: 'meta', selection: 'full', stage: 'walk' })).toBeDefined();
  });

  it('keeps one ledger per agent object', () => {
    const agent = {};
    expect(syncPeerGraphHoldsFor(agent)).toBe(syncPeerGraphHoldsFor(agent));
    expect(syncPeerGraphHoldsFor({})).not.toBe(syncPeerGraphHoldsFor(agent));
  });

  it('describes a hold for the log without the full peer id', () => {
    const { ledger, now } = holds();
    const hold = ledger.refused({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline' })!;
    expect(describeSyncPeerGraphHold(hold, now())).toBe(
      `Context graph "big" (meta) is not syncable from peer ${PEER.slice(-8)} right now `
      + '(store-deadline, 1 in a row); asking again in about 10 min',
    );
  });

  it('fails a held fetch with an error nothing reads as a peer or transport failure', () => {
    const { ledger, now } = holds();
    const hold = ledger.refused({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline' })!;
    const error = new SyncPeerGraphHeldError(hold, now());
    expect(error.name).toBe('SyncPeerGraphHeldError');
    expect(error.hold).toBe(hold);
    expect(error.message).toBe(`not sent: ${describeSyncPeerGraphHold(hold, now())}`);
    // Neither a reason to back the whole peer off nor an interruption to retry.
    expect(isSyncBackoffWorthyError(error)).toBe(false);
    expect(isKnownRetryableSyncTransportInterruption(error)).toBe(false);
    expect(readSyncNotServableReply(error)).toBeNull();
  });
});

/** A failure as the transport hands it up: the peer's reply to a request that was sent. */
function replied(text: string): Error {
  return toSyncTransportFailureError(new Error(text));
}

describe('page fetch outcomes feed the holds', () => {
  const wholeGraph = { peerId: PEER, contextGraphId: 'big', scope: META };

  it('holds the graph when a whole-graph durable fetch is refused as not servable', async () => {
    const { ledger } = holds();
    const reported: SyncPeerGraphHold[] = [];
    await observeSyncPageFetch(
      ledger,
      wholeGraph,
      Promise.reject(replied(formatSyncNotServable('store-deadline', 20 * 60_000))),
      (hold) => reported.push(hold),
    );
    expect(ledger.current({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' })).toBeDefined();
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({ scope: META, reason: 'store-deadline', refusals: 1 });
  });

  it('holds the graph on the plain store-deadline text of a responder without the reply', async () => {
    const { ledger } = holds();
    const onHold = vi.fn();
    await observeSyncPageFetch(
      ledger,
      wholeGraph,
      Promise.reject(replied('oxigraph-server query exceeded its store deadline after 30000ms')),
      onHold,
    );
    expect(ledger.current({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' })).toBeDefined();
    expect(onHold).toHaveBeenCalledTimes(1);
  });

  it('reads the reply only from a failure that came back from the peer', async () => {
    const { ledger } = holds();
    const onHold = vi.fn();
    // The same words from this node's own store, met while building a request.
    const local = new Error('oxigraph-server query exceeded its store deadline after 30000ms');
    expect(readSyncNotServableReply(local)).toBeNull();
    const legacy = replied(local.message);
    expect(readSyncNotServableReply(legacy)).toEqual({ reason: 'store-deadline' });
    expect(isSyncBackoffWorthyError(legacy)).toBe(false);
    expect(isKnownRetryableSyncTransportInterruption(legacy)).toBe(false);
    expect(isSyncBackoffWorthyError(replied('stream reset'))).toBe(true);
    await observeSyncPageFetch(ledger, wholeGraph, Promise.reject(local), onHold);
    expect(ledger.snapshot()).toEqual([]);
    expect(onHold).not.toHaveBeenCalled();
  });

  it('probes only a live delta prefix once and backs off on another refusal', async () => {
    const { ledger, advance, now } = holds();
    const scope = 'data from a batch id';
    const observe = (walk: string, remaining: number, hint: number | null = 60_000) => ledger.refused(
      { peerId: PEER, contextGraphId: 'big', phase: 'data', selection: walk === scope ? 'batch' : 'full', stage: 'continuation' },
      { reason: 'store-deadline', ...(hint !== null && { retryAfterMs: hint }) }, now() + remaining,
    );
    await observe('data', 600_000);
    expect(ledger.current({ peerId: PEER, contextGraphId: 'big', phase: 'data', selection: 'full', stage: 'continuation' })?.heldUntil).toBe(now() + 600_000);
    await observe(scope, 600_000, null);
    expect(ledger.current({ peerId: PEER, contextGraphId: 'big', phase: 'data', selection: 'batch', stage: 'continuation' })?.heldUntil).toBe(now() + 600_000);
    expect(ledger.current({ peerId: PEER, contextGraphId: 'big', phase: 'data', selection: 'batch', stage: 'start' })).toBeUndefined();
    ledger.begin({ peerId: PEER, contextGraphId: 'big', phase: 'data', selection: 'batch', stage: 'continuation' }).served();
    await observe(scope, 595_000, 599_990);
    expect(ledger.current({ peerId: PEER, contextGraphId: 'big', phase: 'data', selection: 'batch', stage: 'continuation' })?.heldUntil).toBe(now() + 600_000);
    ledger.begin({ peerId: PEER, contextGraphId: 'big', phase: 'data', selection: 'batch', stage: 'continuation' }).served();
    await observe(scope, 600_000);
    expect(ledger.current({ peerId: PEER, contextGraphId: 'big', phase: 'data', selection: 'batch', stage: 'continuation' })?.heldUntil).toBe(now() + 60_000);
    advance(60_000);
    await observe(scope, 540_000);
    expect(ledger.current({ peerId: PEER, contextGraphId: 'big', phase: 'data', selection: 'batch', stage: 'continuation' })?.heldUntil).toBe(now() + 1_200_000);
  });

  it('never rejects, even when reporting the hold throws', async () => {
    const { ledger } = holds();
    await expect(observeSyncPageFetch(
      ledger,
      wholeGraph,
      Promise.reject(replied(formatSyncNotServable('too-large', 1))),
      () => { throw new Error('logger failed'); },
    )).resolves.toBeUndefined();
    expect(ledger.current({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' })).toBeDefined();
  });

  it('ignores other failures, and fetches that holds do not apply to', async () => {
    const { ledger } = holds();
    const onHold = vi.fn();
    await observeSyncPageFetch(ledger, wholeGraph, Promise.reject(replied('request timeout')), onHold);
    await expect(observeSyncPageFetch(
      ledger,
      { ...wholeGraph, scope: undefined },
      Promise.reject(replied(formatSyncNotServable('store-deadline', 1))),
      onHold,
    )).resolves.toBeUndefined();
    expect(ledger.snapshot()).toEqual([]);
    expect(onHold).not.toHaveBeenCalled();
  });

  it('clears the hold when that same fetch completes, and only then', async () => {
    const { ledger, advance } = holds();
    ledger.refused({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline' });
    advance(SYNC_PEER_GRAPH_HOLD_BASE_MS);
    const onHold = vi.fn();
    // Another fetch of the graph completing, or this one ending incomplete,
    // says nothing about the walk that was refused.
    await observeSyncPageFetch(ledger, { ...wholeGraph, scope: 'data' }, Promise.resolve({ completed: true }), onHold);
    await observeSyncPageFetch(ledger, wholeGraph, Promise.resolve({ completed: false }), onHold);
    expect(ledger.refused({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline' })!.refusals).toBe(2);
    advance(2 * SYNC_PEER_GRAPH_HOLD_BASE_MS);
    await observeSyncPageFetch(ledger, wholeGraph, Promise.resolve({ completed: true }), onHold);
    expect(ledger.refused({ peerId: PEER, contextGraphId: 'big', phase: 'meta', selection: 'full', stage: 'walk' }, { reason: 'store-deadline' })!.refusals).toBe(1);
  });
});

describe('a not-servable reply is not retried within the fetch', () => {
  const request = (send: Parameters<typeof sendSyncRequest>[0]['send'], onRetry = vi.fn()) => sendSyncRequest({
    remotePeerId: PEER,
    timeoutMs: 1_000,
    retryAttempts: 3,
    contextGraphId: 'big',
    offset: 0,
    requestFactory: async () => new Uint8Array([1]),
    send,
    protocolId: '/dkg/10.0.2/sync',
    onRetry,
    plane: 'durable',
    phase: 'meta',
  });

  it('sends the request once when the responder says it cannot serve it', async () => {
    const send = vi.fn(async () => { throw new Error(formatSyncNotServable('store-deadline', 600_000)); });
    const onRetry = vi.fn();
    await expect(request(send, onRetry)).rejects.toThrow(/request not servable/);
    expect(send).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('sends the request once on the plain store-deadline text', async () => {
    const send = vi.fn(async () => {
      throw new Error('oxigraph-server query exceeded its store deadline after 30000ms');
    });
    await expect(request(send)).rejects.toThrow(/store deadline/);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('still retries a failure of its own request building that carries the same words', async () => {
    const send = vi.fn(async () => new Uint8Array([2]));
    let builds = 0;
    const result = sendSyncRequest({
      remotePeerId: PEER,
      timeoutMs: 1_000,
      retryAttempts: 2,
      contextGraphId: 'big',
      offset: 0,
      requestFactory: async () => {
        builds += 1;
        if (builds === 1) throw new Error('oxigraph-server query exceeded its store deadline after 30000ms');
        return new Uint8Array([1]);
      },
      send,
      protocolId: '/dkg/10.0.2/sync',
      onRetry: vi.fn(),
      plane: 'durable',
      phase: 'meta',
    });
    await expect(result).resolves.toEqual(new Uint8Array([2]));
    expect(builds).toBe(2);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('still retries an ordinary busy responder', async () => {
    let calls = 0;
    const send = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('sync responder queue wait exceeded');
      return new Uint8Array([2]);
    });
    await expect(request(send)).resolves.toEqual(new Uint8Array([2]));
    expect(send).toHaveBeenCalledTimes(2);
  });
});
