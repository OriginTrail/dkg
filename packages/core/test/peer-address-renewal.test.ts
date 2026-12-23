import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey, peerIdFromString } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import { DKGNode } from '../src/node.js';
import { startPeerAddressRenewal } from '../src/peer-address-renewal.js';

const MAX_AGE_MS = 2_000;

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

  it('a Core stops looking after its connected peers when it stops', async () => {
    const core = await startNode('core');
    const looks = vi.spyOn(core.libp2p, 'getConnections');
    await wait(400);
    expect(looks).toHaveBeenCalled();

    await core.stop();
    looks.mockClear();
    await wait(400);

    expect(looks).not.toHaveBeenCalled();
  });
});

const newPeer = async () => peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
const [PEER, OTHER_PEER] = [await newPeer(), await newPeer()];

describe('startPeerAddressRenewal', () => {
  const ADDRESS = '/ip4/198.51.100.1/tcp/9090';
  const NEW_ADDRESS = '/dns4/peer.example.org/tcp/9090';
  const FOREIGN_ADDRESS = '/ip4/203.0.113.1/tcp/9090';

  let peerStore: DKGNode['libp2p']['peerStore'];
  let connections: Array<{ remotePeer: ReturnType<typeof peerIdFromString>; limits?: object }>;
  let events: EventTarget;
  let stop: AbortController;

  beforeEach(async () => {
    // Only the peer store is needed. The node is stopped first, or its own
    // timers would run on the fake clock too.
    const node = new DKGNode({ listenAddresses: ['/ip4/127.0.0.1/tcp/0'], enableMdns: false });
    await node.start();
    ({ peerStore } = node.libp2p);
    await node.stop();
    connections = [];
    events = new EventTarget();
    stop = new AbortController();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    stop.abort();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const connect = (peer: string, limits?: object) => {
    connections.push({ remotePeer: peerIdFromString(peer), ...(limits ? { limits } : {}) });
  };

  function start(getConnections = () => connections, maxAddressAgeMs?: number) {
    return startPeerAddressRenewal({
      peerStore,
      getConnections,
      addEventListener: events.addEventListener.bind(events),
    } as unknown as Parameters<typeof startPeerAddressRenewal>[0], stop.signal, maxAddressAgeMs);
  }

  /** Wait for peer store work: its locks use timers too, so keep those running. */
  async function run<T>(work: Promise<T>): Promise<T> {
    let settled = false;
    const settle = () => { settled = true; };
    void work.then(settle, settle);
    while (!settled) await vi.advanceTimersByTimeAsync(1);
    return work;
  }

  /** What libp2p's identify does with a signed peer record: replace the addresses, then tell. */
  async function identifyAs(peer: string, addresses: string[]): Promise<void> {
    const peerId = peerIdFromString(peer);
    const multiaddrs = addresses.map((address) => multiaddr(address));
    await peerStore.patch(peerId, {
      addresses: multiaddrs.map((address) => ({ multiaddr: address, isCertified: true })),
    });
    events.dispatchEvent(Object.assign(new Event('peer:identify'), {
      detail: { peerId, listenAddrs: [], signedPeerRecord: { seq: 1n, addresses: multiaddrs } },
    }));
  }

  const identify = (peer: string, addresses: string[]) => run(identifyAs(peer, addresses));
  const learn = (peer: string, address: string) => run(peerStore.merge(peerIdFromString(peer), {
    multiaddrs: [multiaddr(address)],
  }));
  const known = async (peer = PEER) => (await run(peerStore.get(peerIdFromString(peer)))).addresses
    .map((address) => address.multiaddr.toString()).sort();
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
  });

  it('renews a peer that identified itself before the renewal started, also after a failed write', async () => {
    connect(PEER);
    await identify(PEER, [ADDRESS]);
    await learn(PEER, FOREIGN_ADDRESS);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(peerStore, 'merge').mockRejectedValueOnce(new Error('store is busy'))
      .mockRejectedValueOnce(new Error('store is busy'));
    start();
    await minutes(1);
    expect(await known()).toEqual([FOREIGN_ADDRESS]);
    await minutes(3 * 60);
    expect(await known()).toEqual([ADDRESS]);
  });

  it('keeps addresses the peer announces while a renewal is under way', async () => {
    start();
    connect(PEER);
    const patch = peerStore.patch.bind(peerStore);
    let renewalWrites = 0;
    vi.spyOn(peerStore, 'patch').mockImplementation(async (peerId, data, options) => {
      const byIdentify = data.addresses?.some(({ isCertified }) => isCertified);
      // The peer announces a second address after the renewal read the first.
      if (!byIdentify && ++renewalWrites === 1) await identifyAs(PEER, [ADDRESS, NEW_ADDRESS]);
      return patch(peerId, data, options);
    });
    await identify(PEER, [ADDRESS]);
    await minutes(1);
    expect(renewalWrites).toBe(2);
    expect(await known()).toEqual([NEW_ADDRESS, ADDRESS].sort());
    await minutes(5 * 60);
    expect(await known()).toEqual([NEW_ADDRESS, ADDRESS].sort());
  });

  it('puts the addresses back after a failed write, and one failing peer does not stop the rest', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const merge = peerStore.merge.bind(peerStore);
    let failures = 1;
    vi.spyOn(peerStore, 'merge').mockImplementation(async (peerId, data, options) => {
      if (peerId.toString() === PEER && failures-- > 0) throw new Error('store is busy');
      return merge(peerId, data, options);
    });
    start();
    connect(PEER);
    connect(OTHER_PEER);
    await identify(PEER, [ADDRESS]);
    await identify(OTHER_PEER, [NEW_ADDRESS]);
    await minutes(1);
    expect(await known()).toEqual([ADDRESS]);
    expect(warn).not.toHaveBeenCalled();

    failures = Infinity;
    await minutes(40);
    expect(await known()).toEqual([]);
    expect(await known(OTHER_PEER)).toEqual([NEW_ADDRESS]);
    expect(warn.mock.calls.join()).toContain('addresses of 1 connected peer(s), will retry: store is busy');
    await minutes(40);
    expect(await known(OTHER_PEER)).toEqual([NEW_ADDRESS]);

    failures = 0;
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

  it('writes nothing and leaves no timer once stopped', async () => {
    const task = start();
    connect(PEER);
    await identify(PEER, [ADDRESS]);
    await minutes(1);
    expect(task.scheduled).toBe(true);

    stop.abort();
    await identify(PEER, [ADDRESS]);
    const patch = vi.spyOn(peerStore, 'patch');
    await minutes(120);

    expect(task.scheduled).toBe(false);
    expect(patch).not.toHaveBeenCalled();
    expect(await known()).toEqual([]);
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
