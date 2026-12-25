import { afterEach, describe, expect, it, vi } from 'vitest';
import { SYNC_PAGE_SIZE } from '../src/dkg-agent-constants.js';
import { type DurableMetaContinuation } from '../src/sync/requester/durable-sync.js';
import { formatSyncNotServable } from '../src/sync/not-servable.js';
import { getSyncCheckpointKey } from '../src/sync/checkpoint/state.js';
import { asset, createTwoRoundHarness, ordered, makeScenario, primeResumeRefusal } from './_helpers/durable-manifest-continuation.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('durable DATA resume refusal', () => {


  it.each([
    [false, false], [true, false],
  ])('reports the refused current generation after a primed jump (rebound: %s, out of order: %s)', async (rebound, outOfOrder) => {
    const { contextGraphId, remotePeerId, x, y } = makeScenario('responder-misaligned', (cg) => ({
      x: ordered([asset(cg, 1), asset(cg, 3)]),
      y: ordered([asset(cg, 1), asset(cg, 3), asset(cg, 5)]),
    }));
    const { harness, prefix, key, established, current, currentMeta, currentDigest } = await primeResumeRefusal(contextGraphId, remotePeerId, x, y, rebound);
    expect(currentDigest === established.manifestDigest).toBe(!rebound);

    // This responder's rows at the boundary belong to the graph before it.
    const continuation: DurableMetaContinuation = { requesterScope: 'durable-recovery-meta:misaligned' };
    const misaligned = await harness.runDetailed({
      meta: currentMeta,
      dataPage: (offset) => offset === 0 ? [...prefix, ...current.slice(1).flatMap(entry => entry.payload)] : offset === prefix.length ? (outOfOrder ? [...current[1]!.payload, ...prefix] : prefix) : [],
    }, continuation);
    expect(misaligned.result.complete).toBe(false);
    expect(harness.checkpointStore.get(key)).toBeUndefined();
    // The round tells the recovery owner which boundary the peer's rows refused.
    expect('decision' in misaligned ? misaligned.decision.resumeRejection : undefined)
      .toEqual({ manifestDigest: currentDigest, offset: prefix.length });

    const rejectedSession = harness.dataRequests.at(-1)?.syncSessionId;
    harness.dataRequests.length = 0;
    const restarted = await harness.run({
      meta: currentMeta,
      dataPage: (offset) => offset === 0 ? [...prefix, ...current.slice(1).flatMap(entry => entry.payload)] : [],
    });
    expect(harness.dataRequests.map(({ offset }) => offset)).toEqual([0]);
    expect(harness.dataRequests[0]?.syncSessionId).not.toBe(rejectedSession);
    expect(restarted.complete).toBe(true);
  });


  it.each([false, true].flatMap(rebound => [false, true].flatMap(acrossPages => [false, true].map(fullSnapshot =>
    ({ rebound, acrossPages, fullSnapshot })))))('rejects eligible descending partitions after a primed jump: $rebound/$acrossPages/$fullSnapshot', async ({ rebound, acrossPages, fullSnapshot }) => {
    const { contextGraphId, remotePeerId, x, y } = makeScenario('responder-misaligned', (cg) => ({
      x: ordered([asset(cg, 1), asset(cg, 3), asset(cg, 5, { tripleCount: acrossPages ? SYNC_PAGE_SIZE : 4 }), asset(cg, 7)]),
      y: ordered([asset(cg, 1), asset(cg, 3), asset(cg, 5, { tripleCount: acrossPages ? SYNC_PAGE_SIZE : 4 }), asset(cg, 7), asset(cg, 9)]),
    }));
    const { harness, prefix, key, established, current, currentMeta, currentDigest } = await primeResumeRefusal(contextGraphId, remotePeerId, x, y, rebound);
    expect(currentDigest === established.manifestDigest).toBe(!rebound);

    // C then B are both after the resumed A boundary: only the ordering guard refuses them.
    harness.storedAssetUals.length = 0;
    const continuation: DurableMetaContinuation = { requesterScope: 'durable-recovery-meta:misaligned' };
    const misaligned = await harness.runDetailed({
      meta: currentMeta, requireCompleteSnapshot: fullSnapshot,
      dataPage: (offset) => offset === 0 ? [...prefix, ...current.slice(1).flatMap(entry => entry.payload)]
        : offset === prefix.length ? (acrossPages ? current[2]!.payload : [...current[2]!.payload, ...current[1]!.payload])
        : acrossPages && offset === prefix.length + current[2]!.payload.length ? current[1]!.payload : [],
    }, continuation);
    expect(misaligned.result.complete).toBe(false);
    expect(harness.warnings).toContainEqual(expect.stringContaining('Durable DATA partitions are not in manifest order'));
    expect(harness.storedAssetUals).toEqual([]);
    expect(harness.checkpointStore.get(key)).toBeUndefined();
    // The round tells the recovery owner which boundary the peer's rows refused.
    expect('decision' in misaligned ? misaligned.decision.resumeRejection : undefined)
      .toEqual({ manifestDigest: currentDigest, offset: prefix.length });

    const rejectedSession = harness.dataRequests.at(-1)?.syncSessionId;
    harness.dataRequests.length = 0;
    const restarted = await harness.run({
      meta: currentMeta,
      dataPage: (offset) => offset === 0 ? [...prefix, ...current.slice(1).flatMap(entry => entry.payload)] : [],
    });
    expect(harness.dataRequests.map(({ offset }) => offset)).toEqual(acrossPages
      ? [0, current.reduce((rows, entry) => rows + entry.payload.length, 0)] : [0]);
    expect(harness.dataRequests[0]?.syncSessionId).not.toBe(rejectedSession);
    expect(restarted.complete).toBe(true);
  });

  it.each([true, false])('verifies the rows before a refused page like any others (intact: %s)', async (intact) => {
    const { contextGraphId, remotePeerId, x } = makeScenario('refused-page', (cg) => ({
      x: ordered([asset(cg, 1, { tripleCount: SYNC_PAGE_SIZE }), asset(cg, 3)]), y: [],
    }));
    const harness = createTwoRoundHarness(contextGraphId, remotePeerId);
    const first = x[0]!.payload;
    const result = await harness.run({
      meta: x.flatMap(entry => entry.meta),
      dataPage: offset => offset > 0 ? new Error(formatSyncNotServable('store-deadline', 60_000))
        : intact ? first : [{ ...first[0]!, object: '"changed on the way"' }, ...first.slice(1)],
    });
    expect(harness.dataRequests.map(({ offset }) => offset)).toEqual([0, SYNC_PAGE_SIZE]);
    expect(result.complete).toBe(false);
    expect(result.backoffWorthyFailures ?? 0).toBe(0);
    expect(harness.storedAssetUals).toEqual(intact ? [x[0]!.ual] : []);
    expect(harness.checkpointStore.get(getSyncCheckpointKey(remotePeerId, contextGraphId, false, 'data'))?.offset ?? 0)
      .toBe(intact ? SYNC_PAGE_SIZE : 0);
  });
});
