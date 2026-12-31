// SPDX-License-Identifier: Apache-2.0

/**
 * A share is recorded under an author that its envelope or its seal proves.
 * In a graph without a roster, a share into a named sub-graph needs that proof;
 * into the root scope it is taken without one, and its author stays a claim.
 */
import { ethers } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import {
  AUTHOR_SCHEME_VERSION_V1,
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  TypedEventBus,
  buildAuthorAttestationTypedData,
  contextGraphMetaUri,
  decodeWorkspacePublishRequest,
  encodeWorkspacePublishRequest,
  type AssertionSeal,
} from '@origintrail-official/dkg-core';
import { GraphManager, OxigraphStore } from '@origintrail-official/dkg-storage';
import { computeFlatKCRootV10, resolveKnowledgeAssetWorkspaceHead } from '../src/index.js';
import {
  CONTRACT_AUTHOR_SEALS_PER_MINUTE,
  CONTRACT_AUTHOR_SEALS_PER_SENDER,
  contractAuthorSealOracle,
  type ContractAuthorSealAnswer,
} from '../src/share-author-proof.js';
import { sharedMemoryAuthorSealFields } from '../src/shared-memory-author-seal.js';
import { storageAckLedgerEntryQuads } from '../src/storage-ack-ledger.js';
import { SharedMemoryHandler } from '../src/workspace-handler.js';
import { workspaceOperationSubject } from '../src/workspace-metadata-subjects.js';
import { rootlessSharedMemoryGraphFromWire, signedWorkspaceShare } from './_helpers/rootless-workspace.js';

const CG = 'open-graph';
const SUB = 'reports';
const PEER = '12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6';
const OTHER_PEER = '12D3KooWOtherPeerDeliversTheSameShare';
const AUTHOR = new ethers.Wallet(`0x${'11'.repeat(32)}`);
const OTHER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const KAV10 = ethers.getAddress(`0x${'12'.repeat(20)}`);
const REFUSED = { applied: false, reason: 'agent envelope verification failed' };
const PROV_AUTHOR = 'http://www.w3.org/ns/prov#wasAttributedTo';
const CLAIMED_AUTHOR = 'http://dkg.io/ontology/claimedAuthor';
const did = (address: string) => `did:dkg:agent:${address.toLowerCase()}`;

interface ShareOptions { subGraphName?: string; sealedBy?: ethers.Wallet; sealedValue?: string; version?: number; number?: number; peer?: string; madeAt?: number }

async function sealBy(signer: ethers.Wallet, value: string, version: number, number: number): Promise<AssertionSeal> {
  const merkleRoot = computeFlatKCRootV10([{ subject: 'urn:report:1', predicate: 'http://schema.org/name', object: `"${value}"`, graph: '' }], []);
  const reservedKaId = (BigInt(AUTHOR.address) << 96n) | BigInt(number);
  const typed = buildAuthorAttestationTypedData({
    chainId: 31337n, kav10Address: KAV10, merkleRoot, authorAddress: AUTHOR.address, reservedKaId,
    schemeVersion: AUTHOR_SCHEME_VERSION_V1,
  });
  const signature = ethers.Signature.from(await signer.signTypedData(typed.domain, typed.types, typed.message));
  return {
    merkleRoot, authorAddress: AUTHOR.address,
    authorAttestationR: ethers.getBytes(signature.r), authorAttestationVS: ethers.getBytes(signature.yParityAndS),
    authorSchemeVersion: AUTHOR_SCHEME_VERSION_V1, chainId: 31337n, kav10Address: KAV10, reservedKaId,
    finalizedAtIso: '2026-10-16T00:00:00.000Z', contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
    kaUal: ualOf(number), assertionVersion: String(version), publicTripleCount: 1, privateTripleCount: 0, rootEntities: [],
  };
}

const ualOf = (number: number) => `did:dkg:evm:31337/${AUTHOR.address.toLowerCase()}/${number}`;

