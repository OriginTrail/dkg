// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Rfc64CatalogMethods } from '../src/dkg-agent-rfc64-catalog.js';
import { Rfc64BackgroundWorkDispatcherV1 } from '../src/rfc64/background-work-dispatcher-v1.js';
import { Rfc64PeerRefusedReplayErrorV1, Rfc64PublicCatalogTransportErrorV1 } from '../src/rfc64/public-catalog-transport-v1.js';

/**
 * A member that was let in by a join asks the connected nodes for their lists.
 * The curator answers at once; another member refuses until it has the member
 * list that names this node; a third node is not in the graph at all.
 */

const GRAPH = 'members-only';
const CURATOR = 'curator';
const MEMBER = 'member';
const OUTSIDER = 'outsider';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

type Methods = {
  rfc64CatalogReplayTransportV1(): { requestPeer(graph: string, peer: string): Promise<{ status: string }> };
  scheduleRfc64AuthorityAcceptedCatalogRecoveryV1(
    graph: string, digest: string, options: { awaitsProviderAuthorization?: boolean; retryIncompletePrivate?: boolean },
  ): void;
};

function joinedNode() {
  const methods = Rfc64CatalogMethods.prototype as unknown as Methods;
  const dispatcher = new Rfc64BackgroundWorkDispatcherV1(vi.fn());
  const connected = new Set([CURATOR, MEMBER, OUTSIDER]);
  const refusing = new Set([MEMBER]);
  const asked: string[] = [];
  const host = {
    config: { rfc64CatalogDeploymentProfile: { networkId: 'otp:20430' } },
    node: { libp2p: { getPeers: () => [...connected] } },
    rfc64PublicCatalogServiceV1: {
      requestCatalogHeadReplay: async ({ remotePeerId }: { remotePeerId: string }) => {
        asked.push(remotePeerId);
        if (remotePeerId === OUTSIDER) {
          throw new Rfc64PublicCatalogTransportErrorV1('catalog-transport-policy-denied', 'our own policy does not know it');
        }
        if (refusing.has(remotePeerId)) throw new Rfc64PeerRefusedReplayErrorV1('catalog-transport-policy-denied', 'refused');
        return { heads: [] };
      },
    },
    rfc64BackgroundWorkDispatcherV1: dispatcher,
    promoteRfc64OwnerSignedSwmInventoriesV1: async () => undefined,
    rfc64CatalogReplayRecoveryRuntimeV1: () => ({ status: () => ({ failed: false, unverified: false }) }),
    requestRfc64CatalogHeadReplaysFromConnectedPeersV1: async () => {
      const transport = methods.rfc64CatalogReplayTransportV1.call(host as never);
      const answers = await Promise.all([...connected].map((peer) => transport.requestPeer(GRAPH, peer)));
      return { requested: answers.filter(({ status }) => status === 'completed').length, failed: 0 };
    },
  };
  return {
    connected, refusing, dispatcher,
    recover: (options = { awaitsProviderAuthorization: true, retryIncompletePrivate: true }) => {
      methods.scheduleRfc64AuthorityAcceptedCatalogRecoveryV1.call(host as never, GRAPH, `0x${'11'.repeat(32)}`, options);
    },
    rounds: () => asked.filter((peer) => peer === CURATOR).length,
  };
}

describe('the requests of a joined member while another member refuses it', () => {
  it('go on until that member answers, and then stop', async () => {
    const node = joinedNode();
    node.recover();
    await vi.advanceTimersByTimeAsync(1_250);
    expect(node.rounds()).toBe(3);
    node.refusing.clear();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(node.rounds()).toBe(4);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(node.rounds()).toBe(4);
    await node.dispatcher.closeAndDrain();
  });

  it('stop when that member has left', async () => {
    const node = joinedNode();
    node.recover();
    await vi.advanceTimersByTimeAsync(0);
    node.connected.delete(MEMBER);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(node.rounds()).toBe(2);
    await node.dispatcher.closeAndDrain();
  });

  it('end after nine rounds when it never answers', async () => {
    const node = joinedNode();
    node.refusing.add(CURATOR);
    node.recover();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(node.rounds()).toBe(9);
    await node.dispatcher.closeAndDrain();
  });

  it('take one round when only a node outside of the graph is refused, or without a join', async () => {
    const joined = joinedNode();
    joined.refusing.clear();
    joined.recover();
    const other = joinedNode();
    other.recover({ awaitsProviderAuthorization: false, retryIncompletePrivate: true });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect([joined.rounds(), other.rounds()]).toEqual([1, 1]);
    await joined.dispatcher.closeAndDrain();
    await other.dispatcher.closeAndDrain();
  });
});
