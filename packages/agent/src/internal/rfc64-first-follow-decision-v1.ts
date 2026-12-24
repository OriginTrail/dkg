// SPDX-License-Identifier: Apache-2.0

/**
 * Whether the node's decision to follow a graph is still on its way, and
 * whether it has reached one for that graph since it started. Until the first
 * one, a graph the node wants is not refused: its shared memory is pending.
 */

/** The parts of the responsibility scheduler's queues that hold a graph. */
export interface Rfc64ResponsibilityScheduleReadsV1 {
  readonly targets: { has(contextGraphId: string): boolean };
  readonly activeTargets: { has(contextGraphId: string): boolean };
  readonly retryTimers: { has(key: string): boolean };
  readonly finalizedAbsenceRetries: { get(contextGraphId: string): { readonly key: string } | undefined };
}

/** What a subscription says about wanting the graph. */
interface Rfc64FollowIntentV1 {
  readonly subscribed?: boolean;
  readonly coreHosted?: boolean;
}

const decidedByOwner = new WeakMap<object, Set<string>>();

const wanted = (subscription: Rfc64FollowIntentV1 | undefined): boolean =>
  subscription?.subscribed === true || subscription?.coreHosted === true;

/** A decision for this graph is queued, running or waiting to be retried. */
export function isRfc64ResponsibilityScheduledV1(
  schedule: Rfc64ResponsibilityScheduleReadsV1,
  contextGraphId: string,
): boolean {
  const retry = schedule.finalizedAbsenceRetries.get(contextGraphId);
  return schedule.targets.has(contextGraphId) || schedule.activeTargets.has(contextGraphId)
    || (retry !== undefined && schedule.retryTimers.has(retry.key));
}

/**
 * Note a decision, yes or no, that was reached for a graph the node wanted.
 * One made for an unwanted graph, such as a saved row before it is restored,
 * says nothing about the graph once it is wanted.
 */
export function recordRfc64FollowDecisionV1(
  owner: object,
  contextGraphId: string,
  subscription: Rfc64FollowIntentV1 | undefined,
): void {
  if (!wanted(subscription)) return;
  const decided = decidedByOwner.get(owner) ?? new Set<string>();
  decidedByOwner.set(owner, decided.add(contextGraphId));
}

/** The node wants the graph and its first decision about it is still on its way. */
export function awaitsRfc64FirstFollowDecisionV1(
  owner: object,
  contextGraphId: string,
  subscription: Rfc64FollowIntentV1 | undefined,
  schedule: Rfc64ResponsibilityScheduleReadsV1,
): boolean {
  return wanted(subscription)
    && decidedByOwner.get(owner)?.has(contextGraphId) !== true
    && isRfc64ResponsibilityScheduledV1(schedule, contextGraphId);
}
