// SPDX-License-Identifier: Apache-2.0
import type { RegisteredContextGraphAuthority } from '../registered-context-graph-authority.js';
import { registeredContextGraphAuthorityUnavailableDependency } from '../context-graph-authority-dependency.js';
import { isUnansweredChainRead } from './context-graph-authority/unanswered-authority-read.js';

/** State-changing callers must distinguish a policy answer from an unanswered read. */
export type AuthorityReadResult<T> =
  | { readonly kind: 'answered'; readonly value: T }
  | { readonly kind: 'unavailable'; readonly reason: string };

export function rosterFromRegisteredAuthority(authority: RegisteredContextGraphAuthority): AuthorityReadResult<string[] | null> {
  if (authority.kind === 'private') return { kind: 'answered', value: [...authority.participantAgents] };
  if (authority.kind === 'unavailable' && isUnansweredChainRead(
    authority.reason, registeredContextGraphAuthorityUnavailableDependency(authority),
  )) return { kind: 'unavailable', reason: `registered-authority/${authority.reason}/chain` };
  return { kind: 'answered', value: null };
}
