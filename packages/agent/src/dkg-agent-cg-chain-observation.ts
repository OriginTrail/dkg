// SPDX-License-Identifier: Apache-2.0

/**
 * On-chain Context Graph observation ingestion.
 *
 * Every chain observation of a Context Graph takes one path here: the live
 * `ContextGraphCreated` tail, ContextGraphStorage id enumeration (historical
 * discovery, see context-graph-storage-discovery.ts) and boot restore of the
 * enumeration checkpoint. The path binds the observation to a local row,
 * seeds the authorization caches, nudges host mode for curated graphs and
 * merges the chain-public facts that `listContextGraphs` rows carry.
 */

import {
  SUBSCRIPTION_SOURCES,
  createOperationContext,
  type OperationContext,
} from '@origintrail-official/dkg-core';

import {
  CONTEXT_GRAPH_STORAGE_DISCOVERY_ID_BUDGET,
  CONTEXT_GRAPH_STORAGE_REFRESH_INTERVAL_MS,
  ContextGraphStorageDiscovery,
  createInMemoryContextGraphStorageDiscoveryStore,
  disputedFacts,
  mergeOnChainContextGraphFacts,
  onChainContextGraphFactsFromObservation,
  onChainContextGraphIdentityDiffers,
  storageSlotAdmission,
  sameOnChainContextGraphFacts,
  type ContextGraphStorageDiscoveryApplyResult,
  type ObservedOnChainContextGraphFacts,
  type OnChainContextGraphFacts,
  type OnChainContextGraphObservation,
} from './context-graph-storage-discovery.js';
import { refutesOnChainBinding, refutesOptedOutBinding } from './context-graph-claim-proof.js';
import { compareSavedAnchor, proveContextGraphReplacement } from './context-graph-replacement-proof.js';
import { resetObservedSubscription } from './context-graph-subscription-policy.js';
import { resetReplacedGraphProgress } from './vm-reconcile-cursor-reset.js';
import { DKGAgentBase } from './dkg-agent-base.js';
import type { ContextGraphSub } from './dkg-agent-types.js';
import type { DKGAgent } from './dkg-agent.js';

/** Where an on-chain observation came from. */
export type OnChainContextGraphObservationSource = 'event' | 'storage' | 'checkpoint';

interface ObservationOptions {
  source: OnChainContextGraphObservationSource;
  ctx?: OperationContext;
  signal?: AbortSignal;
}

export class ContextGraphChainObservationMethods extends DKGAgentBase {
  // Subscription storage can be restored before the discovery checkpoint.
  hasRefutedSubscription(this: DKGAgent, incoming: ObservedOnChainContextGraphFacts): boolean {
    if (incoming.nameHash == null) return false;
    const hash = incoming.nameHash;
    for (const [id, row] of this.subscribedContextGraphs) {
      if (refutesOnChainBinding(id, row, incoming.onChainId, hash, key => this.isWireIdKeyedSubscription(key))) return true;
    }
    return false;
  }

  /**
   * Whether a ContextGraphNameRegistry is bound in the Hub. The registry is
   * archived and neither mainnet registers it, so its `NameClaimed` scans find
   * nothing there; this says so once rather than scanning an absent contract
   * in silence. Adapters without the probe keep the legacy registry lanes.
   */
  async hasContextGraphNameRegistry(this: DKGAgent): Promise<boolean> {
    const probe = this.chain.hasContextGraphNameRegistry;
    if (typeof probe !== 'function') return true;
    const bound = await probe.call(this.chain);
    if (!bound && !this.contextGraphNameRegistryAbsenceLogged) {
      this.contextGraphNameRegistryAbsenceLogged = true;
      this.log.info(
        createOperationContext('system'),
        'ContextGraphNameRegistry is not registered in the Hub on this chain; its NameClaimed '
          + 'discovery scan and repair audit find nothing and are skipped. Historical Context '
          + 'Graph discovery enumerates ContextGraphStorage by id instead.',
      );
    }
    return bound;
  }

