import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  backpressureRegistry,
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  createOperationContext,
  DKG_ONTOLOGY,
  PROTOCOL_SYNC_CHANGELOG,
  syncProgressUsage,
} from '@origintrail-official/dkg-core';
import { ChangelogStore, OxigraphStore, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { DEFAULT_SYNC_SHARED_MEMORY_QUEUE_LIMIT } from '../src/sync/shared-memory-reserve.js';
import { ControlPlaneRefusalSummary, syncRefusalReporter } from '../src/sync/control-plane-refusals.js';
import {
  getSyncBackpressureSnapshot,
  resolveSyncGlobalBackpressure,
  syncAdmissionWouldBeRefused,
  withGlobalSyncBackpressure,
  type SyncGlobalBackpressurePolicy,
} from '../src/sync/backpressure.js';
import { runCuratorMetaRefreshFromPeer } from '../src/curator-meta-refresh.js';
import { holdsAuthoritativePublicDefinitionV1 } from '../src/context-graph-meta-confirmation.js';
import { buildAuthoritativePublicMetaQuads } from '../src/context-graph-public-meta-proof.js';
import { LifecycleSyncMethods } from '../src/dkg-agent-lifecycle.js';
import * as ownedRound from '../src/durable-recovery-owned-round.js';
import { DurableRecoveryRunner, type DurableRecoveryRunnerDependencies } from '../src/sync/durable-recovery-runner.js';
import { DurableRecoveryTurns } from '../src/sync/durable-recovery-turns.js';
import { DurableRecoveryProgress } from '../src/sync/durable-recovery-progress.js';
import * as recoveryGraph from '../src/durable-recovery-graph.js';
import { MemorySyncCheckpointStore } from '../src/sync/checkpoint/state.js';
import { createIncompleteDurableSyncResult } from '../src/sync/durable-progress.js';
import type { SyncAdmissionSource, SyncSchedulerLane } from '../src/sync/policy.js';
import { AgentConfigOwner } from '../src/agent-config-owner.js';
import type { ResolvedDKGAgentConfig } from '../src/dkg-agent-types.js';
import { manualClock } from './_helpers/manual-clock.js';
import { pageResult } from './_helpers/sync-requester-fixtures.js';

// Issue #3280: a member configured with one sync slot and no queue
// (`syncGlobalMaxInflight: 1`, `syncGlobalQueueLimit: 0`) refused every
// metadata refresh while another transfer held that slot, with
// "Meta refresh for <graph> failed: Sync backpressure rejected durable:control-plane
// (global inflight=1/1, queued=0/0)". It never obtained a registered graph's
// definition or a private graph's member list.

const RESERVE_ENV = 'DKG_SYNC_CONTROL_PLANE_RESERVED_INFLIGHT';
const SHARED_MEMORY_RESERVE_ENV = 'DKG_SYNC_SHARED_MEMORY_RESERVED_INFLIGHT';
/** Every variable that overrides the policies these tests resolve. */
const SYNC_ENV = [
  RESERVE_ENV,
  SHARED_MEMORY_RESERVE_ENV,
  'DKG_SYNC_GLOBAL_MAX_INFLIGHT',
  'DKG_SYNC_GLOBAL_LIMIT',
  'DKG_SYNC_GLOBAL_QUEUE_LIMIT',
] as const;
const ctx = createOperationContext('sync');
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const OWNER = '0x7171717171717171717171717171717171717171';
const SERVING_PEER_ID = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';

interface Admission {
  policy: SyncGlobalBackpressurePolicy;
  ctx: typeof ctx;
  label: string;
  contextGraphId?: string;
  lane: SyncSchedulerLane;
  source: SyncAdmissionSource;
  logInfo?: (opCtx: unknown, message: string) => void;
}

function oneSlotNoQueue(): SyncGlobalBackpressurePolicy {
  return resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 0 });
}

function longTransfer(policy: SyncGlobalBackpressurePolicy, contextGraphId = 'urn:cg:large'): Admission {
  return {
    policy,
    ctx,
    contextGraphId,
    label: `durable:${contextGraphId}:peer`,
    lane: 'durable',
    source: 'on-connect',
  };
}

/** The admission of a standalone curator metadata refresh (`fetchAuthoritativeMetaSnapshot`). */
function metadataRefresh(policy: SyncGlobalBackpressurePolicy, contextGraphId: string): Admission {
  return {
    policy,
    ctx,
    contextGraphId,
    label: 'durable:control-plane',
    lane: 'durable',
    source: 'control-plane',
  };
}

function sharedMemoryPull(policy: SyncGlobalBackpressurePolicy, contextGraphId: string): Admission {
  return {
    policy,
    ctx,
    contextGraphId,
    label: `shared-memory:${contextGraphId}:peer`,
    lane: 'shared_memory',
    source: 'on-connect',
  };
}

interface Held {
  /** Resolves when the work runs. */
  started: Promise<void>;
  /** Settles when the work has ended, or rejects when it was refused. */
  done: Promise<unknown>;
  release: () => void;
}

