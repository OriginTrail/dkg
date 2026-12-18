// SPDX-License-Identifier: Apache-2.0

/**
 * Resolution of a Context Graph's on-chain numeric id (`32`, `#32`) to the row
 * this node keeps for that graph. See context-graph-on-chain-reference.ts for
 * why the number itself must never become a subscription key.
 *
 * The facts come from ContextGraphStorage: historical discovery's staged rows
 * (and its checkpoint), or, for a graph discovery has not reached yet, one
 * bounded on-demand read applied through the same observation path. The
 * result is the adopted cleartext row or the hash-keyed row, which the
 * name-hash subscription path then resolves and verifies.
 */

import type { ContextGraphStorageRange } from '@origintrail-official/dkg-chain';
import { createOperationContext } from '@origintrail-official/dkg-core';

import { isBoundedOperationTimeoutError, runBoundedOperation } from './bounded-operation.js';
import { chainAuthorityReadBudgetsOf } from './chain-authority-read-budgets.js';
import {
  contextGraphNameCommitmentOf,
  normalizeContextGraphNameHash,
} from './context-graph-name-candidate.js';
import {
  parseContextGraphOnChainIdReference,
  type ContextGraphIdAsGiven,
  type ContextGraphOnChainIdLookup,
  type ContextGraphOnChainIdReference,
  type ContextGraphOnChainIdResolution,
  type ResolveContextGraphOnChainIdOptions,
  type RetiredNumericContextGraphSubscription,
} from './context-graph-on-chain-reference.js';
import { detachedAnchors, disputedFacts, contextGraphStorageObservation, onChainContextGraphFactsFromObservation, storageSlotAdmission } from './context-graph-storage-discovery.js';
import { resolveRetainedContextGraphNumericBinding } from './context-graph-name-binding-target.js';
import { DKGAgentBase } from './dkg-agent-base.js';
import type { DKGAgent } from './dkg-agent.js';
import type { ContextGraphSub } from './dkg-agent-types.js';

const AS_GIVEN: ContextGraphIdAsGiven = Object.freeze({ kind: 'as-given' });

type OnDemandStorageRead =
  | { readonly kind: 'entry' }
  | { readonly kind: 'absent'; readonly latestId: string }
  | { readonly kind: 'unavailable'; readonly detail: string; readonly identityConflict?: true }
  | { readonly kind: 'unsupported' };

/** In-flight ContextGraphStorage reads per agent, one per on-chain id. */
const onChainIdReadFlights = new WeakMap<object, Map<string, Promise<OnDemandStorageRead>>>();

function onChainIdReadFlightsOf(agent: object): Map<string, Promise<OnDemandStorageRead>> {
  let flights = onChainIdReadFlights.get(agent);
  if (flights === undefined) {
    flights = new Map();
    onChainIdReadFlights.set(agent, flights);
  }
  return flights;
}

/**
 * The chain proves the graph at on-chain id N is not named "N": slot N
 * commits a name hash, and it is not keccak256 of the digits.
 */
function slotCommitsAnotherName(onChainId: string, nameHash: string | null): nameHash is string {
  return nameHash !== null && contextGraphNameCommitmentOf(onChainId) !== nameHash;
}

export class ContextGraphOnChainIdMethods extends DKGAgentBase {
  /**
   * What an id names among the rows this node already keeps. Local state
   * only: no chain read, no staging, no retirement, so unsubscribe and status
   * lookups can use it freely. Owns the parse, like the resolver below.
   */
  lookupContextGraphOnChainIdReference(this: DKGAgent, reference: unknown): ContextGraphOnChainIdLookup {
    const parsed = parseContextGraphOnChainIdReference(reference);
    if (parsed === null) return AS_GIVEN;
    const { onChainId } = parsed;
    // A bare number is only a name on a node without a chain, and a
    // subscription keyed by it wins. `#` never keys a row.
    if (!parsed.explicit && (this.chain.chainId === 'none' || this.subscribedContextGraphs.has(onChainId))) {
      return AS_GIVEN;
    }
    const held = this.heldContextGraphForOnChainId(onChainId);
    return held === null ? { kind: 'not-held', onChainId } : { kind: 'held', onChainId, ...held };
  }

