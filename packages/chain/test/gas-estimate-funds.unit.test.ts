// SPDX-License-Identifier: Apache-2.0

/** Endpoints answer a wallet that is short of gas money in words that also mean a failing call; an estimate without fees tells which. */
import { describe, expect, it, vi } from 'vitest';
import { Interface, VoidSigner, makeError, type TransactionRequest } from 'ethers';
import { enrichEvmError, isInsufficientFundsError, statedGasAllowance } from '../src/evm-adapter-errors.js';
import { populateWithinFunds } from '../src/gas-estimate-funds.js';

const FEE = 1_000n;
const GAS = 293_337n;
const BLOCK_GAS_LIMIT = 30_000_000n;
const WALLET = '0x00000000000000000000000000000000000000A1';
const CALL = { to: '0x00000000000000000000000000000000000000b2', data: '0x12345678' };
const PRICED: TransactionRequest = { ...CALL, type: 2, maxFeePerGas: FEE, maxPriorityFeePerGas: 1n };
const TOO_LOW_BALANCE = new Interface(['error TooLowBalance(address,uint256,uint256)']).encodeErrorResult('TooLowBalance', [WALLET, 3n, 100n]);

/** What ethers makes of the endpoint's answer: a revert, with the answer inside. */
const answered = (message: string, data: string | null = null, action = 'estimateGas') => makeError('missing revert data', 'CALL_EXCEPTION', {
  action, data, reason: null, transaction: { to: null, data: '0x' }, invocation: null, revert: null,
  info: { error: { code: -32000, message } },
} as never);
const exceeds = (gas: bigint) => answered(`gas required exceeds allowance (${gas})`);

/** A wallet at an endpoint: what it answers to the estimate with fees, to the one without, and as the balance. */
function wallet(withFees: unknown, withoutFees: unknown, balance: bigint | Error) {
  const give = <T>(value: unknown) => { if (value instanceof Error) throw value; return value as T; };
  const estimateGas = vi.fn(async (tx: TransactionRequest) => (
    give<bigint>(tx.maxFeePerGas == null && tx.gasPrice == null ? withoutFees : withFees)));
  const getBalance = vi.fn(async (_address: string) => give<bigint>(balance));
  const provider = { estimateGas, getBalance, getTransactionCount: async () => 5, getNetwork: async () => ({ chainId: 8453n }) };
  return { estimateGas, getBalance, signer: new VoidSigner(WALLET, provider as never) as never };
}
const refusalOf = (promise: Promise<unknown>) => promise.then(() => { throw new Error('it went through'); }, (error: unknown) => error as Error);

