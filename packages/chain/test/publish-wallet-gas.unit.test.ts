import type { BoundSignerWrites } from '../src/signer-write-state.js';
// SPDX-License-Identifier: Apache-2.0
/**
 * A publish whose wallet turns out to be short of gas money, on a node with several wallets.
 * What stands in for the chain and the endpoint: helpers/several-wallets-chain.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { enrichEvmError } from '../src/evm-adapter-errors.js';
import { isGasRefusal, nameWalletShortForUpdate, refusedApproval, refuseWhenShortOfGas, ShortWallets, statedShortfall } from '../src/publish-wallet-gas.js';
import { fakeClock, settled } from './helpers/simulated-wallet-chain.js';
import {
  APPROVAL_COST, costOf, EPOCHS, PLENTY, PUBLISH_COST, refusedByEndpoint, severalWalletsChain as setup, TRAC,
} from './helpers/several-wallets-chain.js';

/** Enough for any selection that only asks whether there is gas money, too little for a publish. */
const SHORT = PUBLISH_COST / 2n;

let warnings: string[];
beforeEach(() => { warnings = fakeClock(); });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a publish whose wallet cannot pay the gas', () => {
  it.each(['proposed by the node', 'left open'])('is sent by another wallet when the address is %s', async (how) => {
    const node = setup([SHORT, PLENTY]);
    node.allowAll();
    const { value, error } = await settled(how === 'left open' ? node.publish() : node.publishSuggested());
    expect(error).toBeUndefined();
    expect(node.sent()).toEqual(['1 publish 7']);
    expect(value.publisherAddress).toBe(node.wallets[1]!.address);
    expect(node.recorded).toEqual([node.chain.sent[0]!.hash]);
    expect(node.chain.asked.sends).toBe(1);
    expect(warnings.filter((line) => line.includes('nothing was signed'))).toHaveLength(1);
  });

  it('is sent by another wallet when the approval already is too much for the first', async () => {
    const node = setup([APPROVAL_COST / 2n, PLENTY]);
    expect((await settled(node.publishSuggested())).error).toBeUndefined();
    expect(node.sent()).toEqual(['1 approve 7', '1 publish 8']);
    expect(node.recorded).toHaveLength(1);
  });

  it('is sent by another wallet when the first could pay for its approval only', async () => {
    const node = setup([APPROVAL_COST + SHORT, PLENTY]);
    expect((await settled(node.publishSuggested())).error).toBeUndefined();
    expect(node.sent()).toEqual(['0 approve 7', '1 approve 7', '1 publish 8']);
    expect(node.recorded).toEqual([node.chain.sent[2]!.hash]);
  });

  it('asks each of four short wallets once, sends nothing, and lists them with what the publish needs', async () => {
    const node = setup([SHORT, SHORT, SHORT, SHORT]);
    node.allowAll();
    const { error } = await settled(node.publishSuggested());
    expect(error).toMatchObject({ code: 'NO_FUNDED_PUBLISHER_WALLET', cause: { code: 'INSUFFICIENT_FUNDS' } });
    expect(error.balances.map((entry: { address: string }) => entry.address)).toEqual(node.wallets.map((w) => w.address));
    expect(error.message).toContain(`needs up to ${ethers.formatEther(PUBLISH_COST)} gas`);
    expect(node.chain.asked.sends).toBe(0);
    expect(node.recorded).toEqual([]);
  });

  it('says that the publish comes on top when no wallet can pay even for the approval', async () => {
    const node = setup([APPROVAL_COST / 2n, APPROVAL_COST / 2n]);
    const { error } = await settled(node.publishSuggested());
    expect(error).toMatchObject({ code: 'NO_FUNDED_PUBLISHER_WALLET' });
    expect(error.message).toContain(
      `needs up to ${ethers.formatEther(APPROVAL_COST)} gas for the TRAC approval alone, and the publish itself comes on top`);
    expect(node.chain.asked.sends).toBe(0);
  });

  it('names the cost of the publish once a wallet has paid for its approval', async () => {
    const node = setup([APPROVAL_COST / 2n, APPROVAL_COST + SHORT]);
    const { error } = await settled(node.publishSuggested());
    expect(error.message).toContain(`This one needs up to ${ethers.formatEther(PUBLISH_COST)} gas. `);
    expect(node.sent()).toEqual(['1 approve 7']);
  });

  it('tries a third wallet when the second was emptied in the meantime', async () => {
    const node = setup([SHORT, PLENTY, PLENTY]);
    node.allowAll();
    const estimate = node.adapter.prepareV10WithAllowanceRecovery.bind(node.adapter);
    node.adapter.prepareV10WithAllowanceRecovery = async (signer: { address: string }, ...rest: unknown[]) => {
      const prepared = await estimate(signer, ...rest);
      if (signer.address === node.wallets[1]!.address) {
        node.wallets[1]!.native = SHORT;
        node.adapter.fundingCache.clear();
      }
      return prepared;
    };
    expect((await settled(node.publishSuggested())).error).toBeUndefined();
    expect(node.sent()).toEqual(['2 publish 7']);
  });

  it.each([
    ['may not publish into the graph', (w: { authorized: boolean }) => { w.authorized = false; }],
    ['has too little TRAC', (w: { trac: bigint }) => { w.trac = TRAC - 1n; }],
  ])('never goes to a wallet that %s', async (_name, change) => {
    const node = setup([SHORT, PLENTY]);
    node.allowAll();
    change(node.wallets[1]!);
    expect((await settled(node.publishSuggested())).error).toMatchObject({ code: 'NO_FUNDED_PUBLISHER_WALLET' });
    expect(node.chain.asked.sends).toBe(0);
  });

  it('counts the TRAC that the other wallet\'s own publish on its way will take', async () => {
    const node = setup([SHORT, PLENTY]);
    node.allowAll();
    node.wallets[1]!.trac = 2n * TRAC - 1n;
    (await node.adapter.signerWrites.withState((state: BoundSignerWrites) => state.spends)).record(node.wallets[1]!.address, { to: `0x${'aa'.repeat(20)}`, nonce: 6 }, TRAC);
    expect((await settled(node.publishSuggested())).error).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(node.chain.asked.sends).toBe(0);
  });

  it('stays with a configured address, without a look at its balance', async () => {
    const node = setup([SHORT, PLENTY]);
    node.allowAll();
    const { error } = await settled(node.publish({ publisherAddress: node.wallets[0]!.address }));
    expect(error).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(node.sent()).toEqual([]);
    expect(node.recorded).toHaveLength(1);
    expect(node.chain.asked.sends).toBe(1);
  });
});

