// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from 'node:crypto';
import { curatorMetaRefreshCoolingDown, refreshOwnerCurrent, type CuratorMetaRefreshOwner } from './curator-meta-refresh-policy.js';
import {
  assertSafeIri,
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  createOperationContext,
  DKG_ONTOLOGY,
  type OperationContext,
  type Libp2pConnectHost,
  type PeerResolver,
} from '@origintrail-official/dkg-core';
import {
  tryReplaceSubjectAtomically,
  tryUpdateWithTouchedGraphs,
  type Quad,
  type TripleStore,
} from '@origintrail-official/dkg-storage';
import {
  SYNC_TOTAL_TIMEOUT_MS,
} from './dkg-agent-constants.js';
import { hasAuthoritativePrivateMetaDefinition } from './context-graph-private-meta-proof.js';
import type { ApprovedMemberProof } from './context-graph-member-proof.js';
import {
  unprovenApprovedMemberAcceptance,
  type ApprovedMemberAcceptance,
} from './internal/context-graph-authority/approved-member-acceptance.js';
import {
  hasAuthoritativePublicMetaDefinition,
  hasAuthoritativePublicMetaDefinitionForApprovedMember,
} from './context-graph-public-meta-proof.js';
import { getSyncBackpressureBusyError } from './sync/backpressure.js';
import { getSyncCheckpointKey, type SyncCheckpointStore } from './sync/checkpoint/state.js';
import { fetchFreshContextGraphMeta } from './sync/requester/fresh-meta-fetch.js';
import { watchCuratorSnapshotForApprovedMember } from './internal/context-graph-authority/approved-member-metadata-pending.js';
import { insertWithOversizeGuard, type OversizeDrop } from './sync/oversize-filter.js';
import type {
  SyncPageFetchOptions,
  SyncPageResult,
} from './sync/requester/page-fetch.js';
import type { SyncPhase } from './sync/auth/request-build.js';
import { stripLiteral } from './dkg-agent-utils.js';
import { isCanonicalAuthoritativeContextGraphId } from
  './context-graph-binding-state.js';
import { ensureCuratorConnected } from './curator-peer-connection.js';
import {
  memberListOf,
  readLocalMemberListRootRows,
  replaceCuratorMetaDefinitionSparql,
  snapshotNamesCurator,
  withoutMemberList,
} from './curator-meta-member-list.js';
import {
  learnPeerSubGraphs,
  readLocalSubGraphNames,
  readPeerSubGraphRegistrations,
  type PeerSubGraphRegistration,
} from './peer-sub-graph-registration.js';
import {
  noteCuratorMetaRefreshStarted,
  noteCuratorRegistrationRefusal,
} from './curator-registration-refusal.js';

export interface CuratorMetaRefreshOptions {
  signal?: AbortSignal;
  /** Operation-owned repair must retain cancellation through queueing and activation. */
  executionOwner?: CuratorMetaRefreshOwner;
  /**
   * A curator peer whose authority was already established by the caller.
   * The join-approved path uses the authenticated notification sender so
   * metadata recovery does not depend on metadata that has not arrived yet.
   */
  trustedCuratorPeerId?: string;
  /** Last observed address for that peer, used only as a dial hint after restart. */
  curatorDialAddressHint?: string;
  /** Bypass the normal auth-probe cooldown for an explicit recovery event. */
  force?: boolean;
  /**
   * Require the fetched snapshot to make this approved local member usable,
   * judged under the authenticated access policy the caller resolved: a
   * public member snapshot is accepted only when that policy is `public`.
   */
  approvedMember?: ApprovedMemberAcceptance;
  /**
   * @deprecated Use `approvedMember`. Kept so an older caller keeps its
   * member requirement: an old-style proof has no authenticated policy, so it
   * keeps its former private-only, fail-closed meaning (an `unproven`
   * acceptance) and never admits a public definition.
   */
  memberProof?: ApprovedMemberProof;
  /**
   * Accept only an unambiguous PUBLIC root definition. Set by the RFC-64
   * replica metadata bootstrap, whose accepted owner-signed policy is already
   * known to be public: a peer-served private definition must then be
   * rejected instead of installed, so an arbitrary connected peer cannot flip
   * the local graph private. Mutually exclusive with `approvedMember`.
   */
  requirePublicDefinition?: boolean;
  /**
   * The serving peer is an UNAUTHENTICATED relay of the declaration (RFC-64
   * replica bootstrap from whichever peers happen to be connected), not a
   * curator whose authority the caller established. The snapshot's chain
   * registration claims -- `OnChainId`, `OnChainHash`, and any
   * `registrationStatus` other than the `unregistered` placeholder -- are
   * stripped BEFORE the projection is installed, and no subscription chain
   * binding is applied afterwards. A chain binding may only come from chain
   * truth (finalized authority index / name-hash resolution). The
   * authenticated join-approval and curator-resolved refreshes never set this.
   *
   * Its member list (`curator-meta-member-list.ts`) is dropped as well, unless
   * `acceptMemberList` is set, and the member list this node holds stays.
   */
  ignoreRegistrationBinding?: boolean;
  /**
   * With `ignoreRegistrationBinding`: the caller established that the serving
   * peer is a node of the graph's curator (a share signed by the owner's
   * wallet ties it to the graph), so the snapshot's member list counts too,
   * when the snapshot names `expectedCuratorAddress` as its curator.
   */
  acceptMemberList?: boolean;
  /**
   * Reject a snapshot whose root `dkg:curator` names any wallet other than
   * this EVM address (case-insensitive). Set by the RFC-64 replica bootstrap
   * to the owner the accepted policy already authenticated, so a relayed
   * declaration cannot re-home the graph under a stranger's identity. A
   * snapshot that names no curator passes this check; its member list never
   * counts (`acceptMemberList`).
   */
  expectedCuratorAddress?: string;
}

