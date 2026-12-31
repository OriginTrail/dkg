import { recordSharedMemoryPhaseFailure } from '@origintrail-official/dkg-agent/dist/sync/shared-memory-diagnostics.js';
import { runWorkerCatchup, durableCatchupResult } from './helpers/catchup-runner-worker-test-harness.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DKGAgent, emptySharedMemorySyncResult, type SharedMemorySyncResult } from '@origintrail-official/dkg-agent';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';

const CG = 'catchup-round-parity';
const PEER = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
let agent: DKGAgent | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await agent?.stop();
  agent = undefined;
});

function round(resolved: number, extra: Partial<SharedMemorySyncResult>): SharedMemorySyncResult {
  const { failedPhases = 0, ...fields } = extra;
  const result = {
    ...emptySharedMemorySyncResult(),
    fetchedMetaTriples: 3, fetchedDataTriples: 2, insertedMetaTriples: 1,
    insertedDataTriples: 2, insertedTriples: 3, completedPhases: 1,
    bytesReceived: 11, replayPhaseBytesReceived: 4, snapshotPhaseBytesReceived: 7,
    resumedPhases: 1, checkpointAdvances: 1,
    swmCoverage: {
      contextGraphId: CG, peerIdSuffix: PEER.slice(-8), snapshotsResolved: resolved,
      snapshotsTotal: 3, manifestComplete: true, descriptorsAuthoritative: true,
      missingCount: 3 - resolved, missingSample: [], materializationFailures: 0,
      fromAuthority: false,
    },
    ...fields,
  };
  if (failedPhases) recordSharedMemoryPhaseFailure(result, 'transport', failedPhases);
  return result;
}

describe('inline and worker SWM round aggregation (#2105)', () => {
  it('keeps durable-only denials in job totals without creating SWM evidence', async () => {
    const durable = { ...durableCatchupResult(), complete: false, deniedPhases: 1, verifiedPrivateOnlyResponses: 0 };
    agent = await DKGAgent.create({ name: 'DurableOnlyParity', listenHost: '127.0.0.1', chainAdapter: new MockChainAdapter() });
    vi.spyOn(agent, 'waitForSyncProtocol').mockResolvedValue(true);
    vi.spyOn(agent, 'refreshMetaSyncedFlags').mockResolvedValue(undefined);
    vi.spyOn(agent, 'syncFromPeerDetailed').mockResolvedValue(durable);
    const shared = vi.spyOn(agent, 'syncSharedMemoryFromPeerDetailed');
    const inline = await agent.runCatchupOverPeers(CG, false, [{ toString: () => PEER }]);
    const worker = await runWorkerCatchup({ contextGraphId: CG, includeSharedMemory: false }, async (method) => {
      switch (method) {
        case 'prepareCatchup': return { isPrivateContextGraph: false, peerIds: [PEER], connectedPeers: 1 };
        case 'waitForSyncProtocol': return true;
        case 'syncDurable': return durable;
        case 'syncSharedMemory': throw new Error('SWM must not run');
        default: return null;
      }
    });
    expect(shared).not.toHaveBeenCalled();
    for (const result of [inline, worker]) {
      expect(result.deniedPeers).toBe(1);
      expect(result.diagnostics!.sharedMemory).toMatchObject({ deniedPhases: 0, insertedDataTriples: 0, continuationPasses: 0 });
    }
    expect(worker.cleanPlaneCompletions!.sharedMemory.verifiedDataPeers).toBe(0);
    expect(inline.cleanSharedMemoryPeerIds).toEqual([]);
  });

  it.each(['denied', 'data', 'held'] as const)('agrees across the first pass and a %s continuation', async (ending) => {
    vi.stubEnv('DKG_SWM_CATCHUP_MAX_PASSES', '2');
    vi.stubEnv('DKG_SWM_CATCHUP_PASS_BUDGET_MS', '60000');
    const rounds = [
      round(1, { failedPhases: 1, deniedPhases: 1, timedOutPhases: 1, droppedDataTriples: 1 }),
      ending === 'denied'
        ? round(2, { failedPhases: 1, deniedPhases: 1 })
        : round(3, ending === 'held' ? { insertedDataTriples: 0, alreadyHeldAssets: 3 } : {}),
    ];
    const durable = { ...durableCatchupResult(), verifiedPrivateOnlyResponses: 0 };
    agent = await DKGAgent.create({ name: 'CatchupParity', listenHost: '127.0.0.1', chainAdapter: new MockChainAdapter() });
    // Exercise the actual agent orchestration, replacing only transport and
    // its unrelated durable metadata refresh. No network is started.
    vi.spyOn(agent, 'waitForSyncProtocol').mockResolvedValue(true);
    vi.spyOn(agent, 'refreshMetaSyncedFlags').mockResolvedValue(undefined);
    vi.spyOn(agent, 'syncFromPeerDetailed').mockResolvedValue(durable);
    let inlineCalls = 0;
    vi.spyOn(agent, 'syncSharedMemoryFromPeerDetailed').mockImplementation(async () => rounds[inlineCalls++]!);
    const inline = await agent.runCatchupOverPeers(CG, true, [{ toString: () => PEER }], {
      swmCatchupPassConfig: { budgetMs: 60_000, maxPasses: 2 },
    });
    let workerCalls = 0;
    const worker = await runWorkerCatchup({ contextGraphId: CG, includeSharedMemory: true }, async (method) => {
      switch (method) {
        case 'prepareCatchup': return { isPrivateContextGraph: false, peerIds: [PEER], connectedPeers: 1 };
        case 'waitForSyncProtocol': return true;
        case 'syncDurable': return durable;
        case 'syncSharedMemory': return structuredClone(rounds[workerCalls++]!);
        default: return null;
      }
    });
    expect(inlineCalls).toBe(2);
    expect(workerCalls).toBe(2);
    expect(worker.diagnostics!.sharedMemory).toEqual(inline.diagnostics.sharedMemory);
    expect(worker.diagnostics!.sharedMemory).toMatchObject({
      fetchedMetaTriples: 6, bytesReceived: 22, replayPhaseBytesReceived: 8,
      snapshotPhaseBytesReceived: 14, continuationPasses: 1,
      failedPhases: ending === 'denied' ? 2 : 1,
    });
    expect(worker.sharedMemorySynced).toBe(inline.sharedMemorySynced);
    expect(worker.deniedPeers).toBe(1);
    expect(inline.deniedPeers).toBe(1);
    expect(inline.sharedMemoryCompletedCleanly).toBe(ending !== 'denied');
  });
});