describe('whether gas is all that is missing', () => {
  type Node = ReturnType<typeof setup>;
  const refusalOf = async (work: Promise<unknown>) => {
    const { error } = await settled(work);
    expect(error).toMatchObject({ code: 'NO_FUNDED_PUBLISHER_WALLET' });
    return error.onlyGasMissing;
  };
  const planned = (node: Node, over = {}) => refusalOf(node.adapter.resolvePublisherPublishPlan({
    contextGraphId: 7n, effectiveByteSize: 100n, defaultPublishEpochs: EPOCHS, ...over,
  }));

  it.each<[string, boolean, (node: Node) => void]>([
    ['every wallet has the TRAC', true, () => {}],
    ['one wallet has the TRAC', true, ({ wallets }) => { wallets[0]!.trac = 0n; }],
    ['no wallet has the TRAC', false, ({ wallets }) => { for (const wallet of wallets) wallet.trac = TRAC - 1n; }],
    ['the wallet with the TRAC may not publish', false, ({ wallets }) => { wallets[0]!.trac = 0n; wallets[1]!.authorized = false; }],
    ['a Conviction Account pays', true, ({ adapter, wallets }) => {
      for (const wallet of wallets) wallet.trac = 0n;
      adapter.isConvictionFundedAgent = async (address: string) => address === wallets[1]!.address;
    }],
    ['the TRAC cannot be read', false, ({ adapter }) => { adapter.readTracBalance = async () => null; }],
  ])('says it right before and after planning when %s', async (_name, onlyGas, change) => {
    const empty = setup([0n, 0n]);
    change(empty);
    expect(await planned(empty)).toBe(onlyGas);
    // Some gas money, but too little for this publish: seen only once it is prepared.
    const short = setup([SHORT, SHORT]);
    short.allowAll();
    change(short);
    expect(await refusalOf(short.publish({ publisherAddress: short.wallets[0]!.address, publisherAddressIsSuggestion: true }))).toBe(onlyGas);
  });

  it('counts only the configured wallet when there is one', async () => {
    const node = setup([PLENTY, 0n]);
    node.wallets[0]!.trac = 0n;
    expect(await planned(node)).toBe(true);
    expect(await planned(node, { publisherAddress: node.wallets[0]!.address })).toBe(false);
    node.allowAll();
    node.adapter.prepareV10WithAllowanceRecovery = async () => { throw new Error('execution reverted: ERC20: transfer amount exceeds balance'); };
    expect(await refusalOf(node.publish({ publisherAddress: node.wallets[0]!.address }))).toBe(false);
  });
});

