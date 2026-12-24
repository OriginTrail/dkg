// A shared-memory phase that fails before its first page is a peer this node
// never heard from; one whose transport breaks off after the peer began to
// answer is a failed phase of a peer that answered. A catch-up's empty verdict
// lets only the first stand aside (`packages/cli/src/catchup-proof.ts`), so the
// requester has to tell the two apart. On testnet a relay-only peer on an older
// build opened the shared-memory fetch on every round and reset it before the
// first page.
import { describe, expect, it } from 'vitest';
import { MemorySyncCheckpointStore, type SyncCheckpointStore } from '../src/sync/checkpoint/state.js';
import { didSyncFailAfterAnswer, didSyncPeerRespond, isSyncTransportFailure } from '../src/sync/error-tags.js';
import { fetchSyncPages } from '../src/sync/requester/page-fetch.js';
import { runSharedMemorySync } from '../src/sync/requester/shared-memory-sync.js';
import type { SyncWorkAdmission } from '../src/sync/work-admission.js';
import type { SyncPageResult } from '../src/sync/requester/page-fetch.js';
import { ctx, noop, pageResult, quad, sharedMemoryProcessResult } from './_helpers/sync-requester-fixtures.js';

const PEER = '12D3KooWFirstPageResetPeer';
const CG = 'urn:test:new-empty-public-graph';

/** A peer that serves `pages` pages of two rows each, then resets every later request. */
function peerServing(pages: number) {
  let served = 0;
  const requestedOffsets: number[] = [];
  return {
    requestedOffsets,
    buildSyncRequest: async (_contextGraphId: string, offset: number) => {
      requestedOffsets.push(offset);
      return new TextEncoder().encode(`request-${offset}`);
    },
    send: async () => {
      if (served >= pages) throw new Error('The stream has been reset');
      served += 1;
      return new TextEncoder().encode(`page-${served}`);
    },
  };
}

function fetchPhase(
  peer: ReturnType<typeof peerServing>,
  options: {
    includeSharedMemory: boolean;
    phase?: 'meta' | 'data';
    checkpointStore?: SyncCheckpointStore;
    workAdmission?: SyncWorkAdmission;
  },
) {
  return fetchSyncPages({
    ctx,
    remotePeerId: PEER,
    contextGraphId: CG,
    includeSharedMemory: options.includeSharedMemory,
    phase: options.phase ?? 'meta',
    graphUri: `${CG}/_meta`,
    deadline: Date.now() + 60_000,
    ...(options.workAdmission ? { workAdmission: options.workAdmission } : {}),
    syncPageTimeoutMs: 5_000,
    syncRouterAttempts: 1,
    // One attempt per page: the transport's own retries are not under test.
    syncPageRetryAttempts: 1,
    // Byte-budget pagination, so a short page is not the end of the phase.
    syncPageSize: 1_000,
    syncDeniedResponse: '#DENIED',
    debugSyncProgress: false,
    protocolSync: '/dkg/10.0.2/sync',
    checkpointStore: options.checkpointStore ?? new MemorySyncCheckpointStore(),
    buildSyncRequest: peer.buildSyncRequest,
    parseAndFilter: async (nquadsText: string) => (nquadsText
      ? { quads: [quad(`urn:a:${nquadsText}`), quad(`urn:b:${nquadsText}`)], totalQuads: 2 }
      : { quads: [], totalQuads: 0 }),
    send: peer.send,
    logWarn: noop,
    logInfo: noop,
    logDebug: noop,
  });
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the phase to fail');
}

describe('a shared-memory phase that fails before or after its first page', () => {
  it('reports a reset before the first page as a transport failure of a peer that never answered', async () => {
    const peer = peerServing(0);

    const error = await rejection(fetchPhase(peer, { includeSharedMemory: true }));

    expect(peer.requestedOffsets).toEqual([0]);
    expect(isSyncTransportFailure(error)).toBe(true);
    expect(didSyncPeerRespond(error)).toBe(false);
  });

  it('reports a reset after a delivered page as a failure of a peer that answered', async () => {
    const peer = peerServing(1);

    const error = await rejection(fetchPhase(peer, { includeSharedMemory: true }));

    expect(peer.requestedOffsets).toEqual([0, 2]);
    expect(isSyncTransportFailure(error)).toBe(true);
    expect(didSyncPeerRespond(error)).toBe(true);
  });

  it('reports a reset at the start of a later round that resumed the peer\'s prefix as a peer that answered', async () => {
    // The first round's second page reset; the requester kept the responder
    // session so the next round resumes after the two rows it was served.
    const checkpointStore = new MemorySyncCheckpointStore();
    await rejection(fetchPhase(peerServing(1), { includeSharedMemory: true, checkpointStore }));
    const nextRound = peerServing(0);

    const error = await rejection(fetchPhase(nextRound, { includeSharedMemory: true, checkpointStore }));

    expect(nextRound.requestedOffsets).toEqual([2]);
    expect(isSyncTransportFailure(error)).toBe(true);
    expect(didSyncPeerRespond(error)).toBe(true);
  });

  it('leaves a durable phase that broke off after a page tagged as a plain transport failure', async () => {
    // A sub-graph lookup asks a peer again whose durable answer broke off,
    // by this tag alone; the durable classification is unchanged.
    const peer = peerServing(1);

    const error = await rejection(fetchPhase(peer, { includeSharedMemory: false }));

    expect(peer.requestedOffsets).toEqual([0, 2]);
    expect(isSyncTransportFailure(error)).toBe(true);
    expect(didSyncPeerRespond(error)).toBe(false);
    // Exact recovery still learns that the responder had answered a page.
    expect(didSyncFailAfterAnswer(error)).toBe(true);
  });

  it('notes no answer for a durable phase that reset before its first page', async () => {
    const error = await rejection(fetchPhase(peerServing(0), { includeSharedMemory: false }));

    expect(isSyncTransportFailure(error)).toBe(true);
    expect(didSyncFailAfterAnswer(error)).toBe(false);
  });
});

