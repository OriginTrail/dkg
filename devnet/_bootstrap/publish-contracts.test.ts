import { expect, it } from 'vitest';
import { contractInterface } from './contracts.js';
import { expectPublishSuccess, parsePublishResult, runKaPublishLifecycle } from './harness.js';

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

it('passes a non-success status through the lifecycle for negative scenarios', async () => {
  const result = await runKaPublishLifecycle(async args => ({
    code: 0, stdout: args[1] === 'publish' ? 'Status: declined' : '', stderr: '',
  }), { kaName: 'asset', contextGraphId: 'cg', inputFile: 'fixture.nq' });
  expect(result.status).toBe('declined');
});
