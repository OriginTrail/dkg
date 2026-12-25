// SPDX-License-Identifier: Apache-2.0

/**
 * A confirmed publish leaves exactly one record of the asset, also when the periodic look at the chain
 * has recorded it between the mint and the publish's own write. Real publisher and in-memory store over
 * the mock chain; the record of the periodic look is written here with the generator that it uses.
 */
import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, TypedEventBus, contextGraphMetaUri, createGraphKnowledgeAssetScope,
  generateEd25519Keypair, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import {
  OxigraphStore, UnsupportedTripleStoreCapabilityError, resolveGraphScopedOrLegacyMetadata, type Quad,
} from '@origintrail-official/dkg-storage';
import { DKGPublisher, generateGraphKnowledgeAssetMetadata, writeMaterializedVersion } from '../src/index.js';
import type { PrecomputedPublishAttestation } from '../src/publisher.js';
import { buildSeal, mockSealCtx } from './_helpers/seal.js';

const AUTHOR = new ethers.Wallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const CG = '42';
const META = contextGraphMetaUri(CG);
const DKG = 'http://dkg.io/ontology/';
const ASSET: Quad = { subject: 'urn:asset', predicate: 'http://schema.org/name', object: '"published"', graph: '' };
const TX_HASH = `0x${'ab'.repeat(32)}`;

async function fixture() {
  const store = new OxigraphStore();
  await store.insert([{
    subject: `did:dkg:context-graph:${CG}`, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
    object: 'https://dkg.network/ontology#ContextGraph', graph: META,
  }]);
  const seal = await buildSeal({
    quads: [ASSET], author: AUTHOR, contextGraphId: CG, ctx: mockSealCtx(),
  }) as PrecomputedPublishAttestation & { reservedKaId: bigint };
  const { ual } = createGraphKnowledgeAssetScope(
    `did:dkg:mock:31337/${AUTHOR.address.toLowerCase()}/${seal.reservedKaId & ((1n << 96n) - 1n)}`, 1,
  );
  const vmGraph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 1));

  const chain = new MockChainAdapter('mock:31337', AUTHOR.address);
  chain.minimumRequiredSignatures = 0;
  // What happens on this node between the mint and the publish's own write.
  let afterMint = async () => {};
  const create = chain.createKnowledgeAssets.bind(chain);
  chain.createKnowledgeAssets = async params => {
    const minted = { ...await create(params), txHash: TX_HASH };
    await afterMint();
    return minted;
  };
  const publisher = new DKGPublisher({ store, chain, eventBus: new TypedEventBus(),
    keypair: await generateEd25519Keypair(), publisherPrivateKey: AUTHOR.privateKey, publisherNodeIdentityId: 1n });

  const recordOfPeriodicLook = () => store.insert([{ ...ASSET, graph: vmGraph }, ...generateGraphKnowledgeAssetMetadata({
    ual, contextGraphId: CG, merkleRoot: seal.expectedMerkleRoot, assertionVersion: 1, assertionGraph: vmGraph,
    publicTripleCount: 1, privateTripleCount: 0, publisherPeerId: 'chain-finalized-reconcile-v1', accessPolicy: 'public',
    authorAddress: AUTHOR.address, timestamp: new Date(0),
  }, { status: 'confirmed', confirmation: { kind: 'finalized-materialization',
    provenance: { batchId: seal.reservedKaId, materializedVersion: { blockNumber: 500, txIndex: 0 } } } })]);

  return {
    store, ual, vmGraph, recordOfPeriodicLook,
    betweenMintAndWrite: (step: () => Promise<void>) => { afterMint = step; },
    publish: () => publisher.publish({
      contextGraphId: CG, onChainContextGraphId: CG, publishContextGraphId: CG, quads: [ASSET], publisherPeerId: 'peer-own',
      accessPolicy: 'ownerOnly', contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: ual, assertionVersion: 1,
      publicTripleCount: 1, privateTripleCount: 0, precomputedAttestation: seal,
      v10ACKProvider: async () => [{ peerId: 'peer-core', signatureR: new Uint8Array(32), signatureVS: new Uint8Array(32), nodeIdentityId: 1n }],
    }),
    /** The record's rows as sorted "field value" lines. */
    record: async () => {
      const rows = await store.query(`SELECT ?p ?o WHERE { GRAPH <${META}> { <${ual}> ?p ?o } }`);
      if (rows.type !== 'bindings') throw new Error('expected rows');
      return rows.bindings.map(row => `${row['p']!.split(/[/#]/).at(-1)} ${row['o']}`).sort();
    },
    /** The lookup that every query for the asset starts with. */
    lookup: async () => (await resolveGraphScopedOrLegacyMetadata(store, ual, async () => null, { source: 'test' })).kind,
  };
}

const fields = (record: string[]) => record.map(row => row.split(' ')[0]!);

function expectOwnRecord(record: string[]) {
  expect(new Set(fields(record)).size).toBe(record.length);
  expect(record).toEqual(expect.arrayContaining([
    'publisherPeerId "peer-own"', 'accessPolicy "ownerOnly"', 'status "confirmed"',
    'confirmationKind "transaction"', `transactionHash "${TX_HASH}"`,
  ]));
}

describe('the record of an asset that this node has just published', () => {
  it.each<[string, (f: Awaited<ReturnType<typeof fixture>>) => void]>([
    ['in one store update', () => {}],
    ['on a store without such updates', ({ store }) => {
      store.replaceSubject = async () => { throw new UnsupportedTripleStoreCapabilityError('replaceSubject', 'test'); };
    }],
  ])('replaces the one of the periodic look at the chain, %s', async (_, prepare) => {
    const f = await fixture();
    prepare(f);
    f.betweenMintAndWrite(async () => {
      await f.recordOfPeriodicLook();
      expect(await f.record()).toContain('publisherPeerId "chain-finalized-reconcile-v1"');
    });

    await expect(f.publish()).resolves.toMatchObject({ status: 'confirmed', ual: f.ual });

    expectOwnRecord(await f.record());
    expect(await f.lookup()).toBe('graph');
    expect(await f.store.countQuads(f.vmGraph)).toBe(1);
  });

  it('has the same fields when nothing was recorded before', async () => {
    const first = await fixture();
    const second = await fixture();
    second.betweenMintAndWrite(second.recordOfPeriodicLook);
    await first.publish();
    await second.publish();

    expectOwnRecord(await first.record());
    expect(fields(await second.record())).toEqual(fields(await first.record()));
  });

  it('stays the whole earlier one when the store stops at the replacement', async () => {
    const f = await fixture();
    let before: string[] = [];
    f.betweenMintAndWrite(async () => {
      await f.recordOfPeriodicLook();
      before = await f.record();
      const replaceSubject = f.store.replaceSubject.bind(f.store);
      f.store.replaceSubject = async (graph, subject, quads, options) => {
        if (subject === f.ual) throw new Error('stopped');
        return replaceSubject(graph, subject, quads, options);
      };
    });

    await expect(f.publish()).rejects.toThrow('stopped');

    expect(await f.record()).toEqual(before);
    expect(await f.lookup()).toBe('graph');
  });

  it('leaves the rows of other subjects in the same graph alone', async () => {
    const f = await fixture();
    const other = `${f.ual}0`;
    await writeMaterializedVersion(f.store, META, other, { blockNumber: 7, txIndex: 0 });
    f.betweenMintAndWrite(f.recordOfPeriodicLook);
    await f.publish();

    await expect(f.store.query(`ASK { GRAPH <${META}> { <${other}> <${DKG}materializedVersion> "7:0" } }`))
      .resolves.toMatchObject({ value: true });
  });
});
