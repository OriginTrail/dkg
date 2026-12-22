// SPDX-License-Identifier: Apache-2.0
import type { ResolvedDKGAgentConfig } from '../dkg-agent-types.js';
import type { DKGAgent } from '../dkg-agent.js';

type SubscriptionSelection = Readonly<{
  kind: 'subscription'; previousSubscribed: boolean; nextSubscribed: boolean; wasAuthoring: boolean;
}>;

/** Capture the pre-write lane for an edge subscription. The caller publishes
 * these facts only after the canonical row changes. */
export function subscriptionSelection(agent: DKGAgent, config: ResolvedDKGAgentConfig, id: string, change:
  { kind: 'subscription'; previousSubscribed: boolean; nextSubscribed: boolean }): SubscriptionSelection | undefined {
  const explicit = config.rfc64CatalogExecutionPlan.selectedAuthority[id] !== undefined;
  if (!explicit || (config.nodeRole ?? 'edge') !== 'edge') return;
  const wasAuthoring = change.previousSubscribed && !change.nextSubscribed
    && agent.isRfc64PrivatePlacementAuthoringActiveV1(id);
  return { ...change, wasAuthoring };
}
