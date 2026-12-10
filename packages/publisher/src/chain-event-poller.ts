import { STORE_BUSY_SCANS_BEFORE_ERROR } from './chain-event-lane-scan-failures.js';
import { CollectionUpdateDispatchQueue } from './collection-update-dispatch-queue.js';
import { prepareCollectionUpdateEvent, type NormalizedCollectionUpdateEvent } from './chain-event-boundary.js';
import {
  withRpcRequestContext,
  type KnowledgeAssetUpdateIdentity,
  type ChainAdapter,
  type ChainEvent,
} from '@origintrail-official/dkg-chain';
import { Logger, createOperationContext, type OperationContext } from '@origintrail-official/dkg-core';
import type { PublishHandler } from './publish-handler.js';
import { ethers } from 'ethers';
import {
  ChainEventLaneRunner,
  type ChainEventPollerLane,
  type ChainEventPollerLaneSpec,
} from './chain-event-lane-runner.js';
import type { CursorPersistence as RunnerCursorPersistence } from './chain-event-lane-cursor-store.js';

export type { ChainEventPollerLane } from './chain-event-lane-runner.js';
export type {
  CursorPersistence,
  LaneCursorPersistence,
  LegacyCursorPersistence,
} from './chain-event-lane-cursor-store.js';

/** Callback invoked when a ContextGraphCreated event is detected. */
export type OnContextGraphCreated = (info: {
  contextGraphId: string;
  creator: string;
  accessPolicy: number;
  publishPolicy?: number;
  /**
   * OT-RFC-38 / LU-6 Phase B — curator-committed wire id (the
   * `bytes32 indexed nameHash` field on `ContextGraphCreated`).
   * `null` indicates the curator opted out at create time; cores then
   * rely on the discovery-beacon path to learn the wire id. Lowercase
   * 0x-prefixed 32-byte hex when set.
   */
  nameHash?: string | null;
  blockNumber: number;
  /** The current poll generation; aborts when the poller begins shutdown. */
  signal?: AbortSignal;
}) => Promise<void>;

/**
 * Callback for KnowledgeAssetUpdated events (spec §5.1), delivered after scans
 * release their leases. Rejection retains the nudge and its cursor ceiling for
 * a later retry; callbacks must be idempotent.
 */
export type OnCollectionUpdated = (info: {
  merkleRoot: Uint8Array;
  batchId: bigint;
  /** Canonical identity, including explicit legacy/unpositioned evidence. */
  eventIdentity: KnowledgeAssetUpdateIdentity;
  blockNumber: number;
  /** Transaction that committed the update, when the adapter reports it. */
  txHash?: string;
  /** Position of the update log within its block, when available. */
  logIndex?: number;
  /** Fork identity of the event's block, when available. */
  blockHash?: string;
  signal?: AbortSignal;
}) => Promise<void>;

/** Callback for AllowListUpdated events (spec §5.1). */
export type OnAllowListUpdated = (info: {
  contextGraphId: string;
  agent: string;
  added: boolean;
  blockNumber: number;
  signal?: AbortSignal;
}) => Promise<void>;

/** Callback for ProfileCreated / ProfileUpdated events (spec §5.1). */
export type OnProfileEvent = (info: {
  identityId: bigint;
  blockNumber: number;
  signal?: AbortSignal;
}) => Promise<void>;

/**
 * Callback for `KnowledgeAssetRegisteredToContextGraph` events — the
 * canonical "a KA was bound to a CG" signal that drives chain-driven VM
 * reconciliation (Phase B). Both ids are indexed on-chain. The poller is a
 * low-latency *nudge*: the receiver runs an ordinal sweep for `contextGraphId`
 * (the event does not carry the per-CG ordinal), so a missed event is
 * harmless — the periodic/startup sweep fills it in.
 */
export type OnKARegisteredToContextGraph = (info: {
  contextGraphId: string;
  kaId: bigint;
  txHash: string;
  txIndex?: number;
  blockNumber: number;
  signal?: AbortSignal;
}) => Promise<void>;

