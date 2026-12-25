// SPDX-License-Identifier: Apache-2.0
/**
 * A write that takes TRAC while an earlier one of the same wallet is accepted but not mined: the
 * allowance and the estimate an endpoint gives don't show yet what the earlier one will take.
 * What stands in for the chain and the endpoints: helpers/simulated-wallet-chain.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeClock, settled, simulatedWalletChain as setup } from './helpers/simulated-wallet-chain.js';

const BLOCK_MS = 5_000;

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

  describe('registering a graph', () => {
    it('approves its deposit when an earlier registration timed out and is mined later', async () => {
      const { chain, register, sent, reverted, leaveAllowance } = setup();
      await settled(register());
      leaveAllowance();
      chain.blockMs = 30_000; // longer than the wait for the receipt
      expect((await settled(register())).error).toMatchObject({ code: 'RPC_TIMEOUT' });
      chain.blockMs = 0;
      const reads = chain.depositReads;
      expect((await settled(register())).value).toMatchObject({ success: true });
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
