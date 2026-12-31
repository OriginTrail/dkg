// SPDX-License-Identifier: Apache-2.0

/**
 * A share with letters and an emoji on its way from member to member. Blazegraph answers a CONSTRUCT in ASCII, the other
 * stores with the letters, so the record of one share can have the digest of either text. Its author's statement holds with both.
 * Stores also write numbers, times and a few other values in a spelling of their own: the author signs what its store gives,
 * and a member passes on the rows that it received, not those that its own store gives back.
 */
import { createHash } from 'node:crypto';
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { TypedEventBus, contextGraphSharedMemoryMetaUri, createOperationContext, generateEd25519Keypair } from '@origintrail-official/dkg-core';
import { DKGPublisher, SHARE_STATEMENT_PREDICATE, SharedMemoryHandler, compactShareStatement, readStatedDigest, shareStatementText, statedPublicDigest } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad, type QueryOptions, type QueryResult, type TripleStore } from '@origintrail-official/dkg-storage';
import { finalizeRootlessAssertionForTest } from '../../publisher/test/_helpers/rootless-lifecycle.js';
import { signedWorkspaceShare } from '../../publisher/test/_helpers/rootless-workspace.js';
import { takeMemberProvenShares } from '../src/sync/requester/member-proven-shares.js';
import { composeSyncWorkAdmission } from '../src/sync/work-admission.js';
import { openLaneStore } from './_helpers/lane-store.js';
import { MemoryWorkspaceSnapshotStore } from './_helpers/memory-workspace-snapshot-store.js';
import { recoverySession } from './_helpers/private-recovery.js';

const AUTHOR = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const CG = `${ethers.computeAddress(`0x${'11'.repeat(32)}`).toLowerCase()}/letters`;
const META = contextGraphSharedMemoryMetaUri(CG);
const DEPLOYMENT = 'evm:31337/0x00000000000000000000000000000000000000c3';
const DKG = 'http://dkg.io/ontology/';
const PEER = '12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6';
const CONTENT = ['"café"', '"Žuti čaj"@hr', '"party \u{1F389}"', String.raw`"caf\\u00E9 \"\n"`, '"plain"']
  .map((object, index) => ({ subject: 'urn:report:1', predicate: `urn:says:${index}`, object, graph: '' }));

const XSD = 'http://www.w3.org/2001/XMLSchema#';
/** Values that a store may give back in another spelling than the one they were written in. */
const SPELLINGS: [string, string][] = [
  ['a plain text with its datatype', `"Eins"^^<${XSD}string>`], ['a language tag in capitals', '"colour"@en-GB'], ['letters with a tag in capitals', '"Žuti"@HR'],
  ['an integer with a leading zero', `"01"^^<${XSD}integer>`], ['a signed int', `"+7"^^<${XSD}int>`], ['a decimal with a last zero', `"1.50"^^<${XSD}decimal>`],
  ['a double with an exponent', `"1.0E3"^^<${XSD}double>`], ['a float with a last zero', `"2.50"^^<${XSD}float>`], ['a boolean as a digit', `"1"^^<${XSD}boolean>`],
  ['a time without fractions', `"2026-01-01T00:00:00Z"^^<${XSD}dateTime>`], ['a time whose fraction ends in zeros', `"2026-01-01T00:00:35.800Z"^^<${XSD}dateTime>`],
  ['a time with an offset', `"2026-01-01T02:00:00+02:00"^^<${XSD}dateTime>`], ['a date', `"2026-01-01"^^<${XSD}date>`],
];
/** How Blazegraph spells some of the values that Oxigraph holds. */
const IN_BLAZEGRAPH = new Map([
  ['"Eins"', `"Eins"^^<${XSD}string>`], [`"1000"^^<${XSD}double>`, `"1000.0"^^<${XSD}double>`],
  [`"2026-01-01T00:00:00Z"^^<${XSD}dateTime>`, `"2026-01-01T00:00:00.000Z"^^<${XSD}dateTime>`],
]);