/**
 * Admit work that keeps its slot until `release()`. Work released while still
 * queued ends as soon as it starts.
 */
function holdWith(admit: (work: () => Promise<void>) => Promise<unknown>): Held {
  let release: (() => void) | undefined;
  let released = false;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const done = admit(() => new Promise<void>((resolve) => {
    release = resolve;
    markStarted();
    if (released) resolve();
  }));
  return {
    started,
    done,
    release: () => {
      released = true;
      release?.();
    },
  };
}

const hold = (admission: Admission) => holdWith((work) => withGlobalSyncBackpressure(admission, work));

/** Wait until held work runs; a refusal fails the test at once instead of hanging it. */
async function running(work: Held): Promise<void> {
  await Promise.race([work.started, work.done]);
}

/**
 * Run a test whose held work is always released, so a failed assertion never
 * leaves a slot of the one sync-global scheduler held for the tests after it.
 */
async function withHolds(test: (keep: (work: Held) => Held) => Promise<void>): Promise<void> {
  const held: Held[] = [];
  try {
    await test((work) => {
      held.push(work);
      return work;
    });
  } finally {
    for (const work of held) work.release();
    await Promise.allSettled(held.map((work) => work.done));
  }
}

function published() {
  return backpressureRegistry.capture().schedulers.find(
    (scheduler) => scheduler.scheduler === 'sync-global',
  );
}


let savedEnv: Partial<Record<(typeof SYNC_ENV)[number], string>> = {};
let skippedMs = 0;

beforeEach(() => {
  // A refusal keeps its lane `saturated` for a minute on the scheduler that
  // all tests share, so each test starts more than a minute after the last.
  const real = performance.now.bind(performance);
  skippedMs += 61_000;
  vi.spyOn(performance, 'now').mockImplementation(() => real() + skippedMs);
  savedEnv = {};
  for (const name of SYNC_ENV) {
    if (process.env[name] !== undefined) savedEnv[name] = process.env[name];
    delete process.env[name];
  }
});

afterEach(() => {
  for (const name of SYNC_ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  vi.restoreAllMocks();
});

describe('pressure report of the general pool and the reserves (#3280)', () => {
  const lane = (name: string) => published()!.lanes.find((row) => row.lane === name);

  it('reports a full general queue as saturated whatever room the reserves have', () => withHolds(async (keep) => {
    const policy = resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 10, syncGlobalQueueLimit: 20 });
    for (let i = 0; i < 29; i += 1) keep(hold(longTransfer(policy, `urn:cg:transfer-${i}`)));
    await tick();
    expect(syncAdmissionWouldBeRefused(policy, longTransfer(policy))).toBe(false);
    expect(published()!.state).toBe('degraded');
    keep(hold(longTransfer(policy, 'urn:cg:transfer-29')));
    await tick();

    expect(syncAdmissionWouldBeRefused(policy, longTransfer(policy))).toBe(true);
    expect(published()!.state).toBe('saturated');
    expect(published()).toMatchObject({
      // The sums stay as they were: everything the scheduler can admit.
      totals: { queued: 20, queueLimit: 36, inflight: 10, inflightLimit: 12 },
      pools: [
        { pool: 'general', queued: 20, queueLimit: 20, inflight: 10, inflightLimit: 10 },
        { pool: 'shared-memory', queued: 0, queueLimit: 16, inflight: 0, inflightLimit: 1 },
        { pool: 'control-plane', queued: 0, queueLimit: 0, inflight: 0, inflightLimit: 1 },
      ],
    });
    expect(lane('durable')).toMatchObject({
      state: 'saturated',
      stateReasons: ['depth'],
      poolPressure: { pool: 'general', queued: 20, queueLimit: 20 },
    });
  }));

  it('shows full reserves, and does not hold them against a transfer that still has room', () => withHolds(async (keep) => {
    const policy = resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 4 });
    keep(hold(longTransfer(policy)));
    keep(hold(metadataRefresh(policy, 'urn:cg:private')));
    for (let i = 0; i <= DEFAULT_SYNC_SHARED_MEMORY_QUEUE_LIMIT; i += 1) keep(hold(sharedMemoryPull(policy, `urn:cg:pull-${i}`)));
    keep(hold(longTransfer(policy, 'urn:cg:queued-transfer')));
    await tick();

    expect(syncAdmissionWouldBeRefused(policy, sharedMemoryPull(policy, 'urn:cg:small'))).toBe(true);
    expect(syncAdmissionWouldBeRefused(policy, longTransfer(policy, 'urn:cg:other'))).toBe(false);
    expect(published()!.state).toBe('saturated');
    expect(published()).toMatchObject({
      totals: { queued: 17, queueLimit: 20, inflight: 3, inflightLimit: 3 },
      pools: [
        { pool: 'general', queued: 1, queueLimit: 4, inflight: 1, inflightLimit: 1 },
        { pool: 'shared-memory', queued: 16, queueLimit: 16, inflight: 1, inflightLimit: 1 },
        { pool: 'control-plane', queued: 0, queueLimit: 0, inflight: 1, inflightLimit: 1 },
      ],
    });
    expect(lane('shared_memory')).toMatchObject({
      state: 'saturated',
      stateReasons: ['depth'],
      poolPressure: { pool: 'shared-memory', queued: 16, queueLimit: 16 },
    });
    expect(lane('durable')).toMatchObject({
      state: 'healthy', stateReasons: [], poolPressure: { pool: 'general', queued: 1, queueLimit: 4 },
    });
  }));

  it('counts work where it waits, then where it runs', () => withHolds(async (keep) => {
    const policy = resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 4 });
    const pools = () => Object.fromEntries(
      published()!.pools!.map(({ pool, queued, inflight }) => [pool, `${inflight} running, ${queued} queued`]),
    );
    const transfer = keep(hold(longTransfer(policy)));
    for (const id of ['first', 'second']) {
      keep(hold(sharedMemoryPull(policy, `urn:cg:${id}`)));
      keep(hold(metadataRefresh(policy, `urn:cg:${id}`)));
    }
    await tick();
    // The second refresh waits in the general queue: its reserve has none.
    expect(pools()).toEqual({
      general: '1 running, 1 queued', 'shared-memory': '1 running, 1 queued', 'control-plane': '1 running, 0 queued',
    });

    // The waiting pull asked first, so the freed general slot is its own.
    transfer.release();
    await transfer.done;
    await tick();
    expect(pools()).toEqual({
      general: '1 running, 1 queued', 'shared-memory': '1 running, 0 queued', 'control-plane': '1 running, 0 queued',
    });
  }));

  it('reports only the general pool when both reserves are off', () => {
    process.env[RESERVE_ENV] = '0';
    process.env[SHARED_MEMORY_RESERVE_ENV] = '0';
    resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 2 });
    expect(published()!.pools).toEqual([
      { pool: 'general', queued: 0, queueLimit: 2, inflight: 0, inflightLimit: 1 },
    ]);
  });
});

