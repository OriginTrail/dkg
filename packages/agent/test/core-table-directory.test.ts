import { describe, expect, it, vi } from 'vitest';
import {
  CORE_TABLE_ADDRESS_CACHE_MS,
  CORE_TABLE_CACHE_MS,
  CORE_TABLE_LOOKUPS_PER_REFRESH,
  CoreTableDirectory,
  type CoreProfileHint,
  type CoreTableDirectoryPorts,
  type CoreTableNode,
} from '../src/p2p/core-table-directory.js';

const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;

function harness(options: {
  nodes?: CoreTableNode[];
  profiles?: CoreProfileHint[];
  identities?: Record<string, bigint>;
  selfIdentity?: bigint;
  lookups?: boolean;
} = {}) {
  let now = 1_000_000;
  const state = {
    nodes: options.nodes ?? [],
    profiles: options.profiles ?? [],
    identities: new Map(Object.entries(options.identities ?? {}).map(([key, value]) => [key.toLowerCase(), value])),
    selfIdentity: options.selfIdentity ?? 0n,
    readFails: false,
    profilesFail: false,
  };
  const readTable = vi.fn(async (_fresh: boolean) => {
    if (state.readFails) throw new Error('rpc down');
    return state.nodes;
  });
  const identityIdForAddress = vi.fn(async (value: string) => state.identities.get(value) ?? 0n);
  const selfIdentityId = vi.fn(async () => state.selfIdentity);
  const ports: CoreTableDirectoryPorts = {
    readTable,
    findCoreProfiles: async (limit, after) => {
      if (state.profilesFail) throw new Error('store busy');
      const offset = after ? state.profiles.findIndex(p => p.peerId === after[1]) + 1 : 0;
      const profiles = state.profiles.slice(offset, offset + limit);
      const last = profiles.at(-1);
      return { profiles, next: last && profiles.length === limit ? ['', last.peerId, last.agentAddress, ''] : undefined };
    },
    ...(options.lookups === false ? {} : { identityIdForAddress }),
    selfIdentityId,
    selfPeerId: 'self-peer',
    now: () => now,
  };
  return {
    state, readTable, identityIdForAddress, selfIdentityId,
    directory: new CoreTableDirectory(ports),
    advance(ms: number) { now += ms; },
  };
}

const peersOf = async (directory: CoreTableDirectory, fresh?: boolean) =>
  (await directory.snapshot({ fresh })).members.map((member) => [member.identityId, member.peerId ?? null, member.source ?? null]);

