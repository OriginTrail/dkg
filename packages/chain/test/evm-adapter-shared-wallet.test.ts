// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import { describe, expect, it } from 'vitest';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { SignerTxSerializer } from '../src/signer-tx-serializer.js';
import { HARDHAT_KEYS, makeAdapterConfig, startHardhatNode } from './hardhat-harness.js';

class TestAdapter extends EVMChainAdapter {
  send(wallet: ethers.Wallet) {
    return this.withSerializedSignerWrite(wallet, async () => {
      const nonce = await wallet.getNonce('pending');
      return wallet.sendTransaction({ to: wallet.address, value: 0n, nonce });
    }, 'local transfer');
  }
}

describe('separate adapters writing from the same account', () => {
  it('shares a FIFO only within one chain and account, including failures', async () => {
    const lanes = (chainScope: string) => new SignerTxSerializer({
      chainScope, observeAfterMs: 60_000, observeIntervalMs: 60_000, stallAfterMs: 60_000,
    });
    const first = lanes('1'), second = lanes('1'), other = lanes('10');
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

  it('mines both sends when the queue and node start together', async () => {
    const { owner, rpcUrl } = await startHardhatNode();
    const provider = new ethers.JsonRpcProvider(rpcUrl, undefined, { cacheTimeout: -1 });
    const wallet = new ethers.Wallet(HARDHAT_KEYS.DEPLOYER, provider);
    const config = makeAdapterConfig(rpcUrl, wallet.address, HARDHAT_KEYS.DEPLOYER);
    const node = new TestAdapter(config);
    const queue = new TestAdapter({ ...config, chainId: '31337' });
    try {
      const txs = await Promise.all([node.send(wallet), queue.send(wallet)]);
      const receipts = await Promise.all(txs.map(tx => tx.wait(1, 15_000)));
      expect(receipts.map(receipt => receipt?.status)).toEqual([1, 1]);
      expect(txs[1].nonce).toBe(txs[0].nonce + 1);
    } finally {
      node.destroy();
      queue.destroy();
      provider.destroy();
      await owner.stop();
    }
  }, 120_000);
});
