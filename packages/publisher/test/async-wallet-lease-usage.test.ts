import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { asyncAdmissionUsage } from '@origintrail-official/dkg-core';
import { TripleStoreAsyncLiftPublisher } from '../src/index.js';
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
