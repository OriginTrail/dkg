// SPDX-License-Identifier: Apache-2.0
/**
 * A write that takes TRAC while an earlier one of the same wallet is accepted but not mined: the
 * allowance and the estimate an endpoint gives don't show yet what the earlier one will take.
 * What stands in for the chain and the endpoints: helpers/simulated-wallet-chain.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignerWriteRegistry } from '../src/signer-write-state.js';
import { UnminedSpends } from '../src/unmined-spends.js';
import { ethers } from 'ethers';
import { COST, fakeClock, settled, simulatedWalletChain as setup } from './helpers/simulated-wallet-chain.js';

const BLOCK_MS = 5_000;

it('isolates pending nonces and spends across networks in one signer registry', async () => {
  const registry = new SignerWriteRegistry();
  const wallet = '0xAB', to = '0xCD';
  registry.forChain(100n).sent.accepted(wallet, 7);
  registry.forChain(100n).spends.record(wallet, { nonce: 7, to }, 12n);
  const needsNonceCheck = (chain: bigint) =>
    registry.forChain(chain).sent.prepare(wallet, 'next', async wait => wait !== undefined);
  expect(await needsNonceCheck(31337n)).toBe(false);
  expect(registry.forChain(31337n).spends.total(wallet, to)).toBe(0n);
  expect(await needsNonceCheck(100n)).toBe(true);
  expect(registry.forChain(100n).spends.total(wallet, to)).toBe(12n);
});

it('uses the same wallet across preparation, unsent cleanup and settlement', async () => {
  const spends = new UnminedSpends();
  const tx = { nonce: 7, to: '0xcd' };
  const refused = { mayHaveBeenAccepted: false };
  await expect(spends.inLane('0xaB', async () => {
    spends.record('0xAb', tx, 12n);
    expect(spends.total('0xAB', '0xCD')).toBe(12n);
    throw refused;
  })).rejects.toBe(refused);
  expect(spends.total('0xab', '0xcd')).toBe(0n);
  spends.record('0xab', tx, 13n);
  expect(spends.total('0xAb', '0xcd')).toBe(13n);
  await spends.settledBy('0xaB', 7, Promise.resolve({ status: 1 }));
  expect(spends.total('0xab', '0xcd')).toBe(0n);
});

describe('a wallet whose last write is not mined yet', () => {
  beforeEach(() => { fakeClock(); });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['knows the first at once', 0],
    ['learns of the first a second later', 1_000],
    ['learns of the first only once it is mined', BLOCK_MS],
  ])('publishes twice at the same time, each with its own approval, when the endpoint %s', async (_name, lagMs) => {
    const { chain, endpoints, publish, sent, reverted } = setup();
    chain.blockMs = BLOCK_MS;
    const recorded: number[] = [];
    const record = (signal: { nonce?: number }) => { recorded.push(signal.nonce!); };
    const first = publish((signal) => {
      record(signal);
      if (lagMs > 0) {
        endpoints[0].behind = 1;
        setTimeout(() => { endpoints[0].behind = 0; }, lagMs);
      }
    });
    expect((await settled(Promise.all([first, publish(record)]))).error).toBeUndefined();
    expect(sent()).toEqual(['12 approve', '13 publish', '14 approve', '15 publish']);
    expect(reverted()).toBe(0);
    expect(recorded).toEqual([13, 15]);
  });

  it.each(['publish then update', 'update then publish'])('covers %s', async (order) => {
    const { chain, publish, update, sent, reverted } = setup();
    chain.blockMs = BLOCK_MS;
    const both = order === 'publish then update' ? [publish(), update()] : [update(), publish()];
    expect((await settled(Promise.all(both))).error).toBeUndefined();
    expect(sent().map((tx) => tx.split(' ')[1])).toEqual(
      order === 'publish then update' ? ['approve', 'publish', 'approve', 'update'] : ['approve', 'update', 'approve', 'publish']);
    expect(reverted()).toBe(0);
  });

  it('counts a publish whose accepted send lost its answer', async () => {
    const { chain, endpoints, publish, sent, reverted } = setup();
    chain.blockMs = BLOCK_MS;
    const first = publish(() => { endpoints[0].losesAnswers = true; });
    expect((await settled(first)).error).toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED', mayHaveBeenAccepted: true });
    endpoints[0].losesAnswers = false;
    expect((await settled(publish())).error).toBeUndefined();
    expect(sent()).toEqual(['12 approve', '13 publish', '14 approve', '15 publish']);
    expect(reverted()).toBe(0);
  });

  it.each(['replenishing', 'unlimited'] as const)('sends both without waiting for a block when a %s approval covers them', async (mode) => {
    const { chain, publish, sent, reverted } = setup({ approvalPolicy: { mode } });
    chain.blockMs = BLOCK_MS;
    const both = Promise.all([publish(), publish()]);
    both.catch(() => {});
    await vi.advanceTimersByTimeAsync(BLOCK_MS + 1_500); // the approval is mined, the first publish isn't
    expect(sent()).toEqual(['12 approve', '13 publish', '14 publish']);
    expect((await settled(both)).error).toBeUndefined();
    expect(reverted()).toBe(0);
  });

  it('asks for nothing more, and approves no more, once the earlier write is mined', async () => {
    const { endpoints, publish, sent, leaveAllowance } = setup();
    await settled(publish());
    // An allowance left over, for example because the wallet's Conviction Account paid.
    leaveAllowance();
    endpoints[0].asked = { count: 0, estimate: 0, sends: 0, allowance: 0 };
    await settled(publish());
    expect(sent()).toEqual(['12 approve', '13 publish', '14 publish']);
    expect(endpoints[0].asked).toEqual({ count: 1, estimate: 1, sends: 1, allowance: 1 });
  });

  it('approves no more after a publish that was mined and reverted', async () => {
    const { chain, publish, sent } = setup();
    const first = publish(() => { chain.revertNext = true; });
    expect((await settled(first)).error).toMatchObject({ code: 'CALL_EXCEPTION' });
    expect((await settled(publish())).error).toBeUndefined();
    expect(sent()).toEqual(['12 approve', '13 publish', '14 publish']);
  });

  describe('when a Conviction Account pays', () => {
    /** A wallet with one mined publish, and the allowance that one didn't need. */
    async function accountWith(publishes: bigint) {
      const wallet = setup({ account: COST * (publishes + 1n) });
      await settled(wallet.publish());
      expect(wallet.sent()).toEqual(['12 approve', '13 publish']);
      expect(wallet.chain.accountReads).toBe(0);
      wallet.chain.blockMs = BLOCK_MS;
      return wallet;
    }
    const methods = (sent: string[]) => sent.slice(2).map((tx) => tx.split(' ')[1]);

    it('sends ten publishes at once, without another approval', async () => {
      const { publish, sent, reverted } = await accountWith(10n);
      const all = await settled(Promise.all(Array.from({ length: 10 }, () => publish())));
      expect(all.error).toBeUndefined();
      expect(all.tookMs).toBeLessThan(2 * BLOCK_MS);
      expect(methods(sent())).toEqual(Array(10).fill('publish'));
      expect(reverted()).toBe(0);
    });

    it('approves for the publish that the account can no longer pay after the unmined ones', async () => {
      const { publish, sent, reverted } = await accountWith(2n);
      expect((await settled(Promise.all([publish(), publish(), publish()]))).error).toBeUndefined();
      expect(methods(sent())).toEqual(['publish', 'publish', 'approve', 'publish']);
      expect(reverted()).toBe(0);
    });

    it('approves for a publish of a lifetime the account does not pay for', async () => {
      const { publish, sent, reverted } = await accountWith(10n);
      expect((await settled(Promise.all([publish(), publish(undefined, 'publish', 1)]))).error).toBeUndefined();
      expect(methods(sent())).toEqual(['publish', 'approve', 'publish']);
      expect(reverted()).toBe(0);
    });

    it('is asked about the lifetime that createKnowledgeAssets publishes for', async () => {
      const { adapter } = setup();
      const { signer } = adapter;
      const lifecycle = { connect: () => lifecycle, getAddress: async () => `0x${'aa'.repeat(20)}` };
      adapter.contracts.knowledgeAssetsLifecycle = lifecycle;
      adapter.nextAuthorizedSigner = async () => signer;
      const approve = vi.fn(async (..._args: unknown[]) => { throw new Error('stop here'); });
      adapter.ensureV10ApproveTrac = approve;
      await expect(adapter.createKnowledgeAssets({
        publishOperationId: 'op', contextGraphId: 7n, merkleRoot: new Uint8Array(32), knowledgeAssetsAmount: 1, byteSize: 1n,
        epochs: 12, tokenAmount: COST, isImmutable: false, merkleLeafCount: 1, publisherNodeIdentityId: 0n, ackSignatures: [],
        author: { address: signer.address, schemeVersion: 1, signature: { r: new Uint8Array(32), vs: new Uint8Array(32) } },
        reservedKaId: (BigInt(signer.address) << 96n) | 1n,
      })).rejects.toThrow('stop here');
      expect(approve.mock.calls[0].at(-1)).toBe(12);
    });

    it('approves when the account can not be read, and for an update', async () => {
      const { adapter, publish, update, sent, reverted } = await accountWith(10n);
      adapter.contracts.dkgPublishingConvictionNFT.agentToAccountId = async () => { throw new Error('missing response'); };
      expect((await settled(Promise.all([publish(), publish(), update()]))).error).toBeUndefined();
      expect(methods(sent())).toEqual(['publish', 'approve', 'publish', 'approve', 'update']);
      expect(reverted()).toBe(0);
    });
  });

  describe('a publish that was never sent', () => {
    const refusal = () => { throw Object.assign(new Error('insufficient funds for gas * price + value'), { code: 'INSUFFICIENT_FUNDS' }); };

    it('costs no approval each time it is refused for funds', async () => {
      const { endpoints, publish, sent } = setup();
      endpoints[0].onSend = (method) => { if (method === 'publish') refusal(); };
      for (let i = 0; i < 5; i += 1) expect((await settled(publish())).error).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
      expect(sent()).toEqual(['12 approve']);
      endpoints[0].onSend = undefined;
      expect((await settled(publish())).error).toBeUndefined();
      expect(sent()).toEqual(['12 approve', '13 publish']);
    });

    it('costs no approval when the signer or the write-ahead record fails', async () => {
      const { publish, sent, leaveAllowance } = setup();
      await settled(publish());
      leaveAllowance();
      vi.spyOn(ethers.BaseWallet.prototype, 'signTransaction').mockRejectedValueOnce(new Error('signer refused'));
      expect((await settled(publish())).error.message).toBe('signer refused');
      expect((await settled(publish(() => { throw new Error('disk full'); }))).error.message).toContain('disk full');
      expect((await settled(publish())).error).toBeUndefined();
      expect(sent()).toEqual(['12 approve', '13 publish', '14 publish']);
    });

    it('does not forget the publishes before it that are sent and not mined', async () => {
      const { chain, endpoints, publish, sent, reverted } = setup({ approvalPolicy: { mode: 'replenishing', targetAllowance: 2n * COST, refillBelowFraction: 0 } });
      chain.blockMs = BLOCK_MS;
      const first = publish();
      first.catch(() => {});
      await vi.advanceTimersByTimeAsync(BLOCK_MS + 1_500);
      endpoints[0].onSend = refusal;
      expect((await settled(publish())).error).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
      endpoints[0].onSend = undefined;
      expect((await settled(Promise.all([first, publish(), publish()]))).error).toBeUndefined();
      expect(sent()).toEqual(['12 approve', '13 publish', '14 publish', '15 approve', '16 publish']);
      expect(reverted()).toBe(0);
    });
  });

  describe('registering a graph', () => {
    it.each(['same', 'second'])('accounts for a pending deposit on the %s adapter', async which => {
      const signerWrites = new SignerWriteRegistry();
      const { chain, register, sent, reverted, leaveAllowance } = setup({ signerWrites });
      await settled(register());
      leaveAllowance();
      chain.blockMs = 30_000; // longer than the wait for the receipt
      expect((await settled(register())).error).toMatchObject({ code: 'RPC_TIMEOUT' });
      chain.blockMs = 0;
      const followUp = which === 'same' ? register : setup({ ledger: chain, signerWrites }).register;
      const reads = chain.depositReads;
      expect((await settled(followUp())).value).toMatchObject({ success: true });
      expect(sent()).toEqual([
        '12 approve', '13 createContextGraph', '14 createContextGraph', '15 approve', '16 createContextGraph']);
      expect(reverted()).toBe(0);
      expect(chain.depositReads).toBe(reads + 1);
    });

    it('reads no deposit when nothing is on its way and the allowance is there', async () => {
      const { chain, register, sent, leaveAllowance } = setup();
      await settled(register());
      leaveAllowance();
      const reads = chain.depositReads;
      expect((await settled(register())).value).toMatchObject({ success: true });
      expect(chain.depositReads).toBe(reads);
      expect(sent()).toEqual(['12 approve', '13 createContextGraph', '14 createContextGraph']);
    });
  });
});