/** Gives the rows of a CONSTRUCT in the text that Blazegraph gives, and like it takes an emoji as two escapes. */
class AsciiStore extends OxigraphStore {
  private readonly paired = (quads: Quad[]) => quads.map((quad) => ({
    ...quad, object: quad.object.replace(/\\u(D[89AB]..)\\u(D[C-F]..)/g, (_pair, ...halves) => String.fromCharCode(...halves.slice(0, 2).map((half) => parseInt(half, 16)))),
  }));
  override insert(quads: Quad[], ...rest: any[]) { return super.insert(this.paired(quads), ...rest); }
  override replaceGraph(graph: string, quads: Quad[], ...rest: any[]) { return super.replaceGraph(graph, this.paired(quads), ...rest); }
  override async query(sparql: string, options?: QueryOptions): Promise<QueryResult> {
    const result = await super.query(sparql, options);
    if (result.type !== 'quads') return result;
    const inAscii = (text: string) => text.replace(/[^\x20-\x7e]/g, (part) => `\\u${part.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
    return { ...result, quads: result.quads.map((quad) => (quad.object.startsWith('"') ? { ...quad, object: inAscii(IN_BLAZEGRAPH.get(quad.object) ?? quad.object) } : quad)) };
  }
}

type Kind = 'ASCII' | 'letters';
const opened: (() => Promise<unknown>)[] = [];
afterEach(async () => { await Promise.all(opened.splice(0).map((close) => close())); });

async function openStore(kind: Kind): Promise<TripleStore> {
  // In the Blazegraph lane the one kind is Blazegraph itself.
  if (kind === 'ASCII' && process.env['BLAZEGRAPH_TEST_URL']) {
    const { store, close } = await openLaneStore();
    opened.push(close);
    return store;
  }
  const store = kind === 'ASCII' ? new AsciiStore() : new OxigraphStore();
  opened.push(() => store.close());
  return store;
}

async function startNode(kind: Kind) {
  const [store, snapshots] = [await openStore(kind), new MemoryWorkspaceSnapshotStore()];
  const handler = new SharedMemoryHandler(store, new TypedEventBus(), {
    publicSnapshotStore: snapshots, deploymentId: () => DEPLOYMENT, publicAccessPolicyOracle: async () => true, localAgentAddresses: () => [AUTHOR.address],
    contextGraphMetaOracle: async () => ({ allowedAgents: [AUTHOR.address] }) as never,
  });
  return {
    store, snapshots, handler,
    async records(): Promise<Quad[]> {
      const rows = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${META}> { ?s ?p ?o } }`);
      return rows.type === 'bindings' ? rows.bindings.map(({ s, p, o }) => ({ subject: s!, predicate: p!, object: o!, graph: META })) : [];
    },
    /** The shared rows as the store gives them to a node that signs or serves them. */
    async given(): Promise<Quad[]> {
      const rows = await store.query('CONSTRUCT { ?s ?p ?o } WHERE { GRAPH ?g { ?s ?p ?o } FILTER(CONTAINS(STR(?g), "/_shared_memory/")) }');
      return rows.type === 'quads' ? rows.quads.map((quad) => ({ ...quad, graph: '' })) : [];
    },
    async shown(): Promise<string[]> {
      const rows = await store.query('SELECT ?o WHERE { GRAPH ?g { <urn:report:1> ?p ?o } FILTER(CONTAINS(STR(?g), "/_shared_memory/")) }');
      return rows.type === 'bindings' ? rows.bindings.map(({ o }) => o!).sort() : [];
    },
  };
}
type Node = Awaited<ReturnType<typeof startNode>>;
const digestOf = (rows: Quad[]) => rows.find(({ predicate }) => predicate === `${DKG}publicQuadsDigest`)!.object;

/** The author's node, which made the share, and the message that it sent. */
async function startAuthor(kind: Kind, content = CONTENT) {
  const node = await startNode(kind);
  const publisher = new DKGPublisher({
    store: node.store, chain: new MockChainAdapter(), eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair(), publicSnapshotStore: node.snapshots,
  });
  await publisher.assertionCreate(CG, 'report', AUTHOR.address);
  await publisher.assertionWrite(CG, 'report', AUTHOR.address, content);
  await finalizeRootlessAssertionForTest({ publisher, store: node.store, contextGraphId: CG, name: 'report', agentAddress: AUTHOR.address });
  const { gossipMessage } = await publisher.assertionPromote(CG, 'report', AUTHOR.address, {
    publisherPeerId: PEER, signShareStatement: async (terms) => compactShareStatement(await AUTHOR.signMessage(shareStatementText(DEPLOYMENT, terms))),
  });
  return { node, share: await signedWorkspaceShare(gossipMessage!, AUTHOR) };
}

