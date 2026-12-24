// SPDX-License-Identifier: Apache-2.0
import { NoChainAdapter, type ChainAdapter } from '@origintrail-official/dkg-chain';
import type { DKGAgent } from './dkg-agent.js';
import type {
  BindingOptions, ContextGraphRegistrationBinding, ContextGraphRegistrationRoute, RegistrationDiscovery,
} from './dkg-agent-cg-registry.js';
import { chainAuthorityReadBudgetsOf } from './chain-authority-read-budgets.js';
import { contextGraphReadAuthorityDependencyOf } from './context-graph-authority-dependency.js';
import { runBoundedOperation } from './bounded-operation.js';
import { validateRegistrationBatch } from './context-graph-registration-read-plan.js';
import { resolveFinalizedContextGraphNameBindingV1 } from './internal/context-graph-authority/finalized-context-graph-binding.js';

/** Confirm the selected binding against the current head. Only a current miss
 * can consume the deferred absence proof from shared registration discovery. */
export async function resolveCurrentRegistration(
  agent: DKGAgent, chain: ChainAdapter, contextGraphId: string, options: BindingOptions,
  route: ContextGraphRegistrationRoute, discover: (route: ContextGraphRegistrationRoute) => Promise<RegistrationDiscovery>,
): Promise<ContextGraphRegistrationBinding> {
  const unavailable = { kind: 'unavailable', reason: 'chain-name-binding-unavailable' } as const;
  try {
    const { expectedNameHash } = resolveFinalizedContextGraphNameBindingV1({
      resolveContextGraphNameHashBindingTarget: () => route.kind === 'local' ? route.target : null,
      contextGraphNameCommitment: id => agent.contextGraphNameCommitment(id),
      contextGraphWireId: hash => agent.contextGraphWireId(hash),
    }, contextGraphId, options.durableSubscriptionBinding);
    const binding = await discover(route);
    if (binding.kind === 'unavailable') return binding;
    const fallback = async () => {
      if (binding.kind !== 'absence') return binding;
      const local = await binding.fallback();
      return local.kind === 'unavailable' ? { ...local, confirmedRegistrationAbsence: true as const } : local;
    };
    // A core may retain a slot under its decimal ID without learning its name.
    // An explicit commitment or a numeric name pinned elsewhere still binds.
    if (route.kind === 'local' && route.target.localId === contextGraphId
      && route.target.subscription.coreHosted && route.target.subscription.onChainHash === undefined
      && route.target.subscription.onChainId === contextGraphId && binding.kind === 'registered'
      && binding.provenance === 'authoritative' && String(binding.onChainId) === contextGraphId) {
      return { ...binding, provenance: 'numeric-id' };
    }
    // Without a chain, a bare decimal is a local name. Possession and
    // explicit local policy are still checked by the strict read path.
    if (binding.kind === 'registered' && binding.provenance === 'numeric-id') {
      return chain instanceof NoChainAdapter ? { kind: 'unregistered' } : binding;
    }
    if (!chain.resolveContextGraphIdsByNameHashes && chain instanceof NoChainAdapter && binding.kind !== 'registered') {
      return fallback();
    }
    const key = expectedNameHash.toLowerCase();
    const budget = {
      signal: options.signal, label: 'current Context Graph registration',
      timeoutMs: options.registrationTimeoutMs ?? chainAuthorityReadBudgetsOf(agent).requestTimeoutMs,
    };
    if (binding.kind === 'registered' && (binding.provenance === 'authoritative' || binding.provenance === 'ontology')) {
      // A pinned slot may share a name with another slot. Check the current
      // identity at the pin itself without requiring a unique reverse match.
      const read = chain.getContextGraphNameHash;
      if (!read) return unavailable;
      const name = await runBoundedOperation(signal => read.call(chain, binding.onChainId, { signal }), budget);
      return name?.toLowerCase() === key ? { ...binding, liveNameHash: key } : unavailable;
    }
    const lookup = chain.resolveContextGraphIdsByNameHashes;
    if (!lookup) return unavailable;
    const result = await runBoundedOperation(signal => lookup.call(chain, [key], { signal, supersededScalarReads: 'restart' }), budget);
    const { registeredNames } = await validateRegistrationBatch([key], result, options.signal);
    const current = registeredNames.get(key);
    if (binding.kind === 'registered') return current === binding.onChainId ? { ...binding, liveNameHash: key } : unavailable;
    if (binding.kind === 'absence' && binding.changed?.()) return {
      kind: 'unavailable', reason: 'finalized-name-absence-unaccepted',
      detailCode: 'replica-binding-changed',
      ...(current === undefined ? { confirmedRegistrationAbsence: true as const } : {}),
    };
    // Local creation identifies a particular draft until its own registration
    // commits. A reverse hit for the same name cannot identify that draft.
    if (current !== undefined && binding.kind === 'unregistered' && binding.unregisteredEvidence === 'local-create') {
      return unavailable;
    }
    return current === undefined ? await fallback() : { kind: 'registered', onChainId: current, provenance: 'name-hash', liveNameHash: key };
  } catch (error) {
    options.signal?.throwIfAborted();
    return { ...unavailable, dependency: contextGraphReadAuthorityDependencyOf(error) };
  }
}
