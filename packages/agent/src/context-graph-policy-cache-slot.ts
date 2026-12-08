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

/** A subscription row, as far as the slot it is bound to. */
export interface ContextGraphPolicyCacheSlotRow {
  readonly onChainId?: string;
}

/**
 * What the key lookup reads, each passed by the caller: the registry, which
 * holds the agent's subscriptions.
 */
export interface ContextGraphPolicyCacheSlotReads {
  /** The id's subscription row, if it has one. */
  readonly subscriptionOf: (contextGraphId: string) => ContextGraphPolicyCacheSlotRow | undefined;
  /** Whether the id has a local name binding target. */
  readonly hasLocalBindingTarget: (contextGraphId: string) => boolean;
  /** Whether a local graph has this exact id. */
  readonly localGraphExists: (contextGraphId: string) => Promise<boolean>;
  /** The slot the id's registration binding resolves to, or `null`. */
  readonly resolveOnChainId: () => Promise<string | null>;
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
 *   A check that fails gives no key, so the caller fails closed.
 */
export async function contextGraphPolicyCacheKeyOf(
  contextGraphId: string,
  reads: ContextGraphPolicyCacheSlotReads,
): Promise<string | undefined> {
  if (!/^\d+$/.test(contextGraphId)) return contextGraphId;
  const row = reads.subscriptionOf(contextGraphId);
  if (row?.onChainId) return row.onChainId;
  const localTarget = row !== undefined || reads.hasLocalBindingTarget(contextGraphId);
  if (!localTarget && isCanonicalPositiveContextGraphId(contextGraphId)) {
    let localGraph: boolean;
    try {
      localGraph = await reads.localGraphExists(contextGraphId);
    } catch {
      return undefined;
    }
    if (!localGraph) return contextGraphId;
  }
  return (await reads.resolveOnChainId()) ?? undefined;
}

/**
 * Whether the local graph whose id is this slot id may answer for the slot,
 * given its subscription row: only when that row is bound to that very slot. A graph merely
 * named the number says nothing about the slot, whether it has no row, a row
 * with no slot yet, a binding recorded only in its metadata, or a binding to
 * another slot: a local graph named "42" may be slot 7, or not registered at
 * all. The caller then reads the slot itself.
 */
export function localGraphSpeaksForSlot(row: ContextGraphPolicyCacheSlotRow | undefined, slotId: string): boolean {
  return row?.onChainId === slotId;
}
