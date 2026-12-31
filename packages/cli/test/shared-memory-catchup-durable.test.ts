import { describe, expect, it, vi } from 'vitest';
import { PROTOCOL_NETWORK_IDENTITY, PROTOCOL_SYNC, PROTOCOL_SYNC_POOLED } from '@origintrail-official/dkg-core';
import { handleMemoryRoutes } from '../src/daemon/routes/memory.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import {
  type DurableSyncResult,
} from '@origintrail-official/dkg-agent';
import { requestAuthentication } from './_helpers/request-authentication.js';

function fakeRes() {
  const res: any = { statusCode: 0, body: '', headers: {} as Record<string, string>, writableEnded: false };
  res.writeHead = (status: number, headers?: Record<string, string>) => {
    res.statusCode = status;
    if (headers) Object.assign(res.headers, headers);
  };
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; };
  res.end = (body: string) => {
    res.body = body;
    res.writableEnded = true;
  };
  return res;
}

function fakeReq(body: unknown) {
  return {
    method: 'POST',
    headers: {},
    __dkgPrebufferedBody: Buffer.from(JSON.stringify(body)),
  } as any;
}

function buildCatchupCtx(body: unknown, agent: Record<string, any>, path = '/api/shared-memory/catchup') {
  const res = fakeRes();
  const url = new URL(`http://127.0.0.1${path}`);
  const ctx = {
    req: fakeReq(body),
    res,
    agent,
    path: url.pathname,
    url,
    authentication: requestAuthentication({ kind: 'anonymous' }),
  } as unknown as RequestContext;
  return { ctx, res };
}

function detailedDurableResult(overrides: Partial<DurableSyncResult> = {}): DurableSyncResult {
  return {
    insertedTriples: 0,
    complete: true,
    fetchedMetaTriples: 0,
    fetchedDataTriples: 0,
    insertedMetaTriples: 0,
    insertedDataTriples: 0,
    bytesReceived: 0,
    resumedPhases: 0,
    timedOutPhases: 0,
    completedPhases: 2,
    checkpointAdvances: 0,
    deniedPhases: 0,
    emptyResponses: 0,
    metaOnlyResponses: 0,
    verifiedPrivateOnlyResponses: 0,
    dataRejectedMissingMeta: 0,
    rejectedKcs: 0,
    failedPeers: 0,
    failedPhases: 0,
    backoffWorthyFailures: 0,
    deferredBackpressure: 0,
    ...overrides,
  };
}

