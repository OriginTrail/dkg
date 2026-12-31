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
  MemoryLayer, TypedEventBus, assertionLifecycleUri, contextGraphAssertionUri, contextGraphMetaUri, contextGraphSharedMemoryMetaUri,
  contextGraphSubGraphUri, createGraphKnowledgeAssetScope, createOperationContext, generateEd25519Keypair, knowledgeAssetLayerGraphUri,
  type ContextGraphIdV1, type EvmAddressV1, type SwmAuthorInventoryRowV1,
} from '@origintrail-official/dkg-core';
import { DKGPublisher, TripleStoreAsyncLiftPublisher, assertionLifecycleWriteLockKey, generateGraphKnowledgeAssetMetadata, whileVmPublishRuns } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, sparqlEngineOf, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { KA_VM_BROADCAST_TX, KA_VM_INCLUSION, KA_VM_VALIDATION, kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';
import { AgentWorkLifetime } from '../src/agent-work-lifetime.js';
import { expiredInventoryRowsV1 } from '../src/internal/expired-inventory-row.js';
import { hasOpenPublish } from '../src/late-publish-record.js';
import { applyPublishedNamedKaVmLifecycle, type PublishedNamedKaVmLifecycleInput } from '../src/named-ka-vm-lifecycle.js';
import { selectVerifiedDurableSyncQuads } from '../src/sync/durable-integrity.js';
import { readDurableMetaPage } from '../src/sync/responder/graph-plan.js';
import { stubAgent } from './_helpers/foreign-author-resolution-fixtures.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';
import { makeSwmSyncHarness, type SwmSyncHarnessOptions } from './_helpers/swm-sync-harness.js';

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
      invalidateListContextGraphsCache: () => {}, workLifetime: new AgentWorkLifetime(),
      publishedNamedKaVmLifecycleWriter: (input: PublishedNamedKaVmLifecycleInput) => applyPublishedNamedKaVmLifecycle(store, input),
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
    const sharePrivate = async (text: string) => {
      await publisher.assertionWritePrivate(CG, NAME, AUTHOR, [q('urn:report', 'urn:secret', `"${text}"`)], subGraphName);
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
    const publishedAs = (seal: Seal): PublishedNamedKaVmLifecycleInput => ({
      contextGraphId: CG, agentAddress: AUTHOR, name: NAME, subGraphName, publishedUal: seal.kaUal,
      merkleRoot: ethers.hexlify(seal.merkleRoot), packedKaId: seal.reservedKaId,
    });
    /** The confirmed version of `seal` on a node, whoever published it. It is the current one on the chain. */
    const confirm = async (seal: Seal) => {
      Object.assign(chain, { readKnowledgeAssetVersionSnapshot: async () => (
        { latestRoot: ethers.hexlify(seal.merkleRoot), rootCount: BigInt(seal.assertionVersion), blockNumber: 1 }) });
      const shared = layerGraph(seal, MemoryLayer.SharedWorkingMemory);
      const result = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${shared}> { ?s ?p ?o } }`);
      const vm = layerGraph(seal, MemoryLayer.VerifiableMemory);
      await store.insert((result.type === 'quads' ? result.quads : []).map(quad => ({ ...quad, graph: vm })));
      await store.insert(generateGraphKnowledgeAssetMetadata({
        ual: seal.kaUal, contextGraphId: CG, subGraphName, assertionVersion: seal.assertionVersion, assertionGraph: vm, merkleRoot: seal.merkleRoot,
        publicTripleCount: result.type === 'quads' ? result.quads.length : 0, privateTripleCount: 0,
        publisherPeerId: 'peer', accessPolicy: 'public', timestamp: new Date(START),
      }, { status: 'confirmed', confirmation: { kind: 'finalized-materialization',
        provenance: { batchId: seal.reservedKaId, materializedVersion: { blockNumber: 1, txIndex: 0 } } } }));
      // The clean-up that every confirmed version runs: a hand-made one would hide what it leaves.
      const { kaNumber } = createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion);
      await publisher.clearPublishedKnowledgeAssetSwm(
        CG, { kind: 'named-lifecycle', identity: { agentAddress: AUTHOR, kaNumber: BigInt(kaNumber) } }, subGraphName,
        createOperationContext('publishFromSWM'), seal.kaUal, seal.assertionVersion,
      );
    };
    /** What a confirmed publish of `seal` leaves on the node that sent it. */
    const publish = async (seal: Seal) => {
      await confirm(seal);
      await publisher.clearSwmShareComplete(CG, NAME, AUTHOR, subGraphName);
      await applyPublishedNamedKaVmLifecycle(store, publishedAs(seal));
    };
    const lifecycle = assertionLifecycleUri(CG, AUTHOR, NAME, subGraphName);
    return {
      store, agent, publisher, opts, write, finalize, share, sharePrivate, confirm, publish, publishedAs, layerGraph, rows, lifecycle,
      create: () => agent.assertion.create(CG, NAME, opts), expire: () => agent.cleanupExpiredSharedMemory() as Promise<number>,
      history: () => agent.assertion.history(CG, NAME, opts), record: () => rows(META, lifecycle),
    };
  }

  type Node = Awaited<ReturnType<typeof open>>;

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

  it('is freed by the queued publish that waited until the share expired, which says what to do', async () => {
    const node = await open();
    await node.create();
    await node.share('first');
    const queue = new TripleStoreAsyncLiftPublisher(node.store, { knowledgeAssetVmPublishHandler: {
      preflight: ({ request }) => node.agent.preflightQueuedKnowledgeAssetVmPublishExecution(request),
      execute: async () => { throw new Error('nothing may be sent'); },
    } });
    // While the job is there the share stays: this one is gone before the job is in the queue.
    const intent = await node.agent.resolveFinalizedAssertionVmPublishIntent(CG, NAME);
    later(31);
    await node.expire();
    const jobId = await queue.enqueueKnowledgeAssetVmPublish(intent);
    await expect(node.create()).rejects.toThrow();

    expect(await queue.processNext('wallet')).toMatchObject({ jobId, status: 'failed', failure: { code: 'publish_intent_stale', retryable: false,
      message: 'The share of this asset has expired while the job waited, so nothing was published. Share the asset again, then queue the publish again.' } });
    await node.create();
    await node.share('first');
    await expect(queue.enqueueKnowledgeAssetVmPublish(await node.agent.resolveFinalizedAssertionVmPublishIntent(CG, NAME))).resolves.not.toBe(jobId);
  });

  it.each([[29, undefined], [31, 0]])('is not called expired by a queued publish after %i days with a limit of %s', async (days, limit) => {
    const node = await open();
    await node.create();
    await node.share('first');
    const request = await node.agent.resolveFinalizedAssertionVmPublishIntent(CG, NAME);
    node.agent.config.sharedMemoryTtlMs = limit;
    later(days);
    await node.store.deleteByPattern({ graph: contextGraphSharedMemoryMetaUri(CG) });
    await expect(node.agent.preflightQueuedKnowledgeAssetVmPublishExecution(request)).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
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

  it('is left as it is by a fetch that has nothing to give back, which says that the share has expired', async () => {
    const node = await open();
    await node.create();
    await node.write('first');
    const first = await node.sharePrivate('the only copy');
    const privateGraph = node.publisher.privateStore.knowledgeAssetPrivateGraphUri(CG, createGraphKnowledgeAssetScope(first.kaUal, '1'));
    later(31);
    await node.expire();
    const before = [await node.record(), await node.rows(privateGraph)];
    expect(before[1]).toEqual(['urn:secret "the only copy"']);

    // A call that fails changes nothing, however often it is made.
    for (const layer of ['swm', 'vm', 'swm'] as const) {
      await expect(node.agent.assertion.pullFrom(CG, NAME, layer, node.opts)).rejects.toMatchObject({
        code: 'PULL_FROM_EMPTY_SOURCE', message: expect.stringContaining('has expired'),
      });
    }
    expect([await node.record(), await node.rows(privateGraph)]).toEqual(before);

    await node.create();
    await node.share('second');
    expect(await node.rows(privateGraph)).toEqual([]);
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
    for (const predicate of [
      'state', 'memoryLayer', 'assertionGraph', 'assertionVersion', 'publishedUal', 'vmCurrentAssertion', 'kaId', 'reservedUal', 'swmShareComplete',
    ]) {
      expect(has(await node.record(), predicate), predicate).toEqual(has(published, predicate));
    }
    // A new draft of it is the next version, whether it starts empty or from the published one.
    await node.create();
    await node.write('two, from scratch');
    expect((await node.finalize()).assertionVersion).toBe('2');
    await node.agent.assertion.discard(CG, NAME, node.opts);
    await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
    const again = await node.share('two, again');
    expect(again.assertionVersion).toBe('2');
    expect(await node.rows(node.layerGraph(again, MemoryLayer.SharedWorkingMemory)))
      .toEqual(['urn:text "one"', 'urn:text "two, again"']);
  });

  it('counts as published when its version is confirmed and only the record is behind, but not while the publish runs', async () => {
    const node = await open();
    await node.create();
    await node.confirm(await node.share('one'));
    const draft = () => node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
    await whileVmPublishRuns(node.publisher, assertionLifecycleWriteLockKey(CG, NAME, AUTHOR), async () => {
      await expect(draft()).rejects.toMatchObject({ code: 'KA_PROMOTE_RECOVERY_REQUIRED' });
      expect(await node.history()).toMatchObject({ state: 'promoted' });
    });

    await draft();

    expect(await node.agent.assertion.query(CG, NAME, node.opts)).toMatchObject([{ object: '"one"' }]);
    expect((await node.share('two')).assertionVersion).toBe('2');
  });

  it('cannot be discarded any more when its version is confirmed, also when the record is behind', async () => {
    const node = await open();
    await node.create();
    const one = await node.share('one');
    await node.confirm(one);
    await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, { ...node.opts, onlyTell: true })).resolves.toBe(false);
    expect(await node.history()).toMatchObject({ state: 'promoted' });

    await expect(node.agent.assertion.discard(CG, NAME, node.opts)).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_REQUIRED' });

    expect(await node.history()).toMatchObject({ state: 'published', publishedUal: one.kaUal });
  });

  /** An update through the API takes the number of a share that waits: it stages content of its own, and then its version is confirmed. */
  const updateBeside = async (node: Node, share: Seal) => {
    await node.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
      contextGraphId: CG, shareOperationId: 'the-update', kaUal: share.kaUal, assertionVersion: share.assertionVersion,
      quads: [q('urn:report', 'urn:text', '"from the API"')], privateTripleCount: 0, publisherPeerId: 'peer', agentAddress: AUTHOR, timestamp: new Date(),
    });
    await node.store.deleteByPattern({ graph: META, subject: share.kaUal });
    await node.confirm({ ...share, merkleRoot: new Uint8Array(32).fill(7) });
  };
  it.each([30 * DAY, 0])('goes on from an update that did not name the asset and took the number of its share (time limit %i)', async (limit) => {
    const node = await open();
    node.agent.config.sharedMemoryTtlMs = limit;
    await node.create();
    await node.publish(await node.share('one'));
    await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
    const two = await node.share('two');
    expect(two.assertionVersion).toBe('2');
    await updateBeside(node, two);
    await expect(node.agent.assertion.pullFrom(CG, NAME, 'swm', node.opts)).rejects.toMatchObject({
      code: 'PULL_FROM_EMPTY_SOURCE', message: expect.stringContaining('the asset was published since'),
    });

    await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, { ...node.opts, onlyTell: true })).resolves.toBe(true);
    expect(await node.history()).toMatchObject({ state: 'promoted' });

    await node.create();

    expect(await node.history()).toMatchObject({ state: 'created', memoryLayer: 'WM', vmCurrentAssertion: '07'.repeat(32) });
    expect((await node.share('three')).assertionVersion).toBe('3');
  });

  /** `share` again after the expiry: it fails, and removes the completion marker on the way. */
  const shareAgain = async (node: Node) => {
    await expect(node.publisher.assertionPromote(CG, NAME, AUTHOR, node.opts)).rejects.toThrow();
    expect(await node.publisher.hasSwmShareComplete(CG, NAME, AUTHOR)).toBe(false);
  };

  const firstVersion = async (node: Node) => {
    await node.create();
    return node.share('one');
  };
  const newerThanPublished = async (node: Node) => {
    const one = await firstVersion(node);
    await node.publish(one);
    await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
    await node.share('two');
    return one;
  };
  /** Its share has the number of a version that an update published without the name. */
  const publishedBesideItsShare = async (node: Node) => {
    const one = await newerThanPublished(node);
    await updateBeside(node, { ...one, assertionVersion: '2' });
    return one;
  };
  it.each([
    { what: 'the first version', arrange: firstVersion, next: '1' },
    { what: 'a newer version than the published one', arrange: newerThanPublished, next: '2' },
    { what: 'a version whose number an update has taken', arrange: publishedBesideItsShare, next: '3' },
    { what: 'a version whose number an update has taken, while shares never expire', arrange: publishedBesideItsShare, next: '3', limit: 0 },
  ])('is usable wherever its release was cut short: $what', async ({ arrange, next, limit }) => {
    let twoStates = 0;
    for (const { again, oneStep } of [{ again: false, oneStep: true }, { again: true, oneStep: true }, { again: true, oneStep: false }]) {
      /** Releases the share on a node whose store goes away at this write, and uses the name again. */
      const cutAt = async (cut: number) => {
        const node = await open();
        // The record can have the old and the new state for a moment.
        const statesNow = async () => (await node.record()).filter(row => row.startsWith('state '));
        if (limit !== undefined) node.agent.config.sharedMemoryTtlMs = limit;
        const first = await arrange(node);
        if (limit === undefined) {
          later(31);
          await node.expire();
        }
        if (again) await shareAgain(node);
        // A store may not be able to replace the record in one step.
        if (!oneStep) Object.assign(node.store, { replaceSubject: undefined });
        let writes = 0;
        /** The writes that find both states. */
        const between: number[] = [];
        const names = ['insert', 'delete', 'deleteByPattern', 'deleteByPatternWithoutCount', 'dropGraph', ...(oneStep ? ['replaceSubject'] : [])];
        const spies = (names as Array<'insert'>).map((name) => {
          const original = (node.store[name] as (...args: unknown[]) => Promise<void>).bind(node.store);
          return vi.spyOn(node.store, name).mockImplementation(async (...args) => {
            if (++writes === cut) throw new Error('the store went away');
            const answer = await original(...args);
            if (cut === Infinity && (await statesNow()).length > 1) between.push(writes + 1);
            return answer;
          });
        });
        const released = await node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts).catch(() => false);
        for (const spy of spies) spy.mockRestore();

        const place = `write ${cut}, one step: ${oneStep}`;
        // Whoever asks for the state before a change would take "published" for a finished release, and the change
        // would be refused.
        const states = await statesNow();
        if (states.length > 1) twoStates += 1;
        if (states.includes('state "promoted"')) expect((await node.history())?.state, place).not.toBe('published');
        await node.create();
        const seal = await node.share('next');
        expect(seal, place).toMatchObject({ kaUal: first.kaUal, assertionVersion: next });
        expect(await node.history(), place).toMatchObject({ state: 'promoted', memoryLayer: 'SWM' });
        return { released, writes, between, onServer: sparqlEngineOf(node.store) === 'blazegraph' };
      };
      const { released, writes, between, onServer } = await cutAt(Infinity);
      expect(released).toBe(true);
      expect(writes).toBeGreaterThan(3);
      for (let cut = 1; cut <= writes; cut++) {
        // On a server each place takes seconds, so only every fourth, the last one and the first one with both states.
        if (!onServer || cut % 4 === 1 || cut === writes || cut === between[0]) expect((await cutAt(cut)).released, `write ${cut}, one step: ${oneStep}`).toBe(false);
      }
    }
    expect(twoStates).toBeGreaterThan(0);
  }, 600_000);

  it.each([1, 5])('does not lose the published version when opening its share again had stopped (%i rows of the seal were gone)', async (gone) => {
    const node = await open();
    const one = await firstVersion(node);
    // The seal is archived first. Then its active copy goes, one row after the other.
    const seal = contextGraphAssertionUri(CG, AUTHOR, NAME);
    const remove = node.store.deleteByPattern.bind(node.store);
    let removed = 0;
    const stopping = async (...[pattern, options]: Parameters<typeof remove>) => {
      if (pattern.graph === META && pattern.subject === seal && removed++ === gone) throw new Error('the store went away');
      return remove(pattern, options);
    };
    const spies = (['deleteByPattern', 'deleteByPatternWithoutCount'] as const)
      .map(name => vi.spyOn(node.store, name as 'deleteByPattern').mockImplementation(stopping));
    await expect(node.agent.assertion.pullFrom(CG, NAME, 'swm', node.opts)).rejects.toThrow('the store went away');
    for (const spy of spies) spy.mockRestore();
    // Another node publishes this very share.
    await node.confirm(one);

    await expect(node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts)).resolves.toMatchObject({ seeded: 1 });
    expect((await node.share('two')).assertionVersion).toBe('2');
  });

  it('is left with the same record by a store that cannot replace it in one step', async () => {
    const records = [];
    for (const oneStep of [true, false]) {
      const node = await open();
      await newerThanPublished(node);
      later(31);
      await node.expire();
      if (!oneStep) Object.assign(node.store, { replaceSubject: undefined });
      await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts)).resolves.toBe(true);
      records.push(await node.record());
    }
    expect(records[0]).toContain('state "published"');
    expect(records[1]).toEqual(records[0]);
  });

  it('is freed after the expired share was tried again', async () => {
    const node = await open();
    await node.create();
    await node.share('first');
    later(31);
    await node.expire();
    await shareAgain(node);

    await node.create();
    await node.share('second');
  });

  it('is freed when the asset had private content only, if its share was completed', async () => {
    for (const completed of [true, false]) {
      const node = await open();
      await node.create();
      await node.sharePrivate('first');
      later(31);
      await node.expire();
      if (!completed) await node.publisher.clearSwmShareComplete(CG, NAME, AUTHOR);
      await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts)).resolves.toBe(completed);
    }
  });

  it.each([true, false])('does not bring back private content of the expired share (with public content: %s)', async (withPublic) => {
    const node = await open();
    await node.create();
    if (withPublic) await node.write('first');
    const first = await node.sharePrivate('old secret');
    const privateGraph = node.publisher.privateStore.knowledgeAssetPrivateGraphUri(CG, createGraphKnowledgeAssetScope(first.kaUal, '1'));
    expect(await node.rows(privateGraph)).toEqual(['urn:secret "old secret"']);
    later(31);
    await node.expire();

    await node.create();
    const second = await node.share('second');

    expect(second).toMatchObject({ kaUal: first.kaUal, assertionVersion: '1', privateTripleCount: 0 });
    expect(await node.rows(privateGraph)).toEqual([]);
    expect(await node.history()).toMatchObject({ state: 'promoted', memoryLayer: 'SWM' });
  });

  it('is not freed by fetching private content only back, which sharing it again still allows', async () => {
    const node = await open();
    await node.create();
    await node.sharePrivate('the only copy');
    later(31);
    await node.expire();
    const pull = (layer: 'swm' | 'vm') => node.agent.assertion.pullFrom(CG, NAME, layer, node.opts);

    for (const layer of ['swm', 'vm'] as const) await expect(pull(layer)).rejects.toMatchObject({ code: 'KA_PROMOTE_RECOVERY_REQUIRED' });

    await node.publisher.assertionPromote(CG, NAME, AUTHOR, node.opts);
    await pull('swm');
    expect(await node.publisher.assertionQueryPrivate(CG, NAME, AUTHOR)).toMatchObject([{ object: '"the only copy"' }]);
  });

  it('is freed by fetching the published version, also when the newer share had private content only', async () => {
    const node = await open();
    await node.create();
    await node.publish(await node.share('one'));
    await node.agent.assertion.reopenEmpty(CG, NAME);
    await node.sharePrivate('two');
    later(31);
    await node.expire();
    await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, { ...node.opts, onlyTell: true })).resolves.toBe(true);
    expect(await node.history()).toMatchObject({ state: 'promoted' });

    await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);

    expect(await node.agent.assertion.query(CG, NAME, node.opts)).toMatchObject([{ object: '"one"' }]);
    expect(await node.publisher.assertionQueryPrivate(CG, NAME, AUTHOR)).toEqual([]);
  });

  it('is not freed when private content only is shared again after it expired, until that share expires', async () => {
    const node = await open();
    await node.create();
    await node.sharePrivate('first');
    later(31);
    await node.expire();

    await node.publisher.assertionPromote(CG, NAME, AUTHOR, node.opts);

    await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts)).resolves.toBe(false);
    await node.expire();
    await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts)).resolves.toBe(true);
  });

  describe('stays taken when', () => {
    const jobOf = (node: Node, seal: Seal) => kaVmPublishRequest({
      contextGraphId: CG, name: NAME, kaUal: seal.kaUal, reservedUal: seal.kaUal, assertionVersion: seal.assertionVersion,
    });
    const swmMeta = contextGraphSharedMemoryMetaUri(CG);
    const confirmed = (seal: Seal, root: string) => [
      q(seal.kaUal, `${DKG}status`, '"confirmed"', META), q(seal.kaUal, `${DKG}assertionVersion`, int(1), META),
      q(seal.kaUal, `${DKG}merkleRoot`, `"${root}"`, META),
    ];
    const pointer = (node: Node, root: string) => q(node.lifecycle, `${DKG}vmCurrentAssertion`, `"${root}"`, META);
    const [AB, CD] = ['ab', 'cd'].map(byte => byte.repeat(32)) as [string, string];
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
      ['two versions are confirmed', (node, seal) => node.store.insert([
        ...confirmed(seal, AB), q(seal.kaUal, `${DKG}merkleRoot`, `"${CD}"`, META)])],
      ['the record names a published version and none is confirmed', node => node.store.insert([pointer(node, AB)])],
      ['the record names two published versions', (node, seal) => node.store.insert([
        ...confirmed(seal, AB), pointer(node, AB), pointer(node, CD)])],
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
      ['the transaction of a publish without a job is still open', (node, seal) => node.store.insert([
        q('urn:tx', 'urn:dkg:local:unconfirmed-publishes:ual', `"${seal.kaUal}"`, 'urn:dkg:local:unconfirmed-publishes'),
        q('urn:tx', 'urn:dkg:local:unconfirmed-publishes:record', `"${Buffer.from(JSON.stringify(
          { txHash: '0x01', signedAtMs: Date.now(), request: { kaUal: seal.kaUal } })).toString('base64url')}"`, 'urn:dkg:local:unconfirmed-publishes')])],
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

  it('stays taken while a publish of it runs', async () => {
    const node = await open();
    await node.create();
    await node.share('first');
    later(31);
    await node.expire();
    const during: boolean[] = [];
    Object.assign(node.agent, {
      admitConfirmedCatalogPublicationV1: () => false,
      resolveFinalizedAssertionPublishAuthor: async () => AUTHOR,
    });
    const query = node.store.query.bind(node.store);
    vi.spyOn(node.store, 'query').mockImplementation(async (sparql, options) => {
      if (options?.source === 'agent.vmPublish.seal') during.push(await node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts));
      return query(sparql, options);
    });

    await expect(node.agent.publishFromFinalizedAssertion(CG, NAME)).rejects.toThrow('No quads in shared memory');

    expect(during).toEqual([false]);
    await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts)).resolves.toBe(true);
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

  it('keeps its new share when a member with a longer time limit still serves the expired one', async () => {
    const node = await open();
    await node.create();
    const first = await node.share('first');
    const all = async (graph: string) => {
      const result = await node.store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
      return result.type === 'quads' ? result.quads.map(quad => ({ ...quad, graph })) : [];
    };
    const servedMeta = await all(contextGraphSharedMemoryMetaUri(CG));
    const servedData = await all(node.layerGraph(first, MemoryLayer.SharedWorkingMemory));
    const member: Omit<SwmSyncHarnessOptions, 'store' | 'served'> & { servedMeta: Quad[] } = {
      ctx: { operationId: 'test', operationName: 'sync' } as never, contextGraphId: CG, servedMeta,
      fetchPage: async ({ phase }, page) => phase === 'data' ? { ...page, quads: servedData, nextOffset: servedData.length } : page,
    };
    // The member's copy is complete: a node without the asset takes it.
    const newcomer = await open();
    await makeSwmSyncHarness({ ...member, store: newcomer.store }).run();
    expect(await newcomer.rows(node.layerGraph(first, MemoryLayer.SharedWorkingMemory))).toEqual(['urn:text "first"']);

    later(31);
    await node.expire();
    await node.create();
    const second = await node.share('second');
    expect(second).toMatchObject({ kaUal: first.kaUal, assertionVersion: '1' });
    await makeSwmSyncHarness({ ...member, store: node.store }).run();
    await node.expire();

    expect(await node.rows(node.layerGraph(second, MemoryLayer.SharedWorkingMemory))).toEqual(['urn:text "second"']);
    expect(await node.history()).toMatchObject({ state: 'promoted', memoryLayer: 'SWM' });
  });

  it.each([undefined, 'reports'])('learns from the member that published it (sub-graph: %s)', async (subGraphName) => {
    const node = await open(subGraphName);
    const curator = new OxigraphStore();
    stores.push(curator);
    await node.create();
    const first = await node.share('first');
    await sync(node.store, quads => curator.insert(quads));
    await applyPublishedNamedKaVmLifecycle(curator, node.publishedAs(first));
    const shared = await node.record();
    const syncWithCurator = async () => {
      await sync(curator, quads => node.agent.insertSyncedQuadsAndInvalidateListCache(quads));
      await node.agent.workLifetime.drain();
    };

    // The member's word alone is not enough.
    await syncWithCurator();
    expect(await node.record()).toEqual(shared);

    await node.confirm(first);
    await syncWithCurator();
    const published = await node.record();
    expect(await node.history()).toMatchObject({ state: 'published', memoryLayer: 'VM', status: 'vm-confirmed', publishedUal: first.kaUal });
    expect(published.filter(row => /^(state|memoryLayer) /.test(row))).toEqual(['memoryLayer "VM"', 'state "published"']);

    await syncWithCurator();
    expect(await node.record()).toEqual(published);
    // The next version can follow.
    await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
    expect((await node.share('second')).assertionVersion).toBe('2');
  });

  it('keeps the rest of the page when an asset cannot be marked as published now', async () => {
    const node = await open();
    const curator = new OxigraphStore();
    stores.push(curator);
    await node.create();
    const first = await node.share('first');
    await sync(node.store, quads => curator.insert(quads));
    await applyPublishedNamedKaVmLifecycle(curator, node.publishedAs(first));
    await node.confirm(first);
    const syncWithCurator = async () => {
      await sync(curator, quads => node.agent.insertSyncedQuadsAndInvalidateListCache(quads));
      await node.agent.workLifetime.drain();
    };

    const failing = vi.spyOn(node.agent, 'publishedNamedKaVmLifecycleWriter').mockRejectedValueOnce(new Error('store is busy'));
    await syncWithCurator();
    expect(failing).toHaveBeenCalledOnce();
    expect(await node.history()).toMatchObject({ state: 'promoted' });

    await syncWithCurator();
    expect(await node.history()).toMatchObject({ state: 'published' });
  });

  it('comes back whole after the store was lost, wherever the first sync was cut short', async () => {
    const before = await open();
    const member = new OxigraphStore();
    stores.push(member);
    await before.create();
    await before.share('first');
    await sync(before.store, quads => member.insert(quads));

    /** A node without a store gets its record back; its first sync ends after `cut` rows of a write. */
    const getBack = async (cut: number) => {
      const node = await open();
      const insert = node.store.insert.bind(node.store);
      const interrupted = vi.spyOn(node.store, 'insert').mockImplementation(async (quads) => {
        await insert(quads.slice(0, cut));
        if (quads.length > cut) throw new Error('the store went away');
      });
      const take = (quads: Quad[]) => node.agent.insertSyncedQuadsAndInvalidateListCache(quads);
      const whole = await sync(member, take).then(() => true, () => false);
      interrupted.mockRestore();
      if (!whole) await sync(member, take);
      return { whole, record: await node.record() };
    };
    const { whole, record } = await getBack(Number.POSITIVE_INFINITY);
    expect(whole).toBe(true);
    expect(record).toEqual(expect.arrayContaining(['state "promoted"', 'memoryLayer "SWM"', expect.stringMatching(/^wmCurrentAssertion /)]));

    let cuts = 0;
    for (; ; cuts++) {
      const again = await getBack(cuts + 1);
      expect(again.record, `cut after row ${cuts + 1}`).toEqual(record);
      if (again.whole) break;
    }
    expect(cuts).toBeGreaterThan(20);
  });

  it('comes back with its events when a page ends between them and the record', async () => {
    // They all have the same time here, so a store may give them in any order.
    const eventsOf = async (node: Node) => [...(await node.history()).events].sort((a, b) => a.type.localeCompare(b.type));
    const before = await open();
    await before.create();
    await before.share('first');
    const pages: Quad[][] = [];
    await sync(before.store, async quads => { pages.push(quads); });
    const [page] = pages;
    const subjects = [...new Set(page!.map(quad => quad.subject))];
    for (let cut = 1; cut < subjects.length; cut++) {
      const node = await open();
      const first = new Set(subjects.slice(0, cut));
      await node.agent.insertSyncedQuadsAndInvalidateListCache(page!.filter(quad => first.has(quad.subject)));
      // Every sync cuts its pages in the same place, so the rest never comes together with the record.
      await node.agent.insertSyncedQuadsAndInvalidateListCache(page!.filter(quad => !first.has(quad.subject)));
      expect(await eventsOf(node), `cut after ${cut} subjects`).toEqual(await eventsOf(before));
    }
  });

  describe('and its row in the list of the author', () => {
    const author = AUTHOR.toLowerCase() as EvmAddressV1;
    const rowOf = (seal: Seal, sharedAt = Date.now()) => ({
      assertionCoordinate: NAME, assertionVersion: seal.assertionVersion, kaUal: seal.kaUal, sharedAt: `${sharedAt}`,
    }) as SwmAuthorInventoryRowV1;
    /** Whether the row can leave the list now. */
    const canGo = async ({ store, publisher, agent }: Node, row: SwmAuthorInventoryRowV1, sharedMemoryTtlMs?: number) => {
      const rows = expiredInventoryRowsV1({
        store, publisher, writeLocks: new Map(), sharedMemoryTtlMs, hasOpenPublish: kaUal => hasOpenPublish(agent, kaUal),
      }, CG as ContextGraphIdV1, author);
      return rows !== undefined && rows.isDue(row) && await rows.isGone(row);
    };
    const expired = async () => {
      const node = await open();
      await node.create();
      const seal = await node.share('first');
      const row = rowOf(seal);
      later(31);
      await expect(node.expire()).resolves.toBe(1);
      return { node, seal, row };
    };

    it('goes once the clean-up has removed the share, also after the name was used for something else', async () => {
      const node = await open();
      await node.create();
      const row = rowOf(await node.share('first'));
      expect(await canGo(node, row)).toBe(false);
      later(31);
      // The time is up, and the clean-up has not come by yet.
      expect(await canGo(node, row)).toBe(false);
      await expect(node.expire()).resolves.toBe(1);
      expect(await canGo(node, row)).toBe(true);

      await node.create();
      await node.write('a new draft');
      expect(await canGo(node, row)).toBe(true);
    });

    it('stays on a node where nothing expires, or where the limit is longer', async () => {
      const { node, row } = await expired();
      expect(await canGo(node, row, 0)).toBe(false);
      expect(await canGo(node, row, 40 * DAY)).toBe(false);
      expect(await canGo(node, row, 30 * DAY)).toBe(true);
    });

    it('stays when the asset was shared again', async () => {
      const { node, row } = await expired();
      await node.create();
      const again = await node.share('first');
      expect(again).toMatchObject({ kaUal: row.kaUal, assertionVersion: row.assertionVersion });
      expect(await canGo(node, row)).toBe(false);
    });

    it('stays while the store cannot answer', async () => {
      const { node, row } = await expired();
      vi.spyOn(node.store, 'query').mockRejectedValueOnce(new Error('the store is busy'));
      await expect(canGo(node, row)).rejects.toThrow('the store is busy');
      expect(await canGo(node, row)).toBe(true);
    });

    it('stays while a publish of the asset is queued', async () => {
      const { node, seal, row } = await expired();
      const queue = new TripleStoreAsyncLiftPublisher(node.store);
      await queue.enqueueKnowledgeAssetVmPublish({
        ...kaVmPublishRequest({ contextGraphId: CG, name: NAME, kaUal: seal.kaUal, reservedUal: seal.kaUal, assertionVersion: seal.assertionVersion }),
        agentAddress: AUTHOR,
      });
      expect(await canGo(node, row)).toBe(false);
    });

    it('stays while a publish of the asset runs, and while its transaction is open', async () => {
      const { node, seal, row } = await expired();
      await whileVmPublishRuns(node.publisher, assertionLifecycleWriteLockKey(CG, NAME, AUTHOR), async () => {
        expect(await canGo(node, row)).toBe(false);
      });
      expect(await canGo(node, row)).toBe(true);

      const records = 'urn:dkg:local:unconfirmed-publishes';
      const record = Buffer.from(JSON.stringify({ txHash: '0x01', signedAtMs: START, request: { kaUal: seal.kaUal } })).toString('base64url');
      await node.store.insert([
        q(`${records}:0x01`, `${records}:ual`, `"${seal.kaUal}"`, records), q(`${records}:0x01`, `${records}:record`, `"${record}"`, records),
      ]);
      expect(await canGo(node, row)).toBe(false);
      await node.store.dropGraph(records);
      expect(await canGo(node, row)).toBe(true);
    });

    it('stays for a share in the form of an older version, which never expires', async () => {
      const { node, seal, row } = await expired();
      await node.store.insert([q('urn:report', 'urn:text', '"first"', node.layerGraph(seal, MemoryLayer.SharedWorkingMemory))]);
      expect(await canGo(node, row)).toBe(false);
    });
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