describe('a publish that a Conviction Account pays for', () => {
  /** `lifetimes`: the lifetime each wallet's account pays for; 0 without one. */
  function withAccounts(lifetimes: number[]) {
    const node = setup([SHORT, PLENTY, PLENTY]);
    node.allowAll();
    node.adapter.isConvictionFundedAgent = async (address: string, _cost: bigint, epochs?: number) => {
      const lifetime = lifetimes[node.wallets.findIndex((w) => w.address === address)]!;
      return lifetime !== 0 && (epochs === undefined || lifetime === epochs);
    };
    return node;
  }

  it('goes to a wallet whose account pays for the same lifetime', async () => {
    const node = withAccounts([EPOCHS, 0, EPOCHS]);
    node.wallets[2]!.trac = 0n;
    expect((await settled(node.publishSuggested())).error).toBeUndefined();
    expect(node.sent()).toEqual(['2 publish 7']);
  });

  it('does not take the TRAC of another wallet instead', async () => {
    const node = withAccounts([EPOCHS, 0, EPOCHS + 1]);
    expect((await settled(node.publishSuggested())).error).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(node.sent()).toEqual([]);
    expect(node.recorded).toEqual([]);
  });

  it('stays with its wallet when nobody can say who would pay', async () => {
    const node = withAccounts([0, 0, 0]);
    node.adapter.isConvictionFundedAgent = async () => { throw new Error('no answer'); };
    expect((await settled(node.publishSuggested())).error).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(node.sent()).toEqual([]);
  });
});

describe('planning a publish for a wallet that has too little TRAC', () => {
  const plan = (node: ReturnType<typeof setup>, over = {}) => settled(node.adapter.resolvePublisherPublishPlan({
    contextGraphId: 7n, effectiveByteSize: 100n, defaultPublishEpochs: EPOCHS, publisherAddress: node.wallets[0]!.address, ...over,
  }));

  it('looks at the other wallets when the node proposed it itself', async () => {
    const node = setup([PLENTY, PLENTY]);
    node.wallets[0]!.trac = 1n;
    expect((await plan(node, { publisherAddressIsSuggestion: true })).value)
      .toMatchObject({ publisherAddress: node.wallets[1]!.address, publishEpochs: EPOCHS, tokenAmount: 1_200n });
  });

  it('keeps the proposed wallet when it has enough', async () => {
    const node = setup([PLENTY, PLENTY]);
    expect((await plan(node, { publisherAddressIsSuggestion: true })).value).toMatchObject({ publisherAddress: node.wallets[0]!.address });
  });

  it('refuses when it is configured, and when no other wallet has enough either', async () => {
    const node = setup([PLENTY, PLENTY]);
    node.wallets[0]!.trac = 1n;
    expect((await plan(node)).error).toMatchObject({ code: 'NO_FUNDED_PUBLISHER_WALLET', balances: [{ address: node.wallets[0]!.address }] });
    node.wallets[1]!.trac = 1n;
    const { error } = await plan(node, { publisherAddressIsSuggestion: true });
    expect(error).toMatchObject({ code: 'NO_FUNDED_PUBLISHER_WALLET' });
    expect(error.balances).toHaveLength(2);
  });
});

