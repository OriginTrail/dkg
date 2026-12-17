// SPDX-License-Identifier: Apache-2.0
import { resolveWithinAbort } from '@origintrail-official/dkg-core';
import type { DKGAgent } from './dkg-agent.js';
import {
  admitContextGraphReadCaller,
  unavailableContextGraphReadAuthorityDecision as unavailable,
  type ContextGraphReadAuthoritySource,
  type UnavailableContextGraphReadAuthorityDecision,
} from './context-graph-read-authority.js';
import { denyUnheldContextGraphRead } from './unheld-context-graph-read.js';

type Grant = { outcome: 'ok'; accessPolicy: 'public' | 'private' } & (
  | { authority: 'registered-chain'; onChainId: bigint }
  | { authority: Exclude<ContextGraphReadAuthoritySource, 'registered-chain'>; onChainId: null }
);
type Observation = Grant | { outcome: 'refused' } | UnavailableContextGraphReadAuthorityDecision;

export function readObservationUnavailable() {
  return unavailable('registered-chain', 'authority-unavailable', 'unknown');
}

/** A strict observation uses live membership and checks the policy on the granting path. */
export async function observeCallerReadAccess(
  agent: DKGAgent, id: string, caller: string, signal: AbortSignal,
): Promise<Observation> {
  const decision = await resolveWithinAbort(async () => {
    const authority = await agent.resolveContextGraphReadAuthority(id, {
      callerAgentAddress: caller, allowSubscriptionFallback: false,
      authorityReadMode: 'live-current', freshness: 'live', signal,
    });
    signal.throwIfAborted();
    return denyUnheldContextGraphRead(agent, id, authority, {
      accessDenied: 'error', requireRegisteredHolding: true, signal,
    });
  }, signal).catch(() => null);
  if (!decision || signal.aborted) return readObservationUnavailable();
  const admission = admitContextGraphReadCaller(decision, caller);
  if (admission.outcome === 'unavailable') return admission.decision;
  if (admission.outcome === 'refused') return { outcome: 'refused' };
  const { source, grantScope, onChainId } = admission.decision;
  const accessPolicy = grantScope === 'public' ? 'public' : 'private';
  if (source === 'registered-chain') {
    if (onChainId === undefined || onChainId <= 0n) return readObservationUnavailable();
    return { outcome: 'ok', accessPolicy, authority: source, onChainId };
  }
  if (source === 'legacy-local') {
    const explicit = await resolveWithinAbort(
      () => agent.getExplicitAccessPolicy(id, { signal }), signal,
    ).catch(() => null);
    if (signal.aborted || explicit !== accessPolicy) {
      return unavailable(source, 'local-access-policy-unavailable', 'local-state');
    }
  }
  return { outcome: 'ok', accessPolicy, authority: source, onChainId: null };
}
