// SPDX-License-Identifier: Apache-2.0

/**
 * Marketplace calls at once between two real nodes (OT-RFC-27): the agent's
 * marketplace messages, over the messenger and libp2p on loopback. A gateway's
 * calls may all go to one seller, each as a request of one protocol on one
 * connection. libp2p bounds how many of those a node takes, and how many it
 * takes on a connection it is still setting up.
 */
import { multiaddr } from '@multiformats/multiaddr';
import { DKGNode, InMemoryMessageIdempotencyStore, InMemoryProtocolOutboxStore, ProtocolRouter } from '@origintrail-official/dkg-core';
import { PEER_LIMITS } from '@origintrail-official/dkg-marketplace';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { MarketplaceAgentMethods } from '../../agent/src/dkg-agent-marketplace.js';
import { Messenger } from '../../agent/src/p2p/messenger.js';
import { turnLimitsOf } from '../../marketplace/src/gateway-turns.js';
import { MAX_PARALLEL_CALLS } from '../../marketplace/src/places.js';

const { registerMarketplaceHandlers, sendMarketplaceMessage } = MarketplaceAgentMethods.prototype;

interface Peer {
  node: DKGNode;
  messenger: Messenger;
}

const peers: Peer[] = [];

async function startPeer(): Promise<Peer> {
  const node = new DKGNode({ listenAddresses: ['/ip4/127.0.0.1/tcp/0'], enableMdns: false });
  const messenger = new Messenger({
    router: new ProtocolRouter(node),
    idempotencyStore: new InMemoryMessageIdempotencyStore(),
    outboxStore: new InMemoryProtocolOutboxStore(),
  });
  peers.push({ node, messenger });
  await node.start();
  return { node, messenger };
}

let buyer: Peer;
let seller: Peer;

beforeAll(async () => {
  buyer = await startPeer();
  seller = await startPeer();
  await buyer.node.libp2p.dial(multiaddr(seller.node.multiaddrs[0]!));
}, 30_000);

afterAll(async () => {
  await Promise.all(peers.map(({ node }) => node.stop()));
});

/** The most calls a gateway has under way at once. */
const MOST = turnLimitsOf({ parallelCalls: MAX_PARALLEL_CALLS }).calls;

/**
 * Send `MOST` calls in the same instant. The seller answers none before the last one is there, and `whenAllCame` has
 * run. Returns what each call was answered, and how many the seller was handed.
 */
async function sendAll(name: string, whenAllCame?: () => void): Promise<{ answered: number[]; handed: number }> {
  let handed = 0;
  let theLastCame!: () => void;
  const allCame = new Promise<void>((resolve) => { theLastCame = resolve; });
  const remove = registerMarketplaceHandlers.call(seller as never, {
    quote: async (payload) => payload,
    serve: async (payload) => {
      if (++handed === MOST) {
        whenAllCame?.();
        theLastCame();
      }
      await allCame;
      return payload;
    },
  }, { quote: PEER_LIMITS.quoteRequestBytes, serve: PEER_LIMITS.serveRequestBytes });
  try {
    const answers = await Promise.all(Array.from({ length: MOST }, (_, i) => sendMarketplaceMessage.call(
      buyer as never, seller.node.peerId, 'serve', new Uint8Array([i]),
      { timeoutMs: 15_000, maxReadBytes: PEER_LIMITS.serveResponseBytes, messageId: `${name}-${i}` },
    )));
    return { answered: answers.map((answer) => answer[0]!), handed };
  } finally {
    remove();
  }
}

const EACH = { answered: Array.from({ length: MOST }, (_, i) => i), handed: MOST };

it('carries every call a gateway may have under way to one seller at once, on a connection just opened', async () => {
  expect(await sendAll('new')).toEqual(EACH);
}, 30_000);

it('answers every one of them when the connection fails while they run, and hands none to the seller twice', async () => {
  // As the node ends a connection whose peer no longer answers its pings. The calls are then all sent again at once.
  const failed = () => buyer.node.libp2p.getConnections().forEach((c) => c.abort(new Error('The operation was aborted due to timeout')));
  expect(await sendAll('failed', failed)).toEqual(EACH);
}, 30_000);
