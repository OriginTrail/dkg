/// <reference lib="es2024.promise" />
// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { withRpcRequestTimeout } from '@origintrail-official/dkg-chain';
import { countingReads } from './support/counting-vm-reads.js';
import { AgentWorkLifetime } from '../src/agent-work-lifetime.js';
import { VmRefreshCapacityError, VmRefreshWork } from '../src/vm-refresh-work.js';

it.each(['aggregate', 'direct'])('keeps a deadline-expired %s charged until its provider retires', async path => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const stalled = () => withRpcRequestTimeout(100, 'provider', async () => {
    entered.resolve();
    await release.promise;
  });
  const { requests, read } = await countingReads(async () => {
    if (path === 'direct') throw new Error('fall back');
    await stalled();
  }, path === 'direct' ? stalled : undefined);
  const lifetime = new AgentWorkLifetime();
  const runner = new VmRefreshWork(1, 2000, lifetime);
  const attempt = () => runner.run('asset', 'root', lifetime.signal, signal => read(7n, signal));
  try {
    const result = attempt();
    const checked = path === 'direct' ? expect(result).rejects.toThrow('timed out') : expect(result).resolves.toBeInstanceOf(Uint8Array);
    await entered.promise;
    await checked;
    expect(requests).toHaveLength(2);
    await expect(attempt()).rejects.toBeInstanceOf(VmRefreshCapacityError);
    expect(requests).toHaveLength(2);
    lifetime.close();
    let drained = false;
    const drain = lifetime.drain().then(() => { drained = true; });
    await new Promise(resolve => setImmediate(resolve));
    expect(drained).toBe(false);
    release.resolve();
    await drain;
    expect(drained).toBe(true);
  } finally {
    release.resolve();
    await lifetime.drain();
  }
});
