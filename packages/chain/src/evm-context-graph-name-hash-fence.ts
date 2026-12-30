// SPDX-License-Identifier: Apache-2.0
import { historyUnavailable } from './evm-log-range.js';
import type { RpcEndpoint } from './validated-rpc-endpoint.js';

/**
 * Shared chain-snapshot and provider-consensus fences for Context Graph
 * name-hash reverse resolution. Both lookup lanes use this module so scope,
 * epoch, high-water, anchor, and exact-slot rules cannot drift apart.
 */

import { Contract, ethers, type JsonRpcProvider } from 'ethers';

import { ContextGraphNameHashAmbiguousError, contextGraphNameHashOvertakenError } from './context-graph-name-hash-resolver.js';
import { CG_REGISTRY_MAX_SCAN_PAGES } from './evm-adapter-constants.js';
import { activeRpcRequestAbortSignal, activeRpcRequestContext, withRpcRequestContext, withRpcRequestTimeout } from './rpc-request-transport.js';
import { classifyRpcRetryDisposition } from './evm-adapter-rpc.js';
import {
  agreedNameOfEndpointsThatHaveTheGraph, rereadEmptyContextGraphName, waitForContextGraphSlotRead, type ContextGraphEndpointBlocks,
} from './evm-context-graph-empty-name.js';
import {
  answeredSoon,
  ContextGraphNameHashQuorumError,
  contextGraphRegistryAdvancedError,
  gaveNoAnswer,
  logTooFewAnswers,
  normalizeContextGraphNameHash,
  readContextGraphNameHashesTogether,
  requireAllCreationEvents, requireRegistryCounterMajority, requireRegistryReaches, settledSoonAfterMajority,
  warnNamesNotReadTogether,
} from './evm-context-graph-name-hash-batch.js';
import {
  appendContextGraphNameHashSlots,
  cloneContextGraphNameHashIdsByHash,
  copyContextGraphNameHashSlotScope,
  sameContextGraphNameHashSlotScope,
  type ContextGraphNameHashSlot,
  type ContextGraphNameHashSlotAnchor,
  type ContextGraphNameHashSlotScope,
  type ContextGraphNameHashSlotState,
} from './evm-context-graph-name-hash-slot-state.js';

/**
 * Most ids read with one getNameHash request each. Keep the complete cold-path
 * refresh tightly bounded under the default governor: the range reads are
 * accompanied by chain-id, high-water, and canonical-head fences. Above this
 * deliberately small threshold an exact-topic event scan can be substantially
 * cheaper: without Multicall3, the lookup takes the one with fewer requests.
 */
export const CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS = 64n;

/**
 * Maximum current high-water id where many names travel in one request (see
 * evm-context-graph-name-hash-batch.ts): at most 20 requests per endpoint for
 * the first lookup, and one for the graphs added since the last one.
 */
export const CONTEXT_GRAPH_NAME_HASH_BATCHED_ENUMERATION_MAX_IDS = 10_000n;

/** Fixed pressure bound for the current-state getNameHash enumeration. */
export const CONTEXT_GRAPH_NAME_HASH_ENUMERATION_CONCURRENCY = 4;

/**
 * Queue-aware deadline for the fail-closed reverse-name lookup.
 *
 * The generic 4s point-read deadline is intentionally shorter than the RPC
 * governor's 30s background startup jitter. Using it here made a healthy,
 * admitted-later catalog bootstrap abort locally before its request could be
 * dispatched, then retry the same fenced lookup. The complete cold lookup is
 * already bounded by its caller; this per-read ceiling lets one request remain
 * queued through startup without weakening the resolver's chain fences.
 */
export const CONTEXT_GRAPH_NAME_HASH_GOVERNED_READ_TIMEOUT_MS = 60_000;

type ContextGraphNameHashCurrentResolution =
  | { readonly mode: 'current'; readonly bindings: ReadonlyMap<string, bigint | null>; readonly highWater: bigint }
  /** `missing`: the names could not be read together, because too few endpoints answered. */
  | { readonly mode: 'historical'; readonly missing?: ContextGraphNameHashQuorumError };

export interface EvmContextGraphNameHashFenceDependencies {
  readonly initialize: () => Promise<void>;
  readonly requireContextGraphStorage: () => Contract;
  readonly providers: () => readonly JsonRpcProvider[];
  readonly rpcUrls: () => readonly string[];
  readonly endpointFor: (provider: JsonRpcProvider) => Pick<RpcEndpoint, 'providerForRequest'>;
  readonly rebindContract: (
    contract: Contract,
    provider: JsonRpcProvider,
  ) => Contract;
  /** The canonical Multicall3, or `undefined` where names are read one by one. */
  readonly multicall3: () => Promise<Contract | undefined>;
  readonly readLatestBlock: () => Promise<{
    readonly number: number;
    readonly hash: string | null;
  } | null>;
  readonly readAnchorHash: (blockNumber: number) => Promise<string | null>;
  readonly scanPageSize: () => number;
  readonly resolveContractDeployBlock: (
    address: string,
    operationLabel: string,
    contractLabel: string,
  ) => Promise<{
    readonly fromBlock: number;
    readonly head: number;
    readonly scanProviders: ReadonlyArray<ContextGraphNameHashScanProvider>;
    readonly degradedFromGenesis?: boolean;
  }>;
  readonly queryEventLogsPage: (
    baseContract: Contract,
    filter: unknown,
    lo: number,
    hi: number,
    scanProviders: ReadonlyArray<ContextGraphNameHashScanProvider>,
    connected: Map<JsonRpcProvider, Contract>,
    label: string,
    preferred?: JsonRpcProvider,
    rpcUsageConsumer?: string,
  ) => Promise<{
    readonly logs: ReadonlyArray<ethers.EventLog | ethers.Log>;
    readonly provider: JsonRpcProvider;
  }>;
}

