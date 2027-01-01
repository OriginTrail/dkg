// SPDX-License-Identifier: Apache-2.0

/**
 * What the chain adapter tells about a registration that is sent: the transaction, before the send,
 * and later whether it can still be mined.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { classifyContextGraphRegistrationFailure } from '../src/context-graph-registration-error.js';
import { isContextGraphNameHashOvertaken } from '../src/context-graph-name-hash-resolver.js';
import { runBeforeBroadcast, type SentContextGraphRegistration, type SentContextGraphRegistrationCall } from '../src/context-graph-registration-transaction.js';
import { fixture, historicalFixture, minimalConfig, NAME_HASH, OTHER_HASH } from './context-graph-name-hash-reverse-resolution.fixtures.js';
import { SignerWriteRegistry } from '../src/signer-write-state.js';
import { rpcRefusal } from './helpers/rpc-refusal.js';
import { fakeClock, settled, simulatedWalletChain } from './helpers/simulated-wallet-chain.js';

const WALLET = `0x${'11'.repeat(20)}`;
const NONCE = 12;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the transaction of a registration, before it is sent', () => {
  const PARAMS = { accessPolicy: 1, publishPolicy: 0 } as const;

  it('is given with its wallet, nonce and hash, and the approval of the deposit is not', async () => {
    fakeClock();
    const { adapter, chain, sent } = simulatedWalletChain();
    const signed: SentContextGraphRegistration[] = [];
    const beforeBroadcast = async (registration: SentContextGraphRegistration) => {
      expect(chain.sent.map(({ hash }) => hash)).not.toContain(registration.txHash);
      signed.push(registration);
    };

    expect((await settled(adapter.createOnChainContextGraph({ ...PARAMS, beforeBroadcast }))).error).toBeUndefined();

    expect(sent()).toEqual(['12 approve', '13 createContextGraph']);
    expect(signed).toEqual([{ txHash: chain.sent[1]!.hash, from: adapter.signer.address, nonce: 13, signedTx: expect.any(String) }]);
    expect(ethers.Transaction.from(signed[0]!.signedTx)).toMatchObject({ hash: signed[0]!.txHash, nonce: 13 });
  });

  it('is not sent when it could not be kept, and counts as not sent', async () => {
    fakeClock();
    const { adapter, sent } = simulatedWalletChain();
    const storeIsDown = new Error('the store is down');
    const beforeBroadcast = vi.fn(async (_registration: SentContextGraphRegistration) => { throw storeIsDown; });

    const { error } = await settled(adapter.createOnChainContextGraph({ ...PARAMS, beforeBroadcast }));

    expect(error).toBe(storeIsDown);
    expect(beforeBroadcast).toHaveBeenCalledTimes(1);
    const { to, nonce } = ethers.Transaction.from(beforeBroadcast.mock.calls[0]![0].signedTx);
    expect([to, nonce]).toEqual([ethers.getAddress(`0x${'cc'.repeat(20)}`), 13]);
    expect(classifyContextGraphRegistrationFailure(error)).toBe('definitive-failure');
    expect(sent()).toEqual(['12 approve']);
  });

  it('is not given when its nonce is not known', async () => {
    const hook = vi.fn(async () => undefined);
    await runBeforeBroadcast(hook, { txHash: '0x1', from: WALLET, signedTx: '0x' });
    expect(hook).not.toHaveBeenCalled();
  });
});

describe('a registration that is sent again', () => {
  const GRAPH = { accessPolicy: 1, publishPolicy: 0, publishAuthorityAccountId: 5n, participantAgents: [WALLET], nameHash: NAME_HASH } as const;
  const current = async () => undefined;
  /** The versions in the order of their first send: while the endpoint doesn't count one, it is sent again unchanged. */
  const versionsOf = (sends: readonly ethers.Transaction[]) => [...new Set(sends.map(({ hash }) => hash))];

  /** The create got an accepted answer and was then lost. `held`: the endpoint still counts it. `keeps`: how many versions can be stored. */
  async function lost({ held = false, baseFeePerGas = 100n, keeps = Infinity } = {}) {
    fakeClock();
    const signerWrites = new SignerWriteRegistry();
    const sim = simulatedWalletChain({ signerWrites });
    const { adapter, chain } = sim;
    const provider = adapter.providers[0];
    const { broadcastTransaction, getTransactionCount, getBlock } = provider;
    const state = { swallow: true, baseFeePerGas };
    const swallowed: ethers.Transaction[] = [];
    const kept: SentContextGraphRegistration[] = [];
    /** The registrations that reached the endpoint before they were kept. */
    const sentUnkept: string[] = [];
    provider.broadcastTransaction = async (signedTx: string) => {
      const tx = ethers.Transaction.from(signedTx);
      const isRegistration = tx.to === ethers.getAddress(`0x${'cc'.repeat(20)}`);
      if (isRegistration && !kept.some(({ txHash }) => txHash === tx.hash)) sentUnkept.push(tx.hash!);
      if (!state.swallow || !isRegistration) return broadcastTransaction(signedTx);
      swallowed.push(tx);
      return tx;
    };
    provider.getTransactionCount = async (address: string, tag: string) => {
      const count = await getTransactionCount(address, tag);
      return held && tag === 'pending' && swallowed.length > 0 ? Math.max(count, swallowed[0]!.nonce + 1) : count;
    };
    provider.getBlock = async (tag: string) => ({ ...await getBlock(tag), baseFeePerGas: state.baseFeePerGas });
    provider.getTransaction = async (hash: string) => (chain.receipts.has(hash) ? { hash } : null);

    const keep = async (registration: SentContextGraphRegistration) => {
      // Storing takes a while, and a send that doesn't wait for it would come first.
      await Promise.resolve();
      if (kept.length >= keeps) throw new Error('the store is down');
      kept.push(registration);
    };
    const { error } = await settled(adapter.createOnChainContextGraph({ ...GRAPH, beforeBroadcast: keep }));
    expect(error.message).toContain('timed out');
    expect(sim.sent()).toEqual(['12 approve']);
    state.swallow = false;
    return {
      ...sim, signerWrites, state, swallowed, kept, keep, sentUnkept, mine: broadcastTransaction as (signedTx: string) => Promise<unknown>,
      again: (sent = kept.at(-1)!, hook = keep, requireCurrent: (call: SentContextGraphRegistrationCall | undefined) => Promise<void> = current) => (
        settled<bigint>(adapter.resendContextGraphRegistration(sent, hook, requireCurrent))),
    };
  }

  it('keeps every version with higher fees before it is sent', async () => {
    const { kept, swallowed, sentUnkept, state, again } = await lost();
    expect(versionsOf(swallowed).length).toBeGreaterThan(1);
    expect(kept.map(({ txHash }) => txHash)).toEqual(versionsOf(swallowed));
    expect(new Set(kept.map(({ nonce }) => nonce))).toEqual(new Set([13]));

    state.swallow = true;
    const versions = kept.length;
    await again();
    expect(kept.length).toBeGreaterThan(versions);
    expect(kept.at(-1)!.txHash).toBe(swallowed.at(-1)!.hash);
    expect(sentUnkept).toEqual([]);
  });

  it('does not send a version with higher fees that could not be kept', async () => {
    const { kept, swallowed, sentUnkept, state, again } = await lost({ keeps: 1 });
    expect(kept).toHaveLength(1);
    expect(versionsOf(swallowed)).toEqual([kept[0]!.txHash]);
    const sends = swallowed.length;

    // Sent again, it goes out as it was kept, and no other version does.
    state.swallow = true;
    expect((await again()).error.message).toContain('timed out');
    expect(swallowed.length).toBeGreaterThan(sends);
    expect(versionsOf(swallowed)).toEqual([kept[0]!.txHash]);
    expect(sentUnkept).toEqual([]);
  });

  it.each([true, false])('uses its own nonce, whether or not the endpoint still counts the first one: %s', async (held) => {
    const { again, sent, adapter } = await lost({ held });
    expect(await adapter.providers[0].getTransactionCount(adapter.signer.address, 'pending')).toBe(held ? 14 : 13);
    expect(await again()).toMatchObject({ value: 7n });
    // No other nonce, and no second approval.
    expect(sent()).toEqual(['12 approve', '13 createContextGraph']);
  });

  it('is sent with higher fees when the base fee has left it behind, and is kept before that', async () => {
    const { again, kept, state, chain } = await lost();
    const before = kept.at(-1)!;
    state.baseFeePerGas = 50_000_000_000n;
    const { error } = await again(before, async () => { throw new Error('the store is down'); });
    expect(error.message).toBe('the store is down');
    expect(chain.sent).toHaveLength(1);

    expect(await again(before)).toMatchObject({ value: 7n });
    const after = kept.at(-1)!;
    const [first, second] = [before, after].map(({ signedTx }) => ethers.Transaction.from(signedTx));
    expect(second!.maxFeePerGas).toBeGreaterThanOrEqual(state.baseFeePerGas);
    expect(second!.maxPriorityFeePerGas! * 10n).toBeGreaterThanOrEqual(first!.maxPriorityFeePerGas! * 11n);
    expect(second).toMatchObject({ nonce: first!.nonce, data: first!.data, to: first!.to });
    expect(chain.sent.at(-1)).toEqual({ nonce: 13, method: 'createContextGraph', hash: after.txHash });
  });

  it('stays under the fee limit of the node', async () => {
    const { again, state, adapter, kept } = await lost();
    state.baseFeePerGas = 50_000_000_000n;
    adapter.maxFeePerGasWei = 60_000_000_000n;
    expect(await again()).toMatchObject({ value: 7n });
    expect(ethers.Transaction.from(kept.at(-1)!.signedTx).maxFeePerGas).toBe(60_000_000_000n);
  });

  const GWEI = 1_000_000_000n;

  it('is sent within the fee limit when that is lower now, with the same nonce', async () => {
    const { again, state, adapter, kept, sent, sentUnkept } = await lost({ baseFeePerGas: 40n * GWEI });
    const before = ethers.Transaction.from(kept.at(-1)!.signedTx);
    adapter.maxFeePerGasWei = 30n * GWEI;
    expect(before.maxFeePerGas).toBeGreaterThan(adapter.maxFeePerGasWei);

    // Nothing within the limit can be mined now, and the one over it isn't sent.
    const versions = kept.length;
    expect((await again()).error.message).toBe('chain.maxFeePerGasWei is below the current base fee');
    expect(kept).toHaveLength(versions);
    expect(sent()).toEqual(['12 approve']);

    state.baseFeePerGas = 10n * GWEI;
    expect(await again()).toMatchObject({ value: 7n });
    const after = ethers.Transaction.from(kept.at(-1)!.signedTx);
    expect(after.maxFeePerGas).toBe(30n * GWEI);
    expect(after.maxPriorityFeePerGas).toBeLessThanOrEqual(30n * GWEI);
    expect(after).toMatchObject({ nonce: before.nonce, data: before.data, to: before.to });
    expect(sent()).toEqual(['12 approve', '13 createContextGraph']);
    expect(sentUnkept).toEqual([]);
  });

  it('is not sent over the fee limit when its fees cannot be signed anew', async () => {
    const { again, adapter, kept, sent } = await lost();
    const { chainId, gasLimit, to, data } = ethers.Transaction.from(kept[0]!.signedTx);
    const signedTx = await adapter.signer.signTransaction({ type: 0, chainId, gasLimit, to, data, nonce: 13, gasPrice: 40n * GWEI });
    const older = { ...kept[0]!, signedTx, txHash: ethers.keccak256(signedTx) };
    kept.push(older);
    adapter.maxFeePerGasWei = 30n * GWEI;
    expect((await again(older)).error.message).toBe('it offers a gas price of 40000000000 wei, and chain.maxFeePerGasWei allows 30000000000. Raise that limit to send it');
    expect(sent()).toEqual(['12 approve']);
    adapter.maxFeePerGasWei = 40n * GWEI;
    expect(await again(older)).toMatchObject({ value: 7n });
    expect(sent()).toEqual(['12 approve', '13 createContextGraph']);
  });

  it('is the first one when that was mined meanwhile', async () => {
    const { again, mine, kept, sent } = await lost();
    await mine(kept.at(-1)!.signedTx);
    expect(await again()).toMatchObject({ value: 7n });
    expect(sent()).toEqual(['12 approve', '13 createContextGraph']);
  });

  it('is refused when a transaction from elsewhere has used the nonce', async () => {
    const { again, mine, sent, adapter, kept } = await lost();
    const { type, chainId, gasLimit, maxFeePerGas, maxPriorityFeePerGas } = ethers.Transaction.from(kept[0]!.signedTx);
    const data = new ethers.Interface(['function other(uint256)']).encodeFunctionData('other', [1n]);
    await mine(await adapter.signer.signTransaction({ type, chainId, gasLimit, maxFeePerGas, maxPriorityFeePerGas, nonce: 13, to: WALLET, data }));
    expect((await again()).error.message).toMatch(/nonce too low/);
    expect(sent()).toEqual(['12 approve', '13 other']);
  });

  it.each(['original', 'publisher'] as const)('does not replace an intervening write from the %s adapter', async source => {
    const node = await lost();
    const { again, sent, endpoints: [endpoint] } = node;
    const { write } = source === 'original' ? node
      : simulatedWalletChain({ ledger: node.chain, signerWrites: node.signerWrites });
    // It waits for the first registration to be counted, and then takes the free nonce.
    expect((await settled(write())).error).toBeUndefined();
    const sends = endpoint!.asked.sends;
    expect((await again()).error.message).toBe('another transaction of this node has nonce 13');
    expect(endpoint!.asked.sends).toBe(sends);
    expect(sent()).toEqual(['12 approve', '13 other']);
  });

  it('reserves a timed-out replay deposit against a sibling adapter after restart', async () => {
    const { kept, keep, chain, sent, reverted, leaveAllowance } = await lost();
    const signerWrites = new SignerWriteRegistry();
    const restarted = simulatedWalletChain({ ledger: chain, signerWrites });
    const publisher = simulatedWalletChain({ ledger: chain, signerWrites });
    leaveAllowance();
    // Longer than the replay window, within the sibling's 20s receipt budget.
    chain.blockMs = 15_000;
    const replay = restarted.adapter.resendContextGraphRegistration(kept.at(-1)!, keep, current);
    expect((await settled(replay)).error.message).toContain('timed out');
    chain.blockMs = 0;
    expect((await settled(publisher.register())).value).toMatchObject({ success: true });
    expect(sent()).toEqual(['12 approve', '13 createContextGraph', '14 approve', '15 createContextGraph']);
    expect(reverted()).toBe(0);
  });

  it('does not push out the registration of another graph that has got the nonce, which can be sent again itself', async () => {
    const { again, adapter, kept, keep, sent, state, chain, signerWrites } = await lost();
    const first = kept.at(-1)!;
    // The allowance is enough for both, so the second one needs no approval, which would take the nonce.
    vi.spyOn(signerWrites.forChain(100n).spends, 'total').mockReturnValue(0n);
    state.swallow = true;
    await settled(adapter.createOnChainContextGraph({ ...GRAPH, nameHash: OTHER_HASH, beforeBroadcast: keep }));
    state.swallow = false;
    expect(kept.at(-1)).toMatchObject({ nonce: 13 });
    expect((await again(first)).error.message).toBe('another transaction of this node has nonce 13');
    expect(sent()).toEqual(['12 approve']);
    expect(await again()).toMatchObject({ value: 7n });
    expect(chain.sent.at(-1)!.hash).toBe(kept.at(-1)!.txHash);
  });

  it('is sent only while its caller still wants what it says, asked when it is the turn of the wallet', async () => {
    const { again, adapter, kept, keep, sent, endpoints: [endpoint], chain: adapterLedger } = await lost();
    const sends = endpoint!.asked.sends;
    const refuse = vi.fn(async () => { throw new Error('a member was removed'); });
    expect((await again(undefined, undefined, refuse)).error.message).toBe('a member was removed');
    expect(refuse).toHaveBeenCalledWith({ ...GRAPH, participantAgents: [WALLET] });
    expect(endpoint!.asked.sends).toBe(sends);

    // After a restart the node knows nothing of the nonce, and here it can't read the transaction either.
    const restarted = simulatedWalletChain({ ledger: adapterLedger, signerWrites: new SignerWriteRegistry() });
    const { signedTx, ...record } = kept.at(-1)!;
    const other = ethers.Transaction.from(signedTx);
    Object.assign(other, { data: '0x12345678', signature: null });
    const unknown = vi.fn(async () => { throw new Error('unknown'); });
    const replay = restarted.adapter.resendContextGraphRegistration(
      { ...record, signedTx: await restarted.adapter.signer.signTransaction(other) }, keep, unknown);
    expect((await settled(replay)).error.message).toBe('unknown');
    expect(restarted.endpoints[0].asked.sends).toBe(0);
    expect(unknown).toHaveBeenCalledWith(undefined);
    expect(endpoint!.asked.sends).toBe(sends);

    // The wallet is busy: the question waits for its turn, too.
    const free = Promise.withResolvers<void>();
    const before = adapter.withSerializedSignerWrite(adapter.signer, () => free.promise, 'a write before it');
    const wanted = vi.fn(current);
    const last = adapter.resendContextGraphRegistration(kept.at(-1)!, keep, wanted);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(wanted).not.toHaveBeenCalled();
    free.resolve();
    expect((await settled(Promise.all([before, last]))).error).toBeUndefined();
    expect(wanted).toHaveBeenCalled();
    expect(sent()).toEqual(['12 approve', '13 createContextGraph']);
  });

  it('is compared after the read of the fees and after it is kept, right before each send', async () => {
    const { again, adapter, state, swallowed, kept, keep } = await lost();
    state.swallow = true;
    const versions = swallowed.length;
    let wanted = true;
    const ask = vi.fn(async () => { if (!wanted) throw new Error('the graph has changed'); });

    // It changes while the fees are read.
    const provider = adapter.providers[0];
    const { getBlock } = provider;
    provider.getBlock = async (tag: string) => { wanted = false; return getBlock(tag); };
    expect((await again(undefined, undefined, ask)).error.message).toBe('the graph has changed');
    expect(swallowed).toHaveLength(versions);
    provider.getBlock = getBlock;

    // It changes while a version with higher fees is stored: at once, and during the wait for the receipt.
    const changes = async (signed: SentContextGraphRegistration) => { await keep(signed); wanted = false; };
    wanted = true;
    state.baseFeePerGas = 50n * GWEI;
    expect((await again(kept[0], changes, ask)).error.message).toBe('the graph has changed');
    expect(swallowed).toHaveLength(versions);
    wanted = true;
    state.baseFeePerGas = 100n;
    expect((await again(kept[0], changes, ask)).error.message).toContain('timed out');
    expect(versionsOf(swallowed.slice(versions))).toEqual([kept[0]!.txHash]);

    // It changes before a check that would send the same version again.
    const sends = swallowed.length;
    ask.mockClear();
    wanted = true;
    const { getTransactionCount } = provider;
    provider.getTransactionCount = async (address: string, tag: string) => {
      if (tag === 'pending') wanted = false;
      return getTransactionCount(address, tag);
    };
    expect((await again(kept[0], keep, ask)).error.message).toContain('timed out');
    expect(swallowed.slice(sends).map(({ hash }) => hash)).toEqual([kept[0]!.txHash]);
    expect(ask.mock.calls.length).toBeGreaterThan(1);
    await expect(ask.mock.results.at(-1)?.value).rejects.toThrow('the graph has changed');
    wanted = true;
    provider.getTransactionCount = getTransactionCount;
    const beforeAllowed = swallowed.length;
    expect((await again(kept[0], keep, ask)).error.message).toContain('timed out');
    expect(swallowed.slice(beforeAllowed, beforeAllowed + 2).map(({ hash }) => hash)).toEqual([kept[0]!.txHash, kept[0]!.txHash]);
  });

  it('comes before a write that is asked for right after it, and leaves the next nonces as they are', async () => {
    const { adapter, chain, kept, keep, write, sent, signerWrites } = await lost();
    chain.blockMs = 3_000;
    const first = adapter.resendContextGraphRegistration(kept.at(-1)!, keep, current);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent().at(-1)).toBe('13 createContextGraph');
    expect((await settled(Promise.all([first, write()]))).error).toBeUndefined();
    expect((await settled(write())).error).toBeUndefined();
    expect(sent()).toEqual(['12 approve', '13 createContextGraph', '14 other', '15 other']);

    signerWrites.forChain(100n).sent.acceptedRegistration(adapter.signer.address, 13, '0x');
    expect((await settled(write())).error).toBeUndefined();
    expect(sent().at(-1)).toBe('16 other');
  });

  it('does not hold up the next write while a transaction before it is missing, and is mined after that one', async () => {
    const { chain, kept, keep } = await lost();
    // The approval is gone, too, and the node was started again since.
    Object.assign(chain.states.at(-1)!, { next: 12 });
    chain.sent.length = 0;
    const { adapter, write, sent } = simulatedWalletChain({ ledger: chain, signerWrites: new SignerWriteRegistry() });
    const provider = adapter.providers[0];
    const { broadcastTransaction } = provider;
    const queued: number[] = [];
    provider.broadcastTransaction = async (signedTx: string) => {
      const tx = ethers.Transaction.from(signedTx);
      if (tx.nonce <= chain.states.at(-1)!.next) return broadcastTransaction(signedTx);
      queued.push(tx.nonce);
      return tx;
    };
    const start = Date.now();
    const resent = adapter.resendContextGraphRegistration(kept.at(-1)!, keep, current).catch((error: Error) => error);
    while (queued.length === 0 && Date.now() - start < 1_000) await vi.advanceTimersByTimeAsync(1);
    expect((await settled(write())).error).toBeUndefined();
    expect(Date.now() - start).toBeLessThan(1_000);
    expect((await resent).message).toBe("it has nonce 13, and the wallet's transaction with nonce 12 has to be mined before it");
    expect(queued).toEqual([13]);
    expect(sent()).toEqual(['12 other']);

    expect(await settled(adapter.resendContextGraphRegistration(kept.at(-1)!, keep, current)))
      .toMatchObject({ value: 7n });
    expect(sent()).toEqual(['12 other', '13 createContextGraph']);
  });

  it('holds the turn of the wallet for one receipt timeout, and raises its fees in it', async () => {
    const { again, state, swallowed, adapter } = await lost();
    state.swallow = true;
    const before = swallowed.length;
    const { error, tookMs } = await again();
    expect(error.message).toContain('timed out');
    expect(tookMs).toBeGreaterThan(adapter.receiptTimeoutMs * 0.8);
    expect(tookMs).toBeLessThan(adapter.receiptTimeoutMs * 1.2);
    expect(versionsOf(swallowed.slice(before))).toHaveLength(3);
  });

  it('does not add up its fees over many tries', async () => {
    const { again, state, swallowed } = await lost();
    state.swallow = true;
    const first = swallowed[0]!;
    let before = first;
    for (let i = 0; i < 12; i += 1) {
      before = swallowed.at(-1)!;
      await again();
    }
    const last = swallowed.at(-1)!;
    // Nothing has changed on the chain, so a new registration would offer what the first one did.
    for (const fee of ['maxFeePerGas', 'maxPriorityFeePerGas'] as const) {
      expect(last[fee]).toBeGreaterThanOrEqual(first[fee]! * 3n);
      expect(last[fee]).toBeLessThan(first[fee]! * 4n);
    }
    expect(before.hash).toBe(last.hash);
    // The chain asks for more now.
    state.baseFeePerGas = 50_000_000_000n;
    state.swallow = false;
    expect(await again()).toMatchObject({ value: 7n });
  });

  it.each(['already known', 'AlreadyKnown'])('waits for it when the endpoint says "%s"', async (answer) => {
    const { again, adapter, mine, sent } = await lost();
    adapter.providers[0].broadcastTransaction = async (signedTx: string) => { await mine(signedTx); throw rpcRefusal(answer, signedTx); };
    expect(await again()).toMatchObject({ value: 7n });
    expect(sent()).toEqual(['12 approve', '13 createContextGraph']);
  });

  it('is not sent by another wallet or to another contract', async () => {
    const { again, adapter, sent } = await lost();
    const { signer, contracts } = adapter;
    adapter.signer = ethers.Wallet.createRandom();
    expect((await again()).error.message).toMatch(/registers with the wallet 0x\w{40} now/);
    adapter.signer = signer;
    contracts.contextGraphs = new ethers.Contract(WALLET, []);
    expect((await again()).error.message).toMatch(/go to another contract now/);
    expect(sent()).toEqual(['12 approve']);
  });
});