/** A share of the author's asset with one triple, whose text is `value`. */
async function shareOf(value: string, { subGraphName = SUB, sealedBy, sealedValue = value, version = 1, number = 7, peer = PEER, madeAt = Date.now() }: ShareOptions = {}) {
  return encodeWorkspacePublishRequest({
    contextGraphId: CG,
    nquads: new TextEncoder().encode(`<urn:report:1> <http://schema.org/name> "${value}" <did:dkg:context-graph:${CG}> .`),
    manifest: [],
    publisherPeerId: peer,
    shareOperationId: `op-${number}-${value}`,
    timestampMs: madeAt,
    ...(subGraphName ? { subGraphName } : {}),
    agentAddress: AUTHOR.address.toLowerCase(),
    kaNumber: String(number),
    contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
    kaUal: ualOf(number),
    assertionVersion: String(version),
    publicTripleCount: 1,
    privateTripleCount: 0,
    ...(sealedBy ? sharedMemoryAuthorSealFields('report-1', await sealBy(sealedBy, sealedValue, version, number)) : {}),
  });
}

function receiver(contractAuthorSeal?: () => Promise<ContractAuthorSealAnswer>, allowedAgents?: string[]) {
  const store = new OxigraphStore();
  const handler = new SharedMemoryHandler(store, new TypedEventBus(), {
    ...(contractAuthorSeal ? { contractAuthorSeal } : {}),
    ...(allowedAgents ? {
      contextGraphMetaOracle: async () => ({ allowedAgents }),
      localAgentAddresses: () => allowedAgents,
      publicAccessPolicyOracle: async () => true,
    } : {}),
  });
  return { store, handler };
}

/** The author rows of the share records in the graph's shared-memory metadata. */
async function authorsOf(store: OxigraphStore, subGraphName: string | undefined = SUB): Promise<Record<string, string[]>> {
  const graph = `did:dkg:context-graph:${CG}${subGraphName ? `/${subGraphName}` : ''}/_shared_memory_meta`;
  const read = async (predicate: string) => {
    const result = await store.query(`SELECT DISTINCT ?o WHERE { GRAPH <${graph}> { ?s <${predicate}> ?o } }`);
    return result.type === 'bindings' ? result.bindings.map((row) => String(row['o'])).sort() : [];
  };
  return { author: await read(PROV_AUTHOR), claimed: await read(CLAIMED_AUTHOR) };
}

async function storedRows(store: OxigraphStore): Promise<number> {
  const result = await store.query('SELECT (COUNT(*) AS ?n) WHERE { GRAPH ?g { ?s ?p ?o } }');
  return result.type === 'bindings' ? Number(/\d+/.exec(String(result.bindings[0]?.['n']))?.[0]) : -1;
}

