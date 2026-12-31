// SPDX-License-Identifier: Apache-2.0
import type { ResolvedDKGAgentConfig } from '../dkg-agent-types.js';
import type { DKGAgent } from '../dkg-agent.js';
import type { Rfc64CatalogResponsibilityRegistryV1 } from '../rfc64/catalog-responsibility-registry-v1.js';

type Subscription = { kind: 'subscription'; previousSubscribed: boolean; nextSubscribed: boolean };
type Responsibility = ReturnType<Rfc64CatalogResponsibilityRegistryV1['setResponsibility']>;

/** Read the old authoring lane before a canonical write. Publish synchronously
 * after it succeeds, while a later write cannot yet obscure the inactive edge. */
export function captureCatalogSelection(agent: DKGAgent, config: ResolvedDKGAgentConfig, id: string,
  change: Subscription): (() => void) | undefined;
export function captureCatalogSelection(agent: DKGAgent, config: ResolvedDKGAgentConfig, id: string,
  change: { kind: 'responsibility'; removing: boolean }): ((result: Responsibility) => void) | undefined;
export function captureCatalogSelection(agent: DKGAgent, config: ResolvedDKGAgentConfig, id: string,
  change: Subscription | { kind: 'responsibility'; removing: boolean }) {
  const explicit = config.rfc64CatalogExecutionPlan.selectedAuthority[id] !== undefined;
  if (change.kind === 'subscription' ? !explicit || (config.nodeRole ?? 'edge') !== 'edge' : explicit) return;
  const removing = change.kind === 'subscription'
    ? change.previousSubscribed && !change.nextSubscribed : change.removing;
  const wasAuthoring = removing && agent.isRfc64PrivatePlacementAuthoringActiveV1(id);
  if (change.kind === 'subscription') {
    return () => agent.handleRfc64CatalogReceiverSelectionTransitionV1(id, { ...change, wasAuthoring });
  }
  return ({ changed, previous, next }: Responsibility) => {
    if (!changed) return;
    agent.handleRfc64CatalogReceiverSelectionTransitionV1(id, {
      kind: 'responsibility', wasAuthoring,
      previousReceiverActive: previous.active && previous.mode !== 'legacy',
      nextReceiverActive: next.active && next.mode !== 'legacy',
    });
  };
}
