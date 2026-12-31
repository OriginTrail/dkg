// SPDX-License-Identifier: Apache-2.0

import { ethers } from 'ethers';

import { RETRYABLE_JOIN_ADMISSION_ERROR_NAME } from '../../context-graph-join-admission-key-read.js';
import type { RegisteredContextGraphAuthority } from '../../registered-context-graph-authority.js';
import { isRetryableContextGraphAuthorityUnavailableReason, type ContextGraphAgentGateUnavailableReason } from './context-graph-authority.js';

/** The member-list fields of the graph's own `_meta`. */
interface OwnMemberListFacts {
  readonly allowedAgents: readonly string[];
  readonly participantAgents: readonly string[];
  readonly revokedAgents: readonly string[];
}

/** What a curator's join admission reads of the agent for its member roster. */
interface JoinAdmissionMembersAgent {
  readonly contextGraphMetaProjection: {
    readContextGraphAuthorityFactsRevision(contextGraphId: string): string;
  };
  getMemberRecoveryRosterSource(contextGraphId: string): Promise<string[] | null>;
  getLocalMetadataMemberRecoveryGate(contextGraphId: string): Promise<string[] | null>;
  getOwnCgMetaFacts(contextGraphId: string): Promise<OwnMemberListFacts>;
  resolveSwmRegisteredAuthority(contextGraphId: string): Promise<RegisteredContextGraphAuthority>;
}

/**
 * The graph's member list could not be read, which says nothing about who is
 * a member. Its name is the one the join request handler rethrows, so the
 * requester's messenger keeps the request in its outbox and sends it again.
 */
export class JoinAdmissionMembersUnreadError extends Error {
  constructor(contextGraphId: string, detail: string) {
    super(`The member list of "${contextGraphId}" could not be read (${detail}). Try again in a moment.`);
    this.name = RETRYABLE_JOIN_ADMISSION_ERROR_NAME;
  }
}

export function throwIfJoinRosterUnread(
  contextGraphId: string, reason: ContextGraphAgentGateUnavailableReason,
): void {
  if (reason !== 'finalized-name-absence-unaccepted' && isRetryableContextGraphAuthorityUnavailableReason(reason)) {
    throw new JoinAdmissionMembersUnreadError(contextGraphId, reason);
  }
}

/** The allowed and participant agents of the graph's own `_meta`, revoked ones left out. */
function ownMembers(facts: OwnMemberListFacts): string[] | null {
  if (facts.allowedAgents.length === 0 && facts.participantAgents.length === 0) return null;
  const revoked = new Set(facts.revokedAgents.map((agent) => agent.toLowerCase()));
  const members = new Map<string, string>();
  for (const agent of [...facts.allowedAgents, ...facts.participantAgents]) {
    if (!ethers.isAddress(agent)) continue;
    const key = agent.toLowerCase();
    if (!revoked.has(key) && !members.has(key)) members.set(key, ethers.getAddress(agent));
  }
  return [...members.values()];
}

/**
 * The agents a curator's join admission treats as members already (#3421).
 *
 * Private and unregistered graphs keep the member recovery roster: the
 * finalized chain participants, or the store-backed metadata members. That
 * roster is empty for a public graph registered on chain, whose chain record
 * names no participants, so a repeated request of an admitted member was taken
 * for a new one and waited for the approver again. The members of a registered
 * public graph are the curator's own list: the graph's own `_meta` only, read
 * under the authority-facts fence the unregistered roster uses. The member
 * recovery roster itself is unchanged.
 *
 * `null` means that the graph has no member list. A list that got no answer,
 * or that changed while it was read, throws `JoinAdmissionMembersUnreadError`:
 * taken for "nobody is a member", it made an invited agent wait for an
 * approval by hand. A name that is absent on chain is an answer, and so is an
 * authority that asking again cannot change.
 */
export async function joinAdmissionActiveMembers(
  agentObject: object,
  contextGraphId: string,
): Promise<string[] | null> {
  const agent = agentObject as JoinAdmissionMembersAgent;
  const roster = await agent.getMemberRecoveryRosterSource(contextGraphId);
  if (roster !== null) return roster;
  // The roster is `null` for several reasons, so the registration is asked which one it was.
  const registered = await agent.resolveSwmRegisteredAuthority(contextGraphId);
  if (registered.kind === 'private') return [...registered.participantAgents];
  if (registered.kind === 'unavailable') {
    throwIfJoinRosterUnread(contextGraphId, registered.reason);
    return null;
  }
  const projection = agent.contextGraphMetaProjection;
  const revision = projection.readContextGraphAuthorityFactsRevision(contextGraphId);
  const members = registered.kind === 'public'
    ? ownMembers(await agent.getOwnCgMetaFacts(contextGraphId))
    : await agent.getLocalMetadataMemberRecoveryGate(contextGraphId);
  // An authority fact written during the read invalidates it.
  if (projection.readContextGraphAuthorityFactsRevision(contextGraphId) !== revision) {
    throw new JoinAdmissionMembersUnreadError(contextGraphId, 'it changed during the read');
  }
  return members;
}

/**
 * How many members a join policy's limit counts. `undefined` when the list
 * could not be read and the caller does not need it: the owner can look at the
 * policy, and turn open enrollment off, while the chain does not answer.
 */
export async function joinPolicyMemberCount(
  agent: object,
  contextGraphId: string,
  required: boolean,
): Promise<number | undefined> {
  try {
    const members = await joinAdmissionActiveMembers(agent, contextGraphId);
    return new Set((members ?? []).map((address) => address.toLowerCase())).size;
  } catch (error) {
    if (required || !(error instanceof JoinAdmissionMembersUnreadError)) throw error;
    return undefined;
  }
}
