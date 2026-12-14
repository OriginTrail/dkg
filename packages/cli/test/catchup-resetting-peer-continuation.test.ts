// First: it mocks `node:worker_threads` for the bridge + worker round trip,
// before `catchup-runner.ts` is loaded below.
import { runCatchupThroughBridge } from './helpers/catchup-runner-worker-test-harness.js';
import { sharedMemoryExecutionFromTestConvenienceMethods } from './_helpers/shared-memory-execution.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  emptySharedMemorySyncResult,
  DKGAgent,
  type SharedMemorySyncResult,
} from '@origintrail-official/dkg-agent';
import { createIncompleteDurableSyncResult } from '@origintrail-official/dkg-agent/dist/sync/durable-progress.js';
import {
  mergeSamePeerSharedMemoryDiagnostics,
  recordSharedMemoryPhaseFailure,
} from '@origintrail-official/dkg-agent/dist/sync/shared-memory-diagnostics.js';
import {
  SELECTED_SWM_COVERED_RETRY_BUDGET_MS,
  runSelectedSwmContinuations,
  type SelectedSwmContinuationPass,
  type SelectedSwmContinuationRound,
  type SelectedSwmContinuationStop,
} from '@origintrail-official/dkg-agent/dist/sync/selected-swm-continuation.js';
import { applySelectedSwmFreshnessResolution } from '@origintrail-official/dkg-agent/dist/sync/shared-memory-freshness.js';
import type { CatchupJobResult } from '../src/catchup-runner.js';
import {
  catchupResultHasCleanResponse,
  classifyContextGraphCatchupReadiness,
} from '../src/context-graph-readiness.js';

// A registered public graph on testnet, as one catch-up job met it: the
// publisher gave every snapshot within half a minute, the quiet peers answered
// empty, and a relay-only peer kept resetting its streams. Its first pass ran
// two minutes on page retries and kept part of a manifest; a second pass ran
// another one and a half to add nothing. The publisher, the relay and the
// continuation policy between the relay's passes are the agent's own; the walk,
// the bridge and the job are the daemon's.
const CG = 'cg-resetting-relay';
const PUBLISHER = 'peer-publisher';
const RELAY = 'peer-relay';
const PEERS = [PUBLISHER, 'peer-quiet-1', 'peer-quiet-2', RELAY];
const SNAPSHOTS = 20;
const PUBLISHER_ROUND_MS = 26_000;
const QUIET_ROUND_MS = 17_000;
const RELAY_FIRST_PASS_MS = 118_000;
const RELAY_SECOND_PASS_MS = 97_000;

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

function coverage(peerId: string, snapshotsResolved: number) {
  return {
    contextGraphId: CG,
    peerIdSuffix: peerId.slice(-8),
    snapshotsResolved,
    snapshotsTotal: SNAPSHOTS,
    manifestComplete: true,
    descriptorsAuthoritative: true,
    missingCount: SNAPSHOTS - snapshotsResolved,
    missingSample: [],
    materializationFailures: 0,
  };
}

/** A round that stored the graph's snapshots, whole and clean. */
function wholeRound(peerId: string, insertedMetaTriples: number): SharedMemorySyncResult {
  return {
    ...emptySharedMemorySyncResult(),
    insertedTriples: insertedMetaTriples + 160,
    insertedMetaTriples,
    insertedDataTriples: 160,
    fetchedMetaTriples: insertedMetaTriples,
    fetchedDataTriples: 160,
    completedPhases: 3,
    checkpointAdvances: 1,
    swmCoverage: coverage(peerId, SNAPSHOTS),
  };
}

/**
 * A kept prefix of the manifest and nothing stored. A stream that reset after
 * some pages and a round that ran out of time leave these same counters; the
 * round's metadata continuation says which it was.
 */
function unfinishedManifestRound(): SharedMemorySyncResult {
  return { ...emptySharedMemorySyncResult(), timedOutPhases: 1, metadataContinuationYields: 1 };
}

/** A peer that holds none of the graph: a complete manifest that names nothing. */
function emptyManifestRound(peerId: string): SharedMemorySyncResult {
  return {
    ...emptySharedMemorySyncResult(),
    emptyResponses: 1,
    completedPhases: 2,
    swmCoverage: { ...coverage(peerId, 0), snapshotsTotal: 0, missingCount: 0 },
  };
}