export interface ContextGraphNameHashProviderHighWaters {
  readonly latestId: bigint;
  readonly providerHighWaters: ReadonlyMap<JsonRpcProvider, bigint>;
  /** Providers whose missing high-water leaves slot coverage unknown. */
  readonly unavailableProviderCount: number;
  readonly unavailableRpcUrls?: readonly string[];
  /** Why the first of them gave none. */
  readonly cause?: unknown;
}

export interface ContextGraphNameHashScopeToken {
  readonly epoch: number;
  readonly scope: ContextGraphNameHashSlotScope;
}

export interface ContextGraphNameHashHistoricalHeadAnchor<TProvider> {
  readonly head: number;
  readonly headHash: string;
  readonly scanProviders: readonly TProvider[];
}

export interface ContextGraphNameHashScanProvider {
  readonly provider: JsonRpcProvider;
  readonly backendHead: number;
}

export interface ContextGraphNameHashAnchoredHistoricalScan {
  readonly headAnchor: ContextGraphNameHashHistoricalHeadAnchor<
    ContextGraphNameHashScanProvider
  >;
  readonly readContextGraphCreatedPage: (
    nameHashFilter: string | null,
    lo: number,
    hi: number,
    preferred?: JsonRpcProvider,
  ) => Promise<{
    readonly bindings: readonly { readonly id: bigint; readonly nameHash: string }[];
    readonly provider: JsonRpcProvider;
  }>;
}

export interface ContextGraphNameHashHistoricalScan {
  readonly fromBlock: number;
  readonly head: number;
  readonly pageSize: number;
  readonly anchor: () => Promise<ContextGraphNameHashAnchoredHistoricalScan>;
}

/** High-level chain source; temporal fencing remains an implementation detail. */
export interface EvmContextGraphNameHashSource {
  /** Moves with every refresh that read new names, also when they are not kept. */
  readonly currentSlotRevision: number;
  resolve(normalizedNameHash: string): Promise<bigint | null>;
  resolveMany(normalizedNameHashes: readonly string[], newestId?: bigint): Promise<ReadonlyMap<string, bigint | null>>;
  invalidate(): void;
}

export class EvmContextGraphNameHashFence implements EvmContextGraphNameHashSource {
  private bindingEpoch = 0;

  private currentSlotState: ContextGraphNameHashSlotState | undefined;

  /** The registry counter of the last lookup that gave an answer. */
  private lastAnswered: { readonly scope: ContextGraphNameHashSlotScope; readonly latestId: bigint } | undefined;

  private currentSlotTail: Promise<void> = Promise.resolve();

  private currentSlotGeneration = 0;

  get currentSlotRevision(): number {
    return this.currentSlotGeneration;
  }

  constructor(
    private readonly dependencies: EvmContextGraphNameHashFenceDependencies,
  ) {}

  private initialize(): Promise<void> {
    return this.dependencies.initialize();
  }

  invalidate(): void {
    this.bindingEpoch += 1;
    this.currentSlotState = undefined;
    this.lastAnswered = undefined;
  }

  /**
   * Resolve through one cohesive chain-read boundary. The current and
   * historical lanes are private implementation details so callers cannot
   * accidentally omit or reorder a scope, high-water, or canonical-head
   * fence.
   */
  async resolve(normalizedNameHash: string): Promise<bigint | null> {
    return (await this.resolveNames([normalizedNameHash], normalizedNameHash).catch(logTooFewAnswers)).get(normalizedNameHash)!;
  }

  /** Fresh batch proof; cached current slots still require all temporal fences. No answer below `newestId` graphs. */
  async resolveMany(normalizedNameHashes: readonly string[], newestId = 0n): Promise<ReadonlyMap<string, bigint | null>> {
    activeRpcRequestAbortSignal()?.throwIfAborted();
    const names = normalizedNameHashes.filter((name) => name !== ethers.ZeroHash);
    if (names.length === 0) return new Map(normalizedNameHashes.map((name) => [name, null]));
    const bindings = await this.resolveNames(names, null, newestId).catch(logTooFewAnswers);
    activeRpcRequestAbortSignal()?.throwIfAborted();
    return new Map(normalizedNameHashes.map((name) => {
      if (name === ethers.ZeroHash) return [name, null] as const;
      const binding = bindings.get(name);
      if (binding === undefined) {
        throw new Error(`resolveContextGraphIdsByNameHashes: incomplete name binding for ${name}`);
      }
      return [name, binding] as const;
    }));
  }

