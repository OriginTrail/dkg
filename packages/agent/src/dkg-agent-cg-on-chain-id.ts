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
import { createOperationContext, deriveCuratorDidFromCgId } from '@origintrail-official/dkg-core';

import { countedRegistrationFacts } from './peer-stated-registration.js';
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
import {
  PRIVATE_GRAPH_PUBLIC_REGISTRATION, PUBLIC_REGISTRATION_OWNER_UNKNOWN, agentsConfirmedByMetadata, isOwnersPrivateRegistration,
  ownRecordsSayPrivate, ownersOfOpenRegistration, readOpenPrivateRegistrations,
  type OpenRegistration,
} from './context-graph-own-registration.js';
import { agentsMissingFrom, registeredByOneOf } from './context-graph-registered-name.js';
import { contextGraphStorageObservation, type OnChainContextGraphFacts } from './context-graph-storage-discovery.js';
import { resolveRetainedContextGraphNumericBinding } from './context-graph-name-binding-target.js';
import { DKGAgentBase } from './dkg-agent-base.js';
import { CONTEXT_GRAPH_NAME_HASH_RESOLUTION_TIMEOUT_MS, META_REFRESH_COOLDOWN_MS } from './dkg-agent-constants.js';
import type { DKGAgent } from './dkg-agent.js';
import type { ContextGraphRegistrationBinding } from './dkg-agent-cg-registry.js';
import type { ContextGraphSub } from './dkg-agent-types.js';
import { approvingCuratorPeerId, signedPeerWalletsOf } from './private-graph-member-proof.js';
import type { RegisteredContextGraphAuthority } from './registered-context-graph-authority.js';
import { retryStoreAdmission } from './store-admission-retry.js';

const AS_GIVEN: ContextGraphIdAsGiven = Object.freeze({ kind: 'as-given' });

type OnDemandStorageRead =
  | { readonly kind: 'entry' }
  | { readonly kind: 'absent'; readonly latestId: string }
  | { readonly kind: 'unavailable'; readonly detail: string }
  | { readonly kind: 'unsupported' };

