import { fullHistoryCursorPolicy, liveTailCursorPolicy } from './chain-event-cursor-policy.js';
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

type InitialObservation = Readonly<{ onChainId: string; nameHash: string | null; accessPolicy: number }>;
type InitialDiscovery = { completed: true; observations: readonly InitialObservation[] } | { completed: false };

export type OnContextGraphCreated = (info: {
  contextGraphId: string;
  creator: string;
  accessPolicy: number;
  /** The numeric callback value is a legacy fallback, not an observed policy. */
  accessPolicyUnknown?: true;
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
 * Callback for KnowledgeAssetUpdated events (spec §5.1). A rejection holds the
 * collectionUpdates lane at the event's page, which is dispatched again after
 * the lane's failure backoff, so the callback must be idempotent.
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
  private collecting?: { observations: Map<string, InitialObservation>; failed: boolean };
  private readonly retiredInitial = new Set<string>();

  /** A later replacement invalidates even a settled startup event with the same name. */
  retireInitialContextGraph(id: string, fromEvent = false) {
    // The first admitted creation can itself correct a stale checkpoint.
    // A storage replacement cannot attest an event, even during startup.
    if (this.initialIds.has(id) || (this.collecting && !fromEvent)) this.retiredInitial.add(id);
  }

  isInitialContextGraphRetired(id: string): boolean {
    return this.retiredInitial.has(id);
  }

  private readonly initialIds = new Set<string>();
  private startupEvent?: { id: string; validPolicy: boolean; signal?: AbortSignal };

  /** The agent acknowledges an event only after identity admission. A
   * checkpoint, storage refresh or later scan cannot supply this evidence. */
  recordAdmittedContextGraph(
    observation: { onChainId: string; nameHash: string | null | undefined; accessPolicy: number | null }, signal?: AbortSignal,
  ) {
    const event = this.startupEvent;
    if (!event || event.id !== observation.onChainId || signal !== event.signal || signal?.aborted) return;
    const { onChainId, nameHash, accessPolicy } = observation;
    if (!event.validPolicy || accessPolicy === null || nameHash === undefined) this.collecting?.observations.delete(onChainId);
    else {
      this.initialIds.add(onChainId);
      // A creation log has no creation timestamp. After replacement, even
      // an admitted same-name replay is insufficient for this generation.
      if (this.retiredInitial.has(onChainId)) return;
      this.collecting?.observations.set(onChainId, Object.freeze({ onChainId, nameHash, accessPolicy }));
    }
  }

  private initialDiscovery: Promise<InitialDiscovery> = Promise.resolve({ completed: false });

  /** Only the first poll of this generation can settle the startup result. */
  async initialContextGraphDiscovery(): Promise<InitialDiscovery> {
    const initial = await this.initialDiscovery;
    if (!initial.completed || !this.retiredInitial.size) return initial;
    return { completed: true, observations: Object.freeze(
      initial.observations.filter(row => !this.retiredInitial.has(row.onChainId)),
    ) };
  }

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
    this.publishHandler.bindPendingConfirmationRecovery(
      this.chain.chainId !== 'none' && typeof this.chain.getBlockNumber === 'function',
    );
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
    let settle!: (result: InitialDiscovery) => void;
    this.initialDiscovery = new Promise(resolve => { settle = resolve; });
    const cancelled = () => settle({ completed: false });
    lifecycle.signal.addEventListener('abort', cancelled, { once: true });
    this.running = true;

    const ctx = createOperationContext('system');

    // Restore cursor from persistent storage (spec §5.1: scan from last processed block)
    try {
      this.publishHandler.resumePendingExpiry();
      await this.publishHandler.initializePendingConfirmationRecovery();
      if (lifecycle.signal.aborted) return;
      await this.laneRunner.restoreCurrentlyActive(ctx);
    } catch (error) {
      if (this.pollLifecycle === lifecycle) {
        this.running = false;
        lifecycle.abort(error);
        await this.publishHandler.pausePendingExpiry();
      }
      throw error;
    }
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
      if (this.inFlightPoll || lifecycle.signal.aborted) return;
      this.inFlightPoll = this.poll(lifecycle.signal).then(() => {})
        .catch((err) => {
          const pollCtx = createOperationContext('system');
          this.log.error(pollCtx, `Poll failed: ${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => { if (this.pollLifecycle === lifecycle) this.inFlightPoll = null; });
    }, this.intervalMs);

    // Run first poll immediately, and track it so `stop()` can await it.
    this.initialIds.clear();
    this.retiredInitial.clear();
    const attempt = this.collecting = { observations: new Map<string, InitialObservation>(), failed: false };
    this.inFlightPoll = this.poll(lifecycle.signal)
      .then((completed): InitialDiscovery =>
        !lifecycle.signal.aborted && lifecycle === this.pollLifecycle && !attempt.failed
          && completed.has('contextGraphDiscovery')
          ? { completed: true, observations: Object.freeze([...attempt.observations.values()]) }
          : { completed: false })
      .catch(() => ({ completed: false as const }))
      .then(settle)
      .finally(() => {
        lifecycle.signal.removeEventListener('abort', cancelled);
        if (this.collecting === attempt) {
          this.collecting = undefined;
          this.inFlightPoll = null;
        }
      });
  }

  /**
   * Scans of a lane that the store was too busy to serve since start. The lane
   * kept its cursor and scanned each such range again.
   */
  storeBusyScans(lane: ChainEventPollerLane): number {
    return this.laneRunner.storeBusyScans(lane);
  }

  /** Wait for the startup/current poll without exposing poller internals. */
  async waitForCurrentPoll(): Promise<void> {
    const pending = this.inFlightPoll;
    if (pending) await pending;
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
    const lifecycle = this.pollLifecycle;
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

    if (this.pollLifecycle !== lifecycle) return;
    await this.publishHandler.pausePendingExpiry();
    const ctx = createOperationContext('system');
    this.log.info(ctx, 'Chain event poller stopped');
  }

  private laneSpecs(): ChainEventPollerLaneSpec[] {
    return [
      {
        name: 'publish',
        enabled: () => this.publishHandler.hasPendingPublishes,
        eventTypes: () => ['KCCreated'],
        cursorPolicy: () => this.publishHandler.pendingConfirmationPolicy(this.chain),
        cadenceMs: this.intervalMs,
        dispatch: (event, ctx, signal) => this.handleBatchCreated(event, ctx, signal),
      },
      {
        name: 'allocatorReconcile',
        enabled: () => !!this.onKnowledgeAssetCreated,
        eventTypes: () => ['KCCreated'],
        cursorPolicy: () => fullHistoryCursorPolicy({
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
        cursorPolicy: () => liveTailCursorPolicy({ legacyAggregateCursor: true }),
        cadenceMs: this.intervalMs,
        dispatch: (event, ctx, signal) => this.handleContextGraphCreated(event, ctx, signal),
      },
      {
        name: 'vmReconcile',
        enabled: () => !!this.onKARegisteredToContextGraph,
        eventTypes: () => ['KnowledgeAssetRegisteredToContextGraph'],
        cursorPolicy: () => liveTailCursorPolicy({ legacyAggregateCursor: true }),
        cadenceMs: this.intervalMs,
        dispatch: (event, ctx, signal) => this.handleKARegistered(event, ctx, signal),
      },
      {
        name: 'collectionUpdates',
        enabled: () => !!this.onCollectionUpdated,
        eventTypes: () => ['KnowledgeAssetUpdated'],
        cursorPolicy: () => liveTailCursorPolicy({ legacyAggregateCursor: true }),
        // VM refresh is background recovery; avoid a head/log read every 12 seconds.
        cadenceMs: Math.max(this.intervalMs, 60_000),
        prepare: (incoming) => {
          const prepared = prepareCollectionUpdateEvent(incoming);
          return { ...prepared, dispatch: (ctx, signal) => this.handleCollectionUpdated(prepared.event, ctx, signal) };
        },
        persistCeiling: () => this.collectionUpdatesPersistCeiling?.(),
        // The chain index holds back 50 blocks for reorg repair. Revisiting
        // 64 blocks also catches replacements already passed in the live cursor.
        replayLookbackBlocks: 64,
      },
      {
        name: 'allowListUpdates',
        enabled: () => !!this.onAllowListUpdated,
        eventTypes: () => ['AllowListUpdated'],
        cursorPolicy: () => liveTailCursorPolicy({ legacyAggregateCursor: true }),
        cadenceMs: this.intervalMs,
        dispatch: (event, ctx, signal) => this.handleAllowListUpdated(event, ctx, signal),
      },
      {
        name: 'profileEvents',
        enabled: () => !!this.onProfileEvent,
        eventTypes: () => ['ProfileCreated', 'ProfileUpdated'],
        cursorPolicy: () => liveTailCursorPolicy({ legacyAggregateCursor: true }),
        cadenceMs: this.intervalMs,
        dispatch: (event, ctx, signal) => this.handleProfileEvent(event, ctx, signal),
      },
    ];
  }

  private async poll(signal = this.pollLifecycle.signal): Promise<ReadonlySet<ChainEventPollerLane>> {
    await this.publishHandler.initializePendingConfirmationRecovery();
    signal.throwIfAborted();
    return withRpcRequestContext(
      { requestClass: 'background', signal },
      () => this.laneRunner.poll(signal),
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
    const rawPolicy = data['accessPolicy'];
    const accessPolicy = Number(rawPolicy ?? 0);
    signal?.throwIfAborted();
    const attempt = event.type === 'ContextGraphCreated' ? this.collecting : undefined;
    const publishPolicy = data['publishPolicy'] == null ? undefined : Number(data['publishPolicy']);
    // OT-RFC-38 / LU-6 Phase B — surface the curator-committed wire id
    // verbatim. The EVM/mock adapters already normalise to a lowercase
    // 0x-prefixed hex string or `null` (opt-out path); the poller
    // passes the value through so the agent's auto-subscribe handler
    // can derive the SWM gossip topic without round-tripping back to
    // chain. Field name on the adapter event surface is `nameHash`.
    const rawNameHash = data['nameHash'];
    // A legacy event did not observe a name commitment. Never turn that
    // omission into evidence that the creator opted out.
    const nameHash = rawNameHash === undefined ? undefined : typeof rawNameHash === 'string' && rawNameHash.length > 0
      ? rawNameHash.toLowerCase()
      : null;

    this.log.info(ctx,
      `Chain event: ContextGraphCreated block=${event.blockNumber} id=${contextGraphId.slice(0, 16)}… creator=${creator.slice(0, 10)}… nameHash=${nameHash ? nameHash.slice(0, 10) + '…' : nameHash === undefined ? '(unknown)' : '(opt-out)'}`,
    );

    // The discovery lane dispatches serially. Preserve the historical
    // callback default, but never attest a defaulted or coerced policy.
    const validPolicy = rawPolicy === 0 || rawPolicy === 1 || rawPolicy === 0n || rawPolicy === 1n;
    if (attempt) this.startupEvent = { id: contextGraphId, signal, validPolicy };
    try {
      await this.onContextGraphCreated({
        contextGraphId,
        creator,
        accessPolicy,
        ...(!validPolicy && { accessPolicyUnknown: true as const }),
        publishPolicy,
        nameHash,
        blockNumber: event.blockNumber,
        signal,
      });
    } catch (err) {
      if (attempt) attempt.failed = true;
      if (signal?.aborted) throw signal.reason;
      this.log.warn(ctx, `onContextGraphCreated callback failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (attempt && this.collecting === attempt) this.startupEvent = undefined;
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

    // A failure propagates: the lane holds this page and dispatches it again
    // after its failure backoff, so an update the callback could not record
    // is never skipped by the persisted cursor.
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
