// SPDX-License-Identifier: Apache-2.0

/** What a node takes from the records of a member's node: the shares that their authors state, and of these the ones it lacks. */
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DKGEvent, GOSSIP_ENVELOPE_VERSION, GOSSIP_TYPE_WORKSPACE_PUBLISH, GRAPH_KA_CONTENT_SCOPE_VERSION, TypedEventBus, computeGossipSigningPayload,
  contextGraphDataUri, contextGraphMetaUri, contextGraphSharedMemoryMetaUri, createOperationContext, encodeGossipEnvelope, encodeWorkspacePublishRequest,
} from '@origintrail-official/dkg-core';
import { SharedMemoryHandler, compactShareStatement, shareStatementText, workspacePublicQuadsDigest, type ShareStatementTerms } from '@origintrail-official/dkg-publisher';
import type { Quad } from '@origintrail-official/dkg-storage';
import { MAX_FAILED_CONTENTS, MAX_FAILED_STATEMENTS, takeMemberProvenShares, type MemberProvenSharesInput } from '../src/sync/requester/member-proven-shares.js';
import { composeSyncWorkAdmission } from '../src/sync/work-admission.js';
import { openLaneStore } from './_helpers/lane-store.js';
import { MemoryWorkspaceSnapshotStore } from './_helpers/memory-workspace-snapshot-store.js';

const OWNER = new ethers.Wallet(`0x${'11'.repeat(32)}`);
const AUTHOR = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const SECOND = new ethers.Wallet(`0x${'33'.repeat(32)}`);
const CG = `${OWNER.address.toLowerCase()}/members-only`;
const DEPLOYMENT = 'evm:31337/0x00000000000000000000000000000000000000c3';
const NOW = Date.parse('2026-12-20T00:00:00.000Z');
const DAY = 24 * 60 * 60_000;
const MEMBERS = [OWNER.address, AUTHOR.address, SECOND.address];
const ROOT = '12'.repeat(32);

interface Share {
  text: string; number?: number; author?: ethers.Wallet; signer?: ethers.Wallet; at?: number; version?: string; subGraphName?: string; peer?: string;
  /** The statement: the author's own by default, none, or one over other terms. */
  stated?: boolean | Partial<ShareStatementTerms>; terms?: Partial<ShareStatementTerms>; triples?: number;
}

const ualOf = ({ author = AUTHOR, number = 1 }: Pick<Share, 'author' | 'number'>) => `did:dkg:evm:31337/${author.address.toLowerCase()}/${number}`;
const quadsOf = ({ text, triples = 1 }: Share): Quad[] => Array.from({ length: triples }, (_, index) => (
  { subject: `urn:report:${index}`, predicate: 'http://schema.org/name', object: `"${text}"`, graph: '' }));

async function messageOf(share: Share): Promise<{ bytes: Uint8Array; peer: string }> {
  const { text, number = 1, author = AUTHOR, signer = author, at = NOW - DAY, version = '1', subGraphName, stated = true, triples = 1 } = share;
  const peer = share.peer ?? `12D3KooW${author.address.slice(2, 12)}`;
  const quads = quadsOf(share);
  const terms: ShareStatementTerms = {
    contextGraphId: CG, subGraphName, kaUal: ualOf(share), assertionVersion: version, publicDigest: workspacePublicQuadsDigest(quads), publicTripleCount: triples,
    privateTripleCount: 0, timestampMs: at, publisherPeerId: peer, shareOperationId: `op-${text}`, accessPolicy: 'public', allowedPeers: [], ...share.terms,
  };
  const payload = encodeWorkspacePublishRequest({
    ...terms, manifest: [], agentAddress: author.address.toLowerCase(), kaNumber: String(number), contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
    assertionVersion: version, allowedPeers: [...terms.allowedPeers],
    privateMerkleRoot: terms.privateMerkleRoot ? ethers.getBytes(terms.privateMerkleRoot) : undefined,
    nquads: new TextEncoder().encode(quads.map((q) => `<${q.subject}> <${q.predicate}> ${q.object} <${contextGraphDataUri(CG)}> .`).join('\n')),
    ...(stated ? {
      authorStatement: compactShareStatement(await author.signMessage(shareStatementText(DEPLOYMENT, { ...terms, ...(stated === true ? {} : stated) }))),
    } : {}),
  });
  const timestamp = new Date().toISOString();
  const signature = await signer.signMessage(computeGossipSigningPayload(GOSSIP_TYPE_WORKSPACE_PUBLISH, CG, timestamp, payload));
  return {
    peer,
    bytes: encodeGossipEnvelope({
      version: GOSSIP_ENVELOPE_VERSION, type: GOSSIP_TYPE_WORKSPACE_PUBLISH, contextGraphId: CG, agentAddress: signer.address, timestamp,
      signature: ethers.getBytes(signature), payload,
    }),
  };
}