describe('a share into a named sub-graph of a graph without a roster', () => {
  it('is taken from its author and recorded under the author', async () => {
    const { store, handler } = receiver();
    const share = await shareOf('one');
    expect(await handler.handle(await signedWorkspaceShare(share, AUTHOR), PEER)).toMatchObject({ applied: true });
    expect(await store.hasGraph(rootlessSharedMemoryGraphFromWire(share))).toBe(true);
    expect(await authorsOf(store)).toEqual({ author: [did(AUTHOR.address)], claimed: [] });
  });

  it('is taken when the author signed it long ago', async () => {
    const { handler } = receiver();
    const share = await signedWorkspaceShare(await shareOf('one'), AUTHOR, '2026-01-01T00:00:00.000Z');
    expect(await handler.handle(share, PEER)).toMatchObject({ applied: true });
  });

  it('is taken with the author\'s seal when another agent of the node signs the envelope', async () => {
    const { store, handler } = receiver();
    const share = await shareOf('one', { sealedBy: AUTHOR });
    expect(await handler.handle(await signedWorkspaceShare(share, OTHER), PEER)).toMatchObject({ applied: true });
    expect(await authorsOf(store)).toEqual({ author: [did(OTHER.address)], claimed: [] });
  });

  it('is taken with the author\'s seal from a node that signs no envelopes', async () => {
    const { store, handler } = receiver();
    expect(await handler.handle(await shareOf('one', { sealedBy: AUTHOR }), PEER)).toMatchObject({ applied: true });
    expect(await authorsOf(store)).toEqual({ author: [did(AUTHOR.address)], claimed: [] });
  });

  it.each<[string, () => Promise<Uint8Array>]>([
    ['without a signature', () => shareOf('one')],
    ['signed by another agent', async () => signedWorkspaceShare(await shareOf('one'), OTHER)],
    ['with a seal of another agent', () => shareOf('one', { sealedBy: OTHER })],
    ['with the author\'s seal of other content', async () => (
      signedWorkspaceShare(await shareOf('one', { sealedBy: AUTHOR, sealedValue: 'two' }), OTHER)
    )],
  ])('is refused %s, and nothing is stored', async (_how, build) => {
    const { store, handler } = receiver(async () => 'unconfirmed');
    expect(await handler.handle(await build(), PEER)).toMatchObject({ ...REFUSED, retryable: false });
    expect(await storedRows(store)).toBe(0);
  });

  it('is refused when the envelope names the author and another key signed it', async () => {
    const { store, handler } = receiver();
    const share = await signedWorkspaceShare(await shareOf('one'), new Proxy(OTHER, {
      get: (wallet, key) => (key === 'address' ? AUTHOR.address : (wallet[key as keyof ethers.Wallet] as unknown)),
    }));
    expect(await handler.handle(share, PEER)).toMatchObject({ ...REFUSED, retryable: false });
    expect(await storedRows(store)).toBe(0);
  });

  it('is refused from a peer that is not its publisher, signed by its author or not', async () => {
    const { store, handler } = receiver();
    const share = await signedWorkspaceShare(await shareOf('one'), AUTHOR);
    expect(await handler.handle(share, OTHER_PEER)).toMatchObject({ applied: false, reason: expect.stringContaining('does not match sender') });
    expect(await storedRows(store)).toBe(0);
  });

  it('leaves the author\'s share in place when an unproven next version arrives', async () => {
    const { store, handler } = receiver();
    await handler.handle(await signedWorkspaceShare(await shareOf('one'), AUTHOR), PEER);
    const before = await storedRows(store);
    expect(await handler.handle(await shareOf('two', { version: 2 }), PEER)).toMatchObject(REFUSED);
    expect(await storedRows(store)).toBe(before);
    expect(await handler.handle(await signedWorkspaceShare(await shareOf('three', { version: 2 }), AUTHOR), PEER)).toMatchObject({ applied: true });
  });
});

