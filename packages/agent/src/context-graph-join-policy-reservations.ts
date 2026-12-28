// SPDX-License-Identifier: Apache-2.0

export interface ContextGraphJoinPolicyRateReservation {
  allowed: boolean;
  contextGraphApprovalsLastHour: number;
  nodeApprovalsLastHour: number;
  reason?: 'context-graph-rate-limit' | 'node-rate-limit';
}


/** Durable lifecycle of an automatic approval reservation, including unused release and repair. */
export interface ContextGraphJoinPolicyReservations {
  getAutomaticApprovalUsage(
    contextGraphId: string,
    timestamp: number,
  ): Promise<{
    contextGraphApprovalsLastHour: number;
    nodeApprovalsLastHour: number;
  }>;
  reserveAutomaticApproval(input: {
    contextGraphId: string;
    timestamp: number;
    contextGraphLimit: number;
    nodeLimit: number;
    actor: string;
    agentAddress: string;
    requestDigest: string;
    policyVersion: number;
    /** Monotonic generation of the exact policy that authorized this request. */
    policyEpoch: number;
  }): Promise<ContextGraphJoinPolicyRateReservation>;
  /**
   * Durably mark the exact reservation before crossing the membership
   * mutation boundary. This distinguishes an admission repair from an unused
   * or abandoned rate-limit reservation after a daemon restart.
   */
  markAutomaticApprovalRepairPending(input: {
    contextGraphId: string;
    requestDigest: string;
    policyEpoch: number;
  }): Promise<boolean>;
  /** Load an unfinished post-mutation repair without relying on delegation validity. */
  getAutomaticApprovalRepair(
    contextGraphId: string,
    requestDigest: string,
  ): Promise<{
    policyEpoch: number;
    actor: string;
    agentAddress: string;
  } | null>;
  /**
   * Idempotently record the durable admission authorized by the exact policy
   * snapshot that reserved it. Returns false when no matching reservation
   * exists; callers must never infer recency from wall-clock timestamps.
   */
  commitAutomaticApproval(input: {
    contextGraphId: string;
    timestamp: number;
    actor: string;
    agentAddress: string;
    requestDigest: string;
    policyEpoch: number;
    details?: Record<string, unknown>;
  }): Promise<boolean>;
  /**
   * Release an unused reservation: one still reserved and not marked for
   * repair. An admission that ends pending before its membership mutation
   * releases its reservation, so the hourly caps count admissions, not
   * attempts. Returns false when there was nothing to release. Optional:
   * without it a reservation leaves the window by age, as before.
   */
  releaseAutomaticApproval?(input: {
    contextGraphId: string;
    requestDigest: string;
    policyEpoch: number;
    timestamp: number;
    reason: string;
  }): Promise<boolean>;
}
