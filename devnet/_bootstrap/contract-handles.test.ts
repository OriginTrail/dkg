import { expect, it } from 'vitest';
import { contractInterface } from '../_bootstrap/contracts.js';
import { ethers } from 'ethers';
import { contractAt, createdAccountId, devnetHandles } from './harness.js';

it('exposes the tracked methods used by the devnet', () => {
  for (const [name, method] of [
    ['ContextGraphs', 'createContextGraph'], ['ContextGraphWaiverStorage', 'tryConsumeWaiver'],
    ['ParametersStorage', 'contextGraphRegistrationDeposit'], ['Token', 'approve'],
    ['IdentityStorage', 'keyHasPurpose'], ['DKGPublishingConvictionNFT', 'transferFrom'],
    ['PublishingConviction', 'registerAgents'], ['DKGKnowledgeAssets', 'getLatestMerkleRoot'],
    ['DKGKnowledgeAssets', 'getLatestMerkleRootAuthor'],
    ['Hub', 'owner'], ['ContextGraphStorage', 'getContextGraphOwner'],
  ] as const) expect(contractInterface(name).getFunction(method)).toBeTruthy();
});

it('selects a tracked interface by default and respects explicit overrides', async () => {
  const provider = new ethers.JsonRpcProvider();
  const owner = '0x' + '11'.repeat(20);
  const state = { provider, addrs: {
    ContextGraphWaiverStorage: owner, OtherResolvedContract: owner,
    ContextGraphs: '0x' + '66'.repeat(20), PublishingConviction: '0x' + '77'.repeat(20),
    Token: '0x' + '22'.repeat(20), DKGPublishingConvictionNFT: '0x' + '33'.repeat(20),
    DKGKnowledgeAssets: '0x' + '44'.repeat(20), RandomSamplingStorage: '0x' + '55'.repeat(20),
  } };
  try {
    for (const name of ['ContextGraphs', 'PublishingConviction'] as const) {
      expect(await contractAt(state, name).getAddress()).toBe(state.addrs[name]);
      for (const addrs of [{}, { [name]: ethers.ZeroAddress }]) {
        expect(() => contractAt({ provider, addrs }, name)).toThrow('contract ' + name + ' not resolved');
      }
    }
    const iface = contractAt(state, 'ContextGraphWaiverStorage').interface;
    // Independent fixture from contracts/storage/ContextGraphWaiverStorage.sol.
    const args = iface.parseLog({
      topics: [ethers.id('RegistrationDepositWaived(uint256,address,uint256,uint256)'),
        ethers.toBeHex(1, 32), ethers.zeroPadValue(owner, 32)],
      data: ethers.AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [2n, 3n]),
    })!.args;
    expect([args.accountId, args.creator, args.newWaivedCount, args.quota]).toEqual([1n, owner, 2n, 3n]);
    const { kas, token, nft, rss } = devnetHandles(state);
    for (const [handle, name] of [[kas, 'DKGKnowledgeAssets'], [token, 'Token'],
      [nft, 'DKGPublishingConvictionNFT'], [rss, 'RandomSamplingStorage']] as const) {
      expect(handle.runner).toBe(provider);
      expect(await handle.getAddress()).toBe(state.addrs[name]);
    }
    for (const method of ['getLatestMerkleRoot', 'getLatestMerkleRootAuthor'])
      expect(kas.interface.getFunction(method)).toBeTruthy();
    for (const method of ['approve', 'balanceOf', 'transfer'])
      expect(token.interface.getFunction(method)).toBeTruthy();
    for (const method of ['createAccount', 'ownerOf', 'transferFrom', 'registerAgent'])
      expect(nft.interface.getFunction(method)).toBeTruthy();
    expect(contractAt(state, 'OtherResolvedContract', ['function explicit()']).interface.getFunction('explicit')).toBeTruthy();
    const custom = contractAt(state, 'ContextGraphWaiverStorage', ['function custom()']);
    expect(custom.interface.getFunction('custom')).toBeTruthy();
    expect(custom.interface.getEvent('RegistrationDepositWaived')).toBeNull();
  } finally { provider.destroy(); }
});

it('decodes the AccountCreated layout in PublishingConviction.sol through the PCA receipt parser', () => {
  const log = {
    topics: [ethers.id('AccountCreated(uint256,address,uint96,uint16,uint40,uint40)'),
      ethers.toBeHex(7, 32), ethers.zeroPadValue('0x' + '11'.repeat(20), 32)],
    data: ethers.AbiCoder.defaultAbiCoder().encode(['uint96', 'uint16', 'uint40', 'uint40'], [5n, 2n, 3n, 4n]),
  };
  expect(createdAccountId([{ topics: [], data: '0x' }, log])).toBe(7n);
  expect(() => createdAccountId([])).toThrow('AccountCreated not found');
});
