import { PROTOCOL_JOIN_REQUEST, decodeReliableEnvelope } from '@origintrail-official/dkg-core';
import type { Messenger } from './p2p/messenger.js';

/**
 * A join approval that waits in the messenger's durable outbox. Everything
 * here comes from the queued rows: times are milliseconds since the epoch.
 */
export interface JoinApprovalRetryEntry {
  contextGraphId: string;
  agentAddress: string;
  /** Failed deliveries so far, over all queued copies of the approval. */
  attempts: number;
  firstFailureAt: number;
  nextAttemptAt: number;
  lastError: string;
}

interface Approval { contextGraphId: string; agentAddress: string; requestGeneration: unknown }
type QueuedApproval = JoinApprovalRetryEntry & Approval & { messageId: string; lastAttemptAt: number };

/**
 * Ids of queued copies whose approval arrived with another message: every
 * "redeliver" sends a new one, and the other copies stay queued until their own
 * next attempt, up to two hours. Lost with a restart, after which such a copy
 * is listed until that attempt.
 */
const arrivedOtherwise = new WeakMap<Messenger, Set<string>>();

const memberKey = ({ contextGraphId, agentAddress }: Approval): string =>
  JSON.stringify([contextGraphId, agentAddress.toLowerCase()]);
const isSameApproval = (a: Approval, b: Approval): boolean =>
  memberKey(a) === memberKey(b) && a.requestGeneration === b.requestGeneration;

/** What a join message approves, or null for the other kinds: a request or a rejection. */
function approvalOf(payload: Uint8Array): Approval | null {
  try {
    const message = JSON.parse(new TextDecoder().decode(payload));
    if (message?.type !== 'join-approved') return null;
    const { contextGraphId, agentAddress, requestGeneration } = message;
    return typeof contextGraphId === 'string' && typeof agentAddress === 'string'
      ? { contextGraphId, agentAddress, requestGeneration }
      : null;
  } catch {
    return null;
  }
}

/** Reads the payload of join messages only; other protocols can queue large ones. */
function queuedApprovals(messenger: Messenger): QueuedApproval[] {
  const approvals: QueuedApproval[] = [];
  for (const row of messenger.listOutboxMetadata()) {
    if (row.protocol !== PROTOCOL_JOIN_REQUEST) continue;
    const queued = messenger.getOutboxEntry(row.peer, row.protocol, row.messageId);
    // An empty list would claim that every approval arrived.
    if (!queued) throw new Error('The outbox store of this node does not show queued messages, so the approvals still to deliver are unknown.');
    const approval = approvalOf(decodeReliableEnvelope(queued.payload).payload);
    if (!approval) continue;
    const { messageId, attempts, firstFailureAt, lastAttemptAt, nextAttemptAt, lastError } = row;
    approvals.push({ ...approval, messageId, attempts, firstFailureAt, lastAttemptAt, nextAttemptAt, lastError });
  }
  return approvals;
}

/**
 * Call with every join message that was delivered. When it was an approval,
 * its other queued copies are no longer listed; they are still sent.
 */
export function noteJoinMessageDelivered(messenger: Messenger, payload: Uint8Array): void {
  const arrived = approvalOf(payload);
  if (!arrived) return;
  let queued: QueuedApproval[];
  try {
    queued = queuedApprovals(messenger);
  } catch {
    return; // The delivery stands; only the list can't be told.
  }
  const known = arrivedOtherwise.get(messenger);
  // Built anew from what is queued, so ids of messages that left the outbox go.
  arrivedOtherwise.set(messenger, new Set(queued
    .filter((copy) => known?.has(copy.messageId) || isSameApproval(copy, arrived))
    .map((copy) => copy.messageId)));
}

/**
 * Join approvals that have not reached the member yet, one entry per graph and
 * member, the longest waiting first. Not listed: an approval whose first
 * attempt is still running, one that was never queued because no address of the
 * member is known, and one that the outbox gave up after its maximum age.
 */
export function listQueuedJoinApprovals(messenger: Messenger): JoinApprovalRetryEntry[] {
  const arrived = arrivedOtherwise.get(messenger);
  const byMember = new Map<string, QueuedApproval>();
  for (const copy of queuedApprovals(messenger)) {
    if (arrived?.has(copy.messageId)) continue;
    const key = memberKey(copy);
    const other = byMember.get(key);
    const latest = other && other.lastAttemptAt > copy.lastAttemptAt ? other : copy;
    byMember.set(key, other ? {
      ...latest,
      attempts: other.attempts + copy.attempts,
      firstFailureAt: Math.min(other.firstFailureAt, copy.firstFailureAt),
      nextAttemptAt: Math.min(other.nextAttemptAt, copy.nextAttemptAt),
    } : copy);
  }
  return [...byMember.values()]
    .sort((a, b) => a.firstFailureAt - b.firstFailureAt)
    .map(({ contextGraphId, agentAddress, attempts, firstFailureAt, nextAttemptAt, lastError }) =>
      ({ contextGraphId, agentAddress, attempts, firstFailureAt, nextAttemptAt, lastError }));
}