  /**
   * The row this node keeps for on-chain Context Graph `onChainId`: the row
   * admitted wire owner or unique retained row bound to both the slot and its
   * committed name hash, either an explicit hash-keyed row or verified
   * cleartext. Chain facts name the hash. Without them (a restart
   * before discovery reached the id; an on-demand read is never
   * checkpointed), each row bound to the id vouches with its own durable
   * commitment instead.
   */
  heldContextGraphForOnChainId(
    this: DKGAgent,
    onChainId: string,
  ): { contextGraphId: string; nameHash: string } | null {
    const nameHash = this.onChainContextGraphFacts.get(onChainId)?.nameHash;
    // Observation unbinds refuted names. A legacy, locally held subscription
    // can still serve status/unsubscribe without enabling a fresh chain bind.
    const committed = normalizeContextGraphNameHash(nameHash);
    return resolveRetainedContextGraphNumericBinding(
      this.subscribedContextGraphs, this.wireIdToLocalCgId, onChainId, committed ?? undefined,
    );
  }

  heldContextGraphForNameHash(
    this: DKGAgent,
    onChainId: string,
    nameHash: string,
  ): { contextGraphId: string; nameHash: string } | null {
    return resolveRetainedContextGraphNumericBinding(
      this.subscribedContextGraphs, this.wireIdToLocalCgId, onChainId, nameHash,
    );
  }