describe('the shared-memory requester counts each such peer once', () => {
  async function syncFrom(peer: ReturnType<typeof peerServing>) {
    return runSharedMemorySync({
      mode: { kind: 'ordinary' },
      ctx,
      remotePeerId: PEER,
      contextGraphIds: [CG],
      createContextGraphSyncDeadline: () => Date.now() + 60_000,
      fetchSyncPages: (_ctx, _peer, _cg, includeSharedMemory, phase, _graphUri, _deadline, options) => (
        fetchPhase(peer, {
          includeSharedMemory,
          phase: phase === 'data' ? 'data' : 'meta',
          workAdmission: options?.workAdmission,
        })
      ),
      processSharedMemoryBatch: async () => sharedMemoryProcessResult(),
      ensureContextGraph: async () => {},
      storeInsert: async () => {},
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      ensureOwnedMap: () => new Map(),
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });
  }

  it('as a peer it never reached when the metadata reset before its first page', async () => {
    const summary = await syncFrom(peerServing(0));

    expect(summary).toMatchObject({ failedPeers: 1, failedPhases: 0, timedOutPhases: 0 });
  });

  it('as a failed phase when the metadata reset after a delivered page', async () => {
    const summary = await syncFrom(peerServing(1));

    expect(summary).toMatchObject({ failedPeers: 0, failedPhases: 1, timedOutPhases: 0 });
  });
});

describe('the requester notes a metadata phase the peer began to answer and that then timed out', () => {
  /** Runs one round whose metadata phase ends on `meta`; a data phase would complete empty. */
  function syncEndingOn(
    meta: SyncPageResult,
    options: { readonly continuationYielded?: boolean } = {},
  ) {
    const common = {
      ctx,
      remotePeerId: PEER,
      contextGraphIds: [CG],
      createContextGraphSyncDeadline: () => Date.now() + 60_000,
      fetchSyncPages: async (
        _ctx: unknown, _peer: string, contextGraphId: string, _includeSharedMemory: boolean, phase: string,
      ) => (phase === 'meta' ? meta : pageResult(contextGraphId, phase)),
      processSharedMemoryBatch: async () => sharedMemoryProcessResult(),
      ensureContextGraph: async () => {},
      storeInsert: async () => {},
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      ensureOwnedMap: () => new Map(),
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    };
    if (options.continuationYielded === undefined) {
      // A catch-up round stops at the first phase that timed out.
      return runSharedMemorySync({ ...common, mode: { kind: 'ordinary' }, stopOnBackoffWorthyFailure: true });
    }
    return runSharedMemorySync({
      ...common,
      mode: {
        kind: 'selected-recovery',
        recoveryGuard: { signal: new AbortController().signal, assertCurrent: noop },
        // A selected transfer that kept the prefix, and yielded its turn.
        metadataFetcher: {
          fetch: async () => ({ result: meta, continuationYielded: options.continuationYielded! }),
          release: noop,
        },
      },
    });
  }

  const timedOut = (bytesReceived: number) => pageResult(CG, 'meta', {
    quads: bytesReceived > 0 ? [quad('urn:delivered')] : [],
    bytesReceived,
    nextOffset: bytesReceived > 0 ? 1 : 0,
    timedOut: true,
    completed: false,
  });

  it('when the phase stopped the round after the peer sent bytes', async () => {
    const summary = await syncEndingOn(timedOut(512));

    expect(summary.timedOutPhases).toBe(1);
    expect(summary.interruptedAnswerPhases).toBe(1);
  });

  it('when the phase yielded its kept prefix after the peer sent bytes', async () => {
    const summary = await syncEndingOn(timedOut(512), { continuationYielded: true });

    expect(summary.metadataContinuationYields).toBe(1);
    expect(summary.interruptedAnswerPhases).toBe(1);
  });

  it.each([
    ['stopped the round', undefined],
    ['yielded its turn', true],
  ] as const)('not when the phase %s before any byte arrived', async (_label, continuationYielded) => {
    const summary = await syncEndingOn(
      timedOut(0),
      continuationYielded === undefined ? {} : { continuationYielded },
    );

    expect(summary.interruptedAnswerPhases).toBeUndefined();
  });
});
