// SPDX-License-Identifier: Apache-2.0
/** Only the attempts of a queue that sets `checkTimeoutMs` can check: an owner without one is refused at compile time. */
import {
  SubscriptionRetryExecutor,
  type SubscriptionRetryLease,
  type SubscriptionRetryOptions,
  type TimedSubscriptionRetryLease,
} from '../src/subscription-retry-executor.js';

const common = { signal: new AbortController().signal, now: () => 0, maxConcurrent: 1, failed: () => {} };
const work = async (_signal: AbortSignal) => 0;
const checks = (_row: unknown, lease: TimedSubscriptionRetryLease) => lease.check(work);
const doesNotCheck = async (_row: unknown, lease: SubscriptionRetryLease) => (lease.isCurrent() ? 0 : undefined);

new SubscriptionRetryExecutor<null>({ ...common, checkTimeoutMs: 1_000, attempt: (_row, lease) => lease.check(work) });
new SubscriptionRetryExecutor<null>({ ...common, checkTimeoutMs: 1_000, attempt: doesNotCheck });
new SubscriptionRetryExecutor<null>({ ...common, attempt: doesNotCheck });

// @ts-expect-error The queue has no time for a check.
new SubscriptionRetryExecutor<null>({ ...common, attempt: (_row, lease) => lease.check(work) });
// @ts-expect-error Nor does it take an attempt that relies on one.
new SubscriptionRetryExecutor<null>({ ...common, attempt: checks });
// @ts-expect-error A time that may be missing is none.
const maybeTimed: SubscriptionRetryOptions<null> = { ...common, checkTimeoutMs: undefined, attempt: checks };
void maybeTimed;
