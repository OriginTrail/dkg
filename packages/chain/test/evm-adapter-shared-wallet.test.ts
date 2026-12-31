// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { SignerWriteRegistry } from '../src/signer-write-state.js';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { SignerTxLanes } from '../src/signer-tx-serializer.js';
import { HARDHAT_KEYS, makeAdapterConfig, startHardhatNode } from './hardhat-harness.js';

class TestAdapter extends EVMChainAdapter {
  protected override async getWalletFunding() { return { native: 100n, trac: 100n }; }
  select(candidates: ethers.Wallet[]) {
    return this.selectFundedSigner(candidates, { kind: 'native-only', nativeFloorWei: 1n }, { preferIdle: true });
  }
  assess(candidates: ethers.Wallet[]) {
    return this._assessFundedCandidates(candidates, () => ({
      kind: 'native+trac', nativeFloorWei: 1n, tracFloorWei: 1n, requiredTracWei: 1n, pca: { kind: 'none' },
    }), { preferIdle: true });
  }
  depth(wallet: ethers.Wallet) {
    return this.signerWrites.withState(({ serializer }) => serializer.depth(wallet.address));
  }
  run(wallet: ethers.Wallet, work: () => Promise<void>) {
    return this.withSerializedSignerWrite(wallet, work, 'test operation');
  }
  send(wallet: ethers.Wallet) {
    const contract = new ethers.Contract(wallet.address, ['function record()'], wallet);
    return this.withSerializedSignerWrite(wallet, ctx =>
      ctx.sendContractTransaction(contract, 'record', [], wallet, 'local send'), 'local transfer');
  }
}

