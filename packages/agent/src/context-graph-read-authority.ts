// SPDX-License-Identifier: Apache-2.0

/**
 * Typed context-graph read-authority resolution.
 *
 * This module owns precedence between the registered-chain authority, RFC-64
 * activation policy, and legacy local metadata. Callers that only need a
 * boolean can adapt `outcome === 'allowed'`; recovery and diagnostics retain
 * the distinction between an authoritative denial and unavailable authority.
 */

import { readQueryAuthorityDependency } from './query-authority-dependency.js';
import { CONTEXT_GRAPH_AUTHORITY_RPC_SITES, withRpcUsageSite } from '@origintrail-official/dkg-chain';
import {
  contextGraphReadAuthorityDependencyOf,
  registeredContextGraphAuthorityUnavailableDependency,
  type ContextGraphReadAuthorityDependency,
} from './context-graph-authority-dependency.js';
import type {
  ContextGraphFinalizedAbsenceDetailCode,
  RegisteredContextGraphAuthority,
} from './registered-context-graph-authority.js';

export {
  contextGraphReadAuthorityDependencyOf,
  type ContextGraphReadAuthorityDependency,
} from './context-graph-authority-dependency.js';

export type ContextGraphReadAuthorityOutcome = 'allowed' | 'denied' | 'unavailable';

export type ContextGraphReadAuthoritySource =
  | 'system'
  | 'registered-chain'
  | 'rfc64-private'
  | 'rfc64-public'
  | 'legacy-local';

interface ContextGraphReadAuthorityDecisionFields {
  source: ContextGraphReadAuthoritySource;
  reason: string;
  metadataBootstrap: 'eligible' | 'forbidden';
  onChainId?: bigint;
  /**
   * Subscription bootstrap's canonical read established source-qualified VM
   * non-applicability AND allowed the caller. A legacy 'unregistered' read
   * fallback or a missing id cannot establish it. Transient, never persisted.
   */
  registration?: 'unregistered';
}

/** Authoritative grants and refusals cannot convey contradictory scope. */
export type SettledContextGraphReadAuthorityDecision = ContextGraphReadAuthorityDecisionFields & (
  | { outcome: 'allowed'; grantScope: 'public' | 'caller' | 'node' }
  | { outcome: 'denied'; grantScope: 'none' }
);

/** No authority source could answer; `dependency` says which one could not. */
export interface UnavailableContextGraphReadAuthorityDecision extends ContextGraphReadAuthorityDecisionFields {
  outcome: 'unavailable';
  dependency: ContextGraphReadAuthorityDependency;
  /** The registered authority's classified detail, where it names one; for diagnostics only. */
  detailCode?: ContextGraphFinalizedAbsenceDetailCode;
}

export type ContextGraphReadAuthorityDecision =
  | SettledContextGraphReadAuthorityDecision
  | UnavailableContextGraphReadAuthorityDecision;

/** Caller admission is distinct from a node-scoped graph grant. */
export type ContextGraphCallerReadAdmission =
  | { readonly outcome: 'admitted'; readonly decision: Extract<SettledContextGraphReadAuthorityDecision, { outcome: 'allowed' }> }
  | { readonly outcome: 'refused'; readonly decision: SettledContextGraphReadAuthorityDecision }
  | { readonly outcome: 'unavailable'; readonly decision: UnavailableContextGraphReadAuthorityDecision };

export function admitContextGraphReadCaller(
  decision: ContextGraphReadAuthorityDecision,
  callerAgentAddress: string | undefined,
): ContextGraphCallerReadAdmission {
  if (decision.outcome === 'unavailable') return { outcome: 'unavailable', decision };
  if (decision.outcome === 'denied' || (callerAgentAddress !== undefined
    && decision.grantScope !== 'caller' && decision.grantScope !== 'public')) {
    return { outcome: 'refused', decision };
  }
  return { outcome: 'admitted', decision };
}

interface ScopedContextGraphQueryReadAuthorityInput {
  contextGraphId: string;
  view?: string;
  callerAgentAddress?: string;
  targetsSharedMemory: boolean;
  signal?: AbortSignal;
  resolveAuthority(contextGraphId: string, options: {
    callerAgentAddress?: string;
    allowSubscriptionFallback?: boolean;
    signal?: AbortSignal;
    authorityReadMode: 'finalized-index';
  }): Promise<ContextGraphReadAuthorityDecision>;
  isLocalFirstUnregistered(contextGraphId: string): Promise<boolean>;
  readCurrentBinding(contextGraphId: string): { onChainId?: string; pendingMeta?: boolean } | undefined;
}

