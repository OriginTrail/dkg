import { beforeEach, describe, expect, it } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { TripleStoreAsyncPromoteQueue } from '../src/async-promote-queue.js';

const OWNER = `0x${'Ab'.repeat(20)}`;
const OTHER = `0x${'cd'.repeat(20)}`;

describe('a share job is changed by the node operator or by the agent of its lane', () => {
  let queue: TripleStoreAsyncPromoteQueue;
  beforeEach(() => { queue = new TripleStoreAsyncPromoteQueue(new OxigraphStore()); });

  const enqueue = (agentAddress?: string) => queue.enqueue({
    contextGraphId: 'team', assertionName: 'notes', entities: 'all', ...(agentAddress ? { agentAddress } : {}),
  });

  it.each([
    ['no caller, which is the node operator', undefined],
    ['the agent of the lane, in any letter case', { agentAddress: OWNER.toLowerCase() }],
  ])('accepts %s', async (_who, caller) => {
    const jobId = await enqueue(OWNER);
    await queue.cancel(jobId, caller);
    await queue.recover(jobId, caller);
    expect((await queue.getStatus(jobId))?.state).toBe('queued');
    await queue.cancel(jobId, caller);
    expect(await queue.clearTerminalJob(jobId, caller)).toEqual({ outcome: 'cleared' });
  });

  it.each([
    ['another agent', OWNER, { agentAddress: OTHER }],
    ['a caller without an address', OWNER, { agentAddress: '' }],
    ['an agent, for a job without a lane', undefined, { agentAddress: OTHER }],
    ['a caller without an address, for a job without a lane', undefined, { agentAddress: '' }],
  ])('refuses %s and keeps the job', async (_who, owner, caller) => {
    const jobId = await enqueue(owner);
    await expect(queue.cancel(jobId, caller)).rejects.toThrow(`Promote job not found: ${jobId}`);
    expect((await queue.getStatus(jobId))?.state).toBe('queued');

    await queue.cancel(jobId);
    const before = await queue.getStatus(jobId);
    await expect(queue.recover(jobId, caller)).rejects.toThrow(`Promote job not found: ${jobId}`);
    expect(await queue.clearTerminalJob(jobId, caller)).toEqual({ outcome: 'rejected', reason: 'unknown' });
    expect(await queue.getStatus(jobId)).toEqual(before);
  });
});
