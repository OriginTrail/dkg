import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { ethers } from 'ethers';
import { expect, it, vi } from 'vitest';
import { contractInterface } from './contracts.js';
import { agentsClearedEvent } from '../pr1384-preserve-agents-on-transfer/transfer-events.js';
import { bulkRegistrationInterface } from '../pr1387-bulk-register-agents/registration.js';
import { devnetHandles, contractAt, publishViaCli, expectPublishSuccess, parsePublishResult, KaPublishCommandError, runKaPublishLifecycle } from './harness.js';

it('uses the shipped interfaces, including storage reverts forwarded by the logic contract', () => {
  for (const [name, method] of [
    ['ContextGraphs', 'createContextGraph'], ['ContextGraphWaiverStorage', 'tryConsumeWaiver'],
    ['ParametersStorage', 'contextGraphRegistrationDeposit'], ['Token', 'approve'],
    ['IdentityStorage', 'keyHasPurpose'], ['DKGPublishingConvictionNFT', 'transferFrom'],
    ['PublishingConviction', 'registerAgents'], ['DKGKnowledgeAssets', 'getLatestMerkleRoot'],
    ['DKGKnowledgeAssets', 'getLatestMerkleRootAuthor'],
    ['Hub', 'owner'], ['ContextGraphStorage', 'getContextGraphOwner'],
  ] as const) expect(contractInterface(name).getFunction(method)).toBeTruthy();
  const error = contractInterface('PublishingConvictionStorage').encodeErrorResult(
    'AgentAlreadyRegistered', ['0x' + '11'.repeat(20), 2n]);
  const bulk = bulkRegistrationInterface();
  const data = bulk.encodeFunctionData('registerAgents', [2n, ['0x' + '11'.repeat(20)]]);
  expect(bulk.decodeFunctionData('registerAgents', data)[0]).toBe(2n);
  expect(bulk.parseError(error)?.name).toBe('AgentAlreadyRegistered');
});

it('parses unsuccessful output without asserting and retains explicit positive gates', () => {
  const failed = parsePublishResult('Status: FAILED KA ID: 42');
  expect(failed.status).toBe('failed');
  expect(() => expectPublishSuccess(failed)).toThrow();
  for (const id of ['', 'KA ID: 0']) {
    expect(() => expectPublishSuccess(parsePublishResult('Status: confirmed ' + id))).toThrow();
  }
  const good = parsePublishResult('Status: Finalized KC ID: 12 Tx hash: 0xabc');
  expect(expectPublishSuccess(good)).toMatchObject({ kaId: 12n, txHash: '0xabc', status: 'finalized' });
});

it('reads the owner, account and cleared count from the tracked transfer event', () => {
  const iface = contractInterface('PublishingConviction');
  const owner = '0x' + '11'.repeat(20);
  const log = iface.encodeEventLog(iface.getEvent('AgentsCleared')!, [1n, owner, 2n]);
  expect(agentsClearedEvent(iface, [log])).toEqual({ accountId: 1n, owner, count: 2n });
  expect(agentsClearedEvent(iface, [])).toBeNull();
});

const opts = { kaName: 'asset', contextGraphId: 'cg', inputFile: 'fixture.nq' };
it('leaves zero-exit declines to the caller’s status check', async () => {
  const result = await runKaPublishLifecycle(async args => ({
    code: 0, stdout: args[1] === 'publish' ? 'Status: declined KA ID: 42' : '', stderr: '',
  }), opts);
  expect(result).toMatchObject({ status: 'declined', kaId: 42n });
  expect(() => expectPublishSuccess(result)).toThrow();
});

it.each(['create', 'publish'])('preserves the failed %s command and skips subsequent steps', async step => {
  const failed = { code: 2, stdout: 'Status: declined KA ID: 42', stderr: 'refused' };
  const calls: string[] = [];
  const attempt = runKaPublishLifecycle(async args => {
    calls.push(args[1]!);
    return args[1] === step ? failed : { code: 0, stdout: '', stderr: '' };
  }, opts);
  await expect(attempt).rejects.toBeInstanceOf(KaPublishCommandError);
  await expect(attempt).rejects.toMatchObject({ step, ...failed });
  expect(calls).toEqual(step === 'create' ? ['create'] : ['create', 'publish']);
});

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: vi.fn(),
}));

it('selects a tracked interface by default and respects explicit overrides', async () => {
  const provider = new ethers.JsonRpcProvider();
  const owner = '0x' + '11'.repeat(20);
  const state = { provider, addrs: {
    ContextGraphWaiverStorage: owner, OtherResolvedContract: owner,
    Token: owner, DKGPublishingConvictionNFT: owner, DKGKnowledgeAssets: owner,
  } };
  try {
    const iface = contractAt(state, 'ContextGraphWaiverStorage').interface;
    // Independent fixture from contracts/storage/ContextGraphWaiverStorage.sol.
    const args = iface.parseLog({
      topics: [ethers.id('RegistrationDepositWaived(uint256,address,uint256,uint256)'),
        ethers.toBeHex(1, 32), ethers.zeroPadValue(owner, 32)],
      data: ethers.AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [2n, 3n]),
    })!.args;
    expect([args.accountId, args.creator, args.newWaivedCount, args.quota]).toEqual([1n, owner, 2n, 3n]);
    const { kas, token, nft } = devnetHandles(state);
    for (const handle of [kas, token, nft]) expect(handle.runner).toBe(provider);
    for (const method of ['getLatestMerkleRoot', 'getLatestMerkleRootAuthor'])
      expect(kas.interface.getFunction(method)).toBeTruthy();
    for (const method of ['approve', 'balanceOf', 'transfer'])
      expect(token.interface.getFunction(method)).toBeTruthy();
    for (const method of ['createAccount', 'ownerOf', 'transferFrom', 'registerAgent'])
      expect(nft.interface.getFunction(method)).toBeTruthy();
    const logic = contractInterface('PublishingConviction');
    const log = logic.encodeEventLog(logic.getEvent('AccountCreated')!, [1n, owner, 5n, 2n, 3n, 4n]);
    expect(logic.parseLog(log)?.args.accountId).toBe(1n);
    expect(contractAt(state, 'OtherResolvedContract', ['function explicit()']).interface.getFunction('explicit')).toBeTruthy();
    const custom = contractAt(state, 'ContextGraphWaiverStorage', ['function custom()']);
    expect(custom.interface.getFunction('custom')).toBeTruthy();
    expect(custom.interface.getEvent('RegistrationDepositWaived')).toBeNull();
  } finally { provider.destroy(); }
});

it.each([
  ['declined', 'KA ID: 42', false], ['confirmed', '', false], ['confirmed', 'KA ID: 0', false],
  ['confirmed', 'KA ID: 42', true], ['tentative', 'KA ID: 42', true], ['finalized', 'KA ID: 42', true],
] as const)('publishViaCli checks zero-exit %s %s', async (status, id, succeeds) => {
  const calls: string[] = [];
  vi.mocked(spawn).mockImplementation((_cmd, args) => {
    const command = Array.isArray(args) ? args[2] : undefined;
    calls.push(command);
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    queueMicrotask(() => {
      if (command === 'publish') child.stdout.emit('data', `Status: ${status} ${id}`);
      child.emit('close', 0);
    });
    return child as ReturnType<typeof spawn>;
  });
  const result = publishViaCli({ home: '.', apiPort: 9200 }, 'cg', 'fixture.nq');
  if (succeeds) await expect(result).resolves.toMatchObject({ status, kaId: 42n });
  else await expect(result).rejects.toThrow(/ka publish/);
  expect(calls).toEqual(['create', 'publish']);
});
