import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey, peerIdFromString } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import type { Address, PeerId } from '@libp2p/interface';
import { DKGNode } from '../src/node.js';
import { startPeerAddressRenewal } from '../src/peer-address-renewal.js';
import type { DKGNodeConfig } from '../src/types.js';

const MAX_AGE_MS = 2_000;

type PeerStore = DKGNode['libp2p']['peerStore'];
type Write = (peerId: PeerId, data: { addresses?: Address[] }, ...rest: unknown[]) => Promise<unknown>;

/** What the peer store works on inside, where a renewal writes too. */
const innerStore = (peerStore: PeerStore) => (peerStore as unknown as {
  store: { load(peerId: PeerId): Promise<unknown>; patch: Write; merge: Write };
}).store;

describe('peer addresses of connected peers', () => {
  const nodes: DKGNode[] = [];

  afterEach(async () => {
    await Promise.all(nodes.splice(0).map((node) => node.stop()));
  });

  async function startNode(nodeRole: 'core' | 'edge'): Promise<DKGNode> {
    const node = new DKGNode({
      listenAddresses: ['/ip4/127.0.0.1/tcp/0'],
      enableMdns: false,
      nodeRole,
      peerStoreMaxAddressAgeMs: MAX_AGE_MS,
    });
    nodes.push(node);
    await node.start();
    return node;
  }

  /** What the node would tell others, or dial, for this peer. */
  async function knownAddresses(node: DKGNode, peerId: string): Promise<string[]> {
    const peer = await node.libp2p.peerStore.get(peerIdFromString(peerId));
    return peer.addresses.map((address) => address.multiaddr.toString());
  }

  /** The peer store holds a peer's own address without its `/p2p/<peer>` end. */
  function announced(node: DKGNode): string[] {
    return node.multiaddrs.map((address) => address.replace(`/p2p/${node.peerId}`, '')).sort();
  }

  async function connect(from: DKGNode, to: DKGNode): Promise<void> {
    await from.libp2p.dial(multiaddr(to.multiaddrs[0]!));
    await vi.waitFor(async () => {
      const peer = await to.libp2p.peerStore.get(peerIdFromString(from.peerId));
      expect(peer.protocols.length).toBeGreaterThan(0);
      expect(peer.metadata.has('AgentVersion')).toBe(true);
    }, { timeout: 5_000 });
  }

  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('a Core still knows a long-connected peer by its address, and loses nothing else about it', async () => {
    const core = await startNode('core');
    const edge = await startNode('edge');
    await connect(edge, core);
    const edgeId = peerIdFromString(edge.peerId);
    await core.libp2p.peerStore.merge(edgeId, { tags: { 'keep-alive-test': { value: 100 } } });
    const before = await core.libp2p.peerStore.get(edgeId);

    await wait(MAX_AGE_MS * 2.5);

    expect(core.libp2p.getConnections(edgeId)).toHaveLength(1);
    await vi.waitFor(async () => {
      expect(await knownAddresses(core, edge.peerId)).toEqual(announced(edge));
    });
    const after = await core.libp2p.peerStore.get(edgeId);
    expect(after.protocols).toEqual(before.protocols);
    expect(after.tags).toEqual(before.tags);
    expect(after.metadata).toEqual(before.metadata);
    expect(after.peerRecordEnvelope).toBeDefined();
    expect(after.addresses.every((address) => address.isCertified)).toBe(true);
  }, 20_000);

  it('an Edge lets the addresses of its connected peers expire', async () => {
    const edge = await startNode('edge');
    const peer = await startNode('edge');
    await connect(peer, edge);

    await vi.waitFor(async () => {
      expect(await knownAddresses(edge, peer.peerId)).toEqual([]);
    }, { timeout: MAX_AGE_MS * 3, interval: 50 });
    expect(edge.libp2p.getConnections(peerIdFromString(peer.peerId))).toHaveLength(1);
  }, 20_000);

  it('stop() waits for a renewal that has begun before it stops libp2p', async () => {
    const core = await startNode('core');
    const edge = await startNode('edge');
    const order: string[] = [];
    const inner = innerStore(core.libp2p.peerStore);
    const merge = inner.merge.bind(inner);
    let finish: (() => void) | undefined;
    vi.spyOn(inner, 'merge').mockImplementation(async (peerId, data, ...rest) => {
      if (!data.addresses) return merge(peerId, data, ...rest);
      // A renewal has taken the addresses out and is about to put them back.
      await new Promise<void>((resolve) => { finish = resolve; });
      const result = await merge(peerId, data, ...rest);
      order.push('addresses restored');
      return result;
    });
    const stopLibp2p = core.libp2p.stop.bind(core.libp2p);
    vi.spyOn(core.libp2p, 'stop').mockImplementation(async () => {
      order.push('libp2p stopped');
      await stopLibp2p();
    });
    await edge.libp2p.dial(multiaddr(core.multiaddrs[0]!));
    await vi.waitFor(() => expect(finish).toBeDefined(), { timeout: 5_000 });

    const stopped = core.stop();
    await wait(100);
    expect(order).toEqual([]);

    finish!();
    await stopped;
    expect(order).toEqual(['addresses restored', 'libp2p stopped']);
  }, 20_000);

  it('a Core stops looking after its connected peers when it stops', async () => {
    const core = await startNode('core');
    const looks = vi.spyOn(core.libp2p, 'getConnections');
    await wait(400);
    expect(looks).toHaveBeenCalled();

    await core.stop();
    looks.mockClear();
    await wait(400);

    expect(looks).not.toHaveBeenCalled();
    // Or the stopped node would keep its libp2p, with all it knew, in memory.
    expect((core as unknown as { peerAddressRenewal: unknown }).peerAddressRenewal).toBeUndefined();
  });
});