interface CuratorBoundSubscription {
  onChainId?: string;
  onChainHash?: string;
}

export interface CuratorMetaRefreshAgent {
  readonly peerId: string;
  readonly metaRefreshTimestamps: Map<string, number>;
  readonly node: { libp2p: Libp2pConnectHost };
  readonly peerResolver: Pick<PeerResolver, 'connect'>;
  readonly store: TripleStore;
  readonly writeLocks: Map<string, Promise<void>>;
  readonly syncCheckpoints: Pick<SyncCheckpointStore, 'delete'>;
  readonly oversizeTombstoneLog: {
    record(drops: OversizeDrop[], seam: string): void;
  };
  readonly contextGraphMetaProjection: {
    markDirty(contextGraphId: string): void;
  };
  readonly subscribedContextGraphs?: Map<string, CuratorBoundSubscription>;
  readonly log: {
    warn(ctx: OperationContext, message: string): void;
    info(ctx: OperationContext, message: string): void;
    debug(ctx: OperationContext, message: string): void;
  };
  invalidateListContextGraphsCache(): void;
  resolveCuratorPeerId(
    contextGraphId: string,
    options: { signal?: AbortSignal },
  ): Promise<string | undefined>;
  fetchSyncPages(
    ctx: OperationContext,
    remotePeerId: string,
    contextGraphId: string,
    includeSharedMemory: boolean,
    phase: SyncPhase,
    graphUri: string,
    deadline: number,
    options?: SyncPageFetchOptions,
  ): Promise<SyncPageResult>;
  runContextGraphSyncWithBackpressure<T>(
    ctx: OperationContext,
    contextGraphId: string,
    lane: 'durable',
    label: string,
    work: () => Promise<T>,
    admission: {
      operationSignal?: AbortSignal;
      source: 'control-plane';
    },
  ): Promise<T>;
  bindSubscriptionOnChainId?(
    localCgId: string,
    sub: CuratorBoundSubscription,
    newOnChainId: string,
  ): void;
  recordCgWireId?(localCgId: string, wireId: string | null): void;
  persistContextGraphSubscription?(contextGraphId: string): void;
}

interface CuratorMetaRefreshState {
  active: Promise<boolean>;
  /** Source of the newest scheduled replacement in `active`. */
  activeSource: string;
  activeOwner?: CuratorMetaRefreshOwner;
  /** Exactly one fresh run queued behind `active`; forced followers share it. */
  queued?: Promise<boolean>;
  queuedSource?: string;
  queuedOwner?: CuratorMetaRefreshOwner;
}

interface AuthoritativeMetaSnapshot {
  executionOwner?: CuratorMetaRefreshOwner;
  checkpointKey: string;
  quads: Quad[];
  /** The sub-graph registrations the peer's `_meta` held, registered with the definition (#3293). */
  subGraphs: readonly PeerSubGraphRegistration[];
  /**
   * The acceptance an approved member's snapshot was admitted under. The
   * replacement asks it again right before its first projection write.
   */
  approvedMember?: ApprovedMemberAcceptance;
  /**
   * The member list a relayed snapshot carried, left out of `quads`: it fills
   * an empty member list, and one this node holds stays as it is.
   */
  relayedMemberList?: Quad[];
}

const CURATOR_AGENT_DID_PREFIX = 'did:dkg:agent:';

/**
 * Registration claims a relayed (unauthenticated-source) snapshot may not
 * carry into the local projection. `OnChainId` / `OnChainHash` are the chain
 * binding `applyCuratorRegistrationBinding` and the cgId resolver read;
 * `registrationStatus` is the local registration state machine's fence. Only
 * the `unregistered` placeholder survives: it is what the author writes for an
 * unregistered graph and it can only make metadata confirmation stricter.
 */
function isRelayedRegistrationClaim(predicate: string, object: string): boolean {
  if (
    predicate === `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`
    || predicate === `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainHash`
  ) return true;
  return predicate === DKG_ONTOLOGY.DKG_REGISTRATION_STATUS
    && stripLiteral(object).trim().toLowerCase() !== 'unregistered';
}

/** Drop every root-subject chain-registration claim from a relayed snapshot. */
export function stripRelayedRegistrationBindingQuads(
  contextGraphId: string,
  snapshot: readonly Quad[],
): Quad[] {
  const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
  const metaGraph = contextGraphMetaGraphUri(contextGraphId);
  return snapshot.filter((quad) => !(
    quad.graph === metaGraph
    && quad.subject === contextGraphUri
    && isRelayedRegistrationClaim(quad.predicate, quad.object)
  ));
}

