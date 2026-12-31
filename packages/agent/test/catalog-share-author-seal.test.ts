/**
 * A member shares an asset into the root of a catalog-owned graph and the graph's curator
 * publishes it. The catalog receiver writes the member's seal into the graph's catalog metadata,
 * not into `_meta`, so these tests put it only there: the publish has to find it, check it against
 * the content on the curator's node, and leave the same records as after any other share.
 */
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  AUTHOR_SCHEME_VERSION_V1, GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, TypedEventBus,
  assertionLifecycleUri, buildAssertionSealQuads, buildAuthorAttestationTypedData,
  canonicalGraphScopedAuthorSealFromAssertionSealV1, contextGraphAssertionUri, contextGraphMetaUri,
  createGraphKnowledgeAssetScope, generateEd25519Keypair, knowledgeAssetLayerGraphUri,
  contextGraphSharedMemoryMetaUri, createOperationContext,
  projectCanonicalGraphScopedAuthorSealRowsV1, type AssertionSeal,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import {
  DKGPublisher, SWM_SHARE_COMPLETE_PRED, VM_CURRENT_ASSERTION_PRED, computeFlatKCRootV10,
  generateSubGraphRegistration, workspaceKnowledgeAssetHeadSubject,
} from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyPublishedNamedKaVmLifecycle } from '../src/named-ka-vm-lifecycle.js';
import { createRetireConfirmedGraphScopedSwmTwinIfOrphaned } from '../src/sync/requester/finalized-swm-twin-reconciliation.js';
import { createPromotionAgentForTest } from './_helpers/promotion-agent.js';

const CURATOR = new ethers.Wallet(`0x${'41'.repeat(32)}`);
const MEMBER = new ethers.Wallet(`0x${'42'.repeat(32)}`);
const OTHER = new ethers.Wallet(`0x${'43'.repeat(32)}`);
const CG = `${CURATOR.address}/reports`;
const NAME = 'report-1';
const content = (title: string): Quad => ({ subject: 'urn:report', predicate: 'http://schema.org/name', object: `"${title}"`, graph: '' });

/** What a share of `author` leaves on a receiver: its content, and its seal in the catalog's place or in `_meta`. */
interface Share { author?: ethers.Wallet; signer?: ethers.Wallet; title?: string; version?: number; subGraphName?: string; place?: 'catalog' | 'meta' }

