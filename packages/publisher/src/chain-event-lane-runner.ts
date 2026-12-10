import { planPendingConfirmationRecovery, type PendingConfirmationScan, type PendingConfirmationCheckpoint, type ConfirmationRecoveryPlan } from './pending-confirmation-scan.js';
import { ChainEventScanReplayJournal } from './chain-event-scan-replay-journal.js';
import {
  type ChainAdapter,
  type ChainEvent,
  type EventFilter,
  type EventScanHorizonLease,
} from '@origintrail-official/dkg-chain';
import { createOperationContext, type Logger, type OperationContext } from '@origintrail-official/dkg-core';
import {
  createLaneCursorStore,
  type CursorPersistence,
  type LaneCursorStore,
} from './chain-event-lane-cursor-store.js';
import {
  ChainEventLaneScanFailures,
  STORE_BUSY_SCANS_BEFORE_ERROR,
  isBackgroundStoreBusyFailure,
} from './chain-event-lane-scan-failures.js';

export type ChainEventPollerLane =
  | 'publish'
  | 'allocatorReconcile'
  | 'contextGraphDiscovery'
  | 'vmReconcile'
  | 'collectionUpdates'
  | 'allowListUpdates'
  | 'profileEvents';

interface ChainEventPollerLaneState {
  lastBlock: number;
  headKnown: boolean;
  recoveryCheckpoint?: PendingConfirmationCheckpoint;
  nextRunAtMs?: number;
  failureBackoffMs?: number;
}

/**
 * Describes the cursor lifecycle for a lane as one explicit strategy.
 *
 * `legacyAggregateCursor` is explicit: a live tail can participate in the
 * shared legacy cursor, while allocator history and pending confirmations do
 * not. Pending confirmations own their lower bound and revision independently
 * of unrelated saved cursors or the time at which the lane first activates.
 */
export type ChainEventPollerLaneCursorStrategy = (
  | (PendingConfirmationScan & {
    kind: 'pending-confirmations';
    /** Recovery completion is owned by this immutable strategy snapshot. */
    onCaughtUp(revision: number): void;
    legacyAggregateCursor: false;
  })
  | {
    kind: 'full-history';
    /** Optional observer; does not select recovery transport or expiry policy. */
    onCaughtUp?(): void;
    legacyAggregateCursor: boolean;
    onBackfillFromGenesis?(ctx: OperationContext): void;
  }
  | {
    kind: 'live-tail';
    onCaughtUp?(): void;
    legacyAggregateCursor: boolean;
    liveSeedLookbackBlocks?: number;
  });

const DEFAULT_LIVE_SEED_LOOKBACK_BLOCKS = 500;
const FAILURE_BACKOFF_INITIAL_MS = 60_000;
const FAILURE_BACKOFF_MAX_MS = 5 * 60_000;

interface ChainEventPollerLaneSchedule {
  name: ChainEventPollerLane;
  enabled(): boolean;
  eventTypes(): readonly string[];
  cursorStrategy(): ChainEventPollerLaneCursorStrategy;
  cadenceMs: number;
  /**
   * Highest block this lane may persist as scanned, when its dispatched events
   * left work that is not settled yet. The lane keeps scanning past it in
   * memory; a restart replays from it, so that work is found again. Undefined
   * leaves the persisted cursor at the scanned block.
   */
  persistCeiling?(): number | undefined;
  /** Revisit this many scanned blocks so replacement-fork logs are delivered. */
  replayLookbackBlocks?: number;
}

export type ChainEventPollerLaneSpec = ChainEventPollerLaneSchedule & (
  | { dispatch(event: ChainEvent, ctx: OperationContext, signal?: AbortSignal): Promise<void>; prepare?: never }
  | { dispatch?: never; prepare(event: ChainEvent): {
    readonly event: ChainEvent;
    readonly replayKey: string;
    dispatch(ctx: OperationContext, signal?: AbortSignal): Promise<void>;
  } }
);

