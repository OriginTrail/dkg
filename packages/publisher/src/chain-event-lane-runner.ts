import { ChainEventCursorSnapshot, type ChainEventCursorPolicy } from './chain-event-cursor-state.js';
import { SharedChainEventScans } from './chain-event-shared-scan.js';
import { ChainEventLaneReplay, type RetainedReplayPolicy } from './chain-event-replay-session.js';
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
import { ChainEventLaneCatchUp } from './chain-event-lane-catch-up.js';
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
  readonly catchUp: ChainEventLaneCatchUp;
  cursor: ChainEventCursorSnapshot;
  nextRunAtMs?: number;
  /** When the lane may look into the local log again, ahead of `nextRunAtMs`. Unset after a failure. */
  nextLogTurnAtMs?: number;
  failureBackoffMs?: number;
}

const FAILURE_BACKOFF_INITIAL_MS = 60_000;
const FAILURE_BACKOFF_MAX_MS = 5 * 60_000;
/**
 * Page of a leased lane. The local log serves it without a request, but all its
 * events run in one turn of the event loop, and a page can hold thousands.
 */
const LEASED_PAGE_BLOCKS = 2_000;

interface ChainEventPollerLaneSchedule {
  name: ChainEventPollerLane;
  enabled(): boolean;
  eventTypes(): readonly string[];
  cursorPolicy(): ChainEventCursorPolicy;
  cadenceMs: number;
  /**
   * How often the lane looks into the local log between two turns at `cadenceMs`. Such a turn sends no request: it
   * ends before it starts unless the log lends its horizon, reaches the head it last saw and holds every block to scan.
   */
  logCadenceMs?: number;
  /**
   * Highest block this lane may persist as scanned, when its dispatched events
   * left work that is not settled yet. The lane keeps scanning past it in
   * memory; a restart replays from it, so that work is found again. Undefined
   * leaves the persisted cursor at the scanned block.
   */
  persistCeiling?(): number | undefined;
}

export type ChainEventPollerLaneSpec = ChainEventPollerLaneSchedule & (
  | { dispatch(event: ChainEvent, ctx: OperationContext, signal?: AbortSignal): Promise<void>;
      replay?: { lookbackBlocks: number; identity(event: ChainEvent): string; retention?: never } }
  | { dispatch?: never; replay: {
      lookbackBlocks: number;
      retention?: RetainedReplayPolicy;
      prepare(event: ChainEvent): {
        readonly blockNumber: number;
        readonly replayKey: string;
        dispatch(ctx: OperationContext, signal?: AbortSignal): Promise<void | false>;
      };
    } }
);

interface ChainEventPollerLaneRuntime {
  spec: ChainEventPollerLaneSpec;
  state: ChainEventPollerLaneState;
  eventTypes: string[];
  cursorPolicy: ChainEventCursorPolicy;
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
  private readonly replayedEvents = new Map<ChainEventPollerLane, ChainEventLaneReplay>();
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

