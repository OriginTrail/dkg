// A newly subscribed public graph that holds nothing, walked while one peer is
// slow, as a testnet job met it: a relay-only peer delivered one page and then
// hung until its round's two-minute bound, or reset its stream after a delay,
// while every other peer answered empty within seconds. The walk settles on
// what the peers that finished prove, a short grace after they proved it, and
// leaves a straggler that delivered no row of the graph, and that has left a
// request of it unanswered for the grace, to finish in the background
// (`catchup-straggler-settle.ts`). A straggler that did deliver rows may hold
// data this node lacks: the walk waits for it, and its broken-off answer still
// voids the empty proof. So does a straggler left that delivers rows before the
// job ends: the job waits for its round after all. So the walk waits for a
// straggler whose round waits on this node, for local admission or before a
// retry: its peer was not asked.
//
// First: it mocks `node:worker_threads` for the bridge + worker round trip,
// before `catchup-runner.ts` is loaded below.
import { runCatchupThroughBridge } from './helpers/catchup-runner-worker-test-harness.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CATCHUP_MAX_CONCURRENT_PEER_SYNCS, emptySharedMemorySyncResult,
  sharedMemoryPeerDeliveriesFor, skippedDurableSync,
  type DKGAgent,
} from '@origintrail-official/dkg-agent';
import { createIncompleteDurableSyncResult } from '@origintrail-official/dkg-agent/dist/sync/durable-progress.js';
import { recordSharedMemoryPhaseFailure } from '@origintrail-official/dkg-agent/dist/sync/shared-memory-diagnostics.js';
import type { CatchupJobResult } from '../src/catchup-runner.js';
import { classifyContextGraphCatchupReadiness } from '../src/context-graph-readiness.js';
import { PUBLIC_UNREGISTERED } from './_helpers/readiness-member-edge.js';

const CG = 'cg-straggler-walk';
/** Eight sync-capable peers; the walk asks four at a time. */
const WALK = Array.from({ length: 8 }, (_, index) => `peer-${index}`);
/** Asked in the first four, as the testnet straggler was. */
const STRAGGLER = WALK[1]!;
/** How long each other peer takes to answer empty. */
const ANSWER_MS = 2_000;
/** The default grace, `DEFAULT_CATCHUP_STRAGGLER_GRACE_MS`. */
const GRACE_MS = 10_000;
/** The bound of one peer's round, `SYNC_TOTAL_TIMEOUT_MS`. */
const ROUND_BOUND_MS = 120_000;
/** How long the testnet straggler's stream held before it reset. */
const RESET_AFTER_MS = 82_000;
/** Rows of the graph a straggler's page carried, when it carried any. */
const PAGE_ROWS = 12;

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** The others' answer: both phases complete, on a manifest that names nothing. */
function answeredEmpty(peerId: string) {
  return {
    kind: 'selected-shared-memory',
    shared: {
      ...emptySharedMemorySyncResult(),
      emptyResponses: 1,
      completedPhases: 2,
      swmCoverage: {
        contextGraphId: CG,
        peerIdSuffix: peerId.slice(-8),
        snapshotsResolved: 0,
        snapshotsTotal: 0,
        manifestComplete: true,
        descriptorsAuthoritative: true,
        missingCount: 0,
        missingSample: [],
        materializationFailures: 0,
      },
    },
    scopeComplete: false,
  };
}

/**
 * What the agent returns for a round whose metadata ran out of time after the
 * peer delivered a page: bytes came, and the phase it began to answer broke off.
 */
function timedOutAfterPage() {
  return {
    kind: 'selected-shared-memory',
    shared: {
      ...emptySharedMemorySyncResult(),
      bytesReceived: 2_048,
      replayPhaseBytesReceived: 2_048,
      timedOutPhases: 1,
      metadataContinuationYields: 1,
      interruptedAnswerPhases: 1,
    },
    scopeComplete: false,
  };
}

/** The stream reset before the peer's first page: a peer that never answered. */
function resetBeforeFirstPage() {
  return {
    kind: 'selected-shared-memory',
    shared: { ...emptySharedMemorySyncResult(1), backoffWorthyFailures: 1 },
    scopeComplete: false,
  };
}

/** The stream reset after the peer delivered a page: a failed phase of a peer that answered. */
function resetAfterPage() {
  const shared = emptySharedMemorySyncResult();
  recordSharedMemoryPhaseFailure(shared, 'transport');
  shared.backoffWorthyFailures = 1;
  return { kind: 'selected-shared-memory', shared, scopeComplete: false };
}

/** This node's own admission refused the round: the peer was not asked. */
function deferredLocally() {
  return {
    kind: 'selected-shared-memory',
    shared: { ...emptySharedMemorySyncResult(), deferredBackpressure: 1 },
    scopeComplete: false,
  };
}

