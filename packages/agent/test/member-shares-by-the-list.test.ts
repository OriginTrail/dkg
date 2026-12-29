// SPDX-License-Identifier: Apache-2.0

/** Whose shares a node takes from a member while the list of the graph's members changes. */
import { describe, expect, it, vi } from 'vitest';
import { ProvenShareMethods } from '../src/dkg-agent-proven-shares.js';
import { MEMBER_LIST_MAX_AGE_MS, MemberShareList } from '../src/sync/requester/member-share-list.js';
import { ask, AUTHOR, CG, HERE } from './_helpers/member-shares.js';

describe('the shares of a member, by the list as it is when each is taken', () => {
  it('are taken no more once their author is off the list', async () => {
    let list = [HERE.address, AUTHOR.address];
    const { result, taken } = await ask(4, async () => list, (count) => { if (count === 2) list = [HERE.address]; });
    expect(taken).toHaveLength(2);
    expect(result).toMatchObject({ takenShares: 2, withoutProof: 0, completed: true });
  });

  it('are asked for no more once this node is no member', async () => {
    let list = [HERE.address, AUTHOR.address];
    const { result, taken, asked } = await ask(6, async () => list, (count) => { if (count === 2) list = []; });
    expect(taken).toHaveLength(2);
    // One content was on its way.
    expect(asked).toHaveLength(4);
    expect(result).toMatchObject({ takenShares: 2, completed: false, error: 'no agent of this node is a member of the context graph' });
    expect(result).not.toHaveProperty('place');
  });

  it('wait for the next call while the list can\'t be told', async () => {
    let list: string[] | undefined = [HERE.address, AUTHOR.address];
    const first = await ask(4, async () => list, (count) => { if (count === 1) list = undefined; });
    expect(first.result).toMatchObject({ takenShares: 1, completed: false, notLookedAt: 3, error: expect.stringContaining('can\'t be told') });
    const second = await ask(4, async () => [HERE.address, AUTHOR.address], undefined, first.result.place);
    expect(second.result).toMatchObject({ takenShares: 3, completed: true });
    expect([...first.taken, ...second.taken].sort()).toEqual(['op-1', 'op-2', 'op-3', 'op-4']);
    expect((await ask(4, async () => undefined)).result).toMatchObject({ takenShares: 0, completed: false, error: expect.stringContaining('can\'t be told') });
  });
});

describe('the list that a run keeps', () => {
  const all = [HERE.address, AUTHOR.address];

  /** A list on the chain that can change, and how often it was read. */
  function listed() {
    const state = { onChain: all as string[] | undefined, removedHere: [] as string[], fits: true, reads: 0, now: 1_000 };
    const list = new MemberShareList<readonly string[]>({
      ask: async () => { state.reads += 1; state.fits = true; return state.onChain; },
      membersNow: async (answer) => (state.fits ? answer.filter((agent) => !state.removedHere.includes(agent)) : undefined),
      clock: () => state.now,
    });
    return { state, members: (startOfPart: boolean) => list.members(startOfPart), list };
  }

  it('refuses a member who is taken off the list after five seconds at the latest', async () => {
    const { state, members } = listed();
    const { result, taken } = await ask(10, members, (count) => {
      if (count === 2) state.onChain = [HERE.address];
      state.now += 1_000;
    });
    // Asked for at 0 s, and used up to the share at 4 s.
    expect(taken).toHaveLength(MEMBER_LIST_MAX_AGE_MS / 1_000);
    expect(result).toMatchObject({ takenShares: 5, completed: true });
    expect(state.reads).toBe(2);
  });

  it('refuses that member at the start of the next part, however soon that comes', async () => {
    const { state, members } = listed();
    const { result, taken, asked } = await ask(10, members, (count) => { if (count === 2) state.onChain = [HERE.address]; }, undefined, 2);
    expect(asked.filter((phase) => phase === 'meta')).toHaveLength(2);
    expect(taken.length).toBeGreaterThanOrEqual(2);
    expect(taken.length).toBeLessThan(6);
    expect(result).toMatchObject({ takenShares: taken.length, completed: true });
    expect(state.reads).toBe(2);
  });

  it.each([[1, 0, 1], [4, 0, 4], [1, 100, 2], [4, 100, 4]])('is read once a part and once in five seconds: %i parts, %i ms a share', async (parts, msPerShare, reads) => {
    const { state, members } = listed();
    const { result } = await ask(100, members, () => { state.now += msPerShare; }, undefined, parts);
    expect(result).toMatchObject({ takenShares: 100, completed: true });
    expect(state.reads).toBe(reads);
  });

  it('goes by a removal on this node, and by changed settings here, from the next share on', async () => {
    const removed = listed();
    const first = await ask(6, removed.members, (count) => { if (count === 2) removed.state.removedHere = [AUTHOR.address]; });
    expect(first.taken).toHaveLength(2);
    expect(removed.state.reads).toBe(1);
    const changed = listed();
    const second = await ask(6, changed.members, (count) => { if (count === 2) [changed.state.fits, changed.state.onChain] = [false, [HERE.address]]; });
    expect(second.taken).toHaveLength(2);
    expect(changed.state.reads).toBe(2);
  });

  it('keeps no answer that is none', async () => {
    const { state, members, list } = listed();
    const first = await ask(10, members, (count) => {
      if (count === 2) state.onChain = undefined;
      state.now += 1_000;
    });
    expect(first.result).toMatchObject({ takenShares: 5, completed: false, notLookedAt: 5, error: expect.stringContaining('can\'t be told') });
    expect(list.answer).toBeUndefined();
    state.onChain = all;
    expect((await ask(10, members, undefined, first.result.place)).result).toMatchObject({ takenShares: 5, completed: true });
  });
});

