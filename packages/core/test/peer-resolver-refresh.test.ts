// SPDX-License-Identifier: Apache-2.0
import { createLibp2p } from 'libp2p';
import { peerDiscoverySymbol, type PeerDiscoveryProvider } from '@libp2p/interface';
import { withDeferredCircuits } from '../src/network/fresh-peer-lookup.js';
import { kadDHT } from '@libp2p/kad-dht';
import { ping } from '@libp2p/ping';
import { identify } from '@libp2p/identify';
import { peerIdFromString } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import type { DKGNode } from '../src/node.js';
import { describe, expect, it, vi } from 'vitest';
import { PeerResolver, StubNetworkStateRegistry, PeerConnectionUnresolvedError } from '../src/network/index.js';
import { Libp2pDialHistory } from '../src/network/libp2p-peer-connect.js';
import { LibP2PNetwork } from '../src/network/libp2p-network.js';
import { installDialAdapter, makeAgentDir, makeNetwork, RELAY_ADDR, TARGET_PEER_ID as peer } from './peer-resolver-fixtures.js';

const old = '/ip4/178.104.54.178/tcp/9090';
const moved = '/ip4/178.104.54.178/tcp/9091';
function fakeAbortClock() {
  vi.useFakeTimers();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
    return controller.signal;
  });
  return () => {
    timeout.mockRestore();
    vi.useRealTimers();
  };
}

function fixture() {
  const net = Object.assign(makeNetwork(), { prepareFreshRoutes: LibP2PNetwork.prototype.prepareFreshRoutes });
  net.createDialHistory = id => new Libp2pDialHistory(id);
  const resolver = new PeerResolver({ network: net, registry: new StubNetworkStateRegistry(), agentDirectory: makeAgentDir() });
  return { net, resolver };
}