  /**
   * Resolve the id of a subscription request. An on-chain id (`32`, `#32`)
   * resolves to the row this node keeps for its graph; anything else is used
   * as given. Owns the parse, and never throws: a failure while resolving an
   * on-chain id is reported as `unavailable`.
   *
   * A bare number that keys an existing subscription is used as given
   * (direct keys win), unless the chain proves that subscription is a numeric
   * alias: bound to slot N while slot N commits a name hash other than
   * keccak256("N"). Such a row, left by the subscribe path before this fix,
   * can only ever sync nothing; it is retired here and reported, so callers
   * can carry its member intent over to the resolved row.
   *
   * Beyond staging the graph's row the way discovery does and retiring a
   * proven numeric alias, this creates no subscription.
   */
  async resolveContextGraphOnChainIdReference(
    this: DKGAgent,
    reference: unknown,
    options: ResolveContextGraphOnChainIdOptions = {},
  ): Promise<ContextGraphOnChainIdResolution> {
    const parsed = parseContextGraphOnChainIdReference(reference);
    if (parsed === null) return AS_GIVEN;
    try {
      return await this.resolveContextGraphOnChainId(parsed, options);
    } catch (error) {
      return {
        kind: 'unavailable',
        onChainId: parsed.onChainId,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async resolveContextGraphOnChainId(
    this: DKGAgent,
    parsed: ContextGraphOnChainIdReference,
    options: ResolveContextGraphOnChainIdOptions,
  ): Promise<ContextGraphOnChainIdResolution> {
    const { onChainId } = parsed;
    // Without a chain there are no on-chain ids: a bare number is just a name.
    if (this.chain.chainId === 'none') return parsed.explicit ? { kind: 'unsupported', onChainId } : AS_GIVEN;
    // `#` is not a Context Graph id character: only a bare number can key a row.
    const literalRow = () => (parsed.explicit ? undefined : this.subscribedContextGraphs.get(onChainId));
    // Only a binding to this slot could be a numeric alias. A dispute
    // cannot override an independent, literal subscription key.
    const direct = literalRow();
    if (direct && direct.onChainId !== onChainId) return AS_GIVEN;

    // A startup outage can hide a saved dispute even for a cached numeric alias.
    const discovery = this.getContextGraphStorageDiscovery();
    if (discovery && !discovery.checkpointLoaded) {
      const budgets = chainAuthorityReadBudgetsOf(this);
      try {
        await runBoundedOperation(() => discovery.slotForkId(onChainId), {
          signal: options.signal, label: 'Numeric graph checkpoint',
          timeoutMs: options.wait === 'background' ? budgets.coldResolutionTimeoutMs : budgets.requestTimeoutMs,
        });
      } catch (error) {
        return { kind: 'unavailable', onChainId, detail: error instanceof Error ? error.message : String(error) };
      }
      const current = literalRow();
      if (current && current.onChainId !== onChainId) return AS_GIVEN;
    }

    // Discovery's facts answer offline. The live `ContextGraphCreated` event
    // alone does not say whether the graph is still active, so read then too.
    const known = this.onChainContextGraphFacts.get(onChainId);
    if (known === undefined || known.active === null || this.contextGraphStorageDiscovery?.hasPendingReplacement(onChainId)) {
      const read = await this.readContextGraphStorageIdOnDemand(onChainId, options);
      if (read.kind === 'unavailable' && read.identityConflict) {
        return { kind: 'unavailable', onChainId, detail: read.detail };
      }
      if (read.kind !== 'entry' && known === undefined) {
        // What the chain could not say, it cannot overrule.
        if (literalRow() !== undefined) return AS_GIVEN;
        if (read.kind === 'absent') return { kind: 'not-found', onChainId, latestId: read.latestId };
        if (read.kind === 'unsupported') return { kind: 'unsupported', onChainId };
        return { kind: 'unavailable', onChainId, detail: read.detail };
      }
    }
    if (this.contextGraphStorageDiscovery?.hasPendingReplacement(onChainId)) {
      return { kind: 'unavailable', onChainId, detail: 'Context Graph replacement is pending' };
    }
    const facts = this.onChainContextGraphFacts.get(onChainId);
    // A matching storage read or a proven replacement installs fresh facts.
    // A timeout or a stale reply cannot revive the disputed event in place.
    const dispute = facts && disputedFacts.get(facts);
    if (dispute) return { kind: 'unavailable', onChainId, detail: dispute };
    const nameHash = normalizeContextGraphNameHash(facts?.nameHash);
    const literal = literalRow();
    if (literal !== undefined && !this.isNumericContextGraphAlias(onChainId, literal, nameHash)) return AS_GIVEN;
    const retired = this.retireNumericContextGraphAlias(onChainId, nameHash);

    if (nameHash === null) return { kind: 'no-name-hash', onChainId };
    if (facts?.active === false) return { kind: 'inactive', onChainId };
    let local = this.heldContextGraphForNameHash(onChainId, nameHash);
    if (local === null && !this.wireIdToLocalCgId.has(nameHash)) {
      // The staged row is gone (retired or pruned since): stage it again, the
      // same way discovery does.
      this.stageOnChainContextGraphBindingFromNameHash(nameHash, onChainId);
      local = this.heldContextGraphForNameHash(onChainId, nameHash);
    }
    if (local === null) {
      // Another on-chain id commits the same name hash and holds the row.
      return {
        kind: 'unavailable',
        onChainId,
        detail: `its name hash ${nameHash.slice(0, 18)}… is bound to another on-chain id on this node`,
      };
    }
    // A private graph resolves like any other; whether it may be subscribed
    // by its on-chain id is refusesPrivateContextGraphByOnChainId's decision.
    return {
      kind: 'resolved',
      onChainId,
      nameHash,
      contextGraphId: local.contextGraphId,
      private: facts?.accessPolicy === 1,
      ...(retired === null ? {} : { retiredNumericSubscription: retired }),
    };
  }

  /**
   * A subscription keyed by the bare number `onChainId` and bound to that
   * same on-chain id, whose slot commits a name hash that is not keccak256 of
   * the number. The chain proves the graph it is bound to is not called "N",
   * so every read under "N" misses. A Core-hosted row is left alone.
   */
  isNumericContextGraphAlias(
    this: DKGAgent,
    onChainId: string,
    subscription: ContextGraphSub,
    nameHash: string | null,
  ): boolean {
    return slotCommitsAnotherName(onChainId, nameHash)
      && subscription.onChainId === onChainId
      && subscription.coreHosted !== true
      && normalizeContextGraphNameHash(subscription.onChainHash) !== nameHash;
  }

  /**
   * Drop a proven numeric alias: its gossip topics, sync scope, durable row
   * and reverse-index entry. Also drops the bare number from the sync scope,
   * where `--save` (config.contextGraphs) may have put it without a row.
   * Returns the member intent the alias carried, or null when no row was
   * retired.
   */
  retireNumericContextGraphAlias(
    this: DKGAgent,
    onChainId: string,
    nameHash: string | null,
  ): RetiredNumericContextGraphSubscription | null {
    if (!slotCommitsAnotherName(onChainId, nameHash)) return null;
    const subscription = this.subscribedContextGraphs.get(onChainId);
    if (subscription !== undefined && !this.isNumericContextGraphAlias(onChainId, subscription, nameHash)) {
      return null;
    }
    const scope = this.config.syncContextGraphs ?? [];
    if (scope.includes(onChainId)) {
      this.config.syncContextGraphs = scope.filter((contextGraphId) => contextGraphId !== onChainId);
    }
    if (subscription === undefined) return null;
    this.unsubscribeFromContextGraph(onChainId, { persist: true });
    this.deleteContextGraphSubscription(onChainId);
    const wireId = this.contextGraphNameCommitment(onChainId);
    if (this.wireIdToLocalCgId.get(wireId) === onChainId) this.wireIdToLocalCgId.delete(wireId);
    this.log.info(
      createOperationContext('system'),
      `Retired subscription "${onChainId}": on-chain Context Graph #${onChainId} commits name hash `
      + `${nameHash.slice(0, 18)}…, not the name "${onChainId}", so that subscription could never sync`,
    );
    return {
      contextGraphId: onChainId,
      subscribed: subscription.subscribed === true,
      syncMode: subscription.syncMode ?? 'always-on',
    };
  }

  /**
   * Wait for one ContextGraphStorage id to be read, for as long as the caller
   * may wait: `requestTimeoutMs` by default, the cold-resolution budget for
   * `wait: 'background'`, and never past the caller's signal. The read itself
   * runs detached (see readContextGraphStorageIdDetached), one per id at a
   * time, so a caller that stops waiting leaves it to finish and record the
   * graph for the next call.
   */
  async readContextGraphStorageIdOnDemand(
    this: DKGAgent,
    onChainId: string,
    options: ResolveContextGraphOnChainIdOptions = {},
  ): Promise<OnDemandStorageRead> {
    if (typeof this.chain.readContextGraphStorageRange !== 'function') return { kind: 'unsupported' };
    const flights = onChainIdReadFlightsOf(this);
    let flight = flights.get(onChainId);
    if (flight === undefined) {
      const lifetime = this.workLifetime;
      if (lifetime.closed) return { kind: 'unavailable', detail: 'Agent stopped' };
      const started: Promise<OnDemandStorageRead> = lifetime.track(this.readContextGraphStorageIdDetached(onChainId, lifetime.signal))
        .finally(() => {
          if (flights.get(onChainId) === started) flights.delete(onChainId);
        });
      flights.set(onChainId, started);
      flight = started;
    }
    const budgets = chainAuthorityReadBudgetsOf(this);
    const waitMs = options.wait === 'background' ? budgets.coldResolutionTimeoutMs : budgets.requestTimeoutMs;
    const pending = flight;
    try {
      return await runBoundedOperation(() => pending, {
        label: `ContextGraphStorage read of #${onChainId}`,
        timeoutMs: waitMs,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      return {
        kind: 'unavailable',
        detail: isBoundedOperationTimeoutError(error)
          ? `no answer within ${waitMs} ms; the read continues, so a retry may find it`
          : error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Read one ContextGraphStorage id with historical discovery's primitive and
   * apply it through the same observation path, so the graph gets exactly the
   * row and facts a discovery pass would give it. Bounded by the
   * cold-resolution budget, like the detached finalized-authority flight
   * whose waiters are bounded separately. Never rejects.
   */
  async readContextGraphStorageIdDetached(this: DKGAgent, onChainId: string, lifetime?: AbortSignal): Promise<OnDemandStorageRead> {
    const read = this.chain.readContextGraphStorageRange!;
    if (lifetime?.aborted) return { kind: 'unavailable', detail: 'Agent stopped' };
    try {
      const track = <T>(run: Promise<T>) => lifetime ? this.workLifetime.track(run) : run;
      const discovery = this.getContextGraphStorageDiscovery();
      if (discovery && !discovery.checkpointLoaded) {
        await runBoundedOperation(() => track(discovery.slotForkId(onChainId)), {
          signal: lifetime, label: 'Detached graph checkpoint',
          timeoutMs: chainAuthorityReadBudgetsOf(this).coldResolutionTimeoutMs,
        });
        lifetime?.throwIfAborted();
      }
      const previous = this.onChainContextGraphFacts.get(onChainId);
      const fork = this.contextGraphForks.get(onChainId);
      const range: ContextGraphStorageRange = await runBoundedOperation(
        (readSignal) => track(read.call(this.chain, { fromId: BigInt(onChainId), maxIds: 1, signal: readSignal })),
        { signal: lifetime,
          label: `readContextGraphStorageRange(#${onChainId})`,
          timeoutMs: chainAuthorityReadBudgetsOf(this).coldResolutionTimeoutMs,
        },
      );
      lifetime?.throwIfAborted();
      // Discovery may have proved a shorter canonical fork while this
      // request was in flight. Its old height is no longer authoritative.
      const current = this.onChainContextGraphFacts.get(onChainId);
      const entry = range.entries.find((candidate) => candidate.contextGraphId === onChainId);
      const observation = entry && contextGraphStorageObservation(entry, range.anchorBlockNumber);
      // A proven fork invalidates every older flight, including one
      // that agrees on the name but saw a different active status.
      if (fork !== this.contextGraphForks.get(onChainId)
        || (current !== previous && (!current || !observation))) {
        return current?.active != null ? { kind: 'entry' }
          : { kind: 'unavailable', detail: 'Context Graph changed while reading storage' };
      }
      const admission = observation && storageSlotAdmission(current, onChainContextGraphFactsFromObservation(observation),
        discovery?.slotEvidence(onChainId, range.anchorBlockHash) ?? { blockHash: range.anchorBlockHash });
      if ((admission && admission !== 'merge')
        || (!current && observation && this.hasRefutedSubscription(onChainContextGraphFactsFromObservation(observation)))) {
        if (current !== previous && current?.observedAtBlock === range.anchorBlockNumber) {
          const detail = 'Conflicting Context Graph identities at the same block';
          if (current.active === null) disputedFacts.set(current, detail);
          return { kind: 'unavailable', identityConflict: true, detail };
        }
        if (current !== previous && current && current.observedAtBlock > range.anchorBlockNumber) return current.active != null
          ? { kind: 'entry' } : { kind: 'unavailable', detail: 'Newer Context Graph status is not known' };
        // Standalone SDK callers may never run the periodic scanner.
        // Queue this slot behind any in-flight pass and use its proof path.
        const detail = 'Context Graph identity needs canonical refresh';
        if (current?.active === null) disputedFacts.set(current, detail);
        if (discovery && await runBoundedOperation(
          signal => track(discovery.reconcileSlot(range, onChainId,
            () => this.onChainContextGraphFacts.get(onChainId) === current, signal)),
          { signal: lifetime, label: 'Context Graph replacement', timeoutMs: chainAuthorityReadBudgetsOf(this).coldResolutionTimeoutMs },
        )) return { kind: 'entry' };
        return { kind: 'unavailable', identityConflict: true, detail };
      }
      if (!observation) {
        // Ids are sequential and never burned: above the latest id the graph
        // does not exist; at or below it the serving backend is behind.
        return range.latestId < BigInt(onChainId)
          ? { kind: 'absent', latestId: range.latestId.toString(10) }
          : { kind: 'unavailable', detail: `id ${onChainId} is not readable yet at block ${range.anchorBlockNumber}` };
      }
      this.applyOnChainContextGraphObservation(observation, { source: 'storage' });
      const installed = this.onChainContextGraphFacts.get(onChainId);
      if (entry && installed && installed.observedAtBlock === range.anchorBlockNumber
        && /^0x[0-9a-f]{64}$/i.test(range.anchorBlockHash)) {
        detachedAnchors.set(installed, Object.freeze({ ...entry, observedAtBlock: range.anchorBlockNumber,
          observedAtHash: range.anchorBlockHash.toLowerCase() }));
      }
      return { kind: 'entry' };
    } catch (error) {
      return { kind: 'unavailable', detail: error instanceof Error ? error.message : String(error) };
    }
  }
}