/** A local draft read does not grant general graph or shared-memory admission. */
export async function resolveScopedContextGraphQueryReadAuthority(
  input: ScopedContextGraphQueryReadAuthorityInput,
): Promise<ContextGraphReadAuthorityDecision> {
  const authority = await withRpcUsageSite(CONTEXT_GRAPH_AUTHORITY_RPC_SITES.query, () => (
    input.resolveAuthority(input.contextGraphId, {
      callerAgentAddress: input.callerAgentAddress,
      allowSubscriptionFallback: input.targetsSharedMemory ? false : undefined,
      signal: input.signal,
      authorityReadMode: 'finalized-index',
    })
  ));
  if (
    input.view === 'working-memory'
    && authority.outcome === 'denied'
    && authority.source === 'legacy-local'
    && authority.reason === 'no-read-authority'
    && await input.isLocalFirstUnregistered(input.contextGraphId)
    && input.readCurrentBinding(input.contextGraphId)?.onChainId === undefined
    && input.readCurrentBinding(input.contextGraphId)?.pendingMeta !== true
  ) {
    return { ...authority, outcome: 'allowed', grantScope: input.callerAgentAddress ? 'caller' : 'node', reason: 'local-first-working-memory-owner' };
  }
  return authority;
}

export const CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE_CODE =
  'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE' as const;

/**
 * Scoped queries must preserve the distinction between an authoritative deny
 * and an authority source that could not answer. The daemon recognizes the
 * stable code structurally so this internal error does not become part of the
 * public agent package surface.
 */
export class ContextGraphReadAuthorityUnavailableError extends Error {
  readonly code = CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE_CODE;
  readonly retryable = true;
  readonly contextGraphId: string;
  readonly source: ContextGraphReadAuthoritySource;
  readonly reason: string;
  readonly dependency: ContextGraphReadAuthorityDependency;
  readonly detailCode?: ContextGraphFinalizedAbsenceDetailCode;

  constructor(
    contextGraphId: string,
    decision: Pick<UnavailableContextGraphReadAuthorityDecision, 'source' | 'reason' | 'dependency' | 'detailCode'>,
  ) {
    super(
      `Context Graph read authority is unavailable for "${contextGraphId}" `
      + `(${decision.source}/${decision.reason}/${decision.dependency})`,
    );
    this.name = 'ContextGraphReadAuthorityUnavailableError';
    this.contextGraphId = contextGraphId;
    this.source = decision.source;
    this.reason = decision.reason;
    this.dependency = decision.dependency;
    if (decision.detailCode !== undefined) this.detailCode = decision.detailCode;
  }
}

export interface ContextGraphReadAuthorityInput {
  includeReadEvidence?: boolean;
  signal?: AbortSignal;
  contextGraphId: string;
  callerAgentAddress?: string;
  allowSubscriptionFallback: boolean;
  isSystemContextGraph: boolean;
  getPeerId(): string;
  getAllowedPeers(): Promise<string[] | null>;
  getRegisteredAuthority(): Promise<RegisteredContextGraphAuthority>;
  isAgentAllowed(agentAddress: string | undefined, roster: readonly string[]): boolean;
  hasLocalAgentInRoster(roster: readonly string[]): boolean;
  resolveRfc64PrivateRoster(): readonly string[] | null | undefined;
  rfc64LocalAgentAddress?: string;
  defaultAgentAddress?: string;
  hasAcceptedRfc64PublicPolicy: boolean;
  isPendingMetadata: boolean;
  isPrivateLocalGraph(): Promise<boolean>;
  getLocalAgentGate(): Promise<string[] | null>;
  getLegacyParticipants(): Promise<string[] | null>;
  hasLegacySubscription: boolean;
  getLocalIdentityId(): Promise<bigint>;
}

function allowedDecision(
  fields: ContextGraphReadAuthorityDecisionFields & { grantScope: 'public' | 'caller' | 'node' },
): SettledContextGraphReadAuthorityDecision {
  return { ...fields, outcome: 'allowed' };
}

function deniedDecision(
  fields: Omit<ContextGraphReadAuthorityDecisionFields, 'metadataBootstrap'> & {
    metadataBootstrap?: ContextGraphReadAuthorityDecisionFields['metadataBootstrap'];
  },
): SettledContextGraphReadAuthorityDecision {
  return { ...fields, outcome: 'denied', grantScope: 'none', metadataBootstrap: fields.metadataBootstrap ?? 'forbidden' };
}

