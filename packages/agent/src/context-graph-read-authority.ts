// SPDX-License-Identifier: Apache-2.0

/**
 * Typed context-graph read-authority resolution.
 *
 * This module owns precedence between the registered-chain authority, RFC-64
 * activation policy, and legacy local metadata. Callers that only need a
 * boolean can adapt `outcome === 'allowed'`; recovery and diagnostics retain
 * the distinction between an authoritative denial and unavailable authority.
 */

import { deriveLegacyGate, type ContextGraphAgentGateAuthorityInput } from './internal/context-graph-authority/context-graph-agent-gate-authority.js';
import { privateRosterGuard } from './rfc64/private-read-roster-v1.js';
import { resolveWithinAbort } from '@origintrail-official/dkg-core';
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
  confirmedRegistrationAbsence?: true;
  /** The registered authority's classified detail, where it names one; for diagnostics only. */
  detailCode?: ContextGraphFinalizedAbsenceDetailCode;
}

export type ContextGraphReadAuthorityDecision =
  | SettledContextGraphReadAuthorityDecision
  | UnavailableContextGraphReadAuthorityDecision;

/** Caller admission is distinct from a node-scoped graph grant. */
type AllowedRead = Extract<SettledContextGraphReadAuthorityDecision, { outcome: 'allowed' }>;
export type ContextGraphCallerReadAdmission<T extends AllowedRead = AllowedRead> =
  | { readonly outcome: 'admitted'; readonly decision: T }
  | { readonly outcome: 'refused'; readonly decision: SettledContextGraphReadAuthorityDecision }
  | { readonly outcome: 'unavailable'; readonly decision: UnavailableContextGraphReadAuthorityDecision };

export function admitContextGraphReadCaller(
  decision: NativeReadOutcome, callerAgentAddress: string | undefined,
): ContextGraphCallerReadAdmission<Extract<NativeReadOutcome, { outcome: 'allowed' }>>;
export function admitContextGraphReadCaller(
  decision: ContextGraphReadAuthorityDecision, callerAgentAddress: string | undefined,
): ContextGraphCallerReadAdmission;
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

type GrantFields = Omit<ContextGraphReadAuthorityDecisionFields, 'source' | 'onChainId'> &
  ({ grantScope: 'public'; accessPolicy: 'public' } | { grantScope: 'caller' | 'node'; accessPolicy: 'private' }) & (
    | { source: 'registered-chain'; onChainId: bigint; authorityBlock?: import('./registered-context-graph-authority.js').RegisteredAuthorityBlock }
    | { source: 'system' | 'rfc64-public'; accessPolicy: 'public' }
    | { source: 'rfc64-private'; accessPolicy: 'private'; replicaExpiry?: number | null; rosterCurrent?: () => boolean }
    | { source: 'legacy-local'; legacyGateCurrent?: () => boolean }
  );

function grant(fields: GrantFields) {
  return { ...fields, outcome: 'allowed' as const };
}

export type NativeReadOutcome =
  | (ReturnType<typeof grant> & { registration?: 'unregistered'; privateGateCurrent?: () => boolean })
  | Exclude<ContextGraphReadAuthorityDecision, { outcome: 'allowed' }>;

// Peer admission and replica approval may change while holdings are
// loading. Carry only a synchronous check, never the approval itself.
export function capturePrivateReadGate(
  id: string, peerCurrent: () => boolean, approvals: ReadonlyMap<string, string>,
  meta: { readContextGraphAuthorityFactsRevision(id: string): string },
) {
  const approval = approvals?.get(id);
  const revision = meta.readContextGraphAuthorityFactsRevision?.(id);
  const replicaCurrent = () => approvals?.get(id) === approval
    && meta.readContextGraphAuthorityFactsRevision?.(id) === revision;
  return (result: NativeReadOutcome): NativeReadOutcome => {
    if (result.outcome !== 'allowed' || result.accessPolicy !== 'private') return result;
    const gate = result.source === 'registered-chain' ? peerCurrent : replicaCurrent;
    const roster = result.source === 'rfc64-private' ? result.rosterCurrent : undefined;
    return { ...result, privateGateCurrent: roster ? () => gate() && roster() : gate };
  };
}

