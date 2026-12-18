// SPDX-License-Identifier: Apache-2.0
import { resolveWithinAbort } from '@origintrail-official/dkg-core';
import type { DKGAgent } from './dkg-agent.js';
import {
  admitContextGraphReadCaller,
  unavailableContextGraphReadAuthorityDecision as unavailable,
  type ContextGraphReadEvidence,
  type UnavailableContextGraphReadAuthorityDecision,
} from './context-graph-read-authority.js';
import { holdsContextGraphGraphs } from './context-graph-held-graphs.js';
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
    const { decision, evidence } = await agent.resolveCallerReadEvidence(id, caller, signal);
    signal.throwIfAborted();
    if (decision.outcome === 'allowed' && decision.source === 'registered-chain'
      && !agent.keepsContextGraphLocally(id) && !(await agent.getCgMeta(id, { signal })).declared
      && !await holdsContextGraphGraphs(agent.store, id, signal)) return { admission: { outcome: 'refused' as const }, evidence: undefined };
    const held = await denyUnheldContextGraphRead(agent, id, decision, { accessDenied: 'error', signal });
    return { admission: admitContextGraphReadCaller(held, caller), evidence };
  }, signal).catch(() => null);
  if (!resolved || signal.aborted) return readObservationUnavailable();
  const { admission, evidence } = resolved;
  if (admission.outcome === 'unavailable') return admission.decision;
  if (admission.outcome === 'refused') return { outcome: 'refused' };
  if (!evidence || evidence.authority !== admission.decision.source) return readObservationUnavailable();
  if (evidence.authority === 'registered-chain' && evidence.onChainId <= 0n) return readObservationUnavailable();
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