describe('a wallet that a publish left before the signature', () => {
  it('uses the same nonce for its next transaction, and its TRAC allowance is free again', async () => {
    const node = setup([SHORT, PLENTY]);
    node.allowAll();
    expect((await settled(node.publishSuggested())).error).toBeUndefined();
    expect((await node.adapter.signerWrites.withState((state: BoundSignerWrites) => state.spends)).total(node.wallets[0]!.address, `0x${'aa'.repeat(20)}`)).toBe(0n);
    node.wallets[0]!.native = PLENTY;
    expect((await settled(node.write(0))).error).toBeUndefined();
    expect(node.sent()).toEqual(['1 publish 7', '0 other 7']);
  });

  it('does not hold up what waits behind the publish', async () => {
    const node = setup([costOf(60_000n), PLENTY]);
    node.allowAll();
    node.chain.blockMs = 5_000;
    const address = node.wallets[0]!.address;
    let behind: Promise<unknown> | undefined;
    const serializer = await node.adapter.signerWrites.withState((state: BoundSignerWrites) => state.serializer);
    let inLane = 0;
    const prepare = node.adapter.prepareV10WithAllowanceRecovery.bind(node.adapter);
    node.adapter.prepareV10WithAllowanceRecovery = (...args: unknown[]) => {
      // The publish holds the lane of the first wallet here, so this write has to wait for it.
      if (!behind) {
        behind = node.write(0);
        behind.catch(() => {});
        inLane = serializer.depth(address);
      }
      return prepare(...args);
    };
    const publish = node.publish({ publisherAddress: address, publisherAddressIsSuggestion: true });
    publish.catch(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    expect(inLane).toBe(2);
    expect(node.sent().sort()).toEqual(['0 other 7', '1 publish 7']);
    expect((await settled(Promise.all([publish, behind]))).error).toBeUndefined();
  });

  it('gives way for two publishes at once, each sent exactly once', async () => {
    const node = setup([SHORT, PLENTY]);
    node.allowAll();
    const address = node.wallets[0]!.address;
    const suggested = { publisherAddress: address, publisherAddressIsSuggestion: true };
    expect((await settled(Promise.all([node.publish(suggested), node.publish(suggested)]))).error).toBeUndefined();
    expect(node.sent()).toEqual(['1 publish 7', '1 publish 8']);
    expect(node.recorded).toEqual(node.chain.sent.map((tx) => tx.hash));
  });
});

describe('a publish that may have left the node', () => {
  it.each([
    ['is refused for gas money', () => refusedByEndpoint(10_485_157_529_943n, 16_429_050_379_664n), 1],
    ['ends in a timeout', () => Object.assign(new Error('request timed out'), { code: 'TIMEOUT' }), undefined],
    ['loses the connection', () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), undefined],
  ])('stays with its wallet when the send %s', async (_name, answer, sends) => {
    const node = setup([PLENTY, PLENTY]);
    node.allowAll();
    const senders = new Set<string>();
    node.chain.onSend = (_method, from) => { senders.add(from.address); throw answer(); };
    expect((await settled(node.publishSuggested())).error).toBeDefined();
    expect(senders.size).toBe(1);
    if (sends !== undefined) expect(node.chain.asked.sends).toBe(sends);
    expect(node.recorded).toHaveLength(1);
  });

  it('stays with its wallet when the send of the approval is refused', async () => {
    const node = setup([PLENTY, PLENTY]);
    node.chain.onSend = () => { throw refusedByEndpoint(1n, 2n); };
    expect((await settled(node.publishSuggested())).error).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(node.chain.asked.sends).toBe(1);
    expect(node.recorded).toEqual([]);
  });

  it('lets another wallet go first in the next attempt', async () => {
    const node = setup([PLENTY, PLENTY, PLENTY]);
    node.allowAll();
    node.chain.onSend = (_method, from) => { from.native = SHORT; };
    expect((await settled(node.publishSuggested())).error).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    node.chain.onSend = undefined;
    node.adapter.signerIndex = 0;
    expect((await settled(node.publishSuggested())).error).toBeUndefined();
    expect(node.sent()).toEqual(['1 publish 7']);
  });
});