async function takeFrom(here: Node, member: Pick<Node, 'records' | 'snapshots'>) {
  let contents = 0;
  const result = await takeMemberProvenShares({
    ctx: createOperationContext('sync'), remotePeerId: 'member-peer', contextGraphId: CG, deploymentId: DEPLOYMENT, members: async () => [AUTHOR.address], ttlMs: 0,
    includeRootScope: true, createDeadline: () => Date.now() + 60_000, admit: (deadline) => composeSyncWorkAdmission({ deadline }), deleteCheckpoint: () => {}, store: here.store,
    fetchSyncPages: async (...[, , , , phase, , , options]) => {
      if (phase !== 'meta') contents += 1;
      const quads = phase === 'meta' ? await member.records() : await member.snapshots.getSnapshot(options!.snapshotRef!) ?? [];
      return { quads, bytesReceived: 0, resumedFromOffset: 0, nextOffset: quads.length, checkpointKey: phase, completed: true, timedOut: false } as never;
    },
    apply: (terms, statement, quads) => here.handler.applyStatedShare(terms, statement, quads, 'member-peer'),
  });
  return { ...result, contents };
}

/** One round of `to` as a catch-up of shared memory, or as the recovery of a private graph, from a peer with these records. */
async function syncFrom(lane: 'public' | 'private', to: Node, from: Pick<Node, 'records' | 'snapshots'>) {
  const meta = await from.records();
  const fetchSyncPages = async (...[, , , , phase, , , options]: any[]) => {
    const quads = phase === 'meta' ? meta : phase === 'snapshot' ? await from.snapshots.getSnapshot(options.snapshotRef) ?? [] : [];
    return { quads, bytesReceived: 0, timedOut: false, resumedFromOffset: 0, nextOffset: quads.length, checkpointKey: phase, completed: true } as never;
  };
  const session = recoverySession(to.store as OxigraphStore, [], undefined, { fetchSyncPages, publicSnapshotStore: to.snapshots } as never);
  const target = { ctx: createOperationContext('sync'), remotePeerId: 'owner-peer', contextGraphId: CG, includeRootScope: true };
  if (lane === 'private') await session.recoverPrivateTarget(target as never);
  else await session.syncPublicTarget({ ...target, remainingContextGraphs: 1, mode: { kind: 'ordinary' } } as never);
}
const ONE = { takenShares: 1, insertedTriples: CONTENT.length, withoutProof: 0, completed: true, contents: 1 };

describe.each<[Kind, Kind]>([['ASCII', 'letters'], ['letters', 'ASCII'], ['ASCII', 'ASCII']])('a share with letters whose author has a store with %s', (kind, other) => {
  it(`goes on from a member with ${other}, as its author's own`, async () => {
    const author = await startAuthor(kind);
    const [member, here, next] = [await startNode(other), await startNode(kind), await startNode(other)];
    expect(await member.handler.handle(author.share, PEER)).toMatchObject({ applied: true });
    const held = await member.shown();
    expect(held).toHaveLength(CONTENT.length);
    for (const [to, from] of [[here, member], [next, here]] as const) {
      expect(await takeFrom(to, from)).toMatchObject(ONE);
      expect(await to.shown()).toEqual(held);
      const records = await to.records();
      expect(records.filter(({ predicate }) => /wasAttributedTo|claimedAuthor|authorProof/.test(predicate)).map(({ object }) => object))
        .toEqual([`did:dkg:agent:${AUTHOR.address.toLowerCase()}`]);
      // The time as a moment: Blazegraph gives 35.8Z for 35.800Z.
      const valueOf = ({ predicate, object }: Quad) => (predicate === `${DKG}publishedAt` ? Date.parse(object.split('"')[1]!) : object);
      const rows = (quads: Quad[]) => quads.map((quad) => `${quad.subject} ${quad.predicate} ${valueOf(quad)}`).sort();
      expect(rows(records).join()).not.toContain('NaN');
      expect(rows(records)).toEqual(rows(await member.records()));
      // Nothing is fetched or written again.
      const writes = (['insert', 'delete', 'update', 'replaceGraph', 'dropGraph'] as const).filter((name) => to.store[name]).map((name) => vi.spyOn(to.store, name as 'insert'));
      expect(await takeFrom(to, from)).toMatchObject({ takenShares: 0, withoutProof: 0, completed: true, contents: 0 });
      for (const write of writes) expect(write).not.toHaveBeenCalled();
    }
  });

  it('goes on from a node whose record has the digest of the author\'s text', async () => {
    const author = await startAuthor(kind);
    const authorsDigest = digestOf(await author.node.records());
    // Which text the author's store has, asked of the store itself: a test run may put another one in the place of either kind.
    const text = (await author.node.given()).some(({ object }) => object === '"café"') ? 'letters' : 'ASCII';
    // As a sync leaves it: the author's record as it is, and the record of the live share with the author's digest.
    expect(await takeFrom(await startNode(other), author.node)).toMatchObject(ONE);
    const member = await startNode(other);
    expect(await member.handler.handle(author.share, PEER)).toMatchObject({ applied: true });
    const records = async () => (await member.records()).map((row) => (row.predicate === `${DKG}publicQuadsDigest` ? { ...row, object: authorsDigest } : row));
    expect(digestOf(await member.records()) === authorsDigest).toBe(text === 'letters');
    expect(await takeFrom(await startNode(other), { records, snapshots: author.node.snapshots })).toMatchObject(ONE);
  });

  it.each(SPELLINGS)('goes on with %s', async (_what, object) => {
    const content = [object, '"beside"'].map((value, index) => ({ subject: 'urn:report:1', predicate: `urn:says:${index}`, object: value, graph: '' }));
    const author = await startAuthor(kind, content);
    // The author signs the spelling of its own store, and that one goes from node to node.
    const stated = statedPublicDigest(await author.node.given());
    const [member, here, next] = [await startNode(other), await startNode(kind), await startNode(other)];
    expect(await member.handler.handle(author.share, PEER)).toMatchObject({ applied: true });
    const taken = { ...ONE, insertedTriples: content.length };
    for (const [to, from] of [[here, member], [next, here], [await startNode(other), author.node]] as const) {
      expect(await takeFrom(to, from)).toMatchObject(taken);
      expect(readStatedDigest((await to.records()).find(({ predicate }) => predicate === SHARE_STATEMENT_PREDICATE)!.object)).toBe(stated);
    }
    expect(await next.shown()).toEqual(await member.shown());
    expect(await next.shown()).toHaveLength(content.length);
  });
});