/**
 * Whether every root `dkg:curator` row of the snapshot names `expectedAddress`.
 * A curator DID is `did:dkg:agent:<evm address>`; anything else (another
 * wallet, a peer id, a malformed value) is a mismatch. No curator row passes.
 */
export function snapshotCuratorMatches(
  contextGraphId: string,
  snapshot: readonly Quad[],
  expectedAddress: string,
): boolean {
  const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
  const metaGraph = contextGraphMetaGraphUri(contextGraphId);
  const expected = `${CURATOR_AGENT_DID_PREFIX}${expectedAddress.toLowerCase()}`;
  return snapshot.every((quad) => (
    quad.graph !== metaGraph
    || quad.subject !== contextGraphUri
    || quad.predicate !== DKG_ONTOLOGY.DKG_CURATOR
    || stripLiteral(quad.object).trim().toLowerCase() === expected
  ));
}

/** An authenticated metadata refresh still cannot replace an owned numeric slot. */
function preservesCuratorRegistrationBinding(
  agent: CuratorMetaRefreshAgent,
  contextGraphId: string,
  snapshot: readonly Quad[],
): boolean {
  const currentId = agent.subscribedContextGraphs?.get(contextGraphId)?.onChainId;
  if (!isCanonicalAuthoritativeContextGraphId(currentId)) return true;
  const subject = contextGraphDataGraphUri(contextGraphId);
  const graph = contextGraphMetaGraphUri(contextGraphId);
  const predicate = `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`;
  return snapshot.every((quad) => {
    if (quad.graph !== graph || quad.subject !== subject || quad.predicate !== predicate) return true;
    const incomingId = stripLiteral(quad.object);
    return !isCanonicalAuthoritativeContextGraphId(incomingId) || incomingId === currentId;
  });
}

/**
 * Apply the chain slot and wire-id carried by an authenticated curator
 * snapshot to the late member's durable subscription row.
 *
 * These facts deliberately come from the already-validated private `_meta`
 * snapshot.  Reading only the system ontology graph is insufficient for a
 * late member: the registration announcement on that public topic is a
 * one-shot event and may have happened before the member joined.
 */
function applyCuratorRegistrationBinding(
  agent: CuratorMetaRefreshAgent,
  contextGraphId: string,
  snapshot: readonly Quad[],
): void {
  const sub = agent.subscribedContextGraphs?.get(contextGraphId);
  if (!sub || !preservesCuratorRegistrationBinding(agent, contextGraphId, snapshot)) return;

  const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
  const metaGraph = contextGraphMetaGraphUri(contextGraphId);
  const onChainIdPredicate = `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`;
  const onChainHashPredicate = `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainHash`;
  let onChainId: string | undefined;
  let onChainHash: string | undefined;
  let invalidOnChainId = false;

  for (const quad of snapshot) {
    if (quad.graph !== metaGraph || quad.subject !== contextGraphUri) continue;
    const value = stripLiteral(quad.object);
    if (quad.predicate === onChainIdPredicate) {
      if (isCanonicalAuthoritativeContextGraphId(value)) {
        onChainId = value;
      } else {
        invalidOnChainId = true;
      }
    } else if (
      quad.predicate === onChainHashPredicate
      && /^0x[0-9a-fA-F]{64}$/.test(value)
    ) {
      onChainHash = value.toLowerCase();
    }
  }

  // Treat the numeric slot and commitment as one registration claim. A
  // malformed or out-of-uint256 slot must not leave behind a hash-only durable
  // binding or turn untrusted metadata into a strict-writer exception.
  if (invalidOnChainId) return;

  let changed = false;
  if (onChainId && sub.onChainId !== onChainId) {
    if (agent.bindSubscriptionOnChainId) {
      agent.bindSubscriptionOnChainId(contextGraphId, sub, onChainId);
    } else {
      sub.onChainId = onChainId;
    }
    changed = true;
  }
  if (onChainHash && sub.onChainHash?.toLowerCase() !== onChainHash) {
    if (agent.recordCgWireId) {
      agent.recordCgWireId(contextGraphId, onChainHash);
    } else {
      sub.onChainHash = onChainHash;
    }
    changed = true;
  }
  if (changed) agent.persistContextGraphSubscription?.(contextGraphId);
}

const inFlightCuratorMetaRefreshesByAgent = new WeakMap<
  CuratorMetaRefreshAgent,
  Map<string, CuratorMetaRefreshState>
>();

function inFlightCuratorMetaRefreshesFor(
  agent: CuratorMetaRefreshAgent,
): Map<string, CuratorMetaRefreshState> {
  let refreshes = inFlightCuratorMetaRefreshesByAgent.get(agent);
  if (!refreshes) {
    refreshes = new Map();
    inFlightCuratorMetaRefreshesByAgent.set(agent, refreshes);
  }
  return refreshes;
}

function curatorMetaRefreshAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    if (reason.name === 'AbortError') return reason;
    const err = new Error(reason.message || 'aborted');
    err.name = 'AbortError';
    (err as Error & { cause?: unknown }).cause = reason;
    return err;
  }
  const err = new Error(typeof reason === 'string' ? reason : 'aborted');
  err.name = 'AbortError';
  return err;
}

function throwIfCuratorMetaRefreshAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw curatorMetaRefreshAbortError(signal.reason);
}

function waitForSharedRefresh(
  work: Promise<boolean>,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(curatorMetaRefreshAbortError(signal.reason));
  return new Promise<boolean>((resolve, reject) => {
    const onAbort = () => reject(curatorMetaRefreshAbortError(signal.reason));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function fetchAuthoritativeMetaSnapshot(
  agent: CuratorMetaRefreshAgent,
  contextGraphId: string,
  curatorPeerId: string,
  options: CuratorMetaRefreshOptions,
  ctx: OperationContext,
): Promise<AuthoritativeMetaSnapshot | undefined> {
  const metaGraph = contextGraphMetaGraphUri(contextGraphId);
  // The fetch clears this checkpoint itself; the failures below clear it again.
  const snapshotCheckpointKey = getSyncCheckpointKey(
    curatorPeerId,
    contextGraphId,
    false,
    'meta',
  );
  // The proof layer owns each snapshot contract; this refresh only picks one.
  // Public subscriptions reach it without an approved member. A join-approved
  // member is judged by its acceptance (#2827, #2831 review), which admits
  // exactly one definition: a public acceptance only the public definition,
  // and only while its authority still holds after the fetch; an unproven one
  // only the complete private definition. A peer can then neither downgrade a
  // private graph nor leave a public graph stored as private.
  const approvedMember = options.approvedMember
    ?? (options.memberProof === undefined
      ? undefined
      : unprovenApprovedMemberAcceptance(options.memberProof));
  // A complete snapshot from the authenticated curator that leaves the
  // approved member out ends that member's pending approval (#3421).
  const omissionWatch = approvedMember !== undefined && options.trustedCuratorPeerId === curatorPeerId
    ? await watchCuratorSnapshotForApprovedMember(agent, contextGraphId, curatorPeerId, approvedMember)
    : undefined;
  // A fresh session from offset 0, admitted as control-plane traffic (the
  // attribution of every caller is listed in `fetchFreshContextGraphMeta`).
  const result = await fetchFreshContextGraphMeta(agent, ctx, curatorPeerId, contextGraphId, {
    // A curator projection shares the root `_meta` graph with KA lifecycle
    // metadata, so even the small control-plane subset can sit behind many
    // pages. Use the normal bounded sync budget instead of a special 10-second
    // cap that made sufficiently populated private CGs impossible to join.
    deadline: () => Date.now() + SYNC_TOTAL_TIMEOUT_MS,
    signal: options.signal,
  });
  throwIfCuratorMetaRefreshAborted(options.signal);

  // The shared N-Quads parser admits any graph under the CG prefix. This
  // trusted-control path retains only the exact requested root `_meta` graph.
  const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
  const delegationPrefix = `did:dkg:agent-delegation:${contextGraphId}:`;
  const controlMetaQuads = result.quads.filter((quad) => (
    quad.graph === metaGraph &&
    (quad.subject === contextGraphUri || quad.subject.startsWith(delegationPrefix))
  ));
  if (!result.completed || result.resumedFromOffset !== 0) {
    agent.syncCheckpoints.delete(snapshotCheckpointKey);
    agent.syncCheckpoints.delete(result.checkpointKey);
    return undefined;
  }
  const acceptsAuthoritativePublicDefinition = approvedMember === undefined
    ? hasAuthoritativePublicMetaDefinition(contextGraphId, controlMetaQuads)
    : approvedMember.admittedDefinition === 'public'
      && hasAuthoritativePublicMetaDefinitionForApprovedMember(
        contextGraphId,
        controlMetaQuads,
        approvedMember.proof,
      );
  // A public-only bootstrap never installs a private definition, however
  // complete: the caller's accepted policy already says the graph is public.
  const hasAuthoritativePrivateDefinition = options.requirePublicDefinition !== true
    && (approvedMember === undefined || approvedMember.admittedDefinition === 'private')
    && hasAuthoritativePrivateMetaDefinition(
      contextGraphId,
      controlMetaQuads,
      approvedMember?.proof,
    );
  // The fetch is the long await, so a member whose authority already changed
  // stops here, before any store work. The replacement asks again right
  // before its first projection write.
  const admitted = (acceptsAuthoritativePublicDefinition || hasAuthoritativePrivateDefinition)
    && (approvedMember === undefined || await approvedMember.stillHolds());
  if (!admitted) {
    agent.syncCheckpoints.delete(snapshotCheckpointKey);
    agent.syncCheckpoints.delete(result.checkpointKey);
    if (options.requirePublicDefinition === true && controlMetaQuads.length === 0) {
      // The public bootstrap asks connected peers in turn, and every peer that
      // does not hold the graph answers with a complete, empty page. That is a
      // miss, not a snapshot that was refused.
      agent.log.info(
        ctx,
        `Peer ${curatorPeerId.slice(-8)} holds no definition of "${contextGraphId}"`,
      );
      return undefined;
    }
    agent.log.warn(
      ctx,
      `Rejected curator metadata snapshot for "${contextGraphId}": missing an unambiguous public definition or the complete private definition and approved-member delegation proof`,
    );
    await omissionWatch?.(controlMetaQuads);
    return undefined;
  }
  if (
    options.expectedCuratorAddress !== undefined
    && !snapshotCuratorMatches(contextGraphId, controlMetaQuads, options.expectedCuratorAddress)
  ) {
    agent.syncCheckpoints.delete(snapshotCheckpointKey);
    agent.syncCheckpoints.delete(result.checkpointKey);
    agent.log.warn(
      ctx,
      `Rejected curator metadata snapshot for "${contextGraphId}" from ${curatorPeerId.slice(-8)}: `
      + 'its curator is not the owner the accepted policy names',
    );
    return undefined;
  }
  // A relayed declaration is installed without its chain-registration claims;
  // the peer that served it is not a source of chain truth. Nor is it a source
  // of the member list, unless the caller tied it to the curator it names.
  const relayed = options.ignoreRegistrationBinding === true;
  const memberListFromCurator = !relayed || (
    options.acceptMemberList === true
    && options.expectedCuratorAddress !== undefined
    && snapshotNamesCurator(contextGraphId, controlMetaQuads, options.expectedCuratorAddress)
  );
  const unbound = relayed
    ? stripRelayedRegistrationBindingQuads(contextGraphId, controlMetaQuads)
    : controlMetaQuads;
  return {
    executionOwner: options.executionOwner,
    checkpointKey: result.checkpointKey,
    ...(memberListFromCurator
      ? { quads: unbound }
      : { quads: withoutMemberList(contextGraphId, unbound), relayedMemberList: memberListOf(contextGraphId, unbound) }),
    // Registrations this node holds are left out before the per-snapshot
    // limit applies, so a node that refreshes a definition with more
    // registrations than the limit learns the next ones each time (#3293).
    // A store that cannot answer leaves nothing out; the definition still lands.
    subGraphs: readPeerSubGraphRegistrations(contextGraphId, result.quads, {
      exclude: await readLocalSubGraphNames(agent.store, contextGraphId).catch(() => new Set<string>()),
    }),
    ...(approvedMember === undefined ? {} : { approvedMember }),
  };
}

/**
 * Replace only the curator-replicated portion of a CG's root `_meta` graph.
 * `dkg:revokedAgent` is deliberately retained as a node-local tombstone.
 */
function replaceCuratorMetaProjectionSparql(
  contextGraphId: string,
  metaGraph: string,
  stagingGraph: string,
): string {
  const contextGraphUri = assertSafeIri(contextGraphDataGraphUri(contextGraphId));
  const delegationPrefix = `did:dkg:agent-delegation:${contextGraphId}:`;
  assertSafeIri(metaGraph);
  assertSafeIri(stagingGraph);
  return `DELETE {
    GRAPH <${metaGraph}> { ?staleSubject ?stalePredicate ?staleObject . }
  }
  INSERT {
    GRAPH <${metaGraph}> { ?freshSubject ?freshPredicate ?freshObject . }
  }
  WHERE {
    {
      GRAPH <${metaGraph}> {
        ?staleSubject ?stalePredicate ?staleObject .
        FILTER (
          (
            ?staleSubject = <${contextGraphUri}> &&
            ?stalePredicate != <${DKG_ONTOLOGY.DKG_REVOKED_AGENT}>
          ) ||
          STRSTARTS(STR(?staleSubject), ${JSON.stringify(delegationPrefix)})
        )
      }
    }
    UNION
    {
      GRAPH <${stagingGraph}> { ?freshSubject ?freshPredicate ?freshObject . }
    }
  }`;
}

/**
 * Install `authoritative` as the graph's curator projection. A refusal before
 * its first write leaves the projection unchanged. Subject-based stores also
 * recheck root activation after awaited delegation commits: a late refusal
 * preserves the root definition, while earlier admitted delegation writes remain.
 */
async function atomicallyReplaceCuratorMetaSnapshot(
  agent: CuratorMetaRefreshAgent,
  contextGraphId: string,
  authoritative: AuthoritativeMetaSnapshot,
  ctx: OperationContext,
): Promise<boolean> {
  // A relayed member list fills an empty one; one this node holds changes only
  // through the curator. Refreshes of one graph run one at a time.
  const localMemberRows = authoritative.relayedMemberList === undefined
    ? []
    : await readLocalMemberListRootRows(
      agent.store,
      contextGraphMetaGraphUri(contextGraphId),
      contextGraphDataGraphUri(contextGraphId),
    );
  const keepsLocalMemberList = localMemberRows.length > 0;
  const snapshot = keepsLocalMemberList
    ? authoritative.quads
    : [...authoritative.quads, ...(authoritative.relayedMemberList ?? [])];
  const activationHolds = async (): Promise<boolean> => (
    (authoritative.approvedMember === undefined || await authoritative.approvedMember.stillHolds())
    && refreshOwnerCurrent(authoritative.executionOwner)
    && preservesCuratorRegistrationBinding(agent, contextGraphId, snapshot)
  );
  const metaGraph = contextGraphMetaGraphUri(contextGraphId);
  const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
  const delegationPrefix = `did:dkg:agent-delegation:${contextGraphId}:`;
  const invalidateTargetProjections = () => {
    agent.contextGraphMetaProjection.markDirty(contextGraphId);
    agent.invalidateListContextGraphsCache();
  };

  // A remote endpoint can safely replace one subject in a shared graph without
  // staging a second graph. Prefer that primitive here. Besides avoiding the
  // whole-projection staging race under concurrent VM materialization, the
  // ordering is fail closed: new delegation proofs land before the root ACL,
  // the root subject is the activation boundary, and stale delegations are
  // removed only after their allowedAgent row is gone.
  if (typeof agent.store.replaceSubject === 'function') {
    const [localRevocations, existingDelegationSubjects] = await Promise.all([
      agent.store.query(`
        SELECT ?o WHERE {
          GRAPH <${assertSafeIri(metaGraph)}> {
            <${assertSafeIri(contextGraphUri)}> <${DKG_ONTOLOGY.DKG_REVOKED_AGENT}> ?o .
          }
        }
      `, { source: 'agent.metaRefresh.readLocalRevocations' }),
      agent.store.query(`
        SELECT DISTINCT ?s WHERE {
          GRAPH <${assertSafeIri(metaGraph)}> {
            ?s (
              <${DKG_ONTOLOGY.DKG_DELEGATION_AGENT}> |
              <${DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT}> |
              <${DKG_ONTOLOGY.DKG_DELEGATION_EXPIRES_AT}> |
              <${DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER}> |
              <${DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_KEY}>
            ) ?delegationValue .
          }
          FILTER(STRSTARTS(STR(?s), ${JSON.stringify(delegationPrefix)}))
        }
      `, { source: 'agent.metaRefresh.readLocalDelegations' }),
    ]);
    if (
      localRevocations.type !== 'bindings'
      || existingDelegationSubjects.type !== 'bindings'
    ) {
      throw new Error('Curator metadata replacement requires control-plane bindings');
    }

    const desiredBySubject = new Map<string, Quad[]>();
    for (const quad of snapshot) {
      const rows = desiredBySubject.get(quad.subject) ?? [];
      rows.push(quad);
      desiredBySubject.set(quad.subject, rows);
    }
    const rootRows = desiredBySubject.get(contextGraphUri) ?? [];
    const localRevocationRows: Quad[] = localRevocations.bindings
      .filter((row) => typeof row['o'] === 'string')
      .map((row) => ({
        subject: contextGraphUri,
        predicate: DKG_ONTOLOGY.DKG_REVOKED_AGENT,
        object: row['o']!,
        graph: metaGraph,
      }));
    const rootRowKeys = new Set(rootRows.map((quad) => `${quad.predicate}\u0000${quad.object}`));
    const rootReplacement = [
      ...rootRows,
      ...[...localRevocationRows, ...localMemberRows].filter(
        (quad) => !rootRowKeys.has(`${quad.predicate}\u0000${quad.object}`),
      ),
    ];
    const desiredDelegations = [...desiredBySubject.entries()]
      .filter(([subject]) => subject.startsWith(delegationPrefix))
      .sort(([left], [right]) => left.localeCompare(right));
    // A snapshot without a member list removes no delegation this node holds.
    const existingDelegations = new Set(keepsLocalMemberList ? [] : (
      existingDelegationSubjects.bindings
        .map((row) => row['s'])
        .filter((subject): subject is string => (
          typeof subject === 'string' && subject.startsWith(delegationPrefix)
        ))
    ));

    // Each subject below is its own commit, and a delegation for an agent the
    // current root already allows takes effect as soon as it lands. So the
    // acceptance is asked before the first of them: a refusal must leave the
    // projection exactly as it was, and no store API commits them together.
    if (!(await activationHolds())) return false;
    invalidateTargetProjections();
    try {
      const replaceSubject = async (subject: string, quads: Quad[]): Promise<void> => {
        const replaced = await tryReplaceSubjectAtomically(
          agent.store,
          metaGraph,
          subject,
          quads,
          { source: 'agent.metaRefresh.replaceSubject', signal: authoritative.executionOwner?.signal },
        );
        if (!replaced) {
          throw new Error('Triple store lost atomic subject-replacement capability');
        }
      };
      for (const [subject, quads] of desiredDelegations) {
        await replaceSubject(subject, quads);
        existingDelegations.delete(subject);
      }
      if (!(await activationHolds())) return false;
      await replaceSubject(contextGraphUri, rootReplacement);
      for (const staleSubject of [...existingDelegations].sort()) {
        await replaceSubject(staleSubject, []);
      }
    } finally {
      invalidateTargetProjections();
    }
    return true;
  }

  if (!(await activationHolds())) return false;
  const stagingGraph = `urn:dkg:curator-meta-refresh:${randomUUID()}`;
  try {
    const staged = await insertWithOversizeGuard(
      (kept) => agent.store.insert(
        kept.map((quad) => ({ ...quad, graph: stagingGraph })),
        { source: 'agent.metaRefresh.stage', signal: authoritative.executionOwner?.signal },
      ),
      snapshot,
      { recordDrops: (drops, seam) => agent.oversizeTombstoneLog.record(drops, seam) },
      'curator-meta-refresh',
    );
    if (staged.length !== snapshot.length) {
      throw new Error(
        `Refusing partial curator metadata replacement: staged ${staged.length}/${snapshot.length} triples`,
      );
    }
    // Staged rows sit in a scratch graph until the update below activates the
    // whole projection at once, so the acceptance is asked right before it.
    if (!(await activationHolds())) return false;

    // A decorated store can commit its inner UPDATE and then throw while
    // appending a changelog marker. Invalidate before and after the attempt so
    // no authorization read can retain the previous ACL across that window.
    invalidateTargetProjections();
    let replaced = false;
    try {
      replaced = await tryUpdateWithTouchedGraphs(
        agent.store,
        keepsLocalMemberList
          ? replaceCuratorMetaDefinitionSparql(contextGraphId, metaGraph, stagingGraph)
          : replaceCuratorMetaProjectionSparql(contextGraphId, metaGraph, stagingGraph),
        [metaGraph],
        { source: 'agent.metaRefresh.replace', writtenGraphs: [metaGraph], signal: authoritative.executionOwner?.signal },
      );
    } finally {
      invalidateTargetProjections();
    }
    if (!replaced) {
      throw new Error('Triple store does not support atomic curator metadata replacement');
    }
    return true;
  } finally {
    try {
      await agent.store.dropGraph(stagingGraph, { source: 'agent.metaRefresh.cleanup' });
    } catch (cleanupError) {
      agent.log.warn(
        ctx,
        `Failed to clean curator metadata staging graph: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
    }
  }
}

async function executeCuratorMetaRefresh(
  agent: CuratorMetaRefreshAgent,
  contextGraphId: string,
  curatorPeerId: string,
  options: CuratorMetaRefreshOptions,
  ctx: OperationContext,
): Promise<boolean> {
  // Numbered as it starts, so a watch tells its refusal from an earlier refresh's.
  const refresh = noteCuratorMetaRefreshStarted(agent, contextGraphId, curatorPeerId);
  const connectionResult = ensureCuratorConnected(
    agent,
    curatorPeerId,
    options.signal,
    ctx,
    throwIfCuratorMetaRefreshAborted,
    options.curatorDialAddressHint,
  );
  const connected = typeof connectionResult === 'boolean'
    ? connectionResult
    : await connectionResult;
  if (!connected) {
    return false;
  }

  try {
    const snapshot = await fetchAuthoritativeMetaSnapshot(
      agent,
      contextGraphId,
      curatorPeerId,
      options,
      ctx,
    );
    if (!snapshot) return false;
    if (!preservesCuratorRegistrationBinding(agent, contextGraphId, snapshot.quads)) {
      // Counted, so a caller that retries failed refreshes does not fetch it again.
      noteCuratorRegistrationRefusal(agent, contextGraphId, curatorPeerId, refresh);
      agent.syncCheckpoints.delete(snapshot.checkpointKey);
      agent.log.warn(ctx, `Rejected curator metadata for "${contextGraphId}": `
        + `its registration conflicts with owned slot ${agent.subscribedContextGraphs?.get(contextGraphId)?.onChainId}`);
      return false;
    }
    if (!(await atomicallyReplaceCuratorMetaSnapshot(agent, contextGraphId, snapshot, ctx))) {
      if (!preservesCuratorRegistrationBinding(agent, contextGraphId, snapshot.quads)) {
        noteCuratorRegistrationRefusal(agent, contextGraphId, curatorPeerId, refresh);
      }
      agent.syncCheckpoints.delete(snapshot.checkpointKey);
      agent.log.warn(
        ctx,
        `Rejected curator metadata snapshot for "${contextGraphId}": the approved member's authority or owned registration changed before root activation`,
      );
      return false;
    }
    // The relayed snapshot carries no binding claims any more (stripped above);
    // skipping the binding step keeps the subscription row untouched even if a
    // future field slipped past the strip list. Chain bindings for such a
    // graph arrive only through the finalized-index / name-hash paths.
    if (options.ignoreRegistrationBinding !== true) {
      applyCuratorRegistrationBinding(agent, contextGraphId, snapshot.quads);
    }
    await learnPeerSubGraphs(agent, contextGraphId, snapshot.subGraphs, curatorPeerId, ctx);
    agent.syncCheckpoints.delete(snapshot.checkpointKey);
    agent.log.info(
      ctx,
      `Meta refresh for "${contextGraphId}": replaced curator projection with ${snapshot.quads.length} triples from ${curatorPeerId.slice(-8)}`,
    );
    return true;
  } catch (error) {
    throwIfCuratorMetaRefreshAborted(options.signal);
    // Refused at once by its admission, which reports it (one line per interval for this fetch).
    if (getSyncBackpressureBusyError(error)?.reason !== 'queue_full') {
      agent.log.warn(
        ctx,
        `Meta refresh for "${contextGraphId}" failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return false;
  } finally {
    agent.metaRefreshTimestamps.set(contextGraphId, Date.now());
  }
}

/**
 * Generation identity for result sharing. A relayed (binding-stripped) run and
 * an authenticated curator run against the same peer are different contracts:
 * neither may be satisfied by the other's result, though both still serialize
 * on the target graph.
 */
function curatorMetaRefreshSourceKey(
  curatorPeerId: string,
  options: CuratorMetaRefreshOptions,
): string {
  return options.ignoreRegistrationBinding === true
    ? `${curatorPeerId}\u0000relayed`
    : curatorPeerId;
}

function scheduleCuratorMetaRefresh(
  agent: CuratorMetaRefreshAgent,
  contextGraphId: string,
  curatorPeerId: string,
  options: CuratorMetaRefreshOptions,
  ctx: OperationContext,
): Promise<boolean> {
  const refreshes = inFlightCuratorMetaRefreshesFor(agent);
  const existingState = refreshes.get(contextGraphId);
  const source = curatorMetaRefreshSourceKey(curatorPeerId, options);
  const execute = (runOptions: CuratorMetaRefreshOptions) => {
    throwIfCuratorMetaRefreshAborted(runOptions.signal);
    if (!refreshOwnerCurrent(runOptions.executionOwner)) return Promise.resolve(false);
    return executeCuratorMetaRefresh(agent, contextGraphId, curatorPeerId,
      { ...runOptions, signal: runOptions.executionOwner?.signal ?? runOptions.signal }, ctx);
  };
  const wait = (run: Promise<boolean>) => options.executionOwner ? run : waitForSharedRefresh(run, options.signal);

  if (existingState) {
    // Explicit post-approval/credential events queue one fresh generation;
    // concurrent followers share it. Different curator sources also serialize
    // by target graph so two snapshot replacements can never race.
    if (!options.force && existingState.activeSource === source && existingState.activeOwner === options.executionOwner) {
      return wait(existingState.active);
    }
    if (
      options.force
      && existingState.queued
      && existingState.queuedSource === source
      && existingState.queuedOwner === options.executionOwner
    ) {
      return wait(existingState.queued);
    }

    const predecessor = existingState.active;
    let queued!: Promise<boolean>;
    const startFreshGeneration = () => {
      if (existingState.queued === queued) {
        existingState.queued = undefined;
        existingState.queuedSource = undefined;
        existingState.queuedOwner = undefined;
      }
      // Shared mutation-triggered work outlives any individual waiting caller.
      return execute({ ...options, signal: options.executionOwner?.signal, force: true });
    };
    queued = predecessor.then(startFreshGeneration, startFreshGeneration);
    existingState.active = queued;
    existingState.activeSource = source;
    existingState.activeOwner = options.executionOwner;
    existingState.queued = queued;
    existingState.queuedSource = source;
    existingState.queuedOwner = options.executionOwner;
    const cleanup = () => {
      if (
        refreshes.get(contextGraphId) === existingState
        && existingState.active === queued
        && !existingState.queued
      ) {
        refreshes.delete(contextGraphId);
      }
    };
    queued.then(cleanup, cleanup);
    return wait(queued);
  }

  const refresh = execute(options);
  const state: CuratorMetaRefreshState = {
    active: refresh,
    activeSource: source,
    activeOwner: options.executionOwner,
  };
  refreshes.set(contextGraphId, state);
  return refresh.finally(() => {
    if (
      refreshes.get(contextGraphId) === state
      && state.active === refresh
      && !state.queued
    ) {
      refreshes.delete(contextGraphId);
    }
  });
}

function runResolvedCuratorMetaRefresh(
  agent: CuratorMetaRefreshAgent,
  contextGraphId: string,
  curatorPeerId: string | undefined,
  options: CuratorMetaRefreshOptions,
): Promise<boolean> {
  throwIfCuratorMetaRefreshAborted(options.signal);
  if (!curatorPeerId || curatorPeerId === agent.peerId) return Promise.resolve(false);
  return scheduleCuratorMetaRefresh(
    agent,
    contextGraphId,
    curatorPeerId,
    options,
    createOperationContext('sync'),
  );
}

/** Refresh through one peer selected by a dedicated caller-owned coordinator. */
export function runCuratorMetaRefreshFromPeer(
  agent: object,
  contextGraphId: string,
  curatorPeerId: string | undefined,
  options: CuratorMetaRefreshOptions = {},
): Promise<boolean> {
  const refreshAgent = agent as CuratorMetaRefreshAgent;
  throwIfCuratorMetaRefreshAborted(options.signal);
  if (curatorMetaRefreshCoolingDown(refreshAgent.metaRefreshTimestamps, contextGraphId, options.force)) {
    return Promise.resolve(false);
  }
  return runResolvedCuratorMetaRefresh(
    refreshAgent,
    contextGraphId,
    curatorPeerId,
    options,
  );
}

/**
 * Resolve, serialize, fetch, validate, and atomically install a curator's
 * authoritative root metadata snapshot.
 */
export async function runCuratorMetaRefresh(
  agent: object,
  contextGraphId: string,
  options: CuratorMetaRefreshOptions = {},
): Promise<boolean> {
  const refreshAgent = agent as CuratorMetaRefreshAgent;
  throwIfCuratorMetaRefreshAborted(options.signal);
  if (curatorMetaRefreshCoolingDown(refreshAgent.metaRefreshTimestamps, contextGraphId, options.force)) {
    return false;
  }

  const curatorPeerId = options.trustedCuratorPeerId
    ?? await refreshAgent.resolveCuratorPeerId(contextGraphId, { signal: options.signal });
  return runResolvedCuratorMetaRefresh(
    refreshAgent,
    contextGraphId,
    curatorPeerId,
    options,
  );
}
