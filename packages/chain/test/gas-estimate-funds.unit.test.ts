// SPDX-License-Identifier: Apache-2.0

/** The same words of an endpoint mean an empty wallet or a call that is too large; the wallet's balance tells which. */
import { describe, expect, it, vi } from 'vitest';
import { makeError } from 'ethers';
import { isInsufficientFundsError } from '../src/evm-adapter-errors.js';
import { explainGasEstimateFailure } from '../src/gas-estimate-funds.js';

const FEE = 1_000n;
const BLOCK_GAS_LIMIT = 30_000_000n;
const WALLET = '0x00000000000000000000000000000000000000a1';

/** What ethers makes of the endpoint's answer: a revert without data, with the answer inside. */
const answered = (message: string) => makeError('missing revert data', 'CALL_EXCEPTION', {
  action: 'estimateGas', data: null, reason: null, transaction: { to: null, data: '0x' }, invocation: null, revert: null,
  info: { error: { code: -32000, message } },
} as never);
const exceeds = (gas: bigint) => answered(`gas required exceeds allowance (${gas})`);

function signer(balance: bigint | Error) {
  const getBalance = vi.fn(async () => {
    if (balance instanceof Error) throw balance;
    return balance;
  });
  return { getBalance, signer: { address: WALLET, provider: { getBalance } } as never };
}

describe('a gas estimate that exceeds its allowance', () => {
  it.each([
    ['an empty wallet', 0n, 0n, { maxFeePerGas: FEE }],
    ['a wallet that pays for some of the gas', 50_000n, 50_000n * FEE + 999n, { maxFeePerGas: FEE }],
    ['a wallet short after the value it sends', 40_000n, 50_000n * FEE, { maxFeePerGas: FEE, value: 10_000n * FEE }],
    ['a wallet on a chain with one gas price', 7n, 7n * FEE, { gasPrice: FEE }],
  ])('is a refusal for funds with %s', async (_name, allowance, balance, request) => {
    const wallet = signer(balance);
    const error = exceeds(allowance);
    const explained = await explainGasEstimateFailure(error, wallet.signer, request);
    expect(explained).toMatchObject({ code: 'INSUFFICIENT_FUNDS', cause: error });
    expect(isInsufficientFundsError(explained)).toBe(true);
    // The publish queue reads a text with "revert" in it as a transaction that was mined.
    expect((explained as Error).message).toMatch(/^insufficient funds for gas: (?!.*revert)/);
    expect(wallet.getBalance).toHaveBeenCalledExactlyOnceWith(WALLET);
  });

  it.each([
    ['the block gas limit is what the call exceeds', BLOCK_GAS_LIMIT, 10n ** 18n, { maxFeePerGas: FEE }],
    ['the wallet pays for one gas more than the limit', BLOCK_GAS_LIMIT, (BLOCK_GAS_LIMIT + 1n) * FEE, { maxFeePerGas: FEE }],
    ['the balance cannot be read and the limit can be a block\'s', BLOCK_GAS_LIMIT, new Error('rpc down'), { maxFeePerGas: FEE }],
  ])('stays the failure it is when %s', async (_name, allowance, balance, request) => {
    const error = exceeds(allowance);
    expect(await explainGasEstimateFailure(error, signer(balance).signer, request)).toBe(error);
  });

  it('counts an allowance below any transaction as the wallet\'s when the balance cannot be read', async () => {
    expect(await explainGasEstimateFailure(exceeds(0n), signer(new Error('rpc down')).signer, { maxFeePerGas: FEE }))
      .toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
  });

  it.each([
    ['another failure', answered('execution reverted'), { maxFeePerGas: FEE }],
    ['a request without a fee', exceeds(0n), {}],
    ['a free chain', exceeds(0n), { maxFeePerGas: 0n }],
    ['no error at all', undefined, { maxFeePerGas: FEE }],
  ])('reads no balance for %s', async (_name, error, request) => {
    const wallet = signer(0n);
    expect(await explainGasEstimateFailure(error, wallet.signer, request)).toBe(error);
    expect(wallet.getBalance).not.toHaveBeenCalled();
  });
});