/**
 * Callback for `KnowledgeAssetCreated` events — OT-RFC-43 Option-1 allocator
 * reconciliation. The storage contract emits `KnowledgeAssetCreated(kaId,
 * author, …)` (see `packages/evm-module/contracts/storage/DKGKnowledgeAssets.sol`).
 * `number` is the per-author ordinal extracted from the low 96 bits of `kaId`
 * using full-precision bigint math.
 */
export type OnKnowledgeAssetCreated = (e: { kaId: bigint; author: string; number: bigint; txHash: string; txIndex: number; blockNumber: number; signal?: AbortSignal }) => void | Promise<void>;

export interface ChainEventPollerConfig {
  chain: ChainAdapter;
  publishHandler: PublishHandler;
  /** Polling interval in ms. Default: 12000 (roughly 1 L2 block). */
  intervalMs?: number;
  /** Test seam for deterministic lane-cadence assertions. */
  clock?: () => number;
  /** Called when a ContextGraphCreated event is detected on-chain. */
  onContextGraphCreated?: OnContextGraphCreated;
  /** Called when a KnowledgeAssetUpdated event is detected. */
  onCollectionUpdated?: OnCollectionUpdated;
  /**
   * Highest block the collectionUpdates lane may persist as scanned while the
   * work its callbacks queued is not settled (see
   * `ChainEventPollerLaneSpec.persistCeiling`).
   */
  collectionUpdatesPersistCeiling?: () => number | undefined;
  /** Called when an AllowListUpdated event is detected. */
  onAllowListUpdated?: OnAllowListUpdated;
  /** Called when a ProfileCreated/Updated event is detected. */
  onProfileEvent?: OnProfileEvent;
  /** Called when a KnowledgeAssetRegisteredToContextGraph event is detected (Phase B). */
  onKARegisteredToContextGraph?: OnKARegisteredToContextGraph;
  /** Called when a KnowledgeAssetCreated event is detected (OT-RFC-43 Option-1 allocator reconciliation). */
  onKnowledgeAssetCreated?: OnKnowledgeAssetCreated;
  /** Persistent cursor for surviving restarts. */
  cursorPersistence?: RunnerCursorPersistence;
}

/**
 * Background poller that watches for on-chain events (spec §5.1):
 * - KCCreated: promotes tentative publishes to confirmed (V10 batch creation)
 * - NameClaimed / ContextGraphCreated: notifies the agent of new CGs
 * - KnowledgeAssetUpdated: applies UPDATE to LTM
 * - AllowListUpdated: updates subscription state
 * - ProfileCreated / ProfileUpdated: updates peer identity cache
 *
 * NOTE: the legacy V9 batch-creation event was archived together with
 * `KnowledgeAssets`/`KnowledgeAssetsStorage` (see
 * `packages/chain/src/archive/`). The poller no longer subscribes to it.
 * The CHANGELOG entry for the archive PR carries the migration note.
 *
 * The chain is the single source of truth for finalization ordering.
 * GossipSub is best-effort — the poller is the safety net that ensures
 * eventual convergence with the chain.
 */
export class ChainEventPoller {
  private readonly chain: ChainAdapter;
  private readonly publishHandler: PublishHandler;
  private readonly intervalMs: number;
  private readonly clock: () => number;
  private readonly onContextGraphCreated?: OnContextGraphCreated;
  private readonly onCollectionUpdated?: OnCollectionUpdated;
  private readonly collectionUpdatesPersistCeiling?: () => number | undefined;
  private readonly onAllowListUpdated?: OnAllowListUpdated;
  private readonly onProfileEvent?: OnProfileEvent;
  private readonly onKARegisteredToContextGraph?: OnKARegisteredToContextGraph;
  private readonly onKnowledgeAssetCreated?: OnKnowledgeAssetCreated;
  private readonly laneRunner: ChainEventLaneRunner;
  private readonly collectionUpdateQueue = new CollectionUpdateDispatchQueue();
  private readonly log = new Logger('ChainEventPoller');
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  /** Owns every chain request issued by the current poller lifetime. */
  private pollLifecycle = new AbortController();
  /**
   * The currently-executing `poll()` promise (or `null` when idle).
   *
   * `stop()` awaits this so callers can deterministically tear down
   * the chain adapter (and the underlying HTTP keep-alive socket)
   * without racing an in-flight RPC. In tests, this is what stops
   * `ECONNRESET` rejections from leaking after `killHardhat()` —
   * the in-flight RPC promise has either resolved or rejected (with
   * the catch handler we attach) BEFORE the chain goes away.
   */
  private inFlightPoll: Promise<void> | null = null;

