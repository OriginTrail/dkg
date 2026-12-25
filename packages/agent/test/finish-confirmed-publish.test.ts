// SPDX-License-Identifier: Apache-2.0

/**
 * A publish was confirmed, but the node stopped before it marked the asset as published. The missing step is run later,
 * and only for the very version that the node has a confirmed record of. Real agent, publisher and store, no chain.
 */
import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  ASSERTION_SEAL_PREDICATES, MemoryLayer, assertionLifecycleUri, contextGraphAssertionUri, contextGraphMetaUri, contextGraphSubGraphUri,
  createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import {
  SWM_SHARE_COMPLETE_PRED, assertionLifecycleWriteLockKey, generateGraphKnowledgeAssetMetadata, withKeyedLocks,
} from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { finishConfirmedPublish } from '../src/finish-confirmed-publish.js';
import { createPublishedNamedKaVmLifecycleWriter } from '../src/named-ka-vm-lifecycle.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';
import { createPromotionAgentForTest } from './_helpers/promotion-agent.js';

const CG = 'confirmed-not-marked';
const NAME = 'asset';
const META = contextGraphMetaUri(CG);
const DKG = 'http://dkg.io/ontology/';
const WALLET = new ethers.Wallet(`0x${'42'.repeat(32)}`);
const integer = (value: number | string) => `"${value}"^^<http://www.w3.org/2001/XMLSchema#integer>`;

class Chain extends MockChainAdapter {
  constructor() { super('mock:31337', WALLET.address); }
  override async getEvmChainId() { return 31337n; }
  override async getKnowledgeAssetsLifecycleAddress() { return `0x${'11'.repeat(20)}`; }
}

async function startAgent(subGraphName?: string) {
  const store = new OxigraphStore();
  const { agent } = await createPromotionAgentForTest(store, { agentAddress: WALLET.address, peerId: 'peer', chain: new Chain() });
  Object.assign(agent, {
    kaNumberAllocator: makeTestKaNumberAllocator(), writeLocks: new Map(), reconciledKaAuthors: new Set(), localAgents: new Map(),
    publishedNamedKaVmLifecycleWriter: createPublishedNamedKaVmLifecycleWriter({
      updateStore: store, fallbackStore: store, executeMutation: async operation => operation(),
    }),
  });
  if (subGraphName) {
    const subject = contextGraphSubGraphUri(CG, subGraphName);
    await store.insert([
      { graph: META, subject, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: `${DKG}SubGraph` },
      { graph: META, subject, predicate: 'http://schema.org/name', object: `"${subGraphName}"` },
      { graph: META, subject, predicate: `${DKG}createdBy`, object: 'did:dkg:agent:test' },
    ]);
  }
  const lifecycle = assertionLifecycleUri(CG, WALLET.address, NAME, subGraphName);
  const rows = async (): Promise<Quad[]> => {
    const result = await store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } }');
    if (result.type !== 'bindings') throw new Error('expected rows');
    return result.bindings.map(row => ({ graph: row.g!, subject: row.s!, predicate: row.p!, object: row.o! }));
  };
  return {
    agent, store, lifecycle,
    everything: async () => (await rows()).map(row => JSON.stringify([row.graph, row.subject, row.predicate, row.object])).sort(),
    /** The values of one field of the asset's lifecycle record. */
    values: async (predicate: string) => (await rows()).filter(row => row.graph === META && row.subject === lifecycle && row.predicate === predicate).map(row => row.object),
    replace: async (subject: string, predicate: string, objects: string[]) => {
      await store.deleteByPattern({ graph: META, subject, predicate });
      await store.insert(objects.map(object => ({ graph: META, subject, predicate, object })));
    },
    /** Seal and share one version, and leave what its confirmed publish leaves before the last step. */
    confirm: async (value: string) => {
      const content = [{ subject: 'urn:test:entity', predicate: 'urn:test:value', object: `"${value}"`, graph: '' }];
      await agent.assertion.write(CG, NAME, content, { subGraphName });
      const seal = await agent.assertion.finalize(CG, NAME, {
        subGraphName, authorAgentAddress: WALLET.address,
        authorSignTypedData: async ({ domain, types, message }: { domain: ethers.TypedDataDomain; types: Record<string, ethers.TypedDataField[]>; message: Record<string, unknown> }) => {
          const signature = ethers.Signature.from(await WALLET.signTypedData(domain, types, message));
          return { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) };
        },
      }) as { kaUal: string; assertionVersion: string; reservedKaId: bigint; merkleRoot: Uint8Array };
      await agent.assertion.promote(CG, NAME, { subGraphName });
      const scope = createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion);
      const [vmGraph, sharedGraph] = [MemoryLayer.VerifiableMemory, MemoryLayer.SharedWorkingMemory]
        .map(layer => knowledgeAssetLayerGraphUri(CG, layer, scope, subGraphName)) as [string, string];
      await store.dropGraph(vmGraph);
      await store.deleteByPattern({ graph: META, subject: seal.kaUal });
      await store.insert([...content.map(quad => ({ ...quad, graph: vmGraph })), ...generateGraphKnowledgeAssetMetadata({
        ual: seal.kaUal, contextGraphId: CG, subGraphName, assertionVersion: seal.assertionVersion, assertionGraph: vmGraph, merkleRoot: seal.merkleRoot,
        publicTripleCount: 1, privateTripleCount: 0, publisherPeerId: 'peer', accessPolicy: 'public', timestamp: new Date(0),
      }, { status: 'confirmed', confirmation: { kind: 'finalized-materialization',
        provenance: { batchId: seal.reservedKaId, materializedVersion: { blockNumber: 1, txIndex: 0 } } } })]);
      await store.dropGraph(sharedGraph);
      return { ual: seal.kaUal, root: ethers.hexlify(seal.merkleRoot).slice(2), sharedGraph };
    },
  };
}

