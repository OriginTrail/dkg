// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { background, checkedAdapter } from '../../chain/test/fixtures/request-counting-adapter.js';
import { AgentWorkLifetime } from '../src/agent-work-lifetime.js';
import { physicalOwner } from '../src/physical-work.js';
import { VmRefreshCapacityError, VmRefreshWork } from '../src/vm-refresh-work.js';

it('releases the waiter while charging a dispatched Multicall3 aggregate to its refresh owner', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { adapter, requests } = await checkedAdapter(async () => {
    entered.resolve();
    await release.promise;
  });
  const lifetime = new AgentWorkLifetime();
  const runner = new VmRefreshWork(1, 300, lifetime);
  const read = () => runner.run('asset', 'root', lifetime.signal, signal =>
    background(() => adapter.getLatestMerkleRoot(7n, { signal, trackPhysical: physicalOwner() })));
  try {
    const timedOut = expect(read()).rejects.toThrow('timed out');
    await entered.promise;
    await timedOut;
    await expect(read()).rejects.toBeInstanceOf(VmRefreshCapacityError);
    expect(requests).toHaveLength(1);
  } finally {
    release.resolve();
    await lifetime.drain();
  }
  await expect(read()).resolves.toBeInstanceOf(Uint8Array);
});