  /**
   * Max blocks one lane scans per poll: the page the lane cursor advances by
   * (only once the whole page succeeded) and the live publish lane's seed
   * window.
   *
   * It is NOT the eth_getLogs span. The EVM adapter fits each page to every
   * provider's own span cap (learned once per provider; mainnet.base.org's is
   * 2,000 blocks, so a page there is five requests) and fails over past
   * history/plan limits without splitting them. Kept at 9,000 rather than
   * lowered to the smallest cap: an uncapped or high-cap provider still reads
   * a page in one request, a capped one spends the same requests either way,
   * and a node 20,000 blocks behind catches up in three polls instead of ten.
   * The trade-off is granularity: a transient failure on any request of a
   * page replays the whole page after the lane's failure backoff.
   */
  private static readonly MAX_RANGE = 9_000;

  constructor(config: ChainEventPollerConfig) {
    this.chain = config.chain;
    this.publishHandler = config.publishHandler;
    this.intervalMs = config.intervalMs ?? 12_000;
    this.clock = config.clock ?? (() => Date.now());
    this.onContextGraphCreated = config.onContextGraphCreated;
    this.onCollectionUpdated = config.onCollectionUpdated;
    this.collectionUpdatesPersistCeiling = config.collectionUpdatesPersistCeiling;
    this.onAllowListUpdated = config.onAllowListUpdated;
    this.onProfileEvent = config.onProfileEvent;
    this.onKARegisteredToContextGraph = config.onKARegisteredToContextGraph;
    this.onKnowledgeAssetCreated = config.onKnowledgeAssetCreated;
    this.laneRunner = new ChainEventLaneRunner({
      chain: this.chain,
      lanes: this.laneSpecs(),
      maxRange: ChainEventPoller.MAX_RANGE,
      clock: this.clock,
      log: this.log,
      cursorPersistence: config.cursorPersistence,
    });
  }

