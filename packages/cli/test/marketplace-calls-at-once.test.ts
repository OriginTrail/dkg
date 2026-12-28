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
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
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
}, 30_000);

/** Every test makes its own connection. */
beforeEach(async () => {
  await Promise.all(buyer.node.libp2p.getConnections().map((c) => c.close()));
});

/** What a test left held, to let go. */
const releases: Array<() => void> = [];
afterEach(() => {
  for (const release of releases.splice(0)) release();
  vi.restoreAllMocks();
});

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

/** What of a connection's muxer says how many streams came in before anybody took them. */
interface Muxer {
  status: string;
  maxEarlyStreams: number;
  earlyStreams: unknown[];
  onRemoteStream(stream: unknown): void;
  abort(err: Error): void;
}
interface SellerParts {
  connectionGater: { denyInboundUpgradedConnection?(...args: unknown[]): Promise<boolean> | boolean };
  upgrader: { streamMuxers: Map<string, { createStreamMuxer(connection: unknown): Muxer }> };
}

/**
 * Hold the seller's side of the next connection half set up, until `MOST` streams came in on it or it was closed for too
 * many. The buyer's side is done by then: libp2p asks the seller's gater about the connection when streams reach its
 * muxer already, and takes none of them before the answer. `limit` is how many may wait there, a node's own if not given.
 */
function holdNextConnection(limit?: number) {
  const { connectionGater, upgrader } = (seller.node.libp2p as unknown as { components: SellerParts }).components;
  /** Connections the seller set up since, how many streams may wait on the one held, the most that did, and why its muxer closed it. */
  const held = { connections: 0, limit: 0, early: 0, failure: undefined as Error | undefined };
  let letGo!: () => void;
  const enough = new Promise<void>((resolve) => { letGo = resolve; });

  for (const factory of upgrader.streamMuxers.values()) {
    const create = factory.createStreamMuxer.bind(factory);
    vi.spyOn(factory, 'createStreamMuxer').mockImplementationOnce((connection) => {
      const muxer = create(connection);
      if (limit !== undefined) muxer.maxEarlyStreams = limit;
      held.limit = muxer.maxEarlyStreams;
      const [onRemoteStream, abort] = [muxer.onRemoteStream.bind(muxer), muxer.abort.bind(muxer)];
      muxer.abort = (err) => {
        held.failure ??= err;
        abort(err);
      };
      muxer.onRemoteStream = (stream) => {
        onRemoteStream(stream);
        held.early = Math.max(held.early, muxer.earlyStreams.length);
        if (held.early >= MOST || muxer.status !== 'open') letGo();
      };
      return muxer;
    });
  }
  const own = connectionGater.denyInboundUpgradedConnection;
  connectionGater.denyInboundUpgradedConnection = async (...args) => {
    held.connections++;
    await enough;
    return (await own?.apply(connectionGater, args)) ?? false;
  };
  releases.push(() => {
    connectionGater.denyInboundUpgradedConnection = own;
    letGo();
  });
  return held;
}

const connect = () => buyer.node.libp2p.dial(multiaddr(seller.node.multiaddrs[0]!));

it('carries every call a gateway may have under way to one seller at once, before the seller has set up the connection', async () => {
  const held = holdNextConnection();
  const connection = await connect();
  expect(await sendAll('new')).toEqual(EACH);
  // They all came while it was half set up, and none was sent again on another.
  expect(held.early).toBeGreaterThanOrEqual(MOST);
  expect([held.connections, held.failure, connection.status]).toEqual([1, undefined, 'open']);
  // As many again may wait there: room for what other protocols open beside them.
  expect(held.limit).toBeGreaterThanOrEqual(2 * MOST);
}, 30_000);

it('answers every one of them when the connection fails while they run, and hands none to the seller twice', async () => {
  // As the node ends a connection whose peer no longer answers its pings. The calls are then all sent again at once, on
  // a connection the seller has not set up yet.
  const connection = await connect();
  let held: ReturnType<typeof holdNextConnection> | undefined;
  const failed = () => {
    held = holdNextConnection();
    connection.abort(new Error('The operation was aborted due to timeout'));
  };
  expect(await sendAll('failed', failed)).toEqual(EACH);
  expect(held!.early).toBeGreaterThanOrEqual(MOST);
  expect([held!.connections, held!.failure]).toEqual([1, undefined]);
}, 30_000);

it('would lose the connection, with every call on it, if no more could wait there than libp2p lets by default', async () => {
  const held = holdNextConnection(10);
  await connect();
  // What becomes of the calls then depends on how soon they find another connection.
  const calls = sendAll('few').catch((err: unknown) => err);
  await vi.waitFor(() => expect(held.failure).toBeDefined(), { timeout: 10_000 });
  expect(held).toMatchObject({ connections: 1, early: 11, failure: { name: 'MaxEarlyStreamsError' } });
  await calls;
}, 30_000);
