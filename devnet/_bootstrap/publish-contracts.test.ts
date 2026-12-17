import { expect, it } from 'vitest';
import { agentsClearedEvent, contractInterface } from './contracts.js';
import { expectPublishSuccess, parsePublishResult, runKaPublishAttempt, runKaPublishLifecycle } from './harness.js';

it('uses the shipped interfaces, including storage reverts forwarded by the logic contract', () => {
  for (const [name, method] of [
    ['ContextGraphs', 'createContextGraph'], ['ContextGraphWaiverStorage', 'tryConsumeWaiver'],
    ['ParametersStorage', 'contextGraphRegistrationDeposit'], ['Token', 'approve'],
    ['IdentityStorage', 'keyHasPurpose'], ['DKGPublishingConvictionNFT', 'transferFrom'],
    ['PublishingConviction', 'registerAgents'], ['DKGKnowledgeAssets', 'getLatestMerkleRoot'],
    ['Hub', 'owner'], ['ContextGraphStorage', 'getContextGraphOwner'],
  ] as const) expect(contractInterface(name).getFunction(method)).toBeTruthy();
  const error = contractInterface('PublishingConvictionStorage').encodeErrorResult(
    'AgentAlreadyRegistered', ['0x' + '11'.repeat(20), 2n]);
  expect(contractInterface('PublishingConviction').parseError(error)?.name).toBe('AgentAlreadyRegistered');
});

it('parses unsuccessful output without asserting and retains explicit positive gates', () => {
  const failed = parsePublishResult('Status: FAILED');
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
it.each([0, 2])('preserves a declined publish with exit %i', async code => {
  const failed = { code, stdout: 'Status: declined', stderr: 'publisher refused' };
  const run = async (args: string[]) => args[1] === 'publish' ? failed : { code: 0, stdout: '', stderr: '' };
  expect(await runKaPublishAttempt(run, opts)).toMatchObject({
    ...failed, step: 'publish', parsed: { status: 'declined' },
  });
  if (code) await expect(runKaPublishLifecycle(run, opts)).rejects.toThrow('publisher refused');
  else expect(() => expectPublishSuccess(parsePublishResult(failed.stdout))).toThrow();
});

it('stops on a failed create and preserves the diagnostic', async () => {
  const failed = { code: 1, stdout: '', stderr: 'invalid input' };
  const run = async (args: string[]) => {
    expect(args[1]).toBe('create');
    return failed;
  };
  expect(await runKaPublishAttempt(run, opts)).toEqual({ ...failed, step: 'create' });
  await expect(runKaPublishLifecycle(run, opts)).rejects.toThrow('invalid input');
});
