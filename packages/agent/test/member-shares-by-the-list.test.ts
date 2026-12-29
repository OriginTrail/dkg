// SPDX-License-Identifier: Apache-2.0

/** Whose shares a node takes from a member while the list of the graph's members changes. */
import { ethers } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { contextGraphSharedMemoryMetaUri, createOperationContext } from '@origintrail-official/dkg-core';
import { SHARE_STATEMENT_PREDICATE, compactShareStatement, shareStatementText, workspacePublicQuadsDigest, type ShareStatementTerms } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ProvenShareMethods } from '../src/dkg-agent-proven-shares.js';
import { takeMemberProvenShares, type MemberProvenSharesInput } from '../src/sync/requester/member-proven-shares.js';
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

async function ask(shares: number, members: MemberProvenSharesInput['members'], onTaken: (taken: number) => void = () => {}, place?: MemberProvenSharesInput['place']) {
  const rows = (await Promise.all(Array.from({ length: shares }, (_, index) => rowsOf(index + 1)))).flat();
  const taken: string[] = [];
  const contents = new Map(Array.from({ length: shares }, (_, index) => [workspacePublicQuadsDigest(contentOf(index + 1)), contentOf(index + 1)]));
  const asked: string[] = [];
  const result = await takeMemberProvenShares({
    ctx: createOperationContext('sync'), remotePeerId: 'member-peer', contextGraphId: CG, deploymentId: DEPLOYMENT, members, ttlMs: 0, includeRootScope: true,
    createDeadline: () => Date.now() + 60_000, admit: (deadline) => composeSyncWorkAdmission({ deadline }), deleteCheckpoint: () => {}, store: new OxigraphStore(), place,
    fetchSyncPages: async (...[, , , , phase, , , options]) => {
      asked.push(phase);
      const quads = phase === 'meta' ? rows : contents.get(options!.snapshotRef!)!;
      return { quads, bytesReceived: 0, resumedFromOffset: 0, nextOffset: quads.length, checkpointKey: phase, completed: true, timedOut: false } as never;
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

describe('the list of members that a node goes by', () => {
  const listOf = (gate: string[] | null, revokedAgents: string[], own = [HERE.address]) => ProvenShareMethods.prototype.membersWithThisNode.call({
    getMemberRecoveryGate: vi.fn(async () => gate), getCgMeta: async () => ({ revokedAgents }), localAgents: new Map(own.map((agent) => [agent, {}])),
  } as never, CG);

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
});
