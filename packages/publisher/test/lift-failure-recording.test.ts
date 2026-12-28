import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@origintrail-official/dkg-core';
import { mapPublishExceptionToLiftJobFailure } from '../src/async-lift-publish-result.js';
import { KA_VM_VALIDATION, kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';
import { fixture } from './_helpers/journal-completion.js';
import { seedLegacyRawLiftTestJob } from './_helpers/legacy-raw-lift.js';

const MESSAGE = `RPC refused at https://rpc.example/v2/SECRET: ${'try later; '.repeat(100)}`;
const failure = { error: new Error(MESSAGE), failedFromState: 'broadcast' as const, errorPayloadRef: 'urn:test:failure' };
const lines: string[] = [];
beforeEach(() => { lines.length = 0; Logger.setSink(record => { if (record.module === 'AsyncLiftPublisher') lines.push(record.message); }); });
afterEach(() => { Logger.setSink(null); vi.restoreAllMocks(); });

async function broadcasting(raw = false) {
  const f = fixture();
  const publisher = f.create({ recoveryLookupTimeoutMs: 100 });
  const request = kaVmPublishRequest();
  const jobId = raw ? await seedLegacyRawLiftTestJob(f.store, {
    contextGraphId: 'cg', swmId: 's', shareOperationId: 's', roots: [], namespace: 'default', scope: 'full',
    transitionType: 'CREATE', authority: { type: 'owner', proofRef: 'urn:test' },
  }, { now: () => 1_000, idGenerator: () => 'recovery-job-with-a-long-identifier-that-needs-detail' }) : await publisher.enqueueKnowledgeAssetVmPublish(request);
  await publisher.claimNext('wallet-1');
  await publisher.update(jobId, 'validated', { validation: KA_VM_VALIDATION });
  await publisher.update(jobId, 'broadcast', { broadcast: {
    txHash: `0x${'ab'.repeat(32)}`, walletId: 'wallet-1', merkleRoot: request.sealMerkleRoot,
  } });
  return { f, publisher, jobId };
}

describe('failure diagnostics follow the committed record', () => {
  it('mapping a long failure twice is pure; recording it emits one reduced detail with the job id', async () => {
    const { publisher, jobId } = await broadcasting();
    expect(mapPublishExceptionToLiftJobFailure(failure)).toEqual(mapPublishExceptionToLiftJobFailure(failure));
    expect(lines).toEqual([]);
    const failed = await publisher.recordPublishFailure(jobId, failure);
    expect(failed.status).toBe('failed');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(`LiftJob ${jobId} failed (rpc_unavailable): RPC refused at rpc.example: ${'try later; '.repeat(100).trim()}`);
    expect(JSON.stringify(await publisher.getStatus(jobId))).not.toContain('SECRET');
    expect(JSON.stringify(failed)).not.toContain('detail');
    expect(lines[0]!.length).toBeGreaterThan(512);
  });

  it('does not log a failure whose primary write was rejected; a successful retry logs once', async () => {
    const { f, publisher, jobId } = await broadcasting();
    const write = vi.spyOn(f.inner, 'replaceSubjectAndInsert').mockRejectedValueOnce(new Error('primary unavailable'));
    await expect(publisher.recordPublishFailure(jobId, failure)).rejects.toThrow('primary unavailable');
    expect(lines).toEqual([]);
    expect((await publisher.getStatus(jobId))?.status).toBe('broadcast');
    write.mockRestore();
    await publisher.recordPublishFailure(jobId, failure);
    expect(lines).toHaveLength(1);
  });

  it('logs the committed failure even if later wallet bookkeeping fails', async () => {
    const { f, publisher, jobId } = await broadcasting();
    f.hooks.walletWrite = async () => { throw new Error('wallet bookkeeping unavailable'); };
    await expect(publisher.recordPublishFailure(jobId, failure)).rejects.toThrow('wallet bookkeeping unavailable');
    expect((await publisher.getStatus(jobId))?.status).toBe('failed');
    expect(lines).toHaveLength(1);
  });

  it('a throwing diagnostic sink cannot change the committed result', async () => {
    const { publisher, jobId } = await broadcasting();
    Logger.setSink(() => { throw new Error('diagnostic sink failed'); });
    await expect(publisher.recordPublishFailure(jobId, failure)).resolves.toMatchObject({ status: 'failed' });
    expect((await publisher.getStatus(jobId))?.status).toBe('failed');
  });

  it('also records the reduced detail of an inconclusive recovery only when that failure commits', async () => {
    const { f, publisher, jobId } = await broadcasting(true);
    // Both the worker lease and the recovery lookup deadline have expired.
    f.advance(60 * 60_000);
    await publisher.recover();
    const failed = await publisher.getStatus(jobId);
    expect(failed).toMatchObject({ status: 'failed', failure: { code: 'recovery_state_inconsistent' } });
    expect(failed?.timestamps.nextRetryAt).toBeUndefined();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`LiftJob ${jobId} failed (recovery_state_inconsistent)`);
    expect(lines[0]).toContain('recovery is waiting for.');
    await publisher.recover();
    expect(lines).toHaveLength(1);
  });

  it('does not log a short failure', async () => {
    const { publisher, jobId } = await broadcasting();
    await publisher.recordPublishFailure(jobId, { ...failure, error: new Error('RPC refused') });
    expect(lines).toEqual([]);
  });
});
