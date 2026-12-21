// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76 (ContextGraphs 10.1.0), publish path: `DKGPublisher.publish` asks the chain's
 * author gate before it asks any core for an ACK. An unlisted author stops
 * there, with no ACK requested and no transaction attempted; a listed author
 * publishes as before. The gate reads the author who sealed the asset, never
 * the wallet that pays for the publish.
 */
import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, type OnChainPublishResult, type V10PublishParams } from '@origintrail-official/dkg-chain';
import { TypedEventBus, generateEd25519Keypair } from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { DKGPublisher } from '../src/dkg-publisher.js';
import { AuthorNotContextGraphPublisherError } from '../src/author-publisher-preflight.js';
import { mockSealCtx, withSeal } from './_helpers/seal.js';

/** The publisher's own wallet: it pays for every publish here, and seals unless a test passes another author. */
const PRODUCER = new ethers.Wallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
/** An author with a key of its own, so the author and the paying wallet differ. */
const AUTHOR = new ethers.Wallet('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a');
const CG_ID = '42';

/**
 * A mock chain with the author gate, recording what it was asked. `listed` is
 * the answer for every author, or the addresses on the graph's publisher list.
 */
class AuthorGateChain extends MockChainAdapter {
  readonly asked: Array<[bigint, string]> = [];
  readonly submitted: V10PublishParams[] = [];

  /** `lagging`: how many questions an endpoint behind the chain answers no before it has caught up. */
  constructor(private readonly listed: boolean | readonly string[], private readonly lagging = 0) {
    super('mock:31337', PRODUCER.address);
    this.minimumRequiredSignatures = 0;
  }

  async isAuthorizedAuthor(contextGraphId: bigint, author: string): Promise<boolean> {
    this.asked.push([contextGraphId, author]);
    if (this.asked.length <= this.lagging) return false;
    if (typeof this.listed === 'boolean') return this.listed;
    return this.listed.some((address) => address.toLowerCase() === author.toLowerCase());
  }

  override async createKnowledgeAssets(params: V10PublishParams): Promise<OnChainPublishResult> {
    this.submitted.push(params);
    return super.createKnowledgeAssets(params);
  }
}

async function publishThrough(chain: AuthorGateChain, author: ethers.Wallet = PRODUCER) {
  const acksRequested: unknown[] = [];
  const publisher = new DKGPublisher({
    store: new OxigraphStore(),
    chain,
    eventBus: new TypedEventBus(),
    keypair: await generateEd25519Keypair(),
    publisherPrivateKey: PRODUCER.privateKey,
    publisherNodeIdentityId: 1n,
    authorGateRecheck: { sleep: async () => undefined },
  });
  const args = await withSeal({
    contextGraphId: CG_ID,
    quads: [{ subject: 'urn:publisher-list-gate', predicate: 'http://schema.org/name', object: '"v1"', graph: '' }] as Quad[],
    publisherPeerId: 'peer-1',
    v10ACKProvider: async (request: unknown) => {
      acksRequested.push(request);
      return [{ peerId: 'peer-core-1', signatureR: new Uint8Array(32), signatureVS: new Uint8Array(32), nodeIdentityId: 1n }];
    },
  }, author, mockSealCtx());
  return { publisher, args, acksRequested };
}

describe('DKGPublisher author gate (OT-RFC-76)', () => {
  it('refuses an unlisted author before any ACK is requested or transaction attempted', async () => {
    const chain = new AuthorGateChain(false);
    const { publisher, args, acksRequested } = await publishThrough(chain);

    const refusal = await publisher.publish(args).catch((err: unknown) => err);

    expect(refusal).toBeInstanceOf(AuthorNotContextGraphPublisherError);
    expect((refusal as AuthorNotContextGraphPublisherError).contextGraphId).toBe(42n);
    // A "no" is asked again before the publish is refused.
    expect(chain.asked).toEqual([[42n, PRODUCER.address], [42n, PRODUCER.address], [42n, PRODUCER.address]]);
    expect(acksRequested).toEqual([]);
    expect(chain.submitted).toEqual([]);
  });

  it('publishes a listed author as before', async () => {
    const chain = new AuthorGateChain(true);
    const { publisher, args, acksRequested } = await publishThrough(chain);

    const result = await publisher.publish(args);

    expect(result.status).not.toBe('failed');
    expect(chain.asked).toEqual([[42n, PRODUCER.address]]);
    expect(acksRequested).toHaveLength(1);
    expect(chain.submitted).toHaveLength(1);
    expect(chain.submitted[0].author.address.toLowerCase()).toBe(PRODUCER.address.toLowerCase());
  });

  it('publishes a listed author that an endpoint behind the chain first says no to', async () => {
    const chain = new AuthorGateChain(true, 1);
    const { publisher, args, acksRequested } = await publishThrough(chain);

    const result = await publisher.publish(args);

    expect(result.status).not.toBe('failed');
    expect(chain.asked).toEqual([[42n, PRODUCER.address], [42n, PRODUCER.address]]);
    expect(acksRequested).toHaveLength(1);
    expect(chain.submitted).toHaveLength(1);
  });
});

describe('DKGPublisher author gate when the author and the paying wallet are different keys (OT-RFC-76)', () => {
  it('refuses an unlisted author even though the paying wallet is on the list', async () => {
    const chain = new AuthorGateChain([PRODUCER.address]);
    const { publisher, args, acksRequested } = await publishThrough(chain, AUTHOR);

    const refusal = await publisher.publish(args).catch((err: unknown) => err);

    expect(refusal).toBeInstanceOf(AuthorNotContextGraphPublisherError);
    expect((refusal as AuthorNotContextGraphPublisherError).authorAddress).toBe(AUTHOR.address);
    expect(chain.asked).toEqual([[42n, AUTHOR.address], [42n, AUTHOR.address], [42n, AUTHOR.address]]);
    expect(acksRequested).toEqual([]);
    expect(chain.submitted).toEqual([]);
  });

  it('publishes a listed author even though the paying wallet is not on the list', async () => {
    const chain = new AuthorGateChain([AUTHOR.address]);
    const { publisher, args, acksRequested } = await publishThrough(chain, AUTHOR);

    const result = await publisher.publish(args);

    expect(result.status).not.toBe('failed');
    expect(chain.asked).toEqual([[42n, AUTHOR.address]]);
    expect(acksRequested).toHaveLength(1);
    expect(chain.submitted).toHaveLength(1);
    expect(chain.submitted[0].author.address.toLowerCase()).toBe(AUTHOR.address.toLowerCase());
  });
});
