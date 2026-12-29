// SPDX-License-Identifier: Apache-2.0

export interface ContextGraphJoinResult {
  ok: boolean;
  status: string;
  delivered: number | 'local';
  queued?: boolean;
  alreadyMember?: boolean;
  autoApproved?: boolean;
  /**
   * `approved-metadata-pending`: the curator approved this agent already and
   * the graph's member list is still on its way, so no request was sent.
   */
  joinState?: 'approved-metadata-pending';
  /** The request counts, but something that a later restart needs could not be stored. */
  warning?: string;
}

/** For a request by hand whose sender had perhaps left the graph before. */
export const joinWishNotStoredWarning = (reason: string): string => (
  `The node could not store that you want this context graph again (${reason}). If you had left it before, the node no longer `
  + 'repeats your join request after a restart. Resolve the store error, then ask to join again.'
);
