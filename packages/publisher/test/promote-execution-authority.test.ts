import { afterEach, describe, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { TripleStoreAsyncPromoteQueue } from '../src/async-promote-queue-impl.js';
import { PromoteJobLeaseError } from '../src/async-promote-queue-types.js';

const stores: OxigraphStore[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(stores.splice(0).map(store => store.close())); });
async function setup() {
  const store = new OxigraphStore(); stores.push(store);
  let now = 1_000;
  const reopen = () => new TripleStoreAsyncPromoteQueue(store, { now: () => now, leaseMs: 100 });
  const queue = reopen();
  const id = await queue.enqueue({ contextGraphId: 'authority', assertionName: 'asset', entities: 'all' });
  const job = (await queue.claimNext('worker'))!;
  return { queue, reopen, id, token: job.lease!.claimToken, advance: (ms: number) => { now += ms; } };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

describe('queue-owned promote execution authority', () => {
  it('uses the same injected lease clock as heartbeat and refuses the expiry boundary', async () => {
    const f = await setup();
    const authority = f.queue.createExecutionAuthority(f.id, f.token, () => {});
    f.advance(99);
    await authority.assertCurrent();
    await f.queue.heartbeat(f.id, f.token);
    f.advance(99);
    await authority.assertCurrent();
    f.advance(1);
    await expect(authority.assertCurrent()).rejects.toBeInstanceOf(PromoteJobLeaseError);
    await expect(f.queue.heartbeat(f.id, f.token)).rejects.toBeInstanceOf(PromoteJobLeaseError);
  });

  it('checks shutdown again after an in-flight claim read', async () => {
    const f = await setup();
    let stopped = false;
    const stop = new Error('daemon stopped');
    const authority = f.queue.createExecutionAuthority(f.id, f.token, () => { if (stopped) throw stop; });
    const read = f.queue.getStatus.bind(f.queue);
    vi.spyOn(f.queue, 'getStatus').mockImplementationOnce(async id => {
      const row = await read(id); stopped = true; return row;
    });
    const mutate = vi.fn(async () => {});
    await expect(authority.run(mutate)).rejects.toBe(stop);
    expect(mutate).not.toHaveBeenCalled();
  });

  it('revalidates after the shared execution fence without blocking heartbeat renewal', async () => {
    const f = await setup();
    const entered = deferred(), release = deferred();
    const first = f.queue.createExecutionAuthority(f.id, f.token, () => {});
    const secondQueue = f.reopen();
    const second = secondQueue.createExecutionAuthority(f.id, f.token, () => {});
    const oldWork = first.run(async () => { entered.resolve(); await release.promise; });
    const mutate = vi.fn(async () => {});
    let queued: Promise<void> | undefined;
    try {
      await entered.promise;
      queued = second.run(mutate); void queued.catch(() => {});
      f.advance(90);
      await secondQueue.heartbeat(f.id, f.token);
      expect(mutate).not.toHaveBeenCalled();
      f.advance(100);
      release.resolve(); await oldWork;
      await expect(queued).rejects.toBeInstanceOf(PromoteJobLeaseError);
      expect(mutate).not.toHaveBeenCalled();
    } finally { release.resolve(); await oldWork; await queued?.catch(() => {}); }
  });
});