describe('reserved control-plane slot (#3280)', () => {
  it('runs a metadata refresh while a long transfer of another graph holds the only slot', () => withHolds(async (keep) => {
    const policy = oneSlotNoQueue();
    await running(keep(hold(longTransfer(policy))));
    const messages: string[] = [];

    let refreshed = false;
    await withGlobalSyncBackpressure({
      ...metadataRefresh(policy, 'urn:cg:private'),
      logInfo: (_ctx, message) => { messages.push(message); },
    }, async () => { refreshed = true; });

    expect(refreshed).toBe(true);
    expect(messages).toEqual([
      'Sync backpressure running durable:control-plane in a reserved control-plane slot '
        + '(global inflight=1/1, queued=0/0, reserved control-plane inflight=1/1)',
    ]);
    // The transfer kept the general slot throughout.
    expect(getSyncBackpressureSnapshot(policy)).toMatchObject({ inflight: 1, queued: 0 });
  }));

  it('keeps large transfers bounded as before: the reserve is not theirs', () => withHolds(async (keep) => {
    const policy = oneSlotNoQueue();
    await running(keep(hold(longTransfer(policy))));
    await running(keep(hold(metadataRefresh(policy, 'urn:cg:private'))));

    await expect(withGlobalSyncBackpressure(
      longTransfer(policy, 'urn:cg:second-large'),
      async () => undefined,
    )).rejects.toMatchObject({
      reason: 'queue_full',
      message: 'Sync backpressure rejected durable:urn:cg:second-large:peer (global inflight=1/1, queued=0/0)',
    });
    await expect(withGlobalSyncBackpressure(
      { policy, ctx, label: 'changelog:urn:cg:small', lane: 'changelog', source: 'reconcile' },
      async () => undefined,
    )).rejects.toMatchObject({ reason: 'queue_full' });
    // Each reserve has its own slot: a shared-memory pull still runs.
    await expect(withGlobalSyncBackpressure(
      sharedMemoryPull(policy, 'urn:cg:small'),
      async () => 'pulled',
    )).resolves.toBe('pulled');
    expect(getSyncBackpressureSnapshot(policy)).toMatchObject({ inflight: 1, queued: 0 });
  }));

  it('refuses a second refresh at once, as before, while the reserved slot is busy too', () => withHolds(async (keep) => {
    // No queue of its own: an inbound request's authorization, which holds a
    // responder slot meanwhile, or a loop over peers gets its answer at once.
    const policy = oneSlotNoQueue();
    await running(keep(hold(longTransfer(policy))));
    await running(keep(hold(metadataRefresh(policy, 'urn:cg:first'))));

    expect(syncAdmissionWouldBeRefused(policy, metadataRefresh(policy, 'urn:cg:second'))).toBe(true);
    await expect(withGlobalSyncBackpressure(
      metadataRefresh(policy, 'urn:cg:second'),
      async () => undefined,
    )).rejects.toMatchObject({
      reason: 'queue_full',
      message: 'Sync backpressure rejected durable:control-plane '
        + '(global inflight=1/1, queued=0/0, reserved control-plane inflight=1/1)',
    });
    // Nothing waits for the general slot, so it goes to whatever asks next.
    expect(getSyncBackpressureSnapshot(policy)).toMatchObject({ inflight: 1, queued: 0 });
  }));

  it('hands a refusal to the admission\'s reporter, which counts refused refreshes and durable syncs and logs every other refusal', () => withHolds(async (keep) => {
    const policy = oneSlotNoQueue();
    await running(keep(hold(longTransfer(policy))));
    await running(keep(hold(metadataRefresh(policy, 'urn:cg:first'))));
    const messages: string[] = [];
    const summaryLines: string[] = [];
    const logInfo = (_ctx: unknown, message: string) => { messages.push(message); };
    const summary = new ControlPlaneRefusalSummary({ emit: (line) => summaryLines.push(line) });
    const reported = (admission: Admission) => ({
      ...admission,
      logInfo,
      reportRefusal: syncRefusalReporter(admission, summary, logInfo),
    });

    for (const contextGraphId of ['urn:cg:second', 'urn:cg:third', 'urn:cg:second']) {
      await expect(withGlobalSyncBackpressure(reported(metadataRefresh(policy, contextGraphId)), async () => undefined))
        .rejects.toMatchObject({ reason: 'queue_full', reported: 'summary', state: 'global inflight=1/1, queued=0/0, reserved control-plane inflight=1/1' });
    }
    // A durable sync refused for the same lack of a slot is counted under its source.
    await expect(withGlobalSyncBackpressure(reported(longTransfer(policy, 'urn:cg:second-large')), async () => undefined))
      .rejects.toMatchObject({ reason: 'queue_full', reported: 'summary', state: 'global inflight=1/1, queued=0/0' });
    // Work of another lane keeps its own line.
    const changelog: Admission = {
      policy, ctx, contextGraphId: 'urn:cg:changelog', label: 'changelog:urn:cg:changelog:peer', lane: 'changelog', source: 'on-connect',
    };
    await expect(withGlobalSyncBackpressure(reported(changelog), async () => undefined)).rejects.toMatchObject({ reason: 'queue_full', reported: 'logged' });
    // Without a reporter the admission logs every refusal itself.
    await expect(withGlobalSyncBackpressure({ ...metadataRefresh(policy, 'urn:cg:fourth'), logInfo }, async () => undefined))
      .rejects.toMatchObject({ reason: 'queue_full', reported: 'logged' });

    // Diagnostics alone do not claim that an admission with no reporter was logged.
    await expect(withGlobalSyncBackpressure(metadataRefresh(policy, 'urn:cg:unreported'), async () => undefined))
      .rejects.toMatchObject({ reason: 'queue_full', reported: 'not-reported', state: expect.any(String) });

    expect(messages).toEqual([
      'Sync backpressure rejected changelog:urn:cg:changelog:peer (global inflight=1/1, queued=0/0)',
      'Sync backpressure rejected durable:control-plane (global inflight=1/1, queued=0/0, reserved control-plane inflight=1/1)',
    ]);
    summary.flush();
    expect(summaryLines).toEqual([
      expect.stringMatching(
        /^Sync backpressure rejected durable:control-plane 3 time\(s\) in the last \d+ s for 2 graph\(s\), each asked again later \(last: global inflight=1\/1, queued=0\/0, reserved control-plane inflight=1\/1\)$/,
      ),
      expect.stringMatching(
        /^Sync backpressure rejected durable:on-connect 1 time\(s\) in the last \d+ s for 1 graph\(s\), each asked again later \(last: global inflight=1\/1, queued=0\/0\)$/,
      ),
    ]);
  }));

  it('waits in the general queue where the node has one, and takes the reserved slot when it frees', () => withHolds(async (keep) => {
    const policy = resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 2 });
    const transfer = keep(hold(longTransfer(policy)));
    await running(transfer);
    const first = keep(hold(metadataRefresh(policy, 'urn:cg:first')));
    await running(first);
    const messages: string[] = [];
    const second = keep(hold({
      ...metadataRefresh(policy, 'urn:cg:second'),
      logInfo: (_ctx, message) => { messages.push(message); },
    }));
    const queuedTransfer = keep(hold(longTransfer(policy, 'urn:cg:queued-transfer')));
    await tick();

    expect(messages).toEqual([
      'Sync backpressure queued durable:control-plane '
        + '(global inflight=1/1, queued=0/2, reserved control-plane inflight=1/1)',
    ]);
    expect(getSyncBackpressureSnapshot(policy)).toMatchObject({ inflight: 1, queued: 2 });

    // The reserved slot frees: the waiting refresh takes it, and the waiting
    // transfer still waits for the general slot.
    first.release();
    await first.done;
    await running(second);
    expect(messages[1]).toBe(
      'Sync backpressure running durable:control-plane in a reserved control-plane slot '
        + '(global inflight=1/1, queued=1/2, reserved control-plane inflight=1/1)',
    );
    expect(getSyncBackpressureSnapshot(policy)).toMatchObject({ inflight: 1, queued: 1 });

    transfer.release();
    await transfer.done;
    await running(queuedTransfer);
    expect(getSyncBackpressureSnapshot(policy)).toMatchObject({ inflight: 1, queued: 0 });
  }));

  it('uses a general slot first and the reserve only under pressure, without narrowing general capacity', () => withHolds(async (keep) => {
    const policy = oneSlotNoQueue();
    const messages: string[] = [];
    const general = keep(hold({
      ...metadataRefresh(policy, 'urn:cg:general'),
      logInfo: (_ctx, message) => { messages.push(message); },
    }));
    await running(general);
    expect(messages).toEqual([
      'Sync backpressure running durable:control-plane '
        + '(global inflight=1/1, queued=0/0, reserved control-plane inflight=0/1)',
    ]);
    // Unchanged: a transfer still waits for the general slot.
    await expect(withGlobalSyncBackpressure(longTransfer(policy), async () => undefined))
      .rejects.toMatchObject({ reason: 'queue_full' });

    await running(keep(hold(metadataRefresh(policy, 'urn:cg:reserved'))));
    general.release();
    await general.done;

    // The reserved refresh is outside the general count: the freed general
    // slot takes a transfer while that refresh still runs.
    await running(keep(hold(longTransfer(policy))));
    expect(getSyncBackpressureSnapshot(policy)).toMatchObject({ inflight: 1, queued: 0 });
  }));

  it('keeps the shared-memory reserve for a shared-memory pull, whatever its source', () => withHolds(async (keep) => {
    const policy = oneSlotNoQueue();
    await running(keep(hold(longTransfer(policy))));
    const messages: string[] = [];

    await withGlobalSyncBackpressure({
      ...sharedMemoryPull(policy, 'urn:cg:small'),
      source: 'control-plane',
      logInfo: (_ctx, message) => { messages.push(message); },
    }, async () => undefined);

    expect(messages).toEqual([
      'Sync backpressure running shared-memory:urn:cg:small:peer in a reserved shared-memory slot '
        + '(global inflight=1/1, queued=0/0, reserved shared-memory inflight=1/1, queued=0/16)',
    ]);
  }));

  it('restores the refusal when the reserve is switched off', () => withHolds(async (keep) => {
    process.env[RESERVE_ENV] = '0';
    const policy = oneSlotNoQueue();
    await running(keep(hold(longTransfer(policy))));

    expect(syncAdmissionWouldBeRefused(policy, metadataRefresh(policy, 'urn:cg:private'))).toBe(true);
    await expect(withGlobalSyncBackpressure(
      metadataRefresh(policy, 'urn:cg:private'),
      async () => undefined,
    )).rejects.toMatchObject({
      reason: 'queue_full',
      message: 'Sync backpressure rejected durable:control-plane (global inflight=1/1, queued=0/0)',
    });
  }));

  it('leaves control-plane work to the fast partition under partitioned admission', async () => {
    const policy = resolveSyncGlobalBackpressure({ syncAdmission: {} });
    // The shared-memory reserve grows the slow lane; nothing grows the fast one.
    expect(published()).toMatchObject({
      capacityModel: 'partitioned',
      totals: { inflightLimit: 11, queueLimit: 72 + DEFAULT_SYNC_SHARED_MEMORY_QUEUE_LIMIT },
    });
    expect(published()!.lanes.find((lane) => lane.lane === 'fast'))
      .toMatchObject({ inflightLimit: 8, queueLimit: 64 });
    const messages: string[] = [];
    await withGlobalSyncBackpressure({
      ...metadataRefresh(policy, 'urn:cg:private'),
      logInfo: (_ctx, message) => { messages.push(message); },
    }, async () => undefined);
    expect(messages).toEqual(['Sync backpressure running durable:control-plane (global inflight=1/10, queued=0/72)']);
  });

  it('counts the reserve in the scheduler capacity it publishes: one slot more, no queue', () => {
    resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 0 });
    expect(published()).toMatchObject({
      capacityModel: 'shared',
      totals: { inflightLimit: 3, queueLimit: DEFAULT_SYNC_SHARED_MEMORY_QUEUE_LIMIT },
    });

    process.env[SHARED_MEMORY_RESERVE_ENV] = '0';
    resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 0 });
    expect(published()).toMatchObject({ totals: { inflightLimit: 2, queueLimit: 0 } });

    process.env[RESERVE_ENV] = '0';
    resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 0 });
    expect(published()).toMatchObject({ totals: { inflightLimit: 1, queueLimit: 0 } });
  });
});