describe('a share in plain text', () => {
  const PLAIN = ['urn:says:0', 'urn:says:1'].map((predicate) => ({ subject: 'urn:report:1', predicate, object: '"plain"', graph: '' }));
  const TAKEN = { ...ONE, insertedTriples: PLAIN.length };
  const isStatement = ({ predicate }: Quad) => predicate === SHARE_STATEMENT_PREDICATE;

  it('goes on from a node whose record has the digest of another order, and from one that names no stated digest', async () => {
    const [author, member] = [await startAuthor('letters', PLAIN), await startNode('letters')];
    expect(await member.handler.handle(author.share, PEER)).toMatchObject({ applied: true });
    // The digest up to 10.2.8, by the order of that node's own system language.
    const digest = `sha256:${createHash('sha256').update(`[${PLAIN.map(({ subject, predicate, object }) => JSON.stringify([subject, predicate, object, ''])).reverse().join()}]`).digest('hex')}`;
    const snapshots = new MemoryWorkspaceSnapshotStore();
    await snapshots.putSnapshot({ digest, quads: PLAIN });
    const records = async () => (await member.records()).map((row) => (row.predicate === `${DKG}publicQuadsDigest` ? { ...row, object: `"${digest}"` } : row));
    expect(digestOf(await records())).not.toBe(digestOf(await member.records()));
    expect(await takeFrom(await startNode('letters'), { records, snapshots })).toMatchObject(TAKEN);
    const unnamed = async () => (await member.records()).map((row) => (isStatement(row) ? { ...row, object: row.object.replace(/ .*$/u, '"') } : row));
    expect(await takeFrom(await startNode('letters'), { records: unnamed, snapshots: member.snapshots })).toMatchObject(TAKEN);
  });

  it.each(['public', 'private'] as const)('keeps its author\'s statement in a %s sync with a node that has none', async (lane) => {
    const [author, member] = [await startAuthor('letters', PLAIN), await startNode('letters')];
    expect(await member.handler.handle(author.share, PEER)).toMatchObject({ applied: true });
    const stated = (await member.records()).filter(isStatement);
    expect(stated).toHaveLength(1);
    const owner = { records: async () => (await author.node.records()).filter((row) => !isStatement(row)), snapshots: author.node.snapshots };
    for (let round = 0; round < 2; round += 1) {
      await syncFrom(lane, member, owner);
      expect((await member.records()).filter(isStatement)).toEqual(stated);
    }
    expect(await takeFrom(await startNode('letters'), member)).toMatchObject(TAKEN);
    // One that a peer has takes the place of the held one, so that a record doesn't collect them.
    const theirs = `"${'A'.repeat(86)}"`;
    if (lane === 'private') {
      const records = async () => (await author.node.records()).map((row) => (isStatement(row) ? { ...row, object: theirs } : row));
      await syncFrom(lane, member, { records, snapshots: author.node.snapshots });
      expect((await member.records()).filter(isStatement).map(({ object }) => object)).toEqual([theirs]);
    }
  });
});
