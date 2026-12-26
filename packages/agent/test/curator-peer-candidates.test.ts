// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { connectedPeersCoresFirst } from '../src/connected-peers.js';
import { curatorPeerCandidates, type CuratorPeerDiscovery } from '../src/curator-peer-candidates.js';

const names = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}${index}`);

/** A network whose parts a test may change; `calls` holds what the search did, in order. */
function setup(network: Partial<{
  connected: string[]; directory: string[]; refreshed: string[];
  speaks: Record<string, boolean>; unreachable: string[];
}>) {
  const calls: string[] = [];
  const state = { connected: [], directory: [], speaks: {}, unreachable: [], ...network };
  const discovery = {
    connectedPeers: vi.fn(() => state.connected),
    directoryPeers: vi.fn(async () => state.directory),
    refreshDirectory: vi.fn(async () => {
      calls.push('refresh');
      state.directory = network.refreshed ?? state.directory;
    }),
    speaksProofProtocol: vi.fn(async (peerId: string) => state.speaks[peerId]),
    dial: vi.fn(async (peerId: string) => { calls.push(`dial ${peerId}`); return !state.unreachable.includes(peerId); }),
  } satisfies CuratorPeerDiscovery;
  const lifetime = new AbortController();
  /** The peers of one attempt; `calls` gets each of them too, where it was asked. */
  const attempt = async (number = 0) => {
    calls.length = 0;
    const found: string[] = [];
    for await (const peerId of curatorPeerCandidates(discovery, number, lifetime.signal)) {
      calls.push(`ask ${peerId}`);
      found.push(peerId);
    }
    return found;
  };
  return { state, calls, discovery, lifetime, attempt };
}

describe('curatorPeerCandidates', () => {
  it('goes from the cheapest peers to the ones it has to look for, and looks no further than it has to', async () => {
    const { attempt, calls } = setup({
      connected: ['named', 'other', 'added'],
      directory: ['far', 'named'],
      refreshed: ['far', 'added-far', 'named', 'added'],
      speaks: { other: true },
    });
    await attempt();
    expect(calls).toEqual([
      'ask named', 'ask other', 'dial far', 'ask far', 'refresh', 'ask added', 'dial added-far', 'ask added-far',
    ]);
  });

  it('stops where its reader stops: nobody is dialled and nothing fetched for a peer that was connected', async () => {
    const { discovery, lifetime } = setup({ connected: ['named'], directory: ['named', 'far'] });
    for await (const peerId of curatorPeerCandidates(discovery, 0, lifetime.signal)) {
      expect(peerId).toBe('named');
      break;
    }
    expect(discovery.dial).not.toHaveBeenCalled();
    expect(discovery.refreshDirectory).not.toHaveBeenCalled();
  });

  it('asks a named peer that has not told its protocols, and any other only once it has told this one', async () => {
    const { attempt } = setup({
      connected: ['named', 'named-old', 'other', 'other-old', 'other-unknown', 'added', 'added-old'],
      directory: ['named', 'named-old'],
      refreshed: ['named', 'named-old', 'added', 'added-old'],
      speaks: { 'named-old': false, other: true, 'other-old': false, 'added-old': false },
    });
    expect(await attempt()).toEqual(['named', 'other', 'added']);
  });

  it('suggests a peer once when the refreshed directory names one that was asked before', async () => {
    const { attempt, calls, state, discovery } = setup({
      connected: ['a', 'b'], refreshed: ['b', 'c'], speaks: { a: true, b: true },
    });
    expect(await attempt()).toEqual(['a', 'b', 'c']);
    // It is not dialled either when it has left since.
    state.directory = [];
    discovery.refreshDirectory.mockImplementation(async () => { state.connected = ['a']; state.directory = ['b', 'c']; });
    expect(await attempt()).toEqual(['a', 'b', 'c']);
    expect(calls).toEqual(['ask a', 'ask b', 'dial c', 'ask c']);
  });

  it('dials three peers at the same time, and leaves out who cannot be reached', async () => {
    const { attempt, calls, discovery } = setup({ directory: names('far', 8), unreachable: ['far1'] });
    let dialing = 0;
    let most = 0;
    const dial = discovery.dial.getMockImplementation()!;
    discovery.dial.mockImplementation(async (peerId) => {
      most = Math.max(most, dialing += 1);
      await new Promise((resolve) => setTimeout(resolve, 1));
      dialing -= 1;
      return dial(peerId);
    });
    expect(await attempt(0)).toEqual(['far0', 'far2']);
    // Nor is it dialled again because the refreshed directory still names it.
    expect(calls.filter((call) => call.startsWith('dial'))).toEqual(['dial far0', 'dial far1', 'dial far2']);
    expect(await attempt(1)).toEqual(['far3', 'far4', 'far5']);
    expect(await attempt(2)).toEqual(['far6', 'far7', 'far0']);
    expect(most).toBe(3);
  });

  it('takes eight of the connected peers of each kind per attempt, and reaches all of them in turn', async () => {
    const named = names('named', 9);
    const other = names('other', 20);
    const connected = [...named, ...other];
    const { attempt } = setup({
      connected, directory: named, speaks: Object.fromEntries(connected.map((peer) => [peer, true])),
    });
    expect(await attempt(0)).toEqual([...named.slice(0, 8), ...other.slice(0, 8)]);
    expect(await attempt(1)).toEqual([named[8], ...named.slice(0, 7), ...other.slice(8, 16)]);
    expect((await attempt(2)).slice(8)).toEqual([...other.slice(16), ...other.slice(0, 4)]);
  });

  it('looks up many protocols at the same time, some at a time, and only of the group that is next', async () => {
    const named = names('named', 20);
    const other = names('other', 40);
    const { discovery, lifetime, calls } = setup({ connected: [...other, ...named], directory: named });
    let running = 0;
    let most = 0;
    discovery.speaksProofProtocol.mockImplementation(async (peerId) => {
      most = Math.max(most, running += 1);
      const place = Number(peerId.replace(/\D/g, ''));
      // The later ones answer first.
      await new Promise((resolve) => setTimeout(resolve, 20 - (place % 20)));
      running -= 1;
      return place % 2 === 0;
    });
    const search = curatorPeerCandidates(discovery, 0, lifetime.signal);
    const take = async (count: number) => {
      const found: unknown[] = [];
      while (found.length < count) found.push((await search.next()).value);
      return found;
    };
    const even = (prefix: string) => Array.from({ length: 8 }, (_, index) => `${prefix}${2 * index}`);
    expect(await take(8)).toEqual(even('named'));
    expect(discovery.speaksProofProtocol).toHaveBeenCalledTimes(20);
    expect(await take(8)).toEqual(even('other'));
    expect(discovery.speaksProofProtocol).toHaveBeenCalledTimes(60);
    expect(most).toBe(16);
    await search.return(undefined);
    expect(calls).toEqual([]);
  });

  it('takes the turn of a group whoever was asked before it', async () => {
    const added = names('added', 9);
    const { attempt, state } = setup({ connected: added, refreshed: added, speaks: { added0: true } });
    expect(await attempt(0)).toEqual(added.slice(0, 8));
    state.directory = [];
    expect(await attempt(1)).toEqual([added[0], added[8], ...added.slice(1, 7)]);
  });

  it('keeps a peer that connects during the search in one group', async () => {
    const { attempt, state, discovery } = setup({ connected: ['other'], directory: ['far'], speaks: { other: true } });
    discovery.speaksProofProtocol.mockImplementation(async (peerId) => {
      state.connected = ['other', 'far'];
      return state.speaks[peerId as 'other'];
    });
    expect(await attempt()).toEqual(['other', 'far']);
  });

  it('ends with the node while it waits for the directory', async () => {
    const { attempt, discovery, lifetime } = setup({ refreshed: ['added'] });
    discovery.refreshDirectory.mockImplementation(async () => { lifetime.abort(new Error('stopped')); });
    await expect(attempt()).rejects.toThrow('stopped');
    expect(discovery.directoryPeers).toHaveBeenCalledTimes(1);
  });
});

describe('connectedPeersCoresFirst', () => {
  const libp2p = { peerId: 'self', getPeers: () => ['c', 'self', 'b', 'rejected', 'core', 'b'] };

  it('puts Cores first, and leaves out this node and rejected peers', () => {
    expect(connectedPeersCoresFirst(
      libp2p, { isRejectedPeer: (peerId) => peerId === 'rejected' }, { supportsCore: (peerId) => peerId === 'core' },
    )).toEqual(['core', 'b', 'c']);
    expect(connectedPeersCoresFirst(libp2p, undefined, undefined)).toEqual(['b', 'c', 'core', 'rejected']);
  });
});
