/**
 * The real `runDaemonInner` enters the node's own publish in the operations list, from the event the publisher
 * emits, with the transaction hash the dashboard needs to tell it from a local one. No chain, no daemon.
 */
import { ethers } from 'ethers';
import { expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { TypedEventBus, generateEd25519Keypair } from '@origintrail-official/dkg-core';
import { DashboardDB } from '@origintrail-official/dkg-node-ui';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGPublisher } from '../../publisher/src/dkg-publisher.js';
import { mockChainStubACKProvider } from '../../publisher/test/_helpers/acks.js';
import { mockSealCtx, wrapPublisherForTest } from '../../publisher/test/_helpers/seal.js';
import { resolveShutdownPolicy } from '../src/daemon/shutdown-policy.js';
import type { DkgConfig } from '../src/config.js';
import { createFakeDaemonAgent } from './_helpers/daemon-boot-doubles.js';
import {
  closeDashboardDbFromAgentCreateArg,
  daemonWiringMocks as mocks,
  installDaemonLifecycleWiringFixture,
  runDaemonInner,
} from './helpers/daemon-lifecycle-wiring.js';

vi.mock('../src/vector-store.js', async original => ({
  ...await original<typeof import('../src/vector-store.js')>(), VectorStore: class {},
}));

const fixture = installDaemonLifecycleWiringFixture();

/** The in-memory chain, signing with the publishing wallet. */
class SigningMockChain extends MockChainAdapter {
  constructor(private readonly wallet: ethers.Wallet) {
    super('mock:31337', wallet.address);
    this.seedIdentity(wallet.address, 1n);
    this.minimumRequiredSignatures = 1;
  }
  override async signMessage(hash: Uint8Array) {
    const sig = ethers.Signature.from(await this.wallet.signMessage(hash));
    return { r: ethers.getBytes(sig.r), vs: ethers.getBytes(sig.yParityAndS) };
  }
  async signTypedData(
    domain: ethers.TypedDataDomain,
    types: Record<string, ethers.TypedDataField[]>,
    value: Record<string, unknown>,
  ) {
    return this.wallet.signTypedData(domain, types, value);
  }
}

async function publishOn(eventBus: TypedEventBus) {
  const wallet = ethers.Wallet.createRandom() as unknown as ethers.Wallet;
  const chain = new SigningMockChain(wallet);
  const publisher = wrapPublisherForTest(
    new DKGPublisher({
      store: new OxigraphStore(), chain, eventBus,
      keypair: await generateEd25519Keypair(), publisherNodeIdentityId: 1n,
    }),
    {
      author: wallet,
      ctx: mockSealCtx({ chainId: await chain.getEvmChainId(), kav10Address: await chain.getKnowledgeAssetsLifecycleAddress() }),
      v10ACKProvider: mockChainStubACKProvider(),
    },
  );
  return publisher.publish({
    contextGraphId: '1',
    quads: [{ subject: 'urn:test:published', predicate: 'http://schema.org/name', object: '"Example"', graph: 'did:dkg:context-graph:1' }],
  });
}

it('lists a publish that reached the chain with its transaction hash', async () => {
  const signals = process.listeners('SIGTERM');
  const eventBus = new TypedEventBus();
  mocks.agentCreate.mockResolvedValue({ ...createFakeDaemonAgent(), eventBus });
  mocks.loadNetworkConfig.mockResolvedValue({
    networkName: 'published operation test', genesisId: 'gnosis-mainnet', genesisVersion: 1, relays: [], defaultNodeRole: 'edge',
  });
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  try {
    await runDaemonInner(true, {
      name: 'published-operation-test', networkConfig: 'mainnet-gnosis', nodeRole: 'edge', listenPort: 0, apiPort: 0,
      auth: { enabled: false }, promoteQueue: { enabled: false }, publisher: { enabled: false },
      telemetry: { enabled: false, metrics: { collectionEnabled: false } },
      autoUpdate: { enabled: false, source: 'monorepo' },
      chain: {
        type: 'evm', rpcUrl: 'http://127.0.0.1:1', chainId: 'evm:100',
        hubAddress: '0x1111111111111111111111111111111111111111',
      },
    } as DkgConfig, Date.now(), resolveShutdownPolicy(undefined));

    // The queue's publishers are handed the same bus, so that a queued publish is listed too.
    await vi.waitFor(() => expect(mocks.startPublisherRuntimeWithOutcome).toHaveBeenCalled());
    expect(mocks.startPublisherRuntimeWithOutcome.mock.calls[0]![0].eventBus).toBe(eventBus);

    const result = await publishOn(eventBus);
    expect(result.status).toBe('confirmed');

    const db = new DashboardDB({ dataDir: fixture.tempHome! });
    const { operations } = db.getOperations({ names: ['publish'] });
    db.close();
    expect(operations).toMatchObject([{ status: 'success', tx_hash: result.onChainResult!.txHash }]);
  } finally {
    const stop = process.listeners('SIGTERM').filter((fn) => !signals.includes(fn)).at(-1) as
      (() => Promise<void>) | undefined;
    await stop?.();
    closeDashboardDbFromAgentCreateArg(mocks.agentCreate.mock.calls[0]?.[0]);
  }
}, 60_000);