/** A round that broke off on transport after `storedTriples` reached the store. */
function failedRound(storedTriples: number): SharedMemorySyncResult {
  const round: SharedMemorySyncResult = {
    ...emptySharedMemorySyncResult(),
    insertedTriples: storedTriples,
    insertedMetaTriples: storedTriples,
    fetchedMetaTriples: storedTriples,
    backoffWorthyFailures: 1,
  };
  recordSharedMemoryPhaseFailure(round, 'transport');
  return round;
}

interface RelayPasses {
  readonly first: SelectedSwmContinuationRound;
  readonly second: SelectedSwmContinuationRound;
  /** How long the second pass needs when nothing limits it; 97 s unless said. */
  readonly secondPassMs?: number;
}

/** The relay's stream reset six times; it kept part of its manifest and then failed to resume it. */
const RESETTING_RELAY: RelayPasses = {
  first: {
    result: unfinishedManifestRound(),
    metadataContinuation: { progress: 1_024, generation: 0, completed: false, transportInterruptions: 6 },
  },
  second: {
    result: failedRound(0),
    metadataContinuation: { progress: 1_024, generation: 0, completed: false, transportInterruptions: 3 },
  },
};

/**
 * A provider that alone holds the graph's snapshots. Its stream broke three
 * times in the first pass and works again in the second, which brings the rest
 * of its manifest and every snapshot within a few seconds.
 */
const RECOVERING_PROVIDER: RelayPasses = {
  first: {
    result: unfinishedManifestRound(),
    metadataContinuation: { progress: 1_024, generation: 0, completed: false, transportInterruptions: 3 },
  },
  second: {
    result: wholeRound(RELAY, 40),
    metadataContinuation: { progress: 2_048, generation: 0, completed: true },
  },
  secondPassMs: 8_000,
};

/**
 * A provider on a quiet transport whose manifest is larger than one round
 * carries: the first pass runs out of time on a kept prefix, the second one
 * brings the rest and every snapshot.
 */
const SLOW_PROVIDER: RelayPasses = {
  first: {
    result: unfinishedManifestRound(),
    metadataContinuation: { progress: 1_024, generation: 0, completed: false },
  },
  second: {
    result: wholeRound(RELAY, 40),
    metadataContinuation: { progress: 2_048, generation: 0, completed: true },
  },
};

/** The relay stored its whole manifest before its data broke off, then finished. */
const STORING_RELAY: RelayPasses = {
  first: {
    result: failedRound(40),
    metadataContinuation: { progress: 40, generation: 0, completed: true },
  },
  second: {
    result: wholeRound(RELAY, 0),
    metadataContinuation: { progress: 40, generation: 0, completed: true },
  },
};