/** The one way to build an unavailable decision, so every one names its dependency. */
export function unavailableContextGraphReadAuthorityDecision(
  source: ContextGraphReadAuthoritySource,
  reason: string,
  dependency: ContextGraphReadAuthorityDependency,
  onChainId?: bigint,
  detailCode?: ContextGraphFinalizedAbsenceDetailCode,
): UnavailableContextGraphReadAuthorityDecision {
  return {
    outcome: 'unavailable',
    source,
    reason,
    metadataBootstrap: 'eligible',
    ...(onChainId === undefined ? {} : { onChainId }),
    dependency,
    ...(detailCode === undefined ? {} : { detailCode }),
  };
}

const unavailable = unavailableContextGraphReadAuthorityDecision;

export async function resolveContextGraphReadAuthorityDecision(
  input: ContextGraphReadAuthorityInput,
): Promise<ContextGraphReadAuthorityDecision> {
  return (await resolveContextGraphReadAuthorityResolution(input)).decision;
}

/** Internal combined result; ordinary scoped-read decisions keep their shape. */
export type ContextGraphReadEvidence =
  | { authority: 'registered-chain'; accessPolicy: 'private' | 'public'; onChainId: bigint }
  | { authority: Exclude<ContextGraphReadAuthoritySource, 'registered-chain'>; accessPolicy: 'private' | 'public'; onChainId: null };

export interface ContextGraphReadAuthorityResolution {
  evidence?: ContextGraphReadEvidence;
  decision: ContextGraphReadAuthorityDecision;
  registration?: 'unregistered';
}

/** Authorize and derive applicability from one canonical registration read. */
export async function resolveContextGraphReadAuthorityResolution(
  input: ContextGraphReadAuthorityInput,
): Promise<ContextGraphReadAuthorityResolution> {
  // Cancellation always rejects with the caller's reason at this boundary;
  // domain-error classification below applies only to active requests.
  input.signal?.throwIfAborted();
  try {
    return await resolveActiveContextGraphReadAuthority(input);
  } finally {
    input.signal?.throwIfAborted();
  }
}

async function resolveActiveContextGraphReadAuthority(
  input: ContextGraphReadAuthorityInput,
): Promise<ContextGraphReadAuthorityResolution> {
  if (input.isSystemContextGraph) {
    return {
      decision: allowedDecision({ source: 'system', reason: 'system-context-graph', metadataBootstrap: 'eligible', grantScope: 'public' }),
      ...(input.includeReadEvidence ? { evidence: { authority: 'system', accessPolicy: 'public', onChainId: null } as const } : {}),
    };
  }

  let registeredAuthority: RegisteredContextGraphAuthority;
  try {
    registeredAuthority = await readQueryAuthorityDependency(input.signal, () => input.getRegisteredAuthority());
  } catch (error) {
    return {
      decision: unavailable(
        'registered-chain',
        'registered-authority-error',
        contextGraphReadAuthorityDependencyOf(error),
      ),
    };
  }
  if (input.includeReadEvidence && registeredAuthority.kind === 'unavailable'
    && 'inactive' in registeredAuthority && registeredAuthority.inactive) {
    return { decision: deniedDecision({ source: 'registered-chain', reason: 'inactive-or-absent',
      onChainId: registeredAuthority.onChainId }) };
  }
  const authority = await resolveReadAuthorityFromRegistration(input, registeredAuthority);
  let evidence: ContextGraphReadEvidence | undefined;
  if (input.includeReadEvidence && authority.outcome === 'allowed') {
    if (registeredAuthority.kind === 'public' || registeredAuthority.kind === 'private') {
      evidence = { authority: 'registered-chain', accessPolicy: registeredAuthority.kind, onChainId: registeredAuthority.onChainId };
    } else if (registeredAuthority.kind === 'unregistered' && authority.source !== 'registered-chain') {
      // The only legacy public decision is the non-private branch below.
      const accessPolicy = authority.source === 'rfc64-public' || authority.reason === 'local-public' ? 'public' : 'private';
      evidence = { authority: authority.source, accessPolicy, onChainId: null };
    }
  }
  return {
    decision: authority,
    ...(evidence ? { evidence } : {}),
    ...(authority.outcome === 'allowed'
      && registeredAuthority.kind === 'unregistered'
      && registeredAuthority.unregisteredEvidence !== undefined
      ? { registration: 'unregistered' as const }
      : {}),
  };
}