/** The pending input is normalized once; runtime has one cursor strategy. */
type RuntimeCursorStrategy = Exclude<ChainEventPollerLaneCursorStrategy, { kind: 'pending-confirmations' }>
  | {
    readonly kind: 'pending-confirmations';
    readonly legacyAggregateCursor: false;
    readonly plan: ConfirmationRecoveryPlan;
    onCaughtUp(revision: number): void;
  };

interface ChainEventPollerLaneRuntime {
  spec: ChainEventPollerLaneSpec;
  state: ChainEventPollerLaneState;
  eventTypes: string[];
  cursorStrategy: RuntimeCursorStrategy;
}

interface ChainEventPollerLaneScanResult {
  lane: ChainEventPollerLaneRuntime;
  blockNumber: number;
  advanced: boolean;
  caughtUp?: boolean;
  lease?: EventScanHorizonLease;
  stateBefore?: ChainEventPollerLaneState;
}

interface ChainEventLaneBoundary {
  readonly head: number | undefined;
  readonly lease?: EventScanHorizonLease;
}

type ChainEventLaneScheduleOutcome =
  | { kind: 'noWork'; now: number }
  | { kind: 'success'; now: number; caughtUp: boolean }
  | { kind: 'failure'; now: number }
  // A replay-identity lane whose lease expired after it dispatched new events:
  // it scans the range again at its cadence, skipping what it dispatched.
  | { kind: 'retry'; now: number };

export interface ChainEventLaneRunnerConfig {
  chain: ChainAdapter;
  lanes: readonly ChainEventPollerLaneSpec[];
  maxRange: number;
  clock: () => number;
  log: Logger;
  cursorPersistence?: CursorPersistence;
}

/**
 * Owns the lane scheduler, cursor migration/restoration, head seeding, and
 * block-window scanning for `ChainEventPoller`.
 */
export class ChainEventLaneRunner {
  private readonly chain: ChainAdapter;
  private readonly lanes: readonly ChainEventPollerLaneSpec[];
  private readonly maxRange: number;
  private readonly clock: () => number;
  private readonly log: Logger;
  private readonly cursorStore?: LaneCursorStore;
  private readonly laneState = new Map<ChainEventPollerLane, ChainEventPollerLaneState>();
  private readonly restoredLanes = new Set<ChainEventPollerLane>();
  private readonly replayedEvents = new Map<ChainEventPollerLane, Map<number, Set<string>>>();
  private readonly scanFailures = new ChainEventLaneScanFailures();

  constructor(config: ChainEventLaneRunnerConfig) {
    this.chain = config.chain;
    this.lanes = config.lanes;
    this.maxRange = config.maxRange;
    this.clock = config.clock;
    this.log = config.log;
    this.cursorStore = createLaneCursorStore(config.cursorPersistence);
  }

  async restoreCurrentlyActive(ctx: OperationContext): Promise<void> {
    await this.restoreLaneCursors(this.activeLaneSpecs(), ctx);
  }

  /** Scans of this lane that a busy store refused since start; each range was scanned again. */
  storeBusyScans(lane: ChainEventPollerLane): number {
    return this.scanFailures.storeBusyScans(lane);
  }

