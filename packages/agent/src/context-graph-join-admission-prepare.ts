// SPDX-License-Identifier: Apache-2.0
import { isBoundedOpenEnrollmentPolicy } from '@origintrail-official/dkg-core';
import type { ContextGraphJoinAdmissionHost } from './context-graph-join-admission.js';
import type { JoinAdmissionKeyCheck } from './context-graph-join-admission-key-read.js';
import type { ContextGraphJoinAdmissionLockToken } from './context-graph-join-admission-lock.js';
import type { PreparedContextGraphAgentInviteMutation } from './dkg-agent-context-graph.js';
import { normalizeAgentDid } from './dkg-agent-helpers.js';
import type { ContextGraphJoinPolicyRecord, ContextGraphJoinPolicyStore } from './dkg-agent-types.js';
import { JoinAdmissionMembersUnreadError } from './internal/context-graph-authority/join-admission-members.js';

type ApprovalPreparation =
  | { kind: 'pending'; reason: string; eventType?: 'join_admission_throttled' | 'join_admission_failed' }
  | { kind: 'deferred'; reason: string; error: unknown }
  | { kind: 'ready'; prepared: PreparedContextGraphAgentInviteMutation; memberCount: number };

/** Final reads and durable repair intent, before the first membership mutation. */
export async function prepareReservedJoinApproval(input: {
  host: Pick<ContextGraphJoinAdmissionHost, 'isPolicyDisableRequested' | 'assertJoinPolicyTarget'
    | 'getContextGraphMeta' | 'getActiveMembers' | 'prepareJoinRequestApproval'>;
  policyStore: ContextGraphJoinPolicyStore;
  policy: ContextGraphJoinPolicyRecord;
  target: { ownerDid: string; ownerAgentAddress: string };
  contextGraphId: string;
  agentAddress: string;
  requestDigest: string;
  admissionLockToken: ContextGraphJoinAdmissionLockToken;
  maxMembers: number;
  checkEncryptionKey(): Promise<JoinAdmissionKeyCheck>;
}): Promise<ApprovalPreparation> {
  const { host, policyStore, policy, target, contextGraphId, agentAddress, requestDigest, admissionLockToken } = input;
  try {
    if (host.isPolicyDisableRequested(contextGraphId)) {
      return { kind: 'pending', reason: 'policy-disabled-before-commit' };
    }
    const currentPolicy = await policyStore.load(contextGraphId);
    if (!currentPolicy || !isBoundedOpenEnrollmentPolicy(currentPolicy, contextGraphId)
      || normalizeAgentDid(currentPolicy.ownerDid) !== normalizeAgentDid(target.ownerDid)
      || currentPolicy.updatedAt !== policy.updatedAt) {
      return { kind: 'pending', reason: 'policy-disabled-before-commit' };
    }
    let finalTarget: Awaited<ReturnType<ContextGraphJoinAdmissionHost['assertJoinPolicyTarget']>>;
    try {
      finalTarget = await host.assertJoinPolicyTarget(contextGraphId, target.ownerAgentAddress, true);
    } catch (error) {
      if (error instanceof JoinAdmissionMembersUnreadError) throw error;
      return { kind: 'pending', reason: `policy-target-invalid-before-commit:${error instanceof Error ? error.message : String(error)}` };
    }
    if (normalizeAgentDid(finalTarget.ownerDid) !== normalizeAgentDid(target.ownerDid)) {
      return { kind: 'pending', reason: 'policy-owner-changed-before-commit' };
    }
    const meta = await host.getContextGraphMeta(contextGraphId);
    if (meta.revokedAgents.some(address => address.toLowerCase() === agentAddress.toLowerCase())) {
      return { kind: 'pending', reason: 'agent-revoked-before-commit' };
    }
    const members = new Set((await host.getActiveMembers(contextGraphId) ?? []).map(address => address.toLowerCase()));
    if (!members.has(agentAddress.toLowerCase()) && members.size >= input.maxMembers) {
      return { kind: 'pending', reason: 'member-cap-reached-before-commit', eventType: 'join_admission_throttled' };
    }
    const key = await input.checkEncryptionKey();
    if (key.kind === 'invalid') return { kind: 'pending', reason: 'encryption-key-invalid-before-commit' };
    if (key.kind === 'store-unavailable') {
      return { kind: 'deferred', reason: 'encryption-key-unreadable-before-commit', error: key.error };
    }
    const prepared = await host.prepareJoinRequestApproval({
      admissionLockToken, contextGraphId, agentAddress, ownerAgentAddress: target.ownerAgentAddress,
    });
    if (host.isPolicyDisableRequested(contextGraphId)) {
      throw new Error('Open enrollment was switched to manual before the membership mutation.');
    }
    const recorded = await policyStore.markAutomaticApprovalRepairPending({
      contextGraphId, requestDigest, policyEpoch: policy.updatedAt,
    });
    if (!recorded) throw new Error('Automatic approval reservation is missing before membership mutation.');
    return { kind: 'ready', prepared, memberCount: members.size };
  } catch (error) {
    // An unread member list neither names the agent nor shows room below the limit.
    if (error instanceof JoinAdmissionMembersUnreadError) {
      return { kind: 'deferred', reason: 'member-list-unread-before-commit', error };
    }
    return {
      kind: 'pending', reason: `automatic-approval-failed:${error instanceof Error ? error.message : String(error)}`,
      eventType: 'join_admission_failed',
    };
  }
}
