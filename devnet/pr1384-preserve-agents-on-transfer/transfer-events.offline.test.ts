import { expect, it } from 'vitest';
import { contractInterface } from '../_bootstrap/contracts.js';
import { ethers } from 'ethers';
import { agentsClearedEvent } from './transfer-events.js';

it('reads the indexed owner and account with the cleared count from PublishingConviction.sol', () => {
  const iface = contractInterface('PublishingConviction');
  const owner = '0x' + '11'.repeat(20);
  const log = {
    topics: [ethers.id('AgentsCleared(uint256,address,uint256)'), ethers.toBeHex(1, 32), ethers.zeroPadValue(owner, 32)],
    data: ethers.toBeHex(2, 32),
  };
  expect(agentsClearedEvent(iface, [{ topics: [], data: '0x' }, log])).toEqual({ accountId: 1n, owner, count: 2n });
  expect(agentsClearedEvent(iface, [])).toBeNull();
});