describe('a gas estimate that fails without revert data', () => {
  it.each([
    ['pays for 30,000 gas', answered('out of gas: gas required exceeds: 30000'), 30_000n * FEE, {}],
    ['pays for 200,000 gas', answered('execution reverted'), 200_000n * FEE, {}],
    ['gets empty revert data', answered('execution reverted', '0x'), 200_000n * FEE, {}],
    ['gets words nobody knows', answered('sender is broke'), 200_000n * FEE, {}],
    ['is one wei short', answered('execution reverted'), GAS * FEE - 1n, {}],
    ['is short after the value it sends', answered('execution reverted'), GAS * FEE, { value: 1n }],
  ])('is a refusal for funds when the wallet %s', async (_name, failure, balance, extra) => {
    const node = wallet(failure, GAS, balance);
    const error = await refusalOf(populateWithinFunds(node.signer, { ...PRICED, ...extra }));
    expect(error).toMatchObject({ code: 'INSUFFICIENT_FUNDS', cause: failure });
    expect(isInsufficientFundsError(error)).toBe(true);
    // The publish queue reads the cost from this text, and one with "revert" in it as a mined transaction.
    expect(error.message).toBe(`insufficient funds for gas: balance ${balance}, tx cost ${GAS * FEE + (extra.value ?? 0n)}`);
    expect(node.estimateGas).toHaveBeenCalledTimes(2);
    expect(node.getBalance).toHaveBeenCalledExactlyOnceWith(WALLET);
  });

  it('asks the second time for the same call without fees, also on a chain with one gas price', async () => {
    const node = wallet(answered('execution reverted'), GAS, 0n);
    const request = { ...CALL, type: 0, gasPrice: FEE, value: 7n };
    expect(await refusalOf(populateWithinFunds(node.signer, request))).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(node.estimateGas.mock.calls[1]![0]).toEqual({ ...CALL, to: expect.stringMatching(/b2$/i), value: 7n, from: WALLET });
  });

  it('goes on when the wallet can pay by now and the estimate with the fee passes', async () => {
    const node = wallet(GAS, GAS, GAS * FEE);
    node.estimateGas.mockRejectedValueOnce(answered('execution reverted'));
    await expect(populateWithinFunds(node.signer, PRICED)).resolves.toMatchObject({
      type: 2, gasLimit: GAS, maxFeePerGas: FEE, maxPriorityFeePerGas: 1n, nonce: 5, chainId: 8453n,
    });
    expect(node.estimateGas).toHaveBeenCalledTimes(3);
  });

  it('stays the failure it is when the wallet can pay and the fee is what the endpoint refuses', async () => {
    const failure = answered('max fee per gas less than block base fee');
    const node = wallet(failure, GAS, 10n ** 18n);
    expect(await refusalOf(populateWithinFunds(node.signer, PRICED))).toBe(failure);
    expect(node.estimateGas).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['without a reason', answered('execution reverted'), answered('execution reverted')],
    ['at the block gas limit', exceeds(BLOCK_GAS_LIMIT), exceeds(BLOCK_GAS_LIMIT)],
  ])('stays the failure it is when the call fails without fees too, %s', async (_name, failure, second) => {
    const node = wallet(failure, second, 0n);
    expect(await refusalOf(populateWithinFunds(node.signer, PRICED))).toBe(failure);
    expect(node.getBalance).not.toHaveBeenCalled();
  });

  it('gives the reason of the contract when only the second estimate has it', async () => {
    const reverted = answered('execution reverted', TOO_LOW_BALANCE);
    const error = await refusalOf(populateWithinFunds(wallet(answered('execution reverted'), reverted, 0n).signer, PRICED));
    expect(error).toBe(reverted);
    expect(enrichEvmError(error)).toBe('TooLowBalance');
  });

  it('leaves the decision to the next endpoint when the second estimate or the balance cannot be read', async () => {
    const down = Object.assign(new Error('rpc down'), { code: 'SERVER_ERROR' });
    expect(await refusalOf(populateWithinFunds(wallet(answered('execution reverted'), down, 0n).signer, PRICED))).toBe(down);
    expect(await refusalOf(populateWithinFunds(wallet(answered('execution reverted'), GAS, down).signer, PRICED))).toBe(down);
  });

  it.each([
    ['(0)', 0n, 10n ** 18n],
    ['0', 0n, 10n ** 18n],
    ['(20999)', 20_999n, new Error('rpc down')],
  ])('counts an allowance of %s as the wallet\'s without a read, whatever the balance says by now', async (allowance, gas, balance) => {
    const node = wallet(answered(`gas required exceeds allowance ${allowance}`), GAS, balance);
    expect(await refusalOf(populateWithinFunds(node.signer, { ...PRICED, value: 7n }))).toMatchObject({
      code: 'INSUFFICIENT_FUNDS',
      message: `insufficient funds for gas: balance ${gas * FEE + 7n}, tx cost ${21_000n * FEE + 7n}`,
    });
    expect(node.estimateGas).toHaveBeenCalledTimes(1);
    expect(node.getBalance).not.toHaveBeenCalled();
  });

  it.each([
    ['a revert with a reason', answered('execution reverted', TOO_LOW_BALANCE), PRICED],
    ['a failure in transport', Object.assign(new Error('rpc down'), { code: 'SERVER_ERROR' }), PRICED],
    ['a failure of another call', answered('execution reverted', null, 'call'), PRICED],
    ['a free chain', exceeds(0n), { ...PRICED, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n }],
  ])('asks nothing more after %s', async (_name, failure, request) => {
    const node = wallet(failure, GAS, 0n);
    expect(await refusalOf(populateWithinFunds(node.signer, request))).toBe(failure);
    expect(node.estimateGas).toHaveBeenCalledTimes(1);
    expect(node.getBalance).not.toHaveBeenCalled();
  });

  it('asks nothing more for a request without a fee', async () => {
    const failure = exceeds(0n);
    const node = wallet(GAS, failure, 0n);
    expect(await refusalOf(populateWithinFunds(node.signer, CALL))).toBe(failure);
    expect(node.estimateGas).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['gas required exceeds allowance (12)', 12n],
    ['gas required exceeds allowance 0', 0n],
    ['out of gas: gas required exceeds: 30000', 30_000n],
    ['execution reverted', undefined],
  ])('reads the allowance from "%s"', (text, allowance) => {
    expect(statedGasAllowance(answered(text))).toBe(allowance);
  });
});
