// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { PeerResolver, StubNetworkStateRegistry, PeerConnectionUnresolvedError } from '../src/network/index.js';
import { LibP2PNetwork } from '../src/network/libp2p-network.js';
import { makeAgentDir, makeNetwork, TARGET_PEER_ID as peer } from './peer-resolver-fixtures.js';

const old = '/ip4/178.104.54.178/tcp/9090';
const moved = '/ip4/178.104.54.178/tcp/9091';
function fixture() {
  const net = makeNetwork();
  const resolver = new PeerResolver({ network: net, registry: new StubNetworkStateRegistry(), agentDirectory: makeAgentDir() });
  return { net, resolver };
}

describe('stale address recovery', () => {
  it.each([true, false])('refreshes after exhausting a cached record (empty=%s)', async empty => {
    const { net, resolver } = fixture();
    const initial = empty ? [] : [old];
    net.__findPeerImpl = async (_, opts) => opts?.useCache === false
      ? [...initial.map(a => a + '/p2p/' + peer), moved, moved] : initial;
    const connect = vi.spyOn(net, 'connectPeer').mockRejectedValueOnce(new PeerConnectionUnresolvedError())
      .mockResolvedValueOnce(undefined);
    await expect(resolver.connect(peer)).resolves.toEqual({ status: 'connected', resolvedAddresses: [moved] });
    expect(connect.mock.calls[1]?.[1]).toEqual([moved]);
    expect(connect.mock.calls[1]?.[2]?.skipIdentityFallback).toBe(true);
  });

  it('throttles misses and never retries an unchanged route or skips a caller opt-out', async () => {
    const { net, resolver } = fixture();
    let walks = 0;
    net.__findPeerImpl = async (_, opts) => {
      if (opts?.useCache === false) walks++;
      return [old];
    };
    const dial = vi.spyOn(net, 'connectPeer').mockRejectedValue(new Error('offline'));
    vi.useFakeTimers();
    try {
      await expect(resolver.connect(peer, { skipDht: true })).rejects.toThrow('offline');
      expect(walks).toBe(0);
      for (let i = 0; i < 2; i++) await expect(resolver.connect(peer)).rejects.toThrow('offline');
      expect(walks).toBe(1);
      vi.advanceTimersByTime(60_000);
      await expect(resolver.connect(peer)).rejects.toThrow('offline');
      expect(walks).toBe(2);
      expect(dial).toHaveBeenCalledTimes(4);
    } finally { vi.useRealTimers(); }
  });

  it('does not dial again when cancelled during an uncached walk', async () => {
    const { net, resolver } = fixture();
    const ctrl = new AbortController();
    net.__findPeerImpl = async (_, opts) => {
      if (opts?.useCache !== false) return [old];
      ctrl.abort();
      return [moved];
    };
    const dial = vi.spyOn(net, 'connectPeer').mockRejectedValue(new Error('offline'));
    await expect(resolver.connect(peer, { signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(dial).toHaveBeenCalledOnce();
  });

  it('passes useCache through to libp2p routing', async () => {
    const findPeer = vi.fn(async () => ({ multiaddrs: [] }));
    const network = new LibP2PNetwork({ libp2p: { peerRouting: { findPeer } } } as never);
    await network.findPeer(peer, { useCache: false });
    expect(findPeer).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ useCache: false }));
  });
});