  async start(): Promise<void> {
    if (this.running) return;
    if (this.pollLifecycle.signal.aborted) {
      this.pollLifecycle = new AbortController();
    }
    const lifecycle = this.pollLifecycle;
    this.running = true;

    const ctx = createOperationContext('system');

    // Restore cursor from persistent storage (spec §5.1: scan from last processed block)
    await this.laneRunner.restoreCurrentlyActive(ctx);
    if (!this.running || this.pollLifecycle !== lifecycle) return;

    this.log.info(ctx, `Starting chain event poller (interval=${this.intervalMs}ms)`);

    this.timer = setInterval(() => {
      // Serialize: if the previous poll is still in flight, skip this tick.
      // Without this guard, overlapping polls would stack up — each tick
      // would overwrite `inFlightPoll` and orphan the previous one along
      // with its in-flight `eth_getLogs` HTTP request. On test teardown
      // (or any RPC connection close) those orphaned sockets surface as
      // `TCP.onStreamRead ECONNRESET` unhandled rejections — observed as
      // 40k+ errors per file in `chain-event-poller-extra.test.ts`. The
      // chain is monotonic and the poll catches up via `MAX_RANGE`, so a
      // skipped tick is functionally identical to slightly longer cadence.
      if (this.inFlightPoll) return;
      this.inFlightPoll = this.poll()
        .catch((err) => {
          const pollCtx = createOperationContext('system');
          this.log.error(pollCtx, `Poll failed: ${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => { this.inFlightPoll = null; });
    }, this.intervalMs);

    // Run first poll immediately, and track it so `stop()` can await it.
    this.inFlightPoll = this.poll()
      .catch(() => {})
      .finally(() => { this.inFlightPoll = null; });
  }

  /**
   * Scans of a lane that the store was too busy to serve since start. The lane
   * kept its cursor and scanned each such range again.
   */
  storeBusyScans(lane: ChainEventPollerLane): number {
    // Preserve the public total across the move of callbacks out of scans.
    return this.laneRunner.storeBusyScans(lane)
      + (lane === 'collectionUpdates' ? this.collectionUpdateQueue.storeBusyDispatches() : 0);
  }

  /** Wait for the startup/current poll without exposing poller internals. */
  async waitForCurrentPoll(): Promise<void> {
    const pending = this.inFlightPoll;
    if (pending) await pending;
    await this.collectionUpdateQueue.waitForIdle();
  }

  /**
   * Stop the interval and wait for any in-flight poll to settle.
   *
   * Returns a Promise so callers can `await poller.stop()` before
   * tearing down the chain adapter / RPC connection — without this,
   * an in-flight `eth_getLogs` would still be holding an HTTP keep-
   * alive socket open and a downstream `killHardhat()` (in tests) or
   * `provider.destroy()` (in prod shutdown) would surface as an
   * `ECONNRESET` unhandled rejection from somewhere inside ethers.
   *
   * Idempotent: a second `stop()` after the first has resolved is a
   * no-op. Legacy synchronous callers may still treat the return as
   * void; they just lose the in-flight-await guarantee.
   */
  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.running = false;
    if (!this.pollLifecycle.signal.aborted) {
      this.pollLifecycle.abort(new DOMException(
        'Chain event poller is stopping',
        'AbortError',
      ));
    }
    const pending = this.inFlightPoll;
    if (pending) {
      // The `.catch(() => {})` chain at the call sites already swallows
      // rejections, but defensively guard against an externally-rejected
      // promise here too. We just want to wait for completion. The
      // `.finally(() => { this.inFlightPoll = null })` in start() will
      // null out `inFlightPoll` once the await unblocks.
      try { await pending; } catch { /* already logged or swallowed */ }
    }

    try { await this.collectionUpdateQueue.waitForIdle(); } catch { /* shutdown retains the nudge */ }
    const ctx = createOperationContext('system');
    this.log.info(ctx, 'Chain event poller stopped');
  }

  private laneSpecs(): ChainEventPollerLaneSpec[] {
    return [
      {
        name: 'publish',
        enabled: () => this.publishHandler.hasPendingPublishes,
        eventTypes: () => ['KCCreated'],
        cursorStrategy: () => this.publishHandler.hasRestoredPendingPublishes
          ? { kind: 'full-history', legacyAggregateCursor: true }
          : {
            kind: 'live-tail',
            // A live publish has no pre-restart history to recover, so it must
            // stay out of the shared legacy cursor.
            legacyAggregateCursor: false,
            // A live publish can be activated after its KCCreated event is
            // beyond the generic live-tail window on fast chains. Scan one
            // full RPC page on activation without a genesis backfill.
            liveSeedLookbackBlocks: ChainEventPoller.MAX_RANGE,
          },
        cadenceMs: this.intervalMs,
        dispatch: (event, ctx, signal) => this.handleBatchCreated(event, ctx, signal),
      },
      {
        name: 'allocatorReconcile',
        enabled: () => !!this.onKnowledgeAssetCreated,
        eventTypes: () => ['KCCreated'],
        cursorStrategy: () => ({
          kind: 'full-history',
          // A shared cursor that other live-tail lanes advanced near head would
          // skip the genesis backfill this lane exists to perform.
          legacyAggregateCursor: false,
          onBackfillFromGenesis: (ctx) => {
            if (!this.onKnowledgeAssetCreated) return;
            this.log.info(ctx, 'Allocator-reconciliation watcher wired and no persisted cursor - scanning from block 0 (codex PR #976 F9 backfill)');
          },
        }),
        cadenceMs: this.intervalMs,
        dispatch: (event, ctx, signal) => this.handleKACreated(event, ctx, signal),
      },
      {
        name: 'contextGraphDiscovery',
        enabled: () => !!this.onContextGraphCreated,
        eventTypes: () => ['NameClaimed', 'ContextGraphCreated'],
        // This poller is the low-latency live tail for new context graphs.
        // Historical recovery is handled by the daemon's
        // discoverContextGraphsFromChain scan and incremental watermark.
        cursorStrategy: () => ({ kind: 'live-tail', legacyAggregateCursor: true }),
        cadenceMs: this.intervalMs,
        dispatch: (event, ctx, signal) => this.handleContextGraphCreated(event, ctx, signal),
      },
      {
        name: 'vmReconcile',
        enabled: () => !!this.onKARegisteredToContextGraph,
        eventTypes: () => ['KnowledgeAssetRegisteredToContextGraph'],
        cursorStrategy: () => ({ kind: 'live-tail', legacyAggregateCursor: true }),
        cadenceMs: this.intervalMs,
        dispatch: (event, ctx, signal) => this.handleKARegistered(event, ctx, signal),
      },
      {
        name: 'collectionUpdates',
        enabled: () => !!this.onCollectionUpdated,
        eventTypes: () => ['KnowledgeAssetUpdated'],
        cursorStrategy: () => ({ kind: 'live-tail', legacyAggregateCursor: true }),
        // VM refresh is background recovery; avoid a head/log read every 12 seconds.
        cadenceMs: Math.max(this.intervalMs, 60_000),
        prepare: (incoming) => {
          const prepared = prepareCollectionUpdateEvent(incoming);
          return { ...prepared, dispatch: async (ctx) => {
            return this.collectionUpdateQueue.record(prepared.replayKey, prepared.event, ctx) ? undefined : false;
          } };
        },
        persistCeiling: () => {
          const ceilings = [this.collectionUpdateQueue.persistCeiling(), this.collectionUpdatesPersistCeiling?.()]
            .filter((ceiling): ceiling is number => ceiling !== undefined && Number.isSafeInteger(ceiling));
          return ceilings.length === 0 ? undefined : Math.min(...ceilings);
        },
        // The chain index holds back 50 blocks for reorg repair. Revisiting
        // 64 blocks also catches replacements already passed in the live cursor.
        replayLookbackBlocks: 64,
        replayFromBlock: () => this.collectionUpdateQueue.replayFromBlock(),
        beginReplayScan: (from, to) => this.collectionUpdateQueue.beginReplayScan(from, to),
      },
      {
        name: 'allowListUpdates',
        enabled: () => !!this.onAllowListUpdated,
        eventTypes: () => ['AllowListUpdated'],
        cursorStrategy: () => ({ kind: 'live-tail', legacyAggregateCursor: true }),
        cadenceMs: this.intervalMs,
        dispatch: (event, ctx, signal) => this.handleAllowListUpdated(event, ctx, signal),
      },
      {
        name: 'profileEvents',
        enabled: () => !!this.onProfileEvent,
        eventTypes: () => ['ProfileCreated', 'ProfileUpdated'],
        cursorStrategy: () => ({ kind: 'live-tail', legacyAggregateCursor: true }),
        cadenceMs: this.intervalMs,
        dispatch: (event, ctx, signal) => this.handleProfileEvent(event, ctx, signal),
      },
    ];
  }

  private async poll(): Promise<void> {
    await withRpcRequestContext(
      { requestClass: 'background', signal: this.pollLifecycle.signal },
      async () => {
        try {
          await this.laneRunner.poll(this.pollLifecycle.signal);
        } finally {
          if (!this.pollLifecycle.signal.aborted) {
            void this.collectionUpdateQueue.drain(this.clock(),
              (event, ctx) => this.handleCollectionUpdated(event, ctx, this.pollLifecycle.signal),
              (error, ctx, consecutive, storeBusy) => {
                const message = `Collection update retained for retry: ${error instanceof Error ? error.message : String(error)}`;
                if (storeBusy && consecutive < STORE_BUSY_SCANS_BEFORE_ERROR) this.log.warn(ctx, message);
                else this.log.error(ctx, message);
              },
              this.pollLifecycle.signal).catch((error: unknown) => {
                if (!this.pollLifecycle.signal.aborted) {
                  this.log.error(createOperationContext('system'), `Collection update delivery failed: ${String(error)}`);
                }
              });
          }
        }
      },
    );
  }

  private async handleBatchCreated(
    event: ChainEvent,
    ctx: OperationContext,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    const { data } = event;

    const merkleRoot = typeof data['merkleRoot'] === 'string'
      ? ethers.getBytes(data['merkleRoot'] as string)
      : data['merkleRoot'] as Uint8Array;

    const publisherAddress = data['publisherAddress'] as string ?? '';
    const startKAId = BigInt(data['startKAId'] as string ?? '0');
    const endKAId = BigInt(data['endKAId'] as string ?? '0');

    this.log.info(ctx,
      `Chain event: KCCreated block=${event.blockNumber} ` +
      `publisher=${publisherAddress} range=${startKAId}..${endKAId}`,
    );

    const confirmed = await this.publishHandler.confirmByMerkleRoot(
      merkleRoot,
      {
        publisherAddress,
        startKAId,
        endKAId,
        chainId: this.chain.chainId,
      },
      ctx,
    );
    signal?.throwIfAborted();

    if (confirmed) {
      this.log.info(ctx, `Confirmed tentative publish via chain event (block ${event.blockNumber})`);
    }
  }

  private async handleContextGraphCreated(
    event: ChainEvent,
    ctx: OperationContext,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.onContextGraphCreated) return;
    const { data } = event;
    const contextGraphId = String(data['contextGraphId'] ?? '');
    const creator = String(data['creator'] ?? data['owner'] ?? data['manager'] ?? '');
    const accessPolicy = Number(data['accessPolicy'] ?? 0);
    const publishPolicy = data['publishPolicy'] == null ? undefined : Number(data['publishPolicy']);
    // OT-RFC-38 / LU-6 Phase B — surface the curator-committed wire id
    // verbatim. The EVM/mock adapters already normalise to a lowercase
    // 0x-prefixed hex string or `null` (opt-out path); the poller
    // passes the value through so the agent's auto-subscribe handler
    // can derive the SWM gossip topic without round-tripping back to
    // chain. Field name on the adapter event surface is `nameHash`.
    const rawNameHash = data['nameHash'];
    const nameHash: string | null = typeof rawNameHash === 'string' && rawNameHash.length > 0
      ? rawNameHash.toLowerCase()
      : null;

    this.log.info(ctx,
      `Chain event: ContextGraphCreated block=${event.blockNumber} id=${contextGraphId.slice(0, 16)}… creator=${creator.slice(0, 10)}… nameHash=${nameHash ? nameHash.slice(0, 10) + '…' : '(opt-out)'}`,
    );

    try {
      await this.onContextGraphCreated({
        contextGraphId,
        creator,
        accessPolicy,
        publishPolicy,
        nameHash,
        blockNumber: event.blockNumber,
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      this.log.warn(ctx, `onContextGraphCreated callback failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async handleCollectionUpdated(
    event: NormalizedCollectionUpdateEvent,
    ctx: OperationContext,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.onCollectionUpdated) return;
    const { data } = event;
    const merkleRoot = typeof data['merkleRoot'] === 'string'
      ? ethers.getBytes(data['merkleRoot'] as string)
      : data['merkleRoot'] as Uint8Array;
    const batchId = BigInt(data['batchId'] as string ?? '0');

    const eventIdentity = event.updateIdentity;

    this.log.info(ctx,
      `Chain event: KnowledgeAssetUpdated block=${event.blockNumber} batchId=${batchId}`,
    );

    // The queue retains this nudge and holds the durable cursor on failure.
    // No store/admission wait here can expire a scan's horizon lease.
    await this.onCollectionUpdated({
      merkleRoot,
      batchId,
      eventIdentity,
      blockNumber: eventIdentity.blockNumber ?? event.blockNumber,
      ...(eventIdentity.txHash === undefined ? {} : { txHash: eventIdentity.txHash }),
      ...(eventIdentity.logIndex === undefined ? {} : { logIndex: eventIdentity.logIndex }),
      ...(eventIdentity.blockHash === undefined ? {} : { blockHash: eventIdentity.blockHash }),
      signal,
    });
  }

  private async handleAllowListUpdated(
    event: ChainEvent,
    ctx: OperationContext,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.onAllowListUpdated) return;
    const { data } = event;
    const contextGraphId = String(data['contextGraphId'] ?? '');
    const agent = String(data['agent'] ?? '');
    const added = Boolean(data['added'] ?? true);

    this.log.info(ctx,
      `Chain event: AllowListUpdated block=${event.blockNumber} cg=${contextGraphId.slice(0, 16)}… agent=${agent.slice(0, 10)}… added=${added}`,
    );

    try {
      await this.onAllowListUpdated({ contextGraphId, agent, added, blockNumber: event.blockNumber, signal });
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      this.log.warn(ctx, `onAllowListUpdated callback failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async handleProfileEvent(
    event: ChainEvent,
    ctx: OperationContext,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.onProfileEvent) return;
    const { data } = event;
    const identityId = BigInt(data['identityId'] as string ?? '0');

    this.log.info(ctx,
      `Chain event: ${event.type} block=${event.blockNumber} identityId=${identityId}`,
    );

    try {
      await this.onProfileEvent({ identityId, blockNumber: event.blockNumber, signal });
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      this.log.warn(ctx, `onProfileEvent callback failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async handleKARegistered(
    event: ChainEvent,
    ctx: OperationContext,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.onKARegisteredToContextGraph) return;
    const { data } = event;
    const contextGraphId = String(data['contextGraphId'] ?? '');
    const kaId = BigInt((data['kaId'] as string) ?? '0');
    const txHash = String(data['txHash'] ?? '');
    const rawTxIndex = data['txIndex'];
    const txIndex = typeof rawTxIndex === 'number' && Number.isFinite(rawTxIndex) && rawTxIndex >= 0
      ? rawTxIndex
      : undefined;

    if (!contextGraphId || kaId === 0n) return;

    this.log.info(ctx,
      `Chain event: KnowledgeAssetRegisteredToContextGraph block=${event.blockNumber} cg=${contextGraphId} kaId=${kaId}`,
    );

    try {
      await this.onKARegisteredToContextGraph({
        contextGraphId,
        kaId,
        txHash,
        txIndex,
        blockNumber: event.blockNumber,
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      this.log.warn(ctx, `onKARegisteredToContextGraph callback failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async handleKACreated(
    event: ChainEvent,
    ctx: OperationContext,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.onKnowledgeAssetCreated) return;
    const { data } = event;
    const kaId = BigInt((data['kaId'] as string) ?? '0');
    if (kaId === 0n) return;
    const author = String(data['author'] ?? '').toLowerCase();
    const txHash = String(data['txHash'] ?? '');
    const rawTxIndex = data['txIndex'];
    const txIndex = typeof rawTxIndex === 'number' && Number.isFinite(rawTxIndex) && rawTxIndex >= 0
      ? rawTxIndex
      : 0;
    // OT-RFC-43 Option-1 — the per-author ordinal lives in the low 96 bits of
    // the kaId. Use full-precision bigint math; never coerce through Number()
    // (the value can exceed Number.MAX_SAFE_INTEGER and silently lose digits).
    const number = kaId & ((1n << 96n) - 1n);

    this.log.info(ctx,
      `Chain event: KnowledgeAssetCreated block=${event.blockNumber} kaId=${kaId} author=${author.slice(0, 10)}… number=${number}`,
    );

    try {
      await this.onKnowledgeAssetCreated({
        kaId,
        author,
        number,
        txHash,
        txIndex,
        blockNumber: event.blockNumber,
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      this.log.warn(ctx, `onKnowledgeAssetCreated callback failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
