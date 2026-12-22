// SPDX-License-Identifier: Apache-2.0
import type { ResolvedDKGAgentConfig } from '../dkg-agent-types.js';
import type { DKGAgent } from '../dkg-agent.js';

/** Sample authoring only when the active selection owner could lose its lane.
 * The returned transition is published synchronously after the mutation. */
export function prepareCatalogSelection(agent: DKGAgent, config: ResolvedDKGAgentConfig, id: string, change:
  | { kind: 'subscription'; previousSubscribed: boolean; nextSubscribed: boolean }
  | { kind: 'responsibility'; previousActive: boolean; removing: boolean }) {
  const explicit = config.rfc64CatalogExecutionPlan.selectedAuthority[id] !== undefined;
  if (change.kind === 'subscription') {
    if (!explicit || (config.nodeRole ?? 'edge') !== 'edge') return;
    const wasAuthoring = change.previousSubscribed && !change.nextSubscribed
      && agent.isRfc64PrivatePlacementAuthoringActiveV1(id);
    return () => agent.handleRfc64CatalogReceiverSelectionTransitionV1(id, { ...change, wasAuthoring });
  }
  if (explicit) return;
  const wasAuthoring = change.previousActive && change.removing && agent.isRfc64PrivatePlacementAuthoringActiveV1(id);
  return (previousReceiverActive = false, nextReceiverActive = false) =>
    agent.handleRfc64CatalogReceiverSelectionTransitionV1(id, {
      kind: 'responsibility', previousReceiverActive, nextReceiverActive, wasAuthoring,
    });
}
