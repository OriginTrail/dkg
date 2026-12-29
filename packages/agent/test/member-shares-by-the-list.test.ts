// SPDX-License-Identifier: Apache-2.0

/** Whose shares a node takes from a member while the list of the graph's members changes. */
import { ethers } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { contextGraphSharedMemoryMetaUri, createOperationContext } from '@origintrail-official/dkg-core';
import { SHARE_STATEMENT_PREDICATE, compactShareStatement, shareStatementText, workspacePublicQuadsDigest, type ShareStatementTerms } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ProvenShareMethods } from '../src/dkg-agent-proven-shares.js';
import { takeMemberProvenShares, type MemberProvenSharesInput } from '../src/sync/requester/member-proven-shares.js';
import { MEMBER_LIST_MAX_AGE_MS, MemberShareList } from '../src/sync/requester/member-share-list.js';
import { composeSyncWorkAdmission } from '../src/sync/work-admission.js';

const [HERE, AUTHOR] = ['11', '22'].map((byte) => new ethers.Wallet(`0x${byte.repeat(32)}`)) as [ethers.Wallet, ethers.Wallet];
const CG = `${HERE.address.toLowerCase()}/by-the-list`;
const META = contextGraphSharedMemoryMetaUri(CG);
const DEPLOYMENT = 'evm:31337/0x00000000000000000000000000000000000000c3';
const DKG = 'http://dkg.io/ontology/';
const contentOf = (number: number): Quad[] => [{ subject: `urn:report:${number}`, predicate: 'http://schema.org/name', object: `"${number}"`, graph: '' }];

/** The head and the record of a share, stated by its author. */
async function rowsOf(number: number): Promise<Quad[]> {
  const terms: ShareStatementTerms = {
    contextGraphId: CG, kaUal: `did:dkg:evm:31337/${AUTHOR.address.toLowerCase()}/${number}`, assertionVersion: '1', publicDigest: workspacePublicQuadsDigest(contentOf(number)),
    publicTripleCount: 1, privateTripleCount: 0, timestampMs: Date.parse('2026-12-20T00:00:00.000Z'), publisherPeerId: 'peer', shareOperationId: `op-${number}`, accessPolicy: 'public', allowedPeers: [],
  };
  const statement = compactShareStatement(await AUTHOR.signMessage(shareStatementText(DEPLOYMENT, terms)));
  const row = (subject: string) => ([name, value]: [string, string]): Quad => ({ subject, predicate: `${DKG}${name}`, object: `"${value}"`, graph: META });
  return [
    row(`${terms.kaUal}#dkg-swm-head`)(['shareOperationId', terms.shareOperationId]),
    ...Object.entries({
      contextGraphId: CG, kaUal: terms.kaUal, assertionVersion: '1', publicQuadsDigest: terms.publicDigest, publicQuadsCount: '1', publisherPeerId: 'peer',
      accessPolicy: 'public', publishedAt: '2026-12-20T00:00:00.000Z',
    }).map(row(`urn:dkg:share:${CG}:op-${number}`)),
    { subject: `urn:dkg:share:${CG}:op-${number}`, predicate: SHARE_STATEMENT_PREDICATE, object: `"${Buffer.from(statement).toString('base64url')}"`, graph: META },
  ];
}

async function ask(shares: number, members: MemberProvenSharesInput['members'], onTaken: (taken: number) => void = () => {}, place?: MemberProvenSharesInput['place'], parts = 1) {
  const rows = (await Promise.all(Array.from({ length: shares }, (_, index) => rowsOf(index + 1)))).flat();
  const taken: string[] = [];
  const contents = new Map(Array.from({ length: shares }, (_, index) => [workspacePublicQuadsDigest(contentOf(index + 1)), contentOf(index + 1)]));
  const asked: string[] = [];
  let given = place?.offset ?? 0;
  const result = await takeMemberProvenShares({
    ctx: createOperationContext('sync'), remotePeerId: 'member-peer', contextGraphId: CG, deploymentId: DEPLOYMENT, members, ttlMs: 0, includeRootScope: true,
    createDeadline: () => Date.now() + 60_000, admit: (deadline) => composeSyncWorkAdmission({ deadline }), deleteCheckpoint: () => {}, store: new OxigraphStore(), place,
    fetchSyncPages: async (...[, , , , phase, , , options]) => {
      asked.push(phase);
      if (phase !== 'meta') {
        const quads = contents.get(options!.snapshotRef!)!;
        return { quads, bytesReceived: 0, resumedFromOffset: 0, nextOffset: quads.length, checkpointKey: phase, completed: true, timedOut: false } as never;
      }
      const from = given;
      given = Math.min(rows.length, from + Math.ceil(rows.length / parts));
      const completed = given === rows.length;
      if (!completed) options!.shouldStopAfterPage!({ acceptedHeapBytesEstimate: Infinity } as never);
      return { quads: rows.slice(from, given), bytesReceived: 0, resumedFromOffset: from, rawResumedFromOffset: from, nextOffset: given, checkpointKey: phase, completed, timedOut: false } as never;
    },
    apply: async (terms) => {
      taken.push(terms.shareOperationId);
      onTaken(taken.length);
      return { applied: true };
    },
  });
  return { result, taken, asked };
}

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