describe('separate adapters writing from the same account', () => {
  it('shares a FIFO only within one chain and account, including failures', async () => {
    const lanes = (pool: SignerTxLanes) => pool.create({
      observeAfterMs: 60_000, observeIntervalMs: 60_000, stallAfterMs: 60_000,
    });
    const shared = new SignerTxLanes();
    const first = lanes(shared), second = lanes(shared), other = lanes(new SignerTxLanes());
    const release = Promise.withResolvers<void>();
    const writes: string[] = [];
    const holding = first.run('0xAb', async () => {
      writes.push('first');
      await release.promise;
      throw new Error('refused');
    }, 'node');
    const waiting = second.run('0xab', async () => { writes.push('second'); }, 'queue');
    try {
      await other.run('0xab', async () => { writes.push('other chain'); }, 'independent');
      await second.run('0xcd', async () => { writes.push('other wallet'); }, 'independent');
      expect(writes).toEqual(['first', 'other chain', 'other wallet']);
      expect(second.depth('0xAB')).toBe(2);
      expect(second.state('0xab')).toBe('busy');
    } finally {
      release.resolve();
      await expect(holding).rejects.toThrow('refused');
      await waiting;
    }
    expect(writes.at(-1)).toBe('second');
    expect(first.activeKeyCount).toBe(0);
    expect(second.state('0xAb')).toBe('idle');
  });

  it('uses the active holder’s observation policy when the lane changes hands', async () => {
    vi.useFakeTimers();
    const pool = new SignerTxLanes();
    const observe = vi.fn(), next = vi.fn();
    const options = { observeAfterMs: 20, observeIntervalMs: 10, stallAfterMs: 50, onObserve: observe };
    const first = pool.create(options);
    const second = pool.create({ ...options, observeAfterMs: 17, observeIntervalMs: 8, stallAfterMs: 25, onObserve: next });
    const gate = Promise.withResolvers<void>(), end = Promise.withResolvers<void>();
    const a = first.run('0xab', () => gate.promise, 'A');
    const b = second.run('0xab', () => end.promise, 'B');
    try {
      await vi.advanceTimersByTimeAsync(30);
      expect(second.state('0xab')).toBe('busy');
      gate.resolve();
      await a;
      const prior = observe.mock.calls.length;
      await vi.advanceTimersByTimeAsync(16);
      expect(next).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(next).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(7);
      expect(next).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(next).toHaveBeenCalledTimes(2);
      expect(observe).toHaveBeenCalledTimes(prior);
      expect(first.state('0xab')).toBe('stalled');
      expect(next).toHaveBeenLastCalledWith(expect.objectContaining({ holderLabel: 'B', state: 'stalled' }));
      expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({ holderLabel: 'A' }));
    } finally {
      gate.resolve();
      end.resolve();
      await Promise.all([a, b]);
      vi.useRealTimers();
    }
  });

  it('measures the new holder’s first observation from the oldest remaining enqueue time', async () => {
    vi.useFakeTimers();
    const lanes = new SignerTxLanes();
    const options = { observeAfterMs: 20, observeIntervalMs: 10, stallAfterMs: 50 };
    const events = vi.fn();
    const first = lanes.create({ ...options, onObserve: vi.fn() });
    const second = lanes.create({ ...options, observeAfterMs: 17, onObserve: events });
    const gate = Promise.withResolvers<void>(), end = Promise.withResolvers<void>();
    const a = first.run('0xab', () => gate.promise, 'A');
    const b = second.run('0xab', () => end.promise, 'B');
    const c = first.run('0xab', async () => {}, 'C');
    try {
      await vi.advanceTimersByTimeAsync(12);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(4);
      expect(events).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(events).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        holderLabel: 'B', oldestWaiterMs: 17, state: 'busy',
      }));
    } finally {
      gate.resolve();
      end.resolve();
      await Promise.all([a, b, c]);
      vi.useRealTimers();
    }
  });

  it('reports a long wait across short alternating holders', async () => {
    vi.useFakeTimers();
    const lanes = new SignerTxLanes();
    const events = vi.fn();
    const options = { observeAfterMs: 20, observeIntervalMs: 10, stallAfterMs: 50 };
    const a = lanes.create({ ...options, onObserve: vi.fn() });
    const b = lanes.create({ ...options, onObserve: events });
    const calls = [a, b, a, b, a].map((lane, n) =>
      lane.run('0xAB', () => new Promise<void>(resolve => setTimeout(resolve, n === 3 ? 14 : 7)), String(n)));
    try {
      await vi.advanceTimersByTimeAsync(30);
      expect(events).toHaveBeenCalledWith(expect.objectContaining({
        holderLabel: '3', oldestWaiterMs: 30, state: 'busy',
      }));
    } finally {
      await vi.runAllTimersAsync();
      await Promise.all(calls);
      vi.useRealTimers();
    }
  });

  it.each(['ordinary', 'publisher'])('sees a busy wallet on first %s selection with a different admission wrapper', async mode => {
    const a = new ethers.Wallet(HARDHAT_KEYS.DEPLOYER);
    const b = new ethers.Wallet(ethers.Wallet.createRandom().privateKey);
    const config = makeAdapterConfig('http://127.0.0.1:59998', a.address, a.privateKey);
    const signerWrites = new SignerWriteRegistry();
    const admission = () => ({ acquireActiveRequest: async () => {} });
    const node = new TestAdapter({ ...config, signerWrites, rpcRequestAdmission: admission() });
    const queue = new TestAdapter({ ...config, staticNetwork: false, chainId: undefined,
      signerWrites, rpcRequestAdmission: admission() });
    const independent = new TestAdapter({ ...config, signerWrites: new SignerWriteRegistry(), rpcRequestAdmission: admission() });
    vi.spyOn(queue, 'getEvmChainId').mockResolvedValue(31337n);
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const holding = node.run(a, () => { entered.resolve(); return gate.promise; });
    try {
      await entered.promise;
      if (mode === 'ordinary') expect(await queue.select([a, b])).toBe(b);
      else {
        const result = await queue.assess([a, b]);
        expect(result.kind).toBe('funded');
        if (result.kind === 'funded') expect(result.candidate).toBe(b);
      }
      await independent.run(a, async () => {});
    } finally {
      gate.resolve();
      await holding;
      for (const adapter of [node, queue, independent]) adapter.destroy();
    }
  });

  it('retries failed chain discovery and joins a simultaneous first selection and write', async () => {
    const wallet = new ethers.Wallet(HARDHAT_KEYS.DEPLOYER);
    const adapter = new TestAdapter({
      ...makeAdapterConfig('http://127.0.0.1:59998', wallet.address, wallet.privateKey),
      chainId: undefined, signerWrites: new SignerWriteRegistry(),
    });
    const discover = vi.spyOn(adapter, 'getEvmChainId')
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValue(31337n);
    const work = vi.fn(async () => {});
    try {
      await expect(adapter.run(wallet, work)).rejects.toThrow('offline');
      expect(work).not.toHaveBeenCalled();
      const [selected] = await Promise.all([adapter.select([wallet]), adapter.run(wallet, work)]);
      expect(selected).toBe(wallet);
      expect(work).toHaveBeenCalledOnce();
      expect(discover).toHaveBeenCalledTimes(2);
    } finally { adapter.destroy(); }
  });

  it('binds dynamic and omitted network IDs on first write, independently of the configured label', async () => {
    const wallet = new ethers.Wallet(HARDHAT_KEYS.DEPLOYER);
    const config = { ...makeAdapterConfig('http://127.0.0.1:59998', wallet.address, wallet.privateKey),
      signerWrites: new SignerWriteRegistry(), rpcRequestAdmission: { acquireActiveRequest: async () => {} } };
    const fixed = new TestAdapter(config);
    const same = new TestAdapter({ ...config, staticNetwork: false, chainId: 'evm:0' });
    const other = new TestAdapter({ ...config, chainId: undefined });
    vi.spyOn(same, 'getEvmChainId').mockResolvedValue(31337n);
    vi.spyOn(other, 'getEvmChainId').mockResolvedValue(100n);
    const gate = Promise.withResolvers<void>();
    const first = fixed.run(wallet, () => gate.promise);
    const entered = vi.fn(async () => {});
    const second = same.run(wallet, entered);
    try {
      await other.run(wallet, async () => {});
      await vi.waitFor(async () => expect(await fixed.depth(wallet)).toBe(2));
      expect(entered).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
      await Promise.all([first, second]);
      fixed.destroy();
      same.destroy();
      other.destroy();
    }
    expect(entered).toHaveBeenCalledOnce();
  });

  it('binds an explicit extension wallet before checking its unmined allowance', async () => {
    const wallet = new ethers.Wallet(HARDHAT_KEYS.DEPLOYER);
    const registry = new SignerWriteRegistry();
    const config = { ...makeAdapterConfig('http://127.0.0.1:59998', wallet.address, wallet.privateKey), signerWrites: registry };
    const node = new TestAdapter(config);
    const queue = new TestAdapter({ ...config, staticNetwork: false, chainId: 'evm:0' });
    const discover = vi.spyOn(queue, 'getEvmChainId').mockResolvedValue(31337n);
    const lifecycle = ethers.getAddress('0x00000000000000000000000000000000000000a1');
    const gate = Promise.withResolvers<void>();
    const events: string[] = [];
    const token = { connect: () => token, allowance: async () => 10n };
    Object.assign(queue, {
      init: async () => {},
      contracts: { token, knowledgeAssetStorage: {}, askStorage: {} },
      readKnowledgeAssetUpdateContext: async () => ({ byteSize: 1024n, endEpoch: 5n }),
      readContract: async () => 10n,
      readContractWith: async (_token: unknown, _label: string, read: (contract: typeof token) => unknown) => read(token),
      resolveContract: async () => ({ getAddress: async () => lifecycle }),
      epochPaidIn: async () => 2,
      // Stub only the network work below the real signer serializer.
      sendContractTransactionUnlocked: async (_contract: unknown, method: string) => {
        events.push(method);
        return { hash: ethers.ZeroHash, blockNumber: 6, index: 0, status: 1 };
      },
      marketplaceSend: async () => {
        events.push('extend');
        return { hash: ethers.ZeroHash, blockNumber: 7, index: 0, status: 1 };
      },
    });
    const holding = node.run(wallet, async () => {
      registry.forChain(31337n).spends.record(wallet.address, { to: lifecycle, nonce: 1 }, 1n);
      await gate.promise;
    });
    const extension = queue.extendKnowledgeAssetLifetime(42n, 1, { from: wallet.address });
    try {
      // The node owns the first slot. The approval must wait behind it.
      await vi.waitFor(async () => expect(await node.depth(wallet)).toBe(2));
      expect(discover).toHaveBeenCalledOnce();
      expect(events).toEqual([]);
      gate.resolve();
      await expect(extension).resolves.toMatchObject({ success: true, tokenAmount: 10n });
      expect(events).toEqual(['approve', 'extend']);
    } finally {
      gate.resolve();
      await Promise.allSettled([holding, extension]);
      node.destroy();
      queue.destroy();
    }
  });

  it('discovers the real RPC chain before joining an occupied lane', async () => {
    const { owner, rpcUrl } = await startHardhatNode();
    const wallet = new ethers.Wallet(HARDHAT_KEYS.DEPLOYER);
    const config = { ...makeAdapterConfig(rpcUrl, wallet.address, wallet.privateKey),
      signerWrites: new SignerWriteRegistry(), rpcRequestAdmission: { acquireActiveRequest: async () => {} } };
    const fixed = new TestAdapter(config);
    const dynamic = new TestAdapter({ ...config, staticNetwork: false, chainId: undefined });
    const gate = Promise.withResolvers<void>();
    const first = fixed.run(wallet, () => gate.promise);
    const entered = vi.fn(async () => {});
    const second = dynamic.run(wallet, entered);
    try {
      await vi.waitFor(async () => expect(await fixed.depth(wallet)).toBe(2), { timeout: 5_000 });
      expect(entered).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
      try {
        await Promise.all([first, second]);
      } finally {
        fixed.destroy();
        dynamic.destroy();
        await owner.stop();
      }
    }
    expect(entered).toHaveBeenCalledOnce();
  }, 120_000);

  it('mines both sends when the queue and node start together', async () => {
    const { owner, rpcUrl } = await startHardhatNode();
    const provider = new ethers.JsonRpcProvider(rpcUrl, undefined, { cacheTimeout: -1 });
    const wallet = new ethers.Wallet(HARDHAT_KEYS.DEPLOYER, provider);
    const config = { ...makeAdapterConfig(rpcUrl, wallet.address, HARDHAT_KEYS.DEPLOYER),
      signerWrites: new SignerWriteRegistry(), rpcRequestAdmission: { acquireActiveRequest: async () => {} } };
    const node = new TestAdapter(config);
    const queue = new TestAdapter({ ...config, chainId: '31337' });
    try {
      const receipts = await Promise.all([node.send(wallet), queue.send(wallet)]);
      expect(receipts.map(receipt => receipt.status)).toEqual([1, 1]);
      const nonces = await Promise.all(receipts.map(async receipt => (await receipt.getTransaction()).nonce));
      expect(nonces).toEqual([0, 1]);
    } finally {
      node.destroy();
      queue.destroy();
      provider.destroy();
      await owner.stop();
    }
  }, 120_000);
});
