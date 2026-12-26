// SPDX-License-Identifier: Apache-2.0
import type {
  ContextGraphMemberPrincipalType,
  ContextGraphMembershipRecord,
  ContextGraphMembershipStore,
  ContextGraphSubscriptionRecord,
  ContextGraphSubscriptionStore,
} from './dkg-agent-types.js';
import { readPreservedContextGraphCoreHosting } from './context-graph-subscription-policy.js';

/** The user left the graph while the approval of a request the node sent by itself was stored. */
export class JoinApprovalWithdrawnError extends Error {
  constructor(contextGraphId: string) {
    super(`Context graph "${contextGraphId}" was left before its join approval was stored`);
    this.name = 'JoinApprovalWithdrawnError';
  }
}

/**
 * Apply a join approval inside the caller's strict membership and subscription
 * lanes. The stores cannot share a transaction: snapshot before applying and
 * compensate attempted mutations in reverse order, including mutate-then-throw
 * stores. A legacy membership store without loadAll cannot safely be restored.
 * This boundary starts no work outside the caller's awaited write.
 */
export async function persistJoinApprovalTransaction(input: {
  membershipStore: ContextGraphMembershipStore | undefined;
  subscriptionStore: ContextGraphSubscriptionStore | undefined;
  membership: ContextGraphMembershipRecord;
  subscriptionRecord: ContextGraphSubscriptionRecord;
  normalizePrincipal: (type: ContextGraphMemberPrincipalType, id: string) => string;
  /** Capture after snapshots; assert after the hosting read, before mutation. */
  captureSubscriptionGuard: () => () => void;
  /**
   * Throws once the user has chosen otherwise than the approval stores. Asked
   * before the first mutation and after the last one: what came before this
   * write is not overridden, and what comes during it leaves nothing behind.
   */
  assertChoiceKept?: () => void;
}): Promise<void> {
  const { membershipStore, subscriptionStore, membership, subscriptionRecord,
    normalizePrincipal, captureSubscriptionGuard, assertChoiceKept } = input;
  const contextGraphId = subscriptionRecord.id;
  const normalizedPrincipalId = membership.principalId;
  let previousMembership: (ContextGraphMembershipRecord & {
    firstSeenAt?: number;
    updatedAt: number;
  }) | null = null;
  let previousMembershipKnown = membershipStore === undefined;
  if (membershipStore?.loadAll) {
    const rows = await membershipStore.loadAll();
    previousMembershipKnown = true;
    previousMembership = rows.find((row) =>
      row.contextGraphId === contextGraphId
      && row.principalType === membership.principalType
      && normalizePrincipal(row.principalType, row.principalId) === normalizedPrincipalId
    ) ?? null;
  }

  let previousSubscription: ContextGraphSubscriptionRecord | null = null;
  if (subscriptionStore) {
    previousSubscription = subscriptionStore.load
      ? await subscriptionStore.load(contextGraphId)
      : (await subscriptionStore.loadAll()).find((row) => row.id === contextGraphId) ?? null;
  }

  let membershipAttempted = false;
  let subscriptionAttempted = false;
  try {
    const assertCurrent = captureSubscriptionGuard();
    const hostedRecord = subscriptionStore
      ? await readPreservedContextGraphCoreHosting(subscriptionStore, subscriptionRecord, previousSubscription)
      : subscriptionRecord;
    assertChoiceKept?.();
    if (subscriptionStore) assertCurrent();
    if (membershipStore) {
      membershipAttempted = true;
      await membershipStore.upsert({
        ...membership,
        principalId: normalizedPrincipalId,
        updatedAt: Date.now(),
      });
    }
    if (subscriptionStore) {
      subscriptionAttempted = true;
      await subscriptionStore.save(hostedRecord);
    }
    assertChoiceKept?.();
  } catch (error) {
    const rollbackFailures: unknown[] = [];
    if (subscriptionAttempted && subscriptionStore) {
      try {
        await (previousSubscription
          ? subscriptionStore.save(previousSubscription)
          : subscriptionStore.delete(contextGraphId));
      } catch (rollbackError) {
        rollbackFailures.push(rollbackError);
      }
    }
    if (membershipAttempted && membershipStore && previousMembershipKnown) {
      try {
        if (previousMembership) await membershipStore.upsert(previousMembership);
        else {
          await membershipStore.delete(
            contextGraphId,
            membership.principalType,
            normalizedPrincipalId,
          );
        }
      } catch (rollbackError) {
        rollbackFailures.push(rollbackError);
      }
    }
    if (rollbackFailures.length > 0) {
      const originalMessage = error instanceof Error ? error.message : String(error);
      const rollbackMessage = rollbackFailures
        .map((rollbackError) => rollbackError instanceof Error
          ? rollbackError.message
          : String(rollbackError))
        .join('; ');
      throw new AggregateError(
        [error, ...rollbackFailures],
        `${originalMessage}; join-approval rollback failed: ${rollbackMessage}`,
      );
    }
    throw error;
  }
}
