// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Rfc64CatalogMethods } from '../src/dkg-agent-rfc64-catalog.js';
import { Rfc64BackgroundWorkDispatcherV1 } from '../src/rfc64/background-work-dispatcher-v1.js';

const MINUTE = 60_000;

/** An agent whose authority refreshes ask for the recovery of one registered public graph. */
function recovery(promote: () => Promise<unknown>) {
  const onError = vi.fn();
  const dispatcher = new Rfc64BackgroundWorkDispatcherV1(onError);
  const log = { warn: vi.fn(), debug: vi.fn() };
  const replay = vi.fn(async () => Object.freeze({ requested: 1, failed: 0 }));
  const host = {
    log,
    rfc64BackgroundWorkDispatcherV1: dispatcher,
    promoteRfc64OwnerSignedSwmInventoriesV1: vi.fn(promote),
    requestRfc64CatalogHeadReplaysFromConnectedPeersV1: replay,
  };
  const schedule = (Rfc64CatalogMethods.prototype as unknown as {
    scheduleRfc64AuthorityAcceptedCatalogRecoveryV1(contextGraphId: string, policyDigest: string): void;
  }).scheduleRfc64AuthorityAcceptedCatalogRecoveryV1;
  return {
    dispatcher, log, onError, promote: host.promoteRfc64OwnerSignedSwmInventoriesV1, replay,
    /** One refresh of the graph's authority, with the quick retries that it may start. */
    refresh: async () => {
      schedule.call(host, 'public-cg', `0x${'11'.repeat(32)}`);
      await vi.advanceTimersByTimeAsync(6_000);
      await dispatcher.whenIdle();
    },
  };
}

describe('carrying the shares from before a registration over', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('tries again after growing pauses and warns once for each reason', async () => {
    let reason = 'share is only half here';
    const node = recovery(async () => { throw new Error(reason); });

    // Three hours with a refresh every minute.
    for (let minute = 0; minute < 180; minute += 1) {
      await node.refresh();
      await vi.advanceTimersByTimeAsync(MINUTE - 6_000);
    }
    // Four at first (three quick retries), then after 1, 2, 4 and 8 minutes, and every 10 minutes from minute 15 on.
    expect(node.promote).toHaveBeenCalledTimes(4 + 4 + 16);
    expect(node.log.warn).toHaveBeenCalledTimes(1);
    expect(node.log.warn.mock.calls[0]![1]).toMatch(/"public-cg" before its registration.*share is only half here/u);
    expect(node.onError).not.toHaveBeenCalled();

    reason = 'another reason';
    for (let minute = 0; minute < 11; minute += 1) {
      await node.refresh();
      await vi.advanceTimersByTimeAsync(MINUTE - 6_000);
    }
    expect(node.log.warn).toHaveBeenCalledTimes(2);
    await node.dispatcher.closeAndDrain();
  });

  it('still asks the peers for their lists on every refresh while its own cannot be carried over', async () => {
    const node = recovery(async () => { throw new Error('share is only half here'); });
    await node.refresh();
    await node.refresh();
    expect(node.promote).toHaveBeenCalledTimes(4);
    expect(node.replay).toHaveBeenCalledTimes(2);
    await node.dispatcher.closeAndDrain();
  });

  it('runs with every refresh again once it has worked', async () => {
    let works = false;
    const node = recovery(async () => { if (!works) throw new Error('share is only half here'); });
    await node.refresh();
    works = true;
    await vi.advanceTimersByTimeAsync(MINUTE);
    await node.refresh();
    await node.refresh();
    expect(node.promote).toHaveBeenCalledTimes(4 + 2);
    await node.dispatcher.closeAndDrain();
  });
});
