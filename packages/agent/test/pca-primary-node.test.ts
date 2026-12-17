import { expect, it, vi } from 'vitest';
import { AgentRegistryMethods } from '../src/dkg-agent-registry.js';

const change = AgentRegistryMethods.prototype.setPublishingConvictionPrimaryNode;
function bind(chain: object) {
  return change.bind({ chain } as ThisParameterType<typeof change>);
}

it('changes the exact account and node once, or reports an unsupported adapter', async () => {
  const receipt = { hash: '0xabc', blockNumber: 4 };
  const write = vi.fn().mockResolvedValue(receipt);
  const node = (1n << 72n) - 1n;
  expect(await bind({ setPublishingConvictionPrimaryNode: write })(7n, node)).toBe(receipt);
  expect(write.mock.calls).toEqual([[7n, node]]);
  expect(await bind({})(7n, node)).toBeNull();
});

it.each(['NotAccountOwner', 'PrimaryNodeUnchanged', 'PrimaryNodeChangeRateLimited',
  'PrimaryNodeNotInShardingTable', 'ZeroPrimaryNode'])('preserves %s for the route classifier', async reason => {
  const error = new Error(reason);
  const write = vi.fn().mockRejectedValue(error);
  await expect(bind({ setPublishingConvictionPrimaryNode: write })(7n, 42n)).rejects.toBe(error);
  expect(write).toHaveBeenCalledTimes(1);
});
