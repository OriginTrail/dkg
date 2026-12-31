// SPDX-License-Identifier: Apache-2.0

/**
 * Two members of a private graph. The other one comes back later than this
 * node: it refuses our request for its catalog lists until it has accepted the
 * graph's policy, and right after that it asks us for ours.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Rfc64CatalogMethods } from '../src/dkg-agent-rfc64-catalog.js';
import { SwmChangeNoticeMethods } from '../src/dkg-agent-swm-change-notice.js';
import { ASK_BACK_INTERVAL_MS } from '../src/internal/ask-back-for-lists.js';
import { answerRfc64CatalogHeadReplayRequestV1 } from '../src/internal/catalog-head-replay-peers.js';
import { Rfc64BackgroundWorkDispatcherV1 } from '../src/rfc64/background-work-dispatcher-v1.js';
import { Rfc64PeerRefusedReplayErrorV1, Rfc64PublicCatalogTransportErrorV1 } from '../src/rfc64/public-catalog-transport-v1.js';

const GRAPH = 'members-only';
const NETWORK = 'otp:20430';
const POLICY = `0x${'ab'.repeat(32)}`;
const OWNER = '12D3KooWOwnerOfTheGraph';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

type Transport = { requestPeer(graph: string, peer: string): Promise<{ status: string }> };

function member({ accessPolicy = 1 }: { accessPolicy?: number } = {}) {
  const catalog = Rfc64CatalogMethods.prototype as unknown as {
    rfc64CatalogReplayTransportV1(): Transport;
    noteRfc64CatalogReplayPeerDisconnectedV1(peer: string): void;
  };
  const dispatcher = new Rfc64BackgroundWorkDispatcherV1(vi.fn());
  const pending = new Set<string>();
  const asked: string[] = [];
  const owner: { failure: Error | null } = { failure: null };
  const host = {
    config: { rfc64CatalogDeploymentProfile: { networkId: NETWORK } },
    // The graph is registered on the chain, so no join state backs its policy.
    isRfc64JoinDerivedAcceptedAuthorityV1: () => false,
    readAcceptedRfc64CatalogAccessSnapshotV1: () => ({ policyDigest: POLICY, policy: { accessPolicy } }),
    rfc64PublicCatalogServiceV1: {
      requestCatalogHeadReplay: async ({ remotePeerId }: { remotePeerId: string }) => {
        asked.push(remotePeerId);
        if (owner.failure) throw owner.failure;
        return { heads: [] };
      },
    },
    rfc64BackgroundWorkDispatcherV1: dispatcher,
    log: { warn: vi.fn(), debug: vi.fn() },
    rfc64CatalogReplayRecoveryRuntimeV1: () => ({ status: () => ({ failed: false, unverified: false }) }),
    swmChangeNotifierV1: () => ({ afterNewFollower: vi.fn() }),
    markRfc64CatalogReplayPeerPendingV1: (_graph: string, peer: string) => { pending.add(peer); return {}; },
    continueRfc64CatalogHeadReplayRecoveryV1: async (graph: string) => {
      const peers = [...pending];
      pending.clear();
      await Promise.all(peers.map((peer) => request(graph, peer)));
    },
  };
  const request = (graph = GRAPH, peer = OWNER) => catalog.rfc64CatalogReplayTransportV1.call(host as never)
    .requestPeer(graph, peer).catch(() => ({ status: 'failed' }));
  return {
    owner, dispatcher,
    /** Our own request, as a connection makes it. */
    request,
    /** The owner asks for our lists. */
    asksUs: async () => {
      answerRfc64CatalogHeadReplayRequestV1({
        request: { networkId: NETWORK, contextGraphId: GRAPH, policyDigest: POLICY } as never,
        remotePeerId: OWNER,
        ...SwmChangeNoticeMethods.prototype.swmCatalogHeadReplayFollowerPortsV1.call(host as never),
        acceptedPolicyDigest: POLICY,
        queue: () => Object.freeze({ status: 'busy' as const }),
        log: { info: vi.fn(), warn: vi.fn() },
      });
      await vi.advanceTimersByTimeAsync(0);
    },
    leaves: () => catalog.noteRfc64CatalogReplayPeerDisconnectedV1.call(host as never, OWNER),
    count: () => asked.length,
  };
}

const refusal = () => new Rfc64PeerRefusedReplayErrorV1('catalog-transport-policy-denied', 'refused');

describe('a peer that asks for our lists', () => {
  it.each([
    ['refused', refusal],
    ['failed', () => new Error('stream reset')],
  ])('is asked again at once when our last request to it was %s, and not again once it answered', async (_how, failure) => {
    const node = member();
    node.owner.failure = failure();
    await node.request();
    expect(node.count()).toBe(1);

    node.owner.failure = null;
    await node.asksUs();
    expect(node.count()).toBe(2);

    for (let ask = 0; ask < 5; ask += 1) {
      await vi.advanceTimersByTimeAsync(ASK_BACK_INTERVAL_MS);
      await node.asksUs();
    }
    expect(node.count()).toBe(2);
    await node.dispatcher.closeAndDrain();
  });

  it('gets no request when it answered the last one, or was never asked', async () => {
    const quiet = member();
    await quiet.asksUs();
    expect(quiet.count()).toBe(0);
    await quiet.request();
    await quiet.asksUs();
    expect(quiet.count()).toBe(1);
    await quiet.dispatcher.closeAndDrain();
  });

  it('gets one request per interval while its connection comes and goes and it still refuses', async () => {
    const node = member();
    node.owner.failure = refusal();
    let own = 0;
    for (let flap = 0; flap < 20; flap += 1) {
      await node.request();
      own += 1;
      await node.asksUs();
      node.leaves();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(node.count() - own).toBe(1);

    await vi.advanceTimersByTimeAsync(ASK_BACK_INTERVAL_MS);
    await node.request();
    await node.asksUs();
    expect(node.count() - own - 1).toBe(2);
    await node.dispatcher.closeAndDrain();
  });

  it('gets none when our own policy does not let us ask it, and none in a public graph', async () => {
    const outsider = member();
    outsider.owner.failure = new Rfc64PublicCatalogTransportErrorV1('catalog-transport-policy-denied', 'our own policy does not know it');
    await outsider.request();
    await outsider.asksUs();
    expect(outsider.count()).toBe(1);

    const open = member({ accessPolicy: 0 });
    open.owner.failure = refusal();
    await open.request();
    await open.asksUs();
    expect(open.count()).toBe(1);
    await Promise.all([outsider.dispatcher.closeAndDrain(), open.dispatcher.closeAndDrain()]);
  });
});
