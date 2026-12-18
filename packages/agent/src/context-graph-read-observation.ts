// SPDX-License-Identifier: Apache-2.0
import { resolveWithinAbort } from '@origintrail-official/dkg-core';
import type { DKGAgent } from './dkg-agent.js';
import {
  admitContextGraphReadCaller, confirmExplicitLegacyPolicy,
  unavailableContextGraphReadAuthorityDecision as unavailable,
  type ContextGraphReadEvidence,
  type UnavailableContextGraphReadAuthorityDecision,
} from './context-graph-read-authority.js';
import { isApprovedMemberDelegationExpiryActive } from './context-graph-member-proof.js';
import { holdsReadAccessGraph } from './unheld-context-graph-read.js';

type Grant = { outcome: 'ok' } & ContextGraphReadEvidence;
type Observation = Grant | { outcome: 'refused' } | UnavailableContextGraphReadAuthorityDecision;

export function readObservationUnavailable() {
  return unavailable('registered-chain', 'authority-unavailable', 'unknown');
}

/** A strict observation uses live membership and checks the policy on the granting path. */
export async function observeCallerReadAccess(
  agent: DKGAgent, id: string, caller: string, signal: AbortSignal,
): Promise<Observation> {
  const admission = await resolveWithinAbort(async () => {
    const grant = await agent.resolveCallerReadEvidence(id, caller, signal);
    signal.throwIfAborted();
    if (grant.outcome === 'unavailable') {
      if (grant.confirmedRegistrationAbsence && !await holdsReadAccessGraph(agent, id, signal)) {
        return { outcome: 'refused' as const };
      }
      return { outcome: 'unavailable' as const, decision: grant };
    }
    const result = admitContextGraphReadCaller(grant, caller);
    if (result.outcome === 'admitted' && result.decision.source !== 'system'
      && !await holdsReadAccessGraph(agent, id, signal)) return { outcome: 'refused' as const };
    return result;
  }, signal).catch(() => null);
  if (!admission || signal.aborted) return readObservationUnavailable();
  if (admission.outcome === 'unavailable') return admission.decision;
  if (admission.outcome === 'refused') return { outcome: 'refused' };
  const grant = admission.decision;
  if (grant.source === 'rfc64-private' && grant.replicaExpiry !== undefined
    && !isApprovedMemberDelegationExpiryActive(grant.replicaExpiry)) {
    return unavailable('rfc64-private', 'replica-delegation-expired', 'local-state');
  }
  if (grant.accessPolicy !== 'public' && grant.accessPolicy !== 'private') return readObservationUnavailable();
  const evidence: ContextGraphReadEvidence = grant.source === 'registered-chain'
    ? { authority: grant.source, onChainId: grant.onChainId, accessPolicy: grant.accessPolicy }
    : { authority: grant.source, onChainId: null, accessPolicy: grant.accessPolicy };
  if (evidence.authority === 'registered-chain' && (typeof evidence.onChainId !== 'bigint' || evidence.onChainId <= 0n || evidence.onChainId >= 1n << 256n)) {
    return readObservationUnavailable();
  }
  if (evidence.authority === 'legacy-local') {
    const rejection = await confirmExplicitLegacyPolicy(evidence.accessPolicy, () => agent.getExplicitAccessPolicy(id, { signal }), signal);
    if (rejection) return rejection;
  }
  return { outcome: 'ok', ...evidence };
}

/** Recheck under the same request budget. A refusal takes precedence over an earlier grant. */
export async function checkCallerReadAccess(
  agent: DKGAgent, id: string, caller: string, signal: AbortSignal,
): Promise<Observation> {
  const first = await observeCallerReadAccess(agent, id, caller, signal);
  if (first.outcome !== 'ok') return first;
  const last = await observeCallerReadAccess(agent, id, caller, signal);
  if (last.outcome === 'ok' && (first.accessPolicy !== last.accessPolicy
    || first.authority !== last.authority || first.onChainId !== last.onChainId)) {
    return readObservationUnavailable();
  }
  return last;
}
