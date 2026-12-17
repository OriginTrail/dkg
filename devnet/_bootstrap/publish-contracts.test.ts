import { expect, it } from 'vitest';
import { agentsClearedEvent, contractInterface } from './contracts.js';
import { bulkRegistrationInterface } from '../pr1387-bulk-register-agents/bulk-interface.js';
import { expectPublishSuccess, parsePublishResult, KaPublishCommandError, runKaPublishLifecycle } from './harness.js';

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
  expect(bulkRegistrationInterface().parseError(error)?.name).toBe('AgentAlreadyRegistered');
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