describe('CoreTableDirectory', () => {
  it('allows the first caller to leave without cancelling a shared cold read', async () => {
    const h = harness({ nodes: [{ identityId: 3n, stake: 1n }] });
    const read = Promise.withResolvers<CoreTableNode[]>();
    h.readTable.mockImplementationOnce(() => read.promise);
    const controller = new AbortController();
    const first = h.directory.snapshot({ signal: controller.signal });
    const second = h.directory.snapshot();
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    read.resolve(h.state.nodes);
    expect((await second).members[0]?.identityId).toBe(3n);
    expect(h.readTable).toHaveBeenCalledOnce();
  });

  it('admits a later page replacement even when all cached slots are full', async () => {
    const profiles = Array.from({ length: CORE_TABLE_LOOKUPS_PER_REFRESH }, (_, i) => ({
      peerId: `peer-${i}`, agentAddress: address(i < 3 ? 1 : i),
    }));
    profiles.push({ peerId: 'replacement', agentAddress: address(1) });
    const h = harness({ profiles, nodes: [{ identityId: 1n, stake: 1n }], identities: { [address(1)]: 1n } });
    expect((await h.directory.snapshot()).members[0]?.alternatives).toHaveLength(2);
    expect((await h.directory.snapshot({ fresh: true })).members[0]?.peerId).toBe('replacement');
  });

  it('reaches an older Core beyond 256 entries with one bounded page per concurrent refresh', async () => {
    const profiles = Array.from({ length: 257 }, (_, i) => ({ peerId: `peer-${i}`, agentAddress: address(i + 1) }));
    const h = harness({
      profiles, nodes: [{ identityId: 257n, stake: 1n }], identities: { [address(257)]: 257n },
    });
    for (let i = 0; i < 8; i++) {
      const before = h.identityIdForAddress.mock.calls.length;
      await Promise.all([peersOf(h.directory, true), peersOf(h.directory, true)]);
      expect(h.identityIdForAddress.mock.calls.length - before).toBe(CORE_TABLE_LOOKUPS_PER_REFRESH);
    }
    expect(await peersOf(h.directory, true)).toEqual([[257n, 'peer-256', 'phonebook']]);
    expect(h.identityIdForAddress).toHaveBeenCalledTimes(257);
    expect(await peersOf(h.directory, true)).toEqual([[257n, 'peer-256', 'phonebook']]);
  });

  it('maps members by self, then a verified ACK, then the phonebook, strongest stake first', async () => {
    const h = harness({
      nodes: [
        { identityId: 5n, stake: 10n }, { identityId: 7n, stake: 30n }, { identityId: 9n, stake: 20n },
        { identityId: 11n, stake: 10n }, { identityId: 0n, stake: 99n }, { identityId: 7n, stake: 1n },
      ],
      profiles: [
        { peerId: 'phonebook-7', agentAddress: address(7) },
        { peerId: 'phonebook-5', agentAddress: address(5) },
        { peerId: 'older-5', agentAddress: address(5) },
        { peerId: 'not-a-member', agentAddress: address(1) },
        { peerId: 'bad-address', agentAddress: 'core-without-wallet' },
      ],
      identities: { [address(7)]: 7n, [address(5)]: 5n, [address(1)]: 0n },
      selfIdentity: 9n,
    });
    h.directory.learnACK(7n, 'acked-7');
    expect(await peersOf(h.directory)).toEqual([
      [7n, 'acked-7', 'ack'],
      [9n, 'self-peer', 'self'],
      [5n, 'phonebook-5', 'phonebook'],
      [11n, null, null],
    ]);
    expect((await h.directory.snapshot()).members.map((member) => member.stakeRank)).toEqual([0, 1, 2, 3]);
  });

  it('caches a table read for a minute, coalesces reads, and reads again when asked or invalidated', async () => {
    const h = harness({ nodes: [{ identityId: 3n, stake: 1n }] });
    const [first, second] = await Promise.all([h.directory.snapshot(), h.directory.snapshot()]);
    expect([first.fresh, second.fresh]).toEqual([true, true]);
    expect(h.readTable).toHaveBeenCalledTimes(1);
    h.advance(CORE_TABLE_CACHE_MS - 1);
    expect((await h.directory.snapshot()).fresh).toBe(false);
    expect(h.readTable).toHaveBeenCalledTimes(1);
    h.advance(1);
    expect((await h.directory.snapshot()).fresh).toBe(true);
    expect(h.readTable).toHaveBeenLastCalledWith(false);
    await h.directory.snapshot({ fresh: true });
    expect(h.readTable).toHaveBeenLastCalledWith(true);
    h.directory.invalidate();
    await h.directory.snapshot();
    expect(h.readTable).toHaveBeenCalledTimes(4);
    expect(h.readTable).toHaveBeenLastCalledWith(true);
  });

  it('keeps the last table when a read fails and throws when no table was ever read', async () => {
    const h = harness({ nodes: [{ identityId: 3n, stake: 1n }] });
    h.state.readFails = true;
    await expect(h.directory.snapshot()).rejects.toThrow('rpc down');
    h.directory.invalidate();
    h.state.readFails = false;
    expect((await h.directory.snapshot()).members).toHaveLength(1);
    h.state.readFails = true;
    h.directory.invalidate();
    const fallback = await h.directory.snapshot({ fresh: true });
    expect(fallback.fresh).toBe(false);
    expect(fallback.members.map((member) => member.identityId)).toEqual([3n]);
  });

  it('moves a peer to the identity its latest ACK verified for', async () => {
    const h = harness({ nodes: [{ identityId: 3n, stake: 2n }, { identityId: 4n, stake: 1n }] });
    h.directory.learnACK(3n, 'peer-x');
    h.directory.learnACK(4n, 'peer-x');
    h.directory.learnACK(0n, 'ignored');
    h.directory.learnACK(3n, '');
    expect(await peersOf(h.directory)).toEqual([[3n, null, null], [4n, 'peer-x', 'ack']]);
  });

  it('bounds chain lookups per refresh and keeps their answers, none included, for half an hour', async () => {
    const profiles = Array.from({ length: CORE_TABLE_LOOKUPS_PER_REFRESH + 8 }, (_, i) => ({
      peerId: `profile-${i}`, agentAddress: address(100 + i),
    }));
    const h = harness({ nodes: [{ identityId: 3n, stake: 1n }], profiles });
    await h.directory.snapshot();
    expect(h.identityIdForAddress).toHaveBeenCalledTimes(CORE_TABLE_LOOKUPS_PER_REFRESH);
    h.advance(CORE_TABLE_CACHE_MS);
    await h.directory.snapshot();
    expect(h.identityIdForAddress).toHaveBeenCalledTimes(profiles.length);
    h.advance(CORE_TABLE_CACHE_MS);
    await h.directory.snapshot();
    expect(h.identityIdForAddress).toHaveBeenCalledTimes(profiles.length);
    h.advance(CORE_TABLE_ADDRESS_CACHE_MS);
    await h.directory.snapshot();
    // This refresh starts at the eight profiles left after the cached first
    // page. The next one wraps, and every address has then expired once.
    expect(h.identityIdForAddress).toHaveBeenCalledTimes(profiles.length + 8);
    h.advance(CORE_TABLE_CACHE_MS);
    await h.directory.snapshot();
    expect(h.identityIdForAddress).toHaveBeenCalledTimes(profiles.length * 2);
  });

  it('retries a failed address lookup and keeps the last mapping when the phonebook cannot be read', async () => {
    const h = harness({
      nodes: [{ identityId: 3n, stake: 1n }],
      profiles: [{ peerId: 'peer-3', agentAddress: address(3) }],
      identities: { [address(3)]: 3n },
    });
    h.identityIdForAddress.mockRejectedValueOnce(new Error('rpc blip'));
    expect(await peersOf(h.directory)).toEqual([[3n, null, null]]);
    h.advance(CORE_TABLE_CACHE_MS);
    expect(await peersOf(h.directory)).toEqual([[3n, 'peer-3', 'phonebook']]);
    h.state.profilesFail = true;
    h.advance(CORE_TABLE_CACHE_MS);
    expect(await peersOf(h.directory)).toEqual([[3n, 'peer-3', 'phonebook']]);
  });

  it('drops phonebook peers of identities that left the table, and skips the phonebook without lookups', async () => {
    const h = harness({
      nodes: [{ identityId: 3n, stake: 1n }],
      profiles: [{ peerId: 'peer-3', agentAddress: address(3) }],
      identities: { [address(3)]: 3n },
    });
    expect(await peersOf(h.directory)).toEqual([[3n, 'peer-3', 'phonebook']]);
    h.state.nodes = [{ identityId: 4n, stake: 1n }];
    h.state.profiles = [];
    expect(await peersOf(h.directory, true)).toEqual([[4n, null, null]]);
    h.state.nodes = [{ identityId: 3n, stake: 1n }];
    expect(await peersOf(h.directory, true)).toEqual([[3n, null, null]]);

    const bare = harness({ nodes: [{ identityId: 3n, stake: 1n }], profiles: [{ peerId: 'p', agentAddress: address(3) }], lookups: false });
    expect(await peersOf(bare.directory)).toEqual([[3n, null, null]]);
  });

  it('keeps a found self identity, and asks again for one that was missing or failed', async () => {
    const h = harness({ nodes: [{ identityId: 9n, stake: 1n }] });
    expect(await peersOf(h.directory)).toEqual([[9n, null, null]]);
    h.state.selfIdentity = 9n;
    expect(await peersOf(h.directory)).toEqual([[9n, null, null]]);
    h.advance(CORE_TABLE_ADDRESS_CACHE_MS);
    expect(await peersOf(h.directory)).toEqual([[9n, 'self-peer', 'self']]);
    h.selfIdentityId.mockRejectedValue(new Error('rpc down'));
    h.advance(CORE_TABLE_ADDRESS_CACHE_MS);
    expect(await peersOf(h.directory)).toEqual([[9n, 'self-peer', 'self']]);

    const failing = harness({ nodes: [{ identityId: 9n, stake: 1n }], selfIdentity: 9n });
    failing.selfIdentityId.mockRejectedValueOnce(new Error('rpc down'));
    expect(await peersOf(failing.directory)).toEqual([[9n, null, null]]);
    expect(await peersOf(failing.directory)).toEqual([[9n, 'self-peer', 'self']]);
  });
});
