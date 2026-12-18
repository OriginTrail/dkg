// SPDX-License-Identifier: Apache-2.0
import { resolveWithinAbort } from '@origintrail-official/dkg-core';
import type { DKGAgent } from './dkg-agent.js';
import {
  admitContextGraphReadCaller,
  unavailableContextGraphReadAuthorityDecision as unavailable,
  type ContextGraphReadEvidence,
  type UnavailableContextGraphReadAuthorityDecision,
} from './context-graph-read-authority.js';
import { denyUnheldContextGraphRead } from './unheld-context-graph-read.js';

type Grant = { outcome: 'ok' } & ContextGraphReadEvidence;
type Observation = Grant | { outcome: 'refused' } | UnavailableContextGraphReadAuthorityDecision;

export function readObservationUnavailable() {
  return unavailable('registered-chain', 'authority-unavailable', 'unknown');
}

/** A strict observation uses live membership and checks the policy on the granting path. */
export async function observeCallerReadAccess(
  agent: DKGAgent, id: string, caller: string, signal: AbortSignal,
): Promise<Observation> {
  const resolved = await resolveWithinAbort(async () => {
    const grant = await agent.resolveCallerReadEvidence(id, caller, signal);
    signal.throwIfAborted();
    const held = await denyUnheldContextGraphRead(agent, id, grant, {
      accessDenied: 'error', signal, requireRegisteredHolding: true,
    });
    return { admission: admitContextGraphReadCaller(held, caller), grant };
  }, signal).catch(() => null);
  if (!resolved || signal.aborted) return readObservationUnavailable();
  const { admission, grant } = resolved;
  if (admission.outcome === 'unavailable') return admission.decision;
  if (admission.outcome === 'refused') return { outcome: 'refused' };
  if (grant.outcome !== 'allowed' || (grant.accessPolicy !== 'public' && grant.accessPolicy !== 'private')) {
    return readObservationUnavailable();
  }
  const evidence: ContextGraphReadEvidence = grant.source === 'registered-chain'
    ? { authority: grant.source, onChainId: grant.onChainId, accessPolicy: grant.accessPolicy }
    : { authority: grant.source, onChainId: null, accessPolicy: grant.accessPolicy };
  if (evidence.authority === 'registered-chain' && (typeof evidence.onChainId !== 'bigint' || evidence.onChainId <= 0n)) {
    return readObservationUnavailable();
  }
  if (evidence.authority === 'legacy-local') {
    const explicit = await resolveWithinAbort(
      () => agent.getExplicitAccessPolicy(id, { signal }), signal,
    ).catch(() => null);
    if (signal.aborted || explicit !== evidence.accessPolicy) {
      return unavailable(evidence.authority, 'local-access-policy-unavailable', 'local-state');
    }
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
