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

it('holds an uncapped direct fallback after its caller aborts', async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const { requests, read } = await countingReads(async () => { throw new Error('aggregate unavailable'); },
    async () => { entered.resolve(); await release.promise; });
  const lifetime = new AgentWorkLifetime();
  const runner = new VmRefreshWork(1, 2000, lifetime);
  const controller = new AbortController();
  try {
    const result = runner.run('asset', 'root', controller.signal, signal => read(7n, signal));
    await entered.promise;
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await new Promise(resolve => setImmediate(resolve));
    const retry = () => runner.run('asset', 'root', undefined, signal => read(7n, signal));
    await expect(retry()).rejects.toBeInstanceOf(VmRefreshCapacityError);
    expect(requests).toHaveLength(2);
    release.resolve();
    await lifetime.drain();
    await expect(retry()).resolves.toBeInstanceOf(Uint8Array);
  } finally { release.resolve(); }
});