describe('the list of members that a node goes by', () => {
  /** A node with this list on the chain, and what it answers. */
  async function nodeWith(gate: string[] | null, revokedAgents: string[] = [], own = [HERE.address], more: Record<string, unknown> = {}) {
    let revision = 0;
    const node = {
      getMemberRecoveryGate: vi.fn(async () => gate), getCgMeta: vi.fn(async () => ({ revokedAgents })), localAgents: new Map(own.map((agent) => [agent, {}])),
      resolveApprovedPrivateReplicaSwmAllowedPeersOverride: vi.fn(async (): Promise<string[] | undefined> => undefined),
      contextGraphMetaProjection: { readContextGraphAuthorityFactsRevision: () => String(revision) }, ...more,
    };
    const methods = ProvenShareMethods.prototype;
    return {
      node, change: () => { revision += 1; }, ask: () => methods.askMembersOf.call(node as never, CG),
      now: (asked: NonNullable<Awaited<ReturnType<typeof methods.askMembersOf>>>) => methods.membersWithThisNode.call(node as never, CG, asked),
    };
  }
  const listOf = async (...input: Parameters<typeof nodeWith>) => {
    const node = await nodeWith(...input);
    const asked = await node.ask();
    return asked && node.now(asked);
  };

  it('leaves out agents that were removed here, and is empty for a node without a member', async () => {
    const all = [HERE.address, AUTHOR.address];
    const lower = all.map((agent) => agent.toLowerCase());
    expect(await listOf(all, [])).toEqual(lower);
    expect(await listOf(all, [AUTHOR.address])).toEqual([lower[0]]);
    expect(await listOf(all, [HERE.address.toLowerCase()])).toEqual([]);
    expect(await listOf([AUTHOR.address], [])).toEqual([]);
    expect(await listOf(all, [], [])).toEqual([]);
    expect(await listOf(null, [])).toBeUndefined();
  });

  it('comes with the graph\'s peers, and can\'t be told while those can\'t', async () => {
    const peers = (answer: () => Promise<string[] | undefined>) => nodeWith([HERE.address], [], undefined, { resolveApprovedPrivateReplicaSwmAllowedPeersOverride: answer });
    expect(await (await peers(async () => ['a-peer'])).ask()).toMatchObject({ allowedPeers: ['a-peer'] });
    expect(await (await peers(async () => { throw new Error('no answer'); })).ask()).toBeUndefined();
  });

  it('is asked for again when the settings here have changed, and not told while they keep changing', async () => {
    const node = await nodeWith([HERE.address]);
    const asked = (await node.ask())!;
    expect(await node.now(asked)).toEqual([HERE.address.toLowerCase()]);
    node.change();
    expect(await node.now(asked)).toBeUndefined();
    node.node.getMemberRecoveryGate.mockImplementationOnce(async () => { node.change(); return [HERE.address]; });
    expect(await node.ask()).toMatchObject({ revision: '2' });
    node.node.getMemberRecoveryGate.mockImplementation(async () => { node.change(); return [HERE.address]; });
    expect(await node.ask()).toBeUndefined();
  });
});
