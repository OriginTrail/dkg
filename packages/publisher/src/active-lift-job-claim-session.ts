// SPDX-License-Identifier: Apache-2.0

import type { PublishResult } from './publisher.js';
import type { LiftJob, LiftJobState } from './lift-job.js';
import type {
  ActiveLiftJobClaim,
  ActiveLiftJobClaimSession,
  ExecutionFailureEvidence,
} from './async-lift-publisher-types.js';
import type {
  ActiveLiftJobClaimTransitionBoundary,
  LiftJobTransitionScope,
} from './lift-job-transition-scope.js';

export interface ActiveLiftJobClaimMutations {
  update(
    current: LiftJob,
    scope: LiftJobTransitionScope,
    status: LiftJobState,
    data?: Partial<LiftJob>,
  ): Promise<void>;
  recordPublishResult(
    current: LiftJob,
    scope: LiftJobTransitionScope,
    publishResult: PublishResult,
    options?: { publicByteSize?: number },
  ): Promise<LiftJob>;
  recordExecutionFailure(
    current: LiftJob,
    scope: LiftJobTransitionScope,
    failedFromState: LiftJobState,
    error: unknown,
    evidence?: ExecutionFailureEvidence,
  ): Promise<LiftJob>;
}

/**
 * Claim-bound transition authority. Every operation crosses the same ownership boundary before
 * its state-specific mutation runs; callers cannot accidentally fall back to a by-id write.
 */
export class DefaultActiveLiftJobClaimSession implements ActiveLiftJobClaimSession {
  constructor(
    readonly claim: ActiveLiftJobClaim,
    private readonly boundary: ActiveLiftJobClaimTransitionBoundary,
    private readonly mutations: ActiveLiftJobClaimMutations,
  ) {}

  async update(status: LiftJobState, data: Partial<LiftJob> = {}): Promise<void> {
    await this.boundary.run(async (current, scope) => {
      await this.mutations.update(current, scope, status, data);
    });
  }

  async recordPublishResult(
    publishResult: PublishResult,
    options: { publicByteSize?: number } = {},
  ): Promise<LiftJob> {
    return await this.boundary.run(
      async (current, scope) =>
        await this.mutations.recordPublishResult(current, scope, publishResult, options),
    );
  }

  async recordExecutionFailure(
    failedFromState: LiftJobState,
    error: unknown,
    evidence?: ExecutionFailureEvidence,
  ): Promise<LiftJob> {
    return await this.boundary.run(
      async (current, scope) =>
        await this.mutations.recordExecutionFailure(current, scope, failedFromState, error, evidence),
    );
  }
}