// Ordinary legacy reads can use inferred privacy. A strict read must
// independently confirm its granted policy after caller and possession checks.
export async function confirmExplicitLegacyPolicy(
  expected: 'public' | 'private', read: () => Promise<unknown>, signal: AbortSignal,
): Promise<UnavailableContextGraphReadAuthorityDecision | undefined> {
  const explicit = await resolveWithinAbort(read, signal).catch(() => null);
  if (signal.aborted || explicit !== expected) {
    return unavailableContextGraphReadAuthorityDecision('legacy-local', 'local-access-policy-unavailable', 'local-state');
  }
}

function deniedDecision(
  fields: Omit<ContextGraphReadAuthorityDecisionFields, 'metadataBootstrap'> & {
    metadataBootstrap?: ContextGraphReadAuthorityDecisionFields['metadataBootstrap'];
  },
): Extract<SettledContextGraphReadAuthorityDecision, { outcome: 'denied' }> {
  return { ...fields, outcome: 'denied', grantScope: 'none', metadataBootstrap: fields.metadataBootstrap ?? 'forbidden' };
}

/** The one way to build an unavailable decision, so every one names its dependency. */
export function unavailableContextGraphReadAuthorityDecision(
  source: ContextGraphReadAuthoritySource,
  reason: string,
  dependency: ContextGraphReadAuthorityDependency,
  onChainId?: bigint,
  detailCode?: ContextGraphFinalizedAbsenceDetailCode,
  confirmedRegistrationAbsence?: true,
): UnavailableContextGraphReadAuthorityDecision {
  return {
    outcome: 'unavailable',
    source,
    reason,
    metadataBootstrap: 'eligible',
    ...(onChainId === undefined ? {} : { onChainId }),
    dependency,
    ...(detailCode === undefined ? {} : { detailCode }),
    ...(confirmedRegistrationAbsence ? { confirmedRegistrationAbsence } : {}),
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
  | { authority: 'registered-chain'; accessPolicy: 'private' | 'public'; onChainId: bigint; authorityBlock?: import('./registered-context-graph-authority.js').RegisteredAuthorityBlock }
  | { authority: Exclude<ContextGraphReadAuthoritySource, 'registered-chain'>; accessPolicy: 'private' | 'public'; onChainId: null };

export interface ContextGraphReadAuthorityResolution {
  decision: ContextGraphReadAuthorityDecision;
  registration?: 'unregistered';
}

/** Authorize and derive applicability from one canonical registration read. */
export async function resolveContextGraphReadAuthorityResolution(
  input: ContextGraphReadAuthorityInput,
): Promise<ContextGraphReadAuthorityResolution> {
  const result = await resolveNativeReadOutcome(input);
  if (result.outcome !== 'allowed') return { decision: result };
  const { accessPolicy: _policy, registration, replicaExpiry: _expiry, ...decision } =
    { replicaExpiry: undefined, ...result };
  return registration ? { decision, registration } : { decision };
}

type NativeInput = Omit<ContextGraphReadAuthorityInput, 'getRegisteredAuthority'> & {
  /** Strict caller evidence cannot use node-only roster grants. */
  callerLegacy?: Pick<ContextGraphAgentGateAuthorityInput, 'getLegacyMeta' | 'getSubscriptionAgents'> & {
    sources(): Pick<ContextGraphReadAuthorityInput, 'resolveRfc64PrivateRoster' | 'hasAcceptedRfc64PublicPolicy' | 'isPendingMetadata'>;
  };
  getRegisteredAuthority(): Promise<RegisteredContextGraphAuthority | { kind: 'inactive'; onChainId: bigint }>;
};

export async function resolveNativeReadOutcome(
  input: NativeInput,
): Promise<NativeReadOutcome> {
  input.signal?.throwIfAborted();
  try {
    if (input.isSystemContextGraph) {
      return grant({ source: 'system', accessPolicy: 'public', reason: 'system-context-graph',
        metadataBootstrap: 'eligible', grantScope: 'public' });
    }
    let authority: Awaited<ReturnType<NativeInput['getRegisteredAuthority']>>;
    try {
      authority = await readQueryAuthorityDependency(input.signal, () => input.getRegisteredAuthority());
    } catch (error) {
      return unavailable('registered-chain', 'registered-authority-error', contextGraphReadAuthorityDependencyOf(error));
    }
    if (authority.kind === 'inactive') {
      return deniedDecision({ source: 'registered-chain', reason: 'inactive-or-absent', onChainId: authority.onChainId });
    }
    const result = await resolveReadAuthorityFromRegistration(input, authority);
    if (result.outcome === 'allowed' && authority.kind === 'unregistered' && authority.unregisteredEvidence !== undefined) {
      return { ...result, registration: 'unregistered' };
    }
    return result;
  } finally {
    input.signal?.throwIfAborted();
  }
}

/** The same precedence applies when a legacy gate is rechecked after I/O. */
export function selectUnregisteredReadSource(
  input: Pick<ContextGraphReadAuthorityInput, 'resolveRfc64PrivateRoster' | 'hasAcceptedRfc64PublicPolicy' | 'isPendingMetadata'>,
  registration: Extract<RegisteredContextGraphAuthority, { kind: 'unregistered' }>,
) {
  const replica = registration.approvedPrivateReplicaAuthority;
  const roster = replica?.memberAddresses ?? input.resolveRfc64PrivateRoster();
  if (roster !== undefined) return { kind: 'private', roster, replica } as const;
  if (input.hasAcceptedRfc64PublicPolicy) return { kind: 'public' } as const;
  if (input.isPendingMetadata) return { kind: 'pending' } as const;
  return { kind: 'legacy' } as const;
}

function registrationUnavailable(registeredAuthority: Extract<RegisteredContextGraphAuthority, { kind: 'unavailable' }>) {
  return unavailable(
    'registered-chain',
    registeredAuthority.reason,
    registeredContextGraphAuthorityUnavailableDependency(registeredAuthority),
    registeredAuthority.onChainId,
    'detailCode' in registeredAuthority ? registeredAuthority.detailCode : undefined,
    'confirmedRegistrationAbsence' in registeredAuthority ? registeredAuthority.confirmedRegistrationAbsence : undefined,
  );
}

async function resolveReadAuthorityFromRegistration(
  input: NativeInput,
  registeredAuthority: RegisteredContextGraphAuthority,
): Promise<ReturnType<typeof grant> | Exclude<ContextGraphReadAuthorityDecision, { outcome: 'allowed' }>> {
  if (registeredAuthority.kind === 'unavailable') return registrationUnavailable(registeredAuthority);
  if (registeredAuthority.kind === 'public') {
    return grant({ source: 'registered-chain', ...(registeredAuthority.authorityBlock && { authorityBlock: registeredAuthority.authorityBlock }), accessPolicy: 'public', reason: 'chain-public', onChainId: registeredAuthority.onChainId, metadataBootstrap: 'eligible', grantScope: 'public' });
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
    return grant({ source: 'registered-chain', ...(registeredAuthority.authorityBlock && { authorityBlock: registeredAuthority.authorityBlock }), accessPolicy: 'private', reason: 'chain-participant', onChainId: registeredAuthority.onChainId, metadataBootstrap: 'eligible', grantScope: input.callerAgentAddress ? 'caller' : 'node' });
  }

  const localSource = selectUnregisteredReadSource(input, registeredAuthority);
  if (localSource.kind === 'private') {
    const { replica: approvedPrivateReplica, roster: rfc64Roster } = localSource;
    const replicaExpiry = approvedPrivateReplica?.delegationExpiresAtMs;
    if (rfc64Roster === null) {
      return deniedDecision({ source: 'rfc64-private', reason: 'invalid-private-policy-roster' });
    }
    const effectiveCaller = input.callerAgentAddress
      ?? approvedPrivateReplica?.approvedAgentAddress
      ?? input.rfc64LocalAgentAddress
      ?? input.defaultAgentAddress;
    return input.isAgentAllowed(effectiveCaller, rfc64Roster)
      ? grant({ source: 'rfc64-private', accessPolicy: 'private', reason: 'rfc64-participant',
        metadataBootstrap: 'eligible', grantScope: input.callerAgentAddress ? 'caller' : 'node',
        ...(input.callerLegacy && !approvedPrivateReplica
          ? { rosterCurrent: privateRosterGuard(rfc64Roster, () => input.resolveRfc64PrivateRoster()) } : {}),
        // A proof missing its deadline cannot be extended across more I/O.
        ...(approvedPrivateReplica ? { replicaExpiry: replicaExpiry === undefined ? 0 : replicaExpiry } : {}),
      })
      : deniedDecision({ source: 'rfc64-private', reason: 'agent-not-in-rfc64-roster' });
  }
  if (localSource.kind === 'public') {
    return grant({ source: 'rfc64-public', accessPolicy: 'public', reason: 'accepted-public-policy', metadataBootstrap: 'eligible', grantScope: 'public' });
  }

  // A durable join approval may restore a minimal subscription row before its
  // authenticated private definition arrives. Absence of that metadata is not
  // proof the graph is public, so the legacy local-public fallback must remain
  // closed during this bootstrap window.
  if (localSource.kind === 'pending') {
    return unavailable('legacy-local', 'pending-authoritative-metadata', 'local-state');
  }

  if (input.callerLegacy) return resolveCallerLegacyRead(input, input.callerLegacy);
  return resolveLegacyRead(input, () => readQueryAuthorityDependency(input.signal, () => input.getLocalAgentGate()),
    (participants, peers) => resolveLegacyNodeFallback(input, participants, peers));
}

type LegacyReadInput = Omit<NativeInput, 'callerLegacy'>;

// resolveCallerReadEvidence retries the entire decision on revision change.
// This path owns the strict gate and cannot reach node-only fallback grants.
// After holdings and explicit policy I/O, the observation checks legacyGateCurrent.
function resolveCallerLegacyRead(input: LegacyReadInput, legacy: NonNullable<NativeInput['callerLegacy']>) {
  return resolveLegacyRead(input, async () => {
    // A registration or accepted policy can supersede legacy metadata
    // while loading it. Recheck precedence before deriving a caller gate.
    const meta = await readQueryAuthorityDependency(input.signal, () => legacy.getLegacyMeta());
    const current = await readQueryAuthorityDependency(input.signal, () => input.getRegisteredAuthority());
    if (current.kind === 'unavailable') return registrationUnavailable(current);
    if (current.kind !== 'unregistered' || selectUnregisteredReadSource(legacy.sources(), current).kind !== 'legacy') {
      return unavailable(current.kind === 'unregistered' ? 'legacy-local' : 'registered-chain',
        'read-authority-changed', 'local-state');
    }
    const gate = deriveLegacyGate(meta, legacy.getSubscriptionAgents());
    return gate.kind === 'available' ? gate.agentAddresses : null;
  }, () => deniedDecision({ source: 'legacy-local', reason: 'legacy-participant-not-allowed' }));
}

async function resolveLegacyRead(
  input: LegacyReadInput,
  loadAgentGate: () => Promise<string[] | null | UnavailableContextGraphReadAuthorityDecision>,
  onMissingCaller: (participants: string[] | null, allowedPeers: string[] | null) => NativeReadOutcome | Promise<NativeReadOutcome>,
): Promise<NativeReadOutcome> {
  let isPrivate: boolean;
  try {
    isPrivate = await readQueryAuthorityDependency(input.signal, () => input.isPrivateLocalGraph());
  } catch (error) {
    return unavailable('legacy-local', 'local-access-policy-unavailable', contextGraphReadAuthorityDependencyOf(error));
  }
  if (!isPrivate) return grant({ source: 'legacy-local', accessPolicy: 'public', reason: 'local-public', metadataBootstrap: 'eligible', grantScope: 'public' });

  let allowedPeers: string[] | null;
  try {
    allowedPeers = await readQueryAuthorityDependency(input.signal, () => input.getAllowedPeers());
  } catch (error) {
    return unavailable('legacy-local', 'peer-authority-unavailable', contextGraphReadAuthorityDependencyOf(error));
  }

  let agentGateAddresses: string[] | null;
  try {
    const gate = await loadAgentGate();
    if (gate !== null && !Array.isArray(gate)) return gate;
    agentGateAddresses = gate;
  } catch (error) {
    if (error instanceof ContextGraphReadAuthorityUnavailableError) {
      return unavailable(error.source, error.reason, error.dependency, undefined, error.detailCode);
    }
    return unavailable('legacy-local', 'local-agent-authority-unavailable', contextGraphReadAuthorityDependencyOf(error));
  }
  const agentGateAllowed = agentGateAddresses === null
    ? false
    : input.callerAgentAddress
      ? input.isAgentAllowed(input.callerAgentAddress, agentGateAddresses)
      : input.hasLocalAgentInRoster(agentGateAddresses);

  if (agentGateAddresses !== null && allowedPeers !== null) {
    return allowedPeers.includes(input.getPeerId()) && agentGateAllowed
      ? grant({ source: 'legacy-local', accessPolicy: 'private', reason: 'local-agent-and-peer-allowlist', metadataBootstrap: 'eligible', grantScope: input.callerAgentAddress ? 'caller' : 'node' })
      : deniedDecision({ source: 'legacy-local', reason: 'local-agent-or-peer-not-allowed' });
  }
  if (agentGateAddresses !== null) {
    return agentGateAllowed
      ? grant({ source: 'legacy-local', accessPolicy: 'private', reason: 'local-agent-allowlist', metadataBootstrap: 'eligible', grantScope: input.callerAgentAddress ? 'caller' : 'node' })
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
  if (
    input.callerAgentAddress
    && participants?.some((participant) => (
      participant.toLowerCase() === input.callerAgentAddress!.toLowerCase()
    ))
  ) {
    return grant({ source: 'legacy-local', accessPolicy: 'private', reason: 'legacy-caller-participant', metadataBootstrap: 'eligible', grantScope: 'caller' });
  }
  return onMissingCaller(participants, allowedPeers);
}

async function resolveLegacyNodeFallback(
  input: LegacyReadInput, participants: string[] | null, allowedPeers: string[] | null,
): Promise<NativeReadOutcome> {
  if ((!participants || participants.length === 0) && allowedPeers !== null) {
    return allowedPeers.includes(input.getPeerId())
      ? grant({ source: 'legacy-local', accessPolicy: 'private', reason: 'legacy-peer-allowlist', metadataBootstrap: 'eligible', grantScope: 'node' })
      : deniedDecision({ source: 'legacy-local', reason: 'legacy-peer-not-allowed' });
  }
  if (!participants || participants.length === 0) {
    return input.allowSubscriptionFallback && input.hasLegacySubscription
      ? grant({ source: 'legacy-local', accessPolicy: 'private', reason: 'legacy-subscription', metadataBootstrap: 'eligible', grantScope: 'node' })
      : deniedDecision({ source: 'legacy-local', reason: 'no-read-authority', metadataBootstrap: 'eligible' });
  }
  if (
    input.defaultAgentAddress
    && participants.some((participant) => (
      participant.toLowerCase() === input.defaultAgentAddress!.toLowerCase()
    ))
  ) {
    return grant({ source: 'legacy-local', accessPolicy: 'private', reason: 'legacy-local-agent-participant', metadataBootstrap: 'eligible', grantScope: 'node' });
  }

  let localIdentityId = 0n;
  try {
    localIdentityId = await readQueryAuthorityDependency(input.signal, () => input.getLocalIdentityId());
  } catch {
    // Preserve the legacy decision: identity lookup failure does not turn a
    // positive participant or peer fact into a denial, but supplies no allow.
  }
  if (localIdentityId > 0n && participants.includes(String(localIdentityId))) {
    return grant({ source: 'legacy-local', accessPolicy: 'private', reason: 'legacy-local-identity-participant', metadataBootstrap: 'eligible', grantScope: 'node' });
  }
  if (allowedPeers?.includes(input.getPeerId())) {
    return grant({ source: 'legacy-local', accessPolicy: 'private', reason: 'legacy-peer-invitation', metadataBootstrap: 'eligible', grantScope: 'node' });
  }
  if (
    localIdentityId === 0n
    && input.allowSubscriptionFallback
    && input.hasLegacySubscription
  ) {
    return grant({ source: 'legacy-local', accessPolicy: 'private', reason: 'legacy-edge-subscription', metadataBootstrap: 'eligible', grantScope: 'node' });
  }
  return deniedDecision({ source: 'legacy-local', reason: 'legacy-participant-not-allowed' });
}
