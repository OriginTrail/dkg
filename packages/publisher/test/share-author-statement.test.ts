// SPDX-License-Identifier: Apache-2.0

/**
 * The author's statement about a share: it holds for exactly the share it was signed for, it travels in the share
 * message and in the record of the share, and a share without one goes out and is taken as before.
 */
import { ethers } from 'ethers';
import { describe, expect, it } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  TypedEventBus, contextGraphSharedMemoryMetaUri, decodeWorkspacePublishRequest, encodeWorkspacePublishRequest, generateEd25519Keypair,
  type WorkspacePublishRequestMsg,
} from '@origintrail-official/dkg-core';
import { GraphManager, OxigraphStore } from '@origintrail-official/dkg-storage';
import {
  DKGPublisher, SHARE_STATEMENT_PREDICATE, compactShareStatement, ensureSubGraphRegistration, isShareStatementOf, readShareStatement,
  readStatedDigest, statedPublicDigest, workspacePublicQuadsDigest,
  resolveKnowledgeAssetWorkspaceHead, shareStatementAuthor, shareStatementText, type ShareStatementTerms,
} from '../src/index.js';
import { shareStatementRows } from '../src/share-author-statement.js';
import { SharedMemoryHandler } from '../src/workspace-handler.js';
import { finalizeRootlessAssertionForTest } from './_helpers/rootless-lifecycle.js';
import { signedWorkspaceShare } from './_helpers/rootless-workspace.js';

const CG = 'open-graph';
const DEPLOYMENT = 'evm:31337/0x00000000000000000000000000000000000000c3';
const PEER = '12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6';
const AUTHOR = new ethers.Wallet(`0x${'11'.repeat(32)}`);
const OTHER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const NAME = 'report-1';

const TERMS: ShareStatementTerms = {
  contextGraphId: CG,
  subGraphName: 'reports',
  kaUal: `did:dkg:evm:31337/${AUTHOR.address.toLowerCase()}/7`,
  assertionVersion: '2',
  publicDigest: `sha256:${'ab'.repeat(32)}`,
  publicTripleCount: 3,
  privateMerkleRoot: ethers.getBytes(`0x${'cd'.repeat(32)}`),
  privateTripleCount: 1,
  timestampMs: 1_800_000_000_000,
  publisherPeerId: PEER,
  shareOperationId: 'op-1',
  accessPolicy: 'allowList',
  allowedPeers: ['peer-a', 'peer-b'],
};
const sign = async (terms: ShareStatementTerms, key = AUTHOR, deployment = DEPLOYMENT) => (
  compactShareStatement(await key.signMessage(shareStatementText(deployment, terms))));

