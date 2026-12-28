// SPDX-License-Identifier: Apache-2.0
//
// Cancel, recover and clear of a share job: the node operator acts on every
// job, an agent on the jobs of its own storage lane. In-process route calls on
// the real queue over an in-memory store.

import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { TripleStoreAsyncPromoteQueue } from '@origintrail-official/dkg-publisher';
import type { AllowedHttpAuthentication } from '../src/auth.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { handleShareJobCollection } from '../src/daemon/routes/share-job-collection.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const OWNER = `0x${'Ab'.repeat(20)}`;
const OTHER = `0x${'cd'.repeat(20)}`;
const JOBS = '/api/knowledge-assets/swm/share-jobs';

const asOwner = requestAuthentication({ kind: 'agent', agentAddress: OWNER.toLowerCase() });
const asOther = requestAuthentication({ kind: 'agent', agentAddress: OTHER });
const asOperator = requestAuthentication({ kind: 'nodeOperator' });
const asOperatorAgent = requestAuthentication({ kind: 'operatorAgent', agentAddress: OTHER });
const authDisabled = requestAuthentication({ kind: 'anonymous', mode: 'disabled' });

describe('share job changes by caller', () => {
  let store: OxigraphStore;
  let queue: TripleStoreAsyncPromoteQueue;

  beforeEach(() => {
    store = new OxigraphStore();
    queue = new TripleStoreAsyncPromoteQueue(store);
  });

  const enqueue = (agentAddress?: string) => queue.enqueue({
    contextGraphId: 'team', assertionName: 'notes', entities: 'all', ...(agentAddress ? { agentAddress } : {}),
  });

  async function call(method: string, path: string, authentication: AllowedHttpAuthentication) {
    const answer = { status: 0, body: undefined as unknown };
    const res = {
      writableEnded: false,
      headersSent: false,
      writeHead(status: number) { answer.status = status; return this; },
      end(body?: string) { answer.body = body ? JSON.parse(body) : undefined; this.writableEnded = true; return this; },
    };
    const url = new URL(`http://127.0.0.1${JOBS}/${path}`);
    const handled = await handleShareJobCollection({
      req: Object.assign(Readable.from([]), { method, url: url.pathname, headers: {} }),
      res, url, path: url.pathname, authentication,
      agent: { assertion: {
        getPromoteAsyncStatus: queue.getStatus.bind(queue),
        cancelPromoteAsync: queue.cancel.bind(queue),
        recoverPromoteAsync: queue.recover.bind(queue),
        clearPromoteAsync: queue.clearTerminalJob.bind(queue),
      } },
    } as unknown as RequestContext);
    expect(handled).toBe(true);
    return answer;
  }

  const operators = [
    ['the node operator', asOperator],
    ['a configured operator address', asOperatorAgent],
    ['any caller while authentication is off', authDisabled],
  ] as const;

  it('lets an agent cancel, recover and clear its own job', async () => {
    const jobId = await enqueue(OWNER);
    expect(await call('DELETE', jobId, asOwner)).toEqual({ status: 200, body: { jobId, state: 'failed' } });
    expect(await call('POST', `${jobId}/recover`, asOwner)).toEqual({ status: 200, body: { jobId, state: 'queued' } });
    await queue.cancel(jobId);
    expect(await call('POST', `${jobId}/clear`, asOwner)).toEqual({ status: 200, body: { jobId, outcome: 'cleared' } });
    expect(await queue.getStatus(jobId)).toBeNull();
  });

  it.each(operators)('lets %s cancel, recover and clear every job', async (_who, authentication) => {
    const jobId = await enqueue(OWNER);
    expect((await call('DELETE', jobId, authentication)).status).toBe(200);
    expect((await call('POST', `${jobId}/recover`, authentication)).status).toBe(200);
    await queue.cancel(jobId);
    expect((await call('POST', `${jobId}/clear`, authentication)).body).toEqual({ jobId, outcome: 'cleared' });
  });

  it.each([['its agent', asOwner], ...operators.slice(0, 1)] as const)('lets %s change a job after the node has started again', async (_who, authentication) => {
    const jobId = await enqueue(OWNER);
    queue = new TripleStoreAsyncPromoteQueue(store);
    expect((await call('DELETE', jobId, asOther)).status).toBe(404);
    expect((await call('DELETE', jobId, authentication)).status).toBe(200);
    expect((await call('POST', `${jobId}/recover`, authentication)).status).toBe(200);
    await queue.cancel(jobId);
    queue = new TripleStoreAsyncPromoteQueue(store);
    expect((await call('POST', `${jobId}/clear`, authentication)).body).toEqual({ jobId, outcome: 'cleared' });
  });

  it.each([
    ['of another agent', OWNER],
    ['without an agent', undefined],
  ])('answers an agent for a job %s as for one the queue does not know, and leaves the job alone', async (_whose, owner) => {
    const jobId = await enqueue(owner);
    const missing = async (method: string, path: (id: string) => string) => {
      const answer = await call(method, path('no-such-job'), asOther);
      return JSON.parse(JSON.stringify(answer).replaceAll('no-such-job', jobId)) as unknown;
    };

    const queued = await queue.getStatus(jobId);
    expect(await call('DELETE', jobId, asOther)).toEqual(await missing('DELETE', (id) => id));
    expect(await queue.getStatus(jobId)).toEqual(queued);

    await queue.cancel(jobId);
    const failed = await queue.getStatus(jobId);
    expect(await call('POST', `${jobId}/recover`, asOther)).toEqual(await missing('POST', (id) => `${id}/recover`));
    expect(await call('POST', `${jobId}/clear`, asOther))
      .toEqual({ status: 409, body: { jobId, outcome: 'rejected', reason: 'unknown' } });
    expect(await queue.getStatus(jobId)).toEqual(failed);
  });
});