const opened: (() => Promise<unknown>)[] = [];
afterEach(async () => { await Promise.all(opened.splice(0).map((close) => close())); });

async function startNode(members = MEMBERS) {
  const { store, close } = await openLaneStore();
  opened.push(close);
  const snapshots = new MemoryWorkspaceSnapshotStore();
  const events = new TypedEventBus();
  const changed = vi.fn();
  events.on(DKGEvent.MEMORY_GRAPH_CHANGED, changed);
  const handler = new SharedMemoryHandler(store, events, {
    publicSnapshotStore: snapshots, deploymentId: () => DEPLOYMENT, publicAccessPolicyOracle: async () => true, localAgentAddresses: () => members,
    contextGraphMetaOracle: async () => ({ allowedAgents: members }) as never,
  });
  const rows = async (graph: string): Promise<Quad[]> => {
    const result = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
    return result.type === 'bindings' ? result.bindings.map((row) => ({ subject: row['s']!, predicate: row['p']!, object: row['o']!, graph })) : [];
  };
  return {
    store, snapshots, changed,
    async take(...shares: Share[]) {
      for (const share of shares) {
        const { bytes, peer } = await messageOf(share);
        expect(await handler.handle(bytes, peer)).toMatchObject({ applied: true });
      }
    },
    applied: handler.applyStatedShare.bind(handler),
    records: async (): Promise<Quad[]> => [...await rows(contextGraphSharedMemoryMetaUri(CG)), ...await rows(contextGraphSharedMemoryMetaUri(CG, 'reports'))],
    /** The names in shared memory, of all assets. */
    async shown(): Promise<string[]> {
      const result = await store.query(`SELECT DISTINCT ?name WHERE { GRAPH ?g { ?s <http://schema.org/name> ?name } FILTER(CONTAINS(STR(?g), "_shared_memory/")) }`);
      return result.type === 'bindings' ? result.bindings.map((row) => row['name']!.replace(/"/g, '')).sort() : [];
    },
  };
}

/** Ask `member` for its shares, over a wire that `answers` can change. */
async function askMember(
  here: Awaited<ReturnType<typeof startNode>>, member: Awaited<ReturnType<typeof startNode>>, input: Partial<MemberProvenSharesInput> = {},
  answers: { records?: (rows: Quad[]) => Quad[]; content?: (rows: Quad[]) => Quad[]; completed?: boolean } = {},
) {
  const asked: string[] = [];
  let answered = 0;
  const fetchSyncPages: MemberProvenSharesInput['fetchSyncPages'] = async (_ctx, _peer, _cg, sharedMemory, phase, _graph, _deadline, options) => {
    expect([sharedMemory, options?.recovery]).toEqual([true, true]);
    asked.push(options?.snapshotRef ?? phase);
    const quads = phase === 'meta'
      ? (answers.records ?? ((rows) => rows))(await member.records())
      : (answers.content ?? ((rows) => rows))(await member.snapshots.getSnapshot(options!.snapshotRef!) ?? []);
    if (quads.length > (options?.maxAcceptedQuads ?? Infinity)) throw new Error('more rows than asked for');
    answered += 1;
    return { quads, bytesReceived: 0, resumedFromOffset: 0, nextOffset: quads.length, checkpointKey: phase, completed: answers.completed ?? true, timedOut: false } as never;
  };
  const deleteCheckpoint = vi.fn();
  const result = await takeMemberProvenShares({
    ctx: createOperationContext('sync'), remotePeerId: 'member-peer', contextGraphId: CG, deploymentId: DEPLOYMENT, members: async () => MEMBERS, ttlMs: 30 * DAY,
    includeRootScope: true, createDeadline: () => Date.now() + 60_000, admit: (deadline) => composeSyncWorkAdmission({ deadline }), fetchSyncPages,
    deleteCheckpoint, store: here.store, now: () => NOW,
    apply: (terms, statement, quads) => here.applied(terms, statement, quads, 'member-peer'), ...input,
  });
  expect(deleteCheckpoint).toHaveBeenCalledTimes(answered);
  return { ...result, contents: asked.length - 1 };
}

describe('the shares that a member keeps', () => {
  it('are taken with their record as a live share brings them, each asked for once', async () => {
    const [member, here, live] = [await startNode(), await startNode(), await startNode()];
    const shares: Share[] = [
      { text: 'one', number: 1 }, { text: 'two', number: 2, triples: 3 }, { text: 'three', number: 3, author: SECOND, subGraphName: 'reports' },
      { text: 'four', number: 4, terms: { privateMerkleRoot: `0x${ROOT}`, privateTripleCount: 2, accessPolicy: 'allowList', allowedPeers: ['peer-b', 'peer-a'] } },
    ];
    await member.take(...shares);
    await live.take(...shares);
    expect(await askMember(here, member)).toMatchObject({ takenShares: 4, insertedTriples: 6, withoutProof: 0, completed: true, contents: 4 });
    expect(await here.shown()).toEqual(['four', 'one', 'three', 'two']);
    const sorted = (rows: Quad[]) => rows.map((row) => `${row.graph} ${row.subject} ${row.predicate} ${row.object}`).sort();
    expect(sorted(await here.records())).toEqual(sorted(await live.records()));
    // Applications on the node hear of each, as of a share that was sent here.
    const heard = (node: typeof here) => node.changed.mock.calls.map(([event]) => JSON.stringify(event)).sort();
    expect(heard(here)).toEqual(heard(live));
    // Another node gets them from this one in turn, and this one asks for nothing twice.
    const next = await startNode();
    expect(await askMember(next, here)).toMatchObject({ takenShares: 4 });
    expect(await askMember(here, member)).toMatchObject({ takenShares: 0, withoutProof: 0, completed: true, contents: 0 });
  });

  it('count for the author when another agent of its node signed the envelope', async () => {
    const [member, here] = [await startNode(), await startNode()];
    await member.take({ text: 'one', signer: SECOND });
    expect(await askMember(here, member)).toMatchObject({ takenShares: 1 });
    expect((await here.records()).filter((row) => row.predicate === 'http://www.w3.org/ns/prov#wasAttributedTo').map((row) => row.object))
      .toEqual([`did:dkg:agent:${AUTHOR.address.toLowerCase()}`]);
  });

  it.each([['none', []], ['seal', []], ['signed', ['"signed"']]])('leave of the note "%s" what still holds when the author sends the share itself', async (proof, left) => {
    const member = await startNode();
    await member.take({ text: 'one' });
    const predicate = 'http://dkg.io/ontology/authorProof';
    await member.store.insert([{ subject: `urn:dkg:share:${CG}:op-one`, predicate, object: `"${proof}"`, graph: contextGraphSharedMemoryMetaUri(CG) }]);
    await member.take({ text: 'one' });
    expect((await member.records()).filter((row) => row.predicate === predicate).map(({ object }) => object)).toEqual(left);
  });

  it('are left out without a statement, or with one over other terms, and the number of them is told', async () => {
    const [member, here] = [await startNode(), await startNode()];
    await member.take(
      { text: 'one', number: 1, stated: false }, { text: 'two', number: 2, stated: { timestampMs: NOW } }, { text: 'three', number: 3 },
      { text: 'four', number: 4, stated: { accessPolicy: 'ownerOnly' } }, { text: 'five', number: 5, stated: { publisherPeerId: 'another-peer' } },
    );
    expect(await askMember(here, member)).toMatchObject({ takenShares: 1, withoutProof: 4, completed: true, contents: 1 });
    expect(await here.shown()).toEqual(['three']);
    expect(await askMember(await startNode(), member, { deploymentId: undefined })).toMatchObject({ takenShares: 0, withoutProof: 5, contents: 0 });
    expect(await askMember(await startNode(), member, { deploymentId: `${DEPLOYMENT}4` })).toMatchObject({ takenShares: 0, withoutProof: 5, contents: 0 });
  });

  it.each<[string, (row: Quad) => Quad | undefined]>([
    ['the time', (row) => (row.predicate.endsWith('publishedAt') ? { ...row, object: row.object.replace('2026-12-19', '2026-12-18') } : row)],
    ['the version', (row) => (row.predicate.endsWith('assertionVersion') ? { ...row, object: row.object.replace('"1"', '"2"') } : row)],
    ['the content', (row) => ({ ...row, object: row.object.replace(/sha256:[0-9a-f]{64}/u, `sha256:${'ab'.repeat(32)}`) })],
    ['the access settings', (row) => (row.predicate.endsWith('accessPolicy') ? { ...row, object: '"ownerOnly"' } : row)],
    ['the publisher', (row) => (row.predicate.endsWith('publisherPeerId') ? { ...row, object: '"member-peer"' } : row)],
    ['the private root', (row) => (row.predicate.endsWith('privateMerkleRoot') ? { ...row, object: `"0x${'34'.repeat(32)}"` } : row)],
    ['the sub-graph', (row) => ({ ...row, graph: contextGraphSharedMemoryMetaUri(CG, 'reports') })],
  ])('are left out when the member changed %s in the record', async (_what, change) => {
    const [member, here] = [await startNode(), await startNode()];
    await member.take({ text: 'one', terms: { privateMerkleRoot: `0x${ROOT}`, privateTripleCount: 1 } });
    const records = (rows: Quad[]) => rows.flatMap((row) => change(row) ?? []);
    expect(await askMember(here, member, {}, { records })).toMatchObject({ takenShares: 0, withoutProof: 1, contents: 0 });
    expect(await here.records()).toEqual([]);
  });

  it('are left out when the record gives another digest than the statement\'s row, and has no such content', async () => {
    const [member, here] = [await startNode(), await startNode()];
    await member.take({ text: 'one' });
    const records = (rows: Quad[]) => rows.map((row) => (row.predicate.endsWith('publicQuadsDigest') ? { ...row, object: `"sha256:${'ab'.repeat(32)}"` } : row));
    expect(await askMember(here, member, {}, { records })).toMatchObject({ takenShares: 0, completed: false, contents: 1, error: expect.stringMatching(/did not give the content/) });
    expect(await here.records()).toEqual([]);
  });

  it('are left out when their author is not on this node\'s list, or their time here is over', async () => {
    const [member, here] = [await startNode(), await startNode()];
    await member.take({ text: 'one', number: 1 }, { text: 'two', number: 2, author: SECOND }, { text: 'three', number: 3, at: NOW - 31 * DAY });
    expect(await askMember(here, member, { members: async () => [OWNER.address, AUTHOR.address.toLowerCase()] }))
      .toMatchObject({ takenShares: 1, withoutProof: 0, completed: true, contents: 1 });
    expect(await here.shown()).toEqual(['one']);
    expect(await askMember(here, member, { members: async () => [] })).toMatchObject({ takenShares: 0, withoutProof: 0, contents: 0 });
    expect(await askMember(here, member, { ttlMs: 0 })).toMatchObject({ takenShares: 2 });
  });

  it('give way to a later share, to a later version and to what is published here', async () => {
    const [member, here] = [await startNode(), await startNode()];
    await member.take({ text: 'one', number: 1 }, { text: 'two', number: 2 }, { text: 'three', number: 3 }, { text: 'four', number: 4 }, { text: 'five', number: 5, version: '2' });
    await here.take({ text: 'later', number: 1, at: NOW }, { text: 'newer', number: 2, version: '2', at: NOW }, { text: 'earlier', number: 3, at: NOW - 2 * DAY });
    const published = ({ number, version }: { number: number; version: number }) => [
      { subject: ualOf({ number }), predicate: 'http://dkg.io/ontology/status', object: '"confirmed"', graph: contextGraphMetaUri(CG) },
      { subject: ualOf({ number }), predicate: 'http://dkg.io/ontology/assertionVersion', object: `"${version}"^^<http://www.w3.org/2001/XMLSchema#integer>`, graph: contextGraphMetaUri(CG) },
    ];
    await here.store.insert([...published({ number: 4, version: 1 }), ...published({ number: 5, version: 1 })]);
    expect(await askMember(here, member)).toMatchObject({ takenShares: 2, withoutProof: 0, completed: true, contents: 3 });
    expect(await here.shown()).toEqual(['five', 'later', 'newer', 'three']);
  });

  it('of the graph\'s own scope are left out where a catalog brings that', async () => {
    const [member, here] = [await startNode(), await startNode()];
    await member.take({ text: 'one', number: 1 }, { text: 'two', number: 2, subGraphName: 'reports' });
    expect(await askMember(here, member, { includeRootScope: false })).toMatchObject({ takenShares: 1, contents: 1 });
    expect(await here.shown()).toEqual(['two']);
  });
});

describe('a peer that gives something else', () => {
  it('is asked for no more after a few contents that don\'t fit', async () => {
    const [member, here] = [await startNode(), await startNode()];
    await member.take(...Array.from({ length: MAX_FAILED_CONTENTS + 3 }, (_, index): Share => ({ text: `text-${index}`, number: index + 1 })));
    for (const content of [
      (rows: Quad[]) => rows.map((row) => ({ ...row, object: '"other"' })), () => [], (rows: Quad[]) => [...rows, { ...rows[0]!, object: '"more"' }],
    ]) {
      expect(await askMember(here, member, {}, { content })).toMatchObject({
        takenShares: 0, completed: false, contents: MAX_FAILED_CONTENTS, error: expect.stringMatching(/did not give the content|more rows than asked for/),
      });
    }
    expect(await here.records()).toEqual([]);
  });

  it('with a text that this node\'s store refuses is left out, and the others of the call arrive', async () => {
    const [member, here] = [await startNode(), await startNode()];
    const half = (row: Quad) => ({ ...row, object: String.raw`"party \uD83C"` });
    const digest = (text: string) => workspacePublicQuadsDigest(quadsOf({ text }));
    const stated = { publicDigest: workspacePublicQuadsDigest(quadsOf({ text: 'half' }).map(half)) };
    await member.take({ text: 'one', number: 1 }, { text: 'half', number: 2, stated }, { text: 'three', number: 3 });
    const records = (rows: Quad[]) => rows.map((row) => ({ ...row, object: row.object.replace(digest('half'), stated.publicDigest) }));
    await member.snapshots.putSnapshot({ digest: stated.publicDigest, quads: quadsOf({ text: 'half' }).map(half) });
    // As the embedded store does by itself; Blazegraph would take it.
    const write = here.store.replaceGraph!.bind(here.store);
    here.store.replaceGraph = async (graph, quads, ...rest) => {
      if (quads.some(({ object }) => object.includes('uD83C'))) throw new Error('half a pair is not a character');
      return write(graph, quads, ...rest);
    };
    // It is tried once more at the end of a call, and again in the next one, which therefore isn't complete either.
    for (const taken of [2, 0]) {
      expect(await askMember(here, member, {}, { records })).toMatchObject({ takenShares: taken, withoutProof: 0, completed: false, contents: taken + 2 });
      expect(await here.shown()).toEqual(['one', 'three']);
    }
  });

  it('costs no signature check for records that no statement can fit, and takes nothing from them', async () => {
    const [member, here] = [await startNode(), await startNode()];
    await member.take({ text: 'one' });
    const other = (await member.records()).map((row) => ({ ...row, subject: row.subject.replace('op-one', 'op-other') }));
    for (const records of [
      () => other, () => [], (rows: Quad[]) => rows.filter((row) => !row.predicate.endsWith('kaUal')),
      (rows: Quad[]) => rows.map((row) => ({ ...row, graph: `${row.graph}/more` })),
      (rows: Quad[]) => rows.map((row) => (row.predicate.endsWith('publicQuadsCount') ? { ...row, object: '"-1"' } : row)),
    ]) {
      expect(await askMember(here, member, {}, { records })).toMatchObject({ takenShares: 0, withoutProof: 0, contents: 0 });
    }
  });

  it('gets this node\'s own answer on whether more is to come when the time runs out', async () => {
    const [member, here] = [await startNode(), await startNode()];
    await member.take({ text: 'one' });
    const over = { admit: () => composeSyncWorkAdmission({ deadline: 0 }) };
    expect(await askMember(here, member, over)).toMatchObject({ takenShares: 0, completed: false, contents: 0 });
    expect(await askMember(here, member, {}, { completed: false })).toMatchObject({ takenShares: 0, completed: false });
  });

  it('never holds this node up for long, however many statements don\'t hold', async () => {
    const [member, here] = [await startNode(), await startNode()];
    await member.take({ text: 'one' });
    const rows = await member.records();
    /** Records whose statements hold for another share, and then the one that they are copies of. */
    const after = (copies: number) => [...Array.from({ length: copies }, (_, index) => rows.map((row) => ({
      ...row, subject: row.subject.replace('/1#', `/${index + 2}#`).replace('op-one', `op-${index}`),
      object: row.object.replace('op-one', `op-${index}`).replace(/\/1$/, `/${index + 2}`),
    }))).flat(), ...rows];
    const [delays, last] = [[] as number[], { at: performance.now() }];
    const timer = setInterval(() => { delays.push(performance.now() - last.at); last.at = performance.now(); }, 1);
    try {
      expect(await askMember(here, member, {}, { records: () => after(MAX_FAILED_STATEMENTS + 100) }))
        .toMatchObject({ takenShares: 0, withoutProof: MAX_FAILED_STATEMENTS + 101, contents: 0 });
    } finally {
      clearInterval(timer);
    }
    // Far above the 25 ms of a slice, for a busy machine; in one stretch the checks take over a second.
    expect(delays.length).toBeGreaterThan(5);
    expect(Math.max(...delays)).toBeLessThan(500);
    expect(await askMember(here, member, {}, { records: () => after(20) })).toMatchObject({ takenShares: 1, withoutProof: 20 });
  });
});
