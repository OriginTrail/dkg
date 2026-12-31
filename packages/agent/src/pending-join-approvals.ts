import { Logger, PROTOCOL_JOIN_REQUEST, createOperationContext, decodeReliableEnvelope } from '@origintrail-official/dkg-core';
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
/** `sentAt`: when the message was made. Retries keep it, a "redeliver" makes a new message. */
type QueuedApproval = JoinApprovalRetryEntry & Approval & { messageId: string; lastAttemptAt: number; sentAt: number };

const log = new Logger('PendingJoinApprovals');
/** Ids of queued rows that can't be read and were logged, so that each is logged once. */
const loggedUnreadable = new WeakMap<Messenger, Set<string>>();

/**
 * Ids of queued copies that no longer count, because the same approval or that
 * of a newer request arrived with another message. Every "redeliver" and every
 * new request sends a new one, and the other copies stay queued until their own
 * next attempt, up to two hours. Lost with a restart, after which such a copy
 * is listed until that attempt.
 */
const arrivedOtherwise = new WeakMap<Messenger, Set<string>>();

const memberKey = ({ contextGraphId, agentAddress }: Approval): string =>
  JSON.stringify([contextGraphId, agentAddress.toLowerCase()]);

/**
 * What a join message approves, or null for the other kinds: a request or a
 * rejection. Throws when the message can't be read.
 */
function approvalOf(payload: Uint8Array): Approval | null {
  const message = JSON.parse(new TextDecoder().decode(payload));
  if (message?.type !== 'join-approved') return null;
  const { contextGraphId, agentAddress, requestGeneration } = message;
  return typeof contextGraphId === 'string' && typeof agentAddress === 'string'
    ? { contextGraphId, agentAddress, requestGeneration }
    : null;
}

/**
 * Reads the payload of join messages only; other protocols can queue large
 * ones. A row that can't be read is left out and logged: the others still count.
 */
function queuedApprovals(messenger: Messenger): QueuedApproval[] {
  const approvals: QueuedApproval[] = [];
  const logged = loggedUnreadable.get(messenger);
  const unreadable = new Set<string>();
  for (const row of messenger.listOutboxMetadata()) {
    if (row.protocol !== PROTOCOL_JOIN_REQUEST) continue;
    const queued = messenger.getOutboxEntry(row.peer, row.protocol, row.messageId);
    // An empty list would claim that every approval arrived.
    if (!queued) throw new Error('The outbox store of this node does not show queued messages, so the approvals still to deliver are unknown.');
    const { messageId, attempts, firstFailureAt, lastAttemptAt, nextAttemptAt, lastError } = row;
    try {
      const envelope = decodeReliableEnvelope(queued.payload);
      const approval = approvalOf(envelope.payload);
      if (!approval) continue;
      approvals.push({
        ...approval, messageId, sentAt: Number(envelope.tsMs),
        attempts, firstFailureAt, lastAttemptAt, nextAttemptAt, lastError,
      });
    } catch (err) {
      unreadable.add(messageId);
      if (logged?.has(messageId)) continue;
      log.warn(createOperationContext('system'), `Queued join message ${messageId} can't be read and is left out of `
        + `the approvals still to deliver: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  loggedUnreadable.set(messenger, unreadable);
  return approvals;
}

/**
 * Call with every join message that was delivered. When it was an approval, its
 * other queued copies are no longer listed, nor are the approvals of older
 * requests of the member; they are still sent. `sentAt` is the time just before
 * the message was sent; omit it when the outbox delivered it, which still holds
 * the row then.
 */
export function noteJoinMessageDelivered(messenger: Messenger, payload: Uint8Array, sentAt?: number): void {
  let arrived: Approval | null;
  let queued: QueuedApproval[];
  try {
    arrived = approvalOf(payload);
    if (!arrived) return;
    queued = queuedApprovals(messenger);
  } catch {
    return; // The delivery stands. An outbox that shows no messages makes the list itself fail.
  }
  const { requestGeneration } = arrived;
  const ofMember = queued.filter((copy) => memberKey(copy) === memberKey(arrived));
  const same = ofMember.filter((copy) => copy.requestGeneration === requestGeneration);
  // A generation is a hash and has no order, but a node only sends the approval of the latest request.
  const arrivedSentAt = Math.max(sentAt ?? -Infinity, ...same.map((copy) => copy.sentAt));
  const settled = new Set([...same, ...ofMember.filter((copy) => copy.sentAt < arrivedSentAt)]);
  const known = arrivedOtherwise.get(messenger);
  // Built anew from what is queued, so ids of messages that left the outbox go.
  arrivedOtherwise.set(messenger, new Set(queued
    .filter((copy) => known?.has(copy.messageId) || settled.has(copy))
    .map((copy) => copy.messageId)));
}

/**
 * Join approvals that have not reached the member yet, one entry per graph and
 * member, the longest waiting first. Not listed: an approval whose first
 * attempt is still running, one that was never queued because no address of the
 * member is known, one that the outbox gave up after its maximum age, and a
 * queued row that can't be read (logged once).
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
