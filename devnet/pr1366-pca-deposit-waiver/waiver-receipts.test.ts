import { expect, it } from 'vitest';
import { ethers } from 'ethers';
import { contractInterface } from '../_bootstrap/contracts.js';
import { createdContextGraphId, registrationDepositMarkers } from './waiver-receipts.js';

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
  const second = { ...created, topics: created.topics.with(1, ethers.toBeHex(88, 32)) };
  expect(createdContextGraphId(storage, [created, second])).toBe(77n);
  const deposit = (amount: bigint) => ({ ...charged, data: coder.encode(['uint96'], [amount]) });
  expect(registrationDepositMarkers(cg, [charged, waived, deposit(456n)])).toEqual({
    waived: true, deposited: true, depositedAmount: 456n,
  });
  expect(registrationDepositMarkers(cg, [charged, deposit(0n)])).toEqual({
    waived: false, deposited: true, depositedAmount: 0n,
  });
  expect(registrationDepositMarkers(cg, [])).toEqual({ waived: false, deposited: false, depositedAmount: 0n });
});
