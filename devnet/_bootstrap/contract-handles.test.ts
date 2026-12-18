import { expect, it, vi } from 'vitest';
import { CONTRACTS, createdContextGraphId, registrationDepositMarkers, contractInterface, findReceiptEvent, receiptEvents } from '../_bootstrap/contracts.js';
import { ethers } from 'ethers';
import { bindTrackedContract, contractAt, createdAccountId, devnetHandles, loadContractAddresses } from './harness.js';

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

it('routes asset storage and ordinary contracts to the correct Hub registry', async () => {
  const provider = new ethers.JsonRpcProvider();
  // Hub.sol signatures and address words must be independent of the ABI under test.
  const hub = new ethers.Interface([
    'function getContractAddress(string) view returns (address)',
    'function getAssetStorageAddress(string) view returns (address)',
  ]);
  const tracked = contractInterface('Hub');
  for (const name of ['getContractAddress', 'getAssetStorageAddress']) {
    expect(tracked.getFunction(name)!.outputs.map(o => o.type)).toEqual(['address']);
  }
  const assets = '0x' + '11'.repeat(20);
  const token = '0x' + '22'.repeat(20);
  const conviction = '0x' + '77'.repeat(20);
  const calls: string[] = [];
  vi.spyOn(provider, 'call').mockImplementation(async tx => {
    const parsed = hub.parseTransaction({ data: String(tx.data) })!;
    const key = parsed.name + '/' + parsed.args[0];
    calls.push(key);
    if (key === 'getContractAddress/ContextGraphWaiverStorage') throw new Error('optional contract not deployed');
    if (key === 'getContractAddress/PublishingConviction') return ethers.zeroPadValue(conviction, 32);
    const address = key === 'getAssetStorageAddress/DKGKnowledgeAssets' ? assets
      : key === 'getContractAddress/Token' ? token : ethers.ZeroAddress;
    return ethers.zeroPadValue(address, 32);
  });
  try {
    const { addrs } = await loadContractAddresses(provider, '0x' + '33'.repeat(20));
    expect(addrs.DKGKnowledgeAssets).toBe(assets);
    expect(addrs.Token).toBe(token);
    expect(addrs.PublishingConviction).toBe(conviction);
    expect(calls).toContain('getContractAddress/ContextGraphWaiverStorage');
    expect(addrs).not.toHaveProperty('ContextGraphWaiverStorage');
    expect(calls).toContain('getContractAddress/Token');
    expect(calls).not.toContain('getContractAddress/ContextGraphStorage');
    const incompatible = new ethers.Interface(['function getContractAddress(string) view returns (uint256)']);
    expect(incompatible.decodeFunctionResult('getContractAddress', ethers.zeroPadValue(token, 32))[0]).not.toBe(token);
    expect(calls.filter(key => key.startsWith('getAssetStorageAddress/'))).toEqual(['getAssetStorageAddress/DKGKnowledgeAssets']);
    expect(calls).not.toContain('getContractAddress/DKGKnowledgeAssets');
  } finally { provider.destroy(); }
});

it('selects the first named log and counts all registrations for the requested account', () => {
  const iface = contractInterface('PublishingConviction');
  const register = (account: number, agent: number) => ({
    topics: [ethers.id('AgentRegistered(uint256,address)'), ethers.toBeHex(account, 32), ethers.toBeHex(agent, 32)],
    data: '0x',
  });
  const other = iface.encodeEventLog(iface.getEvent('AccountCreated')!, [
    2n, ethers.toBeHex(3, 20), 5n, 2n, 3n, 4n,
  ]);
  expect(iface.parseLog(other)?.name).toBe('AccountCreated');
  expect(findReceiptEvent(iface, 'AgentRegistered', [other])).toBeNull();
  expect([...receiptEvents(iface, 'AgentRegistered', [other])]).toEqual([]);
  const malformed = { topics: [register(2, 1).topics[0]!], data: '0x' };
  expect(() => findReceiptEvent(iface, 'UnknownEvent', [])).toThrow('Unknown receipt event');
  const logs = [{ topics: [], data: '0x' }, other, malformed, register(2, 1), register(7, 2), register(2, 3)];
  expect(findReceiptEvent(iface, 'AgentRegistered', logs)?.agent).toBe(ethers.toBeHex(1, 20));
  expect([...receiptEvents(iface, 'AgentRegistered', logs)].filter(args => args.accountId === 2n)
    .map(args => args.agent)).toEqual([ethers.toBeHex(1, 20), ethers.toBeHex(3, 20)]);
});

it('binds the storage address exposed by the ContextGraphs facade', async () => {
  const provider = new ethers.JsonRpcProvider();
  const storage = '0x' + '44'.repeat(20);
  const facade = '0x' + '55'.repeat(20);
  vi.spyOn(provider, 'call').mockImplementation(async tx => {
    expect(tx.to).toBe(facade);
    expect(tx.data).toBe(ethers.id('contextGraphStorage()').slice(0, 10));
    return ethers.zeroPadValue(storage, 32);
  });
  try {
    const cg = contractAt({ provider, addrs: { ContextGraphs: facade } }, 'ContextGraphs');
    const bound = bindTrackedContract(provider, 'ContextGraphStorage', await cg.contextGraphStorage());
    expect(await bound.getAddress()).toBe(storage);
    expect(bound.interface.getFunction('getContextGraphOwner')).toBeTruthy();
    expect(() => bindTrackedContract(provider, 'ContextGraphStorage', ethers.ZeroAddress)).toThrow('not resolved');
  } finally { provider.destroy(); }
});

it('loads every mapped ABI, including the versioned epoch registry name', () => {
  for (const name of Object.keys(CONTRACTS) as Array<keyof typeof CONTRACTS>) {
    expect(contractInterface(name).fragments.length, name).toBeGreaterThan(0);
  }
});

it('reads the independently encoded Solidity waiver, deposit and creation events', () => {
  const cg = contractInterface('ContextGraphs');
  const storage = contractInterface('ContextGraphStorage');
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const id = ethers.toBeHex(77, 32);
  const account = ethers.toBeHex(9, 32);
  const owner = '0x' + '33'.repeat(20);
  const creator = ethers.zeroPadValue(owner, 32);
  const waived = { topics: [ethers.id('ContextGraphRegistrationDepositWaived(uint256,uint256,address)'), id, account, creator], data: '0x' };
  const charged = { topics: [ethers.id('ContextGraphRegistrationDeposited(uint256,address,uint96)'), id, creator],
    data: coder.encode(['uint96'], [123n]) };
  const created = { topics: [ethers.id('ContextGraphCreated(uint256,address,bytes32,address[],uint256,uint8,uint8,address,uint256)'),
    id, creator, ethers.id('graph')], data: coder.encode(['address[]', 'uint256', 'uint8', 'uint8', 'address', 'uint256'],
      [[owner], 4n, 1, 2, owner, 9n]) };
  expect(registrationDepositMarkers(cg, [created, waived])).toEqual({ waived: true, deposited: false, depositedAmount: 0n });
  expect(registrationDepositMarkers(cg, [charged, created])).toEqual({ waived: false, deposited: true, depositedAmount: 123n });
  expect(createdContextGraphId(storage, [charged, created])).toBe(77n);
  expect(createdContextGraphId(storage, [charged])).toBe(0n);
});