const newPeer = async () => peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
const [PEER, OTHER_PEER] = [await newPeer(), await newPeer()];

describe('startPeerAddressRenewal', () => {
  const ADDRESS = '/ip4/198.51.100.1/tcp/9090';
  const NEW_ADDRESS = '/dns4/peer.example.org/tcp/9090';
  const FOREIGN_ADDRESS = '/ip4/203.0.113.1/tcp/9090';
  /** What a peer lists unsigned next to its signed record. */
  const UNSIGNED_ADDRESS = '/ip4/192.0.2.1/tcp/9090';

  let peerStore: PeerStore;
  let inner: ReturnType<typeof innerStore>;
  let connections: Array<{ remotePeer: PeerId; limits?: object }>;
  let events: EventTarget;
  let task: ReturnType<typeof startPeerAddressRenewal>;

  /** Only the peer store is needed. The node is stopped first, or its own timers would run on the fake clock too. */
  async function useStoreOf(config: DKGNodeConfig): Promise<void> {
    vi.useRealTimers();
    const node = new DKGNode({ listenAddresses: ['/ip4/127.0.0.1/tcp/0'], enableMdns: false, ...config });
    await node.start();
    ({ peerStore } = node.libp2p);
    inner = innerStore(peerStore);
    await node.stop();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  }

  beforeEach(async () => {
    await useStoreOf({});
    connections = [];
    events = new EventTarget();
    task = undefined;
  });

  afterEach(async () => {
    await run(Promise.resolve(task?.close()));
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const connect = (peer: string, limits?: object) => {
    connections.push({ remotePeer: peerIdFromString(peer), ...(limits ? { limits } : {}) });
  };

  function start(getConnections = () => connections, maxAddressAgeMs?: number) {
    task = startPeerAddressRenewal({
      peerStore,
      getConnections,
      addEventListener: (type, listener) => events.addEventListener(type, listener as EventListener),
    }, maxAddressAgeMs);
    return task!;
  }

  /** Wait for peer store work: its locks use timers too, so keep those running. */
  async function run<T>(work: Promise<T>): Promise<T> {
    let settled = false;
    const settle = () => { settled = true; };
    void work.then(settle, settle);
    while (!settled) await vi.advanceTimersByTimeAsync(1);
    return work;
  }

  /** The first half of libp2p's identify: replace the stored addresses. */
  const storeAnnounced = (peer: string, addresses: string[], isCertified = true) => (
    peerStore.patch(peerIdFromString(peer), {
      addresses: addresses.map((address) => ({ multiaddr: multiaddr(address), isCertified })),
    })
  );

  /** The second half: tell the listeners. */
  function tell(peer: string, signed: string[] | undefined, unsigned = [UNSIGNED_ADDRESS]): void {
    const parse = (addresses: string[]) => addresses.map((address) => multiaddr(address));
    events.dispatchEvent(Object.assign(new Event('peer:identify'), { detail: {
      peerId: peerIdFromString(peer),
      listenAddrs: parse(unsigned),
      ...(signed ? { signedPeerRecord: { seq: 1n, addresses: parse(signed) } } : {}),
    } }));
  }

  async function identifyAs(peer: string, addresses: string[]): Promise<void> {
    await storeAnnounced(peer, addresses);
    tell(peer, addresses);
  }

  /** Begin `work` in the middle of the next renewal: after its read, or before its last write. */
  function duringNextRenewal(work: () => Promise<unknown>, moment: 'read' | 'last write' = 'read') {
    let started: Promise<unknown> | undefined;
    const load = inner.load.bind(inner);
    const merge = inner.merge.bind(inner);
    if (moment === 'read') {
      vi.spyOn(inner, 'load').mockImplementationOnce(async (peerId) => {
        const peer = await load(peerId);
        started = work();
        return peer;
      });
    } else {
      vi.spyOn(inner, 'merge').mockImplementationOnce(async (...args) => {
        started = work();
        return merge(...args);
      });
    }
    return { done: () => run(started ?? Promise.reject(new Error('no renewal ran'))) };
  }

  const identify = (peer: string, addresses: string[]) => run(identifyAs(peer, addresses));
  const learnNow = (peer: string, address: string) => peerStore.merge(peerIdFromString(peer), {
    multiaddrs: [multiaddr(address)],
  });
  const learn = (peer: string, address: string) => run(learnNow(peer, address));
  const stored = async (peer = PEER) => (await run(peerStore.get(peerIdFromString(peer)))).addresses;
  const known = async (peer = PEER) => (await stored(peer)).map((address) => address.multiaddr.toString()).sort();
  const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000);

  it('renews what the peer announced, however old, and nothing that came from elsewhere', async () => {
    await learn(PEER, ADDRESS);
    await minutes(55);
    start();
    connect(PEER);
    await identify(PEER, [`${ADDRESS}/p2p/${PEER}`]);
    await learn(PEER, FOREIGN_ADDRESS);
    await minutes(10);
    expect(await known()).toEqual([ADDRESS, FOREIGN_ADDRESS]);
    // By now the peer has been renewed once more.
    await minutes(40);
    expect(await known()).toEqual([ADDRESS, FOREIGN_ADDRESS]);

    await minutes(15);
    expect(await known()).toEqual([ADDRESS]);
    await minutes(24 * 60);
    expect(await known()).toEqual([ADDRESS]);

    // An address the peer no longer announces is not kept alive.
    await identify(PEER, [NEW_ADDRESS]);
    await minutes(24 * 60);
    expect(await known()).toEqual([NEW_ADDRESS]);

    // Nor is any, once the peer announces none.
    await identify(PEER, []);
    await minutes(1);
    expect(await known()).toEqual([]);
  });

  it('renews a newly announced address at once, however recent the last renewal', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0); // a renewal every 24 minutes
    start();
    connect(PEER);
    await identify(PEER, [ADDRESS]);
    await learn(PEER, NEW_ADDRESS);
    await minutes(55);
    expect(await known()).toEqual([NEW_ADDRESS, ADDRESS]);
    // The peer store has known this address for 55 minutes.
    await identify(PEER, [NEW_ADDRESS]);
    await minutes(10);
    expect(await known()).toEqual([NEW_ADDRESS]);
  });

  it('renews a nearly expired address when it is announced, and not only at the next regular look', async () => {
    const looks = vi.fn(() => connections);
    start(looks);
    connect(PEER);
    // It looks every three minutes. The address expires half-way between two looks.
    await minutes(1.5);
    await learn(PEER, NEW_ADDRESS);
    await minutes(59);
    looks.mockClear();
    await identify(PEER, [NEW_ADDRESS]);
    await minutes(1.5);
    expect(await known()).toEqual([NEW_ADDRESS]);
    expect(looks).toHaveBeenCalledTimes(1);
  });

  it('renews the allowed addresses of an announcement without letting a refused one in', async () => {
    const otherNetworkRelay = `/ip4/203.0.113.9/tcp/9090/p2p/${OTHER_PEER}`;
    await useStoreOf({
      networkIdentity: { networkId: 'network-a', genesisId: 'genesis-a' },
      otherNetworkRelays: [otherNetworkRelay],
    });
    const merge = vi.spyOn(inner, 'merge');
    start();
    connect(PEER);
    await identify(PEER, [ADDRESS, `${otherNetworkRelay}/p2p-circuit/p2p/${PEER}`]);
    await minutes(1);
    expect(await known()).toEqual([ADDRESS]);
    const renewals = merge.mock.calls.length;
    await minutes(5 * 60);
    expect(await known()).toEqual([ADDRESS]);
    // Each renewal writes the whole announcement: it is the peer store that refuses the address.
    expect(merge.mock.calls.length).toBeGreaterThan(renewals);
    expect(merge.mock.calls.every(([, { addresses }]) => addresses?.length === 2)).toBe(true);
  });

  it('renews what a peer announces without a signed record, and leaves it uncertified', async () => {
    start();
    connect(PEER);
    await run(storeAnnounced(PEER, [ADDRESS], false));
    tell(PEER, undefined, [ADDRESS]);
    // Identify leaves the addresses alone when a message has none.
    tell(PEER, undefined, []);
    await minutes(5 * 60);
    expect((await stored()).map(({ multiaddr: address, isCertified }) => [address.toString(), isCertified]))
      .toEqual([[ADDRESS, false]]);

    await identify(PEER, [ADDRESS]);
    await minutes(5 * 60);
    expect((await stored()).map(({ multiaddr: address, isCertified }) => [address.toString(), isCertified]))
      .toEqual([[ADDRESS, true]]);
  });

  it('renews a peer that identified itself before the renewal started, also after a failed write', async () => {
    connect(PEER);
    await identify(PEER, [ADDRESS]);
    await learn(PEER, FOREIGN_ADDRESS);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(inner, 'merge').mockRejectedValueOnce(new Error('store is busy'));
    start();
    await minutes(1);
    expect(await known()).toEqual([FOREIGN_ADDRESS]);
    await minutes(3);
    expect(await known()).toEqual([ADDRESS, FOREIGN_ADDRESS]);
    await minutes(3 * 60);
    expect(await known()).toEqual([ADDRESS]);
  });

  it('keeps an address that is learned while a renewal runs', async () => {
    start();
    connect(PEER);
    const lookup = duringNextRenewal(() => learnNow(PEER, FOREIGN_ADDRESS));
    await identify(PEER, [ADDRESS]);
    await minutes(1);
    await lookup.done();
    expect(await known()).toEqual([ADDRESS, FOREIGN_ADDRESS]);
  });

  it('follows an announcement that arrives while a renewal runs', async () => {
    start();
    connect(PEER);
    const push = duringNextRenewal(() => identifyAs(PEER, [NEW_ADDRESS]));
    await identify(PEER, [ADDRESS]);
    await minutes(1);
    await push.done();
    await minutes(1);
    expect(await known()).toEqual([NEW_ADDRESS]);
    await minutes(5 * 60);
    expect(await known()).toEqual([NEW_ADDRESS]);
  });

  it.each(['during', 'after'])('does not bring back a withdrawn address when it hears of it %s a renewal', async (moment) => {
    start();
    connect(PEER);
    await identify(PEER, [ADDRESS]);
    await minutes(20);
    // Identify has stored the new announcement, and has not told anyone yet
    // when the renewal comes round.
    await run(storeAnnounced(PEER, [NEW_ADDRESS]));
    await learn(PEER, FOREIGN_ADDRESS);
    const telling = async () => tell(PEER, [NEW_ADDRESS]);
    if (moment === 'during') {
      const told = duringNextRenewal(telling, 'last write');
      await minutes(15);
      await told.done();
    } else {
      await minutes(15);
      await telling();
    }
    await minutes(1);
    expect(await known()).toEqual([NEW_ADDRESS, FOREIGN_ADDRESS]);
  });

  it('does not recreate a peer that is deleted while a renewal runs', async () => {
    start();
    connect(PEER);
    const deletion = duringNextRenewal(async () => peerStore.delete(peerIdFromString(PEER)));
    await identify(PEER, [ADDRESS]);
    await minutes(1);
    await deletion.done();
    await minutes(120);
    expect(await run(peerStore.has(peerIdFromString(PEER)))).toBe(false);
  });

  it('puts the addresses back after a failed write, and one failing peer does not stop the rest', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const merge = inner.merge.bind(inner);
    let failing = true;
    vi.spyOn(inner, 'merge').mockImplementation(async (peerId, data, ...rest) => {
      if (failing && peerId.toString() === PEER) throw new Error('store is busy');
      return merge(peerId, data, ...rest);
    });
    start();
    connect(PEER);
    connect(OTHER_PEER);
    await identify(PEER, [ADDRESS]);
    await identify(OTHER_PEER, [NEW_ADDRESS]);
    await minutes(1);
    expect(await known()).toEqual([]);
    expect(await known(OTHER_PEER)).toEqual([NEW_ADDRESS]);
    expect(warn.mock.calls.join()).toContain('addresses of 1 connected peer(s), will retry: store is busy');
    await minutes(80);
    expect(await known(OTHER_PEER)).toEqual([NEW_ADDRESS]);

    failing = false;
    await minutes(3);
    expect(await known()).toEqual([ADDRESS]);
  });

  it('does not bring back a peer that was deleted from the peer store', async () => {
    start();
    connect(PEER);
    await identify(PEER, [ADDRESS]);
    await minutes(10);
    await run(Promise.resolve(peerStore.delete(peerIdFromString(PEER))));
    await minutes(120);
    expect(await run(peerStore.has(peerIdFromString(PEER)))).toBe(false);
  });

  it('leaves a peer that is reached only through a relay alone until it connects directly', async () => {
    start();
    connect(PEER, {});
    await identify(PEER, [ADDRESS]);
    await minutes(61);
    expect(await known()).toEqual([]);

    connect(PEER);
    await identify(PEER, [ADDRESS]);
    await minutes(1);
    expect(await known()).toEqual([ADDRESS]);
  });

  it('lets the addresses of a peer that left expire', async () => {
    start();
    connect(PEER);
    await identify(PEER, [ADDRESS]);
    await minutes(5 * 60);
    expect(await known()).toEqual([ADDRESS]);
    connections = [];
    await minutes(61);
    expect(await known()).toEqual([]);
  });

  it('writes nothing and leaves no timer once closed', async () => {
    const renewal = start();
    connect(PEER);
    await identify(PEER, [ADDRESS]);
    await minutes(1);
    expect(renewal.scheduled).toBe(true);

    await run(renewal.close());
    const patch = vi.spyOn(inner, 'patch');
    await identify(PEER, [ADDRESS]);
    await minutes(120);

    expect(renewal.scheduled).toBe(false);
    expect(patch).toHaveBeenCalledTimes(1); // by identify
    expect(await known()).toEqual([]);
  });

  it('does not begin to write when it is closed while it reads', async () => {
    const warn = vi.spyOn(console, 'warn');
    const renewal = start();
    connect(PEER);
    const closing = duringNextRenewal(() => renewal.close());
    const patch = vi.spyOn(inner, 'patch');
    await identify(PEER, [ADDRESS]);
    await minutes(1);
    await closing.done();
    expect(patch).toHaveBeenCalledTimes(1); // by identify
    expect(await known()).toEqual([ADDRESS]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([{}, undefined])('is off, with a warning, when the peer store is not built as expected: %o', (unknownStore) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const addEventListener = vi.fn();
    expect(startPeerAddressRenewal({ peerStore: unknownStore, getConnections: () => [], addEventListener })).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(addEventListener).not.toHaveBeenCalled();
  });

  it.each([1, 60 * 24 * 3_600_000])('looks at a bounded rate with a maximum age of %d ms', async (maxAddressAgeMs) => {
    const looks = vi.fn(() => connections);
    start(looks, maxAddressAgeMs);
    await minutes(1);
    looks.mockClear();
    await minutes(6);
    expect(looks.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(looks.mock.calls.length).toBeLessThanOrEqual(6 * 60 * 10);
  });
});