describe('the statement of a share', () => {
  it('is the author\'s signature over a text that names its kind first', async () => {
    expect(shareStatementText(DEPLOYMENT, TERMS).split('\n')[0]).toBe('dkg-share-statement/1');
    expect(shareStatementAuthor(TERMS)).toBe(AUTHOR.address.toLowerCase());
    const statement = await sign(TERMS);
    expect(statement).toHaveLength(64);
    expect(isShareStatementOf(DEPLOYMENT, TERMS, statement)).toBe(true);
    // The same share, as a record states it: the root as text, the peers in another order.
    expect(isShareStatementOf(DEPLOYMENT, {
      ...TERMS, privateMerkleRoot: `0x${'CD'.repeat(32)}`, assertionVersion: 2n, allowedPeers: ['peer-b', 'peer-a'],
    }, statement)).toBe(true);
  });

  it.each<[string, Partial<ShareStatementTerms>]>([
    ['graph', { contextGraphId: 'another-graph' }],
    ['sub-graph', { subGraphName: 'notes' }],
    ['place in the root of the graph', { subGraphName: undefined }],
    ['asset', { kaUal: `did:dkg:evm:31337/${AUTHOR.address.toLowerCase()}/8` }],
    ['author', { kaUal: `did:dkg:evm:31337/${OTHER.address.toLowerCase()}/7` }],
    ['version', { assertionVersion: '3' }],
    ['public content', { publicDigest: `sha256:${'ac'.repeat(32)}` }],
    ['number of public triples', { publicTripleCount: 4 }],
    ['private root', { privateMerkleRoot: ethers.getBytes(`0x${'ce'.repeat(32)}`) }],
    ['private part', { privateMerkleRoot: undefined }],
    ['number of private triples', { privateTripleCount: 2 }],
    ['time', { timestampMs: TERMS.timestampMs + 1 }],
    ['publisher', { publisherPeerId: 'another-peer' }],
    ['operation', { shareOperationId: 'op-2' }],
    ['access policy', { accessPolicy: 'ownerOnly' }],
    ['allowed peers', { allowedPeers: ['peer-a', 'peer-b', 'peer-c'] }],
  ])('does not hold for a share with another %s', async (_what, changed) => {
    expect(isShareStatementOf(DEPLOYMENT, { ...TERMS, ...changed }, await sign(TERMS))).toBe(false);
  });

  it('does not hold on another deployment, without one, from another key, or in another form', async () => {
    const statement = await sign(TERMS);
    expect(isShareStatementOf(`${DEPLOYMENT}0`, TERMS, statement)).toBe(false);
    expect(isShareStatementOf(undefined, TERMS, statement)).toBe(false);
    expect(isShareStatementOf(DEPLOYMENT, TERMS, await sign(TERMS, OTHER))).toBe(false);
    expect(isShareStatementOf(DEPLOYMENT, TERMS, undefined)).toBe(false);
    expect(isShareStatementOf(DEPLOYMENT, TERMS, statement.slice(1))).toBe(false);
    expect(isShareStatementOf(DEPLOYMENT, TERMS, new Uint8Array(64))).toBe(false);
    expect(isShareStatementOf(DEPLOYMENT, { ...TERMS, kaUal: 'no asset' }, statement)).toBe(false);
  });

  it('is kept as one short row, and read back from it', async () => {
    const statement = await sign(TERMS);
    const [row, ...others] = shareStatementRows(CG, 'op-1', statement, 'urn:meta', []);
    expect(others).toEqual([]);
    expect(row).toMatchObject({ subject: `urn:dkg:share:${CG}:op-1`, predicate: SHARE_STATEMENT_PREDICATE, graph: 'urn:meta' });
    expect(readShareStatement(row!.object)).toEqual(statement);
    for (const none of [undefined, new Uint8Array(), new Uint8Array(63), new Uint8Array(65)]) {
      expect(shareStatementRows(CG, 'op-1', none, 'urn:meta', [])).toEqual([]);
    }
    for (const other of ['""', `"${'A'.repeat(85)}"`, `"${'A'.repeat(87)}"`, `"${'='.repeat(86)}"`, 'urn:x', `"${'A'.repeat(86)}"@en`]) {
      expect(readShareStatement(other)).toBeUndefined();
    }
  });
});