/** A public root `_meta` declaration of `OWNER`'s graph, as a serving peer holds it. */
function servedPublicMetaQuads(contextGraphId: string): Quad[] {
  return [
    ...buildAuthoritativePublicMetaQuads(contextGraphId),
    {
      subject: contextGraphDataGraphUri(contextGraphId),
      predicate: DKG_ONTOLOGY.DKG_CURATOR,
      object: `did:dkg:agent:${OWNER}`,
      graph: contextGraphMetaGraphUri(contextGraphId),
    },
  ];
}

/** The refresh of the RFC-64 metadata bootstrap: a relayed public declaration. */
const BOOTSTRAP_REFRESH = Object.freeze({
  force: true,
  requirePublicDefinition: true,
  ignoreRegistrationBinding: true,
  expectedCuratorAddress: OWNER,
});

/**
 * The member of the issue: one sync slot, no queue, and the production
 * admission path (`runContextGraphSyncWithBackpressure`) under a real curator
 * metadata refresh. Only the network edge (`fetchSyncPages`) is stubbed.
 */
function createOneSlotMember(store: TripleStore, contextGraphId: string) {
  const fetches: string[] = [];
  const noop = () => {};
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const summaryLines: string[] = [];
  const stop = new AbortController();
  const configOwner = new AgentConfigOwner({ syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 0 } as unknown as ResolvedDKGAgentConfig);
  const durableRecoveryProgress = new DurableRecoveryProgress(configOwner.syncScope);
  const agent = {
    configOwner,
    config: configOwner.view,
    peerId: 'local-peer',
    node: {
      stopSignal: stop.signal,
      libp2p: { getConnections: () => [{ remotePeer: { toString: () => SERVING_PEER_ID } }] },
    },
    metaRefreshTimestamps: new Map<string, number>(),
    runContextGraphSyncWithBackpressure: LifecycleSyncMethods.prototype.runContextGraphSyncWithBackpressure,
    fetchSyncPages: async (_ctx: unknown, _peer: string, cg: string, _swm: boolean, phase: string) => {
      fetches.push(phase);
      return pageResult(cg, phase, { quads: servedPublicMetaQuads(contextGraphId) });
    },
    store,
    oversizeTombstoneLog: { record: noop },
    invalidateListContextGraphsCache: noop,
    contextGraphMetaProjection: { markDirty: noop },
    subscribedContextGraphs: new Map([[contextGraphId, {}]]),
    syncCheckpoints: new Map<string, number>(),
    durableRecoveryProgress,
    durableRecovery: new DurableRecoveryRunner({ observer: durableRecoveryProgress }),
    log,
    controlPlaneRefusals: new ControlPlaneRefusalSummary({ emit: (line) => summaryLines.push(line) }),
  };
  /** Admit work through this member's admission path, held until released. */
  const admit = (otherGraphId: string, label: string, source: SyncAdmissionSource) => holdWith(
    (work) => LifecycleSyncMethods.prototype.runContextGraphSyncWithBackpressure.call(
      agent as never,
      ctx,
      otherGraphId,
      'durable',
      label,
      work,
      { source },
    ),
  );
  return { agent, fetches, log, admit, summaryLines, stop };
}