function catchupNode(node: {
  publisherCovers: boolean;
  relay: RelayPasses;
  /** The quiet peers end clean on a manifest that names nothing. */
  quietPeersSendEmptyManifest?: boolean;
}) {
  const asked: string[] = [];
  const relaySecondPasses: Array<{ readonly limitMs: number | undefined }> = [];
  const relayStops: SelectedSwmContinuationStop[] = [];
  let durableCalls = 0;
  const selected = (shared: SharedMemorySyncResult, scopeComplete: boolean) => (
    { kind: 'selected-shared-memory', shared, scopeComplete }
  );
  const agent = {
    syncSharedMemoryFromPeerDetailedExecution: sharedMemoryExecutionFromTestConvenienceMethods,
    createSharedMemoryCatchupSession: DKGAgent.prototype.createSharedMemoryCatchupSession,
    prepareContextGraphCatchupMetadata: async () => 'already-confirmed',
    canUseLegacySharedMemorySyncForContextGraphV1: async () => false,
    canUseLegacyDurableSyncForContextGraphV1: async () => false,
    isPrivateContextGraph: async () => false,
    resolveSyncPeerWithProvenance: async () => ({ peerId: undefined, provenance: 'bootstrap-hint' }),
    resolveRfc64CompleteSwmProviderPeerIdsV1: () => [],
    resolveRfc64SwmRecoveryRuntimeAuthorityV1: (contextGraphId: string) => ({
      kind: 'rfc64-swm-recovery-runtime-authority-v1',
      contextGraphId,
      lane: 'selected-public',
      active: true,
    }),
    resolveRfc64CatalogReceiverAuthorityV1: (contextGraphId: string) => ({
      contextGraphId,
      legacySyncAllowed: false,
    }),
    // The graph's VM plane is its RFC-64 catalog's.
    isRfc64CatalogTransportAuthorityActiveV1: () => true,
    ensurePeerConnected: async () => {},
    primeCatchupConnections: async () => {},
    listAdmittedConnectedPeers: async () => PEERS.map((peerId) => ({ toString: () => peerId })),
    selectCatchupPeers: (peers: Array<{ toString(): string }>) => peers,
    waitForSyncProtocol: async () => true,
    syncDurableRecoveryContextGraph: async () => {
      if (agent.isRfc64CatalogTransportAuthorityActiveV1()) {
        return { kind: 'not-attempted', reason: 'catalog-authoritative', result: createIncompleteDurableSyncResult() };
      }
      durableCalls += 1;
      return { kind: 'attempted', result: createIncompleteDurableSyncResult() };
    },
    syncSelectedSharedMemoryFromPeerDetailed: async (
      peerId: string,
      [contextGraphId]: string[],
      options: { coveredElsewhere?: (contextGraphId: string) => boolean },
    ) => {
      asked.push(peerId);
      if (peerId === PUBLISHER) {
        await sleep(PUBLISHER_ROUND_MS);
        return node.publisherCovers
          ? selected(wholeRound(PUBLISHER, 40), true)
          : selected({ ...emptySharedMemorySyncResult(), emptyResponses: 1, completedPhases: 2 }, false);
      }
      if (peerId !== RELAY) {
        await sleep(QUIET_ROUND_MS);
        return node.quietPeersSendEmptyManifest
          ? selected(emptyManifestRound(peerId), true)
          : selected({ ...emptySharedMemorySyncResult(), emptyResponses: 1, completedPhases: 2 }, false);
      }
      await sleep(RELAY_FIRST_PASS_MS);
      const execution = await runSelectedSwmContinuations({
        providerPeerId: RELAY,
        units: [{
          work: {
            contextGraphId,
            lane: 'shared_memory',
            operationId: contextGraphId,
            run: async (_remainingContextGraphs: number, pass?: SelectedSwmContinuationPass) => {
              relaySecondPasses.push({ limitMs: pass?.maxDurationMs });
              // A round ends at its own limit at the latest.
              const needsMs = node.relay.secondPassMs ?? RELAY_SECOND_PASS_MS;
              await sleep(Math.min(needsMs, pass?.maxDurationMs ?? needsMs));
              return node.relay.second;
            },
          },
          initialRound: node.relay.first,
        }],
        passConfig: { maxPasses: 4, budgetMs: 600_000 },
        nowMs: () => Date.now(),
        emptyResult: () => emptySharedMemorySyncResult(),
        runWithAdmission: async (_item, run) => run(),
        merge: mergeSamePeerSharedMemoryDiagnostics,
        markDeferred: (summary) => summary,
        coveredElsewhere: options.coveredElsewhere,
        onStop: (stop) => { relayStops.push(stop); },
      });
      // As the agent's own selected call ends: a yield of an earlier round
      // that a later round made good no longer counts against the peer.
      return selected(
        applySelectedSwmFreshnessResolution(
          mergeSamePeerSharedMemoryDiagnostics(node.relay.first.result, execution.summary),
          execution.freshnessResolution,
        ),
        execution.incompleteContextGraphIds.length === 0,
      );
    },
    syncSharedMemoryFromPeerDetailed: async () => {
      throw new Error('the graph has no ordinary SWM lane');
    },
    refreshMetaSyncedFlags: async () => {},
    log: { info: () => {}, debug: () => {}, warn: () => {} },
  };
  return {
    agent: agent as unknown as DKGAgent,
    asked,
    relaySecondPasses,
    relayStops,
    durableCalls: () => durableCalls,
  };
}