describe('POST /api/shared-memory/catchup durable leg', () => {
  it('returns a retryable 503 when no connected peer can attempt durable catchup', async () => {
    const agent = {
      peerId: 'self-peer',
      node: { libp2p: { getConnections: vi.fn(() => []) } },
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => false),
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: 'durable-no-peer-cg',
        includeSharedMemory: false,
        includeDurable: true,
        hostCatchupFallback: false,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toMatchObject({
      ok: false,
      retryable: true,
      errorCode: 'DURABLE_CATCHUP_NO_ELIGIBLE_PEERS',
      durableComplete: false,
      peersAttempted: 0,
      totalDurableInsertedTriples: 0,
      results: [],
    });
    expect(agent.getPeerProtocols).not.toHaveBeenCalled();
  });

  it('probes an explicit durable peer even when its protocol advertisement is absent', async () => {
    const cgId = 'explicit-durable-probe-cg';
    const peerId = 'peer-live-with-stale-identify';
    const syncFromPeerDetailed = vi.fn(async () => detailedDurableResult({
      insertedTriples: 23,
      insertedDataTriples: 20,
      insertedMetaTriples: 3,
      complete: true,
    }));
    const agent = {
      peerId: 'self-peer',
      getPeerProtocols: vi.fn(async () => []),
      isPrivateContextGraph: vi.fn(async () => false),
      syncFromPeerDetailed,
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: cgId,
        peerId,
        includeSharedMemory: false,
        includeDurable: true,
        hostCatchupFallback: false,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(200);
    expect(agent.getPeerProtocols).not.toHaveBeenCalled();
    expect(syncFromPeerDetailed).toHaveBeenCalledWith(
      peerId,
      [cgId],
      undefined,
      undefined,
      undefined,
      {
        onAtomicCommitStarted: expect.any(Function),
        totalTimeoutMs: 109_000,
        signal: expect.any(AbortSignal),
      },
    );
    expect(JSON.parse(res.body)).toMatchObject({
      ok: true,
      durableComplete: true,
      peersAttempted: 1,
      totalDurableInsertedTriples: 23,
      results: [{
        peerId,
        durableInsertedTriples: 23,
        durableComplete: true,
      }],
      perContextGraph: [{
        contextGraphId: cgId,
        durableComplete: true,
        perPeer: [{
          peerId,
          durableInsertedTriples: 23,
          durableComplete: true,
          durableDiagnostics: {
            insertedDataTriples: 20,
            insertedMetaTriples: 3,
          },
        }],
      }],
    });
  });

  it('still filters an implicitly enumerated durable peer without sync advertisement', async () => {
    const cgId = 'implicit-unsupported-durable-cg';
    const peerId = 'peer-legacy';
    const syncFromPeerDetailed = vi.fn();
    const agent = {
      peerId: 'self-peer',
      node: {
        libp2p: {
          getConnections: () => [{
            remotePeer: { toString: () => peerId },
          }],
        },
      },
      getPeerProtocols: vi.fn(async () => []),
      isPrivateContextGraph: vi.fn(async () => false),
      syncFromPeerDetailed,
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: cgId,
        includeSharedMemory: false,
        includeDurable: true,
        hostCatchupFallback: false,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(503);
    expect(agent.getPeerProtocols).toHaveBeenCalledWith(peerId);
    expect(syncFromPeerDetailed).not.toHaveBeenCalled();
    expect(JSON.parse(res.body)).toMatchObject({
      ok: false,
      retryable: true,
      errorCode: 'DURABLE_CATCHUP_NO_ELIGIBLE_PEERS',
      durableComplete: false,
      peersAttempted: 0,
    });
  });

  it('keeps an implicitly enumerated durable peer that advertises only the pooled sync id (#2822)', async () => {
    const cgId = 'implicit-pooled-durable-cg';
    const peerId = 'peer-pooled-only';
    const syncFromPeerDetailed = vi.fn(async () => detailedDurableResult({
      insertedTriples: 4,
      insertedDataTriples: 4,
      complete: true,
    }));
    const agent = {
      peerId: 'self-peer',
      node: {
        libp2p: {
          getConnections: () => [{
            remotePeer: { toString: () => peerId },
          }],
        },
      },
      // Stale identify: the peer's later pooled pulls merged only the pooled id.
      getPeerProtocols: vi.fn(async () => [PROTOCOL_NETWORK_IDENTITY, PROTOCOL_SYNC_POOLED]),
      isPrivateContextGraph: vi.fn(async () => false),
      syncFromPeerDetailed,
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: cgId,
        includeSharedMemory: false,
        includeDurable: true,
        hostCatchupFallback: false,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(200);
    expect(agent.getPeerProtocols).toHaveBeenCalledWith(peerId);
    expect(syncFromPeerDetailed).toHaveBeenCalledOnce();
    expect(syncFromPeerDetailed.mock.calls[0]?.[0]).toBe(peerId);
    expect(JSON.parse(res.body)).toMatchObject({
      ok: true,
      durableComplete: true,
      peersAttempted: 1,
      totalDurableInsertedTriples: 4,
    });
  });

  it('routes every durable candidate through one graph recovery owner without double counting', async () => {
    const cgId = 'coordinated-durable-cg';
    const peerA = 'peer-a';
    const peerB = 'peer-b';
    const peerAResult = detailedDurableResult({
      insertedTriples: 10,
      insertedDataTriples: 10,
      complete: false,
      checkpointAdvances: 1,
    });
    const peerBResult = detailedDurableResult({
      insertedTriples: 20,
      insertedDataTriples: 20,
      complete: true,
      checkpointAdvances: 1,
    });
    const aggregateResult = detailedDurableResult({
      insertedTriples: 30,
      insertedDataTriples: 30,
      complete: true,
      checkpointAdvances: 2,
    });
    const syncDurableRecoveryContextGraph = vi.fn(async () => ({
      outcome: 'terminal',
      result: aggregateResult,
      peerResults: [
        { peerId: peerA, result: peerAResult },
        { peerId: peerB, result: peerBResult },
      ],
      slices: 2,
      peerId: peerB,
      safeOffset: 30,
    }));
    const syncFromPeerDetailed = vi.fn();
    const agent = {
      peerId: 'self-peer',
      node: {
        libp2p: {
          getConnections: () => [peerA, peerB].map((peerId) => ({
            remotePeer: { toString: () => peerId },
          })),
        },
      },
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => false),
      syncDurableRecoveryContextGraph,
      syncFromPeerDetailed,
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: cgId,
        includeSharedMemory: false,
        includeDurable: true,
        hostCatchupFallback: false,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(syncDurableRecoveryContextGraph).toHaveBeenCalledTimes(1);
    expect(syncDurableRecoveryContextGraph).toHaveBeenCalledWith(cgId, {
      candidatePeerIds: [peerA, peerB],
      restrictToCandidatePeerIds: true,
      candidatesAreSyncCapable: true,
      callerWaits: true,
    });
    expect(syncFromPeerDetailed).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      ok: true,
      durableComplete: true,
      peersAttempted: 2,
      totalDurableInsertedTriples: 30,
      results: [
        {
          peerId: peerA,
          durableInsertedTriples: 10,
          durableComplete: false,
        },
        {
          peerId: peerB,
          durableInsertedTriples: 20,
          durableComplete: true,
        },
      ],
      perContextGraph: [{
        contextGraphId: cgId,
        durableInsertedTriples: 30,
        durableComplete: true,
      }],
    });
  });

  it('supports durable-only recovery without starting either SWM catchup path', async () => {
    const cgId = 'private-durable-only-cg';
    const peerId = 'peer-curator';
    const syncSharedMemoryFromPeerDetailed = vi.fn();
    const syncSharedMemoryFromPeer = vi.fn();
    const catchupSwmFromConnectedHosts = vi.fn();
    const syncFromPeer = vi.fn(async () => 19);
    const agent = {
      peerId: 'self-peer',
      canUseSharedMemoryForContextGraph: vi.fn(async () => true),
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => true),
      resolveCuratorPeerIdsForCg: vi.fn(async () => ({
        curatorIsLocal: false,
        peerIds: [peerId],
      })),
      syncSharedMemoryFromPeerDetailed,
      syncSharedMemoryFromPeer,
      catchupSwmFromConnectedHosts,
      syncFromPeer,
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: cgId,
        peerId,
        includeSharedMemory: false,
        includeDurable: true,
        perPeerDurableBudgetMs: 300_000,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(200);
    expect(agent.canUseSharedMemoryForContextGraph).not.toHaveBeenCalled();
    expect(syncSharedMemoryFromPeerDetailed).not.toHaveBeenCalled();
    expect(syncSharedMemoryFromPeer).not.toHaveBeenCalled();
    expect(catchupSwmFromConnectedHosts).not.toHaveBeenCalled();
    expect(syncFromPeer).toHaveBeenCalledTimes(1);
    expect(syncFromPeer).toHaveBeenCalledWith(
      peerId,
      [cgId],
      undefined,
      undefined,
      {
        totalTimeoutMs: 299_000,
        signal: expect.any(AbortSignal),
      },
    );

    const body = JSON.parse(res.body);
    expect(body.includeSharedMemory).toBe(false);
    expect(body.includeDurable).toBe(true);
    expect(body.totalInsertedTriples).toBe(0);
    expect(body.totalDurableInsertedTriples).toBe(19);
    expect(body.hostCatchup).toEqual({
      ranFallback: false,
      triggeredForContextGraphIds: [],
      appliedTotal: 0,
      appliedEnvelopes: 0,
      perContextGraph: [],
    });
  });

  it('preserves committed progress and returns 503 when a timed-out durable phase hard-fails', async () => {
    const syncFromPeer = vi.fn();
    const syncFromPeerDetailed = vi.fn(async () => detailedDurableResult({
      insertedTriples: 77_767,
      insertedMetaTriples: 570,
      insertedDataTriples: 77_197,
      fetchedMetaTriples: 1_200,
      fetchedDataTriples: 159_744,
      completedPhases: 0,
      timedOutPhases: 1,
      failedPhases: 1,
      backoffWorthyFailures: 1,
      complete: false,
    }));
    const agent = {
      peerId: 'self-peer',
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => false),
      syncFromPeer,
      syncFromPeerDetailed,
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: 'agent-blackbox-vm',
        peerId: 'peer-core',
        includeSharedMemory: false,
        includeDurable: true,
        hostCatchupFallback: false,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(503);
    expect(syncFromPeer).not.toHaveBeenCalled();
    expect(syncFromPeerDetailed).toHaveBeenCalledWith(
      'peer-core',
      ['agent-blackbox-vm'],
      undefined,
      undefined,
      undefined,
      {
        onAtomicCommitStarted: expect.any(Function),
        totalTimeoutMs: 109_000,
        signal: expect.any(AbortSignal),
      },
    );
    expect(JSON.parse(res.body)).toMatchObject({
      ok: false,
      durableComplete: false,
      totalDurableInsertedTriples: 77_767,
      results: [{
        peerId: 'peer-core',
        durableInsertedTriples: 77_767,
        durableComplete: false,
        durableError: 'Durable sync did not complete (failedPhases=1)',
      }],
      perContextGraph: [{
        contextGraphId: 'agent-blackbox-vm',
        durableComplete: false,
        perPeer: [{
          durableComplete: false,
          durableDiagnostics: {
            insertedDataTriples: 77_197,
            insertedMetaTriples: 570,
            timedOutPhases: 1,
            failedPhases: 1,
          },
        }],
      }],
    });
  });

  it.each([
    ['rejectedKcs', { rejectedKcs: 1 }],
    ['dataRejectedMissingMeta', { dataRejectedMissingMeta: 1 }],
    ['deniedPhases', { deniedPhases: 1 }],
  ] as const)('returns 503 and preserves progress for a %s hard failure', async (counter, failure) => {
    const agent = {
      peerId: 'self-peer',
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => false),
      syncFromPeerDetailed: vi.fn(async () => detailedDurableResult({
        insertedTriples: 12,
        insertedDataTriples: 10,
        insertedMetaTriples: 2,
        completedPhases: 1,
        complete: false,
        ...failure,
      })),
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: 'agent-blackbox-vm',
        peerId: 'peer-core',
        includeSharedMemory: false,
        includeDurable: true,
        hostCatchupFallback: false,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toMatchObject({
      ok: false,
      durableComplete: false,
      totalDurableInsertedTriples: 12,
      results: [{
        peerId: 'peer-core',
        durableInsertedTriples: 12,
        durableComplete: false,
        durableError: `Durable sync did not complete (${counter}=1)`,
      }],
    });
  });

  it('reports a safely checkpointed timeout as retryable incomplete progress', async () => {
    const agent = {
      peerId: 'self-peer',
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => false),
      syncFromPeerDetailed: vi.fn(async () => detailedDurableResult({
        insertedTriples: 155_858,
        insertedDataTriples: 155_000,
        insertedMetaTriples: 858,
        timedOutPhases: 1,
        completedPhases: 1,
        checkpointAdvances: 1,
        complete: false,
      })),
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: 'agent-blackbox-vm',
        peerId: 'peer-core',
        includeSharedMemory: false,
        includeDurable: true,
        hostCatchupFallback: false,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      ok: false,
      retryable: true,
      errorCode: 'DURABLE_CATCHUP_INCOMPLETE',
      durableComplete: false,
      totalDurableInsertedTriples: 155_858,
      results: [{
        peerId: 'peer-core',
        durableInsertedTriples: 155_858,
        durableComplete: false,
      }],
    });
    expect(JSON.parse(res.body).results[0].durableError).toBeUndefined();
  });

  it('returns a retryable 503 for a zero-progress incomplete durable attempt', async () => {
    const agent = {
      peerId: 'self-peer',
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => false),
      syncFromPeerDetailed: vi.fn(async () => detailedDurableResult({
        insertedTriples: 0,
        insertedDataTriples: 0,
        insertedMetaTriples: 0,
        timedOutPhases: 1,
        completedPhases: 0,
        checkpointAdvances: 0,
        complete: false,
      })),
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: 'agent-blackbox-vm',
        peerId: 'peer-core',
        includeSharedMemory: false,
        includeDurable: true,
        hostCatchupFallback: false,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toMatchObject({
      ok: false,
      retryable: true,
      errorCode: 'DURABLE_CATCHUP_ALL_PEERS_FAILED',
      durableComplete: false,
      totalDurableInsertedTriples: 0,
      results: [{
        peerId: 'peer-core',
        durableComplete: false,
        durableError: 'Durable sync did not complete (incompleteWithoutProgress=1)',
      }],
    });
  });

  it('keeps a clean bounded prefix incomplete until the explicit durable contract is terminal', async () => {
    const agent = {
      peerId: 'self-peer',
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => false),
      syncFromPeerDetailed: vi.fn(async () => detailedDurableResult({
        insertedTriples: 40_000,
        insertedDataTriples: 39_500,
        insertedMetaTriples: 500,
        completedPhases: 1,
        checkpointAdvances: 1,
        complete: false,
      })),
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: 'agent-blackbox-vm',
        peerId: 'peer-core',
        includeSharedMemory: false,
        includeDurable: true,
        hostCatchupFallback: false,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      ok: false,
      retryable: true,
      errorCode: 'DURABLE_CATCHUP_INCOMPLETE',
      durableComplete: false,
      totalDurableInsertedTriples: 40_000,
      results: [{
        peerId: 'peer-core',
        durableComplete: false,
      }],
      perContextGraph: [{
        contextGraphId: 'agent-blackbox-vm',
        durableComplete: false,
      }],
    });
  });

  it('reports a clean detailed durable result as complete at every response level', async () => {
    const agent = {
      peerId: 'self-peer',
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => false),
      syncFromPeerDetailed: vi.fn(async () => detailedDurableResult({
        insertedTriples: 42,
        insertedDataTriples: 40,
        insertedMetaTriples: 2,
        completedPhases: 2,
        checkpointAdvances: 2,
        complete: true,
      })),
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: 'agent-blackbox-vm',
        peerId: 'peer-core',
        includeSharedMemory: false,
        includeDurable: true,
        hostCatchupFallback: false,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      ok: true,
      durableComplete: true,
      totalDurableInsertedTriples: 42,
      results: [{
        peerId: 'peer-core',
        durableInsertedTriples: 42,
        durableComplete: true,
      }],
      perContextGraph: [{
        contextGraphId: 'agent-blackbox-vm',
        durableComplete: true,
        perPeer: [{
          durableComplete: true,
          durableDiagnostics: {
            insertedDataTriples: 40,
            insertedMetaTriples: 2,
            completedPhases: 2,
            checkpointAdvances: 2,
          },
        }],
      }],
    });
  });

  it('uses all-requested-CG AND semantics for durable completion', async () => {
    const peerId = 'peer-core';
    const syncFromPeerDetailed = vi.fn(async (
      _candidate: string,
      contextGraphIds: string[],
    ) => contextGraphIds[0] === 'cg-a'
      ? detailedDurableResult({
          insertedTriples: 10,
          insertedDataTriples: 8,
          insertedMetaTriples: 2,
          complete: true,
        })
      : detailedDurableResult({
          insertedTriples: 5,
          insertedDataTriples: 4,
          insertedMetaTriples: 1,
          completedPhases: 1,
          checkpointAdvances: 1,
          complete: false,
        }));
    const agent = {
      peerId: 'self-peer',
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => false),
      syncFromPeerDetailed,
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: ['cg-a', 'cg-b'],
        peerId,
        includeSharedMemory: false,
        includeDurable: true,
        hostCatchupFallback: false,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(200);
    expect(syncFromPeerDetailed).toHaveBeenCalledTimes(2);
    expect(JSON.parse(res.body)).toMatchObject({
      ok: false,
      retryable: true,
      errorCode: 'DURABLE_CATCHUP_INCOMPLETE',
      durableComplete: false,
      results: [{ peerId, durableComplete: false }],
      perContextGraph: [
        { contextGraphId: 'cg-a', durableComplete: true },
        { contextGraphId: 'cg-b', durableComplete: false },
      ],
    });
  });

  it('keeps one CG complete when a redundant peer fails', async () => {
    const peers = ['peer-complete', 'peer-failed'];
    const syncFromPeerDetailed = vi.fn(async (candidate: string) => (
      candidate === 'peer-complete'
        ? detailedDurableResult({
            insertedTriples: 10,
            insertedDataTriples: 8,
            insertedMetaTriples: 2,
            complete: true,
          })
        : detailedDurableResult({
            insertedTriples: 5,
            insertedDataTriples: 4,
            insertedMetaTriples: 1,
            completedPhases: 1,
            checkpointAdvances: 1,
            failedPhases: 1,
            complete: false,
          })
    ));
    const agent = {
      peerId: 'self-peer',
      node: {
        libp2p: {
          getConnections: () => peers.map((peerId) => ({
            remotePeer: { toString: () => peerId },
          })),
        },
      },
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => false),
      syncFromPeerDetailed,
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: 'cg-redundant-peers',
        includeSharedMemory: false,
        includeDurable: true,
        hostCatchupFallback: false,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(200);
    expect(syncFromPeerDetailed).toHaveBeenCalledTimes(2);
    expect(JSON.parse(res.body)).toMatchObject({
      ok: true,
      durableComplete: true,
      results: [
        {
          peerId: 'peer-complete',
          durableComplete: true,
        },
        {
          peerId: 'peer-failed',
          durableComplete: false,
          durableError: 'Durable sync did not complete (failedPhases=1)',
        },
      ],
      perContextGraph: [{
        contextGraphId: 'cg-redundant-peers',
        durableComplete: true,
        perPeer: [
          {
            peerId: 'peer-complete',
            durableComplete: true,
          },
          {
            peerId: 'peer-failed',
            durableComplete: false,
            durableError: 'Durable sync did not complete (failedPhases=1)',
          },
        ],
      }],
    });
  });

  it('aborts at the durable deadline but awaits an in-flight atomic commit outcome', async () => {
    vi.useFakeTimers();
    let resolveDurable!: (inserted: number) => void;
    let operationSignal: AbortSignal | undefined;
    const syncFromPeerDetailed = vi.fn((
      _peerId: string,
      _contextGraphIds: string[],
      _onPhase: undefined,
      _onAccessDenied: undefined,
      _sinceBatchIdFor: undefined,
      options: {
        signal: AbortSignal;
        onAtomicCommitStarted: (contextGraphId: string, ual: string) => void;
      },
    ) => new Promise<DurableSyncResult>((resolve) => {
      operationSignal = options.signal;
      options.onAtomicCommitStarted(
        'private-settlement-cg',
        'did:dkg:test/private-settlement',
      );
      resolveDurable = (inserted) => resolve(detailedDurableResult({
        insertedTriples: inserted,
        insertedDataTriples: inserted,
      }));
    }));
    const agent = {
      peerId: 'self-peer',
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => true),
      resolveCuratorPeerIdsForCg: vi.fn(async () => ({
        curatorIsLocal: false,
        peerIds: ['peer-curator'],
      })),
      syncFromPeerDetailed,
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: 'private-settlement-cg',
        peerId: 'peer-curator',
        includeSharedMemory: false,
        includeDurable: true,
        perPeerDurableBudgetMs: 1_000,
      },
      agent,
    );

    try {
      const request = handleMemoryRoutes(ctx);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(operationSignal?.aborted).toBe(true);
      expect(res.writableEnded).toBe(false);

      resolveDurable(23);
      await request;
      await vi.runAllTimersAsync();
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).totalDurableInsertedTriples).toBe(23);
      expect(syncFromPeerDetailed).toHaveBeenCalledWith(
        'peer-curator',
        ['private-settlement-cg'],
        undefined,
        undefined,
        undefined,
        {
          onAtomicCommitStarted: expect.any(Function),
          totalTimeoutMs: 1_000,
          signal: expect.any(AbortSignal),
        },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns a retryable 503 when every durable-only peer fails', async () => {
    const failure = new Error('All multiaddr dials failed for peer-curator');
    const agent = {
      peerId: 'self-peer',
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => true),
      resolveCuratorPeerIdsForCg: vi.fn(async () => ({
        curatorIsLocal: false,
        peerIds: ['peer-curator'],
      })),
      syncFromPeer: vi.fn(async () => { throw failure; }),
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: 'private-durable-failure-cg',
        peerId: 'peer-curator',
        includeSharedMemory: false,
        includeDurable: true,
        hostCatchupFallback: false,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(503);
    const body = JSON.parse(res.body);
    expect(body).toMatchObject({
      ok: false,
      retryable: true,
      errorCode: 'DURABLE_CATCHUP_ALL_PEERS_FAILED',
      totalDurableInsertedTriples: 0,
      results: [
        {
          peerId: 'peer-curator',
          durableInsertedTriples: 0,
          durableError: failure.message,
        },
      ],
    });
  });

  it('keeps a successful durable zero-insert no-op at HTTP 200', async () => {
    const agent = {
      peerId: 'self-peer',
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => true),
      resolveCuratorPeerIdsForCg: vi.fn(async () => ({
        curatorIsLocal: false,
        peerIds: ['peer-curator'],
      })),
      syncFromPeer: vi.fn(async () => 0),
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: 'private-durable-complete-cg',
        peerId: 'peer-curator',
        includeSharedMemory: false,
        includeDurable: true,
        hostCatchupFallback: false,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      ok: true,
      totalDurableInsertedTriples: 0,
      results: [
        {
          peerId: 'peer-curator',
          durableInsertedTriples: 0,
        },
      ],
    });
  });

  it('still runs includeDurable when SWM is not currently usable for the CG', async () => {
    const syncSharedMemoryFromPeerDetailed = vi.fn();
    const syncSharedMemoryFromPeer = vi.fn();
    const syncFromPeer = vi.fn(async () => 7);
    const agent = {
      peerId: 'self-peer',
      canUseSharedMemoryForContextGraph: vi.fn(async () => false),
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => false),
      syncSharedMemoryFromPeerDetailed,
      syncSharedMemoryFromPeer,
      syncFromPeer,
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: 'review-cg',
        peerId: 'peer-a',
        includeDurable: true,
        hostCatchupFallback: false,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(200);
    expect(syncSharedMemoryFromPeerDetailed).not.toHaveBeenCalled();
    expect(syncSharedMemoryFromPeer).not.toHaveBeenCalled();
    expect(syncFromPeer).toHaveBeenCalledTimes(1);
    expect(syncFromPeer).toHaveBeenCalledWith(
      'peer-a',
      ['review-cg'],
      undefined,
      undefined,
      {
        totalTimeoutMs: 109_000,
        signal: expect.any(AbortSignal),
      },
    );

    const body = JSON.parse(res.body);
    expect(body.totalInsertedTriples).toBe(0);
    expect(body.totalDurableInsertedTriples).toBe(7);
    expect(body.peersAttempted).toBe(1);
    expect(body.perContextGraph).toEqual([
      {
        contextGraphId: 'review-cg',
        insertedTriples: 0,
        durableInsertedTriples: 7,
        perPeer: [
          {
            peerId: 'peer-a',
            insertedTriples: 0,
            durableInsertedTriples: 7,
          },
        ],
      },
    ]);
  });

  it('filters route-selected SWM catchup peers by current protocol and private curator scope', async () => {
    const cgId = 'private-route-cg';
    const curatorPeer = 'peer-curator';
    const nonCuratorPeer = 'peer-non-curator';
    const legacyPeer = 'peer-legacy';
    const syncSharedMemoryFromPeerDetailed = vi.fn(async () => ({ insertedTriples: 5 }));
    const syncFromPeer = vi.fn();
    const agent = {
      peerId: 'self-peer',
      node: {
        libp2p: {
          getConnections: () => [curatorPeer, nonCuratorPeer, legacyPeer].map((peerId) => ({
            remotePeer: { toString: () => peerId },
          })),
        },
      },
      canUseSharedMemoryForContextGraph: vi.fn(async () => true),
      getPeerProtocols: vi.fn(async (peerId: string) => (
        peerId === legacyPeer ? ['/dkg/10.0.1/sync'] : [PROTOCOL_SYNC]
      )),
      isPrivateContextGraph: vi.fn(async () => true),
      resolveCuratorPeerIdsForCg: vi.fn(async () => ({
        curatorIsLocal: false,
        peerIds: [curatorPeer],
      })),
      syncSharedMemoryFromPeerDetailed,
      syncFromPeer,
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: cgId,
        hostCatchupFallback: false,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(200);
    expect(syncSharedMemoryFromPeerDetailed).toHaveBeenCalledTimes(1);
    expect(syncSharedMemoryFromPeerDetailed).toHaveBeenCalledWith(curatorPeer, [cgId]);
    expect(syncFromPeer).not.toHaveBeenCalled();

    const body = JSON.parse(res.body);
    expect(body.peersAttempted).toBe(1);
    expect(body.results).toEqual([
      {
        peerId: curatorPeer,
        insertedTriples: 5,
        durableInsertedTriples: 0,
      },
    ]);
    expect(body.perContextGraph).toEqual([
      {
        contextGraphId: cgId,
        insertedTriples: 5,
        durableInsertedTriples: 0,
        perPeer: [
          {
            peerId: curatorPeer,
            insertedTriples: 5,
            durableInsertedTriples: 0,
          },
        ],
      },
    ]);
  });

  it('asks the graph owner on every catch-up, whatever it answered before (#3421)', async () => {
    const cgId = '0x2222222222222222222222222222222222222222/owner-always-asked';
    const holderPeer = 'peer-holder';
    const ownerPeer = 'peer-owner';
    let connected = [holderPeer];
    // The holder serves data; the owner and the other peers answer with metadata only this time.
    const syncSharedMemoryFromPeerDetailed = vi.fn(async (peerId: string) => (peerId === holderPeer
      ? { insertedTriples: 3, insertedDataTriples: 3, fetchedDataTriples: 3, fetchedMetaTriples: 4 }
      : { insertedTriples: 304, insertedDataTriples: 0, fetchedDataTriples: 0, fetchedMetaTriples: 304 }));
    const agent = {
      peerId: 'self-peer',
      node: {
        libp2p: {
          getConnections: () => connected.map((peerId) => ({ remotePeer: { toString: () => peerId } })),
        },
      },
      canUseSharedMemoryForContextGraph: vi.fn(async () => true),
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => false),
      resolveCuratorPeerIdsForCg: vi.fn(async () => ({ curatorIsLocal: false, peerIds: [ownerPeer] })),
      syncSharedMemoryFromPeerDetailed,
      syncFromPeer: vi.fn(),
    };
    const catchup = async () => {
      const { ctx, res } = buildCatchupCtx({ contextGraphId: cgId, hostCatchupFallback: false }, agent);
      await handleMemoryRoutes(ctx);
      expect(res.statusCode).toBe(200);
    };

    // The holder serves data while the owner is out of reach: a good source from now on.
    await catchup();
    expect(syncSharedMemoryFromPeerDetailed.mock.calls.map(([peerId]) => peerId)).toEqual([holderPeer]);

    // Once the owner is connected it is asked on every catch-up, beside the
    // holder and one peer not known yet, also after it answered with metadata only.
    connected = [holderPeer, 'peer-a', 'peer-b', ownerPeer];
    for (let round = 0; round < 2; round += 1) {
      syncSharedMemoryFromPeerDetailed.mockClear();
      await catchup();
      const asked = syncSharedMemoryFromPeerDetailed.mock.calls.map(([peerId]) => peerId);
      expect(asked, `round ${round + 1}`).toContain(ownerPeer);
      expect(asked, `round ${round + 1}`).toContain(holderPeer);
      expect(asked, `round ${round + 1}`).toHaveLength(3);
    }
    expect(agent.resolveCuratorPeerIdsForCg).toHaveBeenCalledWith(cgId, { maxPeerIds: 16 });
  });

  describe('for a private graph', () => {
    const graph = (name: string) => `0x3333333333333333333333333333333333333333/private-${name}`;
    const NOT_ASKED = 'not asked: the owner is unknown';

    /** A member's node: `owner` holds the peers its phonebook names for the graph's owner. */
    function memberAgent(options: {
      connected: string[];
      owner?: string[];
      connectPrivateGraphOwner?: () => Promise<void>;
      pull: (peerId: string) => Record<string, unknown>;
    }) {
      return {
        peerId: 'self-peer',
        node: {
          libp2p: {
            getConnections: () => options.connected.map((peerId) => ({ remotePeer: { toString: () => peerId } })),
          },
        },
        canUseSharedMemoryForContextGraph: vi.fn(async () => true),
        getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
        isPrivateContextGraph: vi.fn(async () => true),
        resolveCuratorPeerIdsForCg: vi.fn(async () => ({ curatorIsLocal: false, peerIds: options.owner ?? [] })),
        connectPrivateGraphOwner: vi.fn(options.connectPrivateGraphOwner ?? (async () => undefined)),
        takeNamedOwnerPeer: vi.fn(),
        syncSharedMemoryFromPeerDetailed: vi.fn(async (peerId: string) => options.pull(peerId)),
        syncFromPeer: vi.fn(),
      };
    }

    async function catchup(cgId: string | string[], agent: Record<string, any>, options: Record<string, unknown> = {}) {
      const { ctx, res } = buildCatchupCtx({ contextGraphId: cgId, hostCatchupFallback: false, ...options }, agent);
      await handleMemoryRoutes(ctx);
      expect(res.statusCode).toBe(200);
      return JSON.parse(res.body);
    }

    it('looks for the owner first and then asks it', async () => {
      const connected = ['private-core'];
      const owner: string[] = [];
      const agent = memberAgent({
        connected,
        owner,
        connectPrivateGraphOwner: async () => {
          owner.push('private-owner');
          connected.push('private-owner');
        },
        pull: () => ({ insertedTriples: 7 }),
      });
      const body = await catchup(graph('found'), agent);
      expect(agent.connectPrivateGraphOwner).toHaveBeenCalledWith(graph('found'));
      expect(body).toMatchObject({ ok: true, totalInsertedTriples: 7 });
      expect(body.results).toEqual([{ peerId: 'private-owner', insertedTriples: 7, durableInsertedTriples: 0 }]);
    });

    it('gives the reason when nobody was asked', async () => {
      const body = await catchup(graph('nobody'), memberAgent({
        connected: ['private-core'],
        pull: () => ({ insertedTriples: 0, notAsked: NOT_ASKED }),
      }));
      const leg = { peerId: 'private-core', insertedTriples: 0, durableInsertedTriples: 0, swmError: NOT_ASKED };
      expect(body.results).toEqual([leg]);
      expect(body.perContextGraph[0].perPeer).toEqual([leg]);
    });

    it('gives no reason while one of the peers was asked', async () => {
      const body = await catchup(graph('approver'), memberAgent({
        connected: ['private-core', 'private-approver'],
        pull: (peerId) => (peerId === 'private-approver' ? { insertedTriples: 0 } : { insertedTriples: 0, notAsked: NOT_ASKED }),
      }));
      expect(body.results).toHaveLength(2);
      expect(JSON.stringify(body)).not.toMatch(/not.?asked/i);
    });

    it('says that no peer of a known owner is connected', async () => {
      const agent = memberAgent({ connected: ['private-core'], owner: ['private-owner'], pull: () => ({ insertedTriples: 0 }) });
      const body = await catchup(graph('away'), agent);
      expect(agent.syncSharedMemoryFromPeerDetailed).not.toHaveBeenCalled();
      expect(body).toMatchObject({ ok: true, peersAttempted: 0, totalInsertedTriples: 0, results: [] });
      expect(body.hint).toMatch(/no peer of the private graph's owner is connected/);
    });

    it('names every graph for which nobody could be asked', async () => {
      const agent = memberAgent({ connected: ['private-core'], owner: ['private-owner'], pull: () => ({ insertedTriples: 0 }) });
      const body = await catchup([graph('away-1'), graph('away-2')], agent);
      expect(body.hint).toContain(graph('away-1'));
      expect(body.hint).toContain(graph('away-2'));
    });

    it('says why nobody was asked when the owner\'s peer is not known, or does not support the sync', async () => {
      const unknown = memberAgent({ connected: ['private-core'], pull: () => ({ insertedTriples: 0 }) });
      const silent = memberAgent({ connected: ['private-owner'], owner: ['private-owner'], pull: () => ({ insertedTriples: 0 }) });
      for (const agent of [unknown, silent]) agent.getPeerProtocols.mockResolvedValue(['/another/protocol']);
      expect((await catchup(graph('unknown-owner'), unknown)).hint)
        .toMatch(/peer of the private graph's owner is not known, and no connected peer supports the sync/);
      expect((await catchup(graph('silent-owner'), silent)).hint)
        .toMatch(/connected peer of the private graph's owner does not support the sync/);
    });

    it('gives no hint for a public graph, or on the owner\'s own node', async () => {
      const open = memberAgent({ connected: ['private-core'], pull: () => ({ insertedTriples: 0 }) });
      open.isPrivateContextGraph.mockResolvedValue(false);
      open.getPeerProtocols.mockResolvedValue(['/another/protocol']);
      expect(await catchup(graph('open'), open)).not.toHaveProperty('hint');
      const own = memberAgent({ connected: ['private-core'], pull: () => ({ insertedTriples: 0 }) });
      own.resolveCuratorPeerIdsForCg.mockResolvedValue({ curatorIsLocal: true, peerIds: [] });
      expect(await catchup(graph('own'), own)).not.toHaveProperty('hint');
    });

    it('asks the owner\'s peer that the caller names without looking for it, and says when a named peer is another one', async () => {
      const agent = memberAgent({
        connected: ['private-core', 'private-owner'], owner: ['private-owner'], pull: () => ({ insertedTriples: 3 }),
      });
      const body = await catchup(graph('named'), agent, { peerId: 'private-owner' });
      expect(body).toMatchObject({ ok: true, totalInsertedTriples: 3 });
      expect(body).not.toHaveProperty('hint');
      expect(agent.connectPrivateGraphOwner).not.toHaveBeenCalled();
      expect(agent.takeNamedOwnerPeer).toHaveBeenCalledExactlyOnceWith(graph('named'), 'private-owner');
      expect(agent.takeNamedOwnerPeer).toHaveBeenCalledBefore(agent.syncSharedMemoryFromPeerDetailed);
      const other = await catchup(graph('named'), agent, { peerId: 'private-core' });
      expect(other.hint).toMatch(/the peer private-core is not among the peers of the private graph's owner that this node knows/);
      expect(other.hint).not.toMatch(/connected/);
    });

    describe('from the peer of a member that the caller names', () => {
      const taken = { insertedTriples: 4, fetchedDataTriples: 4, fetchedMetaTriples: 40, takenShares: 2, withoutProof: 0, completed: true };

      function withMember(owner: string[], result: Record<string, unknown> | Error = taken) {
        return Object.assign(memberAgent({
          connected: ['private-core', 'private-member', 'private-owner'], owner, pull: () => ({ insertedTriples: 9 }),
        }), {
          isMemberPeerOf: vi.fn(async (_graph: string, peerId: string) => peerId === 'private-member'),
          takeProvenSharesOf: vi.fn(async () => { if (result instanceof Error) throw result; return result; }),
        });
      }

      it.each([['is known', ['private-owner']], ['is not known', []]])('takes the proven shares, and does not look for the owner, whose peer %s', async (_known, owner) => {
        const agent = withMember(owner);
        const body = await catchup(graph('member'), agent, { peerId: 'private-member' });
        expect(body).toMatchObject({ ok: true, peersAttempted: 1, totalInsertedTriples: 4 });
        expect(body).not.toHaveProperty('hint');
        expect(body.results).toEqual([{ peerId: 'private-member', insertedTriples: 4, durableInsertedTriples: 0 }]);
        expect(agent.takeProvenSharesOf).toHaveBeenCalledExactlyOnceWith(graph('member'), 'private-member');
        for (const other of [agent.connectPrivateGraphOwner, agent.syncSharedMemoryFromPeerDetailed]) expect(other).not.toHaveBeenCalled();
      });

      it('tells how many shares only the owner can bring, and when not all could be read', async () => {
        const some = await catchup(graph('member-some'), withMember([], { ...taken, withoutProof: 3 }), { peerId: 'private-member' });
        expect(some).toMatchObject({ ok: true, totalInsertedTriples: 4 });
        expect(some.hint).toBe(`The peer private-member is a member's, not the owner's, for "${graph('member-some')}": `
          + '3 of its shares carry no proof of their author, and only the graph\'s owner can bring them.');
        const cut = await catchup(graph('member-cut'), withMember([], { ...taken, completed: false, error: 'no answer' }), { peerId: 'private-member' });
        expect(cut.hint).toMatch(/: not all of its proven shares could be read, so ask again later\.$/);
        expect(cut.results).toMatchObject([{ peerId: 'private-member', insertedTriples: 4, swmError: 'no answer' }]);
        const part = await catchup(graph('member-part'), withMember([], { ...taken, completed: false, notLookedAt: 7 }), { peerId: 'private-member' });
        expect(part.hint).toMatch(/: at least 7 of its shares were not looked at, so ask again, best within ten minutes\.$/);
        const none = await catchup(graph('member-none'), withMember([], { ...taken, notLookedAt: 2 }), { peerId: 'private-member' });
        expect(none.hint).toMatch(/: 2 of its shares were not looked at\.$/);
      });

      it('gives the reason when the member could not be asked', async () => {
        const body = await catchup(graph('member-silent'), withMember([], new Error('no route')), { peerId: 'private-member' });
        expect(body.results).toMatchObject([{ peerId: 'private-member', insertedTriples: 0, swmError: 'no route' }]);
      });

      it('asks the owner\'s peer, and any other peer, as before', async () => {
        const agent = withMember(['private-owner']);
        expect(await catchup(graph('member-owner'), agent, { peerId: 'private-owner' })).toMatchObject({ totalInsertedTriples: 9 });
        expect(agent.isMemberPeerOf).not.toHaveBeenCalled();
        expect((await catchup(graph('member-owner'), agent, { peerId: 'private-core' })).hint).toMatch(/private-core is not among the peers of the private graph's owner/);
        expect(await catchup(graph('member-owner'), agent)).toMatchObject({ totalInsertedTriples: 9 });
        expect(agent.isMemberPeerOf).toHaveBeenCalledExactlyOnceWith(graph('member-owner'), 'private-core');
        expect(agent.takeProvenSharesOf).not.toHaveBeenCalled();
      });
    });

    it.each([
      ['no peer of the owner', []],
      ['only the peer that the owner had before', ['private-former']],
    ])('looks for the owner first when it knows %s and the caller names a peer', async (_known, owner: string[]) => {
      const agent = memberAgent({
        connected: ['private-owner'],
        owner,
        connectPrivateGraphOwner: async () => { owner.push('private-owner'); },
        pull: () => (owner.includes('private-owner') ? { insertedTriples: 5 } : { insertedTriples: 0, notAsked: NOT_ASKED }),
      });
      const body = await catchup(graph('named-unknown'), agent, { peerId: 'private-owner' });
      expect(body).toMatchObject({ ok: true, totalInsertedTriples: 5 });
      expect(body.results).toEqual([{ peerId: 'private-owner', insertedTriples: 5, durableInsertedTriples: 0 }]);
    });

    it('goes on, with a line in the log, when the owner is not found in time', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const agent = memberAgent({
          connected: ['private-core'],
          connectPrivateGraphOwner: () => new Promise(() => undefined),
          pull: () => ({ insertedTriples: 0, notAsked: NOT_ASKED }),
        });
        const body = await catchup(graph('slow'), agent, { perPeerBudgetMs: 1_000 });
        expect(body.results).toMatchObject([{ peerId: 'private-core', swmError: NOT_ASKED }]);
        expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/without the owner's peer: Owner lookup for .*private-slow timed out/));
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('uses selected recovery for an accepted public catalog graph and unwraps its result', async () => {
    const cgId = '0x1111111111111111111111111111111111111111/release-native-public';
    const peerId = 'peer-release-native-publisher';
    const syncSharedMemoryFromPeerDetailed = vi.fn();
    const syncSelectedSharedMemoryFromPeerDetailed = vi.fn(async () => ({
      kind: 'selected-shared-memory' as const,
      shared: { insertedTriples: 7 },
      scopeComplete: true,
      selectedScopeComplete: true,
      requestedScope: {
        kind: 'selected-public' as const,
        targets: [{ contextGraphId: cgId, lane: 'selected-public' as const }],
      },
      targetDiagnostics: {
        selectedPublic: { completed: 1, total: 1 },
        ordinaryPrivate: { completed: 0, total: 0 },
      },
    }));
    const agent = {
      peerId: 'self-peer',
      canUseSharedMemoryForContextGraph: vi.fn(async () => true),
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => false),
      resolveRfc64CatalogReceiverAuthorityV1: vi.fn(() => ({
        active: true,
        mode: 'catalog',
        reconciliationLane: 'catalog-apply',
        killSwitchActive: false,
      })),
      syncSharedMemoryFromPeerDetailed,
      syncSelectedSharedMemoryFromPeerDetailed,
    };
    const { ctx, res } = buildCatchupCtx(
      {
        contextGraphId: cgId,
        peerId,
        hostCatchupFallback: false,
      },
      agent,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(200);
    expect(syncSharedMemoryFromPeerDetailed).not.toHaveBeenCalled();
    expect(syncSelectedSharedMemoryFromPeerDetailed).toHaveBeenCalledWith(
      peerId,
      [cgId],
      {
        selectedSwmPriority: true,
        requestedScope: {
          kind: 'selected-public',
          targets: [{ contextGraphId: cgId, lane: 'selected-public' }],
        },
        source: 'catchup-foreground',
      },
    );
    expect(JSON.parse(res.body)).toMatchObject({
      totalInsertedTriples: 7,
      results: [{ peerId, insertedTriples: 7 }],
      perContextGraph: [{ contextGraphId: cgId, insertedTriples: 7 }],
    });
  });

  it('does not fall back to retired host ciphertext for a selected public catalog no-op', async () => {
    const cgId = '0x1111111111111111111111111111111111111111/catalog-no-op';
    const peerId = 'peer-catalog-no-op';
    const catchupSwmFromConnectedHosts = vi.fn();
    const agent = {
      peerId: 'self-peer',
      canUseSharedMemoryForContextGraph: vi.fn(async () => true),
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => false),
      resolveRfc64CatalogReceiverAuthorityV1: vi.fn(() => ({
        active: true,
        mode: 'catalog',
        reconciliationLane: 'catalog-apply',
        killSwitchActive: false,
      })),
      syncSelectedSharedMemoryFromPeerDetailed: vi.fn(async () => ({
        shared: { insertedTriples: 0 },
      })),
      catchupSwmFromConnectedHosts,
    };
    const { ctx, res } = buildCatchupCtx({ contextGraphId: cgId, peerId }, agent);

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(200);
    expect(catchupSwmFromConnectedHosts).not.toHaveBeenCalled();
    expect(JSON.parse(res.body)).toMatchObject({
      totalInsertedTriples: 0,
      hostCatchup: {
        ranFallback: false,
        triggeredForContextGraphIds: [],
      },
    });
  });

  it('keeps includeDurable independent from the SWM negative outcome cache', async () => {
    const cgId = 'public-negative-cache-route-cg';
    const negativePeer = 'peer-negative-cache';
    const unknownPeer = 'peer-unknown-cache';
    let connectedPeers = [negativePeer];
    const syncSharedMemoryFromPeerDetailed = vi.fn(async () => ({ insertedTriples: 0 }));
    const syncFromPeer = vi.fn(async (peerId: string) => (peerId === negativePeer ? 11 : 13));
    const agent = {
      peerId: 'self-peer',
      node: {
        libp2p: {
          getConnections: () => connectedPeers.map((peerId) => ({
            remotePeer: { toString: () => peerId },
          })),
        },
      },
      canUseSharedMemoryForContextGraph: vi.fn(async () => true),
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => false),
      syncSharedMemoryFromPeerDetailed,
      syncFromPeer,
    };

    const first = buildCatchupCtx(
      {
        contextGraphId: cgId,
        peerId: negativePeer,
        hostCatchupFallback: false,
      },
      agent,
    );
    await handleMemoryRoutes(first.ctx);
    expect(first.res.statusCode).toBe(200);
    expect(syncSharedMemoryFromPeerDetailed).toHaveBeenCalledWith(negativePeer, [cgId]);
    expect(syncFromPeer).not.toHaveBeenCalled();

    syncSharedMemoryFromPeerDetailed.mockClear();
    syncFromPeer.mockClear();
    connectedPeers = [negativePeer, unknownPeer];
    const second = buildCatchupCtx(
      {
        contextGraphId: cgId,
        includeDurable: true,
        hostCatchupFallback: false,
      },
      agent,
    );
    await handleMemoryRoutes(second.ctx);

    expect(second.res.statusCode).toBe(200);
    expect(syncSharedMemoryFromPeerDetailed).toHaveBeenCalledTimes(1);
    expect(syncSharedMemoryFromPeerDetailed).toHaveBeenCalledWith(unknownPeer, [cgId]);
    expect(syncFromPeer.mock.calls.map(([peerId]) => peerId).sort()).toEqual([
      negativePeer,
      unknownPeer,
    ].sort());
    expect(syncFromPeer).toHaveBeenCalledWith(
      negativePeer,
      [cgId],
      undefined,
      undefined,
      {
        totalTimeoutMs: 109_000,
        signal: expect.any(AbortSignal),
      },
    );
    expect(syncFromPeer).toHaveBeenCalledWith(
      unknownPeer,
      [cgId],
      undefined,
      undefined,
      {
        totalTimeoutMs: 109_000,
        signal: expect.any(AbortSignal),
      },
    );

    const body = JSON.parse(second.res.body);
    expect(body.peersAttempted).toBe(2);
    expect(body.totalDurableInsertedTriples).toBe(24);
    expect(body.perContextGraph).toEqual([
      {
        contextGraphId: cgId,
        insertedTriples: 0,
        durableInsertedTriples: 24,
        perPeer: expect.arrayContaining([
          {
            peerId: negativePeer,
            insertedTriples: 0,
            durableInsertedTriples: 11,
          },
          {
            peerId: unknownPeer,
            insertedTriples: 0,
            durableInsertedTriples: 13,
          },
        ]),
      },
    ]);
  });

  it.each([1, 2])('preserves local-yield attribution through route selection with %i failed phases', async (failedPhases) => {
    const cgId = `typed-local-yield-route-cg-${failedPhases}`;
    const peerId = 'peer-local-yield';
    const unknownPeer = 'peer-unknown-competitor';
    let connectedPeers = [peerId];
    let yieldingPeerCalls = 0;
    const syncSharedMemoryFromPeerDetailed = vi.fn(async (selectedPeerId: string) => {
      if (selectedPeerId === peerId && yieldingPeerCalls++ === 0) return {
        insertedTriples: 0,
        localYield: true as const,
        localYieldFailedPhases: 1,
        failedPhases,
        backoffWorthyFailures: 0,
      };
      return { insertedTriples: 0 };
    });
    const agent = {
      peerId: 'self-peer',
      node: {
        libp2p: {
          getConnections: () => connectedPeers.map((connectedPeerId) => ({
            remotePeer: { toString: () => connectedPeerId },
          })),
        },
      },
      canUseSharedMemoryForContextGraph: vi.fn(async () => true),
      getPeerProtocols: vi.fn(async () => [PROTOCOL_SYNC]),
      isPrivateContextGraph: vi.fn(async () => false),
      syncSharedMemoryFromPeerDetailed,
      syncFromPeer: vi.fn(),
    };

    const first = buildCatchupCtx({ contextGraphId: cgId, hostCatchupFallback: false }, agent);
    await handleMemoryRoutes(first.ctx);
    expect(first.res.statusCode).toBe(200);

    // A pure local yield preserves eligibility; an independent failed phase
    // makes the selector prefer the unknown competitor on the next request.
    connectedPeers = [peerId, unknownPeer];
    const second = buildCatchupCtx({ contextGraphId: cgId, hostCatchupFallback: false }, agent);
    await handleMemoryRoutes(second.ctx);
    expect(second.res.statusCode).toBe(200);
    expect(syncSharedMemoryFromPeerDetailed.mock.calls
      .filter(([selectedPeerId]) => selectedPeerId === peerId)).toHaveLength(failedPhases === 1 ? 2 : 1);
  });
});

describe('POST /api/shared-memory/host-catchup', () => {
  const HOST_CATCHUP = '/api/shared-memory/host-catchup';
  const peerResult = { peerId: 'host-peer', rounds: 1, fetched: 2, applied: 0, appliedTriples: 0, skipped: 2, nextSeqno: 7 };

  it('asks the host with its default page and reports no entries unless the caller asks', async () => {
    const catchupSwmFromConnectedHosts = vi.fn(async () => [peerResult]);
    const { ctx, res } = buildCatchupCtx({ contextGraphId: 'host-cg' }, { catchupSwmFromConnectedHosts }, HOST_CATCHUP);

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(200);
    expect(catchupSwmFromConnectedHosts).toHaveBeenCalledWith('host-cg', { peers: undefined, sinceSeqno: 0, maxRounds: 8 });
    expect(JSON.parse(res.body)).toEqual({
      contextGraphId: 'host-cg',
      peers: [peerResult],
      appliedTotal: 0,
      appliedEnvelopes: 0,
      fetchedTotal: 2,
    });
  });

  it('passes a page size and the request for served entries through to the agent', async () => {
    const entries = [
      { seqno: 6, envelopeSha256: 'a'.repeat(64) },
      { seqno: 7, envelopeSha256: 'b'.repeat(64) },
    ];
    const catchupSwmFromConnectedHosts = vi.fn(async () => [{ ...peerResult, entries }]);
    const { ctx, res } = buildCatchupCtx(
      { contextGraphId: 'host-cg', peerId: 'host-peer', sinceSeqno: 5, maxRounds: 1, maxEntriesPerRound: 2.9, includeEntries: true },
      { catchupSwmFromConnectedHosts },
      HOST_CATCHUP,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(200);
    expect(catchupSwmFromConnectedHosts).toHaveBeenCalledWith('host-cg', {
      peers: ['host-peer'],
      sinceSeqno: 5,
      maxRounds: 1,
      maxEntriesPerRound: 2,
      reportEntries: true,
    });
    expect(JSON.parse(res.body).peers).toEqual([{ ...peerResult, entries }]);
  });

  it.each([0, -3, '4', null, true])('ignores a page size of %j and a non-boolean includeEntries', async (maxEntriesPerRound) => {
    const catchupSwmFromConnectedHosts = vi.fn(async () => [peerResult]);
    const { ctx, res } = buildCatchupCtx(
      { contextGraphId: 'host-cg', maxEntriesPerRound, includeEntries: 'yes' },
      { catchupSwmFromConnectedHosts },
      HOST_CATCHUP,
    );

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(200);
    expect(catchupSwmFromConnectedHosts).toHaveBeenCalledWith('host-cg', { peers: undefined, sinceSeqno: 0, maxRounds: 8 });
  });

  it.each([[''], ['   '], [7], [undefined]])('rejects a contextGraphId of %j with a 400 and does not call the agent', async (contextGraphId) => {
    const catchupSwmFromConnectedHosts = vi.fn(async () => [peerResult]);
    const { ctx, res } = buildCatchupCtx({ contextGraphId }, { catchupSwmFromConnectedHosts }, HOST_CATCHUP);

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: 'Missing or invalid "contextGraphId"' });
    expect(catchupSwmFromConnectedHosts).not.toHaveBeenCalled();
  });

  it('answers 501 on an agent build without host catch-up', async () => {
    const { ctx, res } = buildCatchupCtx({ contextGraphId: 'host-cg' }, {}, HOST_CATCHUP);

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(501);
    expect(JSON.parse(res.body)).toEqual({ error: 'Host-catchup is not supported on this agent build' });
  });

  it('answers 500 with the agent\'s message when the catch-up throws', async () => {
    const catchupSwmFromConnectedHosts = vi.fn(async () => { throw new Error('no connected hosting core'); });
    const { ctx, res } = buildCatchupCtx({ contextGraphId: 'host-cg' }, { catchupSwmFromConnectedHosts }, HOST_CATCHUP);

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body)).toEqual({ error: 'no connected hosting core' });
  });
});

