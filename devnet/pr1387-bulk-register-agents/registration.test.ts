import { expect, it } from 'vitest';
import { contractInterface } from '../_bootstrap/contracts.js';
import { bulkRegistrationInterface } from './registration.js';

it('encodes bulk registration and decodes the forwarded storage revert', () => {
  const error = contractInterface('PublishingConvictionStorage').encodeErrorResult(
    'AgentAlreadyRegistered', ['0x' + '11'.repeat(20), 2n]);
  const bulk = bulkRegistrationInterface();
  const data = bulk.encodeFunctionData('registerAgents', [2n, ['0x' + '11'.repeat(20)]]);
  expect(bulk.decodeFunctionData('registerAgents', data)[0]).toBe(2n);
  expect(bulk.parseError(error)?.name).toBe('AgentAlreadyRegistered');
});