describe('the seal of a catalog share, when the curator publishes the asset', () => {
  let store: OxigraphStore;
  let chain: MockChainAdapter;
  let agent: any;
  let mint: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    store = new OxigraphStore();
    chain = new MockChainAdapter('mock:31337', CURATOR.address);
    chain.minimumRequiredSignatures = 0;
    mint = vi.spyOn(chain, 'createKnowledgeAssets') as never;
    const publisher = new DKGPublisher({ store, chain, eventBus: new TypedEventBus(),
      keypair: await generateEd25519Keypair(), publisherPrivateKey: CURATOR.privateKey, publisherNodeIdentityId: 1n });
    ({ agent } = await createPromotionAgentForTest(store, { agentAddress: CURATOR.address, peerId: 'peer', chain }));
    Object.assign(agent, {
      publisher, writeLocks: new Map(), localAgents: new Map([[CURATOR.address, {}]]),
      isCuratorOf: vi.fn(async () => true),
      retireLegacySwmAfterVerifiedVmTwin: async () => {}, observeRfc64ConfirmedVmV1: vi.fn(async () => {}),
      publishedNamedKaVmLifecycleWriter: (input: Parameters<typeof applyPublishedNamedKaVmLifecycle>[1]) =>
        applyPublishedNamedKaVmLifecycle(store, input),
      publishFromSharedMemory: (cg: string, selection: 'all', { publisherOverride: _publisher, ...options }: any) =>
        publisher.publishFromSharedMemory(cg, selection, { ...options, onChainContextGraphId: '42', publisherPeerId: 'peer',
          v10ACKProvider: async () => [{ peerId: 'core', signatureR: new Uint8Array(32), signatureVS: new Uint8Array(32), nodeIdentityId: 1n }] }),
    });
  });

  const scopeOf = (author: ethers.Wallet, version = 1) =>
    createGraphKnowledgeAssetScope(`did:dkg:mock:31337/${author.address}/7`, version);
  const sharedGraph = (author: ethers.Wallet, subGraphName?: string) =>
    knowledgeAssetLayerGraphUri(CG, MemoryLayer.SharedWorkingMemory, scopeOf(author), subGraphName);

  async function receive({ author = MEMBER, signer = author, title = 'First', version = 1, subGraphName, place = 'catalog' }: Share = {}) {
    const scope = scopeOf(author, version);
    const quad = content(title);
    const merkleRoot = computeFlatKCRootV10([quad], []);
    const reservedKaId = (BigInt(author.address) << 96n) | 7n;
    const deployment = { chainId: await chain.getEvmChainId(), kav10Address: await chain.getKnowledgeAssetsLifecycleAddress() };
    const typed = buildAuthorAttestationTypedData({ ...deployment, merkleRoot, authorAddress: author.address,
      reservedKaId, schemeVersion: AUTHOR_SCHEME_VERSION_V1 });
    const signature = ethers.Signature.from(await signer.signTypedData(typed.domain, typed.types, typed.message));
    const seal: AssertionSeal = {
      ...deployment, merkleRoot, authorAddress: author.address, reservedKaId,
      authorAttestationR: ethers.getBytes(signature.r), authorAttestationVS: ethers.getBytes(signature.yParityAndS),
      authorSchemeVersion: AUTHOR_SCHEME_VERSION_V1, finalizedAtIso: '2026-01-01T00:00:00.000Z',
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: scope.ual, assertionVersion: scope.assertionVersion,
      publicTripleCount: 1, privateTripleCount: 0,
    };
    const rows = place === 'meta'
      ? buildAssertionSealQuads({ ...seal, metaGraph: contextGraphMetaUri(CG),
        assertionUri: contextGraphAssertionUri(CG, author.address, NAME, subGraphName) } as never)
      : projectCanonicalGraphScopedAuthorSealRowsV1(canonicalGraphScopedAuthorSealFromAssertionSealV1(seal), {
        contextGraphId: CG, subGraphName: subGraphName ?? null,
        authorAddress: author.address.toLowerCase(), assertionCoordinate: NAME,
      } as never);
    // A receiver replaces both the content and the seal.
    await store.dropGraph(sharedGraph(author, subGraphName));
    await store.deleteByPattern({ graph: rows[0]!.graph, subject: rows[0]!.subject });
    await store.insert([{ ...quad, graph: sharedGraph(author, subGraphName) }, ...rows as Quad[]]);
    return { seal, scope, sealGraph: rows[0]!.graph };
  }
  const publish = (options: object = { selectedAuthorAgentAddress: MEMBER.address }) =>
    agent.publishFromFinalizedAssertion(CG, NAME, { callerAgentAddress: CURATOR.address, ...options });
  const sharedTitles = async () => {
    const found = await store.query(`SELECT ?o WHERE { GRAPH <${sharedGraph(MEMBER)}> { ?s ?p ?o } }`);
    return found.type === 'bindings' ? found.bindings.map((row) => row['o']) : [];
  };
  const metaRows = async (subject: string) => {
    const found = await store.query(`SELECT ?p ?o WHERE { GRAPH <${contextGraphMetaUri(CG)}> { <${subject}> ?p ?o } }`);
    return new Map(found.type === 'bindings' ? found.bindings.map((row) => [row['p']!, row['o']!]) : []);
  };
  const memberSeal = () => metaRows(contextGraphAssertionUri(CG, MEMBER.address, NAME));
  const memberLifecycle = () => metaRows(assertionLifecycleUri(CG, MEMBER.address, NAME));

  it.each([
    ['named by the curator', { selectedAuthorAgentAddress: MEMBER.address.toLowerCase() }],
    ['as the only author of that name', {}],
  ])('mints the member\'s asset, %s, and leaves the records of any other share', async (_, options) => {
    const { seal, scope } = await receive();
    const result = await publish(options);

    expect(result).toMatchObject({ status: 'confirmed', ual: scope.ual, seal: { authorAddress: MEMBER.address },
      assertionUri: contextGraphAssertionUri(CG, MEMBER.address, NAME), onChainResult: { batchId: seal.reservedKaId } });
    expect(mint).toHaveBeenCalledOnce();
    // The content has moved to verifiable memory, and the consumed share cannot be published again.
    expect(await store.countQuads(sharedGraph(MEMBER))).toBe(0);
    expect(await store.countQuads(knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, scope))).toBe(1);
    const lifecycle = await memberLifecycle();
    expect(lifecycle.get(VM_CURRENT_ASSERTION_PRED)).toBe(`"${ethers.hexlify(seal.merkleRoot).slice(2)}"`);
    expect(lifecycle.has(SWM_SHARE_COMPLETE_PRED)).toBe(false);
    // The catalog hears of the confirmed asset under its author's seal.
    expect(agent.observeRfc64ConfirmedVmV1).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 'confirmed', assertionCoordinate: NAME, seal: expect.objectContaining({ authorAddress: MEMBER.address }) }));
    await expect(publish(options)).rejects.toMatchObject({ code: 'PUBLISH_NOT_FULL_SHARE' });
    expect(mint).toHaveBeenCalledOnce();
  });

  it('refuses a seal that its author did not sign', async () => {
    await receive({ signer: OTHER });
    await expect(publish()).rejects.toMatchObject({ code: 'PUBLISH_NOT_FULL_SHARE', message: expect.stringContaining('the signature recovers') });
    expect(await memberSeal()).toEqual(new Map());
    expect(mint).not.toHaveBeenCalled();
  });

  it.each([
    ['another content', [{ ...content('Changed') }], 'does not commit to the content'],
    ['more content', [content('First'), content('Added')], 'does not hold the public triples'],
    ['no content', [], 'is not in shared memory'],
  ])('refuses a seal when this node holds %s', async (_, held, reason) => {
    await receive();
    await store.dropGraph(sharedGraph(MEMBER));
    if (held.length > 0) await store.insert(held.map((quad) => ({ ...quad, graph: sharedGraph(MEMBER) })));
    await expect(publish()).rejects.toMatchObject({ code: 'PUBLISH_NOT_FULL_SHARE', message: expect.stringContaining(reason) });
    expect(await memberSeal()).toEqual(new Map());
    expect(mint).not.toHaveBeenCalled();
  });

  it.each(['catalog', 'meta'] as const)('asks which author is meant when another one\'s seal is in the %s place', async (place) => {
    await receive();
    await receive({ author: OTHER, title: 'Other', place });
    await expect(publish({})).rejects.toMatchObject({ code: 'AMBIGUOUS_ASSERTION_AUTHOR',
      candidates: expect.arrayContaining([MEMBER.address, OTHER.address]) });
    await expect(publish({ selectedAuthorAgentAddress: `0x${'99'.repeat(20)}` })).rejects.toMatchObject({
      code: 'ASSERTION_AUTHOR_NOT_RESIDENT', candidates: expect.arrayContaining([MEMBER.address, OTHER.address]) });
    expect((await publish()).seal.authorAddress).toBe(MEMBER.address);
  });

  it('goes through the seals of the graph only when no author is named', async () => {
    await receive();
    const query = vi.spyOn(store, 'query');
    const scans = () => query.mock.calls.filter(([, options]) => options?.source === 'agent.assertionAuthor.catalogScan').length;
    expect(await agent.resolveAssertionAuthor(CG, NAME, { callerAgentAddress: CURATOR.address })).toBe(MEMBER.address);
    expect(scans()).toBe(1);
    const lowerCase = MEMBER.address.toLowerCase();
    expect(await agent.resolveAssertionAuthor(CG, NAME, { callerAgentAddress: CURATOR.address, selectedAuthorAgentAddress: lowerCase }))
      .toBe(MEMBER.address);
    expect(await agent.resolveAssertionAuthor(CG, NAME, { callerAgentAddress: lowerCase })).toBe(MEMBER.address);
    expect(scans()).toBe(1);
  });

  it('prefers the caller\'s own asset, and never takes an author of this node from the catalog', async () => {
    await receive();
    await receive({ author: CURATOR, title: 'Own', place: 'meta' });
    expect(await agent.resolveAssertionAuthor(CG, NAME, { callerAgentAddress: CURATOR.address })).toBe(CURATOR.address);
    await store.dropGraph(contextGraphMetaUri(CG));
    await receive({ author: CURATOR, title: 'Own' });
    expect(await agent.resolveAssertionAuthor(CG, NAME, { callerAgentAddress: CURATOR.address })).toBe(MEMBER.address);
    await expect(publish({ selectedAuthorAgentAddress: CURATOR.address })).rejects.toMatchObject({
      code: 'ASSERTION_AUTHOR_NOT_RESIDENT', candidates: [MEMBER.address] });
  });

  it('leaves the seal where it is on a node that is not the curator\'s', async () => {
    await receive();
    agent.isCuratorOf.mockResolvedValue(false);
    await expect(publish()).rejects.toMatchObject({ code: 'ASSERTION_AUTHOR_NOT_RESIDENT', candidates: [] });
    expect(await memberSeal()).toEqual(new Map());
  });

  it('takes the newer version when the member shares again before the publish', async () => {
    await receive();
    // The first attempt ends before the mint and leaves the seal of version 1 behind.
    mint.mockRejectedValueOnce(new Error('chain unavailable') as never);
    await publish().catch(() => undefined);
    expect((await memberSeal()).get('http://dkg.io/ontology/assertionVersion')).toContain('"1"');
    const { seal } = await receive({ title: 'Second', version: 2 });
    const result = await publish();
    expect(result.seal).toMatchObject({ authorAddress: MEMBER.address });
    expect(ethers.hexlify(result.seal.merkleRoot)).toBe(ethers.hexlify(seal.merkleRoot));
  });

  it('leaves the newer version the member shares while the first one waits for the chain', async () => {
    const first = await receive();
    let second!: Awaited<ReturnType<typeof receive>>;
    mint.mockImplementationOnce((async (params: Parameters<MockChainAdapter['createKnowledgeAssets']>[0]) => {
      second = await receive({ title: 'Second', version: 2 });
      return MockChainAdapter.prototype.createKnowledgeAssets.call(chain, params);
    }) as never);

    const published = await publish();
    expect(published.status).toBe('confirmed');
    expect(ethers.hexlify(published.seal.merkleRoot)).toBe(ethers.hexlify(first.seal.merkleRoot));
    expect(await store.countQuads(knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, first.scope))).toBe(1);
    expect(await sharedTitles()).toEqual(['"Second"']);

    // An update carries the author's signature, so this node has the member's key here.
    agent.getCustodialAgentPrivateKey = (address: string) =>
      address.toLowerCase() === MEMBER.address.toLowerCase() ? MEMBER.privateKey : undefined;
    const { reservedKaId, merkleRoot } = second.seal;
    agent.update = vi.fn(async () => ({
      kaId: reservedKaId, ual: second.scope.ual, merkleRoot, kaManifest: [], status: 'confirmed',
      onChainResult: { txHash: '0xupdate', blockNumber: 10, blockTimestamp: 0, batchId: reservedKaId,
        startKAId: reservedKaId, endKAId: reservedKaId, publisherAddress: CURATOR.address },
    }));
    const updated = await publish();
    expect(updated.status).toBe('confirmed');
    expect(ethers.hexlify(updated.seal.merkleRoot)).toBe(ethers.hexlify(merkleRoot));
    expect(agent.update).toHaveBeenCalledExactlyOnceWith(reservedKaId, CG, [content('Second')], [],
      expect.objectContaining({ kaUal: second.scope.ual, assertionVersion: '2' }));
    expect(mint).toHaveBeenCalledOnce();
    // Now the second version is the published one, and its shared copy goes.
    expect(await sharedTitles()).toEqual([]);
  });

  it.each([
    ['keeps a newer share', 2, 'Second', 1n, 0],
    ['removes the published version', 2, 'Second', 2n, 1],
    ['removes the published version that was fetched over a newer share', 2, 'First', 1n, 1],
  ])('the clean-up of a copy without a shared-memory head %s', async (_, version, held, confirmed, retired) => {
    const { scope } = await receive({ title: 'Second', version });
    await store.dropGraph(sharedGraph(MEMBER));
    await store.insert([{ ...content(held), graph: sharedGraph(MEMBER) }]);
    // The newer share says less than the published copy, so only its seal tells that it is a newer one.
    const published = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, scope);
    await store.insert(['First', 'Second'].map((title) => ({ ...content(title), graph: published })));
    const query = vi.spyOn(store, 'query');
    const retire = vi.fn(async () => {});
    await createRetireConfirmedGraphScopedSwmTwinIfOrphaned({ store, writeLocks: new Map(), retire })({
      contextGraphId: CG, ual: scope.ual, agentAddress: scope.agentAddress, kaNumber: 7n, assertionVersion: confirmed,
    }, createOperationContext('system'));
    expect(retire).toHaveBeenCalledTimes(retired);
    const reads = query.mock.calls.map(([, options]) => options).filter((options) => options?.source?.includes('newerCatalogShare'));
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) expect(read).toMatchObject({ priority: 'background' });
  });

  it('the clean-up of a copy with a torn shared-memory head keeps a newer share too, and removes the head', async () => {
    const { scope } = await receive({ title: 'Second', version: 2 });
    const metaGraph = contextGraphSharedMemoryMetaUri(CG);
    const head = workspaceKnowledgeAssetHeadSubject(scope.ual);
    // A head of the first version that names no share operation, so nobody can resolve it.
    await store.insert([
      { subject: head, predicate: 'http://dkg.io/ontology/kaUal', object: scope.ual, graph: metaGraph },
      { subject: head, predicate: 'http://dkg.io/ontology/assertionVersion', object: '"1"^^<http://www.w3.org/2001/XMLSchema#integer>', graph: metaGraph },
    ]);
    const retire = vi.fn(async () => {});
    const onTornHeadRemoved = vi.fn();
    await createRetireConfirmedGraphScopedSwmTwinIfOrphaned({ store, writeLocks: new Map(), retire, onTornHeadRemoved })({
      contextGraphId: CG, ual: scope.ual, agentAddress: scope.agentAddress, kaNumber: 7n, assertionVersion: 1n,
    }, createOperationContext('system'));
    expect(onTornHeadRemoved).toHaveBeenCalledOnce();
    expect(retire).not.toHaveBeenCalled();
    expect(await sharedTitles()).toEqual(['"Second"']);
  });

  it.each([
    ['is still there', false],
    ['is gone', true],
  ])('publishes on a retry with the author in lower case when the catalog\'s seal %s', async (_, dropped) => {
    const { sealGraph } = await receive();
    const lowerCase = () => agent.publishFromFinalizedAssertion(CG, NAME, { agentAddress: MEMBER.address.toLowerCase() });
    mint.mockRejectedValueOnce(new Error('chain unavailable') as never);
    await lowerCase().catch(() => undefined);
    // The first attempt got as far as the chain and left the seal behind.
    expect(mint).toHaveBeenCalledOnce();
    expect((await memberSeal()).size).toBeGreaterThan(0);
    if (dropped) await store.dropGraph(sealGraph);

    expect(await lowerCase()).toMatchObject({
      status: 'confirmed', assertionUri: contextGraphAssertionUri(CG, MEMBER.address, NAME) });
    expect(mint).toHaveBeenCalledTimes(2);
  });

  it('says that an update needs the author\'s signature, as for any other share', async () => {
    await receive();
    await publish();
    await receive({ title: 'Second', version: 2 });
    agent.getCustodialAgentPrivateKey = () => undefined;
    await expect(publish()).rejects.toMatchObject({ code: 'PUBLISH_AUTHOR_NOT_CUSTODIAL' });
    expect(mint).toHaveBeenCalledOnce();
  });

  it('finds the seal of a sub-graph share only in that sub-graph', async () => {
    await store.insert(generateSubGraphRegistration({
      contextGraphId: CG, subGraphName: 'wing', createdBy: CURATOR.address, timestamp: new Date(0) }));
    await receive({ subGraphName: 'wing' });
    await expect(publish()).rejects.toMatchObject({ code: 'ASSERTION_AUTHOR_NOT_RESIDENT' });
    expect(await publish({ subGraphName: 'wing', selectedAuthorAgentAddress: MEMBER.address })).toMatchObject({
      status: 'confirmed', assertionUri: contextGraphAssertionUri(CG, MEMBER.address, NAME, 'wing') });
  });

  it('tells the caller of the queued lane to use the direct one', async () => {
    await receive();
    await expect(agent.resolveFinalizedAssertionVmPublishIntent(CG, NAME, {
      callerAgentAddress: CURATOR.address, selectedAuthorAgentAddress: MEMBER.address,
    })).rejects.toMatchObject({ code: 'ASYNC_PUBLISH_FOREIGN_AUTHOR' });
  });
});