interface Endpoint {
  /** The wallet's count and the newest graph at the finalized block. */
  count?: number;
  newest?: bigint;
  chainId?: bigint;
  finalized?: 'missing' | 'refused';
}

/** An adapter with these endpoints. Each has a finalized block of its own, and `asked` has the block of every read beside it. */
function endpoints(...list: Endpoint[]): any {
  const adapter: any = new EVMChainAdapter({ ...minimalConfig(), chainId: 'gnosis:100' });
  adapter.init = async () => {};
  const asked: Array<{ own: number; block: number }> = adapter.asked = [];
  adapter.providers = list.map(({ count = 0, newest = 0n, chainId = 100n, finalized }, index) => ({
    getNetwork: async () => ({ chainId }),
    getBlock: async (tag: string) => {
      if (tag !== 'finalized') return { number: 200 };
      if (finalized === 'refused') throw new Error('unknown block tag');
      return finalized === 'missing' ? null : { number: 150 + index };
    },
    getTransactionCount: async (address: string, block: number) => {
      expect(address).toBe(WALLET);
      asked.push({ own: 150 + index, block });
      return count;
    },
    newestAt: async (block: number) => {
      asked.push({ own: 150 + index, block });
      return newest;
    },
  }));
  adapter.validatedRpcEndpoint = (provider: unknown) => ({ providerForRequest: async () => provider });
  adapter.contracts = { contextGraphStorage: {} };
  adapter.rebindContract = (_storage: unknown, provider: any) => ({
    getLatestContextGraphId: ({ blockTag }: { blockTag: number }) => provider.newestAt(blockTag),
  });
  return adapter;
}