  /** Reads one page per due lane. True while one of them has more to read at once. */
  async poll(signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const ctx = createOperationContext('publish');
    const activeLanes = this.activeLaneSpecs();
    if (activeLanes.length === 0) return false;

    await this.restoreLaneCursors(activeLanes, ctx);
    signal?.throwIfAborted();

    const now = this.clock();
    const dueLanes = activeLanes.filter((lane) => this.laneDue(lane, now) || now >= (lane.state.nextLogTurnAtMs ?? Infinity));
    if (dueLanes.length === 0) return false;

    let liveHeadRead: Promise<number | undefined> | undefined;
    const readLiveHead = (): Promise<number | undefined> => {
      liveHeadRead ??= this.readLiveHead(signal);
      return liveHeadRead;
    };

    const scanResults: ChainEventPollerLaneScanResult[] = [];
    const scans = new SharedChainEventScans(filter => this.chain.listenForEvents(filter),
      dueLanes.map(lane => ({ eventTypes: lane.eventTypes, cadenceMs: lane.spec.cadenceMs })),
      () => this.chain.getEventScanSourceId?.());
    // A legacy aggregate cursor refuses two leased results in one poll (see
    // persistAggregateScanResults) and replays them both, so every later poll would
    // repeat the same ranges. There, only one lane per poll scans under a
    // lease; the others read the live head.
    let leasedThisPoll = false;
    for (const lane of dueLanes) {
      signal?.throwIfAborted();
      const isLogTurn = !this.laneDue(lane, now);
      const boundary = await this.eventScanBoundary(
        lane,
        isLogTurn ? async () => undefined : readLiveHead,
        signal,
        this.cursorStore?.kind !== 'legacy' || !leasedThisPoll,
      );
      if (isLogTurn && !this.logHoldsNextPage(lane, boundary.lease)) {
        this.deferLogTurn(lane, now);
        continue;
      }
      if (boundary.lease !== undefined) leasedThisPoll = true;
      const result = await this.scanLane(lane, boundary, now, ctx, scans, signal);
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
    // Without a chain head there is no telling whether a lane is behind, so it
    // keeps to its cadence. A failed lane waits out its backoff either way.
    return this.chain.getBlockNumber !== undefined
      && dueLanes.some((lane) => lane.state.nextRunAtMs === undefined);
  }

  private async reportCaughtUp(result: ChainEventPollerLaneScanResult, now: number, ctx: OperationContext, signal?: AbortSignal): Promise<void> {
    const strategy = result.lane.cursorPolicy;
    if (!result.caughtUp || !strategy.complete) return;
    signal?.throwIfAborted();
    if (result.lease !== undefined && !await this.eventScanLeaseHolds(result.lease)) {
      if (result.stateBefore) this.retireScanResult(result, result.stateBefore, now, ctx, 'recovery completion');
      return;
    }
    signal?.throwIfAborted();
    const state = result.lane.state;
    state.cursor = await strategy.complete(state.cursor, signal);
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
    if (lane.cursorPolicy.scanMode === 'live-head') return { head: await readLiveHead() };
    const acquire = this.chain.acquireEventScanHorizonLease;
    if (allowLease && acquire !== undefined) {
      try {
        const lease = await acquire.call(this.chain, lane.eventTypes);
        if (
          lease !== undefined
          && Number.isSafeInteger(lease.throughBlockNumber)
          && lease.throughBlockNumber >= 0
        ) {
          // A scan from below the log's first block is read from an endpoint. It can outlast the
          // lease, which then also takes back the position a new lane has just been given.
          if (this.firstBlockToScan(lane, this.pageBlocks(true)) < (lease.coveredFromBlock ?? 0)) {
            const liveHead = await readLiveHead();
            if (liveHead !== undefined) return { head: liveHead };
          }
          if (lane.state.cursor.lastBlock <= lease.throughBlockNumber) {
            return { head: lease.throughBlockNumber, lease };
          }
          // The horizon may lag the chain, so a cursor above it is only proven
          // past the chain by the live head. Then scanLane resets it against
          // that head; otherwise the lane waits for the horizon as before.
          const liveHead = await readLiveHead();
          if (liveHead != null && lane.state.cursor.lastBlock > liveHead) return { head: liveHead };
          return { head: lease.throughBlockNumber, lease };
        }
      } catch {
        if (signal?.aborted) signal.throwIfAborted();
        // Refusal or uncertainty restores this lane's live-head path.
      }
    }
    const liveHead = await readLiveHead();
    return { head: liveHead };
  }

  /** Whether a turn between two regular ones can be served from the local log alone. */
  private logHoldsNextPage(lane: ChainEventPollerLaneRuntime, lease: EventScanHorizonLease | undefined): boolean {
    return lease !== undefined
      && (lease.blocksBehindHead ?? 0) <= 0
      && lane.state.cursor.lastBlock <= lease.throughBlockNumber
      && this.firstBlockToScan(lane, this.pageBlocks(true)) >= (lease.coveredFromBlock ?? 0);
  }

  /** The next look into the local log. The regular turn stays where it is. */
  private deferLogTurn(lane: ChainEventPollerLaneRuntime, now: number): void {
    lane.state.nextLogTurnAtMs = lane.spec.logCadenceMs === undefined ? undefined : now + lane.spec.logCadenceMs;
  }

  private pageBlocks(leased: boolean): number {
    return leased ? Math.min(this.maxRange, LEASED_PAGE_BLOCKS) : this.maxRange;
  }

  /** The block after a lane's cursor, or an earlier one that its replay policy reads again. */
  private firstBlockToScan(lane: ChainEventPollerLaneRuntime, pageBlocks: number, seeded = false): number {
    const { lastBlock } = lane.state.cursor;
    return this.replayFor(lane)?.firstBlock(lastBlock, seeded, pageBlocks) ?? Math.max(1, lastBlock + 1);
  }

  private replayFor({ spec }: ChainEventPollerLaneRuntime): ChainEventLaneReplay | undefined {
    let playback = this.replayedEvents.get(spec.name);
    if (!playback && spec.replay) {
      playback = new ChainEventLaneReplay(spec.replay);
      this.replayedEvents.set(spec.name, playback);
    }
    return playback;
  }

  private activeLaneSpecs(): ChainEventPollerLaneRuntime[] {
    return this.lanes.flatMap((spec) => {
      if (!spec.enabled()) return [];
      const eventTypes = [...spec.eventTypes()];
      if (eventTypes.length === 0) return [];
      return [{
        spec,
        state: this.stateFor(spec.name),
        eventTypes,
        cursorPolicy: spec.cursorPolicy(),
      }];
    });
  }

  private stateFor(lane: ChainEventPollerLane): ChainEventPollerLaneState {
    let state = this.laneState.get(lane);
    if (!state) {
      state = { cursor: new ChainEventCursorSnapshot(), catchUp: new ChainEventLaneCatchUp() };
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
        lane.state.cursor = lane.state.cursor.withBlock(saved);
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
    if (lane.cursorPolicy.legacyAggregateCursor) return this.cursorStore.loadLegacyAggregate();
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
    if (!activeLanes.every((lane) => lane.cursorPolicy.legacyAggregateCursor)) return 0;

    let min = Number.POSITIVE_INFINITY;
    for (const lane of activeLanes) {
      const persistable = this.persistableCursor(lane, lane.state.cursor.lastBlock);
      if (persistable <= 0) return 0;
      min = Math.min(min, persistable);
    }
    return Number.isFinite(min) ? min : 0;
  }

  /** The scanned block, held at the lane's persist ceiling when it has one. */
  private persistableCursor(lane: ChainEventPollerLaneRuntime, scannedBlock: number): number {
    const external = lane.spec.persistCeiling?.();
    const oldest = lane.spec.replay?.retention?.oldestRetainedBlock();
    return Math.max(0, Math.min(
      scannedBlock,
      external !== undefined && Number.isSafeInteger(external) ? external : Infinity,
      oldest === undefined ? Infinity : oldest - 1,
    ));
  }

  private async scanLane(
    lane: ChainEventPollerLaneRuntime,
    boundary: ChainEventLaneBoundary,
    now: number,
    ctx: OperationContext,
    scans: SharedChainEventScans,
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
      this.log.warn(ctx, `Poll lane ${lane.spec.name} skipped: chain head unknown, cursor held at ${state.cursor.lastBlock}`);
      this.applyLaneSchedule(lane, { kind: 'failure', now });
      return { lane, blockNumber: state.cursor.lastBlock, advanced: false };
    }

    const policy = lane.cursorPolicy;
    let prepared: Awaited<ReturnType<ChainEventCursorPolicy['prepare']>>;
    try {
      prepared = await policy.prepare(state.cursor, head, ctx, signal);
      signal?.throwIfAborted();
    } catch (error) {
      signal?.throwIfAborted();
      this.log.warn(ctx, `Poll lane ${lane.spec.name} cursor preparation deferred: ${error instanceof Error ? error.message : String(error)}`);
      this.applyLaneSchedule(lane, { kind: 'failure', now });
      return { lane, blockNumber: state.cursor.lastBlock, advanced: false };
    }
    state.cursor = prepared.cursor;
    const justSeeded = prepared.seeded;
    if (justSeeded) this.log.info(ctx, `Seeded poller cursor near chain head: lane=${lane.spec.name} head=${head} scanning from ${state.cursor.lastBlock}`);

    // A lease horizon may lag the chain, so only a live head can prove a
    // cursor is past it (see eventScanBoundary).
    const reset = head != null && lease === undefined && await this.resetCursorPastHead(lane, head, ctx, signal);

    const playback = this.replayFor(lane);
    // A partial scan can retain callbacks even if its cursor never advanced.
    if (head !== undefined && lease === undefined) playback?.resetPastHead(head);
    // A lagging lease cannot certify the range already passed in memory.
    // Wait for its horizon instead of persisting that old cursor under it.
    const pageBlocks = this.pageBlocks(lease !== undefined);
    const fromBlock = head !== undefined && head < state.cursor.lastBlock
      ? state.cursor.lastBlock + 1
      : this.firstBlockToScan(lane, pageBlocks, justSeeded);
    const upperBound = head != null
      ? Math.min(fromBlock + pageBlocks - 1, head)
      : fromBlock + pageBlocks - 1;

    if (fromBlock > upperBound) {
      this.applyLaneSchedule(lane, { kind: 'noWork', now });
      return { lane, blockNumber: state.cursor.lastBlock, advanced: reset,
        caughtUp: head !== undefined && state.cursor.lastBlock >= head, ...(lease ? { lease, stateBefore } : {}) };
    }

    const filter: EventFilter = {
      eventTypes: lane.eventTypes,
      fromBlock,
      toBlock: upperBound,
    };
    const caughtUp = head != null && upperBound >= head;
    let advanced = false;
    let leaseExpired = false;
    const replay = playback?.beginScan(fromBlock, upperBound);

    try {
      const events = lease === undefined ? scans.read(filter, lane.spec.cadenceMs) : this.chain.listenForEvents(filter);
      for await (const incoming of events) {
        signal?.throwIfAborted();
        const spec = lane.spec;
        let block = incoming.blockNumber;
        let identity: string | undefined;
        let dispatch: () => Promise<void | false>;
        if (spec.dispatch === undefined) {
          const prepared = spec.replay.prepare(incoming);
          block = prepared.blockNumber;
          identity = prepared.replayKey;
          dispatch = () => prepared.dispatch(ctx, signal);
        } else {
          const handle = spec.dispatch;
          identity = spec.replay?.identity(incoming);
          dispatch = () => handle.call(spec, incoming, ctx, signal);
        }
        if (identity !== undefined && replay && !replay.needsDispatch(block, identity)) continue;
        if (lease !== undefined && !await this.eventScanLeaseHolds(lease)) {
          leaseExpired = true;
          throw new Error('event scan horizon lease expired before event dispatch');
        }
        signal?.throwIfAborted();
        if (identity !== undefined && replay) await replay.dispatch(block, identity, dispatch);
        else await dispatch();
        signal?.throwIfAborted();
        if (lease !== undefined && !await this.eventScanLeaseHolds(lease)) {
          leaseExpired = true;
          throw new Error('event scan horizon lease expired after event dispatch');
        }
        signal?.throwIfAborted();
      }
      // Even a lease that expires now observed the range's empty tail.
      replay?.endOfRange();

      signal?.throwIfAborted();
      if (lease !== undefined && !await this.eventScanLeaseHolds(lease)) {
        leaseExpired = true;
        throw new Error('event scan horizon lease expired before cursor advance');
      }
      signal?.throwIfAborted();
      const completion = replay?.validated(state.cursor.lastBlock);
      state.cursor = state.cursor.withBlock(completion?.cursor ?? Math.max(state.cursor.lastBlock, upperBound));
      if (completion?.kind === 'retry') {
        this.scanFailures.failed(lane.spec.name, fromBlock, false);
        this.log.error(ctx, `Poll lane ${lane.spec.name} failed: Event replay admission refused`);
        this.applyLaneSchedule(lane, { kind: 'failure', now });
        return { lane, blockNumber: state.cursor.lastBlock, advanced: reset };
      }
      advanced = true;
      this.scanFailures.succeeded(lane.spec.name);
      this.applyLaneSchedule(lane, { kind: 'success', now, caughtUp });
      // A leased lane reads what the local log gained since its last turn, so
      // only at the end of its lease does its position tell its speed.
      if (lease === undefined || caughtUp) {
        const blocksBehind = lease === undefined
          ? (head ?? upperBound) - state.cursor.lastBlock
          : lease.blocksBehindHead ?? 0;
        const news = state.catchUp.afterPage(blocksBehind, this.clock());
        if (news !== undefined) this.log.info(ctx, `Poll lane ${lane.spec.name} ${news}`);
      }
    } catch (err) {
      if (signal?.aborted) signal.throwIfAborted();
      if (leaseExpired) {
        this.restoreLaneState(state, stateBefore);
      }
      const message = err instanceof Error ? err.message : String(err);
      // The cursor stays put; only the replay memory learns what was delivered.
      // A lease lasts one chain index revision, so a range whose dispatches
      // outlast it would otherwise be dispatched again from its start forever.
      replay?.interrupted();
      const newDispatches = replay?.newDispatches ?? 0;
      if (leaseExpired && newDispatches > 0) {
        this.log.warn(
          ctx,
          `Poll lane ${lane.spec.name}: ${message}; kept ${newDispatches} new dispatch(es), `
            + 'scanning the range again next poll without repeating them',
        );
        this.applyLaneSchedule(lane, { kind: 'retry', now });
      } else if (leaseExpired && !this.laneDue(lane, now)) {
        // The log moved on during a turn between two regular ones: nothing was read, and nothing has failed.
        this.deferLogTurn(lane, now);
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
      blockNumber: state.cursor.lastBlock,
      // A reset cursor is saved even when its range then fails, so a restart
      // does not reload the one past the chain.
      advanced: advanced || reset,
      caughtUp: advanced && caughtUp,
      ...(advanced && lease !== undefined ? { lease, stateBefore } : {}),
    };
  }



  /**
   * Pulls back a cursor that an earlier head-less scan carried past the chain.
   * A live-tail lane reseeds as it would on a cold start; a full-history lane
   * keeps as much progress as the head allows.
   */
  private async resetCursorPastHead(
    lane: ChainEventPollerLaneRuntime,
    head: number,
    ctx: OperationContext,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const state = lane.state;
    if (state.cursor.lastBlock <= head) return false;
    const pastHead = state.cursor.lastBlock;
    const reset = await lane.cursorPolicy.resetPastHead(state.cursor, head, signal);
    signal?.throwIfAborted();
    state.cursor = reset;
    this.log.warn(
      ctx,
      `Poll lane ${lane.spec.name} cursor ${pastHead} is past chain head ${head}; reset to ${state.cursor.lastBlock}`,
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
    if (this.laneDue(result.lane, now)) this.applyLaneSchedule(result.lane, { kind: 'failure', now });
    else this.deferLogTurn(result.lane, now);
    this.log.warn(
      ctx,
      `Poll lane ${result.lane.spec.name} lease expired before ${phase}; range will replay`,
    );
    return {
      lane: result.lane,
      blockNumber: result.lane.state.cursor.lastBlock,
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
    state.cursor = previous.cursor;
    state.nextRunAtMs = previous.nextRunAtMs;
    state.nextLogTurnAtMs = previous.nextLogTurnAtMs;
    state.failureBackoffMs = previous.failureBackoffMs;
  }

  private applyLaneSchedule(lane: ChainEventPollerLaneRuntime, outcome: ChainEventLaneScheduleOutcome): void {
    const state = lane.state;
    if (outcome.kind === 'failure') state.nextLogTurnAtMs = undefined;
    else this.deferLogTurn(lane, outcome.now);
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