  async poll(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const ctx = createOperationContext('publish');
    const activeLanes = this.activeLaneSpecs();
    if (activeLanes.length === 0) return;

    await this.restoreLaneCursors(activeLanes, ctx);
    signal?.throwIfAborted();

    const now = this.clock();
    const dueLanes = activeLanes.filter((lane) => this.laneDue(lane, now));
    if (dueLanes.length === 0) return;

    let liveHeadRead: Promise<number | undefined> | undefined;
    const readLiveHead = (): Promise<number | undefined> => {
      liveHeadRead ??= this.readLiveHead(signal);
      return liveHeadRead;
    };

    const scanResults: ChainEventPollerLaneScanResult[] = [];
    // A legacy aggregate cursor refuses two leased results in one poll (see
    // persistAggregateScanResults) and replays them both, so every later poll would
    // repeat the same ranges. There, only one lane per poll scans under a
    // lease; the others read the live head.
    let leasedThisPoll = false;
    for (const lane of dueLanes) {
      signal?.throwIfAborted();
      const boundary = await this.eventScanBoundary(
        lane,
        readLiveHead,
        signal,
        this.cursorStore?.kind !== 'legacy' || !leasedThisPoll,
      );
      if (boundary.lease !== undefined) leasedThisPoll = true;
      const result = await this.scanLane(lane, boundary, now, ctx, signal);
      if (this.cursorStore?.kind === 'lane') {
        // Independent cursors settle under their own lease before a later
        // lane's scan or validation can outlast this index revision.
        await this.persistLaneScanResult(result, now, ctx, signal);
        await this.reportCaughtUp(result, now, ctx, signal);
      } else {
        scanResults.push(result);
      }
    }
    signal?.throwIfAborted();
    const currentResults = await this.revalidateScanResults(scanResults, now, ctx, signal);
    await this.persistAggregateScanResults(currentResults, activeLanes, now, ctx, signal);
    for (const result of currentResults) await this.reportCaughtUp(result, now, ctx, signal);
  }

  private async reportCaughtUp(result: ChainEventPollerLaneScanResult, now: number, ctx: OperationContext, signal?: AbortSignal): Promise<void> {
    const strategy = result.lane.cursorStrategy;
    if (!result.caughtUp || !strategy.onCaughtUp) return;
    signal?.throwIfAborted();
    // A conservative index horizon is not the live head. Expiry protection
    // must survive until the scan covers the chain, including a no-work page.
    let reachedLiveHead = true;
    if (strategy.kind === 'pending-confirmations' && result.lease !== undefined) {
      const liveHead = await this.readLiveHead(signal);
      reachedLiveHead = liveHead !== undefined && result.blockNumber >= liveHead;
    }
    if (result.lease !== undefined && !await this.eventScanLeaseHolds(result.lease)) {
      if (result.stateBefore) this.retireScanResult(result, result.stateBefore, now, ctx, 'recovery completion');
      return;
    }
    if (!reachedLiveHead) return;
    signal?.throwIfAborted();
    if (strategy.kind === 'pending-confirmations') {
      strategy.onCaughtUp(strategy.plan.checkpoint.revision);
      result.lane.state.recoveryCheckpoint = { ...strategy.plan.checkpoint, completed: true };
    } else strategy.onCaughtUp();
  }

  private async readLiveHead(signal?: AbortSignal): Promise<number | undefined> {
    if (!this.chain.getBlockNumber) return undefined;
    try {
      return await this.chain.getBlockNumber();
    } catch {
      if (signal?.aborted) signal.throwIfAborted();
      // A failed head read holds every lane without a lease (see scanLane).
      return undefined;
    }
  }

  private async eventScanBoundary(
    lane: ChainEventPollerLaneRuntime,
    readLiveHead: () => Promise<number | undefined>,
    signal?: AbortSignal,
    allowLease = true,
  ): Promise<ChainEventLaneBoundary> {
    const acquire = this.chain.acquireEventScanHorizonLease;
    if (allowLease && acquire !== undefined) {
      try {
        const lease = await acquire.call(this.chain, lane.eventTypes);
        if (
          lease !== undefined
          && Number.isSafeInteger(lease.throughBlockNumber)
          && lease.throughBlockNumber >= 0
        ) {
          // Pending recovery must reach a live boundary. A permanently lagging
          // index is an optimization, never a reason to retain data forever.
          if (lane.cursorStrategy.kind === 'pending-confirmations') {
            const liveHead = await readLiveHead();
            if (liveHead !== undefined && liveHead > lease.throughBlockNumber) return { head: liveHead };
          }
          if (lane.state.lastBlock <= lease.throughBlockNumber) {
            return { head: lease.throughBlockNumber, lease };
          }
          // The horizon may lag the chain, so a cursor above it is only proven
          // past the chain by the live head. Then scanLane resets it against
          // that head; otherwise the lane waits for the horizon as before.
          const liveHead = await readLiveHead();
          if (liveHead != null && lane.state.lastBlock > liveHead) return { head: liveHead };
          return { head: lease.throughBlockNumber, lease };
        }
      } catch {
        if (signal?.aborted) signal.throwIfAborted();
        // Refusal or uncertainty restores this lane's live-head path.
      }
    }
    return { head: await readLiveHead() };
  }