describe('whether a sent registration can still be mined', () => {
  const read = async (...list: Endpoint[]) => {
    const adapter = endpoints(...list);
    const answer = await adapter.readFinalizedRegistryPastNonce({ from: WALLET, nonce: NONCE });
    for (const { own, block } of adapter.asked) expect(block).toBe(own);
    // Both reads of every endpoint that has used the nonce.
    if (answer !== null) expect(adapter.asked.length).toBeGreaterThan(list.length);
    return answer;
  };

  it.each<[string, Endpoint[], bigint | null]>([
    ['its nonce is used in a finalized block', [{ count: 13, newest: 40n }], 40n],
    ['its nonce is the next one', [{ count: 12, newest: 40n }], null],
    ['the wallet is before its nonce', [{ count: 3, newest: 40n }], null],
    ['the endpoint has no finalized block', [{ count: 13, finalized: 'missing' }], null],
    ['the endpoint does not know the word', [{ count: 13, finalized: 'refused' }], null],
    ['the endpoint is on another chain', [{ count: 13, chainId: 8453n }], null],
    ['one of two endpoints is behind', [{ count: 13, newest: 40n }, { count: 12, newest: 39n }], null],
    ['two of three endpoints are behind', [{ count: 12 }, { count: 13, newest: 40n }, { count: 12 }], null],
    ['one of three endpoints is behind', [{ count: 13, newest: 40n }, { count: 12 }, { count: 14, newest: 41n }], 41n],
    ['one of three endpoints is down', [{ finalized: 'refused' }, { count: 13, newest: 41n }, { count: 14, newest: 40n }], 41n],
  ])('%s', async (_case, list, newest) => {
    expect(await read(...list)).toEqual(newest === null ? null : { newestContextGraphId: newest });
  });

  it('ends with its caller', async () => {
    const gone = new Error('the caller is gone');
    await expect(endpoints({ count: 13 }).readFinalizedRegistryPastNonce({ from: WALLET, nonce: NONCE }, { signal: AbortSignal.abort(gone) }))
      .rejects.toBe(gone);
  });
});

