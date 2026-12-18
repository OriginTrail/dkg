import { expect, it, vi } from 'vitest';
import { ABI_FILES, contractInterface, findReceiptEvent, receiptEvents } from '../_bootstrap/contracts.js';
import { ethers } from 'ethers';
import { bindTrackedContract, contractAt, createdAccountId, devnetHandles, loadContractAddresses, requiredHubContract } from './harness.js';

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
    expect(await contractAt(state, 'ContextGraphs').getAddress()).toBe(state.addrs.ContextGraphs);
    for (const addrs of [{}, { ContextGraphs: ethers.ZeroAddress }]) {
      expect(() => contractAt({ provider, addrs }, 'ContextGraphs')).toThrow('contract ContextGraphs not resolved');
    }
    const iface = contractAt(state, 'ContextGraphWaiverStorage').interface;
    // Independent fixture from contracts/storage/ContextGraphWaiverStorage.sol.
    const args = iface.parseLog({
      topics: [ethers.id('RegistrationDepositWaived(uint256,address,uint256,uint256)'),
        ethers.toBeHex(1, 32), ethers.zeroPadValue(owner, 32)],
      data: ethers.AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [2n, 3n]),
    })!.args;
    expect([args.accountId, args.creator, args.newWaivedCount, args.quota]).toEqual([1n, owner, 2n, 3n]);
    // @ts-expect-error All four primary handles need an address, even for partial fixtures.
    expect(() => devnetHandles({ provider, addrs: { Token: owner, DKGPublishingConvictionNFT: owner, DKGKnowledgeAssets: owner } }))
      .toThrow('contract RandomSamplingStorage not resolved');
    const { kas, token, nft, rss } = devnetHandles(state);
    // Independently encode DKGKnowledgeAssets.sol's (uint256) -> bytes32 call.
    const selector = ethers.id('getLatestMerkleRoot(uint256)').slice(0, 10);
    const calldata = selector + ethers.toBeHex(17n, 32).slice(2);
    expect(kas.interface.encodeFunctionData('getLatestMerkleRoot', [17n])).toBe(calldata);
    const root = '0x' + 'ab'.repeat(32);
    expect([...kas.interface.decodeFunctionResult('getLatestMerkleRoot', root)]).toEqual([root]);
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
  const epoch = '0x' + '77'.repeat(20);
  const nft = '0x' + '44'.repeat(20);
  const rss = '0x' + '55'.repeat(20);
  const configured = '0x' + '33'.repeat(20);
  const calls: string[] = [];
  let deployed = false;
  const graphs = '0x' + '66'.repeat(20);
  const waiver = '0x' + '99'.repeat(20);
  const destinations: string[] = [];
  vi.spyOn(provider, 'call').mockImplementation(async tx => {
    destinations.push(String(tx.to));
    const parsed = hub.parseTransaction({ data: String(tx.data) })!;
    const key = parsed.name + '/' + parsed.args[0];
    calls.push(key);
    if (key === 'getContractAddress/ContextGraphWaiverStorage') {
      if (!deployed) throw new Error('optional contract not deployed');
      return ethers.zeroPadValue(waiver, 32);
    }
    if (key === 'getContractAddress/EpochStorageV8') return ethers.zeroPadValue(epoch, 32);
    const address = key === 'getAssetStorageAddress/DKGKnowledgeAssets' ? assets
      : key === 'getContractAddress/Token' ? token
      : key === 'getContractAddress/DKGPublishingConvictionNFT' ? nft
      : key === 'getContractAddress/RandomSamplingStorage' ? rss
      : key === 'getContractAddress/ContextGraphs' ? (deployed ? graphs : ethers.ZeroAddress)
      : '0x' + '88'.repeat(20);
    return ethers.zeroPadValue(address, 32);
  });
  try {
    const { addrs } = await loadContractAddresses(provider, configured);
    expect(addrs.Hub).toBe(configured);
    expect(new Set(destinations)).toEqual(new Set([configured]));
    const required = ['DKGPublishingConvictionNFT', 'Token', 'EpochStorageV8', 'Chronos', 'RandomSamplingStorage',
      'StakingV10', 'ParametersStorage', 'IdentityStorage', 'ProfileStorage'];
    expect(calls.slice().sort()).toEqual(['getAssetStorageAddress/DKGKnowledgeAssets',
      ...[...required, 'ContextGraphs', 'ContextGraphWaiverStorage'].map(name => 'getContractAddress/' + name)].sort());
    expect(Object.keys(addrs).sort()).toEqual(['Hub', 'DKGKnowledgeAssets', ...required].sort());
    expect(calls).not.toContain('getContractAddress/Hub');
    expect(addrs).not.toHaveProperty('ContextGraphs');
    const handles = devnetHandles({ addrs, provider });
    expect(await handles.nft.getAddress()).toBe(nft);
    expect(await handles.rss.getAddress()).toBe(rss);
    expect(await handles.token.getAddress()).toBe(token);
    expect(await handles.kas.getAddress()).toBe(assets);
    expect(addrs.DKGKnowledgeAssets).toBe(assets);
    expect(addrs.Token).toBe(token);
    expect(addrs.EpochStorageV8).toBe(epoch);
    expect(calls).not.toContain('getContractAddress/PublishingConviction');
    expect(calls).not.toContain('getContractAddress/PublishingConvictionStorage');
    expect(calls).toContain('getContractAddress/ContextGraphWaiverStorage');
    expect(addrs).not.toHaveProperty('ContextGraphWaiverStorage');
    expect(calls).toContain('getContractAddress/Token');
    expect(calls).not.toContain('getContractAddress/ContextGraphStorage');
    const incompatible = new ethers.Interface(['function getContractAddress(string) view returns (uint256)']);
    expect(incompatible.decodeFunctionResult('getContractAddress', ethers.zeroPadValue(token, 32))[0]).not.toBe(token);
    expect(calls.filter(key => key.startsWith('getAssetStorageAddress/'))).toEqual(['getAssetStorageAddress/DKGKnowledgeAssets']);
    expect(calls).not.toContain('getContractAddress/DKGKnowledgeAssets');
    deployed = true;
    const loaded = await loadContractAddresses(provider, configured);
    const linked = { provider, addrs: loaded.addrs };
    expect(await contractAt(linked, 'ContextGraphs').getAddress()).toBe(graphs);
    expect(await contractAt(linked, 'ContextGraphWaiverStorage').getAddress()).toBe(waiver);
  } finally { provider.destroy(); }
});