/**
 * Runs the job on fake time, a second at a time, and says how long after the
 * walk reached every peer it ended. The clock stands still until then: the
 * bridge loads its modules on real time.
 */
async function runJob(node: ReturnType<typeof catchupNode>): Promise<{
  readonly result: CatchupJobResult;
  readonly endedAfterMs: number;
}> {
  let ended = false;
  const job = runCatchupThroughBridge(node.agent, { contextGraphId: CG, includeSharedMemory: true });
  job.then(() => { ended = true; }, () => { ended = true; });
  for (let turn = 0; node.asked.length < PEERS.length && !ended; turn += 1) {
    if (turn > 100_000) throw new Error('the walk never reached every peer');
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
  const startedAt = Date.now();
  while (!ended) {
    if (Date.now() - startedAt > 600_000) throw new Error('the job did not end within ten minutes');
    await vi.advanceTimersByTimeAsync(1_000);
  }
  return { result: await job, endedAfterMs: Date.now() - startedAt };
}

const classify = (result: CatchupJobResult) => classifyContextGraphCatchupReadiness({
  inspection: {
    kind: 'current',
    metadata: catchupResultHasCleanResponse(result)
      ? { kind: 'confirmed', accessPolicy: 'public' }
      : { kind: 'absent' },
    // A registered public graph: the registration is on chain.
    authority: {
      outcome: 'allowed',
      grantScope: 'public',
      source: 'registered-chain',
      reason: 'public',
      metadataBootstrap: 'eligible',
    },
  },
  result,
  includeSharedMemory: true,
  readinessBeforeCatchup: { version: 0, durableVerified: false, sharedMemoryVerified: false, updatedAt: 0 },
});

describe('a catch-up job past a relay that resets its streams', () => {
  beforeAll(async () => {
    // Load the bridge and the worker on real time, before the clock is faked.
    await import('../src/catchup-runner-worker-impl.js');
    await import('../src/catchup-runner.js');
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('gives the resetting relay a short retry, not a full round, once the publisher gave the graph', async () => {
    const node = catchupNode({ publisherCovers: true, relay: RESETTING_RELAY });

    const { result, endedAfterMs } = await runJob(node);

    expect(node.asked.sort()).toEqual([...PEERS].sort());
    expect(node.relaySecondPasses).toEqual([{ limitMs: SELECTED_SWM_COVERED_RETRY_BUDGET_MS }]);
    expect(node.relayStops).toEqual([{ contextGraphId: CG, continuationPasses: 1, reason: 'coverage-stalled' }]);
    // The job ends with the short retry: 20 s after the relay's first pass, not 97 s.
    expect(endedAfterMs).toBeGreaterThanOrEqual(RELAY_FIRST_PASS_MS + SELECTED_SWM_COVERED_RETRY_BUDGET_MS);
    expect(endedAfterMs).toBeLessThan(RELAY_FIRST_PASS_MS + SELECTED_SWM_COVERED_RETRY_BUDGET_MS + 5_000);
    expect(node.durableCalls()).toBe(0);
    expect(result.planesNotAttempted).toEqual({ durable: 'catalog-owned' });
    expect(result).toMatchObject({ peersTried: 4, peersSucceeded: 3 });
    expect(classify(result)).toMatchObject({
      jobStatus: 'done',
      readinessPatch: { durableVerified: false, sharedMemoryVerified: true },
    });
  });

  it('still waits for the second pass of a relay whose first pass stored data', async () => {
    const node = catchupNode({ publisherCovers: true, relay: STORING_RELAY });

    const { result, endedAfterMs } = await runJob(node);

    expect(node.relaySecondPasses).toEqual([{ limitMs: undefined }]);
    expect(node.relayStops).toEqual([{ contextGraphId: CG, continuationPasses: 1, reason: 'plane-proven' }]);
    expect(endedAfterMs).toBeGreaterThanOrEqual(RELAY_FIRST_PASS_MS + RELAY_SECOND_PASS_MS);
    expect(endedAfterMs).toBeLessThan(RELAY_FIRST_PASS_MS + RELAY_SECOND_PASS_MS + 5_000);
    expect(result.planesNotAttempted).toEqual({ durable: 'catalog-owned' });
    expect(classify(result)).toMatchObject({ jobStatus: 'done' });
  });

  it('still gives the resetting relay its second pass while no peer has given the graph whole', async () => {
    const node = catchupNode({ publisherCovers: false, relay: RESETTING_RELAY });

    const { endedAfterMs } = await runJob(node);

    expect(node.relaySecondPasses).toEqual([{ limitMs: undefined }]);
    expect(node.relayStops).toEqual([{ contextGraphId: CG, continuationPasses: 1, reason: 'coverage-stalled' }]);
    expect(endedAfterMs).toBeGreaterThanOrEqual(RELAY_FIRST_PASS_MS + RELAY_SECOND_PASS_MS);
  });

  it('does not take a peer\'s empty manifest for the graph: the relay still gets its second pass', async () => {
    const node = catchupNode({
      publisherCovers: false,
      relay: RESETTING_RELAY,
      quietPeersSendEmptyManifest: true,
    });

    const { endedAfterMs } = await runJob(node);

    expect(node.relaySecondPasses).toEqual([{ limitMs: undefined }]);
    expect(node.relayStops).toEqual([{ contextGraphId: CG, continuationPasses: 1, reason: 'coverage-stalled' }]);
    expect(endedAfterMs).toBeGreaterThanOrEqual(RELAY_FIRST_PASS_MS + RELAY_SECOND_PASS_MS);
  });

  it('lets a provider that alone holds the snapshots finish in its short retry, although another peer covered the graph', async () => {
    // Two peers with different manifests: the publisher's ends clean, and the
    // fourth peer's stream breaks in its first pass and works in its second.
    const node = catchupNode({ publisherCovers: true, relay: RECOVERING_PROVIDER });

    const { result, endedAfterMs } = await runJob(node);

    expect(node.relaySecondPasses).toEqual([{ limitMs: SELECTED_SWM_COVERED_RETRY_BUDGET_MS }]);
    expect(node.relayStops).not.toContainEqual(expect.objectContaining({ continuationPasses: 0 }));
    expect(endedAfterMs).toBeGreaterThanOrEqual(RELAY_FIRST_PASS_MS + 8_000);
    expect(endedAfterMs).toBeLessThan(RELAY_FIRST_PASS_MS + SELECTED_SWM_COVERED_RETRY_BUDGET_MS);
    // Its snapshots arrived in this job: every peer ended clean.
    expect(result).toMatchObject({ peersTried: 4, peersSucceeded: 4 });
    expect(classify(result)).toMatchObject({ jobStatus: 'done' });
  });

  it('still walks a provider whose manifest ran out of round time, although the publisher gave the graph', async () => {
    const node = catchupNode({ publisherCovers: true, relay: SLOW_PROVIDER });

    const { result, endedAfterMs } = await runJob(node);

    // Its second pass brings the rest of its manifest and the snapshots.
    expect(node.relaySecondPasses).toEqual([{ limitMs: undefined }]);
    expect(node.relayStops).not.toContainEqual(expect.objectContaining({ continuationPasses: 0 }));
    expect(endedAfterMs).toBeGreaterThanOrEqual(RELAY_FIRST_PASS_MS + RELAY_SECOND_PASS_MS);
    expect(result).toMatchObject({ peersTried: 4, peersSucceeded: 4 });
    expect(classify(result)).toMatchObject({ jobStatus: 'done' });
  });

  it('fetches from a provider that needs two rounds when the only other clean answers were empty manifests', async () => {
    const node = catchupNode({
      publisherCovers: false,
      relay: SLOW_PROVIDER,
      quietPeersSendEmptyManifest: true,
    });

    const { result, endedAfterMs } = await runJob(node);

    expect(node.relaySecondPasses).toEqual([{ limitMs: undefined }]);
    expect(endedAfterMs).toBeGreaterThanOrEqual(RELAY_FIRST_PASS_MS + RELAY_SECOND_PASS_MS);
    // The provider's second round stored the graph: the job ends with its shared memory verified.
    expect(classify(result)).toMatchObject({
      jobStatus: 'done',
      readinessPatch: { sharedMemoryVerified: true },
    });
  });
});