describe('a name lookup that has to know a certain graph', () => {
  it('answers once the endpoints know it, and has no answer before', async () => {
    const { adapter, hashes, setLatestId } = fixture([OTHER_HASH]);
    const lookUp = (newestContextGraphId: bigint) => adapter.resolveContextGraphIdsByNameHashes([NAME_HASH], { newestContextGraphId });
    expect((await lookUp(1n)).get(NAME_HASH)).toBeNull();

    const behind = await lookUp(2n).catch((error: unknown) => error);
    expect(isContextGraphNameHashOvertaken(behind)).toBe(true);
    expect((behind as Error).message).toMatch(/has 2 Context Graphs, but the RPC endpoints know only 1/);

    hashes.set(2n, NAME_HASH);
    setLatestId(2n);
    expect((await lookUp(2n)).get(NAME_HASH)).toBe(2n);
  });

  it('holds the scan of the creation events to it, too', async () => {
    const { adapter, setLatestId } = historicalFixture([[]], 65n);
    const lookUp = (newestContextGraphId: bigint) => adapter.resolveContextGraphIdsByNameHashes([ethers.id('free')], { newestContextGraphId });
    expect((await lookUp(65n)).get(ethers.id('free'))).toBeNull();

    // The scan reads its own counter, 65, at the head it pinned.
    setLatestId(66n);
    await expect(lookUp(66n)).rejects.toThrow(/has 66 Context Graphs, but the RPC endpoints know only 65/);
  });
});