describe('a share of a contract-wallet author', () => {
  const fromWallet = async () => signedWorkspaceShare(await shareOf('one', { sealedBy: OTHER }), OTHER);

  it('is taken when the contract confirms the seal, and asks once', async () => {
    const ask = vi.fn(async (): Promise<ContractAuthorSealAnswer> => 'confirmed');
    const { store, handler } = receiver(ask);
    expect(await handler.handle(await fromWallet(), PEER)).toMatchObject({ applied: true });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith(AUTHOR.address, expect.stringMatching(/^0x[0-9a-f]{64}$/), expect.stringMatching(/^0x[0-9a-f]{130}$/), PEER);
    expect(await authorsOf(store)).toEqual({ author: [did(OTHER.address)], claimed: [] });
  });

  it('is taken when the contract confirms a seal whose signature belongs to no key', async () => {
    const ask = vi.fn(async (): Promise<ContractAuthorSealAnswer> => 'confirmed');
    const { handler } = receiver(ask);
    // No point of the curve has 5 as its x.
    const noKey = { signTypedData: async () => ethers.Signature.from({ r: ethers.toBeHex(5, 32), s: ethers.toBeHex(1, 32), v: 27 }).serialized };
    const share = await shareOf('one', { sealedBy: noKey as unknown as ethers.Wallet });
    expect(await handler.handle(await signedWorkspaceShare(share, OTHER), PEER)).toMatchObject({ applied: true });
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it.each<[string, ContractAuthorSealAnswer, boolean]>([
    ['for good when the contract does not confirm the seal', 'unconfirmed', false],
    ['for now when the chain gives no answer', 'no-answer', true],
  ])('is refused %s, and does not hold back the confirmed one', async (_when, answer, retryable) => {
    const ask = vi.fn(async (): Promise<ContractAuthorSealAnswer> => 'confirmed').mockResolvedValueOnce(answer);
    const { store, handler } = receiver(ask);
    expect(await handler.handle(await fromWallet(), PEER)).toMatchObject({ ...REFUSED, retryable });
    expect(await storedRows(store)).toBe(0);
    expect(await handler.handle(await fromWallet(), PEER)).toMatchObject({ applied: true });
  });

  it('asks nothing for a share without a valid envelope, or with a proven author', async () => {
    const ask = vi.fn(async (): Promise<ContractAuthorSealAnswer> => 'confirmed');
    const { handler } = receiver(ask);
    expect(await handler.handle(await shareOf('one', { sealedBy: OTHER }), PEER)).toMatchObject({ ...REFUSED, retryable: false });
    expect(await handler.handle(await signedWorkspaceShare(await shareOf('two'), AUTHOR), PEER)).toMatchObject({ applied: true });
    expect(ask).not.toHaveBeenCalled();
  });

  it('reads the chain\'s answers, and counts a failure or too many questions as none', async () => {
    const [digest, signature] = ['0x01', '0x02'];
    let minute = 0;
    const chain = { hasContractCode: vi.fn(async () => true), verifyContractSignature: vi.fn(async () => true) };
    const oracle = contractAuthorSealOracle(chain, () => minute * 60_000);
    const ask = (sender: string) => oracle(AUTHOR.address, digest, signature, sender);
    expect(await ask('peer-0')).toBe('confirmed');
    expect(chain.verifyContractSignature).toHaveBeenCalledWith(AUTHOR.address, digest, signature, { strict: true });
    chain.verifyContractSignature.mockResolvedValueOnce(false);
    expect(await ask('peer-0')).toBe('unconfirmed');
    chain.hasContractCode.mockResolvedValueOnce(false);
    expect(await ask('peer-0')).toBe('unconfirmed');
    chain.hasContractCode.mockRejectedValueOnce(new Error('no answer'));
    expect(await ask('peer-0')).toBe('no-answer');
    chain.verifyContractSignature.mockRejectedValueOnce(new Error('no answer'));
    expect(await ask('peer-0')).toBe('no-answer');

    for (let i = 5; i < CONTRACT_AUTHOR_SEALS_PER_SENDER; i += 1) expect(await ask('peer-0')).toBe('confirmed');
    expect(await ask('peer-0')).toBe('no-answer');
    for (let i = CONTRACT_AUTHOR_SEALS_PER_SENDER; i < CONTRACT_AUTHOR_SEALS_PER_MINUTE; i += 1) {
      expect(await ask(`peer-${Math.floor(i / CONTRACT_AUTHOR_SEALS_PER_SENDER)}`)).toBe('confirmed');
    }
    chain.hasContractCode.mockClear();
    expect(await ask('peer-new')).toBe('no-answer');
    expect(chain.hasContractCode).not.toHaveBeenCalled();
    minute += 1;
    expect(await ask('peer-0')).toBe('confirmed');
    expect(await contractAuthorSealOracle({})(AUTHOR.address, digest, signature, 'peer-0')).toBe('no-answer');
  });
});

describe('a share into the root scope of a graph without a roster', () => {
  it('is recorded under its author when the author signed it', async () => {
    const { store, handler } = receiver();
    expect(await handler.handle(await signedWorkspaceShare(await shareOf('one', { subGraphName: '' }), AUTHOR), PEER)).toMatchObject({ applied: true });
    expect(await authorsOf(store, '')).toEqual({ author: [did(AUTHOR.address)], claimed: [] });
  });

  it('is taken without a signature, with its author as a claim', async () => {
    const { store, handler } = receiver();
    expect(await handler.handle(await shareOf('one', { subGraphName: '' }), PEER)).toMatchObject({ applied: true });
    expect(await authorsOf(store, '')).toEqual({ author: [], claimed: [did(AUTHOR.address)] });
  });

  it('is recorded under the agent that signed it, when the asset is another author\'s', async () => {
    const { store, handler } = receiver();
    expect(await handler.handle(await signedWorkspaceShare(await shareOf('one', { subGraphName: '' }), OTHER), PEER)).toMatchObject({ applied: true });
    expect(await authorsOf(store, '')).toEqual({ author: [did(OTHER.address)], claimed: [] });
  });
});

describe('the next share of an asset that another peer shared before', () => {
  const root = { subGraphName: '' };
  const ROOT_META = `did:dkg:context-graph:${CG}/_shared_memory_meta`;
  const MISMATCH = { applied: false, reason: expect.stringContaining('KA_PUBLISHER_MISMATCH') };
  const CONFLICT = { applied: false, retryable: false, reason: expect.stringContaining('CONFLICTING_KA_ASSERTION_VERSION') };
  const signed = async (value: string, options: ShareOptions, signer = AUTHOR) => signedWorkspaceShare(await shareOf(value, { ...root, ...options }), signer);

  it.each<[string, () => Promise<Uint8Array>]>([
    ['unsigned', () => shareOf('one', { ...root, peer: OTHER_PEER })],
    ['signed by another agent', () => signed('one', { peer: OTHER_PEER }, OTHER)],
    ['signed by the author on another node', () => signed('one', { peer: OTHER_PEER })],
    ['with a copy of the author\'s seal', () => signed('one', { sealedBy: AUTHOR, subGraphName: SUB, peer: OTHER_PEER }, OTHER)],
  ])('is taken from its author when the earlier one came %s', async (_how, earlier) => {
    const { handler } = receiver();
    const first = await earlier();
    expect(await handler.handle(first, OTHER_PEER)).toMatchObject({ applied: true });
    const subGraphName = _how.startsWith('with') ? SUB : '';
    expect(await handler.handle(await signed('two', { version: 2, subGraphName }), PEER)).toMatchObject({ applied: true });
  });

  it.each<[string, () => Promise<Uint8Array>]>([
    ['unsigned', () => shareOf('two', { ...root, version: 2 })],
    ['signed by another agent', () => signed('two', { version: 2 }, OTHER)],
    ['with the author\'s seal and no signature', () => shareOf('two', { ...root, version: 2, sealedBy: AUTHOR })],
  ])('is refused from a third peer %s', async (_how, build) => {
    const { handler } = receiver();
    expect(await handler.handle(await signed('one', { peer: OTHER_PEER }), OTHER_PEER)).toMatchObject({ applied: true });
    expect(await handler.handle(await build(), PEER)).toMatchObject(MISMATCH);
  });

  it('takes the place of one with a claimed author in the same version, when its author signed it', async () => {
    const { store, handler } = receiver();
    await handler.handle(await shareOf('one', { ...root, peer: OTHER_PEER }), OTHER_PEER);
    const share = await shareOf('mine', root);
    expect(await handler.handle(await signedWorkspaceShare(share, AUTHOR), PEER)).toMatchObject({ applied: true });
    const text = await store.query(`SELECT ?o WHERE { GRAPH <${rootlessSharedMemoryGraphFromWire(share)}> { ?s ?p ?o } }`);
    expect(text.type === 'bindings' && text.bindings.map((row) => row['o'])).toEqual(['"mine"']);
    expect((await authorsOf(store, '')).author).toEqual([did(AUTHOR.address)]);
    expect(await handler.handle(await signed('two', { version: 2 }), PEER)).toMatchObject({ applied: true });
  });

  const recorded = (store: OxigraphStore, share: Uint8Array, subGraphName = '') => resolveKnowledgeAssetWorkspaceHead({
    store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal: decodeWorkspacePublishRequest(share).kaUal!,
    ...(subGraphName ? { subGraphName } : {}),
  });

  it.each<[string, string, () => Promise<Uint8Array>]>([
    ['unsigned', '', () => shareOf('one', { ...root, peer: OTHER_PEER })],
    ['signed by another agent', '', () => signed('one', { peer: OTHER_PEER }, OTHER)],
    ['with a copy of the author\'s seal', SUB, () => shareOf('one', { sealedBy: AUTHOR, peer: OTHER_PEER })],
  ])('gives the publisher\'s place to the author when the same content came first %s', async (_how, subGraphName, earlier) => {
    const { store, handler } = receiver();
    const first = await earlier();
    const mine = await signed('one', { subGraphName });
    await handler.handle(first, OTHER_PEER);
    const control = async () => {
      const rows = await store.query(`SELECT ?o WHERE { GRAPH ?g { ?s <http://dkg.io/ontology/publisherPeerId> ?o } FILTER(!STRENDS(STR(?g), "_shared_memory_meta")) }`);
      return rows.type === 'bindings' ? rows.bindings.map((row) => row['o']) : [];
    };
    expect(await control()).toEqual([`"${OTHER_PEER}"`]);
    expect(await handler.handle(mine, PEER)).toMatchObject({ applied: true });
    expect((await recorded(store, await shareOf('one'), subGraphName))?.publisherPeerId).toBe(PEER);
    expect(await control()).toEqual([`"${PEER}"`]);
    expect(await handler.handle(first, OTHER_PEER)).toMatchObject(CONFLICT);
  });

  it('stays with the first of two nodes of one author that share the same content, however often both send it', async () => {
    const { store, handler } = receiver();
    const share = await shareOf('one', root);
    const [here, there] = [await signedWorkspaceShare(share, AUTHOR), await signedWorkspaceShare(encodeWorkspacePublishRequest({
      ...decodeWorkspacePublishRequest(share), publisherPeerId: OTHER_PEER, shareOperationId: 'op-there',
    }), AUTHOR)];
    expect(await handler.handle(here, PEER)).toMatchObject({ applied: true });
    for (let round = 0; round < 3; round += 1) {
      expect(await handler.handle(there, OTHER_PEER)).toMatchObject(CONFLICT);
      expect(await handler.handle(here, PEER)).toMatchObject({ applied: true });
      expect((await recorded(store, share))?.publisherPeerId).toBe(PEER);
    }
    // The other node goes on with the next version all the same.
    expect(await handler.handle(await signed('two', { version: 2, peer: OTHER_PEER }), OTHER_PEER)).toMatchObject({ applied: true });
  });

  it('leaves one of the same version in place when that one is signed and not older, or when nobody proves the new one', async () => {
    const { handler } = receiver();
    const madeAt = Date.now() - 5_000;
    await handler.handle(await signed('one', { peer: OTHER_PEER, madeAt }), OTHER_PEER);
    expect(await handler.handle(await shareOf('two', root), PEER)).toMatchObject(CONFLICT);
    expect(await handler.handle(await signed('two', { madeAt: madeAt - 1 }), PEER)).toMatchObject(CONFLICT);
    expect(await handler.handle(await signed('two', { madeAt }), PEER)).toMatchObject(CONFLICT);
    expect(await handler.handle(await signed('two', { madeAt: madeAt + 1 }), PEER)).toMatchObject({ applied: true });
    const claimed = receiver();
    await claimed.handler.handle(await shareOf('one', { ...root, peer: OTHER_PEER }), OTHER_PEER);
    expect(await claimed.handler.handle(await signed('two', {}, OTHER), PEER)).toMatchObject(CONFLICT);
  });

  it('leaves a copy of the same version in place that is owed for a StorageACK, or published', async () => {
    const owed = receiver();
    await owed.handler.handle(await shareOf('one', { ...root, peer: OTHER_PEER }), OTHER_PEER);
    await owed.store.insert(storageAckLedgerEntryQuads({
      operationSubject: workspaceOperationSubject(CG, 'op-7-one'), namespace: CG, metaGraph: ROOT_META, contextGraphId: '1',
      kaUal: ualOf(7), assertionVersion: 1, operation: 'publish', signedAt: new Date(),
    }));
    expect(await owed.handler.handle(await signed('mine', {}), PEER))
      .toMatchObject({ applied: false, retryable: true, reason: expect.stringContaining('OWED_STORAGE_ACK_COPY') });

    const published = receiver();
    await published.handler.handle(await shareOf('one', { ...root, peer: OTHER_PEER }), OTHER_PEER);
    await published.store.insert([
      { subject: ualOf(7), predicate: 'http://dkg.io/ontology/status', object: '"confirmed"', graph: contextGraphMetaUri(CG) },
      { subject: ualOf(7), predicate: 'http://dkg.io/ontology/assertionVersion', object: '"1"^^<http://www.w3.org/2001/XMLSchema#integer>', graph: contextGraphMetaUri(CG) },
    ]);
    expect(await published.handler.handle(await signed('mine', {}), PEER)).toMatchObject(CONFLICT);
  });
});

describe('a share in a graph with a roster', () => {
  it('is recorded under the member that signed it, whose asset it is or not', async () => {
    const { store, handler } = receiver(undefined, [OTHER.address]);
    expect(await handler.handle(await signedWorkspaceShare(await shareOf('one'), OTHER), PEER)).toMatchObject({ applied: true });
    expect(await authorsOf(store)).toEqual({ author: [did(OTHER.address)], claimed: [] });
    expect(await handler.handle(await signedWorkspaceShare(await shareOf('two', { number: 8 }), AUTHOR), PEER)).toMatchObject(REFUSED);
  });
});