describe('what the check asks and what it lets through', () => {
  it('asks for no balance when the known one is twice the cost', async () => {
    const node = setup([2n * PUBLISH_COST, PLENTY]);
    node.allowAll();
    const publisherAddress = await node.adapter.getAuthorizedPublisherAddress(7n);
    const before = { ...node.chain.asked };
    expect((await settled(node.publish({ publisherAddress, publisherAddressIsSuggestion: true }))).error).toBeUndefined();
    expect(node.chain.asked).toEqual({ ...before, estimate: before.estimate + 1, sends: before.sends + 1 });
    expect(node.sent()).toEqual(['0 publish 7']);
  });

  it('asks once when the balance is just enough, and lets the publish go', async () => {
    const node = setup([PUBLISH_COST, PLENTY]);
    node.allowAll();
    const publisherAddress = await node.adapter.getAuthorizedPublisherAddress(7n);
    const before = node.chain.asked.balance;
    expect((await settled(node.publish({ publisherAddress, publisherAddressIsSuggestion: true }))).error).toBeUndefined();
    expect(node.chain.asked.balance).toBe(before + 1);
    expect(node.sent()).toEqual(['0 publish 7']);
  });

  it('lets the publish go when the balance cannot be read', async () => {
    const node = setup([PUBLISH_COST, PLENTY]);
    node.allowAll();
    node.chain.onBalance = () => { throw new Error('no answer'); };
    expect((await settled(node.publish({
      publisherAddress: node.wallets[0]!.address, publisherAddressIsSuggestion: true,
    }))).error).toBeUndefined();
    expect(node.sent()).toEqual(['0 publish 7']);
  });

  it('checks nothing without a gas limit or a fee, and counts what the transaction carries', async () => {
    const signer = { address: 'w', provider: { getBalance: async () => 100n } } as never;
    await expect(refuseWhenShortOfGas({ transaction: { maxFeePerGas: 1n }, signer }, 0n)).resolves.toBeUndefined();
    await expect(refuseWhenShortOfGas({ transaction: { gasLimit: 1n }, signer }, 0n)).resolves.toBeUndefined();
    await expect(refuseWhenShortOfGas({ transaction: { gasLimit: 50n, gasPrice: 2n }, signer }, 0n)).resolves.toBeUndefined();
    await expect(refuseWhenShortOfGas({ transaction: { gasLimit: 50n, gasPrice: 2n, value: 1n }, signer }, 0n))
      .rejects.toThrow('insufficient funds for gas: balance 100, tx cost 101');
  });
});

describe('other writes of a wallet that is short', () => {
  it.each(['proof', 'receipt batch'] as const)('a %s is not moved, and the next one takes another wallet', async (kind) => {
    const node = setup([PLENTY, PLENTY]);
    const { adapter, chain, wallets } = node;
    const contract = new ethers.Contract(`0x${'aa'.repeat(20)}`, ['function other(uint256 id)']);
    const send = () => adapter.sendFromRegisteredSigner((signer: unknown) => (kind === 'proof'
      ? adapter.sendContractTransaction(contract, 'other', [1n], signer, 'submitProof')
      : adapter.dispatchSerializedV10Write(signer, kind, undefined, async ({ prepare }: { prepare: (...args: unknown[]) => Promise<unknown> }) => adapter.signPreparedTransaction(
        await prepare(contract, 'other', [1n], kind)), () => { throw new Error('no receipt'); })));
    chain.onSend = (_method, from) => { from.native = 1n; };
    expect((await settled(send())).error).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(chain.asked.sends).toBe(1);
    chain.onSend = undefined;
    adapter.signerIndex = 0;
    expect((await settled(send())).error).toBeUndefined();
    expect(node.sent()).toEqual(['1 other 7']);
    expect(wallets[0]!.native).toBe(1n);
  });
});

describe('a proof after a publish was refused for gas money', () => {
  /** The first wallet is too short for a publish, and has plenty for a proof. */
  async function afterRefusedPublish(otherLane: 'idle' | 'busy' | 'stalled') {
    const node = setup([SHORT, PLENTY]);
    const { adapter, wallets } = node;
    adapter.shortWallets.note(wallets[0]!.address, { balance: SHORT, cost: PUBLISH_COST, queued: 0n }, undefined);
    const serializer = await adapter.signerWrites.withState((state: BoundSignerWrites) => state.serializer);
    serializer.state = (address: string) => (address === wallets[1]!.address ? otherLane : 'idle');
    adapter.signerIndex = 0;
    return node;
  }

  it.each(['busy', 'stalled'] as const)('takes that wallet as before when the lane of the other is %s', async (lane) => {
    const node = await afterRefusedPublish(lane);
    expect((await settled(node.adapter.nextRandomSamplingSigner())).value).toMatchObject({ address: node.wallets[0]!.address });
  });

  it('takes the other wallet when both are idle', async () => {
    const node = await afterRefusedPublish('idle');
    expect((await settled(node.adapter.nextRandomSamplingSigner())).value).toMatchObject({ address: node.wallets[1]!.address });
  });

  it('takes them in turn, as before, when the node is set to ignore the lanes', async () => {
    const node = await afterRefusedPublish('stalled');
    node.adapter.idleAwareSelectionDisabled = true;
    expect((await settled(node.adapter.nextRandomSamplingSigner())).value).toMatchObject({ address: node.wallets[0]!.address });
  });
});

