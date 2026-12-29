// SPDX-License-Identifier: Apache-2.0
/** What the chain adapter is told about the wallet for a publish: configured, or proposed by the node itself. */
import { describe, expect, it } from 'vitest';
import { MockChainAdapter, type OnChainPublishResult, type V10PublishParams } from '@origintrail-official/dkg-chain';
import { TypedEventBus, generateEd25519Keypair } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { DKGPublisher, type DKGPublisherConfig } from '../src/index.js';
import { mockChainStubACKProvider } from './_helpers/acks.js';
import { mockSealCtx, wrapPublisherForTest } from './_helpers/seal.js';

const wallet = ethers.Wallet.createRandom();

class CapturingChain extends MockChainAdapter {
  params?: V10PublishParams;

  constructor() {
    super('mock:31337', wallet.address);
    this.seedIdentity(wallet.address, 7n);
    this.minimumRequiredSignatures = 1;
  }

  async signMessageAs(_address: string, hash: Uint8Array) {
    const { r, yParityAndS } = ethers.Signature.from(await wallet.signMessage(hash));
    return { r: ethers.getBytes(r), vs: ethers.getBytes(yParityAndS) };
  }

  override async createKnowledgeAssets(params: V10PublishParams): Promise<OnChainPublishResult> {
    this.params = params;
    return super.createKnowledgeAssets(params);
  }
}

async function publish(
  config: Partial<DKGPublisherConfig>, options: { onBeforeBroadcast?: () => void } = {},
): Promise<V10PublishParams> {
  const chain = new CapturingChain();
  const publisher = wrapPublisherForTest(new DKGPublisher({
    store: new OxigraphStore(), chain, eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair(),
    publisherNodeIdentityId: 7n, ...config,
  }), {
    author: wallet,
    ctx: mockSealCtx({ chainId: await chain.getEvmChainId(), kav10Address: await chain.getKnowledgeAssetsLifecycleAddress() }),
    v10ACKProvider: mockChainStubACKProvider(),
  });
  const result = await publisher.publish({
    contextGraphId: '1',
    quads: [{ subject: 'urn:test:a', predicate: 'http://schema.org/name', object: '"A"', graph: 'did:dkg:context-graph:1' }],
    ...options,
  });
  expect(result.status).toBe('confirmed');
  expect(chain.params!.publisherAddress).toBe(wallet.address);
  return chain.params!;
}

const publisherAddressResolver = async () => wallet.address;

describe('the wallet a publish names', () => {
  it('is a proposal when the node\'s own resolver chose it', async () => {
    expect((await publish({ publisherAddressResolver, publisherAddressResolverSuggests: true })).publisherAddressIsSuggestion).toBe(true);
  });

  it.each([
    ['another resolver chose it', { publisherAddressResolver }],
    ['it is configured', { publisherAddress: wallet.address, publisherAddressResolver, publisherAddressResolverSuggests: true }],
    ['its key is configured', { publisherPrivateKey: wallet.privateKey, publisherAddressResolverSuggests: true }],
  ] as Array<[string, Partial<DKGPublisherConfig>]>)('is binding when %s', async (_name, config) => {
    expect(await publish(config)).not.toHaveProperty('publisherAddressIsSuggestion');
  });

  it('is binding when a durable record of the send is tied to it', async () => {
    const params = await publish(
      { publisherAddressResolver, publisherAddressResolverSuggests: true }, { onBeforeBroadcast: () => {} });
    expect(params).not.toHaveProperty('publisherAddressIsSuggestion');
  });
});
