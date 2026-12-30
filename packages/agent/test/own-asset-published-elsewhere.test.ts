// SPDX-License-Identifier: Apache-2.0
/**
 * Another node, such as the curator, publishes an asset that this node has shared. This node hears of it from the chain
 * or from a member, and its own record has to follow, whatever the author has done with the asset since.
 *
 * Hermetic: the real agent facade, publisher, finalization handler and synced-page step over an in-memory store. The
 * chain is a stand-in that names the published version.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MemoryLayer, TypedEventBus, assertionLifecycleUri, contextGraphAssertionUri, contextGraphLayerUri, contextGraphMetaUri,
  createGraphKnowledgeAssetScope, createOperationContext, generateEd25519Keypair, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import {
  DKGPublisher, VM_CURRENT_ASSERTION_PRED, assertionLifecycleWriteLockKey, tryWithKeyedLocks, withKeyedLocks, type PublishResult,
} from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { AgentWorkLifetime } from '../src/agent-work-lifetime.js';
import { DKGAgent } from '../src/dkg-agent.js';
import type { DurableRecoveryHost } from '../src/durable-recovery-host.js';
import { createAgentStoreComposition } from '../src/internal/agent-store-composition.js';
import { whileOwnPublishRuns } from '../src/internal/left-to-own-publish.js';
import { onePublishAtATime, runQueuedPublish, settleUnconfirmedPublishes } from '../src/late-publish-record.js';
import { keepTransaction, readRecords } from '../src/late-publish-store.js';
import { applyPublishedNamedKaVmLifecycle } from '../src/named-ka-vm-lifecycle.js';
import { createGraphScopedDurableManifestPlan } from '../src/sync/durable-integrity.js';
import { stubAgent } from './_helpers/foreign-author-resolution-fixtures.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';
import { storeKnowledgeAssetThroughSync } from './_helpers/synced-knowledge-asset.js';

const CG = 'shared-with-a-curator';
const NAME = 'weekly-report';
const DKG = 'http://dkg.io/ontology/';
const META = contextGraphMetaUri(CG);
const WALLET = new ethers.Wallet(`0x${'59'.repeat(32)}`);
const AUTHOR = WALLET.address;
const CURATOR = `0x${'22'.repeat(20)}`;
const REPORT = (text: string): Quad => ({ subject: 'urn:report', predicate: 'urn:text', object: `"${text}"`, graph: '' });
const root = (seal: Seal) => ethers.hexlify(seal.merkleRoot).slice(2);

type Seal = { assertionVersion: string; kaUal: string; reservedKaId: bigint; merkleRoot: Uint8Array };

describe('an own asset that another node publishes', () => {
  const stores: OxigraphStore[] = [];
  afterEach(async () => { await Promise.all(stores.splice(0).map(store => store.close())); });

  async function open() {
    const raw = new OxigraphStore();
    stores.push(raw);
    // As the agent composes it: held content is watched while a sync proves it.
    const { store, heldContent, publishedLifecycleWriter } = createAgentStoreComposition(raw, () => {}, { begin: () => () => {} });
    let published: Seal | undefined;
    const chain = {
      chainId: 'mock:31337', getEvmChainId: async () => 31337n, hasContractCode: async () => false,
      getKnowledgeAssetsLifecycleAddress: async () => `0x${'11'.repeat(20)}`,
      getKAContextGraphId: async () => 42n, isContextGraphActiveOnChain: async () => true, getContextGraphAccessPolicy: async () => 0,
      getMerkleRootCount: async () => BigInt(published!.assertionVersion), getLatestMerkleRoot: async () => published!.merkleRoot,
      getLatestMerkleRootAuthor: async () => AUTHOR,
      readKnowledgeAssetVersionSnapshot: async (
        knowledgeAssetId: bigint, _options?: { signal?: AbortSignal },
      ): Promise<{ knowledgeAssetId: bigint; latestRoot: string; rootCount: bigint } | null> => ({
        knowledgeAssetId, latestRoot: ethers.hexlify(published!.merkleRoot), rootCount: BigInt(published!.assertionVersion),
      }),
    };
    const agent = stubAgent(store, AUTHOR);
    const publisher = new DKGPublisher({
      store, chain: chain as never, eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair(),
    });
    const warnings: string[] = [];
    Object.assign(agent, {
      node: { peerId: agent.peerId }, chain, publisher, writeLocks: publisher.writeLocks, workspaceOwnedEntities: new Map(),
      eventBus: new TypedEventBus(), workLifetime: new AgentWorkLifetime(), kaNumberAllocator: makeTestKaNumberAllocator(),
      reconciledKaAuthors: new Set<string>(), invalidateListContextGraphsCache: () => {}, retireLegacySwmAfterVerifiedVmTwin: async () => {},
      publishedNamedKaVmLifecycleWriter: publishedLifecycleWriter, heldStoreContentFence: heldContent,
    });
    agent.log.warn = (_ctx: unknown, message: string) => { warnings.push(message); };
    const seal = async (text: string, name = NAME) => {
      await agent.assertion.write(CG, name, [REPORT(text)]);
      return await agent.assertion.finalize(CG, name, {
        authorAgentAddress: AUTHOR,
        authorSignTypedData: async (data: any) => {
          const signature = ethers.Signature.from(await WALLET.signTypedData(data.domain, data.types, data.message));
          return { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) };
        },
      }) as Seal;
    };
    const share = async (text: string, name = NAME) => {
      const sealed = await seal(text, name);
      await publisher.assertionPromote(CG, name, AUTHOR, {});
      return sealed;
    };
    const graphOf = (version: Seal, layer: MemoryLayer) =>
      knowledgeAssetLayerGraphUri(CG, layer, createGraphKnowledgeAssetScope(version.kaUal, version.assertionVersion));
    /** The look at the chain, once another node has published `version`. */
    const look = async (version: Seal, background: 'finished' | 'started' = 'finished') => {
      published = version;
      const outcome = await agent.getOrCreateFinalizationHandler().handleChainReconciledKC({
        contextGraphId: CG, onChainCgId: '42', ual: version.kaUal, merkleRoot: version.merkleRoot, publisherAddress: CURATOR,
        kaId: version.reservedKaId, batchId: version.reservedKaId, versionBlock: 500,
      }, createOperationContext('system'));
      if (background === 'finished') await agent.workLifetime.drain();
      return outcome;
    };
    const lifecycle = assertionLifecycleUri(CG, AUTHOR, NAME);
    const quads = async (graph: string, subject = '?s'): Promise<Quad[]> => {
      const result = await store.query(`CONSTRUCT { ${subject} ?p ?o } WHERE { GRAPH <${graph}> { ${subject} ?p ?o } }`);
      return result.type === 'quads' ? result.quads.map(quad => ({ ...quad, graph })) : [];
    };
    const rows = async (subject: string): Promise<string[]> =>
      (await quads(META, `<${subject}>`)).map(({ predicate, object }) => `${predicate.replace(DKG, '')} ${object}`).sort();
    const recovery = () => (DKGAgent as any).createDurableRecoveryCapabilities(agent) as DurableRecoveryHost;
    /** A sync that brings `version`, with the content `texts`, from a member. */
    const syncNew = async (version: Seal, ...texts: string[]) => {
      published = version;
      const scope = createGraphKnowledgeAssetScope(version.kaUal, version.assertionVersion);
      expect(await storeKnowledgeAssetThroughSync({ store, contextGraphId: CG, scope, triples: texts.map(REPORT) })).toEqual(version.merkleRoot);
      await recovery().reconcile({
        contextGraphId: CG, ual: version.kaUal, metadataQuads: await quads(META, `<${version.kaUal}>`),
        dataQuads: await quads(graphOf(version, MemoryLayer.VerifiableMemory)),
      } as never, createOperationContext('sync'));
      await agent.workLifetime.drain();
    };
    /** A sync for which this node already holds `version` from an earlier one. No member serves the author's record with it. */
    const syncHeld = async (version: Seal) => {
      const { descriptors } = createGraphScopedDurableManifestPlan(await quads(META, `<${version.kaUal}>`), CG)!;
      const proof = (await recovery().heldStore!.prove({ contextGraphId: CG, descriptors }))!;
      try {
        expect(proof.held.has(version.kaUal)).toBe(true);
        await proof.reconcile!(createOperationContext('sync'));
        await agent.workLifetime.drain();
        // The author's record is no content of the asset: a write to it must not end the sync.
        proof.assertCurrent();
      } finally { proof.close(); }
    };
    /** A sync takes a page of a member, and what it leaves to be done is done. */
    const syncPage = async (page: Quad[]) => {
      await agent.insertSyncedQuadsAndInvalidateListCache(page);
      await agent.workLifetime.drain();
    };
    return {
      store, agent, publisher, warnings, seal, share, look, graphOf, lifecycle, syncNew, syncHeld, syncPage,
      /** The version `number` of `asset` with the content `text`, stored here and current on the chain. No record names it yet. */
      publishElsewhere: async (asset: Seal, number: number, text: string): Promise<Seal> => {
        const scope = createGraphKnowledgeAssetScope(asset.kaUal, number);
        const merkleRoot = await storeKnowledgeAssetThroughSync({ store, contextGraphId: CG, scope, triples: [REPORT(text)] });
        published = { ...asset, assertionVersion: String(number), merkleRoot };
        return published;
      },
      /** What the chain has as the current version from now on. */
      publishedOnChain: (version: Pick<Seal, 'assertionVersion' | 'merkleRoot'>) => { published = { ...version } as Seal; },
      /** How often the chain is asked for that from now on. */
      chainReads: () => vi.spyOn(chain, 'readKnowledgeAssetVersionSnapshot'),
      create: (name = NAME) => agent.assertion.create(CG, name), reopen: (layer: 'swm' | 'vm') => agent.assertion.pullFrom(CG, NAME, layer),
      history: (name = NAME) => agent.assertion.history(CG, name, { agentAddress: AUTHOR }),
      rows, record: (name = NAME): Promise<string[]> => rows(assertionLifecycleUri(CG, AUTHOR, name)),
      content: async (graph: string): Promise<string[]> => {
        const result = await store.query(`SELECT ?o WHERE { GRAPH <${graph}> { ?s <urn:text> ?o } }`);
        return result.type === 'bindings' ? result.bindings.map(row => row['o']!) : [];
      },
      /** The record of `version` as the node that published it serves it. */
      servedBy: (version: Seal, name = NAME): Quad[] => ([
        ['state', 'published'], ['memoryLayer', 'VM'], ['vmCurrentAssertion', root(version)],
      ] as const).map(([field, value]) => (
        { graph: META, subject: assertionLifecycleUri(CG, AUTHOR, name), predicate: `${DKG}${field}`, object: `"${value}"` })),
    };
  }

  type Node = Awaited<ReturnType<typeof open>>;

  async function shared(): Promise<{ node: Node; first: Seal }> {
    const node = await open();
    await node.create();
    return { node, first: await node.share('first') };
  }

  it.each([
    ['is created anew', (node: Node) => node.create()],
    ['is discarded first', async (node: Node) => { await node.agent.assertion.discard(CG, NAME); await node.create(); }],
  ])('can be used again when its share was published before the chain told that here, and then another node updated it: it %s', async (_how, goOn) => {
    const { node, first } = await shared();
    node.chainReads().mockResolvedValueOnce(null);
    expect(await node.look(first)).toBe('promoted');
    expect(await node.history()).toMatchObject({ state: 'promoted' });
    expect(await node.content(node.graphOf(first, MemoryLayer.SharedWorkingMemory))).toEqual([]);

    const second = await node.publishElsewhere(first, 2, 'of another node');
    await node.syncPage(node.servedBy(second));
    expect(await node.history()).toMatchObject({ vmCurrentAssertion: root(second) });

    await goOn(node);
    expect(await node.history()).toMatchObject({ state: 'created', memoryLayer: 'WM', vmCurrentAssertion: root(second) });
    expect(await node.share('third')).toMatchObject({ kaUal: first.kaUal, assertionVersion: '3' });
    expect(await node.history()).toMatchObject({ state: 'promoted', memoryLayer: 'SWM', vmCurrentAssertion: root(second) });
  });

  it('counts as published as soon as the chain shows it', async () => {
    const { node, first } = await shared();

    expect(await node.look(first)).toBe('promoted');

    expect(await node.content(node.graphOf(first, MemoryLayer.SharedWorkingMemory))).toEqual([]);
    expect(await node.history()).toMatchObject({
      state: 'published', memoryLayer: 'VM', status: 'vm-confirmed', publishedUal: first.kaUal, vmCurrentAssertion: root(first),
    });
    expect((await node.record()).filter(row => /^(state|memoryLayer|swmShareComplete) /.test(row))).toEqual(['memoryLayer "VM"', 'state "published"']);
    // The same look again changes nothing.
    const record = await node.record();
    expect(await node.look(first)).toBe('already-confirmed');
    expect(await node.record()).toEqual(record);
    expect(node.warnings).toEqual([]);
  });

  it('keeps the draft that its author has opened since, and the next version follows on the published one', async () => {
    const { node, first } = await shared();
    await node.reopen('swm');

    const layer = async () => (await node.rows(contextGraphAssertionUri(CG, AUTHOR, NAME))).filter(row => row.startsWith('memoryLayer '));
    const before = await layer();
    expect(before).not.toContain('memoryLayer "VM"');

    await node.look(first);

    expect(await layer()).toEqual(before);
    expect(await node.history()).toMatchObject({ state: 'created', memoryLayer: 'WM', vmCurrentAssertion: root(first), publishedUal: first.kaUal });
    expect(await node.share('second')).toMatchObject({ kaUal: first.kaUal, assertionVersion: '2' });
    expect(await node.history()).toMatchObject({ state: 'promoted', memoryLayer: 'SWM', vmCurrentAssertion: root(first) });
  });

  it('keeps a finalized draft too, also when its content is what was published', async () => {
    const { node, first } = await shared();
    await node.reopen('swm');
    expect(root(await node.seal('first'))).toBe(root(first));
    const { state } = await node.history();

    await node.look(first);

    expect(state).not.toBe('promoted');
    expect(await node.history()).toMatchObject({ state, memoryLayer: 'WM', vmCurrentAssertion: root(first) });
  });

  it('keeps the share that its author has made since', async () => {
    const { node, first } = await shared();
    await node.reopen('swm');
    const other = await node.share('other');
    expect(other.assertionVersion).toBe('1');
    // The content that was shared first is published, and comes back with a sync.
    await storeKnowledgeAssetThroughSync({
      store: node.store, contextGraphId: CG, scope: createGraphKnowledgeAssetScope(first.kaUal, 1), triples: [REPORT('first')],
    });
    node.publishedOnChain(first);

    await node.syncPage(node.servedBy(first));

    expect(await node.history()).toMatchObject({ state: 'promoted', memoryLayer: 'SWM', vmCurrentAssertion: root(first) });
    expect(await node.content(node.graphOf(other, MemoryLayer.SharedWorkingMemory))).toContain('"other"');
    // Later syncs look at it again, because it is still shared. They neither ask the chain nor write anything.
    const reads = node.chainReads();
    const written = vi.spyOn(node.agent, 'publishedNamedKaVmLifecycleWriter');
    const looked = vi.spyOn(node.agent, 'recordPublishesElsewhere');
    await node.syncPage(node.servedBy(first));
    await node.syncHeld(first);
    expect(looked).toHaveBeenCalledTimes(2);
    expect(reads).not.toHaveBeenCalled();
    expect(written).not.toHaveBeenCalled();
    await node.reopen('swm');
    expect((await node.share('next')).assertionVersion).toBe('2');
  });

  it('follows each version, and names the one before', async () => {
    const { node, first } = await shared();
    await node.look(first);
    await node.reopen('vm');
    const second = await node.share('second');
    await node.reopen('swm');

    await node.look(second);

    expect(await node.history()).toMatchObject({ state: 'created', vmCurrentAssertion: root(second) });
    expect(await node.record()).toContain(`http://www.w3.org/ns/prov#wasRevisionOf ${node.lifecycle}#assertion-${root(first)}`);
    expect((await node.share('third')).assertionVersion).toBe('3');
  });

  it('is learned from a member too when the author has opened a draft since', async () => {
    const { node, first } = await shared();
    await node.reopen('swm');
    const hearing = vi.spyOn(node.agent, 'onVersionConfirmed').mockImplementation(() => {});
    await node.look(first);
    expect(hearing).toHaveBeenCalled();
    expect((await node.history()).vmCurrentAssertion).toBeUndefined();

    await node.syncPage(node.servedBy(first));

    expect(await node.history()).toMatchObject({ state: 'created', memoryLayer: 'WM', vmCurrentAssertion: root(first) });
    expect((await node.share('second')).assertionVersion).toBe('2');
  });

  it.each([
    ['names it as an earlier one', true, 'published'], ['has never named it', false, 'published'],
    ['names it as an earlier one, with a draft on top', true, 'created'], ['has never named it, with a draft on top', false, 'created'],
    ['has never named it, with another share on top', false, 'promoted'],
  ] as const)(
    'never goes back to an older version that is still the confirmed one here, when its record %s', async (_how, isNamed, state) => {
    const { node, first } = await shared();
    await node.syncNew(first, 'first');
    await node.reopen('vm');
    const second = await node.share('second');
    // Recorded as published, while the store still has the version before.
    await applyPublishedNamedKaVmLifecycle(node.store, {
      contextGraphId: CG, agentAddress: AUTHOR, name: NAME, publishedUal: second.kaUal, merkleRoot: root(second),
      packedKaId: second.reservedKaId, priorAssertion: isNamed ? root(first) : 'ee'.repeat(32),
    });
    node.publishedOnChain(second);
    if (state !== 'published') await node.reopen('swm');
    if (state === 'promoted') await node.share('third');
    const record = await node.record();
    const reads = node.chainReads();

    await node.syncPage(node.servedBy(first));
    await node.syncHeld(first);

    expect(await node.record()).toEqual(record);
    expect(await node.history()).toMatchObject({ state, vmCurrentAssertion: root(second) });
    // Its number tells for an asset that counts as published, or as shared.
    expect(reads).toHaveBeenCalledTimes(state === 'created' ? 2 : 0);
    expect(node.warnings).toEqual([]);
  });

  it.each([
    ['with other content', '2', '22'.repeat(32)], ['with the same content again', '3', undefined],
  ])('never goes back to the version that is still shared, once the record names a later one beside it, %s', async (_content, number, other) => {
    const { node, first } = await shared();
    const named = other ?? root(first);
    await storeKnowledgeAssetThroughSync({
      store: node.store, contextGraphId: CG, scope: createGraphKnowledgeAssetScope(first.kaUal, 1), triples: [REPORT('first')],
    });
    await node.store.dropGraph(node.graphOf(first, MemoryLayer.SharedWorkingMemory)); // Used up, as after a publish.
    const later = { assertionVersion: number, merkleRoot: ethers.getBytes(`0x${named}`) };
    await applyPublishedNamedKaVmLifecycle(node.store, {
      contextGraphId: CG, agentAddress: AUTHOR, name: NAME, publishedUal: first.kaUal, merkleRoot: ethers.hexlify(later.merkleRoot),
      packedKaId: first.reservedKaId, besideNewerContent: true,
    });
    node.publishedOnChain(later);
    const record = await node.record();

    await node.syncPage(node.servedBy(first));
    await node.syncHeld(first);

    expect(await node.record()).toEqual(record);
    expect(await node.history()).toMatchObject({ state: 'promoted', vmCurrentAssertion: named });
    // When the chain has the shared one after all, that publish is finished.
    node.publishedOnChain(first);
    await node.syncHeld(first);
    expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: root(first) });
    expect((await node.record()).filter(row => row.startsWith('swmShareComplete'))).toEqual([]);
    expect(node.warnings).toEqual([]);
  });

  it.each([
    'the version is confirmed here', 'a member serves the records',
  ])('is left alone while two assets of this node claim its id, and recorded once only one does, when %s', async (how) => {
    const { node, first } = await shared();
    await node.reopen('swm');
    await node.create('monthly-report');
    const claimAs = (author: string): Quad => ({
      graph: META, subject: assertionLifecycleUri(CG, author, 'monthly-report'), predicate: `${DKG}reservedUal`, object: `"${first.kaUal}"`,
    });
    const version = await node.publishElsewhere(first, 1, 'elsewhere');
    // A record of another author has no say in it, also when it names the version as published already.
    const foreign = claimAs(CURATOR);
    await node.store.insert([
      claimAs(AUTHOR), foreign, { ...foreign, predicate: `${DKG}state`, object: '"published"' },
      { ...foreign, predicate: VM_CURRENT_ASSERTION_PRED, object: `"${root(version)}"` },
    ]);
    const names = [NAME, 'monthly-report'];
    const records = () => Promise.all(names.map(node.record));
    const before = await records();
    expect(before.flat().filter(row => row === `reservedUal "${first.kaUal}"`)).toHaveLength(2);

    const learn = async () => {
      if (how === 'the version is confirmed here') {
        node.agent.onVersionConfirmed({ contextGraphId: CG, ual: first.kaUal, merkleRoot: ethers.hexlify(version.merkleRoot) });
        await node.agent.workLifetime.drain();
      } else {
        for (const name of names) await node.syncPage(node.servedBy(version, name));
      }
    };
    const looked = vi.spyOn(node.agent, 'recordPublishesElsewhere');
    await learn();
    expect(looked).toHaveBeenCalledTimes(how === 'the version is confirmed here' ? 0 : 2);
    expect(await records()).toEqual(before);

    await node.store.delete([claimAs(AUTHOR)]);
    const [, other] = await records();
    await learn();
    expect(await node.history()).toMatchObject({ state: 'created', vmCurrentAssertion: root(version) });
    expect(await node.record('monthly-report')).toEqual(other);
    expect(node.warnings).toEqual([]);
  });

  it('never goes back from a version of another node, whose number its own record does not have', async () => {
    const { node, first } = await shared();
    await node.syncNew(first, 'first');
    const later = { assertionVersion: '3', merkleRoot: ethers.getBytes(`0x${'33'.repeat(32)}`) };
    await applyPublishedNamedKaVmLifecycle(node.store, {
      contextGraphId: CG, agentAddress: AUTHOR, name: NAME, publishedUal: first.kaUal, merkleRoot: ethers.hexlify(later.merkleRoot),
      packedKaId: first.reservedKaId,
    });
    node.publishedOnChain(later);
    const record = await node.record();

    await node.syncPage(node.servedBy(first));
    await node.syncHeld(first);

    expect(await node.record()).toEqual(record);
    expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: '33'.repeat(32) });
  });

  it('asks the chain once for each version that it records, and again when that fails', async () => {
    const { node, first } = await shared();
    const reads = node.chainReads();
    const recorded = async (version: Seal) => {
      reads.mockClear();
      await node.syncPage(node.servedBy(version));
      return { version: (await node.history()).vmCurrentAssertion, reads: reads.mock.calls };
    };
    // The author has gone on with a draft, so nothing but the chain tells which version is the newer one.
    await node.reopen('swm');
    const one = await node.publishElsewhere(first, 1, 'elsewhere');
    const once = [[first.reservedKaId, { signal: expect.any(AbortSignal) }]];
    expect(await recorded(one)).toEqual({ version: root(one), reads: once });

    const next = await node.publishElsewhere(first, 2, 'elsewhere, again');
    reads.mockRejectedValueOnce(new Error('no endpoint answers'));
    expect(await recorded(next)).toMatchObject({ version: root(one) });
    expect(node.warnings.splice(0)).toEqual([`"${NAME}" is not recorded as published yet: no endpoint answers`]);
    reads.mockResolvedValueOnce(null);
    expect(await recorded(next)).toMatchObject({ version: root(one) });
    expect(node.warnings.splice(0)).toEqual([`"${NAME}" is not recorded as published yet: the chain did not tell which version is the current one`]);
    // An endpoint that is behind still has the version before it.
    reads.mockResolvedValueOnce({ knowledgeAssetId: first.reservedKaId, latestRoot: ethers.hexlify(one.merkleRoot), rootCount: 1n });
    expect(await recorded(next)).toMatchObject({ version: root(one) });
    expect(node.warnings.splice(0)).toEqual([`"${NAME}" is not recorded as published yet: the chain does not have version 2 with this content yet`]);
    // An endpoint that does not answer is waited for only for a limited time.
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(limit.signal);
    reads.mockImplementationOnce((_id, options) => new Promise((_, reject) => {
      options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason));
      limit.abort(new Error('no answer in time'));
    }));
    expect(await recorded(next)).toMatchObject({ version: root(one) });
    expect(timeout.mock.calls).toEqual([[10_000]]);
    timeout.mockRestore();
    expect(node.warnings).toEqual([`"${NAME}" is not recorded as published yet: no answer in time`]);

    expect(await recorded(next)).toEqual({ version: root(next), reads: once });
    expect(await recorded(next)).toEqual({ version: root(next), reads: [] });
    // An adapter that cannot tell changes nothing, and the log says so.
    const last = await node.publishElsewhere(first, 3, 'elsewhere, for the last time');
    Object.assign(node.agent.chain, { readKnowledgeAssetVersionSnapshot: undefined });
    expect(await recorded(last)).toMatchObject({ version: root(next) });
    expect(node.warnings.slice(1)).toEqual([`"${NAME}" is not recorded as published yet: the chain adapter of this node cannot tell which version is the current one`]);
  });

  describe('together with five others, while the chain does not answer', () => {
    const names = Array.from({ length: 6 }, (_, at) => `report-${at}`);
    type How = 'in one page' | 'only the first four, in one page' | 'in a page each' | 'as versions that are confirmed here' | 'in the same page again and again';
    async function sixPublished(how: How = 'in one page') {
      const node = await open();
      const versions: Seal[] = [];
      for (const name of names) {
        await node.create(name);
        const version = await node.share(name, name);
        await storeKnowledgeAssetThroughSync({
          store: node.store, contextGraphId: CG, scope: createGraphKnowledgeAssetScope(version.kaUal, 1), triples: [REPORT(name)],
        });
        await node.store.dropGraph(node.graphOf(version, MemoryLayer.SharedWorkingMemory)); // Used up, as after a publish.
        versions.push(version);
      }
      const answers = versions.map(() => Promise.withResolvers<void>());
      for (const { promise } of answers) promise.catch(() => undefined); // Not all are waited for.
      /** For all of them, or for these. The adapter goes on until then, whatever the node says. */
      const answer = (...which: number[]) => { answers.forEach(({ resolve }, at) => { if (which.length === 0 || which.includes(at)) resolve(); }); };
      const fail = (error: Error) => { for (const { reject } of answers) reject(error); };
      const reads = node.chainReads().mockImplementation(async (knowledgeAssetId) => {
        const at = versions.findIndex(({ reservedKaId }) => reservedKaId === knowledgeAssetId);
        await answers[at]!.promise;
        const { merkleRoot } = versions[at]!;
        return { knowledgeAssetId, latestRoot: ethers.hexlify(merkleRoot), rootCount: 1n };
      });
      const confirmed = versions.map(({ kaUal, merkleRoot }) => ({ contextGraphId: CG, ual: kaUal, merkleRoot: ethers.hexlify(merkleRoot) }));
      const pages = names.map((name, at) => node.servedBy(versions[at]!, name));
      // The syncs go on without the answers.
      if (how === 'as versions that are confirmed here') for (const version of confirmed) node.agent.onVersionConfirmed(version);
      else {
        const synced = { 'in one page': [pages.flat()], 'only the first four, in one page': [pages.slice(0, 4).flat()], 'in a page each': pages, 'in the same page again and again': Array.from({ length: 5 }, () => pages.flat()) };
        for (const page of synced[how]) await node.agent.insertSyncedQuadsAndInvalidateListCache(page);
      }
      await vi.waitFor(() => expect(reads.mock.calls.length).toBeGreaterThanOrEqual(4));
      await new Promise(resolve => { setTimeout(resolve, 50); }); // Time for more, which must not come.
      expect(reads).toHaveBeenCalledTimes(4);
      const states = () => Promise.all(names.map(async name => (await node.history(name)).state));
      expect(await states()).toEqual(names.map(() => 'promoted'));
      return { node, page: pages.flat(), versions, confirmed, reads, answer, fail, states };
    }

    it.each<How>([
      'in one page', 'in a page each', 'as versions that are confirmed here', 'in the same page again and again',
    ])('does not keep a sync waiting when they come %s, and only four are looked at at once', async (how) => {
      const { node, reads, answer, states } = await sixPublished(how);
      answer();
      await node.agent.workLifetime.drain();
      expect(await states()).toEqual(names.map(() => 'published'));
      expect(reads).toHaveBeenCalledTimes(6);
      expect(node.warnings).toEqual([]);
    });

    it('is looked at once more, not once per page, when pages have named it while it waited', async () => {
      const { node, reads, fail, states } = await sixPublished('in the same page again and again');
      fail(new Error('no node answers'));
      await node.agent.workLifetime.drain();
      // The four that were looked at from the first page on, and then each of the six once for all the pages after it.
      expect(reads).toHaveBeenCalledTimes(4 + 6);
      expect(node.warnings).toHaveLength(4 + 6);
      expect(await states()).toEqual(names.map(() => 'promoted'));
    });

    it('shares that limit with the timer: its asset waits for a place too, and keeps its failed transaction until then', async () => {
      const { node, versions, reads, answer, states } = await sixPublished('only the first four, in one page');
      const { kaUal, merkleRoot, assertionVersion } = versions[4]!;
      await keepTransaction(node.store, {
        txHash: `0x${'ab'.repeat(32)}`, signedAtMs: Date.now(),
        request: { contextGraphId: CG, name: names[4], kaUal, assertionVersion, sealMerkleRoot: ethers.hexlify(merkleRoot) } as never,
      });
      Object.assign(node.agent.chain, { resolvePublishTransaction: async () => ({ status: 'reverted' }) });

      await settleUnconfirmedPublishes(node.agent);
      await new Promise(resolve => { setTimeout(resolve, 50); }); // Time for a fifth read, which must not come.
      expect(reads).toHaveBeenCalledTimes(4);
      expect(await readRecords(node.store)).toHaveLength(1);

      answer(0, 4); // The first one, which makes room, and the one of the timer.
      await vi.waitFor(async () => expect(await readRecords(node.store)).toEqual([]));
      expect(await states()).toEqual(['published', 'promoted', 'promoted', 'promoted', 'published', 'promoted']);
      expect(reads).toHaveBeenCalledTimes(5);
      answer();
      await node.agent.workLifetime.drain();
    });

    it('makes room for the others when the time for its answer is over, although the adapter goes on, and takes no late answer', async () => {
      const limits: AbortController[] = [];
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
        limits.push(new AbortController());
        return limits.at(-1)!.signal;
      });
      try {
        const { node, page, reads, answer, states } = await sixPublished();
        const end = () => { for (const limit of limits.splice(0)) limit.abort(new Error('no answer in time')); };
        end();
        await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(6));
        end();
        await node.agent.workLifetime.drain();
        expect(timeout.mock.calls).toEqual(names.map(() => [10_000]));
        expect(reads.mock.calls.map(([, options]) => options?.signal?.aborted), 'the adapter is told').toEqual(names.map(() => true));
        // Four at once, so on a server they can end in any order.
        expect(node.warnings.splice(0).sort()).toEqual(names.map(name => `"${name}" is not recorded as published yet: no answer in time`));

        answer();
        await new Promise(resolve => { setTimeout(resolve, 50); }); // Time for the late answers to do something.
        expect(await states()).toEqual(names.map(() => 'promoted'));
        await node.syncPage(page);
        expect(await states()).toEqual(names.map(() => 'published'));
        expect(node.warnings).toEqual([]);
      } finally {
        timeout.mockRestore();
      }
    });

    it('does not queue behind them for a caller that waits for the result', async () => {
      const { node, confirmed, reads, answer } = await sixPublished();
      const recorded = node.agent.recordVersionConfirmed(confirmed[5]!);
      await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(5));
      answer();
      await recorded;
      expect(await node.history(names[5])).toMatchObject({ state: 'published' });
      await node.agent.workLifetime.drain();
    });

    it.each<How>(['in one page', 'as versions that are confirmed here'])('is left to the next sync if it still waits when the node stops, having come %s, whatever the chain says after that', async (how) => {
      const { node, page, reads, answer, states } = await sixPublished(how);
      node.agent.workLifetime.close();
      answer();
      await node.agent.workLifetime.drain();
      // Neither the four that wait for the chain nor the two that have not begun.
      expect(await states()).toEqual(names.map(() => 'promoted'));
      expect(reads).toHaveBeenCalledTimes(4);

      node.agent.workLifetime.open();
      await node.syncPage(page);
      expect(await states()).toEqual(names.map(() => 'published'));
      expect(node.warnings).toEqual([]);
    });
  });

  it('follows a later version that has the content of an earlier one again', async () => {
    const { node, first } = await shared();
    await node.look(first);
    await node.reopen('vm');
    await node.look(await node.share('second'));
    await storeKnowledgeAssetThroughSync({
      store: node.store, contextGraphId: CG, scope: createGraphKnowledgeAssetScope(first.kaUal, 3), triples: [REPORT('first')],
    });
    node.publishedOnChain({ assertionVersion: '3', merkleRoot: first.merkleRoot });

    await node.syncPage(node.servedBy(first));

    expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: root(first) });
    await node.reopen('vm');
    expect((await node.share('fourth')).assertionVersion).toBe('4');
  });

  it('waits for a later version that has the content of the one that is still here', async () => {
    const { node, first } = await shared();
    await node.syncNew(first, 'first');
    await node.reopen('vm');
    const second = await node.share('second');
    await applyPublishedNamedKaVmLifecycle(node.store, {
      contextGraphId: CG, agentAddress: AUTHOR, name: NAME, publishedUal: second.kaUal, merkleRoot: root(second),
      packedKaId: second.reservedKaId, priorAssertion: root(first),
    });
    await node.reopen('swm');
    const third = { ...first, assertionVersion: '3' };
    const record = await node.record();
    // The last one is what a node sees when the chain has replaced the block of the version that is here.
    const forked = `"${NAME}" is not recorded as published yet: the chain does not have version 1 with this content yet`;
    for (const [onChain, warnings] of [[third, []], [{ ...second, assertionVersion: '1' }, [forked, forked]]] as const) {
      node.publishedOnChain(onChain);
      await node.syncPage(node.servedBy(first));
      await node.syncHeld(first);
      expect(await node.record(), 'only the first version is here').toEqual(record);
      expect(node.warnings.splice(0)).toEqual(warnings);
    }

    await node.syncNew(third, 'first');
    expect(await node.history()).toMatchObject({ state: 'created', vmCurrentAssertion: root(first) });
    expect(node.warnings).toEqual([]);
  });

  it('keeps the share of an earlier version whose content is published again, and names that version', async () => {
    const { node, first } = await shared();
    await node.store.dropGraph(node.graphOf(first, MemoryLayer.SharedWorkingMemory)); // So only its number tells it apart.
    const shareRows = async () => (await node.record()).filter(row => /^(state|swmShareComplete) /.test(row));
    const rows = await shareRows();
    expect(rows).toHaveLength(2);

    const third = { ...first, assertionVersion: '3' };
    await node.syncNew(third, 'first');
    await node.syncHeld(third);

    expect(await node.history()).toMatchObject({ state: 'promoted', vmCurrentAssertion: root(first) });
    expect(await shareRows()).toEqual(rows);
    expect(node.warnings).toEqual([]);
  });

  /** The store of `node` as one without updates that fails after it has removed the published root, before the new one. */
  const failingBetweenRoots = ({ store, lifecycle }: Node): Node['store'] => new Proxy(store, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== 'function') return value;
    return key !== 'insert' ? value.bind(target) : async (quads: Quad[]) => {
      if (quads.some(({ subject, predicate }) => subject === lifecycle && predicate === `${DKG}vmCurrentAssertion`)) throw new Error('store is busy');
      return target.insert(quads);
    };
  } });

  it.each([
    ['', false], [', and its author has opened another draft since', true],
  ])('does not take a version for the first one when a store without updates failed between the old root and the new one%s', async (_since, isReopened) => {
    const { node, first } = await shared();
    await node.reopen('swm');
    const sync = (version: Seal) => node.syncPage(node.servedBy(version));
    const second = await node.publishElsewhere(first, 2, 'second');
    await sync(second);
    expect((await node.history()).vmCurrentAssertion).toBe(root(second));

    const third = await node.publishElsewhere(first, 3, 'third');
    const write = node.agent.publishedNamedKaVmLifecycleWriter;
    node.agent.publishedNamedKaVmLifecycleWriter = (input: Parameters<typeof applyPublishedNamedKaVmLifecycle>[1]) => (
      applyPublishedNamedKaVmLifecycle(failingBetweenRoots(node), input));
    await sync(third);
    expect(node.warnings.splice(0)).toEqual([`"${NAME}" is not recorded as published yet: store is busy`]);
    expect((await node.history()).vmCurrentAssertion).toBeUndefined();
    node.agent.publishedNamedKaVmLifecycleWriter = write;
    if (isReopened) {
      await node.share('more');
      await node.reopen('swm');
      expect((await node.record()).filter(row => row.startsWith('publishedUal '))).toEqual([]);
    }

    node.publishedOnChain({ assertionVersion: '4', merkleRoot: ethers.getBytes(`0x${'44'.repeat(32)}`) });
    const record = await node.record();
    await sync(third);
    await node.syncHeld(third);
    expect(await node.record(), 'the chain has gone on, and the fourth version is not here').toEqual(record);

    const fourth = await node.publishElsewhere(first, 4, 'fourth');
    await sync(fourth);
    expect((await node.history()).vmCurrentAssertion).toBe(root(fourth));
    expect((await node.share('next')).assertionVersion).toBe('5');
    expect(node.warnings).toEqual([]);
  });

  it.each([['the share of that version', false], ['a draft', true]])(
    'never goes back to the first version when a write stopped between that root and the one of a later version, with %s on top', async (_own, isReopened) => {
    const { node, first } = await shared();
    await node.syncNew(first, 'first');
    await node.reopen('vm');
    const second = await node.share('second');
    if (isReopened) await node.reopen('swm');
    await expect(applyPublishedNamedKaVmLifecycle(failingBetweenRoots(node), {
      contextGraphId: CG, agentAddress: AUTHOR, name: NAME, publishedUal: second.kaUal, merkleRoot: root(second),
      packedKaId: second.reservedKaId, priorAssertion: root(first), besideNewerContent: isReopened,
    })).rejects.toThrow('store is busy');
    expect((await node.history()).vmCurrentAssertion).toBeUndefined();
    node.publishedOnChain(second);
    const record = await node.record();

    await node.syncPage(node.servedBy(first));
    await node.syncHeld(first);
    expect(await node.record(), 'only the first version is here').toEqual(record);

    await node.syncNew(second, 'first', 'second');
    expect(await node.history()).toMatchObject({ state: isReopened ? 'created' : 'published', vmCurrentAssertion: root(second) });
    expect(node.warnings).toEqual([]);
  });

  it.each(['', ', and a write that stopped halfway left its record as published too'])(
    'follows a version of another node also when its author has given up drafts with higher numbers%s', async (half) => {
    const { node, first } = await shared();
    // Recorded as published before the version is here, so nothing but the record numbers the drafts.
    await applyPublishedNamedKaVmLifecycle(node.store, {
      contextGraphId: CG, agentAddress: AUTHOR, name: NAME, publishedUal: first.kaUal, merkleRoot: root(first), packedKaId: first.reservedKaId,
    });
    await node.reopen('swm');
    await node.share('second');
    await node.reopen('swm');
    expect((await node.share('third')).assertionVersion).toBe('3');
    const elsewhere = await storeKnowledgeAssetThroughSync({
      store: node.store, contextGraphId: CG, scope: createGraphKnowledgeAssetScope(first.kaUal, 2), triples: [REPORT('elsewhere')],
    });
    node.publishedOnChain({ assertionVersion: '2', merkleRoot: elsewhere });
    const record = await node.record();

    await node.agent.recordVersionConfirmed({ contextGraphId: CG, ual: first.kaUal });
    // A publish of the share can be queued against the version that the record names.
    expect(await node.record()).toEqual(record);

    await node.reopen('swm');
    if (half) await node.store.insert([{ graph: META, subject: node.lifecycle, predicate: `${DKG}state`, object: '"published"' }]);
    await node.agent.recordVersionConfirmed({ contextGraphId: CG, ual: first.kaUal });

    expect(await node.history()).toMatchObject({ ...(half ? {} : { state: 'created' }), vmCurrentAssertion: ethers.hexlify(elsewhere).slice(2) });
  });

  /** All ways in which a publish of this node counts as running, with the look back once it has ended. */
  const running: [string, (node: Node, version: Seal, publish: () => Promise<unknown>) => Promise<unknown>][] = [
    ['a publish', (node, _version, publish) => whileOwnPublishRuns(node.agent, assertionLifecycleWriteLockKey(CG, NAME, AUTHOR), publish)],
    ['a joinable publish', (node, version, publish) => onePublishAtATime(node.agent, { contextGraphId: CG }, undefined, async claim => {
      await Promise.resolve(); // It reads the seal first.
      claim({ ...version, assertionVersion: BigInt(version.assertionVersion) } as never);
      return publish();
    })],
    ['a queued publish or a direct update', (node, version, publish) => runQueuedPublish(node.agent, version.kaUal, publish)],
  ];

  it.each(running.flatMap(([kind, run]) => [[kind, 'succeeds', run], [kind, 'fails', run]] as const))(
    'is left to %s of this node that runs, and recorded once that has ended, also when it %s', async (_kind, result, run) => {
    const { node, first } = await shared();
    const before = await node.record();
    let during: string[] | undefined;

    const ended = run(node, first, async () => {
      await node.look(first);
      during = await node.record();
      if (result === 'fails') throw new Error('no node takes the transaction');
      return 'done';
    });

    if (result === 'fails') await expect(ended).rejects.toThrow('no node takes the transaction');
    else expect(await ended).toBe('done');
    expect(during).toEqual(before);
    // Nobody else says it again.
    await node.agent.workLifetime.drain();
    expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: root(first) });
    expect(node.warnings).toEqual([]);
  });

  it.each(running)('tells whoever waits for the result that it is not done only while a version is left to %s of this node that runs', async (_kind, run) => {
    const { node, first } = await shared();
    const isDone = () => node.agent.recordVersionConfirmed({ contextGraphId: CG, ual: first.kaUal });
    await run(node, first, async () => {
      expect(await isDone(), 'no version is confirmed here').toBe(true);
      await node.look(first);
      expect(await isDone(), 'it is left to the publish').toBe(false);
    });
    await node.agent.workLifetime.drain();
    expect(await node.history()).toMatchObject({ state: 'published' });
    await run(node, first, async () => { expect(await isDone(), 'it is recorded').toBe(true); });
  });

  it('is recorded only after the last of two publishes of this node that run together', async () => {
    const { node, first } = await shared();
    const before = await node.record();
    const [, run] = running[0]!;

    await run(node, first, async () => {
      await run(node, first, () => node.look(first));
      await node.agent.workLifetime.drain();
      expect(await node.record()).toEqual(before);
    });

    await node.agent.workLifetime.drain();
    expect(await node.history()).toMatchObject({ state: 'published' });
  });

  it('is recorded once its own publish has ended, while another asset stays left to one that still runs', async () => {
    const { node, first } = await shared();
    await node.create('monthly-report');
    const other = await node.share('other', 'monthly-report');
    const before = await node.record();
    const looked = vi.spyOn(node.agent, 'recordPublishesElsewhere');

    await runQueuedPublish(node.agent, first.kaUal, async () => {
      await runQueuedPublish(node.agent, other.kaUal, async () => {
        await node.look(first);
        await node.look(other);
        looked.mockClear();
      });
      await node.agent.workLifetime.drain();
      expect(looked.mock.calls).toEqual([[[expect.objectContaining({ name: 'monthly-report' })]]]);
      expect(await node.history('monthly-report')).toMatchObject({ state: 'published', vmCurrentAssertion: root(other) });
      expect(await node.record()).toEqual(before);
      node.publishedOnChain(first); // This chain knows one asset at a time.
    });

    await node.agent.workLifetime.drain();
    expect(looked).toHaveBeenCalledTimes(2);
    expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: root(first) });
  });

  it('does not keep a publish of this node waiting when somebody else has the lock of the asset as it ends', async () => {
    const { node, first } = await shared();
    let release!: () => void;
    let held: Promise<void> | undefined;

    // Would time out if it waited.
    await runQueuedPublish(node.agent, first.kaUal, async () => {
      await node.look(first);
      held = withKeyedLocks(node.agent.writeLocks, [assertionLifecycleWriteLockKey(CG, NAME, AUTHOR)],
        () => new Promise<void>(resolve => { release = resolve; }));
    });

    expect(await node.history()).toMatchObject({ state: 'promoted' });
    release();
    await held;
    await node.agent.workLifetime.drain();
    expect(await node.history()).toMatchObject({ state: 'published' });
  });

  it('is looked at once after a publish of this node, and not after the next one', async () => {
    const { node, first } = await shared();
    const looked = vi.spyOn(node.agent, 'recordPublishesElsewhere');
    await runQueuedPublish(node.agent, first.kaUal, () => node.look(first));
    await node.agent.workLifetime.drain();
    expect(looked).toHaveBeenCalledTimes(2); // During the publish and after it.

    await runQueuedPublish(node.agent, first.kaUal, async () => {});
    await node.agent.workLifetime.drain();
    expect(looked).toHaveBeenCalledTimes(2);
  });

  it('does not hold up a sync while a publish of this node has the asset', async () => {
    const { node, first } = await shared();
    // The version is here already, and only the record of it is missing.
    vi.spyOn(node.agent, 'onVersionConfirmed').mockImplementation(() => {});
    await node.look(first);
    const before = await node.record();
    const key = assertionLifecycleWriteLockKey(CG, NAME, AUTHOR);
    let release!: () => void;
    const publish = whileOwnPublishRuns(node.agent, key, () =>
      withKeyedLocks(node.agent.writeLocks, [key], () => new Promise<void>(resolve => { release = resolve; })));

    // Would time out if it waited.
    await node.syncPage(node.servedBy(first));

    expect(await node.record()).toEqual(before);
    release();
    await publish;
    await node.agent.workLifetime.drain();
    expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: root(first) });
  });

  it('is left to a publish of this node that begins while this waits for its turn', async () => {
    const { node, first } = await shared();
    const before = await node.record();
    const key = assertionLifecycleWriteLockKey(CG, NAME, AUTHOR);
    let release!: () => void;
    const held = withKeyedLocks(node.agent.writeLocks, [key], () => new Promise<void>(resolve => { release = resolve; }));
    const gate = node.agent.writeLocks.get(key);
    // The look itself does not wait for the lock. What it has started found no publish, and is next in line for it.
    await node.look(first, 'started');
    await vi.waitFor(() => expect(node.agent.writeLocks.get(key)).not.toBe(gate));

    await whileOwnPublishRuns(node.agent, key, async () => {
      release();
      await held;
      await node.agent.workLifetime.drain();
      expect(await node.record()).toEqual(before);
    });

    await node.agent.workLifetime.drain();
    expect(await node.history()).toMatchObject({ state: 'published' });
  });

  describe('while the chain is asked about it', () => {
    const key = assertionLifecycleWriteLockKey(CG, NAME, AUTHOR);
    /** Look at `version`, which the chain says is the current one, and do this before that answer is here. */
    async function lookAnd(node: Node, version: Seal, meanwhile: () => Promise<unknown>) {
      const reads = node.chainReads();
      let isFree = false;
      reads.mockImplementationOnce(async (knowledgeAssetId) => {
        isFree = (await tryWithKeyedLocks(node.agent.writeLocks, [key], async () => {})).acquired;
        if (isFree) await meanwhile();
        return { knowledgeAssetId, latestRoot: ethers.hexlify(version.merkleRoot), rootCount: BigInt(version.assertionVersion) };
      });
      await node.look(version);
      expect(isFree).toBe(true);
      return reads.mock.calls.length;
    }

    it('can get a newer version, which the answer says nothing about', async () => {
      const { node, first } = await shared();
      await node.reopen('swm');
      const one = await node.publishElsewhere(first, 1, 'elsewhere');
      let next!: Seal;

      expect(await lookAnd(node, one, async () => { next = await node.publishElsewhere(first, 2, 'elsewhere, again'); })).toBe(2);

      expect(await node.history()).toMatchObject({ vmCurrentAssertion: root(next) });
    });

    it('gets a newer version only once the chain says that it is the current one', async () => {
      const { node, first } = await shared();
      await node.reopen('swm');
      const one = await node.publishElsewhere(first, 1, 'elsewhere');
      const before = await node.record();
      let next!: Seal;

      expect(await lookAnd(node, one, async () => {
        next = await node.publishElsewhere(first, 2, 'elsewhere, again');
        node.publishedOnChain({ ...next, assertionVersion: '3' });
      })).toBe(2);

      expect(await node.record()).toEqual(before);
      node.publishedOnChain(next);
      await node.syncPage(node.servedBy(next));
      expect(await node.history()).toMatchObject({ vmCurrentAssertion: root(next) });
    });

    it('can be published by this node and reopened, and does not go back to the version that was asked about', async () => {
      const { node, first } = await shared();
      await node.reopen('swm');
      const one = await node.publishElsewhere(first, 1, 'elsewhere');
      let second!: Seal;

      expect(await lookAnd(node, one, async () => {
        second = { ...await node.share('second'), assertionVersion: '2' };
        // Its record comes before its version is the confirmed one here.
        await applyPublishedNamedKaVmLifecycle(node.store, {
          contextGraphId: CG, agentAddress: AUTHOR, name: NAME, publishedUal: second.kaUal, merkleRoot: root(second), packedKaId: second.reservedKaId,
        });
        node.publishedOnChain(second);
        await node.reopen('swm');
      })).toBe(2);

      expect(await node.history()).toMatchObject({ state: 'created', vmCurrentAssertion: root(second) });
    });

    it('can be reopened by its author, whose draft stays', async () => {
      const { node, first } = await shared();

      expect(await lookAnd(node, first, () => node.reopen('vm'))).toBe(1);

      expect(await node.history()).toMatchObject({ state: 'created', memoryLayer: 'WM', vmCurrentAssertion: root(first) });
    });

    it('can be published by this node, and is left to that publish', async () => {
      const { node, first } = await shared();
      const before = await node.record();
      let end!: () => void;
      let publish!: Promise<void>;

      expect(await lookAnd(node, first, async () => {
        publish = whileOwnPublishRuns(node.agent, key, () => new Promise<void>(resolve => { end = resolve; }));
      })).toBe(1);

      expect(await node.record()).toEqual(before);
      end();
      await publish;
      await node.agent.workLifetime.drain();
      expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: root(first) });
    });

    it('is left to a publish of this node also when that begins after the answer, while this waits for its turn', async () => {
      const { node, first } = await shared();
      const before = await node.record();
      const { writeLocks } = node.agent;
      let release!: () => void;
      let held!: Promise<void>;
      let gate: Promise<void> | undefined;
      const looked = lookAnd(node, first, async () => {
        held = withKeyedLocks(writeLocks, [key], () => new Promise<void>(resolve => { release = resolve; }));
        gate = writeLocks.get(key);
      });
      // It has the answer, and is next in line for the lock.
      await vi.waitFor(() => { expect(gate).toBeDefined(); expect(writeLocks.get(key)).not.toBe(gate); });

      await whileOwnPublishRuns(node.agent, key, async () => {
        release();
        await held;
        expect(await looked).toBe(1);
        expect(await node.record()).toEqual(before);
      });

      await node.agent.workLifetime.drain();
      expect(await node.history()).toMatchObject({ state: 'published' });
    });

    /** What each kind of publish needs for real here, up to its send. Returns what starts it. */
    const publishes: [string, (node: Node, send: (merkleRoot: Uint8Array) => Promise<PublishResult>) => Promise<() => Promise<unknown>>][] = [
      ['a publish', async (node, send) => {
        node.agent.publishFromSharedMemory = async (...[, , options]: Parameters<DKGAgent['publishFromSharedMemory']>) => (
          send(options!.precomputedAttestation!.expectedMerkleRoot!));
        return () => node.agent.publishFromFinalizedAssertion(CG, NAME);
      }],
      ['a queued publish', async (node, send) => {
        Object.assign(node.agent, {
          contextGraphBindingState: { isWithheld: () => false }, getContextGraphOnChainId: async () => '42',
          _resolveInlineEncryption: async () => ({}), createV10ACKProvider: () => undefined,
          gossipSession: { requireManager: () => ({ publish: async () => {} }) },
        });
        vi.spyOn(node.publisher, 'publish').mockImplementation(async options => send(options.precomputedAttestation!.expectedMerkleRoot!));
        const request = await node.agent.resolveFinalizedAssertionVmPublishIntent(CG, NAME);
        return () => node.agent.publishQueuedKnowledgeAssetVmPublish(request, { quads: [REPORT('first')] });
      }],
    ];

    // That publish did not send this version, which was here before it began. Its result comes with the lock, so after this.
    it.each(publishes.flatMap(([kind, prepare]) => [[kind, 'succeeds', prepare], [kind, 'fails', prepare]] as const))(
      'is recorded before the result of %s of this node that begins after the last look for one, also when that %s', async (_kind, result, prepare) => {
      const { node, first } = await shared();
      const one = await node.publishElsewhere(first, 1, 'elsewhere');
      const query = node.store.query.bind(node.store);
      const reads = node.chainReads();
      const { writeLocks, publishedNamedKaVmLifecycleWriter: write } = node.agent;
      const order: string[] = [];
      node.agent.publishedNamedKaVmLifecycleWriter = async (input: Parameters<typeof write>[0]) => {
        await write(input);
        order.push(`written: ${input.merkleRoot.replace(/^0x/, '')}`);
      };
      const start = await prepare(node, async merkleRoot => {
        order.push('sent');
        if (result === 'fails') throw new Error('no node takes the transaction');
        return {
          kaId: first.reservedKaId, ual: first.kaUal, merkleRoot, kaManifest: [], status: 'confirmed',
          onChainResult: { txHash: `0x${'ab'.repeat(32)}`, blockNumber: 501, batchId: first.reservedKaId, publisherAddress: AUTHOR } as never,
        };
      });
      let publish: Promise<unknown> | undefined;
      let hasBegun = false;
      vi.spyOn(node.store, 'query').mockImplementation(async (text, ...options) => {
        if (!hasBegun && reads.mock.calls.length > 0 && options[0]?.source === 'agent.ownAssetRecords.byUal') {
          hasBegun = true;
          const gate = writeLocks.get(key);
          expect(gate, 'the lock is taken').toBeDefined();
          publish = start().catch((error: unknown) => error);
          // It goes on until it is in line for the lock, or has written its result without it.
          await vi.waitFor(() => {
            expect(order).toContain('sent');
            if (result === 'succeeds') expect(writeLocks.get(key) !== gate || order.length > 1).toBe(true);
          });
        }
        return query(text, ...options);
      });

      await node.look(one);
      const ended = await publish;
      await node.agent.workLifetime.drain();

      expect(ended).toMatchObject(result === 'fails' ? { message: 'no node takes the transaction' } : { status: 'confirmed' });
      expect(order).toEqual(['sent', `written: ${root(one)}`, ...(result === 'fails' ? [] : [`written: ${root(first)}`])]);
      expect(await node.history()).toMatchObject({ vmCurrentAssertion: root(result === 'fails' ? one : first) });
      expect(node.warnings).toEqual([]);
    });
  });

  it.each([
    ['is confirmed again', (node: Node, version: Seal) => node.syncHeld(version)],
    ['comes with a page of a member', (node: Node, version: Seal) => node.syncPage(node.servedBy(version))],
  ] as const)('is the only version that the record names once it %s, also when that named another one beside it', async (_when, sync) => {
    const { node, first } = await shared();
    await node.syncNew(first, 'first');
    const record = await node.record();
    const other = 'ee'.repeat(32);
    await node.store.insert([{ graph: META, subject: node.lifecycle, predicate: `${DKG}vmCurrentAssertion`, object: `"${other}"` }]);
    const named = async () => (await node.record()).filter(row => row.startsWith('vmCurrentAssertion '));
    expect(await named()).toHaveLength(2);

    await sync(node, first);

    expect(await named()).toEqual([`vmCurrentAssertion "${root(first)}"`]);
    expect(await node.record()).toEqual(record);
    expect(node.warnings).toEqual([]);
  });

  it('is recorded with the next sync when the store fails', async () => {
    const { node, first } = await shared();
    const write = node.agent.publishedNamedKaVmLifecycleWriter;
    node.agent.publishedNamedKaVmLifecycleWriter = async () => { throw new Error('store is busy'); };

    expect(await node.look(first)).toBe('promoted');
    expect(await node.history()).toMatchObject({ state: 'promoted' });
    expect(node.warnings).toEqual([`"${NAME}" is not recorded as published yet: store is busy`]);

    node.agent.publishedNamedKaVmLifecycleWriter = write;
    await node.syncPage(node.servedBy(first));
    expect(await node.history()).toMatchObject({ state: 'published' });
  });

  it('is recorded although its author has shared the next one, when the record names no version', async () => {
    const { node, first } = await shared();
    await node.look(first);
    await node.reopen('vm');
    expect((await node.share('second')).assertionVersion).toBe('2');
    await node.store.deleteByPattern({ graph: META, subject: node.lifecycle, predicate: `${DKG}vmCurrentAssertion` });

    await node.syncPage(node.servedBy(first));

    expect(await node.history()).toMatchObject({ state: 'promoted', memoryLayer: 'SWM', vmCurrentAssertion: root(first) });
  });

  it.each(['is still shared', 'is a draft', 'is half recorded'])(
    'is recorded by a sync that finds the version here, when the first write failed and the asset %s', async (own) => {
      const { node, first } = await shared();
      if (own === 'is a draft') await node.reopen('swm');
      const write = node.agent.publishedNamedKaVmLifecycleWriter;
      node.agent.publishedNamedKaVmLifecycleWriter = async () => {
        // A store without updates takes the rows one by one, and the version comes before the state.
        if (own === 'is half recorded') {
          await node.store.insert([{ graph: META, subject: node.lifecycle, predicate: `${DKG}vmCurrentAssertion`, object: `"${root(first)}"` }]);
        }
        throw new Error('store is busy');
      };
      await node.syncNew(first, 'first');
      expect(node.warnings).toEqual([`"${NAME}" is not recorded as published yet: store is busy`]);
      expect((await node.history()).state).not.toBe('published');

      const writer = vi.fn(write);
      node.agent.publishedNamedKaVmLifecycleWriter = writer;
      await node.syncHeld(first);

      expect(node.warnings).toHaveLength(1);
      expect(await node.history()).toMatchObject({ state: own === 'is a draft' ? 'created' : 'published', vmCurrentAssertion: root(first) });
      expect(writer).toHaveBeenCalledOnce();
    });

  it.each([
    ['a share', 'finds the version here'], ['a share', 'brings the record of a member'],
    ['a draft', 'finds the version here'], ['a draft', 'brings the record of a member'],
  ])('is recorded in full for %s by a sync that %s, whichever row a store without updates failed at', async (own, how) => {
    /** The second version is published, and its record written by a store that fails at the write numbered `failAt`. */
    const recordWith = async (failAt: number) => {
      const { node, first } = await shared();
      await node.look(first);
      await node.reopen('vm');
      const second = await node.share('second');
      if (own === 'a draft') await node.reopen('swm');
      const kaNumber = second.reservedKaId & ((1n << 96n) - 1n);
      /** The writer also moves the assertion and the graph of its draft to another layer. */
      const layers = () => Promise.all([contextGraphAssertionUri(CG, AUTHOR, NAME), contextGraphLayerUri(CG, MemoryLayer.WorkingMemory, AUTHOR, kaNumber)]
        .map(async subject => (await node.rows(subject)).filter(row => row.startsWith('memoryLayer '))));
      const layersBefore = await layers();
      let writes = 0;
      let isBusy = true;
      const failing = new Proxy(node.store, { get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        if (key !== 'insert' && !String(key).startsWith('delete')) return value.bind(target);
        return async (...args: unknown[]) => {
          if (isBusy && ++writes === failAt) throw new Error('store is busy');
          return value.apply(target, args);
        };
      } });
      node.agent.publishedNamedKaVmLifecycleWriter = (input: Parameters<typeof applyPublishedNamedKaVmLifecycle>[1]) =>
        applyPublishedNamedKaVmLifecycle(failing, input);
      await node.syncNew(second, 'first', 'second');
      isBusy = false; // The next sync writes to the same store, which still has no updates.
      const isWhole = writes < failAt;
      if (!isWhole) {
        expect(node.warnings).toEqual([`"${NAME}" is not recorded as published yet: store is busy`]);
        expect((await node.record()).filter(row => row.startsWith('state '))).not.toEqual([]);
        if (how === 'finds the version here') await node.syncHeld(second);
        else await node.syncPage(node.servedBy(second));
      }
      const fields = /^(state|memoryLayer|vmCurrentAssertion|wmCurrentAssertion|publishedUal|assertionGraph|http:\/\/www\.w3\.org\/ns\/prov#wasRevisionOf) /;
      return {
        isWhole, writes, state: (await node.history()).state, first, second, record: (await node.record()).filter(row => fields.test(row)),
        // What the record names as the version before is a subject of its own, with its root.
        before: await node.rows(`${node.lifecycle}#assertion-${root(first)}`),
        layersBefore, layers: await layers(),
      };
    };

    const whole = await recordWith(Infinity);
    const state = own === 'a draft' ? 'created' : 'published';
    expect(whole).toMatchObject({ isWhole: true, state });
    expect(whole.record.filter(row => row.startsWith('state '))).toEqual([`state "${state}"`]);
    expect(whole.record).toEqual(expect.arrayContaining([
      `vmCurrentAssertion "${root(whole.second)}"`, `publishedUal "${whole.second.kaUal}"`,
      expect.stringMatching(new RegExp(`wasRevisionOf .*#assertion-${root(whole.first)}$`)),
    ]));
    expect(whole.before).toEqual([`vmCurrentAssertion "${root(whole.first)}"`]);
    expect(whole.layersBefore).not.toEqual([['memoryLayer "VM"'], ['memoryLayer "VM"']]);
    expect(whole.layers).toEqual(own === 'a draft' ? whole.layersBefore : [['memoryLayer "VM"'], ['memoryLayer "VM"']]);
    expect(whole.writes).toBeGreaterThan(4);
    for (let failAt = 1; failAt <= whole.writes; failAt += 1) {
      const { isWhole, state: stateAfter, record, before, layers } = await recordWith(failAt);
      // The rows of the record include every one of the state, so also one that a retry left behind.
      expect({ failAt, isWhole, state: stateAfter, record, before, layers })
        .toEqual({ failAt, isWhole: false, state, record: whole.record, before: whole.before, layers: whole.layers });
    }
  });

  it('costs a sync that finds the version here one query once it is recorded', async () => {
    const { node, first } = await shared();
    await node.syncNew(first, 'first');
    const record = await node.record();
    const asked = vi.spyOn(node.store, 'query');
    const looked = vi.spyOn(node.agent, 'recordPublishesElsewhere');

    await node.syncHeld(first);

    expect(asked.mock.calls.filter(([, options]) => options?.source === 'agent.ownAssetRecords.byUal')).toHaveLength(1);
    expect(looked).not.toHaveBeenCalled();
    expect(await node.record()).toEqual(record);
  });

  it('is recorded with the next sync when the store does not even answer whose asset it is', async () => {
    const { node, first } = await shared();
    const query = node.store.query.bind(node.store);
    const busy = vi.spyOn(node.store, 'query').mockImplementation(async (sparql, options) => {
      if (options?.source === 'agent.ownAssetRecords.byUal') throw new Error('store is busy');
      return query(sparql, options);
    });

    expect(await node.look(first)).toBe('promoted');
    // Whoever settles an own transaction waits for this, and must not fail with it.
    await expect(node.agent.recordVersionConfirmed({ contextGraphId: CG, ual: first.kaUal })).resolves.toBe(false);
    const warning = `"${first.kaUal}" is not recorded as published yet: store is busy`;
    expect(node.warnings).toEqual([warning, warning]);

    busy.mockRestore();
    await node.syncPage(node.servedBy(first));
    expect(await node.history()).toMatchObject({ state: 'published' });
  });

  it('of another author is none of its business, and costs no query', async () => {
    const node = await open();
    await node.create();
    const first = await node.share('first');
    Object.assign(node.agent, { defaultAgentAddress: CURATOR, localAgents: new Map([[CURATOR, {}]]) });
    const before = await node.record();
    const query = vi.spyOn(node.store, 'query');

    expect(await node.look(first)).toBe('promoted');
    await node.syncNew(first, 'first');
    await node.syncHeld(first);

    expect(query.mock.calls.map(([, options]) => options?.source)).not.toContain('agent.ownAssetRecords.byUal');
    expect(await node.record()).toEqual(before);
  });

  it('is not recorded from what a member says while its shared copy is still here', async () => {
    const { node, first } = await shared();
    const sharedCopy = node.graphOf(first, MemoryLayer.SharedWorkingMemory);
    // The version is confirmed here, and the step after it, which clears the shared copy away, did not run.
    const scope = createGraphKnowledgeAssetScope(first.kaUal, first.assertionVersion);
    expect(await storeKnowledgeAssetThroughSync({ store: node.store, contextGraphId: CG, scope, triples: [REPORT('first')] })).toEqual(first.merkleRoot);
    const before = await node.record();
    const looked = vi.spyOn(node.agent, 'recordPublishesElsewhere');
    node.publishedOnChain(first);

    await node.syncPage(node.servedBy(first));

    expect(looked).toHaveBeenCalledOnce();
    expect(await node.content(sharedCopy)).toEqual(['"first"']);
    expect(await node.record()).toEqual(before);
    expect(await node.publisher.hasSwmShareComplete(CG, NAME, AUTHOR)).toBe(true);

    await node.store.dropGraph(sharedCopy);
    await node.syncPage(node.servedBy(first));
    expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: root(first) });
    expect(await node.publisher.hasSwmShareComplete(CG, NAME, AUTHOR)).toBe(false);
  });

  it('is recorded as well when a sync brings the published version', async () => {
    const { node, first } = await shared();
    const sharedCopy = () => node.content(node.graphOf(first, MemoryLayer.SharedWorkingMemory));
    expect(await sharedCopy()).toEqual(['"first"']);
    const clear = node.publisher.clearPublishedKnowledgeAssetSwm.bind(node.publisher);
    const cleared = vi.spyOn(node.publisher, 'clearPublishedKnowledgeAssetSwm').mockImplementation(async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return clear(...args);
    });
    const steps: string[] = [];
    node.agent.retireLegacySwmAfterVerifiedVmTwin = async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      steps.push('what else belongs to the shared copy is cleared away');
    };
    const announce = node.agent.onVersionConfirmed.bind(node.agent);
    const whenLookedAt: Promise<string[]>[] = [];
    vi.spyOn(node.agent, 'onVersionConfirmed').mockImplementation((version: Parameters<typeof announce>[0]) => {
      steps.push('looked at');
      whenLookedAt.push(sharedCopy());
      announce(version);
    });

    await node.syncNew(first, 'first');

    expect(cleared).toHaveBeenCalledOnce();
    expect(steps).toEqual(['what else belongs to the shared copy is cleared away', 'looked at']);
    expect(await Promise.all(whenLookedAt)).toEqual([[]]);
    expect(await sharedCopy()).toEqual([]);
    expect(node.warnings).toEqual([]);
    expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: root(first) });
  });
});
