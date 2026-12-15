// SPDX-License-Identifier: Apache-2.0
export type SyncBackpressureBusyReason = 'queue_full' | 'queue_timeout' | 'displaced';

export class SyncBackpressureBusyError extends Error {
  readonly reason: SyncBackpressureBusyReason;
  reported: 'summary' | 'logged' | 'not-reported' = 'not-reported';

  /** `state`: slots and queue when an admission was refused at once (`queue_full`), for its reporter. */
  constructor(message: string, reason: SyncBackpressureBusyReason = 'queue_full', readonly state?: string) {
    super(message);
    this.name = 'SyncBackpressureBusyError';
    this.reason = reason;
  }
}

/** Return local admission pressure through the standard Error.cause chain. */
export function getSyncBackpressureBusyError(
  error: unknown,
): SyncBackpressureBusyError | undefined {
  const seen = new Set<Error>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    if (current instanceof SyncBackpressureBusyError) return current;
    seen.add(current);
    current = current.cause;
  }
  return undefined;
}

export function reservedSyncAdmissionUnavailable(label: string): SyncBackpressureBusyError {
  return new SyncBackpressureBusyError(
    `Sync backpressure rejected ${label}: reserved-only admission requires an enabled reserve`, 'queue_full',
  );
}
