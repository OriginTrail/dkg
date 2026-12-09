import { describe, expect, it, vi } from 'vitest';
import { Contract, type JsonRpcProvider } from 'ethers';
import { EVMChainAdapter } from '@origintrail-official/dkg-chain';
import { constructConfiguredChainAdapter } from '../../agent/src/configured-chain-adapter.js';
import type { DKGAgentConfig } from '@origintrail-official/dkg-agent';
import {
  daemonWiringMocks as mocks, installDaemonLifecycleWiringFixture,
} from './helpers/daemon-lifecycle-wiring.js';

const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ADDRESS = '0x0000000000000000000000000000000000000001';
const NFT = '0x0000000000000000000000000000000000000002';
const TOKEN = '0x0000000000000000000000000000000000000003';
const RPC = 'https://node-private.example/private-node-key';

/** Script external Hub/provider work while keeping adapter initialization and public methods real. */
interface InitBoundary {
  resolveContract(name: string): Promise<Contract>;
  resolveAssetStorage(name: string): Promise<Contract>;
  resolveAndAssignRandomSamplingPair(): Promise<void>;
  startChainIndexRuntime(): void;
  startHubRotationListener(): Promise<void>;
  readonly providers: JsonRpcProvider[];
}

function scriptChainBoundary(adapter: EVMChainAdapter) {
  const boundary = adapter as unknown as InitBoundary;
  const resolve = vi.spyOn(boundary, 'resolveContract').mockImplementation(async name =>
    new Contract(name === 'DKGPublishingConvictionNFT' ? NFT : ADDRESS, []));
  vi.spyOn(boundary, 'resolveAssetStorage').mockResolvedValue(new Contract(ADDRESS, []));
  vi.spyOn(boundary, 'resolveAndAssignRandomSamplingPair').mockResolvedValue(undefined);
  vi.spyOn(boundary, 'startChainIndexRuntime').mockImplementation(() => {});
  vi.spyOn(boundary, 'startHubRotationListener').mockResolvedValue(undefined);
  const send = vi.spyOn(boundary.providers[0]!, 'send').mockResolvedValue('0x64');
  return { resolve, send };
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

describe('wallet RPC configuration across daemon and agent adapter construction', () => {
  const { captureCreateArg } = installDaemonLifecycleWiringFixture();

  it.each([
    { name: 'network defaults', network: [' https://wallet-network.example ', 'https://wallet-network.example'], expected: ['https://wallet-network.example'] },
    { name: 'explicit operator override', network: ['https://wallet-network.example'], operator: [' https://wallet-operator.example ', 'https://wallet-operator.example'], expected: ['https://wallet-operator.example'] },
    { name: 'no public URLs', expected: [] },
  ])('keeps $name through config resolution, daemon startup and the real agent adapter factory', async ({ network, operator, expected }) => {
    mocks.loadNetworkConfig.mockResolvedValue({
      networkName: 'wallet RPC test', genesisId: 'gnosis-mainnet', genesisVersion: 1,
      relays: [], defaultNodeRole: 'edge',
      chain: { type: 'evm', rpcUrl: RPC, hubAddress: ADDRESS, tokenAddress: TOKEN, chainId: 'evm:100', walletRpcUrls: network },
    });
    mocks.loadOpWallets.mockResolvedValue({ wallets: [{ privateKey: KEY, address: ADDRESS }] });
    await captureCreateArg({
      nodeRole: 'edge',
      chain: { type: 'evm', rpcUrl: RPC, hubAddress: ADDRESS, tokenAddress: TOKEN, chainId: 'evm:100', ...(operator ? { walletRpcUrls: operator } : {}) },
    }, async (config: DKGAgentConfig) => {
      // Stop at the agent-creation boundary, but use the exact factory DKGAgent.create calls.
      // No network node, publisher worker or background chain index is started by this wiring test.
      const { chain } = constructConfiguredChainAdapter(config);
      expect(chain).toBeInstanceOf(EVMChainAdapter);
      if (!(chain instanceof EVMChainAdapter)) throw new Error('Expected the configured EVM adapter');
      const { send } = scriptChainBoundary(chain);
      try {
        const contracts = await chain.getPublishingConvictionContracts();
        expect(contracts).toEqual({ nft: NFT, token: TOKEN, chainId: 'evm:100', rpcUrls: expected, walletRpcUrls: expected });
        expect(JSON.stringify(contracts)).not.toContain('private-node-key');
        await expect(chain.requestPublishingConvictionRpc('eth_blockNumber', [])).resolves.toBe('0x64');
        expect(send).toHaveBeenCalledWith('eth_blockNumber', []);
      } finally { chain.destroy(); }
    });
  });

  it('waits for real adapter initialization before dispatching browser reads, and recovers from an initialization failure', async () => {
    const adapter = new EVMChainAdapter({
      rpcUrl: RPC, privateKey: KEY, hubAddress: ADDRESS, tokenAddress: TOKEN,
      chainId: 'evm:100', walletRpcUrls: ['https://wallet.example'], allowNoAdminSigner: true,
    });
    const { resolve, send } = scriptChainBoundary(adapter);
    const entered = deferred();
    const held = deferred();
    const failure = new Error('Hub initialization unavailable');
    resolve.mockImplementationOnce(async () => { entered.release(); await held.promise; throw failure; });
    try {
      const pending = adapter.requestPublishingConvictionRpc('eth_blockNumber', []);
      // Attach the rejection assertion before releasing the failing initialization.
      const rejected = expect(pending).rejects.toBe(failure);
      await entered.promise;
      expect(send).not.toHaveBeenCalled();
      held.release();
      await rejected;
      expect(send).not.toHaveBeenCalled();
      await expect(adapter.requestPublishingConvictionRpc('eth_blockNumber', [])).resolves.toBe('0x64');
      expect(send.mock.calls.filter(([method]) => method === 'eth_blockNumber')).toHaveLength(1);
      expect(await adapter.getPublishingConvictionContracts()).toMatchObject({ nft: NFT, token: TOKEN, walletRpcUrls: ['https://wallet.example'] });
    } finally { held.release(); adapter.destroy(); }
  });
});
