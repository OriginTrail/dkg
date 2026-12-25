/**
 * The queue's publishers send their events on the bus the daemon hands over, so a queued publish is listed and
 * refreshes the project page like any other. Real runtime and runner on the in-memory chain: no network.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { NoChainAdapter, MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGEvent, TypedEventBus, generateEd25519Keypair } from '@origintrail-official/dkg-core';
import { DKGPublisher, type PublishOptions } from '@origintrail-official/dkg-publisher';
import { createTripleStore } from '@origintrail-official/dkg-storage';
import { mockChainStubACKProvider } from '../../publisher/test/_helpers/acks.js';
import { seedLegacyRawLiftTestJob } from '../../publisher/test/_helpers/legacy-raw-lift.js';
import { mockSealCtx, wrapPublisherForTest } from '../../publisher/test/_helpers/seal.js';
import { addPublisherWallet } from '../src/publisher-wallets.js';
import { startPublisherRuntimeIfEnabled } from '../src/publisher-runner.js';
import type { DkgConfig } from '../src/config.js';

const chain = vi.hoisted(() => ({ refusals: 0 }));

// The runtime builds its own adapter for each wallet: give it the in-memory chain, signing with that wallet.
vi.mock('@origintrail-official/dkg-chain', async (original) => {
  const actual = await original<typeof import('@origintrail-official/dkg-chain')>();
  const { ethers: lib } = await import('ethers');
  class InMemoryWalletChain extends actual.MockChainAdapter {
    private readonly wallet: InstanceType<typeof lib.Wallet>;
    constructor(config: { privateKey: string }) {
      const wallet = new lib.Wallet(config.privateKey);
      super('mock:31337', wallet.address);
      this.wallet = wallet;
      this.seedIdentity(wallet.address, 1n);
      this.minimumRequiredSignatures = 1;
    }
    override async signMessage(hash: Uint8Array) {
      const sig = lib.Signature.from(await this.wallet.signMessage(hash));
      return { r: lib.getBytes(sig.r), vs: lib.getBytes(sig.yParityAndS) };
    }
    override async createKnowledgeAssets(params: Parameters<InstanceType<typeof actual.MockChainAdapter>['createKnowledgeAssets']>[0]) {
      if (chain.refusals > 0) {
        chain.refusals -= 1;
        throw new Error('the chain endpoint is unavailable');
      }
      return super.createKnowledgeAssets(params);
    }
    destroy() {}
  }
  return { ...actual, EVMChainAdapter: InMemoryWalletChain };
});

afterEach(() => { vi.restoreAllMocks(); });

describe('a publish through the queue', () => {
  it.each([
    ['at the first attempt', 0],
    ['on a second attempt', 1],
  ])('that succeeds %s is heard once on the node’s bus, with its transaction hash', async (_when, refusals) => {
    chain.refusals = refusals;
    const dataDir = await mkdtemp(join(tmpdir(), 'dkg-queued-publish-event-'));
    const wallet = new ethers.Wallet(ethers.Wallet.createRandom().privateKey);
    const store = await createTripleStore({ backend: 'oxigraph' });
    const keypair = await generateEd25519Keypair();
    await addPublisherWallet(dataDir, wallet.privateKey);

    // The queued request carries no author seal here, and no cores answer: both are stood in for.
    const publish = DKGPublisher.prototype.publish;
    const ctx = mockSealCtx({ kav10Address: await new MockChainAdapter().getKnowledgeAssetsLifecycleAddress() });
    vi.spyOn(DKGPublisher.prototype, 'publish').mockImplementation(function (this: DKGPublisher, options: PublishOptions) {
      const sealing = wrapPublisherForTest({ publish: publish.bind(this) } as DKGPublisher, { author: wallet, ctx });
      return sealing.publish({ ...options, v10ACKProvider: mockChainStubACKProvider() });
    });

    const writer = new DKGPublisher({
      store, chain: new NoChainAdapter(), eventBus: new TypedEventBus(), keypair, publisherPrivateKey: wallet.privateKey,
    });
    const share = await writer.writeToWorkspace('1', [{
      subject: 'urn:test:queued', predicate: 'http://schema.org/name', object: '"Queued"', graph: '',
    }], { publisherPeerId: 'peer-1' });
    const jobId = await seedLegacyRawLiftTestJob(store, {
      swmId: 'swm-main', shareOperationId: share.shareOperationId, roots: ['urn:test:queued'],
      contextGraphId: '1', namespace: 'aloha', scope: 'person-profile',
      transitionType: 'CREATE', authority: { type: 'owner', proofRef: 'proof:owner:1' },
    });

    const eventBus = new TypedEventBus();
    const heard: { onChainResult?: { txHash: string } }[] = [];
    eventBus.on(DKGEvent.KC_PUBLISHED, (event) => heard.push(event as (typeof heard)[number]));

    const runtime = await startPublisherRuntimeIfEnabled({
      dataDir, store, keypair, eventBus, log: () => {},
      config: { publisher: { enabled: true, pollIntervalMs: 20, errorBackoffMs: 20 } } as DkgConfig,
      chainBase: { rpcUrl: 'http://127.0.0.1:1', hubAddress: `0x${'11'.repeat(20)}` },
      ackTransportFactory: () => ({}) as never,
    });
    try {
      const job = async () => (await runtime!.publisher.getStatus(jobId))!;
      if (refusals > 0) {
        await expect.poll(async () => (await job()).status, { timeout: 20_000 }).toBe('failed');
        expect(heard).toEqual([]);
        await runtime!.publisher.retry();
      }
      await expect.poll(async () => (await job()).status, { timeout: 20_000 }).toBe('finalized');
      await runtime!.publisher.drainDetachedExecutions();

      const finalized = await job() as { finalization?: { txHash?: string } };
      expect(finalized.finalization?.txHash).toMatch(/^0x/);
      expect(heard.map((event) => event.onChainResult?.txHash)).toEqual([finalized.finalization!.txHash]);
    } finally {
      await runtime?.stop();
      await store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});
