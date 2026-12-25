// SPDX-License-Identifier: Apache-2.0
/**
 * What happens to the name of an asset when its share expires. The clean-up of
 * shared memory removes the share and leaves the author's lifecycle record,
 * which used to refuse every later change of the name.
 *
 * Hermetic: the real agent facade, publisher and clean-up over an in-memory
 * store, with a chain stub. Only the clock moves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MemoryLayer, TypedEventBus, assertionLifecycleUri, contextGraphDataUri, contextGraphMetaUri, contextGraphSharedMemoryMetaUri,
  contextGraphSubGraphUri, createGraphKnowledgeAssetScope, generateEd25519Keypair, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import { DKGPublisher, TripleStoreAsyncLiftPublisher } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { KA_VM_BROADCAST_TX, KA_VM_INCLUSION, KA_VM_VALIDATION, kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';
import { applyPublishedNamedKaVmLifecycle } from '../src/named-ka-vm-lifecycle.js';
import { selectVerifiedDurableSyncQuads } from '../src/sync/durable-integrity.js';
import { readDurableMetaPage } from '../src/sync/responder/graph-plan.js';
import { stubAgent } from './_helpers/foreign-author-resolution-fixtures.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';

const CG = 'expired-share-cg';
const NAME = 'weekly-report';
const DKG = 'http://dkg.io/ontology/';
const META = contextGraphMetaUri(CG);
const WALLET = new ethers.Wallet('0x59c6995e998f97a5a0044976f7d4b21ddc10b15f2b79366a0a69c3fcf4e7f5c2');
const AUTHOR = WALLET.address;
const DAY = 24 * 60 * 60_000;
const START = Date.UTC(2026, 0, 1);
const int = (value: bigint | number | string) => `"${value}"^^<http://www.w3.org/2001/XMLSchema#integer>`;
const q = (subject: string, predicate: string, object: string, graph = ''): Quad => ({ subject, predicate, object, graph });

type Seal = { assertionVersion: string; kaUal: string; reservedKaId: bigint; merkleRoot: Uint8Array };

describe('the name of an expired share', () => {
  const stores: OxigraphStore[] = [];
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: START }); });
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(stores.splice(0).map(store => store.close()));
  });
  const later = (days: number) => vi.setSystemTime(Date.now() + days * DAY);

  async function open(subGraphName?: string) {
    const store = new OxigraphStore();
    stores.push(store);
    if (subGraphName) {
      const uri = contextGraphSubGraphUri(CG, subGraphName);
      await store.createGraph(META);
      await store.insert([
        q(uri, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', `${DKG}SubGraph`, META),
        q(uri, 'http://schema.org/name', `"${subGraphName}"`, META),
        q(uri, `${DKG}createdBy`, 'did:dkg:agent:test-agent', META),
      ]);
    }
    const chain = {
      chainId: 'mock:31337', getEvmChainId: async () => 31337n, hasContractCode: async () => false,
      getKnowledgeAssetsLifecycleAddress: async () => '0x1111111111111111111111111111111111111111',
    };
    const agent = stubAgent(store, AUTHOR);
    const publisher = new DKGPublisher({
      store, chain: chain as never, eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair(),
    });
    Object.assign(agent, {
      node: { peerId: agent.peerId }, chain, publisher, writeLocks: publisher.writeLocks, workspaceOwnedEntities: new Map(), localAgents: new Map(),
      kaNumberAllocator: makeTestKaNumberAllocator(), reconciledKaAuthors: new Set<string>(),
      invalidateListContextGraphsCache: () => {},
    });
    const opts = { subGraphName };
    const finalize = async () => await agent.assertion.finalize(CG, NAME, {
      ...opts, authorAgentAddress: AUTHOR,
      authorSignTypedData: async (data: any) => {
        const signature = ethers.Signature.from(await WALLET.signTypedData(data.domain, data.types, data.message));
        return { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) };
      },
    }) as Seal;
    const write = (text: string) => agent.assertion.write(CG, NAME, [q('urn:report', 'urn:text', `"${text}"`)], opts);
    const share = async (text: string) => {
      await write(text);
      const seal = await finalize();
      await publisher.assertionPromote(CG, NAME, AUTHOR, opts);
      return seal;
    };
    const layerGraph = (seal: Seal, layer: MemoryLayer) =>
      knowledgeAssetLayerGraphUri(CG, layer, createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion), subGraphName);
    const rows = async (graph: string, subject?: string): Promise<string[]> => {
      const result = await store.query(`SELECT ?p ?o WHERE { GRAPH <${graph}> { ${subject ? `<${subject}>` : '?s'} ?p ?o } }`);
      return result.type === 'bindings' ? result.bindings.map(row => `${row['p']!.replace(DKG, '')} ${row['o']}`).sort() : [];
    };
    /** What a confirmed publish of `seal` leaves on the node. */
    const publish = async (seal: Seal) => {
      const shared = layerGraph(seal, MemoryLayer.SharedWorkingMemory);
      const result = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${shared}> { ?s ?p ?o } }`);
      const vm = layerGraph(seal, MemoryLayer.VerifiableMemory);
      await store.insert((result.type === 'quads' ? result.quads : []).map(quad => ({ ...quad, graph: vm })));
      const merkleRoot = ethers.hexlify(seal.merkleRoot);
      await store.insert([
        q(seal.kaUal, `${DKG}contentScopeVersion`, int(2), META), q(seal.kaUal, `${DKG}kaUal`, seal.kaUal, META),
        q(seal.kaUal, `${DKG}assertionVersion`, int(seal.assertionVersion), META), q(seal.kaUal, `${DKG}batchId`, int(seal.reservedKaId), META),
        q(seal.kaUal, `${DKG}status`, '"confirmed"', META), q(seal.kaUal, `${DKG}contextGraph`, contextGraphDataUri(CG), META),
        q(seal.kaUal, `${DKG}merkleRoot`, `"${merkleRoot.slice(2)}"`, META), q(seal.kaUal, `${DKG}assertionGraph`, vm, META),
      ]);
      await store.dropGraph(shared);
      await store.deleteByPattern({ graph: contextGraphSharedMemoryMetaUri(CG, subGraphName) });
      await publisher.clearSwmShareComplete(CG, NAME, AUTHOR, subGraphName);
      await applyPublishedNamedKaVmLifecycle(store, {
        contextGraphId: CG, agentAddress: AUTHOR, name: NAME, subGraphName, publishedUal: seal.kaUal, merkleRoot, packedKaId: seal.reservedKaId,
      });
    };
    const lifecycle = assertionLifecycleUri(CG, AUTHOR, NAME, subGraphName);
    return {
      store, agent, publisher, opts, write, finalize, share, publish, layerGraph, rows, lifecycle,
      create: () => agent.assertion.create(CG, NAME, opts), expire: () => agent.cleanupExpiredSharedMemory() as Promise<number>,
      history: () => agent.assertion.history(CG, NAME, opts), record: () => rows(META, lifecycle),
    };
  }

  it.each([undefined, 'reports'])('can be used again (sub-graph: %s)', async (subGraphName) => {
    const node = await open(subGraphName);
    await node.create();
    const first = await node.share('first');
    later(31);
    await expect(node.expire()).resolves.toBe(1);

    await node.create();
    const second = await node.share('second');

    expect(second.kaUal).toBe(first.kaUal);
    expect(second.assertionVersion).toBe('1');
    expect(await node.rows(node.layerGraph(second, MemoryLayer.SharedWorkingMemory))).toEqual(['urn:text "second"']);
    expect(await node.history()).toMatchObject({ state: 'promoted', memoryLayer: 'SWM' });
  });

  it('is not freed before the share expires, nor on a node where nothing expires', async () => {
    const node = await open();
    await node.create();
    await node.share('first');
    const shared = await node.record();
    later(29);
    await expect(node.expire()).resolves.toBe(0);
    await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts)).resolves.toBe(false);

    node.agent.config.sharedMemoryTtlMs = 0;
    later(300);
    await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts)).resolves.toBe(false);
    expect(await node.record()).toEqual(shared);
  });

  it('is freed by a discard, which has nothing else left to do', async () => {
    const node = await open();
    await node.create();
    await node.share('first');
    later(31);
    await node.expire();

    await node.agent.assertion.discard(CG, NAME, node.opts);

    const history = await node.history();
    expect(history).toMatchObject({ state: 'discarded' });
    expect(history.events.at(-1)).toMatchObject({ type: 'discarded', fromLayer: 'SWM' });
    await node.create();
    expect(await node.history()).toMatchObject({ state: 'created', memoryLayer: 'WM' });
  });

  it('is freed by a reopening of the share, which says that the share has expired', async () => {
    const node = await open();
    await node.create();
    await node.share('first');
    later(31);
    await node.expire();

    await expect(node.agent.assertion.pullFrom(CG, NAME, 'swm', node.opts)).rejects.toMatchObject({
      code: 'PULL_FROM_EMPTY_SOURCE', message: expect.stringContaining('has expired'),
    });
    await node.create();
    await node.share('second');
  });

  it('goes back to the published version when the share of a newer one expires', async () => {
    const node = await open();
    await node.create();
    const one = await node.share('one');
    await node.publish(one);
    const published = await node.record();
    await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
    const two = await node.share('two');
    expect(two.assertionVersion).toBe('2');
    later(31);
    await expect(node.expire()).resolves.toBe(1);

    await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts)).resolves.toBe(true);

    expect(await node.history()).toMatchObject({
      state: 'published', memoryLayer: 'VM', status: 'vm-confirmed', publishedUal: one.kaUal, assertionGraph: node.layerGraph(one, MemoryLayer.VerifiableMemory),
    });
    const has = (rows: string[], predicate: string) => rows.filter(row => row.startsWith(`${predicate} `));
    for (const predicate of ['state', 'memoryLayer', 'assertionGraph', 'publishedUal', 'vmCurrentAssertion', 'kaId', 'reservedUal']) {
      expect(has(await node.record(), predicate), predicate).toEqual(has(published, predicate));
    }
    // The published version can be reopened, changed and shared as the next one.
    await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
    const again = await node.share('two, again');
    expect(again.assertionVersion).toBe('2');
    expect(await node.rows(node.layerGraph(again, MemoryLayer.SharedWorkingMemory)))
      .toEqual(['urn:text "one"', 'urn:text "two, again"']);
  });

  it('is freed by a later request after a release that was cut short', async () => {
    const node = await open();
    await node.create();
    await node.share('first');
    later(31);
    await node.expire();
    const cut = vi.spyOn(node.store, 'delete').mockRejectedValueOnce(new Error('the store went away'));
    await expect(node.create()).rejects.toThrow('the store went away');
    expect(cut).toHaveBeenCalled();
    cut.mockRestore();

    await node.create();
    await node.share('second');
    expect(await node.history()).toMatchObject({ state: 'promoted', memoryLayer: 'SWM' });
  });

  describe('stays taken when', () => {
    type Node = Awaited<ReturnType<typeof open>>;
    const jobOf = (node: Node, seal: Seal) => kaVmPublishRequest({
      contextGraphId: CG, name: NAME, kaUal: seal.kaUal, reservedUal: seal.kaUal, assertionVersion: seal.assertionVersion,
    });
    const swmMeta = contextGraphSharedMemoryMetaUri(CG);
    const cases: Array<[string, (node: Node, seal: Seal) => Promise<unknown>]> = [
      ['the share is younger than the time limit', async node => { node.agent.config.sharedMemoryTtlMs = 60 * DAY; }],
      ['the record names two layers', node => node.store.insert([q(node.lifecycle, `${DKG}memoryLayer`, '"WM"', META)])],
      ['shared memory still has a head for the asset', (node, seal) => node.store.insert([
        q(`${seal.kaUal}#dkg-swm-head`, `${DKG}shareOperationId`, '"op"', swmMeta)])],
      ['shared memory still has an operation for the asset', (node, seal) => node.store.insert([
        q('urn:operation', `${DKG}kaUal`, seal.kaUal, swmMeta)])],
      ['shared memory still has the data', (node, seal) => node.store.insert([
        q('urn:report', 'urn:text', '"first"', node.layerGraph(seal, MemoryLayer.SharedWorkingMemory))])],
      ['a draft is left', (node, seal) => node.store.insert([
        q('urn:report', 'urn:text', '"draft"', node.layerGraph(seal, MemoryLayer.WorkingMemory))])],
      ['a private draft is left', node => node.publisher.privateStore.storeKnowledgeAssetPrivateDraftTriples(
        CG, AUTHOR, NAME, [q('urn:report', 'urn:secret', '"draft"')])],
      ['a version is confirmed that the record does not name', (node, seal) => node.store.insert([
        q(seal.kaUal, `${DKG}status`, '"confirmed"', META), q(seal.kaUal, `${DKG}merkleRoot`, `"${'ab'.repeat(32)}"`, META)])],
      ['a share of it is unfinished', async (node) => {
        Object.assign(node.publisher, { promoteOwnershipReader: async () => ({ jobId: 'share-1' }) });
      }],
      ['a publish of it is queued', (node, seal) => new TripleStoreAsyncLiftPublisher(node.store).enqueueKnowledgeAssetVmPublish(
        { ...jobOf(node, seal), agentAddress: AUTHOR })],
      ['a publish of it is queued for the default agent', (node, seal) => new TripleStoreAsyncLiftPublisher(node.store)
        .enqueueKnowledgeAssetVmPublish(jobOf(node, seal))],
      ['the transaction of a failed publish is unaccounted for', async (node, seal) => {
        const queue = new TripleStoreAsyncLiftPublisher(node.store);
        const id = await queue.enqueueKnowledgeAssetVmPublish({ ...jobOf(node, seal), agentAddress: AUTHOR });
        await queue.claimNext('wallet-1');
        await queue.update(id, 'validated', { validation: KA_VM_VALIDATION });
        await queue.update(id, 'broadcast', { broadcast: KA_VM_BROADCAST_TX });
        await queue.update(id, 'included', { broadcast: KA_VM_BROADCAST_TX, inclusion: KA_VM_INCLUSION });
        await queue.recordPublishFailure(id, {
          error: new Error('on-chain confirmation mismatch'), failedFromState: 'included', errorPayloadRef: 'urn:error' });
      }],
      ['the time of the share cannot be read', async node => {
        await node.store.deleteByPattern({ graph: META, subject: node.lifecycle, predicate: `${DKG}promoteOperationIntent` });
        await node.store.insert([q(node.lifecycle, `${DKG}promoteOperationIntent`, '"{}"', META)]);
      }],
    ];
    it.each(cases)('%s', async (_, arrange) => {
      const node = await open();
      await node.create();
      const seal = await node.share('first');
      later(31);
      await node.expire();
      await arrange(node, seal);
      const before = await node.rows(META);

      await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts)).resolves.toBe(false);
      await expect(node.create()).rejects.toThrow();

      expect(await node.rows(META)).toEqual(before);
    });
  });

  it.each(['expired', 'reopened'])('survives a sync with a member that kept the old record (%s share)', async (how) => {
    const node = await open();
    const member = new OxigraphStore();
    stores.push(member);
    await node.create();
    await node.share('first');
    await sync(node.store, quads => member.insert(quads));
    if (how === 'expired') {
      later(31);
      await node.expire();
      await node.create();
    } else {
      await node.agent.assertion.pullFrom(CG, NAME, 'swm', node.opts);
    }

    await sync(member, quads => node.agent.insertSyncedQuadsAndInvalidateListCache(quads));

    expect(await node.history()).toMatchObject({ state: 'created', memoryLayer: 'WM' });
    const second = await node.share('second');
    expect(await node.rows(node.layerGraph(second, MemoryLayer.SharedWorkingMemory))).toContain('urn:text "second"');
    expect((await node.record()).filter(row => /^(state|memoryLayer) /.test(row))).toEqual(['memoryLayer "SWM"', 'state "promoted"']);
  });
});

/** One page of a context graph's metadata, as a member serves it and a node takes it in. */
async function sync(from: OxigraphStore, store: (quads: Quad[]) => Promise<void>): Promise<void> {
  const page = await readDurableMetaPage({ store: from, contextGraphId: CG, registeredSubGraphNames: [], offset: 0, limit: 10_000 });
  const quads = page.map(row => ({ subject: row.s, predicate: row.p, object: row.o, graph: row.g! }));
  const { metaIndexes } = selectVerifiedDurableSyncQuads([], quads, false);
  expect(metaIndexes.length).toBeGreaterThan(20);
  await store(metaIndexes.map(index => quads[index]!));
}