  /** Shared current/historical orchestration for both public lookup APIs. */
  private async resolveNames(
    normalizedNameHashes: readonly string[],
    historicalNameHashFilter: string | null,
    newestId = 0n,
  ): Promise<ReadonlyMap<string, bigint | null>> {
    await this.initialize();
    activeRpcRequestAbortSignal()?.throwIfAborted();
    const requestScope = await this.captureScopeToken();
    // Admission for the first chain read must happen before this request owns
    // the serialized slot-state lane. In particular, background authority
    // discovery may be held by cold-start jitter; allowing that wait to own
    // currentSlotTail would invert priority and stall a foreground register.
    // The existing end-of-pass high-water verification makes a snapshot that
    // ages while queued fail closed without committing stale state.
    // The same goes for the Multicall3 check. It is awaited only as far as the lookup needs it.
    const multicall3Check = this.dependencies.multicall3();
    void multicall3Check.catch(() => undefined);
    const highWaterSnapshot = await this.loadProviderHighWaters();
    // Without a majority there is no answer in any lane, so none is started.
    requireRegistryCounterMajority(highWaterSnapshot, 'current-slot resolution');
    const { latestId } = highWaterSnapshot;
    requireRegistryReaches(latestId, newestId);
    const before = this.lastAnswered;
    if (before !== undefined && latestId < before.latestId && sameContextGraphNameHashSlotScope(before.scope, requestScope.scope)) {
      // Fewer graphs than before: a reorg, or the endpoint that had them is the one without an answer.
      requireRegistryCounterMajority(highWaterSnapshot, 'current-slot resolution', before.latestId);
    }
    const multicall3 = latestId <= 1n || latestId > CONTEXT_GRAPH_NAME_HASH_BATCHED_ENUMERATION_MAX_IDS
      ? undefined
      : await (latestId > CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS ? multicall3Check : answeredSoon(multicall3Check));
    const long = multicall3 === undefined && latestId > CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS;
    const readSlots = async (): Promise<ReadonlyMap<string, bigint | null>> => {
      const current = await this.enqueueCurrentSlotResolution(
        normalizedNameHashes, requestScope, highWaterSnapshot, multicall3, historicalNameHashFilter === null || long,
      );
      return current.mode === 'historical'
        ? this.resolveHistoricalMany(normalizedNameHashes, historicalNameHashFilter, current.missing, undefined, newestId)
        : current.bindings;
    };
    // The log scan grows with every block, single reads only with every graph. Other lookups wait for
    // single reads, so they are not for the background and its few requests a second.
    const requests = Number(latestId - (this.currentSlotState?.highWater ?? 0n)) * highWaterSnapshot.providerHighWaters.size;
    const scanOnly = latestId > CONTEXT_GRAPH_NAME_HASH_BATCHED_ENUMERATION_MAX_IDS
      || activeRpcRequestContext().requestClass === 'background';
    const bindings = await (long
      ? this.resolveHistoricalMany(normalizedNameHashes, historicalNameHashFilter, undefined, scanOnly ? undefined : { requests, readSlots }, newestId) : readSlots());
    if (this.bindingEpoch === requestScope.epoch) this.lastAnswered = { scope: requestScope.scope, latestId };
    return bindings;
  }

