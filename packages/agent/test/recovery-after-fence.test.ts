// SPDX-License-Identifier: Apache-2.0

/**
 * A recovery that the fence of the node's own legacy boundary refuses is tried again once that fence is down. A real
 * agent, its real boundary and a receiver lease that holds the fence; only the peer's answers are the test's own.
 */
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import type { AuthorCatalogScopeV1 } from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/index.js';
import { RECOVERY_FENCE_WAIT_MS } from '../src/internal/recovery-after-fence.js';
import { acquireRfc64LegacySwmBoundaryReceiverLeaseV1, initializeRfc64LegacySwmBoundaryV1 } from '../src/rfc64/legacy-swm-boundary-v1.js';
import { CG, shareOf, shownShare } from './_helpers/private-recovery.js';

const [OWNER, OTHER] = ['12D3KooWOwnerOfTheGraph', '12D3KooWOtherPeerOfIt'];
const SCOPE = Object.freeze({
  networkId: 'otp:20430', contextGraphId: CG, governanceChainId: null, governanceContractAddress: null, ownershipTransitionDigest: null,
  subGraphName: null, authorAddress: `0x${'11'.repeat(20)}`, era: '0', bucketCount: '1',
}) as AuthorCatalogScopeV1;
type Lane = 'ordinary-private' | 'selected-public';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function secureDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dkg-recovery-after-fence-'));
  await chmod(dir, 0o700);
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Long enough for a round that nothing holds up. */
async function rest(): Promise<void> {
  for (let turns = 0; turns < 300; turns += 1) await new Promise<void>((resolve) => { setImmediate(resolve); });
}

async function member(lane: Lane) {
  const store = new OxigraphStore();
  const agent = await DKGAgent.create({
    name: 'RecoveryAfterFence', dataDir: await secureDir(), listenPort: 0, listenHost: '127.0.0.1', store, chainAdapter: new NoChainAdapter(),
    nodeRole: 'edge', skills: [], rfc64CatalogActivation: { enabled: false },
  });
  cleanups.push(async () => { await agent.stop().catch(() => undefined); await store.close(); });
  await initializeRfc64LegacySwmBoundaryV1(agent, await secureDir(), store);
  const share = await shareOf(1, 'theirs');
  const internals = agent as any;
  internals.subscribedContextGraphs.set(CG, { subscribed: true, synced: false });
  const peers = [OWNER, OTHER];
  vi.spyOn(agent.node, 'libp2p', 'get').mockReturnValue({ getPeers: () => peers } as never);
  vi.spyOn(internals, 'planSharedMemorySyncContextGraphs').mockResolvedValue({ targets: [{ contextGraphId: CG, lane }] });
  vi.spyOn(internals, 'rfc64LegacySwmGossipAllowedForContextGraph').mockReturnValue(true);
  vi.spyOn(internals, 'rfc64LegacySwmApplyAllowedForScope').mockReturnValue(true);
  vi.spyOn(internals, 'getOrCreateSyncVerifyWorker').mockReturnValue({
    processSharedMemoryBatch: async (data: Quad[], meta: Quad[]) => ({
      verifiedData: data, verifiedMeta: meta, totalFetchedDataQuads: data.length, totalFetchedMetaQuads: meta.length,
      droppedDataTriples: 0, emptyResponses: 0, entityCreators: [],
    }),
  });
  /** The requests that reach a peer: whom, and for what. */
  const requests: string[] = [];
  const during = { request: async (): Promise<void> => undefined };
  vi.spyOn(internals, 'fetchSyncPages').mockImplementation(async (...args: unknown[]) => {
    const [, peerId, , , phase] = args as [unknown, string, string, boolean, string];
    requests.push(`${peerId.slice(-8)} ${phase}`);
    await during.request();
    const quads = phase === 'meta' ? share.meta : phase === 'snapshot' ? share.quads : [];
    return { quads, bytesReceived: 0, timedOut: false, resumedFromOffset: 0, nextOffset: quads.length, checkpointKey: phase, completed: true };
  });
  return {
    agent, requests, peers, during,
    recover: (peerId = OWNER) => agent.syncSharedMemoryFromPeerDetailed(peerId, [CG]),
    /** Raises the fence as a receiver does while it takes an author's list. */
    fence: () => acquireRfc64LegacySwmBoundaryReceiverLeaseV1(agent, SCOPE),
    shown: () => shownShare(store, share),
    leave: () => { internals.subscribedContextGraphs.delete(CG); },
  };
}

describe.each<Lane>(['ordinary-private', 'selected-public'])('a recovery that a fence refuses, %s', (lane) => {
  it('asks the peer nothing more when no fence is up', async () => {
    const { recover, requests, shown } = await member(lane);
    await recover();
    expect(await shown()).toEqual(['theirs 1', 'theirs-1']);
    const asked = [...requests];
    await rest();
    expect(requests).toEqual(asked);
  });

  it('is tried again once when the fence goes down, and not before', async () => {
    const { recover, fence, requests, shown } = await member(lane);
    const lease = await fence();
    await recover();
    expect(await shown()).toEqual([]);
    const asked = [...requests];
    await rest();
    expect(requests).toEqual(asked);
    lease.release();
    await vi.waitFor(async () => { expect(await shown()).toEqual(['theirs 1', 'theirs-1']); });
    await rest();
    // Once more what one round asks; content that arrived before is still here.
    expect(requests).toEqual([...asked, ...asked.filter((request) => !request.endsWith('snapshot'))]);
  });

  it('is one retry for all that were refused in the graph, also when the retry is refused itself', async () => {
    const { agent, recover, fence, during, shown } = await member(lane);
    const rounds = vi.spyOn(agent, 'syncSharedMemoryFromPeerDetailed');
    const lease = await fence();
    await recover(OWNER);
    await Promise.all([recover(OTHER), recover(OWNER)]);
    expect(rounds).toHaveBeenCalledTimes(3);
    let next: Awaited<ReturnType<typeof fence>> | undefined;
    during.request = async () => { next ??= await fence(); };
    lease.release();
    await vi.waitFor(() => { expect(next).toBeDefined(); });
    await rest();
    next!.release();
    await rest();
    expect(rounds).toHaveBeenCalledTimes(4);
    expect(rounds.mock.lastCall?.slice(0, 2)).toEqual([OWNER, [CG]]);
    expect(await shown()).toEqual([]);
    // The next recovery is one of its own.
    await recover();
    expect(await shown()).toEqual(['theirs 1', 'theirs-1']);
  });

  it.each<[string, (node: Awaited<ReturnType<typeof member>>) => void]>([
    ['the node stops', ({ agent }) => { agent.beginShutdown(); }],
    ['the graph was left', ({ leave }) => { leave(); }],
    ['the peer is gone', ({ peers }) => { peers.shift(); }],
  ])('is not tried again when %s before the fence goes down', async (_what, happen) => {
    const node = await member(lane);
    const lease = await node.fence();
    await node.recover();
    const asked = node.requests.length;
    happen(node);
    lease.release();
    await rest();
    expect(node.requests).toHaveLength(asked);
    expect(await node.shown()).toEqual([]);
  });

  it('is given up while the fence stays up, and the next refusal in the graph is tried again', async () => {
    const { recover, fence, requests, shown } = await member(lane);
    const lease = await fence();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    await recover();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    const asked = requests.length;
    await vi.advanceTimersByTimeAsync(RECOVERY_FENCE_WAIT_MS);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    await rest();
    expect(requests).toHaveLength(asked);
    await recover();
    lease.release();
    await vi.waitFor(async () => { expect(await shown()).toEqual(['theirs 1', 'theirs-1']); });
  });
});