/** Per agent and graph: when to ask the graph's owner (again) for its metadata. */
const ownerAskTimes = new WeakMap<object, Map<string, number>>();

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
   * Whether this node knows that `contextGraphId` is registered: its row has an
   * on-chain id, and the graph itself is registered. A registration carries only
   * the hash of a name, so the id in the row can be another wallet's. It counts
   * when the graph's own metadata says registered, under any id, or when its
   * owner is a curator there; without a curator there, the row decides. What
   * only other peers stated does not count (peer-stated-registration.ts). No
   * chain read, and no store read for a graph without an id. False also when it
   * cannot be told.
   */
  async isKnownRegisteredContextGraph(this: DKGAgent, contextGraphId: string): Promise<boolean> {
    const onChainId = this.contextGraphBindingState.authorityIndexOnChainIdFor(
      contextGraphId, this.subscribedContextGraphs.get(contextGraphId),
    );
    if (onChainId === undefined) return false;
    try {
      const own = await this.getOwnCgMetaFacts(contextGraphId);
      const { registered, curators } = await countedRegistrationFacts(this.store, contextGraphId, own);
      if (registered || own.curators.length === 0) return true;
      const owner = this.onChainContextGraphFacts.get(onChainId)?.owner;
      return !!owner && curators.some((curator) => (
        curator.replace(/^did:dkg:agent:/u, '').toLowerCase() === owner.toLowerCase()
      ));
    } catch {
      return false;
    }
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
    const committed = normalizeContextGraphNameHash(this.onChainContextGraphFacts.get(onChainId)?.nameHash);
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

    // Discovery's facts answer offline. The live `ContextGraphCreated` event
    // alone does not say whether the graph is still active, so read then too.
    const known = this.onChainContextGraphFacts.get(onChainId);
    if (known === undefined || known.active === null) {
      const read = await this.readContextGraphStorageIdOnDemand(onChainId, options);
      if (read.kind !== 'entry' && known === undefined) {
        // What the chain could not say, it cannot overrule.
        if (literalRow() !== undefined) return AS_GIVEN;
        if (read.kind === 'absent') return { kind: 'not-found', onChainId, latestId: read.latestId };
        if (read.kind === 'unsupported') return { kind: 'unsupported', onChainId };
        return { kind: 'unavailable', onChainId, detail: read.detail };
      }
    }
    const facts = this.onChainContextGraphFacts.get(onChainId);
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
    this.endContextGraphSubscription(onChainId, { persist: true });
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
      const started: Promise<OnDemandStorageRead> = this.readContextGraphStorageIdDetached(onChainId)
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
  async readContextGraphStorageIdDetached(this: DKGAgent, onChainId: string): Promise<OnDemandStorageRead> {
    const read = this.chain.readContextGraphStorageRange!;
    try {
      const range: ContextGraphStorageRange = await runBoundedOperation(
        (readSignal) => read.call(this.chain, { fromId: BigInt(onChainId), maxIds: 1, signal: readSignal }),
        {
          label: `readContextGraphStorageRange(#${onChainId})`,
          timeoutMs: chainAuthorityReadBudgetsOf(this).coldResolutionTimeoutMs,
        },
      );
      const entry = range.entries.find((candidate) => candidate.contextGraphId === onChainId);
      if (entry === undefined) {
        // Ids are sequential and never burned: above the latest id the graph
        // does not exist; at or below it the serving backend is behind.
        return range.latestId < BigInt(onChainId)
          ? { kind: 'absent', latestId: range.latestId.toString(10) }
          : { kind: 'unavailable', detail: `id ${onChainId} is not readable yet at block ${range.anchorBlockNumber}` };
      }
      this.applyOnChainContextGraphObservation(
        contextGraphStorageObservation(entry, range.anchorBlockNumber),
        { source: 'storage' },
      );
      return { kind: 'entry' };
    } catch (error) {
      return { kind: 'unavailable', detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * The wallet that an id of the form `<address>/<name>` names, when it is none
   * of this node's. The graph belongs to that wallet, also when a member
   * created it here with a list of its own.
   */
  private ownerElsewhere(this: DKGAgent, contextGraphId: string): string | undefined {
    const address = deriveCuratorDidFromCgId(contextGraphId)?.replace(/^did:dkg:agent:/u, '');
    if (address === undefined) return undefined;
    const { getSignerAddresses, signerAddress } = this.chain as { getSignerAddresses?: () => string[]; signerAddress?: string };
    const here = [...this.localAgents.keys(), this.defaultAgentAddress, signerAddress, ...(getSignerAddresses?.call(this.chain) ?? [])];
    return registeredByOneOf(address, here) ? undefined : address;
  }

  /** Whether this node created the graph as its owner. */
  isOwnCreation(this: DKGAgent, contextGraphId: string): boolean {
    return this.localContextGraphProvenance.hasLocalCreate(contextGraphId) && this.ownerElsewhere(contextGraphId) === undefined;
  }

  /**
   * Whether a registration with the name of a private graph is not the graph's
   * own: its metadata does not name it, and it belongs to somebody else than
   * the graph's owner. Asks no store or chain once the metadata is in memory.
   */
  async isAnothersRegistration(this: DKGAgent, contextGraphId: string, onChainId: bigint, owner: string): Promise<boolean> {
    const { accessPolicy, onChainId: named, curators } = (await this.getCgMeta(contextGraphId)).ownRegistration;
    if (accessPolicy !== 'private' || named === onChainId.toString()) return false;
    const createdHere = this.localContextGraphProvenance.hasLocalCreate(contextGraphId);
    const elsewhere = createdHere ? this.ownerElsewhere(contextGraphId) : undefined;
    const owners = elsewhere !== undefined ? [elsewhere]
      : ownersOfOpenRegistration(curators, createdHere ? await this.getRegistrationTxSignerAddress() : undefined);
    // Without one known owner, nothing says that it is the graph's own.
    return !registeredByOneOf(owner, owners);
  }

  /**
   * Let a private graph take no number until its own registration is known. Of
   * a graph that was created here (`createdHere`), this node's wallet may be the
   * owner, too, unless the id names the owner.
   */
  async withholdUntilRegistered(this: DKGAgent, contextGraphId: string, curators: readonly string[], createdHere = true): Promise<void> {
    // Before the wallet is read, too, so that no number binds meanwhile.
    this.contextGraphBindingState.withhold(contextGraphId, []);
    const elsewhere = createdHere ? this.ownerElsewhere(contextGraphId) : undefined;
    const owners = elsewhere !== undefined ? [elsewhere]
      : ownersOfOpenRegistration(curators, createdHere ? await this.getRegistrationTxSignerAddress() : undefined);
    this.contextGraphBindingState.withhold(contextGraphId, owners);
    this.useOwnRegistrationInFacts(contextGraphId);
  }

  /**
   * After a restart: withhold bindings from the private graphs that this node
   * created and has not registered. If that can't be read, every graph created
   * here is withheld until the first use of it reads its own state again.
   */
  async withholdOpenPrivateRegistrations(this: DKGAgent, contextGraphIds: readonly string[]): Promise<void> {
    if (contextGraphIds.length === 0) return;
    let open: Iterable<readonly [string, Pick<OpenRegistration, 'curators'>]>;
    try {
      open = await retryStoreAdmission(() => readOpenPrivateRegistrations(this.store, contextGraphIds));
    } catch (error) {
      open = contextGraphIds.map((id) => [id, { curators: [] }]);
      this.log.warn(
        createOperationContext('init'),
        'Could not read which private context graphs are not registered yet; their chain ids are checked at first use: '
        + (error instanceof Error ? error.message : String(error)),
      );
    }
    for (const [id, { curators }] of open) await this.withholdUntilRegistered(id, curators);
  }

  /** Release a withheld graph when these chain facts are its owner's private registration of its name. */
  releaseForOwnRegistration(
    this: DKGAgent,
    contextGraphId: string,
    facts: Pick<OnChainContextGraphFacts, 'owner' | 'accessPolicy' | 'active'> | undefined,
  ): boolean {
    if (!this.contextGraphBindingState.isWithheld(contextGraphId)
      || !isOwnersPrivateRegistration(facts, this.contextGraphBindingState.withheldOwners(contextGraphId))) return false;
    this.contextGraphBindingState.release(contextGraphId);
    return true;
  }

  /** Bind a withheld graph to the owner's registration that this node has read already. In memory only. */
  private useOwnRegistrationInFacts(this: DKGAgent, contextGraphId: string): boolean {
    const nameHash = contextGraphNameCommitmentOf(contextGraphId).toLowerCase();
    const owners = this.contextGraphBindingState.withheldOwners(contextGraphId);
    const own = this.onChainContextGraphFacts.onChainIdsCommitting(nameHash)
      .filter((onChainId) => isOwnersPrivateRegistration(this.onChainContextGraphFacts.get(onChainId), owners));
    if (own.length === 0) return false;
    this.contextGraphBindingState.release(contextGraphId);
    // Of several, none is chosen here: the lookup by name reports them, as for every other graph.
    if (own.length === 1) this.stageOnChainContextGraphBindingFromNameHash(nameHash, own[0]!);
    return true;
  }

  /**
   * How far the registration of a withheld graph is. `undefined` for a graph
   * that is not withheld, or not any more: its own metadata says registered, or
   * the chain has a registration of its owner. Its number is resolved as usual.
   */
  async readWithheldRegistration(
    this: DKGAgent,
    contextGraphId: string,
    options: { signal?: AbortSignal; savedOnChainId?: string } = {},
  ): Promise<OpenRegistration['status'] | undefined> {
    const bindings = this.contextGraphBindingState;
    if (!bindings.isWithheld(contextGraphId) || this.useOwnRegistrationInFacts(contextGraphId)) return undefined;
    if (this.localContextGraphProvenance.hasLocalCreate(contextGraphId) && this.ownerElsewhere(contextGraphId) !== undefined) {
      if ((await this.getCgMeta(contextGraphId, options)).ownRegistration.onChainId !== undefined) {
        // The owner's metadata has come in beside the one that this node wrote, and names the registration.
        bindings.release(contextGraphId);
        await this.useNamedRegistration(contextGraphId, options);
        return undefined;
      }
      // After a restart: the owner's registration that this node used before. Read once.
      const saved = options.savedOnChainId ?? this.subscribedContextGraphs.get(contextGraphId)?.onChainId;
      if (saved !== undefined && /^[1-9][0-9]*$/u.test(saved) && !this.onChainContextGraphFacts.has(saved)) {
        const read = await this.readContextGraphStorageIdOnDemand(saved, options);
        if (read.kind === 'unavailable') throw new Error(`its registration ${saved} could not be read: ${read.detail}`);
        if (!bindings.isWithheld(contextGraphId)) return undefined;
      }
      // Its name is registered by a wallet that the id doesn't name. Only the owner can say whether that one counts.
      const nameHash = contextGraphNameCommitmentOf(contextGraphId).toLowerCase();
      if (this.onChainContextGraphFacts.onChainIdsCommitting(nameHash).length > 0) this.askOwnerForMetadata(contextGraphId);
    }
    // The usual case needs only the status, because the policy is in memory.
    if (bindings.withheldOwners(contextGraphId).length > 0
      && (await this.getCgMeta(contextGraphId, options)).ownRegistration.accessPolicy === 'private'
      && await this.readLocalContextGraphRegistrationStatus(contextGraphId) === 'unregistered'
      && bindings.isWithheld(contextGraphId)) return 'unregistered';
    const open = (await readOpenPrivateRegistrations(this.store, [contextGraphId], options)).get(contextGraphId);
    if (open === undefined) {
      bindings.release(contextGraphId);
      await this.useNamedRegistration(contextGraphId, options);
      return undefined;
    }
    if (bindings.withheldOwners(contextGraphId).length === 0 && open.curators.length === 1) {
      await this.withholdUntilRegistered(contextGraphId, open.curators, this.localContextGraphProvenance.hasLocalCreate(contextGraphId));
    }
    if (open.status === 'pending' && bindings.isWithheld(contextGraphId)) await this.lookForSentRegistration(contextGraphId, options);
    return bindings.isWithheld(contextGraphId) ? open.status : undefined;
  }

  /**
   * On a node that did not create the graph: whether the graph goes on without
   * registration `onChainId`, which has its name. It does when its own metadata
   * says private and not registered, and the registration is public, or leaves
   * out an agent of the graph and is not known to be its curator's.
   */
  async goesOnWithoutRegistration(
    this: DKGAgent,
    contextGraphId: string,
    onChainId: bigint,
    participants: readonly string[] | 'public',
    options: { signal?: AbortSignal } = {},
  ): Promise<boolean> {
    if (this.localContextGraphProvenance.hasLocalCreate(contextGraphId)) return false;
    const { ownRegistration, allowedAgents, participantAgents, revokedAgents } = await this.getCgMeta(contextGraphId, options);
    const members = agentsMissingFrom(revokedAgents, [...allowedAgents, ...participantAgents]);
    if (ownRegistration.accessPolicy !== 'private' || ownRegistration.onChainId !== undefined || members.length === 0
      || (participants !== 'public' && agentsMissingFrom(participants, members).length === 0)) return false;
    const open = (await readOpenPrivateRegistrations(this.store, [contextGraphId], options)).get(contextGraphId);
    if (open?.status !== 'unregistered') return false;
    const number = onChainId.toString();
    // Once: from here on the graph's number is withheld, and its owner's registration ends that by itself.
    if (participants !== 'public' && !this.onChainContextGraphFacts.get(number)?.owner
      && (await this.readContextGraphStorageIdOnDemand(number, options)).kind !== 'unsupported'
      && !this.onChainContextGraphFacts.get(number)?.owner) {
      // It may be the curator's own and leave out an agent on purpose, so the older list doesn't count until this is known.
      throw new Error('the owner of its registration could not be read; try again in a moment');
    }
    const owner = this.onChainContextGraphFacts.get(number)?.owner;
    if (participants !== 'public' && owner && registeredByOneOf(owner, ownersOfOpenRegistration(open.curators, undefined))) {
      // The curator's own registration decides who is in the graph. The metadata here is older than it.
      void this.refreshMetaFromCurator(contextGraphId).catch(() => undefined);
      return false;
    }
    await this.withholdUntilRegistered(contextGraphId, open.curators, false);
    if (!this.contextGraphBindingState.isWithheld(contextGraphId)) return false;
    if (this.subscribedContextGraphs.get(contextGraphId)?.onChainId !== undefined) this.unbindSubscriptionOnChainId(contextGraphId);
    // The owner's current metadata names the registration, if there is one of the owner by now.
    void this.refreshMetaFromCurator(contextGraphId).catch(() => undefined);
    return true;
  }

  /**
   * Ask the graph's owner for its current metadata, in the background and with
   * the pause of every refresh. A copy that this node made under the address of
   * another wallet names this node, so a peer is asked that approved this node
   * or that the owner's wallet has signed on.
   */
  private askOwnerForMetadata(this: DKGAgent, contextGraphId: string): void {
    const times = ownerAskTimes.get(this) ?? new Map<string, number>();
    ownerAskTimes.set(this, times);
    if ((times.get(contextGraphId) ?? 0) > Date.now()) return;
    times.set(contextGraphId, Date.now() + META_REFRESH_COOLDOWN_MS);
    const elsewhere = this.localContextGraphProvenance.hasLocalCreate(contextGraphId) ? this.ownerElsewhere(contextGraphId) : undefined;
    void (async () => {
      if (elsewhere === undefined) return this.refreshMetaFromCurator(contextGraphId);
      const trustedCuratorPeerId = await approvingCuratorPeerId(this, contextGraphId)
        ?? signedPeerWalletsOf(this).peerOf(contextGraphId, elsewhere);
      return trustedCuratorPeerId !== undefined && this.refreshMetaFromCurator(contextGraphId, { trustedCuratorPeerId, expectedCuratorAddress: elsewhere });
    })().catch(() => undefined);
  }

  /** Bind the registration that the graph's own metadata names, which its name alone may not single out. */
  private async useNamedRegistration(this: DKGAgent, contextGraphId: string, options: { signal?: AbortSignal }): Promise<void> {
    const named = (await this.getCgMeta(contextGraphId, options)).ownRegistration.onChainId;
    if (named === undefined || !/^[1-9][0-9]*$/u.test(named)) return;
    if (!this.onChainContextGraphFacts.has(named)) await this.readContextGraphStorageIdOnDemand(named, options);
    const nameHash = contextGraphNameCommitmentOf(contextGraphId).toLowerCase();
    if (this.onChainContextGraphFacts.get(named)?.nameHash === nameHash) this.stageOnChainContextGraphBindingFromNameHash(nameHash, named);
  }

  /** The authority of a graph that goes on without a registration, as if the chain had none of its name. */
  private async authorityWithoutRegistration(
    this: DKGAgent, contextGraphId: string, options: { signal?: AbortSignal },
  ): Promise<RegisteredContextGraphAuthority> {
    const binding = await this.resolveContextGraphRegistrationBinding(contextGraphId, options);
    return binding.kind === 'registered'
      ? { kind: 'unavailable', onChainId: binding.onChainId, reason: 'local-chain-binding-unavailable', detail: 'its registration changed meanwhile' }
      : binding;
  }

  /** Read the registration that has the graph's name now, which the observation path uses if it is the owner's. */
  private async lookForSentRegistration(this: DKGAgent, contextGraphId: string, options: { signal?: AbortSignal }): Promise<void> {
    const resolveByNameHash = this.chain.resolveContextGraphIdByNameHash;
    if (typeof resolveByNameHash !== 'function') return;
    const onChainId = await runBoundedOperation(
      (signal) => resolveByNameHash.call(this.chain, contextGraphNameCommitmentOf(contextGraphId), { signal }),
      {
        label: `the number of context graph "${contextGraphId}"`,
        timeoutMs: CONTEXT_GRAPH_NAME_HASH_RESOLUTION_TIMEOUT_MS,
        signal: options.signal,
      },
    );
    if (onChainId === null || onChainId <= 0n || this.onChainContextGraphFacts.has(onChainId.toString())) return;
    await this.readContextGraphStorageIdOnDemand(onChainId.toString(), options);
  }

  /**
   * {@link readWithheldRegistration} as the typed result that authority readers
   * use. `member`: this node did not create the graph, so it still has to show
   * its own membership, as in every private graph without a registration.
   */
  async resolveWithheldRegistrationBinding(
    this: DKGAgent,
    contextGraphId: string,
    signal?: AbortSignal,
    savedOnChainId?: string,
  ): Promise<ContextGraphRegistrationBinding | 'member' | undefined> {
    try {
      const status = await this.readWithheldRegistration(contextGraphId, { signal, savedOnChainId });
      if (status === undefined) return undefined;
      if (status === 'unregistered') {
        return this.localContextGraphProvenance.hasLocalCreate(contextGraphId)
          ? { kind: 'unregistered', unregisteredEvidence: 'local-create' }
          : 'member';
      }
      return {
        kind: 'unavailable',
        reason: 'chain-name-binding-unavailable',
        detail: 'its registration was sent and is not on chain yet',
      };
    } catch (error) {
      return {
        kind: 'unavailable',
        reason: 'chain-name-binding-unavailable',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Of two registrations of a private graph's name, the one that its owner's
   * metadata names counts. Unbind the number that this node holds when the
   * graph's own metadata does not name it and the chain confirms that `named`
   * has the graph's name, so that `named` can bind.
   */
  async makeWayForNamedRegistration(this: DKGAgent, contextGraphId: string, named: string | undefined): Promise<void> {
    const held = this.subscribedContextGraphs.get(contextGraphId)?.onChainId;
    if (named === undefined || held === undefined || held === named
      || this.provenOnChainContextGraphClaim(contextGraphId, named) === null) return;
    const { accessPolicy, onChainId } = (await this.getCgMeta(contextGraphId)).ownRegistration;
    if (accessPolicy !== 'private' || onChainId === held
      || this.subscribedContextGraphs.get(contextGraphId)?.onChainId !== held) return;
    this.unbindSubscriptionOnChainId(contextGraphId);
    this.log.info(
      createOperationContext('sync'),
      `Context graph "${contextGraphId}": its owner's metadata names registration ${named}, so ${held} is not used any more`,
    );
  }

  /**
   * Whether a graph that its own records call private stays private beside this
   * public registration. On the node that created the graph, a registration of
   * its owner counts; without a policy row of its own, and on every other node,
   * the graph's own metadata has to name the number. A failed read counts as
   * private: the callers then refuse instead of sending plaintext. The number
   * is only asked for when it decides.
   */
  async staysPrivateBesideRegistration(
    this: DKGAgent,
    contextGraphId: string,
    onChainId: () => Promise<string | bigint | null | undefined>,
    options: { signal?: AbortSignal } = {},
  ): Promise<boolean> {
    try {
      const meta = await this.getCgMeta(contextGraphId, options);
      if (!ownRecordsSayPrivate(meta)) return false;
      const number = await onChainId();
      if (!number) return true;
      const { accessPolicy, onChainId: named, curators } = meta.ownRegistration;
      const createdHere = this.isOwnCreation(contextGraphId);
      if ((!createdHere || accessPolicy !== 'private') && named !== number.toString()) return true;
      return createdHere && await this.isRegisteredByAnotherWallet(contextGraphId, BigInt(number), curators, options);
    } catch {
      return true;
    }
  }

  /** The authority of a public registration: none over a private graph, unless the graph's owner made it. */
  async authorityOfPublicRegistration(
    this: DKGAgent,
    contextGraphId: string,
    onChainId: bigint,
    options: { signal?: AbortSignal } = {},
  ): Promise<RegisteredContextGraphAuthority> {
    if (!await this.staysPrivateBesideRegistration(contextGraphId, async () => onChainId, options)) return { kind: 'public', onChainId };
    const unavailable = (detail: string) => ({
      kind: 'unavailable', onChainId, reason: 'chain-access-policy-unavailable', detail,
    } as const);
    try {
      return await this.goesOnWithoutRegistration(contextGraphId, onChainId, 'public', options)
        ? await this.authorityWithoutRegistration(contextGraphId, options)
        : unavailable(this.isOwnCreation(contextGraphId)
          && !this.onChainContextGraphFacts.get(onChainId.toString())?.owner
          ? PUBLIC_REGISTRATION_OWNER_UNKNOWN : PRIVATE_GRAPH_PUBLIC_REGISTRATION);
    } catch (error) {
      return unavailable(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * The authority of a private registration, with only the agents that may be
   * in the graph by its own metadata ({@link agentsConfirmedByMetadata}). When
   * the two differ, a node that did not create the graph asks the owner for the
   * current metadata, which names the registration once there is one.
   */
  async confirmPrivateRegistrationRoster(
    this: DKGAgent,
    contextGraphId: string,
    onChainId: bigint,
    participantAgents: string[],
    /** `wholeRoster`: to change the members on chain, which needs the ones that only the chain has, too. */
    options: { signal?: AbortSignal; wholeRoster?: boolean } = {},
  ): Promise<RegisteredContextGraphAuthority> {
    const unconfirmed = (detail: string) => ({
      kind: 'unavailable', onChainId, reason: 'local-chain-binding-unavailable', detail,
    } as const);
    let confirmed: readonly string[] | null;
    const createdHere = this.isOwnCreation(contextGraphId);
    try {
      const meta = await this.getCgMeta(contextGraphId, options);
      const { accessPolicy, curators } = meta.ownRegistration;
      if (accessPolicy !== 'private' && !(this.localContextGraphProvenance.hasLocalCreate(contextGraphId) && accessPolicy === undefined && meta.hasAgentGate)) {
        return { kind: 'private', onChainId, participantAgents };
      }
      if (await this.goesOnWithoutRegistration(contextGraphId, onChainId, participantAgents, options)) {
        return await this.authorityWithoutRegistration(contextGraphId, options);
      }
      // On the node that created the graph, first the agents that its own list confirms too.
      confirmed = agentsConfirmedByMetadata(meta, onChainId, participantAgents, createdHere);
      if (createdHere && confirmed?.length !== participantAgents.length
        && !await this.isRegisteredByAnotherWallet(contextGraphId, onChainId, curators, options)) {
        confirmed = agentsConfirmedByMetadata(meta, onChainId, participantAgents);
        if (options.wholeRoster && confirmed !== null) confirmed = participantAgents;
      }
    } catch (error) {
      return unconfirmed(error instanceof Error ? error.message : String(error));
    }
    if (confirmed?.length === participantAgents.length) return { kind: 'private', onChainId, participantAgents };
    if (!createdHere) this.askOwnerForMetadata(contextGraphId);
    return confirmed === null
      ? unconfirmed(`the graph's metadata doesn't confirm registration ${onChainId}`)
      : { kind: 'private', onChainId, participantAgents: [...confirmed] };
  }

  /** Whether the registration belongs to neither a curator of the graph nor, when it was created here, a wallet of this node, or its owner can't be read. */
  private async isRegisteredByAnotherWallet(
    this: DKGAgent, contextGraphId: string, onChainId: bigint, curators: readonly string[], options: { signal?: AbortSignal },
  ): Promise<boolean> {
    const id = onChainId.toString();
    if (!this.onChainContextGraphFacts.get(id)?.owner) await this.readContextGraphStorageIdOnDemand(id, options);
    const owner = this.onChainContextGraphFacts.get(id)?.owner;
    if (!owner) return true;
    if (registeredByOneOf(owner, curators.map((curator) => curator.replace(/^did:dkg:agent:/u, '')))) return false;
    if (!this.localContextGraphProvenance.hasLocalCreate(contextGraphId)) return true;
    const { getSignerAddresses } = this.chain as { getSignerAddresses?: () => string[] };
    return !registeredByOneOf(owner, [
      await this.getRegistrationTxSignerAddress(),
      ...(getSignerAddresses?.call(this.chain) ?? []),
    ]);
  }
}