describe('the note on a wallet that was refused', () => {
  const candidate = (address: string, native: bigint | null) => ({ candidate: { address }, funding: { native } });
  const first = (notes: ShortWallets, native: bigint | null) =>
    notes.preferPaying([candidate('A', native), candidate('b', 1n)])[0]!.candidate.address;

  it('ends when the balance covers what was asked for, and not before', () => {
    const notes = new ShortWallets();
    notes.note('a', { balance: 5n, cost: 10n, queued: 3n }, undefined);
    expect(first(notes, 12n)).toBe('b');
    expect(first(notes, null)).toBe('b');
    expect(first(notes, 13n)).toBe('A');
    expect(first(notes, 5n)).toBe('A');
  });

  it('ends when the balance has grown, if the refusal named no cost', () => {
    const notes = new ShortWallets();
    notes.note('a', undefined, 5n);
    expect(first(notes, 5n)).toBe('b');
    expect(first(notes, 6n)).toBe('A');
  });

  it('ends after an hour, and never leaves a node without a wallet', () => {
    const notes = new ShortWallets();
    notes.note('a', undefined, undefined);
    notes.note('b', undefined, null);
    expect(first(notes, 9n)).toBe('A');
    vi.setSystemTime(Date.now() + 60 * 60_000);
    expect(first(notes, 9n)).toBe('A');
    notes.note('b', undefined, null);
    expect(notes.preferPaying([candidate('b', 9n), candidate('a', 9n)])[0]!.candidate.address).toBe('a');
  });
});

describe('what a refusal says', () => {
  it('reads the numbers of an endpoint through the error of ethers', () => {
    const refusal = refusedByEndpoint(10_485_157_529_943n, 16_429_050_379_664n);
    expect(isGasRefusal(refusal)).toBe(true);
    expect(statedShortfall(refusal)).toEqual({ balance: 10_485_157_529_943n, cost: 938_288n * 17_509_603n, queued: 0n });
    expect(statedShortfall(new Error('insufficient funds: balance 5, queued cost 3, tx cost 10, overshot 8')))
      .toEqual({ balance: 5n, cost: 10n, queued: 3n });
    expect(statedShortfall(new Error('insufficient funds'))).toBeUndefined();
  });

  it('takes no revert for a refusal, whatever its reason says', () => {
    expect(isGasRefusal(Object.assign(new Error('insufficient funds'), { code: 'CALL_EXCEPTION' }))).toBe(false);
    expect(isGasRefusal(new Error('execution reverted: insufficient funds'))).toBe(false);
  });

  it('names the wallet of an update and what it needs, in gas or in TRAC', () => {
    const gas = nameWalletShortForUpdate(refusedByEndpoint(10n ** 17n, 2n * 10n ** 17n), '0xWallet') as Error & { code: string };
    expect(gas.message).toMatch(/^Wallet 0xWallet cannot pay for this update: it holds 0\.1 of the network's gas token, and the transaction needs up to 0\.2\. Top up this wallet/);
    expect(gas.code).toBe('INSUFFICIENT_FUNDS');
    expect((nameWalletShortForUpdate(new Error('insufficient funds'), '0xWallet') as Error).message).toContain('too little');
    expect((nameWalletShortForUpdate(refusedApproval(refusedByEndpoint(10n ** 17n, 2n * 10n ** 17n)), '0xWallet') as Error).message)
      .toContain('the TRAC approval alone needs up to 0.2, with the update itself on top');

    const data = new ethers.Interface(['error TooLowBalance(address token, uint256 balance, uint256 expected)'])
      .encodeErrorResult('TooLowBalance', [ethers.ZeroAddress, ethers.parseEther('1'), ethers.parseEther('3')]);
    const trac = Object.assign(new Error('execution reverted (unknown custom error)'), { code: 'CALL_EXCEPTION', data });
    expect(enrichEvmError(trac)).toBe('TooLowBalance');
    expect((nameWalletShortForUpdate(trac, '0xWallet') as Error).message).toContain('it holds 1.0 TRAC, and the update needs 3.0 TRAC');
  });

  it('leaves every other error as it is', () => {
    const other = new Error('execution reverted: NotAuthor');
    expect(nameWalletShortForUpdate(other, '0xWallet')).toBe(other);
    expect(other.message).toBe('execution reverted: NotAuthor');
    expect(nameWalletShortForUpdate('text', '0xWallet')).toBe('text');
    const fixed = Object.freeze(new Error('insufficient funds'));
    expect(nameWalletShortForUpdate(fixed, '0xWallet')).toBe(fixed);
  });
});
