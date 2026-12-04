import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { asyncAdmissionUsage } from '@origintrail-official/dkg-core';
import { TripleStoreAsyncLiftPublisher, type LiftJob } from '../src/index.js';
import { AsyncLiftWalletPersistence } from '../src/async-lift-wallet-persistence.js';
import { KA_VM_VALIDATION, kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';

let store: OxigraphStore;
let publisher: TripleStoreAsyncLiftPublisher;
let now: number;
let id: number;
beforeEach(() => {
  now = 100; id = 0;
  store = new OxigraphStore();
  publisher = new TripleStoreAsyncLiftPublisher(store, {
    now: () => now, idGenerator: () => `job-${++id}`,
  });
  asyncAdmissionUsage.reset();
  asyncAdmissionUsage.setLiftWallets(['wallet']);
});
afterEach(async () => { vi.restoreAllMocks(); await store.close(); });
const request = (n: number) => kaVmPublishRequest({
  name: `asset-${n}`, shareOperationId: `share-${n}`, intentKey: `sha256:${String(n).repeat(64)}`,
});
async function claimFirst() {
  await publisher.claimNext('wallet'); // known free
  now = 200;
  const job = await publisher.enqueueKnowledgeAssetVmPublish(request(1));
  now = 300;
  await publisher.claimNext('wallet'); // expires at 300300
  asyncAdmissionUsage.take();
  return job;
}

it('includes a job ready after lease expiry before any sweep or lock reread', async () => {
  await claimFirst();
  now = 300_500;
  const next = await publisher.enqueueKnowledgeAssetVmPublish(request(2));
  now = 301_000;
  // Sample before claimNext can reread the expired lock and repair a missing write hook.
  asyncAdmissionUsage.recordLiftClaim(300_500, now);
  expect(asyncAdmissionUsage.take()).toMatchObject({
    liftPickup: { n: 1, maxMs: 500 }, liftPickupWorkerFree: { n: 1, maxMs: 500 }, liftPickupUnclassified: 0,
  });
  expect((await publisher.claimNext('wallet'))?.jobId).toBe(next);
  expect(asyncAdmissionUsage.take()).toMatchObject({
    liftPickup: { n: 1, maxMs: 500 }, liftPickupWorkerFree: { n: 1, maxMs: 500 }, liftPickupUnclassified: 0,
  });
});

it('keeps a renewed lease busy at the ready instant after its original expiry', async () => {
  const job = await claimFirst();
  now = 300_200;
  await publisher.update(job, 'validated', { validation: KA_VM_VALIDATION }); // expires 600200
  now = 300_500;
  const next = await publisher.enqueueKnowledgeAssetVmPublish(request(2));
  now = 301_000;
  await publisher.update(job, 'finalized', { finalization: { mode: 'local' } });
  expect((await publisher.claimNext('wallet'))?.jobId).toBe(next);
  expect(asyncAdmissionUsage.take()).toMatchObject({ liftPickup: { n: 1 }, liftPickupWorkerFree: { n: 0 } });
});

it('retains proof-bound ownership when wallet persistence fails after broadcast commits', async () => {
  const job = await claimFirst();
  now = 400;
  await publisher.update(job, 'validated', { validation: KA_VM_VALIDATION });
  now = 500;
  const write = vi.spyOn(AsyncLiftWalletPersistence.prototype, 'write').mockRejectedValueOnce(new Error('wallet write unavailable'));
  await expect(publisher.update(job, 'broadcast', {
    broadcast: { txHash: `0x${'ab'.repeat(32)}`, walletId: 'wallet', operationKind: 'create' },
  })).rejects.toThrow('wallet write unavailable');
  write.mockRestore();
  expect(await publisher.getStatus(job)).toMatchObject({ status: 'broadcast' });
  now = 301_000; // past the last lease, before any wallet read can repair accounting
  asyncAdmissionUsage.recordLiftClaim(now, now + 100);
  expect(asyncAdmissionUsage.take()).toMatchObject({ liftPickup: { n: 1 }, liftPickupWorkerFree: { n: 0 } });
  expect(await publisher.claimNext('wallet')).toBeNull();
});

function gate() {
  let resolve!: () => void;
  return { promise: new Promise<void>(done => { resolve = done; }), resolve: () => resolve() };
}
const txHash = `0x${'cd'.repeat(32)}`;

it.each(['broadcast', 'renewal'] as const)('ignores an ownership read captured before %s and preserves history after release', async mode => {
  const job = await claimFirst();
  now = 400;
  await publisher.update(job, 'validated', { validation: KA_VM_VALIDATION });
  const captured = gate(), release = gate();
  const original = AsyncLiftWalletPersistence.prototype.readOwnership;
  const read = vi.spyOn(AsyncLiftWalletPersistence.prototype, 'readOwnership')
    .mockImplementationOnce(async function (this: AsyncLiftWalletPersistence, wallet) {
      const snapshot = await original.call(this, wallet);
      captured.resolve(); await release.promise; return snapshot;
    });
  now = 500;
  const pending = publisher.claimNext('wallet');
  try {
    await captured.promise;
    now = 300_300;
    if (mode === 'broadcast') await publisher.update(job, 'broadcast', { broadcast: { txHash, walletId: 'wallet' } });
    else await publisher.update(job, 'validated', { validation: KA_VM_VALIDATION });
  } finally { release.resolve(); await pending; read.mockRestore(); }
  now = 301_000;
  asyncAdmissionUsage.recordLiftClaim(now, now + 100);
  expect(asyncAdmissionUsage.take().liftPickupWorkerFree.n).toBe(0);
  now = 400_000;
  if (mode === 'broadcast') {
    await publisher.update(job, 'included', { inclusion: { txHash, blockNumber: 42 } });
    await publisher.update(job, 'finalized', { finalization: { mode: 'published', txHash, ual: 'did:dkg:otp:20430/0x1111111111111111111111111111111111111111/1' } });
  } else await publisher.update(job, 'finalized', { finalization: { mode: 'local' } });
  asyncAdmissionUsage.recordLiftClaim(301_000, now);
  expect(asyncAdmissionUsage.take().liftPickupWorkerFree.n).toBe(0);
});

it('keeps an ambiguously committed proof-job write busy before any ownership reread', async () => {
  const job = await claimFirst();
  now = 400;
  await publisher.update(job, 'validated', { validation: KA_VM_VALIDATION });
  const persistence = publisher as unknown as { writeJob(section: unknown, job: LiftJob, kind: string): Promise<unknown> };
  const realWrite = persistence.writeJob.bind(persistence);
  const write = vi.spyOn(persistence, 'writeJob').mockImplementation(async (...args) => {
    const result = await realWrite(...args);
    if (args[1].status === 'broadcast') throw new Error('lost job commit acknowledgement');
    return result;
  });
  now = 500;
  await expect(publisher.update(job, 'broadcast', { broadcast: { txHash, walletId: 'wallet' } }))
    .rejects.toThrow('lost job commit acknowledgement');
  write.mockRestore();
  expect(await publisher.getStatus(job)).toMatchObject({ status: 'broadcast' });
  now = 301_000;
  asyncAdmissionUsage.recordLiftClaim(now, now + 100);
  expect(asyncAdmissionUsage.take()).toMatchObject({ liftPickup: { n: 1 }, liftPickupWorkerFree: { n: 0 } });
});