async function resolveReadAuthorityFromRegistration(
  input: ContextGraphReadAuthorityInput,
  registeredAuthority: RegisteredContextGraphAuthority,
): Promise<ContextGraphReadAuthorityDecision> {
  if (registeredAuthority.kind === 'unavailable') {
    return unavailable(
      'registered-chain',
      registeredAuthority.reason,
      registeredContextGraphAuthorityUnavailableDependency(registeredAuthority),
      registeredAuthority.onChainId,
      'detailCode' in registeredAuthority ? registeredAuthority.detailCode : undefined,
    );
  }
  if (registeredAuthority.kind === 'public') {
    return allowedDecision({ source: 'registered-chain', reason: 'chain-public', onChainId: registeredAuthority.onChainId, metadataBootstrap: 'eligible', grantScope: 'public' });
  }
  if (registeredAuthority.kind === 'private') {
    const onChainAgents = registeredAuthority.participantAgents;
    const agentAllowed = input.callerAgentAddress
      ? input.isAgentAllowed(input.callerAgentAddress, onChainAgents)
      : input.hasLocalAgentInRoster(onChainAgents);
    if (!agentAllowed) {
      return deniedDecision({ source: 'registered-chain', reason: 'agent-not-in-chain-roster', onChainId: registeredAuthority.onChainId });
    }
    let allowedPeers: string[] | null;
    try {
      allowedPeers = await readQueryAuthorityDependency(input.signal, () => input.getAllowedPeers());
    } catch (error) {
      return unavailable(
        'registered-chain',
        'peer-authority-unavailable',
        contextGraphReadAuthorityDependencyOf(error),
        registeredAuthority.onChainId,
      );
    }
    if (allowedPeers !== null && !allowedPeers.includes(input.getPeerId())) {
      return deniedDecision({ source: 'registered-chain', reason: 'local-peer-not-allowed', onChainId: registeredAuthority.onChainId });
    }
    return allowedDecision({ source: 'registered-chain', reason: 'chain-participant', onChainId: registeredAuthority.onChainId, metadataBootstrap: 'eligible', grantScope: input.callerAgentAddress ? 'caller' : 'node' });
  }

  const approvedPrivateReplica = registeredAuthority.approvedPrivateReplicaAuthority;
  const rfc64Roster = approvedPrivateReplica?.memberAddresses
    ?? input.resolveRfc64PrivateRoster();
  if (rfc64Roster !== undefined) {
    if (rfc64Roster === null) {
      return deniedDecision({ source: 'rfc64-private', reason: 'invalid-private-policy-roster' });
    }
    const effectiveCaller = input.callerAgentAddress
      ?? approvedPrivateReplica?.approvedAgentAddress
      ?? input.rfc64LocalAgentAddress
      ?? input.defaultAgentAddress;
    return input.isAgentAllowed(effectiveCaller, rfc64Roster)
      ? allowedDecision({ source: 'rfc64-private', reason: 'rfc64-participant', metadataBootstrap: 'eligible', grantScope: input.callerAgentAddress ? 'caller' : 'node' })
      : deniedDecision({ source: 'rfc64-private', reason: 'agent-not-in-rfc64-roster' });
  }
  if (input.hasAcceptedRfc64PublicPolicy) {
    return allowedDecision({ source: 'rfc64-public', reason: 'accepted-public-policy', metadataBootstrap: 'eligible', grantScope: 'public' });
  }

  // A durable join approval may restore a minimal subscription row before its
  // authenticated private definition arrives. Absence of that metadata is not
  // proof the graph is public, so the legacy local-public fallback must remain
  // closed during this bootstrap window.
  if (input.isPendingMetadata) {
    return unavailable('legacy-local', 'pending-authoritative-metadata', 'local-state');
  }

  let isPrivate: boolean;
  try {
    isPrivate = await readQueryAuthorityDependency(input.signal, () => input.isPrivateLocalGraph());
  } catch (error) {
    return unavailable('legacy-local', 'local-access-policy-unavailable', contextGraphReadAuthorityDependencyOf(error));
  }
  if (!isPrivate) return allowedDecision({ source: 'legacy-local', reason: 'local-public', metadataBootstrap: 'eligible', grantScope: 'public' });

  let allowedPeers: string[] | null;
  try {
    allowedPeers = await readQueryAuthorityDependency(input.signal, () => input.getAllowedPeers());
  } catch (error) {
    return unavailable('legacy-local', 'peer-authority-unavailable', contextGraphReadAuthorityDependencyOf(error));
  }

  let agentGateAddresses: string[] | null;
  try {
    agentGateAddresses = await readQueryAuthorityDependency(input.signal, () => input.getLocalAgentGate());
  } catch (error) {
    return unavailable('legacy-local', 'local-agent-authority-unavailable', contextGraphReadAuthorityDependencyOf(error));
  }
  const agentGateAllowed = agentGateAddresses === null
    ? false
    : input.callerAgentAddress
      ? input.isAgentAllowed(input.callerAgentAddress, agentGateAddresses)
      : input.hasLocalAgentInRoster(agentGateAddresses);

  if (agentGateAddresses !== null && allowedPeers !== null) {
    return allowedPeers.includes(input.getPeerId()) && agentGateAllowed
      ? allowedDecision({ source: 'legacy-local', reason: 'local-agent-and-peer-allowlist', metadataBootstrap: 'eligible', grantScope: input.callerAgentAddress ? 'caller' : 'node' })
      : deniedDecision({ source: 'legacy-local', reason: 'local-agent-or-peer-not-allowed' });
  }
  if (agentGateAddresses !== null) {
    return agentGateAllowed
      ? allowedDecision({ source: 'legacy-local', reason: 'local-agent-allowlist', metadataBootstrap: 'eligible', grantScope: input.callerAgentAddress ? 'caller' : 'node' })
      : deniedDecision({ source: 'legacy-local', reason: 'local-agent-not-allowed' });
  }

  let participants: string[] | null;
  try {
    participants = await readQueryAuthorityDependency(input.signal, () => input.getLegacyParticipants());
  } catch (error) {
    return unavailable(
      'legacy-local',
      'legacy-participant-authority-unavailable',
      contextGraphReadAuthorityDependencyOf(error),
    );
  }
  if ((!participants || participants.length === 0) && allowedPeers !== null) {
    return allowedPeers.includes(input.getPeerId())
      ? allowedDecision({ source: 'legacy-local', reason: 'legacy-peer-allowlist', metadataBootstrap: 'eligible', grantScope: 'node' })
      : deniedDecision({ source: 'legacy-local', reason: 'legacy-peer-not-allowed' });
  }
  if (!participants || participants.length === 0) {
    return input.allowSubscriptionFallback && input.hasLegacySubscription
      ? allowedDecision({ source: 'legacy-local', reason: 'legacy-subscription', metadataBootstrap: 'eligible', grantScope: 'node' })
      : deniedDecision({ source: 'legacy-local', reason: 'no-read-authority', metadataBootstrap: 'eligible' });
  }
  if (
    input.callerAgentAddress
    && participants.some((participant) => (
      participant.toLowerCase() === input.callerAgentAddress!.toLowerCase()
    ))
  ) {
    return allowedDecision({ source: 'legacy-local', reason: 'legacy-caller-participant', metadataBootstrap: 'eligible', grantScope: 'caller' });
  }
  if (
    input.defaultAgentAddress
    && participants.some((participant) => (
      participant.toLowerCase() === input.defaultAgentAddress!.toLowerCase()
    ))
  ) {
    return allowedDecision({ source: 'legacy-local', reason: 'legacy-local-agent-participant', metadataBootstrap: 'eligible', grantScope: 'node' });
  }

  let localIdentityId = 0n;
  try {
    localIdentityId = await readQueryAuthorityDependency(input.signal, () => input.getLocalIdentityId());
  } catch {
    // Preserve the legacy decision: identity lookup failure does not turn a
    // positive participant or peer fact into a denial, but supplies no allow.
  }
  if (localIdentityId > 0n && participants.includes(String(localIdentityId))) {
    return allowedDecision({ source: 'legacy-local', reason: 'legacy-local-identity-participant', metadataBootstrap: 'eligible', grantScope: 'node' });
  }
  if (allowedPeers?.includes(input.getPeerId())) {
    return allowedDecision({ source: 'legacy-local', reason: 'legacy-peer-invitation', metadataBootstrap: 'eligible', grantScope: 'node' });
  }
  if (
    localIdentityId === 0n
    && input.allowSubscriptionFallback
    && input.hasLegacySubscription
  ) {
    return allowedDecision({ source: 'legacy-local', reason: 'legacy-edge-subscription', metadataBootstrap: 'eligible', grantScope: 'node' });
  }
  return deniedDecision({ source: 'legacy-local', reason: 'legacy-participant-not-allowed' });
}
