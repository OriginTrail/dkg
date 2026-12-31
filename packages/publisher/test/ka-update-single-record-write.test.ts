// SPDX-License-Identifier: Apache-2.0

/** An update replaces the asset's record in one store update, so a stop never leaves a record with two versions. */
import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import { GRAPH_KA_CONTENT_SCOPE_VERSION, TypedEventBus, contextGraphMetaUri, generateEd25519Keypair } from '@origintrail-official/dkg-core';
import { OxigraphStore, UnsupportedTripleStoreCapabilityError } from '@origintrail-official/dkg-storage';
import { DKGPublisher } from '../src/index.js';
import { buildUpdateSeal, mockSealCtx } from './_helpers/seal.js';
import { allRows } from './_helpers/published-asset.js';

const AUTHOR = new ethers.Wallet(`0x${'42'.repeat(32)}`);
const CG = 'one-record';
const META = contextGraphMetaUri(CG);
const UAL = `did:dkg:mock:31337/${AUTHOR.address.toLowerCase()}/7`;
const KA_ID = (BigInt(AUTHOR.address) << 96n) | 7n;
const content = (value: string) => [{ subject: 'urn:test:entity', predicate: 'urn:test:value', object: `"${value}"`, graph: '' }];

async function publishedOnce() {
  const store = new OxigraphStore();
  const publisher = new DKGPublisher({
    store, chain: new NoChainAdapter(), eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair(), publisherAddress: AUTHOR.address,
  });
  const envelope = { contextGraphId: CG, contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: UAL, publicTripleCount: 1, privateTripleCount: 0 };
  await publisher.publish({ ...envelope, quads: content('one'), publisherPeerId: 'peer', assertionVersion: 1 });
  const record = async () => (await allRows(store)).filter(row => row.graph === META && row.subject === UAL);
  return {
    store, record,
    versions: async () => (await record()).filter(row => row.predicate.endsWith('/assertionVersion')).map(row => /\d+/.exec(row.object)![0]),
    update: async () => publisher.update(KA_ID, {
      ...envelope, quads: content('two'), assertionVersion: 2,
      precomputedUpdateAttestation: await buildUpdateSeal({ kaId: KA_ID, quads: content('two'), author: AUTHOR, ctx: mockSealCtx() }),
    }),
  };
}

describe('the record of an updated asset', () => {
  it('stays whole when the store stops at its replacement, and names the new version after the next try', async () => {
    const { store, record, versions, update } = await publishedOnce();
    const before = await record();
    expect(await versions()).toEqual(['1']);
    const replaceSubject = store.replaceSubject.bind(store);
    store.replaceSubject = async (graph, subject, quads, options) => {
      if (subject === UAL) throw new Error('stopped');
      return replaceSubject(graph, subject, quads, options);
    };
    await expect(update()).rejects.toThrow('stopped');
    expect(await record()).toEqual(before);

    store.replaceSubject = replaceSubject;
    await update();
    expect(await versions()).toEqual(['2']);
  });

  it('is replaced on a store without single updates as well', async () => {
    const { store, versions, update } = await publishedOnce();
    store.replaceSubject = async () => { throw new UnsupportedTripleStoreCapabilityError('replaceSubject', 'test'); };
    await update();
    expect(await versions()).toEqual(['2']);
  });
});
