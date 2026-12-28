// SPDX-License-Identifier: Apache-2.0
import type { Rfc64AnnouncedCurrentHeadLaneV1 } from '../src/rfc64/announced-current-head-retry-v1.js';

declare const lane: Rfc64AnnouncedCurrentHeadLaneV1;
void lane.runPass({
  concurrency: 1,
  progress() {},
  async pull(target) {
    // @ts-expect-error Only the lane may change membership.
    target.remotePeerIds.add('peer');
    // @ts-expect-error An I/O operation cannot change retry bookkeeping.
    target.retryAt = 0;
    // @ts-expect-error Pulls see the announcement, never the retry count.
    void target.attempts;
  },
  failure(event) {
    // @ts-expect-error Observation cannot change the attempt budget.
    event.attempts++;
    // @ts-expect-error A failure observer cannot remove retained providers.
    event.remotePeerIds.clear();
  },
});
// @ts-expect-error Waiters receive only the announcement.
void lane.outstanding('graph')[0]?.pullRequested;
