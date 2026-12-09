import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IntentLookupResult, PersistedLiftJob } from '@origintrail-official/dkg-publisher';
import { handlePublisherRoutes } from '../src/daemon/routes/publisher.js';
import { respondWithDaemonError } from '../src/daemon/http-utils.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const raw = `send failed at https://rpc.example/v2/SECRET-API-KEY: ${'refused; '.repeat(80)}`
  + ` (transaction={"data":"0x${'ab'.repeat(300)}"}, code=CALL_EXCEPTION, version=6.16.0)`;
// This models a pre-upgrade stored row returned by publisher control, before view reduction.
const stored = {
  jobId: 'job-old', status: 'failed', request: { contextGraphId: 'cg', name: 'asset' },
  timestamps: { acceptedAt: 123, failedAt: 456, updatedAt: 456 },
  failure: { failedFromState: 'broadcast', phase: 'broadcast', mode: 'retryable', retryable: true,
    resolution: 'reset_to_accepted', code: 'rpc_unavailable', message: raw, errorPayloadRef: 'urn:error:old' },
} as unknown as PersistedLiftJob;
const retryState = { kind: 'manual', retryable: true };
let lookup: IntentLookupResult = { kind: 'active', job: stored, superseded: [stored] };
let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const ctx = { req, res, url, path: url.pathname,
      authentication: requestAuthentication({ kind: 'nodeOperator' }), requestAgentAddress: '0x0',
      agent: { resolveContextGraphReadAuthority: async () => ({ outcome: 'allowed', grantScope: 'caller', source: 'registered-chain', reason: 'chain-participant', metadataBootstrap: 'eligible' }) },
      publisherState: { runtime: null, availability: { available: false, reason: 'publisher_disabled', retryable: false, operatorActionRequired: true } },
      publisherControl: {
        list: async () => [stored], listPage: async () => ({ jobs: [stored], nextCursor: 'next-page', complete: false }),
        getStatus: async () => stored, describeConfiguredRetryState: () => retryState,
        lookupKnowledgeAssetVmPublishJobByIntent: async () => lookup,
      },
    } as unknown as RequestContext;
    try { await handlePublisherRoutes(ctx); }
    catch (error) { respondWithDaemonError(res, error); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing HTTP address');
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); });

function check(job: Record<string, any>) {
  expect(job.failure.message.length).toBeLessThanOrEqual(512);
  expect(job.failure.message).toMatch(/^send failed at rpc.example: refused;/);
  expect(job.failure.message).not.toMatch(/SECRET|transaction=|abab/);
  // Every field except the reason is kept byte-for-byte in the serialized answer.
  expect({ ...job, failure: { ...job.failure, message: raw } }).toEqual(stored);
}
async function get(path: string) {
  const response = await fetch(base + path);
  expect(response.status).toBe(200);
  return response.json();
}

describe('stored long publisher failures over HTTP', () => {
  it('reduces the complete listing', async () => {
    const body = await get('/api/publisher/jobs');
    expect(Object.keys(body)).toEqual(['jobs']);
    expect(body.jobs).toHaveLength(1); check(body.jobs[0]);
  });
  it('reduces a paged listing and keeps its paging metadata', async () => {
    const body = await get('/api/publisher/jobs?pageSize=1');
    expect(body).toMatchObject({ nextCursor: 'next-page', complete: false });
    expect(body.jobs).toHaveLength(1); check(body.jobs[0]);
  });
  it.each(['/api/publisher/job?id=job-old', '/api/publisher/jobs/job-old'])('reduces %s', async path => {
    const body = await get(path);
    if (body.job) check(body.job);
    else { const { retryState: _retry, ...job } = body; check(job); }
    expect(body.retryState).toBeDefined();
  });
  it.each(['active', 'superseded', 'conflict'] as const)('reduces every job in a %s intent result', async kind => {
    lookup = kind === 'active' ? { kind, job: stored, superseded: [stored] } : { kind, jobs: [stored, stored] };
    const body = await get('/api/publisher/job-by-intent?contextGraphId=cg&name=asset');
    expect(body.result).toBe(kind);
    for (const job of kind === 'active' ? [body.job, ...body.superseded] : body.jobs) check(job);
  });
});
