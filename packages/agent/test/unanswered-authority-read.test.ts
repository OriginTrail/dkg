import { describe, expect, it } from 'vitest';
import type { ContextGraphReadAuthorityDecision } from '../src/context-graph-read-authority.js';
import {
  isUnansweredChainReadAuthorityDecision,
} from '../src/internal/context-graph-authority/unanswered-authority-read.js';
import { isUnansweredVmReconcileReadAuthority } from '../src/internal/vm-reconcile-read-authority.js';
import { rosterFromRegisteredAuthority } from '../src/internal/authority-read-result.js';

const unavailable = (
  reason: string,
  dependency: 'chain' | 'store' | 'local-state' | 'unknown' = 'chain',
): ContextGraphReadAuthorityDecision => ({
  outcome: 'unavailable', source: 'registered-chain', reason, dependency,
} as ContextGraphReadAuthorityDecision);
const settled = (outcome: 'allowed' | 'denied'): ContextGraphReadAuthorityDecision => ({
  outcome, source: 'registered-chain', reason: 'registered-public',
} as ContextGraphReadAuthorityDecision);

const UNANSWERED_REASONS = [
  'chain-access-policy-timeout',
  'chain-access-policy-unavailable',
  'chain-participant-authority-unavailable',
] as const;

describe('isUnansweredChainReadAuthorityDecision', () => {
  it.each(UNANSWERED_REASONS)('takes %s on the chain for no answer', (reason) => {
    expect(isUnansweredChainReadAuthorityDecision(unavailable(reason))).toBe(true);
    expect(isUnansweredVmReconcileReadAuthority(unavailable(reason))).toBe(true);
  });

  it.each([
    ['an answer the chain gave', unavailable('chain-access-policy-unknown')],
    ['an open authority circuit', unavailable('authority-circuit-open')],
    ['a store that could not answer', unavailable('chain-access-policy-timeout', 'store')],
    ['a refusal', settled('denied')],
    ['a grant', settled('allowed')],
    ['no decision', undefined],
  ])('does not take %s for no answer', (_name, decision) => {
    expect(isUnansweredChainReadAuthorityDecision(decision)).toBe(false);
    expect(isUnansweredVmReconcileReadAuthority(decision)).toBe(false);
  });
});

describe('explicit roster read outcomes', () => {
  it.each(UNANSWERED_REASONS)('preserves the unavailable cause %s without ambient observation', reason => {
    expect(rosterFromRegisteredAuthority({ kind: 'unavailable', reason, onChainId: 1n }))
      .toEqual({ kind: 'unavailable', reason: `registered-authority/${reason}/chain` });
  });
  it('keeps a policy answer and a non-chain refusal distinct from an unanswered chain read', () => {
    expect(rosterFromRegisteredAuthority({ kind: 'public', onChainId: 1n })).toEqual({ kind: 'answered', value: null });
    expect(rosterFromRegisteredAuthority({ kind: 'unavailable', reason: 'chain-access-policy-unknown', onChainId: 1n }))
      .toEqual({ kind: 'answered', value: null });
    expect(rosterFromRegisteredAuthority({ kind: 'unavailable', reason: 'chain-access-policy-timeout', dependency: 'store', onChainId: 1n }))
      .toEqual({ kind: 'answered', value: null });
    expect(rosterFromRegisteredAuthority({ kind: 'private', onChainId: 1n, participantAgents: ['member'] }))
      .toEqual({ kind: 'answered', value: ['member'] });
  });
});