  private activeLaneSpecs(): ChainEventPollerLaneRuntime[] {
    return this.lanes.flatMap((spec) => {
      if (!spec.enabled()) return [];
      const eventTypes = [...spec.eventTypes()];
      if (eventTypes.length === 0) return [];
      const input = spec.cursorStrategy();
      const state = this.stateFor(spec.name);
      const cursorStrategy: RuntimeCursorStrategy = input.kind === 'pending-confirmations'
        ? { kind: input.kind, legacyAggregateCursor: false, onCaughtUp: input.onCaughtUp,
          plan: planPendingConfirmationRecovery(input, state.recoveryCheckpoint, state.lastBlock) }
        : input;
      return [{
        spec,
        state,
        eventTypes,
        cursorStrategy,
      }];
    });
  }

  private liveSeedLookbackBlocks(strategy: RuntimeCursorStrategy): number {
    const lookback = strategy.kind === 'live-tail'
      ? strategy.liveSeedLookbackBlocks ?? DEFAULT_LIVE_SEED_LOOKBACK_BLOCKS
      : DEFAULT_LIVE_SEED_LOOKBACK_BLOCKS;
    return Number.isFinite(lookback) && lookback >= 0
      ? Math.floor(lookback)
      : DEFAULT_LIVE_SEED_LOOKBACK_BLOCKS;
  }

  private stateFor(lane: ChainEventPollerLane): ChainEventPollerLaneState {
    let state = this.laneState.get(lane);
    if (!state) {
      state = { lastBlock: 0, headKnown: false };
      this.laneState.set(lane, state);
    }
    return state;
  }

  private async restoreLaneCursors(
    activeLanes: readonly ChainEventPollerLaneRuntime[],
    ctx: OperationContext,
  ): Promise<void> {
    if (!this.cursorStore) return;
    for (const lane of activeLanes) {
      if (this.restoredLanes.has(lane.spec.name)) continue;
      await this.restoreLaneCursor(lane, ctx);
    }
  }

