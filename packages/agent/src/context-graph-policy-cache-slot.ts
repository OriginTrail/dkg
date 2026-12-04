// SPDX-License-Identifier: Apache-2.0

/**
 * Which on-chain slot a context graph id names, for the on-chain policy caches.
 *
 * The access and publish policy caches are keyed by slot id, a decimal. A
 * graph's own id can be all digits too: a local graph named "42" may be
 * registered as slot 7 while slot 42 holds another graph. Read under its own
 * id, such a name would take slot 42's policies.
 */

import { isCanonicalPositiveContextGraphId } from './context-graph-binding-state.js';

/**
 * What the key lookup reads from the agent (passed as an object, since the
 * agent keeps its subscriptions protected). Partial test hosts may lack the
 * optional parts.
 */
export interface ContextGraphPolicyCacheSlotHost {
  readonly subscribedContextGraphs?: {
    get(contextGraphId: string): { readonly onChainId?: string } | undefined;
  };
  resolveContextGraphNameHashBindingTarget?(contextGraphId: string): unknown;
  contextGraphExists?(contextGraphId: string, options?: { signal?: AbortSignal }): Promise<boolean>;
}

/**
 * The key under which the policy caches may answer for `contextGraphId`, or
 * `undefined` when no slot is known.
 *
 * An id with any non-digit can never equal a slot key: it keeps its own. An
 * all-digit id is read only under the slot it names:
 * - the slot on its subscription row, at no cost (a row keyed by the slot
 *   number it is bound to, as a core-hosted one may be, is that slot);
 * - for a local graph without one (a row, or a binding target), the slot its
 *   binding resolves to through `resolveOnChainId`, or none;
 * - itself, when it is a canonical slot id and no local graph has that name:
 *   the caller passed the slot, as a `numeric-id` registration binding says.
 *   A host without the existence check keeps reading it as the slot. A check
 *   that fails gives no key, so the caller fails closed.
 */
export async function contextGraphPolicyCacheKeyOf(
  agentObject: object,
  contextGraphId: string,
  resolveOnChainId: () => Promise<string | null>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!/^\d+$/.test(contextGraphId)) return contextGraphId;
  const host = agentObject as ContextGraphPolicyCacheSlotHost;
  const row = host.subscribedContextGraphs?.get(contextGraphId);
  if (row?.onChainId) return row.onChainId;
  const localTarget = row !== undefined
    || (typeof host.resolveContextGraphNameHashBindingTarget === 'function'
      && host.resolveContextGraphNameHashBindingTarget(contextGraphId) !== null);
  if (!localTarget && isCanonicalPositiveContextGraphId(contextGraphId)) {
    let localGraph: boolean;
    try {
      localGraph = typeof host.contextGraphExists === 'function'
        && await host.contextGraphExists(contextGraphId, { signal });
    } catch {
      return undefined;
    }
    if (!localGraph) return contextGraphId;
  }
  return (await resolveOnChainId()) ?? undefined;
}

/**
 * Whether the local graph whose id is this slot id may answer for the slot:
 * only when its subscription row is bound to that very slot. A graph merely
 * named the number says nothing about the slot, whether it has no row, a row
 * with no slot yet, a binding recorded only in its metadata, or a binding to
 * another slot: a local graph named "42" may be slot 7, or not registered at
 * all. The caller then reads the slot itself.
 */
export function localGraphSpeaksForSlot(agentObject: object, slotId: string): boolean {
  return (agentObject as ContextGraphPolicyCacheSlotHost).subscribedContextGraphs?.get(slotId)?.onChainId === slotId;
}