describe('stale address recovery', () => {
  it('preserves route order around failed direct writes and unproven circuits', async () => {
    const circuit = RELAY_ADDR + '/p2p-circuit/p2p/' + peer;
    const prime = vi.fn(async () => [moved]);
    expect(await LibP2PNetwork.prototype.prepareFreshRoutes([old, circuit, moved], prime)).toEqual([circuit, moved]);
    expect(prime).toHaveBeenCalledExactlyOnceWith([old, moved]);
  });


  it.each([true, false])('prefers an explicitly bound fresh route in either order (first=%s)', async first => {
    const bound = moved + '/p2p/' + peer;
    const { net, resolver } = fixture();
    net.__findPeerImpl = async (_, opts) => opts?.useCache === false
      ? [old + '/p2p/' + peer, ...(first ? [bound, moved] : [moved, bound])] : [old];
    const dial = vi.spyOn(net, 'connectPeer').mockRejectedValueOnce(new Error('moved')).mockResolvedValueOnce(undefined);
    await resolver.connect(peer);
    expect(dial.mock.calls.map(([, routes]) => routes)).toEqual([[old], [bound]]);
  });

  it('defers only the target until the last concurrent refresh releases it', async () => {
    const node = await createLibp2p({
      start: false, services: { identify: identify(), ping: ping(), dht: withDeferredCircuits(kadDHT({ clientMode: true })) },
    });
    try {
      const id = peerIdFromString(peer);
      const dht = node.services.dht;
      const events = (dht as unknown as PeerDiscoveryProvider)[peerDiscoverySymbol];
      const seen: string[] = [];
      events.addEventListener('peer', event => seen.push(event.detail.id.toString()));
      const announce = (target: typeof id) => events.dispatchEvent(new CustomEvent('peer', {
        detail: { id: target, multiaddrs: [multiaddr(RELAY_ADDR + '/p2p-circuit/p2p/' + target)] },
      }));
      const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const pending = [...gates];
      vi.spyOn(dht, 'findPeer').mockImplementation(async function* () {
        await pending.shift()!.promise;
        yield* [];
      });
      const calls = gates.map(() => dht.findFreshPeer(id, new AbortController().signal));
      announce(id);
      announce(node.peerId);
      gates[0]!.resolve();
      await calls[0];
      announce(id);
      expect(seen).toEqual([node.peerId.toString()]);
      gates[1]!.resolve();
      await calls[1];
      announce(id);
      expect(seen).toEqual([node.peerId.toString(), peer]);
    } finally { await node.stop(); }
  });

  it.each([true, false])('refreshes after exhausting a cached record (empty=%s)', async empty => {
    const { net, resolver } = fixture();
    const initial = empty ? [] : [old];
    net.__findPeerImpl = async (_, opts) => opts?.useCache === false
      ? [...initial.map(a => a + '/p2p/' + peer), moved, moved] : initial;
    const connect = vi.spyOn(net, 'connectPeer').mockRejectedValueOnce(
      empty ? new PeerConnectionUnresolvedError() : new Error('connection refused'),
    )
      .mockResolvedValueOnce(undefined);
    await expect(resolver.connect(peer)).resolves.toEqual({ status: 'connected', resolvedAddresses: [moved] });
    expect(connect.mock.calls[0]?.[1]).toEqual(initial);
    expect(connect.mock.calls[1]?.[1]).toEqual([moved]);
    expect(connect.mock.calls[1]?.[2]?.fallback).toBe('none');
  });

  it('reports and dials only successfully stored fresh addresses after a malformed batch', async () => {
    const { net, resolver } = fixture();
    net.__findPeerImpl = async (_, opts) => opts?.useCache === false ? [old, 'bad', moved] : [old];
    const save = vi.spyOn(net, 'addKnownAddresses').mockImplementation(async (_, routes) => {
      if (routes.includes('bad')) throw new Error('invalid address');
    });
    const dial = vi.spyOn(net, 'connectPeer').mockRejectedValueOnce(new Error('moved'))
      .mockResolvedValueOnce(undefined);
    await expect(resolver.connect(peer)).resolves.toEqual({ status: 'connected', resolvedAddresses: [moved] });
    expect(save.mock.calls.map(([, routes]) => routes)).toEqual([[old], ['bad', moved], ['bad'], [moved]]);
    expect(dial.mock.calls.map(([, routes]) => routes)).toEqual([[old], [moved]]);
  });

  it.each([true, false])('only commits a fresh Kademlia circuit after reaching the target (success=%s)', async success => {
    const node = await createLibp2p({
      start: false, services: { identify: identify(), ping: ping(), dht: withDeferredCircuits(kadDHT({ clientMode: true })) },
    });
    try {
      const id = peerIdFromString(peer);
      const circuit = RELAY_ADDR + '/p2p-circuit/p2p/' + peer;
      await node.peerStore.merge(id, { multiaddrs: [multiaddr(old)] });
      const hasCircuit = async () => (await node.peerStore.get(id)).addresses
        .some(a => a.multiaddr.toString().includes('/p2p-circuit'));
      const dht = node.services.dht;
      const provider = vi.fn(async function* () {
        const detail = { id, multiaddrs: [multiaddr(circuit)] };
        // A real response emits discovery as well as yielding a query result.
        (dht as unknown as PeerDiscoveryProvider)[peerDiscoverySymbol].dispatchEvent(new CustomEvent('peer', { detail }));
        yield { name: 'FINAL_PEER', from: node.peerId, peer: detail };
      });
      (dht as unknown as { queryManager: { run: typeof provider } }).queryManager.run = provider;
      let reached = false;
      let beforeDial: boolean | undefined;
      vi.spyOn(node, 'getConnections').mockImplementation(() => reached ? [{ remotePeer: id }] as never : []);
      vi.spyOn(node, 'dial').mockImplementation(async target => {
        if (target.toString() === RELAY_ADDR) return undefined as never;
        if (target.toString() !== circuit) throw new Error('stale');
        beforeDial = await hasCircuit();
        if (!success) throw new Error('not reachable');
        reached = true;
        return undefined as never;
      });
      const network = new LibP2PNetwork({ libp2p: node, getConfiguredRelayTargets: () => [] } as unknown as DKGNode);
      const resolver = new PeerResolver({ network, registry: new StubNetworkStateRegistry(), agentDirectory: makeAgentDir() });
      if (success) await expect(resolver.connect(peer)).resolves.toMatchObject({ status: 'connected' });
      else await expect(resolver.connect(peer)).rejects.toThrow('not reachable');
      expect(beforeDial).toBe(false);
      expect(await hasCircuit()).toBe(success);
      expect(provider).toHaveBeenCalledOnce();
    } finally {
      await node.stop();
    }
  });

  it('preserves fresh circuit order when a direct address cannot be stored', async () => {
    const { net, resolver } = fixture();
    const circuit = RELAY_ADDR + '/p2p-circuit/p2p/' + peer;
    net.createDialHistory = id => new Libp2pDialHistory(id);
    net.__findPeerImpl = async (_, opts) => opts?.useCache === false ? ['bad', circuit, moved] : [old];
    const save = vi.spyOn(net, 'addKnownAddresses').mockImplementation(async (_, addresses) => {
      if (addresses.includes('bad')) throw new Error('invalid');
    });
    const dial = vi.spyOn(net, 'connectPeer').mockRejectedValueOnce(new Error('moved')).mockResolvedValueOnce(undefined);
    await expect(resolver.connect(peer)).resolves.toMatchObject({ resolvedAddresses: [circuit, moved] });
    expect(save.mock.calls.flatMap(([, addresses]) => addresses)).not.toContain(circuit);
    expect(dial.mock.calls[1]?.[1]).toEqual([circuit, moved]);
  });

  it('retries a complete circuit after an unusable targetless circuit', async () => {
    const { net, resolver } = fixture();
    const partial = RELAY_ADDR + '/p2p-circuit';
    const complete = partial + '/p2p/' + peer;
    net.__findPeerImpl = async (_, opts) => opts?.useCache === false ? [complete] : [partial];
    const calls: string[] = [];
    const host = {
      getConnections: () => calls.includes(complete) ? [{ remotePeer: { toString: () => peer } }] : [],
      dial: async (target: { toString(): string }) => {
        const address = target.toString();
        calls.push(address);
        if (address === peer) throw Object.assign(new Error('no usable cached route'), { name: 'NoValidAddressesError' });
        if (address === complete) net.__conns.set(peer, [{ remoteAddr: { toString: () => complete } }]);
      },
    };
    installDialAdapter(net, host);
    const dial = vi.spyOn(net, 'connectPeer');
    await expect(resolver.connect(peer)).resolves.toEqual({ status: 'connected', resolvedAddresses: [complete] });
    expect(calls).toEqual([peer, RELAY_ADDR, complete]);
    expect(dial.mock.calls.map(([, routes]) => routes)).toEqual([[partial], [complete]]);
    expect(dial.mock.calls[1]![2]!.dialContext).toBe(dial.mock.calls[0]![2]!.dialContext);
  });

  it('surfaces a transport failure on a fresh route after an empty lookup', async () => {
    const { net, resolver } = fixture();
    net.__findPeerImpl = async (_, opts) => opts?.useCache === false ? [moved] : [];
    const offline = new Error('new address unreachable');
    const dial = vi.spyOn(net, 'connectPeer').mockRejectedValueOnce(new PeerConnectionUnresolvedError())
      .mockRejectedValueOnce(offline);
    await expect(resolver.connect(peer)).rejects.toBe(offline);
    expect(dial.mock.calls.map(([, routes]) => routes)).toEqual([[], [moved]]);
  });

  it('preserves the first dial error if every new address is filtered', async () => {
    const { net, resolver } = fixture();
    net.__findPeerImpl = async (_, opts) => opts?.useCache === false ? [old, moved] : [old];
    const offline = new Error('direct route offline');
    const dial = vi.spyOn(net, 'connectPeer').mockRejectedValueOnce(offline)
      .mockRejectedValueOnce(new PeerConnectionUnresolvedError());
    await expect(resolver.connect(peer)).rejects.toBe(offline);
    expect(dial.mock.calls.map(([, routes]) => routes)).toEqual([[old], [moved]]);
  });

  it('throttles misses and never retries an unchanged route or skips a caller opt-out', async () => {
    const { net, resolver } = fixture();
    let walks = 0;
    const lookup = vi.spyOn(net, 'findPeer');
    net.__findPeerImpl = async (_, opts) => {
      if (opts?.useCache === false) walks++;
      return [old];
    };
    const dial = vi.spyOn(net, 'connectPeer').mockRejectedValue(new Error('offline'));
    vi.useFakeTimers();
    try {
      await expect(resolver.connect(peer, { skipDht: true })).rejects.toThrow('offline');
      expect(lookup).not.toHaveBeenCalled();
      expect(walks).toBe(0);
      for (let i = 0; i < 2; i++) await expect(resolver.connect(peer)).rejects.toThrow('offline');
      expect(walks).toBe(1);
      vi.advanceTimersByTime(60_000);
      await expect(resolver.connect(peer)).rejects.toThrow('offline');
      expect(walks).toBe(2);
      expect(dial).toHaveBeenCalledTimes(4);
    } finally { vi.useRealTimers(); }
  });

  it('admits the oldest key again when 4,096 separate peers have consumed reservations', async () => {
    const { net, resolver } = fixture();
    const walks: string[] = [];
    net.__findPeerImpl = async (id, opts) => {
      if (opts?.useCache === false) walks.push(id);
      return [];
    };
    net.connectPeer = async () => { throw new PeerConnectionUnresolvedError(); };
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 4096; i++) await resolver.connect(String(i));
      await resolver.connect('0');
      expect(walks).toHaveLength(4096);
      await resolver.connect('4096');
      await resolver.connect('0');
      expect(walks.slice(-2)).toEqual(['4096', '0']);
    } finally { vi.useRealTimers(); }
  }, 15_000);

  it('bounds a stalled fresh lookup even if the transport ignores cancellation', async () => {
    const { net, resolver } = fixture();
    const restore = fakeAbortClock();
    const started = vi.fn();
    net.__findPeerImpl = async (_, opts) => {
      if (opts?.useCache !== false) return [old];
      started(opts.signal);
      return new Promise<string[]>(() => {});
    };
    const error = new Error('unreachable');
    const dial = vi.spyOn(net, 'connectPeer').mockRejectedValue(error);
    try {
      const settled = vi.fn();
      const result = resolver.connect(peer, { perStepTimeoutMs: 50 }).finally(settled);
      const failure = expect(result).rejects.toBe(error);
      await vi.advanceTimersByTimeAsync(49);
      expect(started).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
      const signal = started.mock.calls[0]![0] as AbortSignal;
      expect(signal.aborted).toBe(false);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      await failure;
      expect(dial).toHaveBeenCalledOnce();
    } finally {
      restore();
    }
  }, 2_000);

  it.each([
    [undefined, 1_500], [15_000, 1_500], [400, 400],
  ])('a refused connection ends soon when a node in the routing table does not answer (step limit %s ms: %s ms)', async (perStepTimeoutMs, limitMs) => {
    const { net, resolver } = fixture();
    const restore = fakeAbortClock();
    net.__findPeerImpl = async (_, opts) => opts?.useCache === false ? new Promise<string[]>(() => {}) : [old];
    const refused = new Error('connection refused');
    vi.spyOn(net, 'connectPeer').mockRejectedValue(refused);
    try {
      const settled = vi.fn();
      const failure = expect(resolver.connect(peer, { perStepTimeoutMs }).finally(settled)).rejects.toBe(refused);
      await vi.advanceTimersByTimeAsync(limitMs - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledOnce();
      await failure;
    } finally {
      restore();
    }
  }, 2_000);

  describe('the time for the addresses of a fresh lookup', () => {
    const refused = new Error('connection refused');
    /** Fresh addresses: those in `answering` connect after a chosen delay, the others stay silent. The old address refuses at once. */
    function silentRoutes(fresh: string[], answering: string[] = [], kept: string[] = [old], latencyMs = 100) {
      const { net, resolver } = fixture();
      net.__findPeerImpl = async (_, opts) => opts?.useCache === false ? fresh : kept;
      const calls: string[] = [];
      let connected = false;
      installDialAdapter(net, {
        getConnections: () => connected ? [{ remotePeer: { toString: () => peer } }] : [],
        dial: (target: { toString(): string }, { signal }: { signal: AbortSignal }) => new Promise<void>((resolve, reject) => {
          const address = target.toString();
          calls.push(address);
          if (answering.includes(address)) setTimeout(() => { connected = true; resolve(); }, latencyMs);
          else if (fresh.includes(address)) signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          else reject(address === peer && kept.length === 0 ? Object.assign(new Error('no address'), { name: 'NoValidAddressesError' }) : refused);
        }),
      });
      return { resolver, calls };
    }
    /** How a connection ends, and after how many milliseconds of fake time. */
    async function ended(connection: () => Promise<unknown>) {
      const restore = fakeAbortClock();
      try {
        const from = Date.now();
        const result = connection().then(value => ({ value, ms: Date.now() - from }), (error: unknown) => ({ error, ms: Date.now() - from }));
        await vi.advanceTimersByTimeAsync(60_000);
        return await result;
      } finally {
        restore();
      }
    }
    const silent = Array.from({ length: 8 }, (_, i) => `/ip4/178.104.54.${100 + i}/tcp/9090`);

    it('divides the refresh time for a transport that only observes the supplied per-route cap', async () => {
      const { resolver, net } = fixture();
      const fresh = silent.slice(0, 4);
      net.__findPeerImpl = async (_, opts) => opts?.useCache === false ? fresh : [old];
      const calls: string[] = [];
      vi.spyOn(net, 'connectPeer').mockRejectedValueOnce(refused)
        .mockImplementation(async (_, routes, options) => {
          calls.push(routes[0]!);
          await new Promise(resolve => setTimeout(resolve, options?.candidateTimeoutMs));
          calls.push(routes[1]!);
        });
      expect(await ended(() => resolver.connect(peer, { candidateTimeoutMs: 10_000 })))
        .toMatchObject({ value: { status: 'connected' }, ms: 2_500 });
      expect(calls).toEqual(fresh.slice(0, 2));
    });

    it.each([false, true])('settles even when the transport ignores cancellation (late=%s)', async late => {
      const { resolver, net } = fixture();
      net.__findPeerImpl = async (_, opts) => opts?.useCache === false ? [moved] : [old];
      vi.spyOn(net, 'connectPeer').mockRejectedValueOnce(refused)
        .mockImplementation(() => new Promise<void>(resolve => { if (late) setTimeout(resolve, 11_000); }));
      expect(await ended(() => resolver.connect(peer))).toMatchObject({
        error: { name: 'TimeoutError', cause: refused }, ms: 10_000,
      });
    });

    it('passes caller cancellation through a stalled fresh dial', async () => {
      const { resolver, net } = fixture();
      net.__findPeerImpl = async (_, opts) => opts?.useCache === false ? [moved] : [old];
      vi.spyOn(net, 'connectPeer').mockRejectedValueOnce(refused)
        .mockImplementation(() => new Promise<void>(() => {}));
      const caller = new AbortController();
      const reason = new Error('stopped early');
      expect(await ended(() => {
        setTimeout(() => caller.abort(reason), 800);
        return resolver.connect(peer, { signal: caller.signal });
      })).toEqual({ error: reason, ms: 800 });
    });

    it.each([0, 1])('shares ten seconds equally among four routes (silent=%s)', async count => {
      const routes = silent.slice(0, 4);
      const { resolver, calls } = silentRoutes(routes, [routes[count]!], [old], 2_200);
      expect(await ended(() => resolver.connect(peer))).toEqual({
        value: { status: 'connected', resolvedAddresses: routes }, ms: count * 2_500 + 2_200,
      });
      expect(calls).toEqual([old, peer, ...routes.slice(0, count + 1)]);
    });

    it.each(['127.0.0.1', '192.168.0.42'])('keeps private %s out of ordinary dials even with a target suffix', async address => {
      const lan = `/ip4/${address}/tcp/9090/p2p/${peer}`;
      const { resolver, calls } = silentRoutes([lan], [lan]);
      expect(await ended(() => resolver.connect(peer))).toMatchObject({ error: refused });
      expect(calls).toEqual([old, peer]);
    });

    it('caps a single fresh route at the normal candidate timeout', async () => {
      const { resolver, calls } = silentRoutes([moved]);
      expect(await ended(() => resolver.connect(peer))).toEqual({ error: expect.objectContaining({ name: 'TimeoutError' }), ms: 5_000 });
      expect(calls).toEqual([old, peer, moved]);
    });

    it('does not charge filtered private listeners against a reachable public route', async () => {
      const privateRoutes = [1, 2, 3, 4].map(n => `/ip4/192.168.0.${n}/tcp/9090`);
      const routes = [...privateRoutes, moved];
      const { resolver, calls } = silentRoutes(routes, [moved], [old], 2_200);
      expect(await ended(() => resolver.connect(peer))).toMatchObject({ value: { status: 'connected' }, ms: 2_200 });
      expect(calls).toEqual([old, peer, moved]);
    });

    it('keeps the recovery deadline across the first refusal and a stalled fresh dial', async () => {
      const { resolver, net } = fixture();
      net.__findPeerImpl = async (_, opts) => opts?.useCache === false ? [moved] : [old];
      net.tryConnectRecoveryStage = async () => false;
      const dial = vi.spyOn(net, 'connectPeer')
        .mockImplementationOnce(() => new Promise<void>((_, reject) => setTimeout(() => reject(refused), 1_200)))
        .mockImplementation(() => new Promise<void>(() => {}));
      const result = await ended(() => resolver.connect(peer, { recovery: { resolverTimeoutMs: 3_000 } }));
      expect(result).toMatchObject({ error: expect.anything(), ms: 3_000 });
      expect(dial).toHaveBeenCalledTimes(2);
      expect(dial.mock.calls[1]![2]?.signal?.aborted).toBe(true);
    });

    it('reports a refresh timeout with the initial refusal as its cause', async () => {
      const { resolver, calls } = silentRoutes(silent);
      expect(await ended(() => resolver.connect(peer))).toMatchObject({
        error: { name: 'TimeoutError', cause: refused }, ms: 10_000,
      });
      expect(calls).toEqual([old, peer, ...silent.slice(0, 5)]);
    });

    it('does not say that nothing was found when the addresses did not answer in time', async () => {
      const { resolver } = silentRoutes(silent, [], []);
      expect(await ended(() => resolver.connect(peer))).toEqual({
        error: expect.objectContaining({ name: 'TimeoutError', message: `None of the addresses found for ${peer} answered in time` }), ms: 10_000,
      });
    });

    it('still reaches a good address behind silent ones', async () => {
      const { resolver, calls } = silentRoutes([...silent.slice(0, 3), moved], [moved]);
      const { ms, ...result } = await ended(() => resolver.connect(peer)) as { ms: number };
      expect(result).toEqual({ value: { status: 'connected', resolvedAddresses: [...silent.slice(0, 3), moved] } });
      expect(ms).toBeLessThan(10_000);
      expect(calls.at(-1)).toBe(moved);
    });

    it('keeps a smaller limit of the caller, for all of them and for each', async () => {
      const all = silentRoutes(silent);
      const caller = new AbortController();
      const stopped = new Error('the caller stopped waiting');
      expect(await ended(() => {
        setTimeout(() => caller.abort(stopped), 3_000);
        return all.resolver.connect(peer, { signal: caller.signal });
      })).toEqual({ error: stopped, ms: 3_000 });
      const each = silentRoutes(silent.slice(0, 3));
      expect(await ended(() => each.resolver.connect(peer, { candidateTimeoutMs: 500 }))).toMatchObject({ ms: 1_500 });
      expect(each.calls).toEqual([old, peer, ...silent.slice(0, 3)]);
    });
  });

  it('filters the implicit configured relay and carries dial history into the fresh attempt', async () => {
    const { net, resolver } = fixture();
    const circuit = '/ip4/178.104.54.179/tcp/9091/p2p-circuit/p2p/' + peer;
    net.__findPeerImpl = async (_, opts) => opts?.useCache === false ? [old, circuit, moved] : [old];
    net.connectPeer = async (_, routes, opts) => {
      if (opts?.fallback !== 'none') {
        opts!.dialContext!.excludeFromRefresh(circuit);
        throw new Error('relay offline');
      }
      expect(opts.dialContext?.fresh([circuit])).toEqual([]);
      expect(routes).toEqual([moved]);
    };
    await expect(resolver.connect(peer)).resolves.toEqual({ status: 'connected', resolvedAddresses: [moved] });
  });

  it('aborts the pending walk and never dials again on caller cancellation', async () => {
    const { net, resolver } = fixture();
    const ctrl = new AbortController();
    const started = Promise.withResolvers<AbortSignal>();
    const late = Promise.withResolvers<string[]>();
    const writes = vi.spyOn(net, 'addKnownAddresses');
    net.__findPeerImpl = async (_, opts) => {
      if (opts?.useCache !== false) return [old];
      started.resolve(opts.signal!);
      return late.promise;
    };
    const dial = vi.spyOn(net, 'connectPeer').mockRejectedValue(new Error('offline'));
    const pending = resolver.connect(peer, { signal: ctrl.signal, perStepTimeoutMs: 60_000 });
    const signal = await started.promise;
    expect(signal.aborted).toBe(false);
    ctrl.abort();
    expect(signal.aborted).toBe(true);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    late.resolve([moved]);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(writes).toHaveBeenCalledExactlyOnceWith(peer, [old]);
    expect(dial).toHaveBeenCalledOnce();
  }, 2_000);

  it('shares one context and suppresses repeated identity dials on legacy transports', async () => {
    const { net, resolver } = fixture();
    const factory = vi.spyOn(net, 'createDialHistory');
    const identity = vi.fn();
    const context = new Libp2pDialHistory(peer);
    factory.mockReturnValue(context);
    const stages: unknown[] = [];
    net.tryConnectRecoveryStage = async (_, stage) => {
      if (stage.kind === 'cached') identity();
      stages.push(stage.dialContext);
      return false;
    };
    net.__findPeerImpl = async (_, opts) => opts?.useCache === false ? [moved] : [old];
    net.connectPeer = async (_, routes, opts) => {
      stages.push(opts?.dialContext);
      if (!opts?.skipIdentityFallback) identity();
      if (!routes.includes(moved)) throw new Error('offline');
      net.__conns.set(peer, [{ remoteAddr: { toString: () => moved } }]);
    };
    await expect(resolver.connect(peer, { recovery: { verifiedInitialAddress: old } }))
      .resolves.toEqual({ status: 'connected', resolvedAddresses: [moved] });
    expect(identity).toHaveBeenCalledOnce();
    expect(factory).toHaveBeenCalledExactlyOnceWith(peer);
    expect(stages).toHaveLength(4);
    for (const stage of stages) expect(stage).toBe(context);
  });

  it('throttles overlapping walks independently per peer', async () => {
    const { net, resolver } = fixture();
    const release = Promise.withResolvers<string[]>();
    const walks: string[] = [];
    net.__findPeerImpl = async (id, opts) => {
      if (opts?.useCache !== false) return [];
      walks.push(id);
      return release.promise;
    };
    vi.spyOn(net, 'connectPeer').mockRejectedValue(new PeerConnectionUnresolvedError());
    const requests = [peer, peer, 'other'].map(id => resolver.connect(id));
    try {
      await vi.waitFor(() => expect([...walks].sort()).toEqual([peer, 'other'].sort()));
      expect((await requests[1]!).status).toBe('unresolved');
    } finally { release.resolve([]); }
    await Promise.all(requests);
    expect(walks).toHaveLength(2);
  });

  it('keeps the unresolved outcome for unusable refreshed routes and forwards the dial policy', async () => {
    const { net, resolver } = fixture();
    net.__findPeerImpl = async (_, opts) => opts?.useCache === false ? [moved] : [];
    net.tryConnectRecoveryStage = async () => false;
    const dial = vi.spyOn(net, 'connectPeer').mockRejectedValue(new PeerConnectionUnresolvedError());
    const log = vi.fn();
    expect(await resolver.connect(peer, { recovery: {}, candidateTimeoutMs: 456, log })).toEqual({
      status: 'unresolved', resolvedAddresses: [],
    });
    expect(dial).toHaveBeenCalledTimes(2);
    expect(dial.mock.calls.map(([, , opts]) => opts?.fallback)).toEqual(['relays', 'none']);
    for (const [, , options] of dial.mock.calls) expect(options).toMatchObject({
      signal: expect.any(AbortSignal), candidateTimeoutMs: 456, log,
      allowResolvedPrivateDirect: true,
    });
  });

  it.each([true, false])('keeps a short hint distinct from a full attempt (ordinary route=%s)', async ordinary => {
    const { net, resolver } = fixture();
    const calls: string[] = [];
    const hint = old + '/p2p/' + peer;
    const working = ordinary ? old : moved;
    const host = {
      getConnections: () => calls.includes(working) ? [{ remotePeer: { toString: () => peer } }] : [],
      dial: async (target: { toString(): string }) => {
        calls.push(target.toString());
        if (target.toString() === hint) throw new DOMException('hint timed out', 'TimeoutError');
        if (target.toString() !== working) throw new Error('offline');
        net.__conns.set(peer, [{ remoteAddr: { toString: () => working } }]);
      },
    };
    installDialAdapter(net, host, { recovery: true });
    net.__findPeerImpl = async (_, opts) => opts?.useCache === false ? [old, moved] : ordinary ? [old] : [];
    await expect(resolver.connect(peer, { recovery: { verifiedInitialAddress: hint } }))
      .resolves.toEqual({ status: 'connected', resolvedAddresses: [working] });
    expect(calls).toEqual([hint, peer, working]);
  });

  it.each([true, false])('limits the adapter refresh to new routes (public first=%s)', async publicFirst => {
    const { net, resolver } = fixture();
    const relayIds = [
      '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M',
      '12D3KooWJqhnnfouiNRUyJBEREpuKtV4A448LUbS6JiVCe8Q82bZ',
      '12D3KooWDCuLesNUYHGEUY5ksEsfJGbShbZ9ep2Pu7uqCNGvgwnb',
      '12D3KooWFWm8sg6dkitmdBd5Uxaqp3CDRL27mFcM7vEHK92Xapyy',
      '12D3KooWPvHB21rJUKQuPb7sZDCyveJmtsL3PryNN3y99n6hqRNh',
    ];
    const relays = relayIds.map((peerId, i) => ({ peerId, addresses: [`/ip4/178.104.54.${10 + i}/tcp/9090/p2p/${peerId}`] }));
    const circuits = relays.map(r => r.addresses[0] + '/p2p-circuit/p2p/' + peer);
    const offline = new Error('public address offline');
    const calls: string[] = [];
    const host = {
      getConnections: () => [...relayIds, ...(calls.includes(moved) ? [peer] : [])]
        .map(id => ({ remotePeer: { toString: () => id } })),
      dial: async (target: { toString(): string }) => {
        const address = target.toString();
        calls.push(address);
        if (address === peer) throw Object.assign(new Error('no addresses'), { name: 'NoValidAddressesError' });
        if (relays.some(r => r.addresses[0] === address)) return; // successful relay preconnection
        if (address === moved) return;
        if (address !== old) vi.advanceTimersByTime(50);
        throw offline;
      },
    };
    installDialAdapter(net, host, { relays });
    const lookups: string[] = [];
    net.__findPeerImpl = async (id, opts) => {
      if (opts?.useCache !== false) return publicFirst ? [old] : [];
      lookups.push(id);
      return publicFirst ? ['/ip4/192.168.1.20/tcp/9091'] : [circuits[4]!, moved];
    };
    vi.useFakeTimers();
    try {
      const connection = resolver.connect(peer, { candidateTimeoutMs: 50 });
      if (publicFirst) await expect(connection).rejects.toBe(offline);
      else await expect(connection).resolves.toEqual({ status: 'connected', resolvedAddresses: [moved] });
      expect(lookups).toEqual([peer]);
      const relayWalk = relays.slice(0, 4).flatMap((relay, i) => [relay.addresses[0], circuits[i]]);
      expect(calls).toEqual(publicFirst ? [old, peer] : [...relayWalk, peer, moved]);
    } finally { vi.useRealTimers(); }
  });

  it('bypasses a real Kademlia peer-store hit after the stale dial fails', async () => {
    const node = await createLibp2p({
      start: false, services: { identify: identify(), ping: ping(), dht: withDeferredCircuits(kadDHT({ clientMode: true })) },
    });
    try {
      const id = peerIdFromString(peer);
      await node.peerStore.merge(id, { multiaddrs: [multiaddr(old)] });
      // Keep the installed peer router, Kademlia and peer store. Substitute only the
      // network query so that the test never needs a public peer or a listening port.
      const provider = vi.fn(async function* (_key: Uint8Array) {
        yield { name: 'FINAL_PEER', from: node.peerId, peer: { id, multiaddrs: [multiaddr(moved)] } };
      });
      const dht = node.services.dht as unknown as { queryManager: { run: typeof provider } };
      dht.queryManager.run = provider;
      const network = new LibP2PNetwork({ libp2p: node } as unknown as DKGNode);
      const { net, resolver } = fixture();
      net.__findPeerImpl = network.findPeer.bind(network);
      const dial = vi.spyOn(net, 'connectPeer').mockImplementationOnce(async () => {
        throw new Error('connection refused');
      }).mockResolvedValueOnce(undefined);
      await expect(resolver.connect(peer)).resolves.toEqual({ status: 'connected', resolvedAddresses: [moved] });
      expect(dial.mock.calls.map(([, routes]) => routes)).toEqual([[old], [moved]]);
      expect(dial.mock.invocationCallOrder[0]).toBeLessThan(provider.mock.invocationCallOrder[0]!);
      expect(provider).toHaveBeenCalledTimes(1);
      expect(provider.mock.calls[0]?.[0]).toEqual(id.toMultihash().bytes);
    } finally {
      await node.stop();
    }
  });
});
