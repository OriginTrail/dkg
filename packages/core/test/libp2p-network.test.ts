import { describe, it, expect, afterEach, vi } from 'vitest';
import type { Stream } from '@libp2p/interface';
import { peerIdFromString } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import { DKGNode } from '../src/node.js';
import { LibP2PNetwork } from '../src/network/libp2p-network.js';
import type { DKGNodeConfig } from '../src/types.js';

const CONNECT_TARGET = '12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6';
const CONFIGURED_RELAY = '/ip4/178.104.54.178/tcp/9090/p2p/12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
const CONFIGURED_CIRCUIT = `${CONFIGURED_RELAY}/p2p-circuit/p2p/${CONNECT_TARGET}`;

/**
 * RFC 07 §5 — `LibP2PNetwork` is a thin facade over `DKGNode.libp2p`.
 * These tests exercise it against two real libp2p instances rather
 * than mocking; the `Network` interface contract is what we verify,
 * not internal libp2p mechanics.
 */
describe('LibP2PNetwork', () => {
  const nodes: DKGNode[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    for (const n of nodes) {
      await n.stop();
    }
    nodes.length = 0;
  });

  function spawn(config: DKGNodeConfig = {}): DKGNode {
    const n = new DKGNode({
      listenAddresses: ['/ip4/127.0.0.1/tcp/0'],
      enableMdns: false,
      ...config,
    });
    nodes.push(n);
    return n;
  }

  it('exposes localId / localAddresses / isStarted that mirror DKGNode', async () => {
    const node = spawn();
    const net = new LibP2PNetwork(node);
    expect(net.isStarted).toBe(false);
    await net.start();
    expect(net.isStarted).toBe(true);
    expect(net.localId).toBe(node.peerId);
    expect(net.localAddresses).toEqual(node.multiaddrs);
    await net.stop();
    expect(net.isStarted).toBe(false);
  });

  it('start / stop are idempotent', async () => {
    const node = spawn();
    const net = new LibP2PNetwork(node);
    await net.start();
    await net.start();
    expect(net.isStarted).toBe(true);
    await net.stop();
    await net.stop();
    expect(net.isStarted).toBe(false);
  });

  it('connects through the recovery transport capability using a peer-bound private hint', async () => {
    const a = spawn();
    const b = spawn();
    const network = new LibP2PNetwork(a);
    await network.start();
    await b.start();

    await expect(network.tryConnectRecoveryStage(b.peerId, {
      kind: 'hint', address: b.multiaddrs[0]!, timeoutMs: 5_000,
    })).resolves.toBe(true);
    expect(network.getConnections(b.peerId)).toHaveLength(1);
  });

  it('handle + dialProtocol round-trips a stream', async () => {
    const a = spawn();
    const b = spawn();
    const netA = new LibP2PNetwork(a);
    const netB = new LibP2PNetwork(b);
    await netA.start();
    await netB.start();

    // Point A at B without using libp2p directly.
    await netA.addKnownAddresses(b.peerId, b.multiaddrs);

    const protocol = '/test/network-iface/1.0.0';
    const received: { remote: string; payload: string }[] = [];
    const dec = new TextDecoder();
    await netB.handle(protocol, async (stream, remote) => {
      // Drain the stream so we can record what the dialer sent.
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream) {
        chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk.subarray()));
      }
      const total = chunks.reduce((s, c) => s + c.length, 0);
      const merged = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.length;
      }
      received.push({ remote, payload: dec.decode(merged) });
      await stream.close();
    });

    const stream = await netA.dialProtocol(b.peerId, protocol);
    const enc = new TextEncoder();
    stream.send(enc.encode('hello'));
    await stream.close();
    await new Promise((r) => setTimeout(r, 300));

    expect(received).toEqual([{ remote: a.peerId, payload: 'hello' }]);
  }, 15000);

  it('getConnections returns empty before connect, non-empty after', async () => {
    const a = spawn();
    const b = spawn();
    const netA = new LibP2PNetwork(a);
    await netA.start();
    await b.start();

    expect(netA.getConnections(b.peerId)).toHaveLength(0);

    await a.libp2p.dial(multiaddr(b.multiaddrs[0]));
    await new Promise((r) => setTimeout(r, 300));

    const conns = netA.getConnections(b.peerId);
    expect(conns.length).toBeGreaterThan(0);
    expect(conns[0].remotePeer.toString()).toBe(b.peerId);
  }, 15000);

  it('addKnownAddresses populates the peer store so subsequent dials skip resolution', async () => {
    const a = spawn();
    const b = spawn();
    const netA = new LibP2PNetwork(a);
    await netA.start();
    await b.start();

    await netA.addKnownAddresses(b.peerId, b.multiaddrs);

    // libp2p.dialProtocol given just a peer id will use the address book;
    // if the previous step worked, this dial succeeds without an explicit
    // multiaddr.
    const protocol = '/test/known-addrs/1.0.0';
    // Await the close so a rejection (e.g. the connection closing under
    // teardown) reaches libp2p's handler error path instead of escaping
    // as an unhandled rejection.
    await b.libp2p.handle(protocol, async (stream) => {
      await stream.close();
    });
    const stream = await netA.dialProtocol(b.peerId, protocol);
    expect(stream).toBeDefined();
    await stream.close();
  }, 15000);

  it('addKnownAddresses makes an address usable again after it expired', async () => {
    const a = spawn();
    const b = spawn();
    const netA = new LibP2PNetwork(a);
    await netA.start();
    await b.start();
    const { peerStore } = a.libp2p;
    const bId = peerIdFromString(b.peerId);
    const known = async () => [...new Set((await peerStore.get(bId)).addresses
      .map((address) => address.multiaddr.toString()))].sort();
    const current = b.multiaddrs.map((address) => address.split('/p2p/')[0]!);
    const later = '/ip4/127.0.0.1/tcp/9';
    const minutes = (count: number) => vi.setSystemTime(Date.now() + count * 60_000);
    vi.useFakeTimers({ toFake: ['Date'] });
    await peerStore.merge(bId, { tags: { 'keep-alive-test': { value: 1 } }, protocols: ['/test/1'] });

    // Supplied again while it is still current, an address takes one write.
    const merge = vi.spyOn(peerStore, 'merge');
    await netA.addKnownAddresses(b.peerId, b.multiaddrs);
    minutes(30);
    await netA.addKnownAddresses(b.peerId, b.multiaddrs);
    expect(merge).toHaveBeenCalledTimes(2);
    await netA.addKnownAddresses(b.peerId, [later]);
    expect(await known()).toEqual([...current, later].sort());
    minutes(31);
    expect(await known()).toEqual([later]);

    await netA.addKnownAddresses(b.peerId, b.multiaddrs);

    expect(await known()).toEqual([...current, later].sort());
    const peer = await peerStore.get(bId);
    expect([...peer.tags.keys()]).toEqual(['keep-alive-test']);
    expect(peer.protocols).toEqual(['/test/1']);
    await expect(a.libp2p.dial(bId)).resolves.toBeDefined();
  }, 15000);

  it('addKnownAddresses restores an expired address without letting a refused one in', async () => {
    const a = spawn({
      networkIdentity: { networkId: 'network-a', genesisId: 'genesis-a' },
      otherNetworkRelays: [CONFIGURED_RELAY],
    });
    const netA = new LibP2PNetwork(a);
    await netA.start();
    const { peerStore } = a.libp2p;
    const pid = peerIdFromString(CONNECT_TARGET);
    const known = async () => (await peerStore.get(pid)).addresses.map((address) => address.multiaddr.toString());
    const allowed = '/ip4/127.0.0.1/tcp/9';
    vi.useFakeTimers({ toFake: ['Date'] });
    await netA.addKnownAddresses(CONNECT_TARGET, [allowed]);
    vi.setSystemTime(Date.now() + 61 * 60_000);
    expect(await known()).toEqual([]);

    const merge = vi.spyOn(peerStore, 'merge');
    await netA.addKnownAddresses(CONNECT_TARGET, [allowed, CONFIGURED_CIRCUIT]);
    expect(await known()).toEqual([allowed]);
    // The refused address stays missing, which must not cause more tries.
    expect(merge).toHaveBeenCalledTimes(3);
  });

  it('addKnownAddresses with empty array is a no-op', async () => {
    const a = spawn();
    const b = spawn();
    const netA = new LibP2PNetwork(a);
    await netA.start();
    await b.start();

    await expect(netA.addKnownAddresses(b.peerId, [])).resolves.toBeUndefined();
  });

  it('connectPeer forwards the configured relay snapshot and caller options', async () => {
    const dialed: string[] = [];
    const merged: Array<{ peerId: string; addresses: string[] }> = [];
    const logs: string[] = [];
    let connected = false;
    let relaySnapshotReads = 0;
    const facadeNode = {
      libp2p: {
        getConnections: () => connected
          ? [{ remotePeer: { toString: () => CONNECT_TARGET } }]
          : [],
        dial: async (target: { toString(): string }) => {
          const address = target.toString();
          dialed.push(address);
          if (address === CONFIGURED_CIRCUIT) connected = true;
        },
        peerStore: {
          merge: async (
            peerId: { toString(): string },
            update: { multiaddrs: Array<{ toString(): string }> },
          ) => {
            merged.push({
              peerId: peerId.toString(),
              addresses: update.multiaddrs.map((address) => address.toString()),
            });
          },
        },
      },
      getConfiguredRelayTargets: () => {
        relaySnapshotReads += 1;
        return [{
          peerId: CONFIGURED_RELAY.split('/').at(-1)!,
          addresses: [CONFIGURED_RELAY],
        }];
      },
    } as unknown as DKGNode;
    const network = new LibP2PNetwork(facadeNode);

    await network.connectPeer(CONNECT_TARGET, [], { log: (message) => logs.push(message) });

    expect(relaySnapshotReads).toBe(1);
    expect(dialed).toEqual([CONFIGURED_RELAY, CONFIGURED_CIRCUIT]);
    expect(merged).toEqual([{ peerId: CONNECT_TARGET, addresses: [CONFIGURED_CIRCUIT] }]);
    expect(logs).toEqual([
      `Preconnecting relay: ${CONFIGURED_RELAY}`,
      `Dialing circuit: ${CONFIGURED_CIRCUIT}`,
    ]);
  });

  it('handle aborts the stream when an async handler rejects (Codex PR #494)', async () => {
    // Regression guard: the wrapper used to fire-and-forget the handler
    // promise, so an async rejection became an unhandledRejection AND
    // left the inbound stream half-open. The dialer would only notice
    // when its own read timeout fired, by which time minutes might have
    // passed. The fix awaits the handler in try/catch and aborts the
    // stream on failure.
    //
    // Test strategy: handler awaits a barrier, THEN throws. Dialer
    // sends, half-closes, then drains. If the fix works, the drain
    // either returns clean EOF (handler aborted before any reply was
    // sent) or throws a stream error — both well under the 5s deadline
    // we assert on. Without the fix, the drain hangs until vitest's
    // 10s test timeout.
    const a = spawn();
    const b = spawn();
    const netA = new LibP2PNetwork(a);
    const netB = new LibP2PNetwork(b);
    await netA.start();
    await netB.start();
    await netA.addKnownAddresses(b.peerId, b.multiaddrs);

    const protocol = '/test/handler-rejects/1.0.0';
    let handlerEntered = false;
    await netB.handle(protocol, async () => {
      handlerEntered = true;
      // Brief async barrier so the dialer-side send/close completes
      // before the handler aborts the stream — gives us a clean
      // observation point for the drain timing assertion.
      await new Promise((r) => setTimeout(r, 50));
      throw new Error('intentional handler failure');
    });

    const stream = await netA.dialProtocol(b.peerId, protocol);
    try {
      stream.send(new TextEncoder().encode('ping'));
      await stream.close();
    } catch {
      // Stream may already be aborted by the time we send — that's OK,
      // it's the same root cause we're testing for.
    }

    const drainStart = Date.now();
    try {
      for await (const _chunk of stream) { /* discard */ }
    } catch {
      // Aborted-stream error is one of the two acceptable outcomes.
    }
    const drainMs = Date.now() - drainStart;
    expect(handlerEntered).toBe(true);
    // Without the fix, the drain hangs until libp2p's own timeout (>>5s).
    // With the fix, abort propagates immediately.
    expect(drainMs).toBeLessThan(5000);
  }, 10000);

  type InboundHandler = (stream: Stream) => Promise<void>;
  type RegisterInbound = (
    net: LibP2PNetwork,
    node: DKGNode,
    protocol: string,
    handler: InboundHandler,
  ) => Promise<void>;
  it.each<[string, RegisterInbound]>([
    [
      'the LibP2PNetwork.handle wrapper',
      (net, _node, protocol, handler) => net.handle(protocol, handler),
    ],
    [
      "libp2p's Connection.onIncomingStream",
      (_net, node, protocol, handler) =>
        node.libp2p.handle(protocol, handler, { runOnLimitedConnection: true }),
    ],
  ])('aborting an inbound stream while its connection closes leaks no rejection (via %s)', async (_via, register) => {
    // Regression guard for "StreamStateError: Cannot write to a stream that
    // is closing", which Vitest caught as an unhandled rejection after every
    // core test had passed. A failed inbound handler gets its stream aborted
    // (by our wrapper's catch, or by libp2p's Connection.onIncomingStream,
    // the path CI hit), and abort() writes a yamux RST frame. If the
    // connection underneath is already closing (node shutdown, connection
    // pruning), that write throws. @libp2p/yamux 8.0.1 declared sendReset()
    // async, so the throw became a rejected promise that abort()'s try/catch
    // never saw and nothing awaited. patches/@libp2p__yamux@8.0.1.patch
    // backports the upstream fix (8.0.2+ makes sendReset() synchronous).
    //
    // Deterministic reproduction: park B's handler, start closing B's side
    // of the connection, and let the handler fail once the connection
    // reports 'closing': the muxer is closed and the TCP close is in flight.
    const a = spawn();
    const b = spawn();
    const netA = new LibP2PNetwork(a);
    const netB = new LibP2PNetwork(b);
    await netA.start();
    await netB.start();
    await netA.addKnownAddresses(b.peerId, b.multiaddrs);

    const protocol = '/test/abort-while-closing/1.0.0';
    let handlerEntered!: (stream: Stream) => void;
    const entered = new Promise<Stream>((resolve) => { handlerEntered = resolve; });
    let releaseHandler!: () => void;
    const released = new Promise<void>((resolve) => { releaseHandler = resolve; });
    await register(netB, b, protocol, async (stream) => {
      handlerEntered(stream);
      await released;
      throw new Error('handler failed while its connection was closing');
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      // A never closes its write side, so B's stream is still open when the
      // handler fails and abort() really sends the RST.
      await netA.dialProtocol(b.peerId, protocol);
      const inbound = await entered;

      const [connection] = netB.getConnections(a.peerId);
      const closing = connection.close();
      // The status flips to 'closing' a few microtasks in (once the muxer has
      // closed) and holds until the socket's 'close' event, so polling on
      // microtasks cannot step past the window.
      for (let turn = 0; connection.status === 'open' && turn < 1_000; turn++) {
        await Promise.resolve();
      }
      expect(connection.status).toBe('closing');
      expect(inbound.status).toBe('open');

      releaseHandler();
      await closing;
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(inbound.status).toBe('aborted');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 15000);

  it('unhandle removes a previously-registered protocol', async () => {
    const a = spawn();
    const b = spawn();
    const netA = new LibP2PNetwork(a);
    const netB = new LibP2PNetwork(b);
    await netA.start();
    await netB.start();
    await netA.addKnownAddresses(b.peerId, b.multiaddrs);

    const protocol = '/test/unhandle/1.0.0';
    await netB.handle(protocol, async (stream) => {
      await stream.close();
    });
    const s1 = await netA.dialProtocol(b.peerId, protocol);
    await s1.close();

    await netB.unhandle(protocol);

    // After unhandle, B should refuse the protocol.
    await expect(netA.dialProtocol(b.peerId, protocol, { timeoutMs: 2000 })).rejects.toThrow();
  }, 15000);
});
