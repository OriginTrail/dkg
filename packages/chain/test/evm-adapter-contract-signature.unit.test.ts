/** What the EVM adapter says about a contract author's code and signature when the chain answers, and when it does not. */
import { ethers } from 'ethers';
import { describe, expect, it } from 'vitest';
import { EVMChainAdapter } from '../src/evm-adapter.js';

const WALLET = ethers.getAddress(`0x${'12'.repeat(20)}`);
const DIGEST = `0x${'34'.repeat(32)}`;
const SIGNATURE = `0x${'56'.repeat(65)}`;
const noAnswer = () => Object.assign(new Error('request timeout'), { code: 'TIMEOUT' });
const reverted = () => Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION' });

/** An adapter whose reads give `answer`, or fail with it when it is an error. */
function adapter(answer: string | Error): EVMChainAdapter {
  const read = async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const bare = Object.create(EVMChainAdapter.prototype) as EVMChainAdapter;
  return Object.assign(bare, { signer: ethers.Wallet.createRandom(), readProvider: read, readContract: read });
}

describe('a contract author on the EVM adapter', () => {
  it.each([[undefined], [{ strict: true }]])('is read from the chain\'s answer with %o', async (options) => {
    expect(await adapter('0x6001').hasContractCode(WALLET, options)).toBe(true);
    expect(await adapter('0x').hasContractCode(WALLET, options)).toBe(false);
    expect(await adapter('0x1626BA7E').verifyContractSignature(WALLET, DIGEST, SIGNATURE, options)).toBe(true);
    expect(await adapter('0xffffffff').verifyContractSignature(WALLET, DIGEST, SIGNATURE, options)).toBe(false);
    expect(await adapter(reverted()).verifyContractSignature(WALLET, DIGEST, SIGNATURE, options)).toBe(false);
  });

  it('reads as false without an answer, and as an error where the caller asks for it', async () => {
    const silent = adapter(noAnswer());
    expect(await silent.hasContractCode(WALLET)).toBe(false);
    expect(await silent.verifyContractSignature(WALLET, DIGEST, SIGNATURE)).toBe(false);
    await expect(silent.hasContractCode(WALLET, { strict: true })).rejects.toThrow('request timeout');
    await expect(silent.verifyContractSignature(WALLET, DIGEST, SIGNATURE, { strict: true })).rejects.toThrow('request timeout');
  });
});