  /**
   * Discover Context Graphs that already exist on chain, not only those created
   * after this node started: enumerate ContextGraphStorage ids from a durable
   * cursor (see context-graph-storage-discovery.ts). Each entry takes the same
   * path as the live `ContextGraphCreated` tail, so a graph seen by both lanes
   * yields one row. Reads at most `idBudget` ids per call. Returns the number of
   * on-chain ids this call made known to the node.
   */
  async discoverContextGraphsFromStorage(
    this: DKGAgent,
    options: { idBudget?: number; signal?: AbortSignal } = {},
  ): Promise<number> {
    options.signal?.throwIfAborted();
    const discovery = this.getContextGraphStorageDiscovery();
    if (discovery === null) return 0;
    const result = await discovery.discover({
      idBudget: options.idBudget ?? CONTEXT_GRAPH_STORAGE_DISCOVERY_ID_BUDGET,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    this.logContextGraphStorageRestore(result.restored, 'before this discovery pass');
    if (result.read > 0) {
      this.log.info(
        createOperationContext('system'),
        `Context Graph storage discovery: read ${result.read} id(s) up to ${result.nextId - 1n}`
          + `${result.latestId === undefined ? '' : ` of ${result.latestId}`}; `
          + `${result.discovered} new; ${result.complete ? 'caught up' : 'continuing next pass'}`,
      );
    }
    return result.discovered;
  }

  /**
   * Re-read already enumerated ContextGraphStorage ids so the mutable facts
   * (active flag, owner, publish policy) stay current. A new generation starts
   * at most once per `minimumIntervalMs`; an unfinished one resumes on each
   * call. Returns the number of graphs whose facts changed.
   */
  async refreshContextGraphsFromStorage(
    this: DKGAgent,
    options: { idBudget?: number; minimumIntervalMs?: number; signal?: AbortSignal } = {},
  ): Promise<number> {
    options.signal?.throwIfAborted();
    const discovery = this.getContextGraphStorageDiscovery();
    if (discovery === null) return 0;
    const result = await discovery.refresh({
      idBudget: options.idBudget ?? CONTEXT_GRAPH_STORAGE_DISCOVERY_ID_BUDGET,
      minimumIntervalMs: options.minimumIntervalMs ?? CONTEXT_GRAPH_STORAGE_REFRESH_INTERVAL_MS,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    this.logContextGraphStorageRestore(result.restored, 'before this refresh pass');
    if (result.read > 0) {
      this.log.info(
        createOperationContext('system'),
        `Context Graph storage refresh: re-read ${result.read} id(s); ${result.changed} changed`
          + `${result.complete ? '; generation complete' : ''}`,
      );
    }
    return result.changed;
  }

  /**
   * Re-stage every graph the durable enumeration checkpoint recorded. Runs at
   * start before the chain poller, after durable subscriptions are restored so
   * a known cleartext row binds instead of a duplicate placeholder. Reads the
   * store only: no chain calls, and none of the authorization caches that a
   * fresh chain observation seeds. When it fails, the next discovery or
   * refresh pass restores the checkpoint before reading on. Returns the number
   * of graphs restored, 0 once they have been.
   */
  async hydrateContextGraphsFromStorageCheckpoint(this: DKGAgent): Promise<number> {
    const discovery = this.getContextGraphStorageDiscovery();
    if (discovery === null) return 0;
    const restored = await discovery.restore();
    this.logContextGraphStorageRestore(restored, `at start (next id ${await discovery.cursor()})`);
    return restored;
  }

  private logContextGraphStorageRestore(this: DKGAgent, restored: number, when: string): void {
    if (restored === 0) return;
    this.log.info(
      createOperationContext('init'),
      `Restored ${restored} on-chain context graph(s) from the storage discovery checkpoint ${when}`,
    );
  }

  /** The ContextGraphStorage enumeration, or null when the adapter cannot enumerate. */
  protected getContextGraphStorageDiscovery(this: DKGAgent): ContextGraphStorageDiscovery | null {
    if (this.contextGraphStorageDiscovery !== undefined) return this.contextGraphStorageDiscovery;
    const chain = this.chain;
    if (chain.chainId === 'none' || typeof chain.readContextGraphStorageRange !== 'function') {
      this.contextGraphStorageDiscovery = null;
      return null;
    }
    const ctx = createOperationContext('system');
    this.contextGraphStorageDiscovery = new ContextGraphStorageDiscovery({
      store: this.config.contextGraphStorageDiscoveryStore
        ?? createInMemoryContextGraphStorageDiscoveryStore(),
      readRange: (fromId, maxIds, signal) => chain.readContextGraphStorageRange!({
        fromId,
        maxIds,
        ...(signal ? { signal } : {}),
      }),
      apply: async (record, ...[origin, anchor]) => {
        const source = origin === 'checkpoint' ? 'checkpoint' : 'storage';
        const options = { source, ctx, signal: anchor?.signal } as const;
        if (origin === 'checkpoint' && record.forkFenced) this.contextGraphForks.set(record.contextGraphId, Symbol());
        const previous = this.onChainContextGraphFacts.get(record.contextGraphId);
        // A failover may show a competing identity at any height. Both
        // memory and disk matter after a failed checkpoint save.
        const incoming = onChainContextGraphFactsFromObservation(record);
        if (!anchor) return this.applyObservedGraphFacts(incoming, options, 'merge');
        const admission = !previous && this.hasRefutedSubscription(incoming)
          ? 'conflict' : storageSlotAdmission(previous, incoming, anchor);
        if (admission === 'merge') return this.applyObservedGraphFacts(incoming, options, 'merge');
        const unchanged = () => this.onChainContextGraphFacts.get(record.contextGraphId) === previous;
        const saved = anchor.saved;
        // A range-only RPC can withdraw a competing row. It cannot authorize
        // even a change in active status or advance the disputed checkpoint.
        const original = anchor.pending && saved && previous && sameOnChainContextGraphFacts(previous, incoming)
          && sameOnChainContextGraphFacts(onChainContextGraphFactsFromObservation(saved), incoming);
        const exactAnchor = saved && record.observedAtHash === saved.observedAtHash
          && record.observedAtBlock === saved.observedAtBlock;
        if (original && saved && !saved.forkFenced && !chain.readContextGraphBlockHash
          && !chain.readCanonicalContextGraphStorageEntry && !chain.isReceiptBlockFinalAndCanonical
          && (exactAnchor || record.observedAtBlock > saved.observedAtBlock)) {
          return { isNew: false, changed: false, checkpoint: 'retain' };
        }
        if (original && exactAnchor && saved?.observedAtHash
          && await chain.isReceiptBlockFinalAndCanonical?.({
            blockNumber: saved.observedAtBlock, blockHash: saved.observedAtHash,
          }, { signal: anchor.signal })) {
          anchor.signal?.throwIfAborted();
          if (unchanged()) return { isNew: false, changed: false, checkpoint: 'verified' };
        }
        if (anchor.pending && admission === 'verify' && !chain.readContextGraphBlockHash)
          return { isNew: false, changed: false, checkpoint: 'skip' };
        const continuity = admission === 'verify' && saved
          ? await compareSavedAnchor(chain, saved, record.observedAtBlock, anchor.blockHash, anchor.hashes, anchor.signal)
          : 'replaced';
        if (continuity === 'unknown' && chain.readContextGraphBlockHash)
          return { isNew: false, changed: false, checkpoint: 'retry' };
        if (continuity === 'unknown' || !unchanged()
          || (continuity === 'same' && saved && saved.observedAtBlock > record.observedAtBlock)) {
          return { isNew: false, changed: false, checkpoint: 'skip' };
        }
        if (continuity === 'replaced') await anchor.requireProof();
        // Ancestry authenticates the anchor, not the number-based range
        // reads. Keep the original unchanged or verify the full row by hash.
        if (continuity === 'same' && original && !saved?.forkFenced)
          return { isNew: false, changed: false, checkpoint: 'retain' };
        if (continuity === 'replaced' || saved?.forkFenced || anchor.pending) {
          const checkpoint = await proveContextGraphReplacement(chain, record, anchor.blockHash, anchor.signal);
          anchor.signal?.throwIfAborted();
          if (checkpoint !== 'replace') return { isNew: false, changed: false,
            checkpoint: continuity === 'replaced' ? checkpoint : 'skip' };
        }
        if (continuity === 'same') {
          if (!unchanged()) return { isNew: false, changed: false, checkpoint: 'skip' };
          return { ...this.applyObservedGraphFacts(incoming, options, 'merge'), checkpoint: 'verified' };
        }
        if (!unchanged()) return { isNew: false, changed: false, checkpoint: 'defer' };
        return await resetReplacedGraphProgress({
          agent: this, config: this.config, rows: this.subscribedContextGraphs, deploymentId: this.chain.deploymentId,
          incoming, previous, current: () => !anchor.signal?.aborted && unchanged(),
          install: resets => this.applyObservedGraphFacts(incoming, options, resets),
        }) ?? { isNew: false, changed: false, checkpoint: 'defer' };
      },
      log: (message) => this.log.warn(ctx, message),
    });
    return this.contextGraphStorageDiscovery;
  }

  /**
   * The one path every on-chain Context Graph observation takes: the live
   * `ContextGraphCreated` tail (`source: 'event'`), ContextGraphStorage
   * enumeration (`'storage'`) and boot hydration of the enumeration checkpoint
   * (`'checkpoint'`). Applying an observation twice is a no-op, so the lanes
   * can overlap freely. Only fresh observations seed the authorization caches
   * or nudge host mode; a checkpoint may be days old.
   */
  applyOnChainContextGraphObservation(
    this: DKGAgent,
    observation: OnChainContextGraphObservation,
    options: ObservationOptions,
  ): ContextGraphStorageDiscoveryApplyResult {
    return this.applyObservedGraphFacts(onChainContextGraphFactsFromObservation(observation), options, 'merge');
  }

  private applyObservedGraphFacts(
    this: DKGAgent,
    incoming: ObservedOnChainContextGraphFacts,
    options: ObservationOptions,
    decision: 'merge' | ReadonlyMap<string, ContextGraphSub>,
  ): ContextGraphStorageDiscoveryApplyResult {
    options.signal?.throwIfAborted();
    const ctx = options.ctx ?? createOperationContext('system');
    const previous = this.onChainContextGraphFacts.get(incoming.onChainId);
    const replacedFork = decision !== 'merge';
    // A buffered creation event from a retired fork can have a higher
    // height than its canonical replacement. Only storage can supersede it.
    if (options.source === 'event' && this.contextGraphForks.has(incoming.onChainId)) {
      // Creation logs can omit the timestamp and share the replacement's
      // name and access policy. They cannot authenticate a fork transition.
      return { isNew: false, changed: false };
    }
    const refuted = (id: string, row: ContextGraphSub) => incoming.nameHash === null
      ? refutesOptedOutBinding(row, incoming.onChainId, previous?.nameHash)
      : incoming.nameHash !== undefined && refutesOnChainBinding(id, row, incoming.onChainId,
        incoming.nameHash, key => this.isWireIdKeyedSubscription(key));
    if (options.source === 'event' && ((previous && onChainContextGraphIdentityDiffers(previous, incoming))
      || [...this.subscribedContextGraphs].some(([id, row]) => refuted(id, row)))) {
      // A live log is only a hint. A conflicting saved identity must go
      // through the same serialized, hash-pinned reset as a storage scan.
      this.chainPoller?.retireInitialContextGraph(incoming.onChainId, false);
      if (!this.workLifetime.closed && this.getContextGraphStorageDiscovery()) {
        // Share a physical read with SDK lookups. Only the wait is bounded
        // here. The agent lifetime owns cancellation and drain of the read.
        void this.readContextGraphStorageIdOnDemand(incoming.onChainId, { wait: 'background' });
      }
      return { isNew: false, changed: false };
    }
    if (!this.admitOnChainContextGraphIdentity(previous, incoming, ctx, replacedFork)) {
      return { isNew: false, changed: false };
    }
    if (replacedFork) {
      this.contextGraphForks.set(incoming.onChainId, Symbol());
      this.chainPoller?.retireInitialContextGraph(incoming.onChainId, false);
      // Install the exact saved reset even when identical creation fields
      // on a competing block would make a normal observation a no-op.
      for (const [id, reset] of decision) {
        // Admission may just have retired the old hash-only placeholder.
        if (this.subscribedContextGraphs.has(id)) this.setContextGraphSubscription(id, reset, { persist: false });
      }
    } else if (previous && onChainContextGraphIdentityDiffers(previous, incoming)) {
      this.chainPoller?.retireInitialContextGraph(incoming.onChainId, options.source === 'event');
      // Even an unchanged numeric id and commitment can name a new
      // creation. Retire old cursor objects and persist the reset through
      // the canonical setter so in-flight work cannot advance the new row.
      for (const [id, row] of this.subscribedContextGraphs) {
        if (row.onChainId !== incoming.onChainId) continue;
        // Unbinding below also resets progress. Issue just one queued
        // write for a refuted row so the two changes cannot diverge.
        if (refuted(id, row)) continue;
        resetObservedSubscription(this, this.config.contextGraphSubscriptionStore, id, row, false,
          error => this.log.warn(ctx, 'Failed to reset dormant subscription ' + id + ': ' + String(error)));
      }
    }
    // The chain now says what this id commits: drop any binding it refutes
    // (ontology claims bound unchecked by older versions, persisted by Cores),
    // before it can make the id look known or answer a reverse lookup, and
    // repair a subscription keyed by this hash that never recorded it.
    // An opt-out supersedes a known name. By itself it cannot refute a
    // legacy ontology claim that never carried a commitment.
    if (!replacedFork && incoming.nameHash === null) {
      for (const [localId, row] of this.subscribedContextGraphs) {
        if (refutesOptedOutBinding(row, incoming.onChainId, previous?.nameHash)) {
          this.unbindSubscriptionOnChainId(localId, 'chain');
        }
      }
    } else if (incoming.nameHash != null) {
      const cleared = replacedFork ? [] : this.clearRefutedOnChainContextGraphBindings(incoming.onChainId, incoming.nameHash);
      if (cleared.length > 0) {
        this.log.info(
          ctx,
          `Cleared on-chain id ${incoming.onChainId} from ${cleared.length} Context Graph(s) whose id it does not commit: `
            + cleared.map((id) => JSON.stringify(id.slice(0, 64))).join(', '),
        );
      }
      this.repairContextGraphNameHashSubscription(incoming.onChainId, incoming.nameHash);
    }
    const knownBefore = this.isOnChainContextGraphKnown(incoming.onChainId, previous);
    const localId = this.bindOnChainContextGraphObservation(incoming, options.source, knownBefore, ctx);
    this.seenOnChainIds.add(incoming.onChainId);
    if (options.source !== 'checkpoint') {
      this.seedOnChainContextGraphPolicyCaches(incoming);
      // Nudged once per graph: by the live event, or by the enumeration pass
      // that first finds it.
      if (options.source === 'event' || !knownBefore) {
        this.nudgeOnChainContextGraphHostMode(incoming, localId, ctx, options.signal);
      }
    }
    const changed = this.recordOnChainContextGraphFacts(replacedFork ? undefined : previous, incoming);
    if (options.source === 'event') this.chainPoller?.recordAdmittedContextGraph(incoming, options.signal);
    return { isNew: !knownBefore, changed, checkpoint: replacedFork ? 'replace' : 'merge' };
  }

  /**
   * False when a write-once field disagrees with what the node already holds
   * and the incoming observation is the older one. The id then names a
   * different graph (a reorg replaced the slot), and only the newer
   * observation may stage anything; when the incoming one is newer, the stale
   * identity's untouched placeholder is retired first.
   */
  private admitOnChainContextGraphIdentity(
    this: DKGAgent,
    previous: OnChainContextGraphFacts | undefined,
    incoming: ObservedOnChainContextGraphFacts,
    ctx: OperationContext,
    confirmed = false,
  ): boolean {
    if (previous === undefined || !onChainContextGraphIdentityDiffers(previous, incoming)) return true;
    if (!confirmed && previous.observedAtBlock > incoming.observedAtBlock) return false;
    this.retireStaleOnChainContextGraphPlaceholder(previous, ctx);
    return true;
  }

  /** Whether the node knew this on-chain id before the current observation. */
  private isOnChainContextGraphKnown(
    this: DKGAgent,
    onChainId: string,
    previous: OnChainContextGraphFacts | undefined,
  ): boolean {
    return previous !== undefined
      || this.seenOnChainIds.has(onChainId)
      || [...this.subscribedContextGraphs.values()].some((s) => s.onChainId === onChainId);
  }

  /**
   * Bind the observation to its local row and return that row's id, or null
   * when the graph opted out of the name hash or the binding is ambiguous.
   *
   * The observation can arrive before or after the explicit local
   * subscription. Bind an already-indexed cleartext row immediately;
   * otherwise retain a process-local wire-only placeholder that the canonical
   * setter will promote when create/join/subscribe supplies the matching
   * cleartext id. This applies to public graphs too: they do not enter the
   * curated host-mode nudge, and a cold Edge must not lose its only
   * authoritative chain-id/policy binding while waiting for an ontology
   * announcement it may have missed.
   */
  private bindOnChainContextGraphObservation(
    this: DKGAgent,
    incoming: ObservedOnChainContextGraphFacts,
    source: OnChainContextGraphObservationSource,
    knownBefore: boolean,
    ctx: OperationContext,
  ): string | null {
    const { onChainId, nameHash } = incoming;
    let localId: string | null = null;
    if (nameHash != null) {
      // The live event keeps the canonical setter call it always made (a write
      // site for the row's onChainHash). Enumeration and hydration skip it when
      // the row is already bound, so passes do not re-persist every row.
      localId = (source === 'event'
        ? null
        : this.onChainContextGraphBoundLocalId(nameHash, onChainId))
        ?? this.stageOnChainContextGraphBindingFromNameHash(nameHash, onChainId);
      if (localId === null) {
        this.log.warn(
          ctx,
          `Skipped ambiguous Context Graph name-hash binding ${nameHash.slice(0, 18)}…`,
        );
      }
    }
    if (!knownBefore && localId === null && source === 'event') {
      this.log.info(ctx, `Noted on-chain context graph ${onChainId.slice(0, 16)}… — will subscribe once cleartext name is resolved`);
    }
    return localId;
  }

  /**
   * Seed the on-chain policy caches from a fresh observation.
   *
   * OT-RFC-38 / LU-5: the access-policy cache lets the StorageACK
   * encrypted-payload guard answer `isCgCurated` from local state without an
   * extra RPC. Keyed by the on-chain numeric id, which is also what a publish
   * intent carries. Issue #872: the same eager cache for `publishPolicy` lets
   * daemon routes recognise a public + open CG from local state; the TTL stamp
   * keeps a later on-chain policy change from being trusted forever.
   */
  private seedOnChainContextGraphPolicyCaches(
    this: DKGAgent,
    incoming: ObservedOnChainContextGraphFacts,
  ): void {
    const { onChainId, accessPolicy, publishPolicy } = incoming;
    if (accessPolicy === 0 || accessPolicy === 1) {
      this.onChainAccessPolicyCache.set(onChainId, accessPolicy);
    }
    if (publishPolicy === 0 || publishPolicy === 1) {
      this.onChainPublishPolicyCache.set(onChainId, publishPolicy);
      this.onChainPublishPolicyCacheUpdatedAt.set(onChainId, Date.now());
    }
  }

  /**
   * OT-RFC-38 / LU-6 Phase B — host-mode auto-subscribe for sharding-table
   * cores. The committed wire id (`nameHash`) lets a core derive the SWM
   * gossip topic and host ciphertext for a curated graph without its
   * cleartext name. The reconciler owns the core-role, swmHostMode and
   * sharding-table checks and is robust to graphs it cannot act on; a missed
   * nudge heals on its periodic sweep.
   */
  private nudgeOnChainContextGraphHostMode(
    this: DKGAgent,
    incoming: ObservedOnChainContextGraphFacts,
    localId: string | null,
    ctx: OperationContext,
    signal: AbortSignal | undefined,
  ): void {
    if (
      incoming.nameHash == null
      || incoming.accessPolicy !== 1
      || localId === null
      || incoming.active === false
    ) {
      return;
    }
    signal?.throwIfAborted();
    const hashLower = this.contextGraphWireId(incoming.nameHash);
    void this.reconcileSwmHostModeSubscription(
      localId,
      SUBSCRIPTION_SOURCES.CHAIN_EVENT,
    ).catch((err) => {
      this.log.warn(
        ctx,
        `Phase B chain-event auto-subscribe for ${hashLower.slice(0, 18)}… failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  /** Merge the observation into the listed facts; true when they changed. */
  private recordOnChainContextGraphFacts(
    this: DKGAgent,
    previous: OnChainContextGraphFacts | undefined,
    incoming: ObservedOnChainContextGraphFacts,
  ): boolean {
    const merged = mergeOnChainContextGraphFacts(previous, incoming);
    if (previous && merged.active === null && !onChainContextGraphIdentityDiffers(previous, merged)) {
      const dispute = disputedFacts.get(previous);
      if (dispute) disputedFacts.set(merged, dispute);
    }
    // An unchanged refresh still fences older conflicting observations.
    // Keep its block without invalidating a list whose visible facts are unchanged.
    if (sameOnChainContextGraphFacts(previous, merged)) {
      if (previous && merged.observedAtBlock > previous.observedAtBlock) {
        this.onChainContextGraphFacts.set(incoming.onChainId, merged);
      }
      return false;
    }
    this.onChainContextGraphFacts.set(incoming.onChainId, merged);
    this.invalidateListContextGraphsCache();
    return true;
  }

  /**
   * The local row already bound to exactly this name hash and on-chain id. A
   * row bound to the id without recording the hash (by an older path, or by
   * the route admitting a subscribe) still goes through the setter, or the
   * hash never resolves to it and `dkg subscribe <hash>` mints a second row.
   */
  private onChainContextGraphBoundLocalId(
    this: DKGAgent,
    nameHash: string,
    onChainId: string,
  ): string | null {
    const row = this.nameHashIndexedContextGraphRow(this.contextGraphWireId(nameHash));
    return row?.subscription.onChainId === onChainId ? row.contextGraphId : null;
  }

  /**
   * Drop the hash-only placeholder of an identity the chain no longer reports
   * for this id. Only an untouched placeholder qualifies: never a cleartext
   * row, a subscription, or a Core-hosted graph.
   */
  private retireStaleOnChainContextGraphPlaceholder(
    this: DKGAgent,
    stale: OnChainContextGraphFacts,
    ctx: OperationContext,
  ): void {
    if (stale.nameHash == null) return;
    const wireId = this.contextGraphWireId(stale.nameHash);
    const sub = this.subscribedContextGraphs.get(wireId);
    if (
      sub === undefined
      || sub.onChainId !== stale.onChainId
      || sub.subscribed === true
      || sub.coreHosted === true
      || sub.onChainHash === undefined
      || this.contextGraphWireId(sub.onChainHash) !== wireId
      || this.wireIdToLocalCgId.get(wireId) !== wireId
    ) {
      return;
    }
    this.deleteContextGraphSubscription(wireId);
    this.wireIdToLocalCgId.delete(wireId);
    this.log.warn(
      ctx,
      `On-chain Context Graph ${stale.onChainId} now commits a different name hash; `
        + `retired the stale hash-only row ${wireId.slice(0, 18)}…`,
    );
  }
}