it('resolves PCA logic only on demand and preserves the RPC failure', async () => {
  const provider = new ethers.JsonRpcProvider();
  const configured = '0x' + '33'.repeat(20);
  const address = '0x' + '77'.repeat(20);
  const hubAbi = contractInterface('Hub');
  const requiredFailure = new Error('transfer RPC offline');
  const lookups: string[] = [];
  vi.spyOn(provider, 'call').mockImplementation(async tx => {
    expect(tx.to).toBe(configured);
    const parsed = hubAbi.parseTransaction({ data: String(tx.data) })!;
    if (parsed.args[0] === 'PublishingConviction') {
      lookups.push(`${parsed.name}/${parsed.args[0]}`);
      if (lookups.length > 1) throw requiredFailure;
    }
    return ethers.zeroPadValue(address, 32);
  });
  try {
    const { addrs, hub } = await loadContractAddresses(provider, configured);
    expect(addrs).not.toHaveProperty('PublishingConviction');
    expect(lookups).toEqual([]);
    expect(await contractAt({ provider, addrs }, 'Token').getAddress()).toBe(address);
    // @ts-expect-error PublishingConviction requires explicit on-demand resolution.
    expect(() => contractAt({ provider, addrs }, 'PublishingConviction')).toThrow(/not resolved/);
    const supplied = contractAt({ provider, addrs: { ...addrs, PublishingConviction: address } }, 'PublishingConviction');
    expect(await supplied.getAddress()).toBe(address);
    expect(lookups).toEqual([]);
    const logic = await requiredHubContract({ hub, provider }, 'PublishingConviction');
    expect(await logic.getAddress()).toBe(address);
    expect(logic.interface.getFunction('registerAgents')).toBeTruthy();
    await expect(requiredHubContract({ hub, provider }, 'PublishingConviction')).rejects.toBe(requiredFailure);
    expect(lookups).toEqual(['getContractAddress/PublishingConviction', 'getContractAddress/PublishingConviction']);
  } finally { provider.destroy(); }
});

it('propagates a required Hub lookup failure and rejects null addresses', async () => {
  const provider = new ethers.JsonRpcProvider();
  const configured = '0x' + '33'.repeat(20);
  const failure = new Error('asset registry RPC offline');
  vi.spyOn(provider, 'call').mockRejectedValueOnce(failure).mockResolvedValue(ethers.ZeroHash);
  try {
    await expect(loadContractAddresses(provider, configured)).rejects.toBe(failure);
    await expect(loadContractAddresses(provider, configured)).rejects.toThrow('DKGKnowledgeAssets not resolved');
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
  for (const name of Object.keys(ABI_FILES) as Array<keyof typeof ABI_FILES>) {
    expect(contractInterface(name).fragments.length, name).toBeGreaterThan(0);
  }
});
