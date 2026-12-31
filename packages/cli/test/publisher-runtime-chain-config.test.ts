import { describe, expect, it, vi } from 'vitest';
import { Wallet } from 'ethers';
import { createPublisherWalletChain } from '../src/publisher-wallet-resources.js';
import { constructConfiguredChainAdapter } from '../../agent/src/configured-chain-adapter.js';
import { RpcRequestGovernor, SignerWriteRegistry } from '@origintrail-official/dkg-chain';
import {
  bindRuntimeRpcRequestGovernor,
  projectRuntimeEvmChainConfig,
} from '../src/runtime-chain-config.js';
import { createDaemonRpcRuntime } from '../src/daemon/rpc-runtime.js';

describe('publisher runtime chain config projection', () => {
  it('preserves every adapter-facing runtime knob for standalone startup', () => {
    const projected = projectRuntimeEvmChainConfig({
      rpcUrl: 'http://127.0.0.1:8545',
      rpcUrls: ['https://backup.example'],
      walletRpcUrls: ['https://wallet.example'],
      hubAddress: '0x1111111111111111111111111111111111111111',
      tokenAddress: '0x2222222222222222222222222222222222222222',
      chainId: 'evm:31337',
      receiptTimeoutMs: 1_200_000,
      finalityConfirmations: 1,
      indexTickMs: 12_000,
      boundedAuthorityReads: true,
      maxFeePerGasWei: 100_000_000n,
      approvalPolicy: {
        mode: 'replenishing',
        targetAllowance: '123456789',
        refillBelowFraction: 0.25,
      },
      cgRegistryScanPageSize: 777,
      minPublisherNativeWei: 123n,
      minPublisherTracWei: 456n,
    });

    expect(projected).toMatchObject({
      rpcUrl: 'http://127.0.0.1:8545',
      rpcUrls: ['https://backup.example'],
      walletRpcUrls: ['https://wallet.example'],
      hubAddress: '0x1111111111111111111111111111111111111111',
      tokenAddress: '0x2222222222222222222222222222222222222222',
      chainId: 'evm:31337',
      receiptTimeoutMs: 1_200_000,
      finalityConfirmations: 1,
      indexTickMs: 12_000,
      boundedAuthorityReads: true,
      maxFeePerGasWei: 100_000_000n,
      approvalPolicy: {
        mode: 'replenishing',
        targetAllowance: 123456789n,
        refillBelowFraction: 0.25,
      },
      cgRegistryScanPageSize: 777,
      minPublisherNativeWei: 123n,
      minPublisherTracWei: 456n,
    });
    expect(projected).not.toHaveProperty('rpcRequestAdmission');
  });

  it('requires both adapter endpoint and Hub address', () => {
    expect(projectRuntimeEvmChainConfig({
      rpcUrl: 'http://127.0.0.1:8545',
      receiptTimeoutMs: 1_200_000,
    })).toBeUndefined();
  });

  it('binds configured policy and one shared governor identity to all consumers', () => {
    const projected = projectRuntimeEvmChainConfig({
      rpcUrl: 'http://127.0.0.1:8545',
      hubAddress: '0x1111111111111111111111111111111111111111',
    });
    expect(projected).toBeDefined();
    const governor = new RpcRequestGovernor({
      maxRequestsPerSecond: 7,
      foregroundReservePercent: 60,
      burstRequests: 11,
      maxQueueSize: 13,
      startupJitterMs: 0,
    });
    const signerWrites = new SignerWriteRegistry();
    const agentConfig = bindRuntimeRpcRequestGovernor(projected!, governor, signerWrites);
    const publisherConfig = bindRuntimeRpcRequestGovernor(projected!, governor, signerWrites);

    expect(agentConfig.rpcRequestAdmission).toBe(governor);
    expect(publisherConfig.rpcRequestAdmission).toBe(governor);
    expect(governor.snapshot()).toMatchObject({
      maxRequestsPerSecond: 7,
      availableTokens: 11,
      startupDelayRemainingMs: 0,
    });
    expect(governor.snapshot().backgroundMaxRequestsPerSecond).toBeCloseTo(2.8);
  });

  it('serializes daemon wallet writes across adapters only within one runtime', async () => {
    const chain = { rpcUrl: 'http://127.0.0.1:8545', hubAddress: '0x1111111111111111111111111111111111111111',
      chainId: 'evm:31337' };
    const config = createDaemonRpcRuntime(chain)!.chainConfig!;
    const other = createDaemonRpcRuntime(chain)!.chainConfig!;
    expect(other.signerWrites).not.toBe(config.signerWrites);
    const shared = vi.spyOn(config.signerWrites!, 'forChain');
    const separate = vi.spyOn(other.signerWrites!, 'forChain');
    const wallet = Wallet.createRandom();
    const { chain: agent } = constructConfiguredChainAdapter({ chainConfig: {
      ...config, operationalKeys: [wallet.privateKey],
    } });
    const publisher = createPublisherWalletChain(config, wallet.privateKey);
    const peer = createPublisherWalletChain(other, wallet.privateKey);
    try {
      expect(shared).toHaveBeenCalledTimes(2);
      expect(shared).toHaveBeenNthCalledWith(1, 31337n);
      expect(shared).toHaveBeenNthCalledWith(2, 31337n);
      expect(separate).toHaveBeenCalledExactlyOnceWith(31337n);
      expect(shared.mock.results[0]!.value).toBe(shared.mock.results[1]!.value);
      expect(shared.mock.results[0]!.value).not.toBe(separate.mock.results[0]!.value);

      // Hold the actual agent lane without sending a transaction. A second
      // runtime is independent even with the same network and private key.
      const write = (adapter: unknown, label: string, wait?: Promise<void>) => {
        const writer = adapter as {
          withSerializedSignerWrite(signer: { address: string }, task: () => Promise<void>, name: string): Promise<void>;
        };
        return writer.withSerializedSignerWrite(wallet, async () => {
          entered.push(label);
          await wait;
        }, label);
      };
      const entered: string[] = [];
      const gate = Promise.withResolvers<void>();
      const holding = write(agent, 'agent', gate.promise);
      const queued = write(publisher, 'publisher');
      try {
        await write(peer, 'independent');
        expect(entered).toEqual(['agent', 'independent']);
      } finally {
        gate.resolve();
        await Promise.all([holding, queued]);
      }
      expect(entered).toEqual(['agent', 'independent', 'publisher']);
    } finally {
      shared.mockRestore();
      separate.mockRestore();
      for (const adapter of [agent, publisher, peer]) if ('destroy' in adapter && typeof adapter.destroy === 'function') adapter.destroy();
    }
  });

  it('assembles adapter, route admission, and telemetry from one process runtime', async () => {
    const runtime = createDaemonRpcRuntime({
      rpcUrl: 'http://127.0.0.1:8545',
      hubAddress: '0x1111111111111111111111111111111111111111',
      chainId: 'evm:31337',
      rpcRequestBudget: {
        maxRequestsPerSecond: 7,
        foregroundReservePercent: 60,
        burstRequests: 11,
        maxQueueSize: 13,
        startupJitterMs: 0,
      },
    })!;

    expect(runtime.chainConfig?.rpcRequestAdmission).toBe(runtime.governor);
    expect(runtime.chainConfig?.signerWrites).toBeDefined();
    const probe = await runtime.routeTransport.probeEndpoint('http://127.0.0.1:1', 0);
    expect(probe).toMatchObject({ ok: false, status: 'unhealthy' });
    expect(runtime.drainRouteRpcUsage()).toMatchObject({
      byMethod: { eth_blockNumber: 1 },
      lifetimeTotal: 1,
    });
    await runtime.governor.acquireActiveRequest();
    expect(runtime.governor.snapshot().foregroundAdmitted).toBe(1);
  });

  it('assembles governed route RPC and telemetry from a partial adapter config', async () => {
    const runtime = createDaemonRpcRuntime({
      rpcUrl: 'http://127.0.0.1:1',
      chainId: 'evm:31337',
      rpcRequestBudget: {
        maxRequestsPerSecond: 7,
        foregroundReservePercent: 60,
        burstRequests: 11,
        maxQueueSize: 13,
        startupJitterMs: 0,
      },
    })!;

    expect(runtime.chainConfig).toBeUndefined();
    await expect(runtime.routeTransport.probeEndpoint('http://127.0.0.1:1', 0))
      .resolves.toMatchObject({ ok: false, status: 'unhealthy' });
    expect(runtime.governor.snapshot().backgroundAdmitted).toBe(1);
    expect(runtime.drainRouteRpcUsage()).toMatchObject({
      byMethod: { eth_blockNumber: 1 },
      lifetimeTotal: 1,
    });
  });
});
