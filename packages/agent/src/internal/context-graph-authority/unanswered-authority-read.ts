// SPDX-License-Identifier: Apache-2.0
import type { ContextGraphReadAuthorityDecision, UnavailableContextGraphReadAuthorityDecision } from '../../context-graph-read-authority.js';

/**
 * On a current-state read these reasons only come from a chain read that
 * timed out or that the transport rejected. `chain-access-policy-unknown` is
 * absent on purpose: there the chain answered, and the answer is final.
 */
const UNANSWERED_CHAIN_READ_REASONS: ReadonlySet<string> = new Set([
  'chain-access-policy-timeout',
  'chain-access-policy-unavailable',
  'chain-participant-authority-unavailable',
]);

/** Whether the decision is "no answer from the chain" rather than a refusal. */
export function isUnansweredChainReadAuthorityDecision(
  decision: ContextGraphReadAuthorityDecision | undefined,
): decision is UnavailableContextGraphReadAuthorityDecision {
  return decision?.outcome === 'unavailable' && isUnansweredChainRead(decision.reason, decision.dependency);
}

/** Shared classification for read-authority decisions and registered-roster results. */
export function isUnansweredChainRead(reason: string, dependency: string | undefined): boolean {
  return dependency === 'chain' && UNANSWERED_CHAIN_READ_REASONS.has(reason);
}
