// SPDX-License-Identifier: Apache-2.0
//
// What an agent-scoped token gets from routes that answer about the whole node.

import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { TripleStoreAsyncLiftPublisher } from '@origintrail-official/dkg-publisher';
import type { AllowedHttpAuthentication } from '../src/auth.js';
import { dispatchDaemonRequest } from '../src/daemon/dispatch-daemon-request.js';
import type { HandleRequestInput } from '../src/daemon/handle-request.js';
import { admitRoute } from '../src/daemon/route-access.js';
import { requestAuthentication } from './_helpers/request-authentication.js';
import { KA_VM_BROADCAST_TX, KA_VM_INCLUSION, KA_VM_VALIDATION, kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';

const OWNER = `0x${'ab'.repeat(20)}`;
const OTHER = `0x${'cd'.repeat(20)}`;
const asOther = requestAuthentication({ kind: 'agent', agentAddress: OTHER });
const asOwner = requestAuthentication({ kind: 'agent', agentAddress: OWNER });
const asOperator = requestAuthentication({ kind: 'nodeOperator' });
const GRAPH = `${OWNER}/team-of-the-owner`;

async function call(authentication: AllowedHttpAuthentication, method: string, target: string, parts: object = {}, body?: object) {
  const answer = { status: 0, text: '' };
  const res = {
    writableEnded: false, headersSent: false,
    writeHead(status: number) { answer.status = status; res.headersSent = true; return res; },
    setHeader() { return res; }, once() { return res; },
    end(text?: string) { answer.text = text ?? ''; res.writableEnded = true; return res; },
  };
  const url = new URL(`http://127.0.0.1${target}`);
  // The two steps of the daemon: the table first, then the routes.
  if (!admitRoute(authentication, method, url.pathname, res as never)) return answer;
  await dispatchDaemonRequest({
    req: Object.assign(Readable.from([]), {
      method, url: target, headers: { host: '127.0.0.1' }, socket: {},
      ...(body ? { __dkgPrebufferedBody: Buffer.from(JSON.stringify(body)) } : {}),
    }),
    res, authentication, agent: { resolveAgentAddress: () => OTHER },
    memoryManager: { forAgent: () => undefined }, publisherState: {}, routePlugins: [], config: {},
    ...parts,
  } as unknown as HandleRequestInput, { url, staticDir: '/nonexistent' });
  return answer;
}

const dashDb = {
  getReplicationCursors: () => [{ context_graph_id: GRAPH }],
  getReplicationPerCg: () => [{ context_graph_id: GRAPH }],
  getReplicationTimeline: () => [{ graph: GRAPH }],
  getReplicationEventsForCg: () => [{ ual: 'did:dkg:x/1', graph: GRAPH }],
};

describe('the replication records of the node', () => {
  it.each(['cursors', 'per-cg', `timeline?cg=${GRAPH}`, `events?cg=${GRAPH}`])('%s name graphs to the node operator only', async (part) => {
    const target = `/api/replication/${part}`;
    expect((await call(asOperator, 'GET', target, { dashDb })).text).toContain(GRAPH);
    const answer = await call(asOther, 'GET', target, { dashDb });
    expect(answer.text).not.toContain(GRAPH);
    expect(answer.status).toBe(403);
  });
});

describe('the counters of the node', () => {
  it('name graphs to the node operator only', async () => {
    const agent = {
      resolveAgentAddress: () => OTHER,
      getMessengerSloStats: () => ({}),
      getSwmGossipStats: () => ({ publishFailures: { [GRAPH]: 1 }, publishFailuresOverflow: 0, publishFailuresTruncated: false }),
      getSwmHandlerStats: () => ({ redundantApplies: {}, redundantAppliesLowerBound: false, redundantAppliesOverflow: 0, redundantAppliesTruncated: false }),
    };
    expect((await call(asOperator, 'GET', '/api/slo', { agent })).text).toContain(GRAPH);
    const answer = await call(asOther, 'GET', '/api/slo', { agent });
    expect(answer.status).toBe(403);
    expect(answer.text).not.toContain(GRAPH);
  });
});

describe('clear of one finished publish job', () => {
  async function finished(admittedByAgentAddress: string | undefined) {
    let now = 1000;
    const publisherControl = new TripleStoreAsyncLiftPublisher(new OxigraphStore(), { now: () => ++now, idGenerator: () => 'job-1', journalWrites: true });
    const request = kaVmPublishRequest({});
    const jobId = await publisherControl.enqueueKnowledgeAssetVmPublish(request, admittedByAgentAddress ? { admittedByAgentAddress } : undefined);
    await publisherControl.claimNext('wallet-1');
    await publisherControl.update(jobId, 'validated', { validation: KA_VM_VALIDATION });
    await publisherControl.update(jobId, 'broadcast', { broadcast: KA_VM_BROADCAST_TX });
    await publisherControl.update(jobId, 'included', { broadcast: KA_VM_BROADCAST_TX, inclusion: KA_VM_INCLUSION });
    await publisherControl.update(jobId, 'finalized', { finalization: { mode: 'published', txHash: KA_VM_BROADCAST_TX.txHash, ual: request.kaUal, batchId: '1' } });
    return publisherControl;
  }
  const clear = (who: AllowedHttpAuthentication, publisherControl: unknown) => call(who, 'POST', '/api/publisher/clear-job', { publisherControl }, { jobId: 'job-1' });

  it.each([['of another agent', OWNER], ['that names no agent', undefined]])('keeps the job %s', async (_whose, admittedBy) => {
    const jobs = await finished(admittedBy);
    const answer = await clear(asOther, jobs);
    expect({ status: answer.status, body: JSON.parse(answer.text) }).toEqual({ status: 409, body: { outcome: 'rejected', reason: 'unknown', jobId: 'job-1' } });
    expect((await jobs.getStatus('job-1'))?.status).toBe('finalized');
  });

  it('is done for the node operator also when the job names no agent', async () => {
    const jobs = await finished(undefined);
    expect((await clear(asOperator, jobs)).status).toBe(200);
    expect(await jobs.getStatus('job-1')).toBeNull();
  });

  it.each([['its agent', asOwner], ['the node operator', asOperator]] as const)('is done for %s', async (_who, authentication) => {
    const jobs = await finished(OWNER);
    expect((await clear(authentication, jobs)).status).toBe(200);
    expect(await jobs.getStatus('job-1')).toBeNull();
  });
});
