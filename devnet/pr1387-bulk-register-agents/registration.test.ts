import { expect, it } from 'vitest';
import { ethers } from 'ethers';
import { contractInterface } from '../_bootstrap/contracts.js';
import { registrationErrorName } from './registration.js';

it('matches independent bulk calldata and recognizes the forwarded storage revert', () => {
  const agents = ['0x' + '11'.repeat(20), '0x' + '22'.repeat(20)];
  const data = contractInterface('PublishingConviction').encodeFunctionData('registerAgents', [2n, agents]);
  const encode = (signature: string, types: string[], values: unknown[]) =>
    ethers.id(signature).slice(0, 10) + ethers.AbiCoder.defaultAbiCoder().encode(types, values).slice(2);
  expect(data).toBe(encode('registerAgents(uint256,address[])', ['uint256', 'address[]'], [2n, agents]));
  const revert = encode('AgentAlreadyRegistered(address,uint256)', ['address', 'uint256'], [agents[0], 2n]);
  expect(registrationErrorName({ data: revert })).toBe('AgentAlreadyRegistered');
  expect(registrationErrorName({ revert: { name: 'NotAccountOwner' }, data: revert })).toBe('NotAccountOwner');
  for (const data of ['0x', revert.slice(0, 10), 'malformed', null]) {
    expect(registrationErrorName({ data })).toBeUndefined();
  }
});