/**
 * A peer whose first answer breaks off with no row, and whose retry answers
 * empty 15 s later: the job runs on well past the walk's grace.
 */
const RETRIED_LATE = {
  peer: WALK[0]!,
  round: async (attempt: number) => {
    await sleep(attempt === 1 ? 3_000 : 15_000);
    return attempt === 1 ? resetAfterPage() : answeredEmpty(WALK[0]!);
  },
};

/** The agent sent the straggler a request of the graph, and waits on it until `answered`. */
function askStraggler(agent: object, peerId = STRAGGLER): () => void {
  return sharedMemoryPeerDeliveriesFor(agent).asking(peerId, CG);
}

/** The straggler's round; `attempt` counts its rounds in the job, from 1. */
type Straggler = (attempt: number, agent: object) => Promise<unknown>;

/**
 * `legacyDurableLane`: the node still runs the legacy durable lane for the
 * graph (its catalog kill switch, or legacy or shadow mode). The job then asks
 * one peer, the first, for the graph's durable plane, before its shared memory.
 * `stragglerPeer` is the peer that straggles. Each of its rounds holds one
 * request of the graph open to it, as a peer that hangs or resets does, unless
 * `asksItself`: then the straggler's rounds send their own (`askStraggler`).
 * `other` scripts the rounds of one more peer, which otherwise answers empty.
 */
function walkNode(straggler: Straggler, {
  legacyDurableLane = false, stragglerPeer = STRAGGLER, asksItself = false, other, roundForPeer,
}: {
  legacyDurableLane?: boolean;
  roundForPeer?: (peerId: string, attempt: number, agent: object) => Promise<unknown>;
  stragglerPeer?: string;
  asksItself?: boolean;
  other?: { readonly peer: string; readonly round: (attempt: number) => Promise<unknown> };
} = {}) {
  const asked: string[] = [];
  let everyPeerAskedAtMs: number | undefined;
  let othersAnswered = 0;
  let othersDoneAtMs: number | undefined;
  const stragglerAskedAtMs: number[] = [];
  const stragglerEndedAtMs: number[] = [];
  let durableCalls = 0;
  let otherRounds = 0;
  const agent: Record<string, unknown> = {
    isPrivateContextGraph: async () => false,
    // No curator and no complete provider: no peer speaks for the graph.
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
      legacySyncAllowed: legacyDurableLane,
    }),
    ensurePeerConnected: async () => {},
    primeCatchupConnections: async () => {},
    listAdmittedConnectedPeers: async () => WALK.map((peerId) => ({ toString: () => peerId })),
    selectCatchupPeers: (peers: Array<{ toString(): string }>) => peers,
    waitForSyncProtocol: async () => true,
    async syncDurableRecoveryContextGraph(id: string) {
      if (!this.resolveRfc64CatalogReceiverAuthorityV1(id).legacySyncAllowed) {
        return { result: skippedDurableSync('catalog-authoritative') };
      }
      durableCalls += 1;
      return { result: createIncompleteDurableSyncResult() };
    },
    syncSelectedSharedMemoryFromPeerDetailed: async (peerId: string) => {
      asked.push(peerId);
      if (everyPeerAskedAtMs === undefined && new Set(asked).size === WALK.length) everyPeerAskedAtMs = Date.now();
      if (roundForPeer) return roundForPeer(peerId, asked.filter((id) => id === peerId).length, agent);
      if (peerId === stragglerPeer) {
        stragglerAskedAtMs.push(Date.now());
        const answered = asksItself ? undefined : askStraggler(agent, stragglerPeer);
        try {
          return await straggler(stragglerAskedAtMs.length, agent);
        } finally {
          answered?.();
          stragglerEndedAtMs.push(Date.now());
        }
      }
      if (other && peerId === other.peer) {
        otherRounds += 1;
        return other.round(otherRounds);
      }
      await sleep(ANSWER_MS);
      othersAnswered += 1;
      if (othersAnswered === WALK.length - 1) othersDoneAtMs = Date.now();
      return answeredEmpty(peerId);
    },
    syncSharedMemoryFromPeerDetailed: async () => {
      throw new Error('the graph has no ordinary shared-memory lane');
    },
    refreshMetaSyncedFlags: async () => {},
    log: { info: () => {}, debug: () => {}, warn: () => {} },
  };
  return {
    agent: agent as unknown as DKGAgent,
    asked,
    /** When the walk had asked every peer, on the test clock. */
    everyPeerAskedAtMs: () => everyPeerAskedAtMs,
    /** When the last peer other than the straggler answered, on the test clock. */
    othersDoneAtMs: () => othersDoneAtMs,
    /** When each of the straggler's rounds began and ended, on the test clock. */
    stragglerAskedAtMs,
    stragglerEndedAtMs,
    durableCalls: () => durableCalls,
  };
}

/**
 * Runs the job on fake time, a second at a time, from the moment the walk
 * asked its first peer: the bridge loads its modules on real time.
 */