describe('the content in a statement', () => {
  const rowsOf = (...objects: string[]) => objects.map((object, index) => ({ subject: 'urn:a:é', predicate: `urn:says:${index}`, object, graph: '' }));

  it.each([
    ['a letter', '"café"', String.raw`"caf\u00E9"`], ['an emoji', '"\u{1F389}"@hr', String.raw`"\uD83C\uDF89"@hr`],
    ['a control character', String.raw`"\b"`, String.raw`"\u0008"`], ['the datatype of a plain text', '"one"', '"one"^^<http://www.w3.org/2001/XMLSchema#string>'],
  ])('has one digest for the texts of all stores, which the row names: %s', async (_what, common, other) => {
    const digest = workspacePublicQuadsDigest(rowsOf(common));
    expect([statedPublicDigest(rowsOf(common)), statedPublicDigest(rowsOf(other))]).toEqual([digest, digest]);
    const statement = await sign(TERMS);
    const [row] = shareStatementRows(CG, 'op-1', statement, 'urn:meta', rowsOf('"plain"', other));
    expect(readShareStatement(row!.object)).toEqual(statement);
    expect(readStatedDigest(row!.object)).toBe(workspacePublicQuadsDigest(rowsOf('"plain"', common)));
  });

  it('is named for plain text as well, and a row without it is read', async () => {
    const statement = await sign(TERMS);
    const [row] = shareStatementRows(CG, 'op-1', statement, 'urn:meta', rowsOf('"plain"'));
    expect(readStatedDigest(row!.object)).toBe(workspacePublicQuadsDigest(rowsOf('"plain"')));
    const without = row!.object.replace(/ .*$/u, '"');
    expect([readShareStatement(without), readStatedDigest(without)]).toEqual([statement, undefined]);
    expect(readShareStatement(without.replace(/"$/u, ' sha256:ab"'))).toBeUndefined();
  });
});

/** A store that gives a plain text back with its datatype. */
class TypedTextStore extends OxigraphStore {
  override async query(...args: Parameters<OxigraphStore['query']>) {
    const result = await super.query(...args);
    return result.type !== 'quads' ? result : {
      ...result, quads: result.quads.map((quad) => (quad.object === '"Eins"' ? { ...quad, object: `${quad.object}^^<http://www.w3.org/2001/XMLSchema#string>` } : quad)),
    };
  }
}

async function finalizedDraft(options: { subGraphName?: string; privatePart?: boolean; typedText?: boolean } = {}) {
  const store = options.typedText ? new TypedTextStore() : new OxigraphStore();
  const publisher = new DKGPublisher({
    store, chain: new MockChainAdapter(), eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair(),
  });
  const agentAddress = AUTHOR.address;
  if (options.subGraphName) {
    await ensureSubGraphRegistration(store, { contextGraphId: CG, subGraphName: options.subGraphName, createdBy: PEER, timestamp: new Date() });
  }
  await publisher.assertionCreate(CG, NAME, agentAddress, options.subGraphName);
  await publisher.assertionWrite(CG, NAME, agentAddress, [
    { subject: 'urn:report:1', predicate: 'http://schema.org/name', object: '"One"' },
    // A store gives this one back in another spelling.
    { subject: 'urn:report:1', predicate: 'http://schema.org/alternateName', object: '"Eins"^^<http://www.w3.org/2001/XMLSchema#string>' },
  ], options.subGraphName);
  if (options.privatePart) {
    await publisher.assertionWritePrivate(CG, NAME, agentAddress, [
      { subject: 'urn:report:1', predicate: 'http://schema.org/note', object: '"private"', graph: '' },
    ], options.subGraphName);
  }
  await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME, agentAddress, subGraphName: options.subGraphName });
  return { store, publisher, agentAddress };
}

/** What the record of this node's share states, as a statement is checked. */
async function recordedTerms(store: OxigraphStore, kaUal: string, subGraphName?: string) {
  const head = await resolveKnowledgeAssetWorkspaceHead({ store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal, subGraphName });
  if (head === undefined) throw new Error('the share has no record');
  const shareOperationId = head.shareOperationIds[0]!;
  const rows = await store.query(`SELECT ?statement WHERE { GRAPH <${contextGraphSharedMemoryMetaUri(CG, subGraphName)}> {
    <urn:dkg:share:${CG}:${shareOperationId}> <${SHARE_STATEMENT_PREDICATE}> ?statement } }`);
  const stated = rows.type === 'bindings' ? rows.bindings.map((row) => String(row['statement'])) : [];
  const statements = stated.map(readShareStatement);
  const terms: ShareStatementTerms = {
    contextGraphId: CG, subGraphName, kaUal, assertionVersion: head.assertionVersion,
    // The record's own digest is that of the text in this store. The author signed the one that the row names.
    publicDigest: readStatedDigest(stated[0] ?? '') ?? head.publicQuadsDigest,
    publicTripleCount: head.publicTripleCount, privateMerkleRoot: head.privateMerkleRoot, privateTripleCount: head.privateTripleCount,
    timestampMs: Number(head.operationAliases[0]!.publishedAt), publisherPeerId: head.publisherPeerId!, shareOperationId,
    accessPolicy: head.access.accessPolicy!, allowedPeers: head.access.allowedPeers,
  };
  return { statements, terms };
}

describe('a share that this node makes', () => {
  it.each([
    ['the root of the graph', {}],
    ['a sub-graph', { subGraphName: 'reports' }],
    ['the graph with a private part', { privatePart: true }],
    ['the root of the graph, from a store that names the datatype of a text,', { typedText: true }],
  ])('into %s carries the statement in its message and in its record', async (_where, options: { subGraphName?: string; privatePart?: boolean; typedText?: boolean }) => {
    const { store, publisher, agentAddress } = await finalizedDraft(options);
    const asked: ShareStatementTerms[] = [];
    const { gossipMessage } = await publisher.assertionPromote(CG, NAME, agentAddress, {
      publisherPeerId: PEER, subGraphName: options.subGraphName,
      accessPolicy: 'allowList', allowedPeers: ['peer-b', 'peer-a'],
      signShareStatement: async (terms) => { asked.push(terms); return sign(terms); },
    });
    const message = decodeWorkspacePublishRequest(gossipMessage!);
    expect(asked).toHaveLength(1);
    expect(isShareStatementOf(DEPLOYMENT, asked[0]!, message.authorStatement)).toBe(true);
    const own = await recordedTerms(store, message.kaUal!, options.subGraphName);
    expect(own.statements).toEqual([new Uint8Array(message.authorStatement!)]);
    expect(shareStatementText(DEPLOYMENT, own.terms)).toBe(shareStatementText(DEPLOYMENT, asked[0]!));
    expect(isShareStatementOf(DEPLOYMENT, own.terms, own.statements[0])).toBe(true);

    // A receiver records the same, and nothing else about it.
    const received = new OxigraphStore();
    const handler = new SharedMemoryHandler(received, new TypedEventBus());
    expect(await handler.handle(await signedWorkspaceShare(gossipMessage!, AUTHOR), PEER)).toMatchObject({ applied: true });
    const there = await recordedTerms(received, message.kaUal!, options.subGraphName);
    expect(there.statements).toEqual(own.statements);
    expect(shareStatementText(DEPLOYMENT, there.terms)).toBe(shareStatementText(DEPLOYMENT, asked[0]!));
    expect(isShareStatementOf(DEPLOYMENT, there.terms, there.statements[0])).toBe(true);
  });

  it('goes out as before when nothing signs for its author', async () => {
    const messages: WorkspacePublishRequestMsg[] = [];
    for (const signShareStatement of [undefined, async () => undefined]) {
      const { store, publisher, agentAddress } = await finalizedDraft();
      const { gossipMessage } = await publisher.assertionPromote(CG, NAME, agentAddress, { publisherPeerId: PEER, signShareStatement });
      const message = decodeWorkspacePublishRequest(gossipMessage!);
      expect((await recordedTerms(store, message.kaUal!)).statements).toEqual([]);
      const { shareOperationId: _id, operationId: _operation, timestampMs: _time, ...rest } = message;
      messages.push(rest as WorkspacePublishRequestMsg);
    }
    expect(messages[0]).toEqual(messages[1]);
    expect(messages[0]!.authorStatement?.length ?? 0).toBe(0);
  });

  it('is not signed when it stays on this node', async () => {
    const { publisher, agentAddress } = await finalizedDraft();
    let asked = 0;
    await publisher.assertionPromote(CG, NAME, agentAddress, {
      publisherPeerId: PEER, localOnly: true, signShareStatement: async () => { asked += 1; return undefined; },
    });
    expect(asked).toBe(0);
  });
});

describe('a share from a version that states nothing', () => {
  it('is taken, and recorded without a statement', async () => {
    const store = new OxigraphStore();
    const bytes = encodeWorkspacePublishRequest({
      contextGraphId: CG, nquads: new TextEncoder().encode(`<urn:report:1> <http://schema.org/name> "One" <did:dkg:context-graph:${CG}> .`),
      manifest: [], publisherPeerId: PEER, shareOperationId: 'op-1', timestampMs: TERMS.timestampMs, contentScopeVersion: 2, kaUal: TERMS.kaUal,
      assertionVersion: '1', publicTripleCount: 1, privateTripleCount: 0, accessPolicy: 'public', allowedPeers: [],
    });
    expect(await new SharedMemoryHandler(store, new TypedEventBus()).handle(await signedWorkspaceShare(bytes, AUTHOR), PEER)).toMatchObject({ applied: true });
    expect((await recordedTerms(store, TERMS.kaUal)).statements).toEqual([]);
  });
});