/** One version, confirmed but not marked. */
async function confirmedOnce() {
  const node = await startAgent();
  await node.agent.assertion.create(CG, NAME);
  const first = await node.confirm('one');
  expect(await node.values(`${DKG}state`)).toEqual(['"promoted"']);
  expect(await node.values(SWM_SHARE_COMPLETE_PRED)).toHaveLength(1);
  return { ...node, first };
}

describe('a confirmed publish that was not marked', () => {
  it('is marked once: published, with its pointer, and without the mark of a share', async () => {
    const { agent, values, everything, first } = await confirmedOnce();
    expect(await agent.finishConfirmedPublish(CG, NAME)).toBe(true);
    expect(await agent.assertion.history(CG, NAME)).toMatchObject({ state: 'published', memoryLayer: 'VM', vmCurrentAssertion: first.root });
    expect(await values(`${DKG}publishedUal`)).toEqual([`"${first.ual}"`]);
    expect(await values(SWM_SHARE_COMPLETE_PRED)).toEqual([]);

    const finished = await everything();
    expect(await agent.finishConfirmedPublish(CG, NAME)).toBe(false);
    expect(await everything()).toEqual(finished);
  });

  it('keeps the line of versions when it was an update, and the next version follows on it', async () => {
    const { agent, values, confirm, first } = await confirmedOnce();
    expect(await agent.finishConfirmedPublish(CG, NAME)).toBe(true);
    await agent.assertion.reopenEmpty(CG, NAME);
    const second = await confirm('two');
    expect(await values(`${DKG}vmCurrentAssertion`)).toEqual([`"${first.root}"`]);

    expect(await agent.finishConfirmedPublish(CG, NAME)).toBe(true);
    expect(await values(`${DKG}vmCurrentAssertion`)).toEqual([`"${second.root}"`]);
    expect(await values('http://www.w3.org/ns/prov#wasRevisionOf')).toEqual([expect.stringMatching(new RegExp(`#assertion-${first.root}$`))]);
    expect(await agent.assertion.reopenEmpty(CG, NAME)).toEqual({ kaUal: first.ual, assertionVersion: '2' });
  });

  it('is marked in its own sub-graph', async () => {
    const { agent, store, values, confirm } = await startAgent('notes');
    await agent.assertion.create(CG, NAME, { subGraphName: 'notes' });
    const { root } = await confirm('one');
    const host = {
      store, writeLocks: agent.writeLocks, stampPublishedLifecycle: agent.publishedNamedKaVmLifecycleWriter, forgetTransactions: async () => {},
    };
    const asset = { contextGraphId: CG, name: NAME, agentAddress: WALLET.address };
    expect(await finishConfirmedPublish(host, asset)).toBe(false);
    expect(await finishConfirmedPublish(host, { ...asset, subGraphName: 'notes' })).toBe(true);
    expect(await values(`${DKG}vmCurrentAssertion`)).toEqual([`"${root}"`]);
  });

  it('is marked by the next call when the store fails at the last write', async () => {
    const { agent } = await confirmedOnce();
    const mark = agent.publishedNamedKaVmLifecycleWriter;
    agent.publishedNamedKaVmLifecycleWriter = async () => { throw new Error('store is busy'); };
    await expect(agent.finishConfirmedPublish(CG, NAME)).rejects.toThrow('store is busy');
    agent.publishedNamedKaVmLifecycleWriter = mark;
    expect(await agent.finishConfirmedPublish(CG, NAME)).toBe(true);
    expect((await agent.assertion.history(CG, NAME)).state).toBe('published');
  });

  it('waits for a change of the asset that is under way, and then looks at what that left', async () => {
    const { agent, everything, replace, lifecycle } = await confirmedOnce();
    let finish!: Promise<boolean>;
    await withKeyedLocks(agent.writeLocks, [assertionLifecycleWriteLockKey(CG, NAME, WALLET.address)], async () => {
      const before = await everything();
      finish = agent.finishConfirmedPublish(CG, NAME);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(await everything()).toEqual(before);
      await replace(lifecycle, `${DKG}state`, ['"created"']);
    });
    expect(await finish).toBe(false);
  });

  type Confirmed = Awaited<ReturnType<typeof confirmedOnce>>;
  const seal = contextGraphAssertionUri(CG, WALLET.address, NAME);
  it.each<[string, (node: Confirmed) => Promise<void>]>([
    ['content is left in shared memory', ({ store, first }) => store.insert([{ graph: first.sharedGraph, subject: 'urn:test:left', predicate: 'urn:test:p', object: '"1"' }])],
    ['the confirmed record has another root', ({ replace, first }) => replace(first.ual, `${DKG}merkleRoot`, [`"0x${'ee'.repeat(32)}"`])],
    ['the confirmed record has another version', ({ replace, first }) => replace(first.ual, `${DKG}assertionVersion`, [integer(2)])],
    ['the record is not confirmed', ({ replace, first }) => replace(first.ual, `${DKG}status`, ['"tentative"'])],
    ['the record belongs to another sub-graph', async ({ replace, first }) => {
      await replace(first.ual, `${DKG}subGraphName`, ['"notes"']);
      await replace(first.ual, `${DKG}assertionGraph`, [first.sharedGraph.replace('/_shared_memory', '/notes/_verifiable_memory')]);
    }],
    ['there is no record', async ({ store, first }) => { await store.deleteByPattern({ graph: META, subject: first.ual }); }],
    ['the reservation names another asset', ({ replace, lifecycle, first }) => replace(lifecycle, `${DKG}reservedUal`, [`"${first.ual.replace(/\d+$/, '999')}"`])],
    ['the asset has two states', ({ replace, lifecycle }) => replace(lifecycle, `${DKG}state`, ['"promoted"', '"created"'])],
    ['the asset has no seal', async ({ store }) => { await store.deleteByPattern({ graph: META, subject: seal }); }],
    ['the seal cannot be read', ({ replace }) => replace(seal, ASSERTION_SEAL_PREDICATES.ASSERTION_MERKLE_ROOT, ['"no root"'])],
  ])('is left as it is when %s', async (_what, change) => {
    const node = await confirmedOnce();
    await change(node);
    const before = await node.everything();
    expect(await node.agent.finishConfirmedPublish(CG, NAME)).toBe(false);
    expect(await node.everything()).toEqual(before);
  });
});