describe('metadata refresh on a node with one sync slot and no queue (#3280)', () => {
  it('installs a graph\'s definition while a long transfer of another graph holds the only slot', () => withHolds(async (keep) => {
    const contextGraphId = `${OWNER}/one-slot-member`;
    const store = new OxigraphStore();
    try {
      const member = createOneSlotMember(store, contextGraphId);
      await running(keep(member.admit('urn:cg:other-verified', 'durable:urn:cg:other-verified:peer', 'on-connect')));

      await expect(runCuratorMetaRefreshFromPeer(member.agent, contextGraphId, SERVING_PEER_ID, BOOTSTRAP_REFRESH))
        .resolves.toBe(true);

      expect(member.fetches).toEqual(['meta']);
      await expect(holdsAuthoritativePublicDefinitionV1(store, contextGraphId)).resolves.toBe(true);
      expect(member.log.warn).not.toHaveBeenCalled();
    } finally {
      await store.close();
    }
  }));

  it('fails at once, without waiting, while the reserved slot is busy too, and is counted, not logged', () => withHolds(async (keep) => {
    const contextGraphId = `${OWNER}/busy-member`;
    const store = new OxigraphStore();
    try {
      const member = createOneSlotMember(store, contextGraphId);
      await running(keep(member.admit('urn:cg:other-verified', 'durable:urn:cg:other-verified:peer', 'on-connect')));
      await running(keep(member.admit('urn:cg:other-private', 'durable:control-plane', 'control-plane')));

      await expect(runCuratorMetaRefreshFromPeer(member.agent, contextGraphId, SERVING_PEER_ID, BOOTSTRAP_REFRESH))
        .resolves.toBe(false);

      expect(member.fetches).toEqual([]);
      // Neither the admission's line nor the refresh's warning: one line per interval instead.
      expect(member.log.info).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('rejected'));
      expect(member.log.warn).not.toHaveBeenCalled();
      // Counted, and logged when the node stops (or when its interval ends).
      expect(member.summaryLines).toEqual([]);
      member.stop.abort();
      expect(member.summaryLines).toEqual([
        expect.stringMatching(
          /^Sync backpressure rejected durable:control-plane 1 time\(s\) in the last \d+ s for 1 graph\(s\), each asked again later \(last: global inflight=1\/1, queued=0\/0, reserved control-plane inflight=1\/1\)$/,
        ),
      ]);
      await expect(holdsAuthoritativePublicDefinitionV1(store, contextGraphId)).resolves.toBe(false);
    } finally {
      await store.close();
    }
  }));

  it('counts a durable sync refused at once under its source, without a line of its own', () => withHolds(async (keep) => {
    const store = new OxigraphStore();
    try {
      const member = createOneSlotMember(store, `${OWNER}/durable-refusals`);
      await running(keep(member.admit('urn:cg:other-verified', 'durable:urn:cg:other-verified:peer', 'on-connect')));
      for (const graph of ['urn:cg:first', 'urn:cg:second']) {
        await expect(keep(member.admit(graph, `durable:${graph}:peer`, 'vm-recovery')).done)
          .rejects.toMatchObject({ reason: 'queue_full' });
      }

      expect(member.log.info).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('rejected'));
      member.stop.abort();
      expect(member.summaryLines).toEqual([
        expect.stringMatching(/^Sync backpressure rejected durable:vm-recovery 2 time\(s\) in the last \d+ s for 2 graph\(s\)/),
      ]);
    } finally {
      await store.close();
    }
  }));

  it('lets the recovery runner read whether a slice would be admitted now, and the current stop signal', () => withHolds(async (keep) => {
    const contextGraphId = `${OWNER}/recovery-probe`;
    const store = new OxigraphStore();
    const run = vi.spyOn(DurableRecoveryRunner.prototype, 'run');
    try {
      const member = createOneSlotMember(store, contextGraphId);
      let dependencies!: DurableRecoveryRunnerDependencies;
      run.mockImplementation(async (input) => {
        dependencies = input.dependencies;
        return { outcome: 'deferred', result: createIncompleteDurableSyncResult(), peerResults: [], slices: 0, safeOffset: 0 };
      });
      await LifecycleSyncMethods.prototype.syncDurableRecoveryContextGraph.call(member.agent as never, contextGraphId);

      expect(dependencies.admissionAvailable!()).toBe(true);
      expect(dependencies.stopSignal!()).toBe(member.stop.signal);
      await running(keep(member.admit('urn:cg:other-verified', 'durable:urn:cg:other-verified:peer', 'on-connect')));
      // The read claims nothing: the slot is still taken by the transfer, and asking again gives the same answer.
      expect(dependencies.admissionAvailable!()).toBe(false);
      expect(dependencies.admissionAvailable!()).toBe(false);
      const restarted = new AbortController();
      member.agent.node.stopSignal = restarted.signal;
      expect(dependencies.stopSignal!()).toBe(restarted.signal);
      // The recovery scope is the node's live sync scope.
      expect(dependencies.inRecoveryScope!()).toBe(false);
      member.agent.configOwner.addSyncContextGraph(contextGraphId);
      expect(dependencies.inRecoveryScope!()).toBe(true);
      member.agent.configOwner.removeSyncContextGraph(contextGraphId);
      expect(dependencies.inRecoveryScope!()).toBe(false);
    } finally {
      run.mockRestore();
      await store.close();
    }
  }));

  it('counts a refused recovery once, and once more for each retry that finds the slot still taken', () => withHolds(async (keep) => {
    const contextGraphId = `${OWNER}/refused-recovery`;
    const store = new OxigraphStore();
    const { clock, advance } = manualClock();
    try {
      const member = createOneSlotMember(store, contextGraphId);
      // The production wiring of the runner, its rounds and their admission. Only what comes before a round is stubbed.
      const agent = Object.assign(member.agent, {
        started: true,
        syncCheckpoints: new MemorySyncCheckpointStore(),
        durableRecovery: new DurableRecoveryRunner({
          observer: member.agent.durableRecoveryProgress,
          createTurns: (onPutOffAgain) => new DurableRecoveryTurns(clock, onPutOffAgain),
        }),
        networkAdmissionCoordinator: { isProbeBackedOff: () => false },
        resolvePreferredSyncPeerId: async () => undefined,
        ensurePeerAdmittedForRecovery: async () => true,
        isPrivateContextGraph: async () => false,
        canUseLegacyDurableSyncForContextGraphV1: async () => true,
      });
      agent.configOwner.addSyncContextGraph(contextGraphId);
      const rounds = vi.spyOn(ownedRound, 'runGraphOwnedDurableRecovery');
      // What a round does once the admission let it in: here it completes the graph, while it holds the only slot.
      const othersMeanwhile: string[] = [];
      const transferred = vi.spyOn(recoveryGraph, 'runAdmittedGraphOwnedDurableGraph').mockImplementation(async () => {
        othersMeanwhile.push(await running(keep(member.admit('urn:cg:third', 'durable:urn:cg:third:peer', 'on-connect')))
          .then(() => 'admitted', (error: { reason?: string }) => error.reason ?? 'failed'));
        return { result: { ...createIncompleteDurableSyncResult(), complete: true }, decision: { strategy: 'legacy' } };
      });
      const recover = () => LifecycleSyncMethods.prototype.syncDurableRecoveryContextGraph.call(agent as never, contextGraphId, {
        candidatePeerIds: [SERVING_PEER_ID], restrictToCandidatePeerIds: true, candidatesAreSyncCapable: true,
      });
      const transfer = keep(member.admit('urn:cg:other-verified', 'durable:urn:cg:other-verified:peer', 'on-connect'));
      await running(transfer);

      syncProgressUsage.reset();
      await expect(recover()).resolves.toMatchObject({ outcome: 'deferred' });
      expect(rounds).toHaveBeenCalledOnce();
      expect(syncProgressUsage.take()).toMatchObject({ durableDeferrals: 1, deferredGraphs: 1 });

      // The next interval: its retry reads that the slot is still taken, and starts no round.
      advance(999);
      expect(syncProgressUsage.take()).toMatchObject({ durableDeferrals: 0, deferredGraphs: 0 });
      advance(1);
      expect(syncProgressUsage.take()).toMatchObject({ durableDeferrals: 1, deferredGraphs: 1 });
      expect(rounds).toHaveBeenCalledOnce();
      expect(transferred).not.toHaveBeenCalled();

      // Once the slot is free, the retry's round passes the real admission, runs its transfer once and counts nothing.
      transfer.release();
      await transfer.done;
      advance(2_000);
      await vi.waitFor(() => expect(rounds).toHaveBeenCalledTimes(2));
      await expect(rounds.mock.results[1]!.value).resolves.toMatchObject({ decision: { strategy: 'legacy' } });
      expect(transferred).toHaveBeenCalledOnce();
      expect(othersMeanwhile).toEqual(['queue_full']);
      expect(syncProgressUsage.take()).toMatchObject({ durableDeferrals: 0, deferredGraphs: 0 });
    } finally {
      await store.close();
    }
  }));

  it('counts a changelog sync that finds no slot once, beside the line that its admission logs', () => withHolds(async (keep) => {
    const contextGraphId = `${OWNER}/refused-changelog`;
    const store = new ChangelogStore(new OxigraphStore());
    try {
      const member = createOneSlotMember(store, contextGraphId);
      const runLegacyDurableSync = vi.fn();
      // The durable sync entry, its changelog lane and the admission are the production ones.
      const agent = Object.assign(member.agent, {
        getPeerProtocols: async () => [PROTOCOL_SYNC_CHANGELOG],
        isPrivateContextGraph: async () => false,
        runChangelogLane: LifecycleSyncMethods.prototype.runChangelogLane,
        runLegacyDurableSync,
      });
      Object.assign(agent.config, { rfc64CatalogExecutionPlan: { killSwitchActive: true } });
      await running(keep(member.admit('urn:cg:other-verified', 'durable:urn:cg:other-verified:peer', 'on-connect')));

      syncProgressUsage.reset();
      member.log.info.mockClear();
      await expect(LifecycleSyncMethods.prototype.syncFromPeerDetailed.call(agent as never, SERVING_PEER_ID, [contextGraphId]))
        .resolves.toMatchObject({ deferredBackpressure: 1, complete: false });

      expect(syncProgressUsage.take()).toMatchObject({ durableDeferrals: 1, deferredGraphs: 1 });
      expect(member.log.info.mock.calls.map(([, message]) => message)).toEqual([
        expect.stringMatching(/^Sync backpressure rejected changelog:/),
        expect.stringMatching(/^Deferring changelog sync at CG /),
      ]);
      expect(runLegacyDurableSync).not.toHaveBeenCalled();
      expect(member.fetches).toEqual([]);
    } finally {
      await store.close();
    }
  }));

  it('still warns when a refresh fails for any other reason', async () => {
    const contextGraphId = `${OWNER}/failing-member`;
    const store = new OxigraphStore();
    try {
      const member = createOneSlotMember(store, contextGraphId);
      member.agent.fetchSyncPages = async () => {
        throw new Error('stream reset by peer');
      };

      await expect(runCuratorMetaRefreshFromPeer(member.agent, contextGraphId, SERVING_PEER_ID, BOOTSTRAP_REFRESH))
        .resolves.toBe(false);

      expect(member.log.warn).toHaveBeenCalledWith(
        expect.anything(),
        `Meta refresh for "${contextGraphId}" failed: stream reset by peer`,
      );
    } finally {
      await store.close();
    }
  });
});