  private async restoreLaneCursor(lane: ChainEventPollerLaneRuntime, ctx: OperationContext): Promise<void> {
    if (!this.cursorStore) return;
    try {
      const saved = await this.loadPersistedLaneCursor(lane);
      if (saved != null && saved > 0) {
        lane.state.lastBlock = saved;
        this.log.info(ctx, `Restored poller cursor from persistence: lane=${lane.spec.name} block ${saved}`);
      }
    } catch (err) {
      this.log.warn(ctx, `Failed to load persisted cursor: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.restoredLanes.add(lane.spec.name);
    }
  }

  private async loadPersistedLaneCursor(lane: ChainEventPollerLaneRuntime): Promise<number | undefined> {
    if (!this.cursorStore) return undefined;
    if (this.cursorStore.kind === 'lane') return this.cursorStore.loadLane(lane.spec.name);
    if (lane.cursorStrategy.legacyAggregateCursor) return this.cursorStore.loadLegacyAggregate();
    return undefined;
  }

  private laneDue(lane: ChainEventPollerLaneRuntime, now: number): boolean {
    const nextRunAtMs = lane.state.nextRunAtMs;
    return nextRunAtMs == null || now >= nextRunAtMs;
  }

  private async persistLaneScanResult(
    result: ChainEventPollerLaneScanResult,
    now: number,
    ctx: OperationContext,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.cursorStore?.kind !== 'lane' || !result.advanced || result.blockNumber <= 0) return;
    signal?.throwIfAborted();
    if (!await this.scanResultLeaseHoldsForPersistence(result, now, ctx, signal)) return;
    const persistable = this.persistableCursor(result.lane, result.blockNumber);
    if (persistable <= 0) return;
    try {
      await this.cursorStore.saveLane(result.lane.spec.name, persistable);
    } catch {
      // Non-fatal - this lane will be re-scanned on restart.
    }
  }

  private async persistAggregateScanResults(
    scanResults: readonly ChainEventPollerLaneScanResult[],
    activeLanes: readonly ChainEventPollerLaneRuntime[],
    now: number,
    ctx: OperationContext,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.cursorStore?.kind !== 'legacy') return;
    const advancedResults = scanResults.filter((result) => result.advanced && result.blockNumber > 0);
    if (advancedResults.length === 0) return;

    const leasedResults = advancedResults.filter((
      result,
    ): result is ChainEventPollerLaneScanResult & {
      lease: EventScanHorizonLease;
      stateBefore: ChainEventPollerLaneState;
    } => result.lease !== undefined && result.stateBefore !== undefined);
    if (leasedResults.length > 1) {
      // A legacy cursor persists all lanes in one scalar. Independent leases
      // cannot be proven atomically: while the second awaits, the first can
      // retire. Refuse the aggregate and replay every leased lane instead of
      // composing separately-current observations into one stale commit.
      for (const result of leasedResults) {
        this.retireScanResult(
          result,
          result.stateBefore,
          now,
          ctx,
          'legacy aggregate cursor persistence',
        );
      }
      return;
    }
    if (
      leasedResults[0] !== undefined
      && !await this.scanResultLeaseHoldsForPersistence(
        leasedResults[0],
        now,
        ctx,
        signal,
      )
    ) return;

    const legacySafeCursor = this.legacyAggregateCursorToSave(activeLanes);
    if (legacySafeCursor > 0) {
      try {
        await this.cursorStore.saveLegacyAggregate(legacySafeCursor);
      } catch {
        // Non-fatal - legacy aggregate callers will re-scan on restart.
      }
    }
  }

  private legacyAggregateCursorToSave(activeLanes: readonly ChainEventPollerLaneRuntime[]): number {
    if (activeLanes.length === 0) return 0;
    if (!activeLanes.every((lane) => lane.cursorStrategy.legacyAggregateCursor)) return 0;

    let min = Number.POSITIVE_INFINITY;
    for (const lane of activeLanes) {
      const persistable = this.persistableCursor(lane, lane.state.lastBlock);
      if (persistable <= 0) return 0;
      min = Math.min(min, persistable);
    }
    return Number.isFinite(min) ? min : 0;
  }

  /** The scanned block, held at the lane's persist ceiling when it has one. */
  private persistableCursor(lane: ChainEventPollerLaneRuntime, scannedBlock: number): number {
    const ceiling = lane.spec.persistCeiling?.();
    return ceiling === undefined || !Number.isSafeInteger(ceiling)
      ? scannedBlock
      : Math.max(0, Math.min(scannedBlock, ceiling));
  }

  private async scanLane(
    lane: ChainEventPollerLaneRuntime,
    boundary: ChainEventLaneBoundary,
    now: number,
    ctx: OperationContext,
    signal?: AbortSignal,
  ): Promise<ChainEventPollerLaneScanResult> {
    const state = lane.state;
    const stateBefore = { ...state };
    const { head, lease } = boundary;

    if (head == null && this.chain.getBlockNumber !== undefined) {
      // A failed head read leaves the window without an upper bound. A
      // provider that answers a future range with [] would then carry the
      // cursor past the chain, where every later poll finds no work. Hold the
      // cursor and back off. (An adapter with no head read at all, like the
      // in-memory mock, keeps its bounded page scan.)
      this.log.warn(ctx, `Poll lane ${lane.spec.name} skipped: chain head unknown, cursor held at ${state.lastBlock}`);
      this.applyLaneSchedule(lane, { kind: 'failure', now });
      return { lane, blockNumber: state.lastBlock, advanced: false };
    }

    if (lane.cursorStrategy.kind === 'pending-confirmations') {
      state.lastBlock = lane.cursorStrategy.plan.lastBlock;
      state.headKnown = true;
      state.recoveryCheckpoint = lane.cursorStrategy.plan.checkpoint;
    }

    let justSeeded = false;
    if (head != null && !state.headKnown) {
      state.headKnown = true;
      if (state.lastBlock === 0 && lane.cursorStrategy.kind === 'live-tail') {
        state.lastBlock = Math.max(0, head - this.liveSeedLookbackBlocks(lane.cursorStrategy));
        justSeeded = true;
        this.log.info(ctx, `Seeded poller cursor near chain head: lane=${lane.spec.name} head=${head} scanning from ${state.lastBlock}`);
      } else if (state.lastBlock === 0 && lane.cursorStrategy.kind === 'full-history') {
        lane.cursorStrategy.onBackfillFromGenesis?.(ctx);
      }
    }

    // A lease horizon may lag the chain, so only a live head can prove a
    // cursor is past it (see eventScanBoundary).
    const reset = head != null && lease === undefined && this.resetCursorPastHead(lane, head, ctx);

    const lookback = lane.spec.replayLookbackBlocks ?? 0;
    // A lagging lease cannot certify the range already passed in memory.
    // Wait for its horizon instead of persisting that old cursor under it.
    const fromBlock = justSeeded || (head !== undefined && head < state.lastBlock)
      ? state.lastBlock + 1
      : Math.max(1, state.lastBlock + 1 - lookback);
    const upperBound = head != null
      ? Math.min(fromBlock + this.maxRange - 1, head)
      : fromBlock + this.maxRange - 1;

    if (fromBlock > upperBound) {
      this.applyLaneSchedule(lane, { kind: 'noWork', now });
      return { lane, blockNumber: state.lastBlock, advanced: reset,
        caughtUp: head !== undefined && state.lastBlock >= head, ...(lease ? { lease, stateBefore } : {}) };
    }

    const filter: EventFilter = {
      eventTypes: lane.eventTypes,
      fromBlock,
      toBlock: upperBound,
    };
    const caughtUp = head != null && upperBound >= head;
    let advanced = false;
    let leaseExpired = false;
    const replay = lookback > 0 ? new ChainEventScanReplayJournal(
      this.replayedEvents.get(lane.spec.name) ?? new Map<number, Set<string>>(), fromBlock,
    ) : undefined;

    try {
      for await (const incoming of this.chain.listenForEvents(filter)) {
        signal?.throwIfAborted();
        const spec = lane.spec;
        let event = incoming;
        let identity: string | undefined;
        let dispatch: () => Promise<void>;
        if (spec.prepare !== undefined) {
          const prepared = spec.prepare(incoming);
          event = prepared.event;
          identity = lookback > 0 ? prepared.replayKey : undefined;
          dispatch = () => prepared.dispatch(ctx, signal);
        } else {
          const handle = spec.dispatch;
          identity = lookback > 0 ? this.replayIdentity(incoming) : undefined;
          dispatch = () => handle.call(spec, incoming, ctx, signal);
        }
        // An exact replay dispatches nothing, so it needs no lease check; the
        // check before the cursor advance still covers the whole range.
        if (identity !== undefined && replay?.observe({ block: event.blockNumber, identity }) === false) continue;
        if (lease !== undefined && !await this.eventScanLeaseHolds(lease)) {
          leaseExpired = true;
          throw new Error('event scan horizon lease expired before event dispatch');
        }
        signal?.throwIfAborted();
        await dispatch();
        if (identity !== undefined) replay?.recordDelivery(event.blockNumber, identity);
        signal?.throwIfAborted();
        if (lease !== undefined && !await this.eventScanLeaseHolds(lease)) {
          leaseExpired = true;
          throw new Error('event scan horizon lease expired after event dispatch');
        }
        signal?.throwIfAborted();
      }
      // Even a lease that expires now observed the range's empty tail.
      replay?.observe({ throughBlock: upperBound });

      signal?.throwIfAborted();
      if (lease !== undefined && !await this.eventScanLeaseHolds(lease)) {
        leaseExpired = true;
        throw new Error('event scan horizon lease expired before cursor advance');
      }
      signal?.throwIfAborted();
      state.lastBlock = Math.max(state.lastBlock, upperBound);
      if (replay !== undefined) this.replayedEvents.set(lane.spec.name, replay.finish({
        retainFromBlock: Math.max(1, state.lastBlock + 1 - lookback),
      }));
      advanced = true;
      this.scanFailures.succeeded(lane.spec.name);
      this.applyLaneSchedule(lane, { kind: 'success', now, caughtUp });
    } catch (err) {
      if (signal?.aborted) signal.throwIfAborted();
      if (leaseExpired) this.restoreLaneState(state, stateBefore);
      const message = err instanceof Error ? err.message : String(err);
      // The cursor stays put; only the replay memory learns what was delivered.
      // A lease lasts one chain index revision, so a range whose dispatches
      // outlast it would otherwise be dispatched again from its start forever.
      if (replay !== undefined) this.replayedEvents.set(lane.spec.name, replay.finish());
      const newDispatches = replay?.newDispatches ?? 0;
      if (leaseExpired && newDispatches > 0) {
        this.log.warn(
          ctx,
          `Poll lane ${lane.spec.name}: ${message}; kept ${newDispatches} new dispatch(es), `
            + 'scanning the range again next poll without repeating them',
        );
        this.applyLaneSchedule(lane, { kind: 'retry', now });
      } else {
        // A busy store that refused background work is expected under load and
        // heals by itself; only a range it keeps holding up is an error.
        const storeBusy = isBackgroundStoreBusyFailure(err);
        const inRow = this.scanFailures.failed(lane.spec.name, fromBlock, storeBusy);
        if (storeBusy && inRow < STORE_BUSY_SCANS_BEFORE_ERROR) {
          this.log.warn(ctx, `Poll lane ${lane.spec.name}: store busy, blocks ${fromBlock}-${upperBound} `
            + `will be scanned again (${inRow} in a row): ${message}`);
        } else {
          this.log.error(ctx, `Poll lane ${lane.spec.name} failed: ${message}`
            + (storeBusy ? ` (store busy for ${inRow} scans of blocks from ${fromBlock} in a row)` : ''));
        }
        this.applyLaneSchedule(lane, { kind: 'failure', now });
      }
    }
    return {
      lane,
      blockNumber: state.lastBlock,
      // A reset cursor is saved even when its range then fails, so a restart
      // does not reload the one past the chain.
      advanced: advanced || reset,
      caughtUp: advanced && caughtUp,
      ...(advanced && lease !== undefined ? { lease, stateBefore } : {}),
    };
  }

  private replayIdentity(event: ChainEvent): string {
    const data = event.data;
    return [
      event.type,
      event.blockNumber,
      data.blockHash,
      data.logIndex,
      data.txHash,
      data.batchId,
      data.merkleRoot,
    ].map((part) => String(part ?? '')).join('\0');
  }


  /**
   * Pulls back a cursor that an earlier head-less scan carried past the chain.
   * A live-tail lane reseeds as it would on a cold start; a full-history lane
   * keeps as much progress as the head allows.
   */
  private resetCursorPastHead(
    lane: ChainEventPollerLaneRuntime,
    head: number,
    ctx: OperationContext,
  ): boolean {
    const state = lane.state;
    if (state.lastBlock <= head) return false;
    const pastHead = state.lastBlock;
    state.lastBlock = lane.cursorStrategy.kind === 'live-tail'
      ? Math.max(0, head - this.liveSeedLookbackBlocks(lane.cursorStrategy))
      : lane.cursorStrategy.kind === 'pending-confirmations' ? 0 : head;
    this.log.warn(
      ctx,
      `Poll lane ${lane.spec.name} cursor ${pastHead} is past chain head ${head}; reset to ${state.lastBlock}`,
    );
    return true;
  }

  private async revalidateScanResults(
    scanResults: readonly ChainEventPollerLaneScanResult[],
    now: number,
    ctx: OperationContext,
    signal?: AbortSignal,
  ): Promise<readonly ChainEventPollerLaneScanResult[]> {
    const current: ChainEventPollerLaneScanResult[] = [];
    for (const result of scanResults) {
      if (!result.advanced || result.lease === undefined || result.stateBefore === undefined) {
        current.push(result);
        continue;
      }
      signal?.throwIfAborted();
      if (await this.eventScanLeaseHolds(result.lease)) {
        signal?.throwIfAborted();
        current.push(result);
        continue;
      }

      current.push(this.retireScanResult(
        result,
        result.stateBefore,
        now,
        ctx,
        'cursor persistence',
      ));
    }
    return current;
  }

  private async scanResultLeaseHoldsForPersistence(
    result: ChainEventPollerLaneScanResult,
    now: number,
    ctx: OperationContext,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (result.lease === undefined || result.stateBefore === undefined) return true;
    signal?.throwIfAborted();
    if (await this.eventScanLeaseHolds(result.lease)) {
      signal?.throwIfAborted();
      return true;
    }
    this.retireScanResult(result, result.stateBefore, now, ctx, 'cursor save');
    return false;
  }

  private retireScanResult(
    result: ChainEventPollerLaneScanResult,
    stateBefore: ChainEventPollerLaneState,
    now: number,
    ctx: OperationContext,
    phase: string,
  ): ChainEventPollerLaneScanResult {
    this.restoreLaneState(result.lane.state, stateBefore);
    this.replayedEvents.delete(result.lane.spec.name);
    this.applyLaneSchedule(result.lane, { kind: 'failure', now });
    this.log.warn(
      ctx,
      `Poll lane ${result.lane.spec.name} lease expired before ${phase}; range will replay`,
    );
    return {
      lane: result.lane,
      blockNumber: result.lane.state.lastBlock,
      advanced: false,
    };
  }

  private async eventScanLeaseHolds(lease: EventScanHorizonLease): Promise<boolean> {
    try {
      return await lease.holds();
    } catch {
      return false;
    }
  }

  private restoreLaneState(
    state: ChainEventPollerLaneState,
    previous: ChainEventPollerLaneState,
  ): void {
    state.lastBlock = previous.lastBlock;
    state.headKnown = previous.headKnown;
    state.recoveryCheckpoint = previous.recoveryCheckpoint;
    state.nextRunAtMs = previous.nextRunAtMs;
    state.failureBackoffMs = previous.failureBackoffMs;
  }

  private applyLaneSchedule(lane: ChainEventPollerLaneRuntime, outcome: ChainEventLaneScheduleOutcome): void {
    const state = lane.state;
    if (outcome.kind === 'noWork' || outcome.kind === 'retry') {
      state.nextRunAtMs = outcome.now + lane.spec.cadenceMs;
      return;
    }
    if (outcome.kind === 'success') {
      state.failureBackoffMs = undefined;
      state.nextRunAtMs = outcome.caughtUp ? outcome.now + lane.spec.cadenceMs : undefined;
      return;
    }

    const previous = state.failureBackoffMs;
    const next = previous == null
      ? Math.max(FAILURE_BACKOFF_INITIAL_MS, lane.spec.cadenceMs)
      : Math.min(previous * 2, FAILURE_BACKOFF_MAX_MS);
    state.failureBackoffMs = next;
    state.nextRunAtMs = outcome.now + next;
  }

}