  /** Serialize complete current-slot resolutions onto the one adapter-owned index. */
  private enqueueCurrentSlotResolution(
    normalizedNameHashes: readonly string[],
    requestScope: ContextGraphNameHashScopeToken,
    highWaterSnapshot: ContextGraphNameHashProviderHighWaters,
    multicall3: Contract | undefined,
    verifyFinalBoundary: boolean,
  ): Promise<ContextGraphNameHashCurrentResolution> {
    const resolve = () => this.resolveCurrentSlots(
      normalizedNameHashes, requestScope, highWaterSnapshot, multicall3, verifyFinalBoundary,
    );
    const run = this.currentSlotTail.then(resolve, resolve);
    this.currentSlotTail = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Own the complete bounded current-slot refresh, commit, and verification
   * sequence without delegating chain reads back through a generic callback
   * layer.
   */
  private async resolveCurrentSlots(
    normalizedNameHashes: readonly string[],
    requestScope: ContextGraphNameHashScopeToken,
    highWaterSnapshot: ContextGraphNameHashProviderHighWaters,
    multicall3: Contract | undefined,
    verifyFinalBoundary: boolean,
  ): Promise<ContextGraphNameHashCurrentResolution> {
    activeRpcRequestAbortSignal()?.throwIfAborted();
    const { latestId } = highWaterSnapshot;
    if (latestId < 0n) {
      throw new Error(
        `resolveContextGraphIdByNameHash: getLatestContextGraphId returned ` +
        `invalid negative id ${latestId.toString()}`,
      );
    }

    const previous = this.currentSlotState;
    let rebuild = previous === undefined
      || !sameContextGraphNameHashSlotScope(previous.scope, requestScope.scope)
      || latestId < previous.highWater;
    // The new anchor first: a reorg between the two reads must not keep names of the old branch.
    let nextAnchor = rebuild || latestId !== previous?.highWater ? await this.captureAnchor() : previous.anchor;
    if (!rebuild && previous !== undefined) {
      const currentAnchorHash = await this.loadAnchorHash(previous.anchor.blockNumber);
      rebuild = currentAnchorHash?.toLowerCase() !== previous.anchor.blockHash;
      if (rebuild && nextAnchor === previous.anchor) nextAnchor = await this.captureAnchor();
    }

    const firstId = rebuild ? 1n : (previous?.highWater ?? 0n) + 1n;
    const staged = firstId <= latestId
      ? await this.loadSlots(firstId, latestId, highWaterSnapshot, multicall3)
      : [];
    if (staged instanceof ContextGraphNameHashQuorumError) return { mode: 'historical', missing: staged };

    if (rebuild || staged.length > 0) {
      const currentAnchorHash = await this.loadAnchorHash(nextAnchor.blockNumber);
      if (currentAnchorHash?.toLowerCase() !== nextAnchor.blockHash) {
        throw contextGraphNameHashOvertakenError(
          'resolveContextGraphIdByNameHash: canonical chain anchor changed ' +
          'during current-slot refresh',
        );
      }
    }

    await this.assertScopeCurrent(requestScope, 'current-slot refresh');

    let state = previous;
    let nextState: ContextGraphNameHashSlotState | undefined;
    if (rebuild || staged.length > 0) {
      const idsByHash = rebuild
        ? new Map<string, bigint[]>()
        : cloneContextGraphNameHashIdsByHash(previous?.idsByHash);
      appendContextGraphNameHashSlots(idsByHash, staged, firstId, latestId);
      nextState = {
        scope: copyContextGraphNameHashSlotScope(requestScope.scope),
        highWater: latestId,
        anchor: nextAnchor,
        idsByHash,
      };
      state = nextState;
    }

    // Before "several numbers" is an answer too: it has to name every graph with the name.
    const verification = await this.loadProviderHighWaters();
    requireRegistryCounterMajority(verification, 'current-slot resolution');
    if (verification.latestId !== latestId) {
      throw contextGraphRegistryAdvancedError(latestId, verification.latestId);
    }

    const bindings = new Map<string, bigint | null>();
    for (const nameHash of normalizedNameHashes) {
      const ids = state?.idsByHash.get(nameHash) ?? [];
      if (ids.length > 1) {
        throw new ContextGraphNameHashAmbiguousError(
          `resolveContextGraphIdByNameHash: ambiguous ${nameHash}; getNameHash commits it to ${ids.length} numeric ids`, ids,
        );
      }
      bindings.set(nameHash, ids[0] ?? null);
    }
    const counterRead = await this.verifyCurrentBindings(bindings, verification, multicall3);
    const keep = (multicall3 === undefined && latestId <= CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS) || nextState === undefined
      || await this.anchorHasAllGraphs(nextAnchor, highWaterSnapshot);
    if (verifyFinalBoundary || (multicall3 !== undefined && !counterRead)) {
      const finalBoundary = await this.loadProviderHighWaters();
      requireRegistryCounterMajority(finalBoundary, 'current-slot resolution');
      if (finalBoundary.latestId !== latestId) {
        throw contextGraphRegistryAdvancedError(latestId, finalBoundary.latestId);
      }
    }
    // The last read of all, so that it covers the ones before it.
    if (verifyFinalBoundary || multicall3 !== undefined) {
      if ((await this.loadAnchorHash(nextAnchor.blockNumber))?.toLowerCase() !== nextAnchor.blockHash) {
        throw contextGraphNameHashOvertakenError(
          'resolveContextGraphIdByNameHash: canonical chain anchor changed during verification',
        );
      }
    }

    await this.assertScopeCurrent(requestScope, 'current-slot resolution');
    activeRpcRequestAbortSignal()?.throwIfAborted();
    if (nextState !== undefined) {
      if (keep) this.currentSlotState = nextState;
      this.currentSlotGeneration += 1;
    }
    return { mode: 'current', bindings, highWater: latestId };
  }

  /**
   * Whether the registry had all graphs at the anchor block already. A name from
   * a newer block can still be replaced without a change of anchor or counter.
   */
  private async anchorHasAllGraphs(
    { blockNumber }: ContextGraphNameHashSlotAnchor,
    { latestId, providerHighWaters }: ContextGraphNameHashProviderHighWaters,
  ): Promise<boolean> {
    const storage = this.dependencies.requireContextGraphStorage();
    const reads = await Promise.allSettled([...providerHighWaters.keys()].map((provider) =>
      this.loadProviderHighWater(storage, provider, 'current', blockNumber)));
    const counters = reads.flatMap((read) => read.status === 'fulfilled' ? [read.value] : []);
    const ahead = counters.find((counter) => counter > latestId);
    if (ahead !== undefined) throw contextGraphRegistryAdvancedError(latestId, ahead);
    return counters.length > 0 && counters.every((counter) => counter >= latestId);
  }

  /**
   * The names of all `ids`, or `undefined` when they are to be read one by one:
   * without Multicall3, or after too few answers when `count` allows for that.
   */
  private async readNamesTogether(
    ids: readonly bigint[],
    highWaterSnapshot: ContextGraphNameHashProviderHighWaters | undefined,
    multicall3: Contract | undefined,
    count: bigint,
  ): Promise<readonly (string | null)[] | undefined> {
    if (multicall3 === undefined || highWaterSnapshot === undefined) return undefined;
    const storage = this.dependencies.requireContextGraphStorage();
    return readContextGraphNameHashesTogether({
      storageAddress: await storage.getAddress(),
      storageInterface: storage.interface,
      latestId: highWaterSnapshot.latestId,
      endpoints: [...highWaterSnapshot.providerHighWaters].map(([provider, highWater]) => ({
        highWater, multicall3: this.dependencies.rebindContract(multicall3, provider), rpcUrl: this.rpcUrlOf(provider),
      })),
      unavailableProviderCount: highWaterSnapshot.unavailableProviderCount,
      unavailableRpcUrls: highWaterSnapshot.unavailableRpcUrls,
      timeoutMs: CONTEXT_GRAPH_NAME_HASH_GOVERNED_READ_TIMEOUT_MS,
    }, ids).catch((error: unknown) => {
      if (!(error instanceof ContextGraphNameHashQuorumError)
        || count > CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS) throw error;
      warnNamesNotReadTogether(error, 'reading them one by one');
      return undefined;
    });
  }

  /**
   * Verify only positive bindings, with at most four live slot reads. False when
   * they were read one by one: without the registry counter of the same block.
   */
  private async verifyCurrentBindings(
    bindings: ReadonlyMap<string, bigint | null>,
    highWaterSnapshot?: ContextGraphNameHashProviderHighWaters,
    multicall3?: Contract,
  ): Promise<boolean> {
    const entries = [...bindings].filter((entry): entry is [string, bigint] => entry[1] !== null);
    // Pair by pair: creation events may give one graph two names, and only one of them is live.
    const assertBinding = ([nameHash, id]: readonly [string, bigint], currentHash: string | null): void => {
      if (currentHash === nameHash) return;
      throw new Error(
        `resolveContextGraphIdByNameHash: indexed slot ${id.toString()} ` +
        `currently commits ${currentHash ?? ethers.ZeroHash}, expected ${nameHash}`,
      );
    };
    const stop = new AbortController();
    const names = await this.readNamesTogether(
      entries.map(([, id]) => id), highWaterSnapshot, multicall3, BigInt(entries.length),
    );
    if (names !== undefined) {
      names.forEach((name, index) => assertBinding(entries[index]!, name));
      return true;
    }
    let next = 0;
    await withRpcRequestContext({ signal: stop.signal }, async () => {
      const worker = async () => {
        for (;;) {
          activeRpcRequestAbortSignal()?.throwIfAborted();
          const entry = entries[next++];
          if (entry === undefined) return;
          const currentHash = await this.readCurrentNameHash(entry[1], undefined, highWaterSnapshot);
          activeRpcRequestAbortSignal()?.throwIfAborted();
          assertBinding(entry, currentHash);
        }
      };
      try {
        await Promise.all(Array.from({ length: Math.min(entries.length, 4) }, worker));
      } catch (error) {
        stop.abort(error);
        throw error;
      }
    });
    return false;
  }

  /**
   * Staged range loader for the bounded current lane: shared requests, or
   * single reads at a fixed concurrency. The error when too few endpoints read
   * the names together and the registry is too long for single reads.
   */
  private async loadSlots(
    firstId: bigint,
    lastId: bigint,
    highWaterSnapshot: ContextGraphNameHashProviderHighWaters,
    multicall3: Contract | undefined,
  ): Promise<readonly ContextGraphNameHashSlot[] | ContextGraphNameHashQuorumError> {
    const ids = Array.from({ length: Number(lastId - firstId + 1n) }, (_, index) => firstId + BigInt(index));
    try {
      const names = await this.readNamesTogether(ids, highWaterSnapshot, multicall3, lastId);
      if (names !== undefined) return names.map((nameHash, index) => ({ id: ids[index]!, nameHash }));
    } catch (error) {
      if (!(error instanceof ContextGraphNameHashQuorumError)) throw error;
      warnNamesNotReadTogether(error, 'scanning the creation logs');
      return error;
    }
    const scanController = new AbortController();
    const slots: ContextGraphNameHashSlot[] = [];
    let nextId = firstId;
    const blocks: ContextGraphEndpointBlocks = new Map();
    let failed = false;
    let firstFailure: unknown;
    const worker = async (): Promise<void> => {
      while (!failed) {
        activeRpcRequestAbortSignal()?.throwIfAborted();
        const contextGraphId = nextId;
        if (contextGraphId > lastId) return;
        nextId += 1n;
        try {
          const currentHash = await this.readCurrentNameHash(
            contextGraphId,
            scanController.signal,
            highWaterSnapshot,
            blocks,
          );
          slots.push({ id: contextGraphId, nameHash: currentHash });
        } catch (cause) {
          if (!failed) {
            failed = true;
            firstFailure = cause;
            scanController.abort(cause);
          }
          return;
        }
      }
    };

    const workerCount = Math.min(
      CONTEXT_GRAPH_NAME_HASH_ENUMERATION_CONCURRENCY,
      Number(lastId - firstId + 1n),
    );
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (failed) throw firstFailure;
    return slots;
  }

  async captureScope(): Promise<ContextGraphNameHashSlotScope> {
    const cgs = this.dependencies.requireContextGraphStorage();
    return {
      storageAddress: (await cgs.getAddress()).toLowerCase(),
      providers: [...this.dependencies.providers()],
      rpcUrls: [...this.dependencies.rpcUrls()],
    };
  }

  async captureScopeToken(): Promise<ContextGraphNameHashScopeToken> {
    return {
      epoch: this.bindingEpoch,
      scope: await this.captureScope(),
    };
  }

  async assertScopeCurrent(
    token: ContextGraphNameHashScopeToken,
    lane: 'current-slot refresh' | 'current-slot resolution' | 'historical scan',
  ): Promise<void> {
    const scopeAfter = await this.captureScope();
    if (
      this.bindingEpoch !== token.epoch
      || !sameContextGraphNameHashSlotScope(token.scope, scopeAfter)
    ) {
      throw contextGraphNameHashOvertakenError(
        'resolveContextGraphIdByNameHash: chain provider or ContextGraphStorage ' +
        `binding changed during ${lane}`,
      );
    }
  }

  async captureAnchor(): Promise<ContextGraphNameHashSlotAnchor> {
    const block = await this.dependencies.readLatestBlock();
    if (block === null || block.hash === null) {
      throw new Error(
        'resolveContextGraphIdByNameHash: latest canonical block has no hash',
      );
    }
    return {
      blockNumber: block.number,
      blockHash: block.hash.toLowerCase(),
    };
  }

  loadAnchorHash(blockNumber: number): Promise<string | null> {
    return this.dependencies.readAnchorHash(blockNumber);
  }

  /** Read all reachable providers and retain the largest observed counter. */
  async loadProviderHighWaters(): Promise<ContextGraphNameHashProviderHighWaters> {
    await this.dependencies.initialize();
    const cgs = this.dependencies.requireContextGraphStorage();
    const providers = [...this.dependencies.providers()];
    const reads = await settledSoonAfterMajority(providers.length, (index) =>
      this.loadProviderHighWater(cgs, providers[index]!, 'current'));
    const providerHighWaters = new Map(reads.flatMap((result, index) =>
      result.status === 'fulfilled'
        ? [[providers[index]!, result.value] as const]
        : []));
    const failures = reads.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    const retryLater = failures.find(
      (failure) => classifyRpcRetryDisposition(failure.reason) === 'retry-later',
    );
    if (retryLater) throw retryLater.reason;
    const nonRetryableFailures = failures.filter(
      (failure) => !gaveNoAnswer(failure.reason),
    );
    if (nonRetryableFailures.length > 0) {
      throw new Error(
        `resolveContextGraphIdByNameHash: ${nonRetryableFailures.length} of ` +
        `${providers.length} RPC backends returned a non-retryable registry ` +
        'high-water failure',
        { cause: nonRetryableFailures[0]!.reason },
      );
    }
    const latestId = [...providerHighWaters.values()].reduce(
      (maximum, value) => value > maximum ? value : maximum,
      0n,
    );
    const snapshot = {
      latestId,
      providerHighWaters,
      unavailableProviderCount: failures.length,
      cause: failures[0]?.reason,
      unavailableRpcUrls: providers.filter((provider) => !providerHighWaters.has(provider)).map((provider) => this.rpcUrlOf(provider)),
    };
    if (providerHighWaters.size === 0) requireRegistryCounterMajority(snapshot, 'current-slot resolution');
    return snapshot;
  }

  private rpcUrlOf(provider: JsonRpcProvider): string {
    return this.dependencies.rpcUrls()[this.dependencies.providers().indexOf(provider)] ?? '';
  }

  /**
   * One slot from every covering provider; see agreedContextGraphNameHash for the rule.
   * An empty name is read again in one block with the counter; `blocks` shares these blocks.
   */
  async readCurrentNameHash(
    contextGraphId: bigint,
    signal?: AbortSignal,
    capturedHighWaterSnapshot?: ContextGraphNameHashProviderHighWaters,
    blocks: ContextGraphEndpointBlocks = new Map(),
  ): Promise<string | null> {
    await this.dependencies.initialize();
    const cgs = this.dependencies.requireContextGraphStorage();
    const highWaterSnapshot = capturedHighWaterSnapshot === undefined
      ? await this.loadProviderHighWaters()
      : capturedHighWaterSnapshot;
    const highWaters = highWaterSnapshot.providerHighWaters;
    const { unavailableProviderCount } = highWaterSnapshot;
    const coveringProviders = [...highWaters].filter(
      ([, highWater]) => highWater >= contextGraphId,
    );
    signal?.throwIfAborted();
    const reads = await Promise.allSettled(coveringProviders.map(async ([provider]) =>
      await this.loadProviderNameHash(cgs, provider, contextGraphId, signal)
        ?? rereadEmptyContextGraphName(contextGraphId, provider, blocks, {
          latestBlockNumber: () => withRpcRequestTimeout(
            CONTEXT_GRAPH_NAME_HASH_GOVERNED_READ_TIMEOUT_MS,
            'resolveContextGraphIdByNameHash current-slot block number', () => provider.getBlockNumber(),
          ),
          counterAt: (blockNumber) => this.loadProviderHighWater(cgs, provider, 'current', blockNumber),
          nameAt: (blockNumber) => this.loadProviderNameHash(cgs, provider, contextGraphId, signal, blockNumber),
        })));
    if (signal?.aborted) signal.throwIfAborted();

    const silentRpcUrls = [...highWaterSnapshot.unavailableRpcUrls ?? [], ...coveringProviders.flatMap(([provider], index) =>
      reads[index]!.status === 'rejected' ? [this.rpcUrlOf(provider)] : [])];
    return agreedNameOfEndpointsThatHaveTheGraph(contextGraphId, reads, unavailableProviderCount, silentRpcUrls);
  }

  /** Scans the creation logs, unless `instead` answers with no more requests than there are pages. */
  private async resolveHistoricalMany(
    normalizedNameHashes: readonly string[],
    nameHashFilter: string | null,
    missing?: ContextGraphNameHashQuorumError,
    instead?: { readonly requests: number; readonly readSlots: () => Promise<ReadonlyMap<string, bigint | null>> },
    newestId = 0n,
  ): Promise<ReadonlyMap<string, bigint | null>> {
    activeRpcRequestAbortSignal()?.throwIfAborted();
    const scopeToken = await this.captureScopeToken();
    const scan = await this.prepareHistoricalScan();
    const { fromBlock, head, pageSize } = scan;
    const pages = fromBlock > head ? 0
      : Math.ceil((head - fromBlock + 1) / pageSize);
    if (instead !== undefined && instead.requests <= pages) return instead.readSlots();
    if (!Number.isSafeInteger(pages) || pages > CG_REGISTRY_MAX_SCAN_PAGES) {
      // The scan was only a way around the endpoints that did not answer.
      if (missing !== undefined) throw missing;
      throw new Error(`resolveContextGraphIdByNameHash: historical ContextGraphCreated scan would need ` +
        `${pages} eth_getLogs calls over blocks [${fromBlock}, ${head}] at a ${pageSize}-block window ` +
        `(budget ${CG_REGISTRY_MAX_SCAN_PAGES} pages).`);
    }

    const anchoredScan = await scan.anchor();
    const { headAnchor } = anchoredScan;
    const scannedRegistryHighWater = await this.loadHistoricalRegistryHighWaterAtHead(
      headAnchor.scanProviders.map(({ provider }) => provider),
      head,
    );
    const assertHistoricalRegistryCurrent = async (): Promise<void> => {
      const currentBoundary = await this.loadProviderHighWaters();
      requireRegistryCounterMajority(currentBoundary, 'historical scan', currentBoundary.latestId);
      if (currentBoundary.latestId !== scannedRegistryHighWater) {
        throw contextGraphNameHashOvertakenError(
          `resolveContextGraphIdByNameHash: registry high-water changed from ${scannedRegistryHighWater.toString()} to ` +
          `${currentBoundary.latestId.toString()} during historical scan`,
        );
      }
    };

    const usedProviders = new Set<JsonRpcProvider>([headAnchor.scanProviders[0]!.provider]);
    const assertScanCurrent = async (): Promise<void> => {
      activeRpcRequestAbortSignal()?.throwIfAborted();
      await this.assertScopeCurrent(scopeToken, 'historical scan');
      await this.assertHistoricalHeadCurrent(headAnchor, usedProviders);
    };
    const assertScanAndRegistryCurrent = async () => {
      await assertScanCurrent();
      await assertHistoricalRegistryCurrent();
      await assertScanCurrent();
    };
    const idsByHash = new Map(normalizedNameHashes.map((name) => [name, new Set<bigint>()]));
    const created = new Set<bigint>();
    let preferred: JsonRpcProvider | undefined;
    // Bulk uses a complete creation inventory, single-name callers an exact-topic scan.
    for (let lo = fromBlock; lo <= head; lo += pageSize) {
      activeRpcRequestAbortSignal()?.throwIfAborted();
      const hi = Math.min(lo + pageSize - 1, head);
      let page;
      try {
        page = await anchoredScan.readContextGraphCreatedPage(nameHashFilter, lo, hi, preferred);
      } catch (error) {
        if (!instead || !(historyUnavailable(error) || (error instanceof Error && historyUnavailable(error.cause)))) throw error;
        await assertScanAndRegistryCurrent();
        return instead.readSlots();
      }
      activeRpcRequestAbortSignal()?.throwIfAborted();
      preferred = page.provider;
      usedProviders.add(page.provider);
      for (const { id, nameHash } of page.bindings) {
        if (id <= 0n || id > scannedRegistryHighWater || (nameHashFilter !== null && nameHash !== nameHashFilter)) {
          throw new Error(`resolveContextGraphIdByNameHash: invalid Context Graph id or name binding ${id.toString()} for ${nameHash}`);
        }
        created.add(id);
        idsByHash.get(nameHash)?.add(id);
      }
    }

    await assertScanCurrent();
    if (nameHashFilter === null) requireAllCreationEvents(created.size, scannedRegistryHighWater, newestId);
    const bindings = new Map<string, bigint | null>();
    for (const [nameHash, ids] of idsByHash) {
      if (ids.size > 1) {
        await assertHistoricalRegistryCurrent();
        throw new ContextGraphNameHashAmbiguousError(
          `resolveContextGraphIdByNameHash: ambiguous ${nameHash}; ContextGraphCreated committed it to ${ids.size} numeric ids`, [...ids],
        );
      }
      bindings.set(nameHash, ids.values().next().value ?? null);
    }

    // Share provider coverage across positive verifications in a bulk request.
    const verification = normalizedNameHashes.length > 1 && [...bindings.values()].some((id) => id !== null)
      ? await this.loadProviderHighWaters()
      : undefined;
    if (verification !== undefined) {
      requireRegistryCounterMajority(verification, 'historical scan', verification.latestId);
      if (verification.latestId !== scannedRegistryHighWater) {
        throw contextGraphNameHashOvertakenError('resolveContextGraphIdsByNameHashes: registry high-water changed during historical batch');
      }
    }
    await this.verifyCurrentBindings(bindings, verification);
    await assertScanAndRegistryCurrent();
    return bindings;
  }

  /** Build one historical scan session scoped to the storage and creation event. */
  async prepareHistoricalScan(): Promise<ContextGraphNameHashHistoricalScan> {
    await this.dependencies.initialize();
    const contextGraphStorage = this.dependencies.requireContextGraphStorage();
    const storageAddress = (await contextGraphStorage.getAddress()).toLowerCase();
    const {
      fromBlock,
      head,
      scanProviders: reachableProviders,
    } = await this.dependencies.resolveContractDeployBlock(
      storageAddress,
      'resolveContextGraphIdByNameHash',
      'ContextGraphStorage',
    );
    return {
      fromBlock,
      head,
      pageSize: this.dependencies.scanPageSize(),
      anchor: async () => {
        const headAnchor = await this.captureHistoricalHead(reachableProviders, head);
        const connected = new Map<JsonRpcProvider, Contract>();
        return {
          headAnchor,
          readContextGraphCreatedPage: async (
            nameHashFilter,
            lo,
            hi,
            preferred,
          ) => {
            const filter = contextGraphStorage.filters.ContextGraphCreated(
              null,
              null,
              nameHashFilter,
            );
            const page = await this.dependencies.queryEventLogsPage(
              contextGraphStorage,
              filter,
              lo,
              hi,
              headAnchor.scanProviders,
              connected,
              'resolveContextGraphIdByNameHash ContextGraphCreated',
              preferred,
              'resolveContextGraphIdByNameHash',
            );
            const bindings: { id: bigint; nameHash: string }[] = [];
            for (const log of page.logs) {
              const parsed = contextGraphStorage.interface.parseLog({
                topics: [...log.topics],
                data: log.data,
              });
              if (parsed?.name !== 'ContextGraphCreated' || !ethers.isHexString(parsed.args.nameHash, 32)) {
                throw new Error('resolveContextGraphIdsByNameHashes: invalid ContextGraphCreated log');
              }
              bindings.push({ id: BigInt(parsed.args.contextGraphId), nameHash: parsed.args.nameHash.toLowerCase() });
            }
            return { bindings, provider: page.provider };
          },
        };
      },
    };
  }

  /** Pin the registry counter to the same canonical block as a log scan. */
  async loadHistoricalRegistryHighWaterAtHead(
    providers: readonly JsonRpcProvider[],
    head: number,
  ): Promise<bigint> {
    const cgs = this.dependencies.requireContextGraphStorage();
    const reads = await Promise.allSettled(providers.map((provider) =>
      this.loadProviderHighWater(cgs, provider, 'historical', head)));
    const observedHighWaters = new Set(reads.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : []));
    const failures = reads.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failures.length > 0) {
      throw new Error(
        `resolveContextGraphIdByNameHash: ${failures.length} of ` +
        `${providers.length} RPC backends failed to read registry high-water ` +
        `at historical head ${head}`,
        { cause: failures[0]!.reason },
      );
    }
    if (observedHighWaters.size === 0) {
      throw new Error(
        `resolveContextGraphIdByNameHash: no RPC backend could read registry ` +
        `high-water at historical head ${head}`,
      );
    }
    if (observedHighWaters.size !== 1) {
      throw new Error(
        `resolveContextGraphIdByNameHash: RPC backends disagree on registry ` +
        `high-water at historical head ${head}`,
      );
    }
    return observedHighWaters.values().next().value as bigint;
  }

  async captureHistoricalHead<T extends {
    readonly provider: JsonRpcProvider;
    readonly backendHead: number;
  }>(
    reachableProviders: readonly T[],
    head: number,
  ): Promise<ContextGraphNameHashHistoricalHeadAnchor<T>> {
    const headProviders = reachableProviders.filter(({ backendHead }) => backendHead >= head);
    let headHash: string | null = null;
    const observedHeadHashes = new Set<string>();
    const scanProviders: T[] = [];
    for (const candidate of headProviders) {
      try {
        const block = await withRpcRequestTimeout(
          CONTEXT_GRAPH_NAME_HASH_GOVERNED_READ_TIMEOUT_MS,
          'resolveContextGraphIdByNameHash historical head anchor',
          () => candidate.provider.getBlock(head),
        );
        const candidateHash = block?.hash?.toLowerCase() ?? null;
        if (candidateHash === null) continue;
        observedHeadHashes.add(candidateHash);
        if (headHash === null) headHash = candidateHash;
        if (candidateHash === headHash) scanProviders.push(candidate);
      } catch (error) {
        if (classifyRpcRetryDisposition(error) === 'retry-later') throw error;
        // Keep collecting same-head providers; fail only when none can anchor.
      }
    }
    if (headHash === null || scanProviders.length === 0) {
      throw new Error(
        'resolveContextGraphIdByNameHash: no RPC backend could anchor the historical scan head',
      );
    }
    if (observedHeadHashes.size !== 1) {
      throw new Error(
        `resolveContextGraphIdByNameHash: RPC backends disagree on canonical ` +
        `block hash at historical head ${head}`,
      );
    }
    return { head, headHash, scanProviders };
  }

  async assertHistoricalHeadCurrent(
    anchor: Pick<ContextGraphNameHashHistoricalHeadAnchor<unknown>, 'head' | 'headHash'>,
    usedProviders: ReadonlySet<JsonRpcProvider>,
  ): Promise<void> {
    for (const provider of usedProviders) {
      const block = await withRpcRequestTimeout(
        CONTEXT_GRAPH_NAME_HASH_GOVERNED_READ_TIMEOUT_MS,
        'resolveContextGraphIdByNameHash historical head revalidation',
        () => provider.getBlock(anchor.head),
      );
      if (block?.hash?.toLowerCase() !== anchor.headHash) {
        throw contextGraphNameHashOvertakenError(
          'resolveContextGraphIdByNameHash: canonical chain anchor changed ' +
          'during historical scan',
        );
      }
    }
  }

  private async loadProviderHighWater(
    contextGraphStorage: Contract,
    provider: JsonRpcProvider,
    lane: 'current' | 'historical',
    blockTag?: number,
  ): Promise<bigint> {
    const validated = await withRpcRequestTimeout(
      CONTEXT_GRAPH_NAME_HASH_GOVERNED_READ_TIMEOUT_MS,
      `resolveContextGraphIdByNameHash ${lane} high-water chainId validation`,
      () => this.dependencies.endpointFor(provider).providerForRequest(),
    );
    const connected = this.dependencies.rebindContract(contextGraphStorage, validated);
    const raw = await withRpcRequestTimeout(
      CONTEXT_GRAPH_NAME_HASH_GOVERNED_READ_TIMEOUT_MS,
      `resolveContextGraphIdByNameHash ${lane} high-water read`,
      () => blockTag === undefined
        ? connected.getLatestContextGraphId()
        : connected.getLatestContextGraphId({ blockTag }),
    );
    const highWater = BigInt(raw);
    if (highWater < 0n) {
      throw new Error(
        `resolveContextGraphIdByNameHash: getLatestContextGraphId returned ` +
        `invalid negative id ${highWater.toString()}` +
        (blockTag === undefined ? '' : ` at historical head ${blockTag}`),
      );
    }
    return highWater;
  }

  private async loadProviderNameHash(
    contextGraphStorage: Contract,
    provider: JsonRpcProvider,
    contextGraphId: bigint,
    signal?: AbortSignal,
    blockTag?: number,
  ): Promise<string | null> {
    signal?.throwIfAborted();
    const storage = this.dependencies.rebindContract(contextGraphStorage, provider);
    const startRead = () => Promise.resolve((blockTag === undefined
      ? storage.getNameHash(contextGraphId)
      : storage.getNameHash(contextGraphId, { blockTag })) as Promise<string>);
    const raw: string = await withRpcRequestTimeout(
      CONTEXT_GRAPH_NAME_HASH_GOVERNED_READ_TIMEOUT_MS,
      `resolveContextGraphIdByNameHash current-slot getNameHash(${contextGraphId.toString()})`,
      () => {
        const physicalRead = signal
          ? withRpcRequestContext({ signal }, startRead)
          : startRead();
        return waitForContextGraphSlotRead(physicalRead, signal);
      },
    );
    return normalizeContextGraphNameHash(raw);
  }
}
