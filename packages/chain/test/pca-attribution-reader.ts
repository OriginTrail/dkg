// SPDX-License-Identifier: Apache-2.0
import { getAddress, Interface, type TransactionRequest } from 'ethers';
import { expect } from 'vitest';
import { loadAbi } from '../src/evm-adapter-abi.js';

/** Serve both Hub bindings through their real ABIs. Capture the identity
 * argument so assertions run outside the optional read's error boundary. */
export function pcaReader(hubAddress: string, height: number, accountId: bigint) {
  const identity = '0x2222222222222222222222222222222222222222';
  const nft = '0x3333333333333333333333333333333333333333';
  const hub = new Interface(loadAbi('Hub'));
  const ids = new Interface(loadAbi('IdentityStorage'));
  const accounts = new Interface(loadAbi('DKGPublishingConvictionNFT'));
  const lookups: string[] = [];
  const call = async (tx: TransactionRequest) => {
    expect(tx.blockTag).toBe(height);
    if (tx.to === getAddress(hubAddress)) {
      const [name] = hub.decodeFunctionData('getContractAddress', tx.data!);
      return hub.encodeFunctionResult('getContractAddress', [
        name === 'IdentityStorage' ? identity : name === 'DKGPublishingConvictionNFT' ? nft : hubAddress,
      ]);
    }
    if (tx.to === identity) {
      lookups.push(ids.decodeFunctionData('getIdentityId', tx.data!)[0]);
      return ids.encodeFunctionResult('getIdentityId', [11n]);
    }
    expect(tx.to).toBe(nft);
    expect(accounts.decodeFunctionData('accounts', tx.data!)[0]).toBe(accountId);
    return accounts.encodeFunctionResult('accounts', [90, 3, 70, 4, 19, 67, 100, 1, false, 22, 4]);
  };
  return { call, lookups };
}