async function runJob(node: ReturnType<typeof walkNode>): Promise<{
  readonly result: CatchupJobResult;
  readonly endedAtMs: number;
}> {
  let ended = false;
  const job = runCatchupThroughBridge(node.agent, { contextGraphId: CG, includeSharedMemory: true });
  job.then(() => { ended = true; }, () => { ended = true; });
  for (let turn = 0; node.asked.length === 0 && !ended; turn += 1) {
    if (turn > 100_000) throw new Error('the walk never asked a peer');
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
  const startedAt = Date.now();
  while (!ended) {
    if (Date.now() - startedAt > 600_000) throw new Error('the job did not end within ten minutes');
    await vi.advanceTimersByTimeAsync(1_000);
  }
  return { result: await job, endedAtMs: Date.now() };
}

/**
 * How long the job ran after the walk had asked every peer. By then the six
 * peers that had answered proved the graph empty, so the grace starts there;
 * the seventh answers within it.
 */
function settledAfterProofMs(node: ReturnType<typeof walkNode>, endedAtMs: number): number {
  const everyPeerAskedAtMs = node.everyPeerAskedAtMs();
  const othersDoneAtMs = node.othersDoneAtMs();
  if (everyPeerAskedAtMs === undefined || othersDoneAtMs === undefined) {
    throw new Error('the walk never had every other peer answer');
  }
  expect(othersDoneAtMs).toBeLessThan(everyPeerAskedAtMs + GRACE_MS);
  return endedAtMs - everyPeerAskedAtMs;
}

/** An unregistered public graph whose policy this node holds, as the subscribe route reads it. */
const classify = (result: CatchupJobResult) => classifyContextGraphCatchupReadiness({
  inspection: {
    kind: 'current',
    metadata: { kind: 'confirmed', accessPolicy: 'public' },
    authority: PUBLIC_UNREGISTERED,
  },
  result,
  includeSharedMemory: true,
  readinessBeforeCatchup: { version: 0, durableVerified: false, sharedMemoryVerified: false, updatedAt: 0 },
});

const SYNCED = {
  jobStatus: 'done',
  statePatch: { synced: true, sharedMemorySynced: true },
  readinessPatch: { durableVerified: false, sharedMemoryVerified: true },
};

const UNSYNCED = {
  jobStatus: 'unreachable',
  statePatch: { synced: false, sharedMemorySynced: false },
  readinessPatch: { durableVerified: false, sharedMemoryVerified: false },
};

describe('a catch-up walk past a straggler, on a public graph that holds nothing', () => {
  const previousGrace = process.env.DKG_CATCHUP_STRAGGLER_GRACE_MS;

  beforeAll(async () => {
    // Load the bridge and the worker on real time, before the clock is faked.
    await import('../src/catchup-runner-worker-impl.js');
    await import('../src/catchup-runner.js');
  });

  beforeEach(() => {
    delete process.env.DKG_CATCHUP_STRAGGLER_GRACE_MS;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    if (previousGrace === undefined) delete process.env.DKG_CATCHUP_STRAGGLER_GRACE_MS;
    else process.env.DKG_CATCHUP_STRAGGLER_GRACE_MS = previousGrace;
  });

  it.each([false, true])('counts a late first peer after faster answers (straggler delivered rows=%s)', async delivered => {
    const node = walkNode(async (_attempt, agent) => {
      await sleep(ROUND_BOUND_MS);
      if (delivered) sharedMemoryPeerDeliveriesFor(agent).record(STRAGGLER, CG, PAGE_ROWS);
      return timedOutAfterPage();
    }, { other: { peer: WALK[0]!, round: async () => {
      await sleep(ANSWER_MS * 3 + 500);
      sharedMemoryPeerDeliveriesFor(node.agent).record(WALK[0]!, CG, PAGE_ROWS);
      return timedOutAfterPage();
    } } });

    const { result, endedAtMs } = await runJob(node);
    expect(node.stragglerEndedAtMs).toHaveLength(1);
    expect(endedAtMs).toBeGreaterThanOrEqual(node.stragglerEndedAtMs[0]!);
    expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({
      emptyPeers: WALK.length - 2,
      incompleteResponders: delivered ? 2 : 1,
      ...(delivered ? {} : { brokeOffWithoutRowsPeers: 1 }),
    });
    expect(classify(result)).toMatchObject(UNSYNCED);
  });

  it('settles synced a grace after the others proved the graph, past a peer that delivered a page and hung', async () => {
    const node = walkNode(async () => {
      await sleep(ROUND_BOUND_MS);
      return timedOutAfterPage();
    });

    const { result, endedAtMs } = await runJob(node);

    expect(settledAfterProofMs(node, endedAtMs)).toBeGreaterThanOrEqual(GRACE_MS);
    expect(settledAfterProofMs(node, endedAtMs)).toBeLessThan(GRACE_MS + 2_000);
    expect(node.stragglerEndedAtMs).toEqual([]);
    expect(node.durableCalls()).toBe(0);
    expect(result).toMatchObject({ peersTried: WALK.length, peersSucceeded: WALK.length - 1 });
    expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({ emptyPeers: WALK.length - 1 });
    expect(result.cleanPlaneCompletions?.sharedMemory.incompleteResponders).toBeUndefined();
    expect(classify(result)).toMatchObject(SYNCED);

    // The straggler's round ends in the background, its answer unused.
    await vi.advanceTimersByTimeAsync(ROUND_BOUND_MS);
    expect(node.stragglerEndedAtMs).toHaveLength(1);
    expect(node.asked.filter((peerId) => peerId === STRAGGLER)).toHaveLength(1);
  });

  it.each([
    ['before its first page', resetBeforeFirstPage],
    ['after a page that carried no row', resetAfterPage],
  ])('settles synced a grace after the others proved the graph, past a peer whose stream resets after a delay %s', async (_label, reset) => {
    const node = walkNode(async () => {
      await sleep(RESET_AFTER_MS);
      return reset();
    });

    const { result, endedAtMs } = await runJob(node);

    expect(settledAfterProofMs(node, endedAtMs)).toBeGreaterThanOrEqual(GRACE_MS);
    expect(settledAfterProofMs(node, endedAtMs)).toBeLessThan(GRACE_MS + 2_000);
    expect(node.stragglerEndedAtMs).toEqual([]);
    expect(classify(result)).toMatchObject(SYNCED);
  });

  it('gives a peer whose answer broke off with no row one short retry, and settles on the empty proof', async () => {
    const node = walkNode(async (attempt) => {
      await sleep(attempt === 1 ? 3_000 : 1_000);
      return attempt === 1 ? resetAfterPage() : answeredEmpty(STRAGGLER);
    });

    const { result } = await runJob(node);

    expect(node.asked.filter((peerId) => peerId === STRAGGLER)).toHaveLength(2);
    expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({
      emptyPeers: WALK.length,
      brokeOffWithoutRowsPeers: 1,
    });
    expect(result.cleanPlaneCompletions?.sharedMemory.incompleteResponders).toBeUndefined();
    expect(classify(result)).toMatchObject(SYNCED);
  });

  it('bounds that retry by the grace when the peer hangs again', async () => {
    const node = walkNode(async (attempt) => {
      await sleep(attempt === 1 ? 3_000 : ROUND_BOUND_MS);
      return attempt === 1 ? resetAfterPage() : timedOutAfterPage();
    });

    const { result, endedAtMs } = await runJob(node);

    expect(node.stragglerAskedAtMs).toHaveLength(2);
    expect(endedAtMs - node.stragglerAskedAtMs[1]!).toBeGreaterThanOrEqual(GRACE_MS);
    expect(endedAtMs - node.stragglerAskedAtMs[1]!).toBeLessThan(GRACE_MS + 2_000);
    expect(node.stragglerEndedAtMs).toHaveLength(1);
    expect(classify(result)).toMatchObject(SYNCED);
  });

  it('waits for the peer whose durable answer it holds, on a node that still runs the legacy durable lane, and still bounds its retry by the grace', async () => {
    // Leaving that peer while its shared memory still answers would drop the
    // durable answer the walk already holds, so pass 1 waits for it. The retry
    // asks no durable plane, and pass 1 counted that answer: it leaves the peer.
    const node = walkNode(async (attempt) => {
      await sleep(attempt === 1 ? RESET_AFTER_MS : ROUND_BOUND_MS);
      return attempt === 1 ? resetAfterPage() : timedOutAfterPage();
    }, { legacyDurableLane: true, stragglerPeer: WALK[0] });

    const { result, endedAtMs } = await runJob(node);

    expect(node.durableCalls()).toBe(1);
    expect(node.stragglerAskedAtMs).toHaveLength(2);
    expect(node.stragglerEndedAtMs[0]! - node.stragglerAskedAtMs[0]!).toBe(RESET_AFTER_MS);
    expect(node.stragglerAskedAtMs[1]!).toBeGreaterThanOrEqual(node.stragglerEndedAtMs[0]!);
    expect(endedAtMs - node.stragglerAskedAtMs[1]!).toBeGreaterThanOrEqual(GRACE_MS);
    expect(endedAtMs - node.stragglerAskedAtMs[1]!).toBeLessThan(GRACE_MS + 2_000);
    expect(node.stragglerEndedAtMs).toHaveLength(1);
    expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({
      emptyPeers: WALK.length - 1, brokeOffWithoutRowsPeers: 1,
    });
    expect(classify(result)).toMatchObject(SYNCED);

    await vi.advanceTimersByTimeAsync(ROUND_BOUND_MS);
    expect(node.stragglerEndedAtMs).toHaveLength(2);
  });

  it('cannot borrow an unanswered background request while waiting for admission', async () => {
    const node = walkNode(async (_attempt, agent) => {
      await sleep(30_000);
      const end = askStraggler(agent);
      await sleep(1_000);
      end();
      sharedMemoryPeerDeliveriesFor(agent).record(STRAGGLER, CG, PAGE_ROWS);
      return resetAfterPage();
    }, { asksItself: true });
    setTimeout(askStraggler(node.agent), 25_000);

    const { result } = await runJob(node);
    expect(node.stragglerEndedAtMs).toHaveLength(1);
    expect(classify(result)).toMatchObject(UNSYNCED);
  });

  it('counts a peer that delivers rows during final metadata refresh', async () => {
    let release!: () => void;
    const refreshing = new Promise<void>((resolve) => { release = resolve; });
    const node = walkNode(async (_attempt, agent) => {
      await refreshing;
      sharedMemoryPeerDeliveriesFor(agent).record(STRAGGLER, CG, PAGE_ROWS);
      await sleep(2_000);
      return resetAfterPage();
    });
    Object.assign(node.agent, { refreshMetaSyncedFlags: async () => {
      release();
      await sleep(1_000);
    } });

    const { result } = await runJob(node);
    expect(node.stragglerEndedAtMs).toHaveLength(1);
    expect(result.cleanPlaneCompletions?.sharedMemory.incompleteResponders).toBe(1);
    expect(classify(result)).toMatchObject(UNSYNCED);
  });

  it.each(['reset', 'throw', 'lease refusal'])('keeps rows across a deferred retry followed by a %s', async (failure) => {
    const node = walkNode(async (attempt, agent) => {
      await sleep(1_000);
      if (attempt === 1) return resetAfterPage();
      if (attempt === 2) {
        sharedMemoryPeerDeliveriesFor(agent).record(STRAGGLER, CG, PAGE_ROWS);
        return { ...deferredLocally(), shared: { ...deferredLocally().shared, bytesReceived: 2_048 } };
      }
      if (failure === 'throw') throw new Error('transport failed');
      if (failure === 'lease refusal') throw Object.assign(new Error('revoked'), {
        code: 'RFC64_SWM_RECOVERY_TARGET_REVOKED',
      });
      return resetBeforeFirstPage();
    });

    const { result } = await runJob(node);
    expect(node.stragglerAskedAtMs).toHaveLength(3);
    expect(result.cleanPlaneCompletions?.sharedMemory.incompleteResponders).toBe(1);
    expect(classify(result)).toMatchObject(UNSYNCED);
  });

  it.each([false, true])('bounds retry dispatch across waves, with a detached first round: %s', async (detached) => {
    const cap = CATCHUP_MAX_CONCURRENT_PEER_SYNCS;
    const retryPeers = new Set(WALK.slice(0, cap + 1));
    let active = 0;
    let peak = 0;
    const retries: number[] = [];
    const node = walkNode(async () => { throw new Error('unexpected fallback'); }, {
      roundForPeer: async (peerId, attempt, agent) => {
        const end = askStraggler(agent, peerId);
        peak = Math.max(peak, ++active);
        try {
          if (attempt === 2) retries.push(Date.now());
          if ((detached && peerId === WALK.at(-1)) || (!detached && attempt === 2)) {
            await sleep(ROUND_BOUND_MS);
            return resetBeforeFirstPage();
          }
          await sleep(ANSWER_MS);
          return attempt === 1 && retryPeers.has(peerId) ? resetAfterPage() : answeredEmpty(peerId);
        } finally {
          active -= 1;
          end();
        }
      },
    });

    const { result, endedAtMs } = await runJob(node);
    expect(peak).toBeLessThanOrEqual(cap);
    expect(retries).toHaveLength(detached ? retryPeers.size : cap);
    expect(endedAtMs - retries[0]!).toBeLessThan(GRACE_MS + 2_000);
    expect(new Set(node.asked).size).toBe(WALK.length);
    expect(classify(result)).toMatchObject(SYNCED);
    await vi.advanceTimersByTimeAsync(ROUND_BOUND_MS);
    expect(active).toBe(0);
  });

  it.each([false, true])('counts a continuation only when a detached retry frees a slot in time (%s)', async release => {
    vi.stubEnv('DKG_SWM_CATCHUP_PASS_BUDGET_MS', '5000');
    const cap = CATCHUP_MAX_CONCURRENT_PEER_SYNCS;
    const retries = WALK.slice(0, cap + 1);
    const queued = retries[cap]!;
    const manifest = WALK[cap + 1]!;
    let pending = 0;
    let retryStarted = 0;
    const continued: string[] = [];
    const node = walkNode(async () => { throw new Error('unexpected fallback'); }, {
      roundForPeer: async (peerId, attempt, agent) => {
        const end = askStraggler(agent, peerId);
        try {
          if (retries.includes(peerId) && attempt === 2) {
            retryStarted ||= Date.now();
            pending++;
            await sleep(release && peerId === retries[0] ? GRACE_MS + 2_000 : ROUND_BOUND_MS);
            pending--;
            return resetBeforeFirstPage();
          }
          if (attempt > 1) continued.push(peerId);
          await sleep(ANSWER_MS);
          if (retries.includes(peerId)) return resetAfterPage();
          const round = answeredEmpty(peerId);
          if (peerId === manifest) {
            round.shared.emptyResponses = 0;
            round.shared.failedPhases = 1;
            Object.assign(round.shared.swmCoverage, { snapshotsTotal: 2, snapshotsResolved: attempt, missingCount: 2 - attempt });
          }
          return round;
        } finally { end(); }
      },
    });
    const { result, endedAtMs } = await runJob(node);
    const diagnostics = result.diagnostics?.sharedMemory;
    expect(continued).toEqual(release ? [manifest] : []);
    expect(node.asked.filter(peer => peer === queued)).toEqual([queued]);
    expect(pending).toBe(release ? cap - 1 : cap);
    expect(diagnostics?.continuationPasses).toBe(release ? 1 : 0);
    if (!release) {
      const deadline = retryStarted + GRACE_MS + 5_000;
      expect(endedAtMs).toBeGreaterThanOrEqual(deadline);
      expect(endedAtMs).toBeLessThanOrEqual(deadline + 1_000);
      expect(diagnostics?.continuationStopReason).toBe('budget-exhausted');
    }
    await vi.advanceTimersByTimeAsync(ROUND_BOUND_MS);
    expect(pending).toBe(0);
    expect(node.asked.filter(peer => peer === queued)).toEqual([queued]);
  });

  it.each([false, true])('continues incomplete manifests in order within available slots (deadline crossed %s)', async expires => {
    if (expires) vi.stubEnv('DKG_SWM_CATCHUP_PASS_BUDGET_MS', '5000');
    const cap = CATCHUP_MAX_CONCURRENT_PEER_SYNCS;
    const retries = WALK.slice(0, cap - 1);
    const incomplete = WALK.slice(cap - 1, cap + 1);
    const continued: string[] = [];
    let active = 0, peak = 0;
    const node = walkNode(async () => { throw new Error('unexpected fallback'); }, {
      roundForPeer: async (peerId, attempt, agent) => {
        const end = askStraggler(agent, peerId);
        peak = Math.max(peak, ++active);
        try {
          if (attempt === 2 && incomplete.includes(peerId)) {
            expect(active).toBe(cap);
            continued.push(peerId);
            if (expires) await sleep(6_000);
          }
          await sleep(attempt === 2 && retries.includes(peerId) ? ROUND_BOUND_MS : ANSWER_MS);
          if (retries.includes(peerId)) return attempt === 1 ? resetAfterPage() : resetBeforeFirstPage();
          const round = answeredEmpty(peerId);
          if (incomplete.includes(peerId)) {
            round.shared.emptyResponses = 0;
            round.shared.failedPhases = 1;
            Object.assign(round.shared.swmCoverage, {
              snapshotsTotal: 2, snapshotsResolved: attempt, missingCount: 2 - attempt,
            });
          }
          return round;
        } finally { active--; end(); }
      },
    });
    const { result } = await runJob(node);
    expect(continued).toEqual(expires ? incomplete.slice(0, 1) : incomplete);
    const diagnostics = result.diagnostics?.sharedMemory;
    expect(diagnostics?.continuationPasses).toBe(1);
    expect(diagnostics?.swmCoverage).toMatchObject({ snapshotsResolved: 2, missingCount: 0 });
    if (expires) {
      expect(node.asked.filter(peer => peer === incomplete[1])).toEqual([incomplete[1]]);
      expect(diagnostics?.continuationStopReason).toBe('budget-exhausted');
    }
    expect(peak).toBe(cap);
    await vi.advanceTimersByTimeAsync(ROUND_BOUND_MS);
    expect(active).toBe(0);
  });

  it('dispatches a queued retry the moment a detached first pass returns its slot', async () => {
    const cap = CATCHUP_MAX_CONCURRENT_PEER_SYNCS;
    const retryPeers = new Set(WALK.slice(0, cap));
    let active = 0;
    let peak = 0;
    let releasedAt = 0;
    const retries: number[] = [];
    const node = walkNode(async () => { throw new Error('unexpected fallback'); }, {
      roundForPeer: async (peerId, attempt, agent) => {
        const end = askStraggler(agent, peerId);
        peak = Math.max(peak, ++active);
        try {
          if (peerId === WALK.at(-1)) {
            await sleep(20_000);
            releasedAt = Date.now();
            return resetBeforeFirstPage();
          }
          if (attempt === 2) retries.push(Date.now());
          await sleep(attempt === 2 ? 10_000 : ANSWER_MS);
          return attempt === 1 && retryPeers.has(peerId) ? resetAfterPage() : answeredEmpty(peerId);
        } finally {
          active--;
          end();
        }
      },
    });
    const { result } = await runJob(node);
    expect(peak).toBeLessThanOrEqual(cap);
    expect(retries).toHaveLength(cap);
    expect(retries.at(-1)!).toBeGreaterThanOrEqual(releasedAt);
    expect(retries.at(-1)! - releasedAt).toBeLessThanOrEqual(1_000);
    expect(classify(result)).toMatchObject(SYNCED);
  });

  it('keeps the graph unproven when the retry delivers rows and breaks off again', async () => {
    const node = walkNode(async (attempt, agent) => {
      if (attempt === 1) {
        await sleep(3_000);
        return resetAfterPage();
      }
      await sleep(1_000);
      sharedMemoryPeerDeliveriesFor(agent).record(STRAGGLER, CG, PAGE_ROWS);
      await sleep(1_000);
      return resetAfterPage();
    });

    const { result } = await runJob(node);

    expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({ incompleteResponders: 1 });
    expect(classify(result)).toMatchObject(UNSYNCED);
  });

  it('keeps the graph unproven when a peer it left delivers rows and breaks off before the job ends', async () => {
    // The straggler delivered no row before the walk left it. It delivers some,
    // and breaks off, while the job's retry of another peer is still out.
    const node = walkNode(async (_attempt, agent) => {
      await sleep(GRACE_MS + 8_000);
      sharedMemoryPeerDeliveriesFor(agent).record(STRAGGLER, CG, PAGE_ROWS);
      await sleep(1_000);
      return resetAfterPage();
    }, { other: RETRIED_LATE });

    const { result, endedAtMs } = await runJob(node);

    // The walk left it, and it delivered its rows before the job ended.
    expect(node.asked.filter((peerId) => peerId === STRAGGLER)).toHaveLength(1);
    expect(node.asked.filter((peerId) => peerId === WALK[0])).toHaveLength(2);
    expect(node.stragglerEndedAtMs).toHaveLength(1);
    expect(endedAtMs).toBeGreaterThan(node.stragglerEndedAtMs[0]!);
    expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({
      emptyPeers: WALK.length - 1,
      brokeOffWithoutRowsPeers: 1,
      incompleteResponders: 1,
    });
    expect(classify(result)).toMatchObject(UNSYNCED);
  });

  it('waits for the round of a peer it left once that peer delivers rows, and counts what the round fetched', async () => {
    const node = walkNode(async (_attempt, agent) => {
      await sleep(GRACE_MS + 8_000);
      sharedMemoryPeerDeliveriesFor(agent).record(STRAGGLER, CG, PAGE_ROWS);
      await sleep(ROUND_BOUND_MS - GRACE_MS - 8_000);
      const round = timedOutAfterPage();
      round.shared.fetchedDataTriples = PAGE_ROWS;
      return round;
    }, { other: RETRIED_LATE });

    const { result, endedAtMs } = await runJob(node);

    // Left a grace after the others proved the graph, and waited for after all.
    expect(node.stragglerEndedAtMs).toHaveLength(1);
    expect(node.stragglerEndedAtMs[0]! - node.stragglerAskedAtMs[0]!).toBe(ROUND_BOUND_MS);
    expect(endedAtMs).toBeGreaterThanOrEqual(node.stragglerEndedAtMs[0]!);
    expect(result.diagnostics?.sharedMemory.fetchedDataTriples).toBe(PAGE_ROWS);
    expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({ incompleteResponders: 1 });
    expect(classify(result)).toMatchObject(UNSYNCED);
  });

  it('keeps the graph unproven when a peer it left delivers rows and its round then ends in a host call refused since', async () => {
    // Its only answer reports a local deferral after the rows: the retry asks
    // the host again, which refuses a peer left, and the round ends reading as
    // a peer that never answered.
    const node = walkNode(async (attempt, agent) => {
      await sleep(GRACE_MS + 8_000);
      sharedMemoryPeerDeliveriesFor(agent).record(STRAGGLER, CG, PAGE_ROWS);
      await sleep(1_000);
      return { ...deferredLocally(), shared: { ...deferredLocally().shared, bytesReceived: 2_048 } };
    }, { other: RETRIED_LATE });

    const { result } = await runJob(node);

    expect(node.asked.filter((peerId) => peerId === STRAGGLER)).toHaveLength(1);
    expect(node.stragglerEndedAtMs).toHaveLength(1);
    expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({
      emptyPeers: WALK.length - 1,
      incompleteResponders: 1,
    });
    expect(classify(result)).toMatchObject(UNSYNCED);
  });

  it('waits for a peer whose partial page carried rows, and keeps the graph unproven when it breaks off', async () => {
    const node = walkNode(async (_attempt, agent) => {
      await sleep(1_000);
      // The page's rows of the graph: data this node may lack.
      sharedMemoryPeerDeliveriesFor(agent).record(STRAGGLER, CG, PAGE_ROWS);
      await sleep(ROUND_BOUND_MS - 1_000);
      return timedOutAfterPage();
    });

    const { result, endedAtMs } = await runJob(node);

    // The job waited out the straggler's whole round.
    expect(node.stragglerEndedAtMs).toHaveLength(1);
    expect(endedAtMs).toBeGreaterThanOrEqual(node.stragglerEndedAtMs[0]!);
    expect(node.stragglerEndedAtMs[0]! - node.stragglerAskedAtMs[0]!).toBe(ROUND_BOUND_MS);
    expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({
      emptyPeers: WALK.length - 1,
      incompleteResponders: 1,
    });
    expect(classify(result)).toMatchObject(UNSYNCED);
  });

  it('waits the same way for a peer that delivered rows in a round a few minutes before this job', async () => {
    // Its unverified prefix may still be kept, so its rows may be missing here.
    const node = walkNode(async () => {
      await sleep(ROUND_BOUND_MS);
      return timedOutAfterPage();
    });
    sharedMemoryPeerDeliveriesFor(node.agent).record(STRAGGLER, CG, PAGE_ROWS);
    vi.setSystemTime(Date.now() + 5 * 60_000);

    const { result } = await runJob(node);

    expect(node.stragglerEndedAtMs).toHaveLength(1);
    expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({ incompleteResponders: 1 });
    expect(classify(result)).toMatchObject(UNSYNCED);
  });

  it('waits for a peer this node keeps deferring for local backpressure, and keeps the graph unproven when it then delivers rows and breaks off', async () => {
    // The peer was not asked while its rounds were refused here, so its
    // silence proved nothing; once admitted it serves the graph's rows.
    let admittedAtMs: number | undefined;
    let deliveredAtMs: number | undefined;
    const node = walkNode(async (_attempt, agent) => {
      admittedAtMs ??= Date.now() + 30_000;
      if (Date.now() < admittedAtMs) return deferredLocally();
      const answered = askStraggler(agent);
      try {
        await sleep(1_000);
        sharedMemoryPeerDeliveriesFor(agent).record(STRAGGLER, CG, PAGE_ROWS);
        deliveredAtMs = Date.now();
        await sleep(1_000);
        return timedOutAfterPage();
      } finally {
        answered();
      }
    }, { asksItself: true });

    const { result, endedAtMs } = await runJob(node);

    expect(node.stragglerAskedAtMs.length).toBeGreaterThan(2);
    expect(deliveredAtMs).toBeDefined();
    expect(endedAtMs).toBeGreaterThanOrEqual(node.stragglerEndedAtMs.at(-1)!);
    expect(result).toMatchObject({ peersTried: WALK.length, peersResponded: WALK.length });
    expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({
      emptyPeers: WALK.length - 1,
      incompleteResponders: 1,
    });
    expect(classify(result)).toMatchObject(UNSYNCED);
  });

  it('waits for a peer whose round sits in this node\'s admission queue past the grace, and gives it a whole grace once it has the request', async () => {
    let askedPeerAtMs: number | undefined;
    const node = walkNode(async (_attempt, agent) => {
      // Queued here for a slot: nothing is on the wire yet.
      await sleep(30_000);
      askedPeerAtMs = Date.now();
      const answered = askStraggler(agent);
      try {
        await sleep(ROUND_BOUND_MS);
        return timedOutAfterPage();
      } finally {
        answered();
      }
    }, { asksItself: true });

    const { result, endedAtMs } = await runJob(node);

    expect(askedPeerAtMs).toBeDefined();
    expect(endedAtMs - askedPeerAtMs!).toBeGreaterThanOrEqual(GRACE_MS);
    expect(endedAtMs - askedPeerAtMs!).toBeLessThan(GRACE_MS + 2_000);
    expect(node.stragglerEndedAtMs).toEqual([]);
    expect(classify(result)).toMatchObject(SYNCED);
  });

  it('waits for every peer, as before, with DKG_CATCHUP_STRAGGLER_GRACE_MS=off', async () => {
    process.env.DKG_CATCHUP_STRAGGLER_GRACE_MS = 'off';
    const node = walkNode(async () => {
      await sleep(ROUND_BOUND_MS);
      return timedOutAfterPage();
    });

    const { result } = await runJob(node);

    expect(node.stragglerEndedAtMs).toHaveLength(1);
    expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({ incompleteResponders: 1 });
    expect(classify(result)).toMatchObject(UNSYNCED);
  });
});
