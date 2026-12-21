// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { ApiClient } from '../src/api-client.js';
import { registerPublisherCommand } from '../src/commands/publisher.js';
import { EventEmitter } from 'node:events';
import { contextGraphAssertionUri } from '@origintrail-official/dkg-core';
import type { ContextGraphReadAuthorityDecision, DKGAgent } from '@origintrail-official/dkg-agent';
import { handleCclRoutes } from '../src/daemon/routes/ccl.js';
import { handleKnowledgeAssetsRoutes } from '../src/daemon/routes/knowledge-assets.js';
import { handleContextGraphRoutes } from '../src/daemon/routes/context-graph.js';
import { handlePublisherRoutes } from '../src/daemon/routes/publisher.js';
import { handleEpcisRoutes } from '../src/daemon/routes/epcis.js';
import { handleQueryRoutes } from '../src/daemon/routes/query.js';
import { handleStatusRoutes } from '../src/daemon/routes/status.js';
import { daemonState } from '../src/daemon/state.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const CG = 'private-target';
const CALLER = '0x2222222222222222222222222222222222222222';
const SECRET = 'private row';
type Route = { name: string; path: string; method?: string; body?: object; run: (ctx: RequestContext) => Promise<unknown> };
const membersRoute: Route = { name: 'membership cache', path: `/api/context-graph/${CG}/members`, run: handleStatusRoutes };
const routes: Route[] = [
  { name: 'CCL results', path: `/api/ccl/results?contextGraphId=${CG}`, run: handleCclRoutes },
  { name: 'CCL evaluation', path: '/api/ccl/eval', method: 'POST', body: { contextGraphId: CG, name: 'policy' }, run: handleCclRoutes },
  { name: 'KA lifecycle', path: `/api/knowledge-assets/asset?contextGraphId=${CG}`, run: handleKnowledgeAssetsRoutes },
  { name: 'WM quads', path: `/api/knowledge-assets/asset/wm/quads?contextGraphId=${CG}`, run: handleKnowledgeAssetsRoutes },
  { name: 'share job list', path: `/api/knowledge-assets/swm/share-jobs?contextGraphId=${CG}`, run: handleKnowledgeAssetsRoutes },
  { name: 'subgraph inventory', path: `/api/sub-graph/list?contextGraphId=${CG}`, run: handleContextGraphRoutes },
  { name: 'participant roster', path: `/api/context-graph/${CG}/participants`, run: handleContextGraphRoutes },
  { name: 'publisher intent', path: `/api/publisher/job-by-intent?contextGraphId=${CG}&name=asset`, run: handlePublisherRoutes },
  { name: 'publisher journal by intent', path: `/api/publisher/journal?contextGraphId=${CG}&name=asset`, run: handlePublisherRoutes },
  { name: 'publisher journal by job', path: '/api/publisher/journal?jobId=job', run: handlePublisherRoutes },
  { name: 'EPCIS events', path: `/api/epcis/events?contextGraphId=${CG}`, run: handleEpcisRoutes },
  { name: 'GenUI triples', path: '/api/genui/render', method: 'POST', body: { contextGraphId: CG, entityUri: 'urn:entity', libraryPrompt: 'library' }, run: handleQueryRoutes },
  { name: 'CCL policy inventory', path: `/api/ccl/policy/list?contextGraphId=${CG}`, run: handleCclRoutes },
  { name: 'CCL policy body', path: `/api/ccl/policy/resolve?contextGraphId=${CG}&name=policy&includeBody=true`, run: handleCclRoutes },
  { name: 'share job status', path: '/api/knowledge-assets/swm/share-jobs/job', run: handleKnowledgeAssetsRoutes },
  { name: 'publisher job', path: '/api/publisher/job?id=job', run: handlePublisherRoutes },
  { name: 'publisher payload', path: '/api/publisher/job-payload?id=job', run: handlePublisherRoutes },
  { name: 'publisher legacy job', path: '/api/publisher/jobs/job', run: handlePublisherRoutes },
  { name: 'publisher legacy payload', path: '/api/publisher/jobs/job/payload', run: handlePublisherRoutes },
  { name: 'publisher scoped inventory', path: `/api/publisher/jobs?contextGraphId=${CG}`, run: handlePublisherRoutes },
  { name: 'OT-RFC-76 publisher list', path: `/api/context-graph/${CG}/publishers`, run: handleContextGraphRoutes },
  membersRoute,
];
const previousWorker = daemonState.promoteWorkerAvailable;
afterEach(() => { daemonState.promoteWorkerAvailable = previousWorker; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const decisions = {
  allowed: { outcome: 'allowed', grantScope: 'caller', source: 'registered-chain', reason: 'chain-participant', metadataBootstrap: 'eligible' },
  denied: { outcome: 'denied', grantScope: 'none', source: 'registered-chain', reason: 'agent-not-in-chain-roster', metadataBootstrap: 'forbidden' },
  unavailable: { outcome: 'unavailable', source: 'registered-chain', reason: 'registered-authority-error', metadataBootstrap: 'eligible', dependency: 'chain' },
} satisfies Record<'allowed' | 'denied' | 'unavailable', ContextGraphReadAuthorityDecision>;

function fixture(route: Route, decision: ContextGraphReadAuthorityDecision, operator = false) {
  daemonState.promoteWorkerAvailable = true;
  const req = Object.assign(new EventEmitter(), { method: route.method ?? 'GET', url: route.path,
    headers: {}, aborted: false, __dkgPrebufferedBody: Buffer.from(JSON.stringify(route.body ?? {})) });
  const res = Object.assign(new EventEmitter(), { statusCode: 0, body: '', headers: {} as Record<string, unknown>,
    destroyed: false, writableEnded: false,
    writeHead(status: number, headers?: Record<string, unknown>) { this.statusCode = status; Object.assign(this.headers, headers); },
    setHeader(key: string, value: unknown) { this.headers[key] = value; },
    end(body = '') { this.body = body; this.writableEnded = true; },
  });
  const read = vi.fn(async () => [{ secret: SECRET }]);
  const query = vi.fn(async () => ({ bindings: [] }));
  const authority = vi.fn<DKGAgent['resolveContextGraphReadAuthority']>(async () => decision);
  const job = { jobId: 'job', request: { jobType: 'knowledge-asset-vm-publish',
    knowledgeAssetVmPublish: { contextGraphId: CG }, contextGraphId: CG }, contextGraphId: CG };
  const agent = { resolveContextGraphReadAuthority: authority,
    listCclEvaluations: read, evaluateCclPolicy: read, listCclPolicies: read, resolveCclPolicy: read,
    assertion: { history: read, query: read, listPromoteAsyncJobs: vi.fn(async () => []), getPromoteAsyncStatus: vi.fn(async () => job) },
    readContextGraphNamedGraphStats: vi.fn<DKGAgent['readContextGraphNamedGraphStats']>(async () => []),
    listSubGraphs: vi.fn(async () => []), getContextGraphAllowedAgents: read, getContextGraphPublishers: read, query,
    canReadContextGraph: vi.fn(async () => decision.outcome === 'allowed'),
  };
  const publisherControl = { describeConfiguredRetryState: () => ({ autoRetryEligible: false }), lookupKnowledgeAssetVmPublishJobByIntent: read,
    readJournalByIntent: read, readJournalByJob: vi.fn(async () => ({ entries: [], maxSeq: -1, complete: true, txHashes: [] })), inspectPreparedPayload: read, list: vi.fn(async () => [job]), getStatus: vi.fn(async () => job) };
  const url = new URL(route.path, 'http://localhost');
  const ctx = { req, res, agent, publisherControl, publisherState: { runtime: null, availability: { available: false, reason: 'publisher_disabled', retryable: false, operatorActionRequired: true } }, config: { llm: { apiKey: 'fixture' } },
    path: url.pathname, url, requestAgentAddress: CALLER,
    authentication: requestAuthentication(operator ? { kind: 'nodeOperator' } : { kind: 'agent', agentAddress: CALLER }),
    extractionStatus: new Map(), tracker: {}, emitMemoryGraphChanged: vi.fn(), dashDb: { listContextGraphMembers: read },
  } as unknown as RequestContext;
  return { ctx, res, read, query, authority, agent, publisherControl };
}

describe('caller-bound graph reads', () => {
  it.each(routes)('$name refuses the caller before content lookup', async route => {
    const h = fixture(route, decisions.denied);
    await route.run(h.ctx);
    expect(h.res.statusCode).toBe(403);
    expect(h.read).not.toHaveBeenCalled();
    expect(h.query).not.toHaveBeenCalled();
    expect(h.agent.assertion.listPromoteAsyncJobs).not.toHaveBeenCalled();
    expect(h.agent.listSubGraphs).not.toHaveBeenCalled();
    expect(h.authority).toHaveBeenCalledWith(CG, expect.objectContaining({ callerAgentAddress: CALLER }));
    expect(h.res.body).not.toContain(SECRET);
  });
  it.each(routes)('$name reports unavailable authority with no content lookup', async route => {
    const h = fixture(route, decisions.unavailable);
    await route.run(h.ctx);
    expect(h.res.statusCode).toBe(503);
    expect(JSON.parse(h.res.body)).toMatchObject({ code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true });
    expect(h.res.headers['Retry-After']).toBe('3');
    expect(h.read).not.toHaveBeenCalled();
    expect(h.query).not.toHaveBeenCalled();
    expect(h.res.body).not.toContain(CG);
  });
  it.each(routes.slice(0, 10))('$name preserves node-operator access', async route => {
    const h = fixture(route, decisions.denied, true);
    await route.run(h.ctx);
    expect(h.res.statusCode).toBe(200);
    expect(h.authority).not.toHaveBeenCalled();
  });
  it.each(['caller', 'public', 'node'] as const)('uses %s scope with the same unfamiliar diagnostic reason', async grantScope => {
    const h = fixture(routes[0], { ...decisions.allowed, grantScope, reason: 'renamed-for-diagnostics' });
    await routes[0].run(h.ctx);
    expect(h.res.statusCode).toBe(grantScope === 'node' ? 403 : 200);
    expect(h.read).toHaveBeenCalledTimes(grantScope === 'node' ? 0 : 1);
  });

  it.each(routes)('$name refuses node membership inherited by a bearer agent', async route => {
    const h = fixture(route, { ...decisions.allowed, grantScope: 'node', reason: 'renamed-for-diagnostics' });
    await route.run(h.ctx);
    expect(h.res.statusCode).toBe(403);
    expect(h.read).not.toHaveBeenCalled();
    expect(h.query).not.toHaveBeenCalled();
  });
  it.each([routes[10], routes[11]])('$name passes the bearer caller to its scoped query', async route => {
    const h = fixture(route, decisions.allowed);
    await route.run(h.ctx);
    expect(h.query).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ callerAgentAddress: CALLER }));
    expect(h.res.statusCode).toBe(route === routes[10] ? 200 : 404);
  });
  it('uses the persisted job CG even if the query names a different graph', async () => {
    const route = { ...routes[9], path: '/api/publisher/journal?jobId=job&contextGraphId=allowed-other' };
    const h = fixture(route, decisions.denied);
    await route.run(h.ctx);
    expect(h.authority).toHaveBeenCalledWith(CG, expect.objectContaining({ callerAgentAddress: CALLER }));
    expect(h.publisherControl.readJournalByJob).toHaveBeenCalledOnce();
  });
  it.each([
    { path: '/api/publisher/jobs', run: handlePublisherRoutes },
    { path: '/api/ccl/policy/list', run: handleCclRoutes },
    { path: '/api/knowledge-assets/swm/share-jobs', run: handleKnowledgeAssetsRoutes },
  ])('requires a CG for bearer-agent inventory at $path', async row => {
    const h = fixture({ ...row, name: row.path }, decisions.allowed);
    await row.run(h.ctx);
    expect(h.res.statusCode).toBe(400);
    expect(h.read).not.toHaveBeenCalled();
    expect(h.publisherControl.list).not.toHaveBeenCalled();
    expect(h.agent.assertion.listPromoteAsyncJobs).not.toHaveBeenCalled();
  });
  it('does not read content after a requester disconnect during authority resolution', async () => {
    const h = fixture(routes[0], decisions.allowed);
    let complete!: () => void;
    const pending = new Promise<void>(resolve => { complete = resolve; });
    h.authority.mockImplementation(async () => { await pending; return decisions.allowed;  });
    const handling = routes[0].run(h.ctx);
    h.ctx.req.emit('aborted');
    complete();
    await handling;
    expect(h.read).not.toHaveBeenCalled();
    expect(h.ctx.req.listenerCount('aborted')).toBe(0);
    expect(h.ctx.res.listenerCount('close')).toBe(0);
  });

  it.each([false, true])('cancels a held descriptor lookup on disconnect (operator=%s)', async operator => {
    const route = routes.find(row => row.name === 'KA lifecycle')!;
    const h = fixture(route, decisions.allowed, operator);
    let started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    let release!: () => void;
    let signal: AbortSignal | undefined;
    h.agent.assertion.history = vi.fn((_cg: string, _name: string, options?: { signal?: AbortSignal }) => {
      signal = options?.signal;
      started();
      return new Promise((resolve, reject) => {
        release = () => resolve(null);
        signal?.addEventListener('abort', () => reject(signal!.reason), { once: true });
      });
    }) as unknown as typeof h.agent.assertion.history;
    const handling = route.run(h.ctx);
    await entered;
    h.ctx.req.emit('aborted');
    try { expect(signal?.aborted).toBe(true); }
    finally { release(); await handling; }
    expect(h.res.statusCode).not.toBe(200);
    expect(h.authority).toHaveBeenCalledTimes(operator ? 0 : 1);
    expect(h.ctx.req.listenerCount('aborted')).toBe(0);
    expect(h.ctx.res.listenerCount('close')).toBe(0);
  });

  it('authorizes the same normalized CG used to filter publisher inventory', async () => {
    const route = { name: 'publisher CG alias', path: `/api/publisher/jobs?contextGraphId=did:dkg:context-graph:${CG}`, run: handlePublisherRoutes };
    const h = fixture(route, decisions.denied);
    await route.run(h.ctx);
    expect(h.authority).toHaveBeenCalledWith(CG, expect.objectContaining({ callerAgentAddress: CALLER }));
    expect(h.res.statusCode).toBe(403);
    expect(h.publisherControl.list).not.toHaveBeenCalled();
  });

  it('passes the authorized CG to the publisher inventory owner', async () => {
    const route = { name: 'scoped inventory', path: `/api/publisher/jobs?contextGraphId=${CG}`, run: handlePublisherRoutes };
    const h = fixture(route, decisions.allowed);
    await route.run(h.ctx);
    expect(h.res.statusCode).toBe(200);
    expect(h.publisherControl.list).toHaveBeenCalledExactlyOnceWith({ contextGraphId: CG });
  });
  it.each([false, true])('publisher jobs client and command preserve scoped status listing (operator=%s)', async operator => {
    const h = fixture(routes[19], decisions.allowed, operator);
    const [ownJob] = await h.publisherControl.list();
    const otherJob = { ...ownJob, jobId: 'other', request: { ...ownJob.request,
      knowledgeAssetVmPublish: { contextGraphId: 'another-private-cg' } } };
    h.publisherControl.list.mockClear();
    h.publisherControl.list.mockResolvedValue(operator ? [ownJob, otherJob] : [ownJob]);
    const requests: URL[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      requests.push(url);
      Object.assign(h.ctx, { url, path: url.pathname });
      await handlePublisherRoutes(h.ctx);
      return new Response(h.res.body, { status: h.res.statusCode });
    }));
    vi.spyOn(ApiClient, 'connect').mockResolvedValue(new ApiClient(8899, 'bearer-token'));
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    const program = new Command().exitOverride();
    registerPublisherCommand(program);
    await program.parseAsync(['publisher', 'jobs', '--status', 'accepted',
      ...(operator ? [] : ['--context-graph', `did:dkg:context-graph:${CG}`])], { from: 'user' });
    expect(requests).toHaveLength(1);
    expect(requests[0].searchParams.get('status')).toBe('accepted');
    expect(requests[0].searchParams.get('contextGraphId')).toBe(operator ? null : `did:dkg:context-graph:${CG}`);
    expect(h.publisherControl.list).toHaveBeenCalledExactlyOnceWith(operator
      ? { status: 'accepted' } : { status: 'accepted', contextGraphId: CG });
    expect(JSON.parse(String(output.mock.calls[0][0])).map((job: { jobId: string }) => job.jobId))
      .toEqual(operator ? ['job', 'other'] : ['job']);
    if (operator) expect(h.authority).not.toHaveBeenCalled();
    else expect(h.authority).toHaveBeenCalledWith(CG, expect.objectContaining({ callerAgentAddress: CALLER }));
  });

  it('keeps a publisher job with no provable CG identity operator-only', async () => {
    const route = { name: 'raw journal', path: '/api/publisher/journal?jobId=legacy', run: handlePublisherRoutes };
    const h = fixture(route, decisions.allowed);
    h.publisherControl.getStatus.mockResolvedValue({ jobId: 'legacy', request: { jobType: 'lift', lift: {} } } as never);
    await route.run(h.ctx);
    expect(h.res.statusCode).toBe(403);
    expect(h.publisherControl.readJournalByJob).toHaveBeenCalledOnce();
    const operator = fixture(route, decisions.denied, true);
    await route.run(operator.ctx);
    expect(operator.res.statusCode).toBe(200);
    expect(operator.publisherControl.readJournalByJob).toHaveBeenCalledWith('legacy');
    expect(operator.publisherControl.getStatus).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'publisher inventory', path: '/api/publisher/jobs', run: handlePublisherRoutes },
    { name: 'CCL inventory', path: '/api/ccl/policy/list', run: handleCclRoutes },
    { name: 'share inventory', path: '/api/knowledge-assets/swm/share-jobs', run: handleKnowledgeAssetsRoutes },
    { name: 'raw job', path: '/api/publisher/job?id=legacy', run: handlePublisherRoutes },
    { name: 'raw payload', path: '/api/publisher/job-payload?id=legacy', run: handlePublisherRoutes },
    { name: 'raw journal', path: '/api/publisher/journal?jobId=legacy', run: handlePublisherRoutes },
  ])('$name preserves tokenless auth-disabled operator access', async route => {
    const h = fixture(route, decisions.denied);
    Object.assign(h.ctx, { authentication: requestAuthentication({ kind: 'anonymous', mode: 'disabled' }) });
    h.publisherControl.getStatus.mockResolvedValue({ jobId: 'legacy', request: { jobType: 'lift', lift: {} } } as never);
    await route.run(h.ctx);
    expect(h.res.statusCode).toBe(200);
    expect(h.authority).not.toHaveBeenCalled();
  });

  it.each(['denied', 'unavailable'] as const)(
    'scoped reads preserve tokenless auth-disabled operator access despite %s node authority', async outcome => {
      const h = fixture(routes[0], decisions[outcome]);
      Object.assign(h.ctx, { authentication: requestAuthentication({ kind: 'anonymous', mode: 'disabled' }) });
      await routes[0].run(h.ctx);
      expect(h.res.statusCode).toBe(200);
      expect(h.read).toHaveBeenCalledOnce();
      expect(h.authority).not.toHaveBeenCalled();
    },
  );

  it('returns subgraph counts through caller-bound typed statistics', async () => {
    const h = fixture(routes[5], decisions.allowed);
    Object.assign(h.ctx, { memoryManager: { contextGraphId: CG } });
    const nodeAddress = '0x1111111111111111111111111111111111111111';
    Object.assign(h.ctx.agent, { agentAddress: nodeAddress });
    h.agent.listSubGraphs.mockResolvedValue([{ name: 'docs', uri: `did:dkg:context-graph:${CG}/docs` }] as never);
    h.agent.readContextGraphNamedGraphStats.mockResolvedValue([
      { graph: `did:dkg:context-graph:${CG}/docs/assertion/${CALLER}/one`, entityCount: 2, tripleCount: 5 },
      { graph: `did:dkg:context-graph:${CG}/docs`, entityCount: 3, tripleCount: 7 },
      { graph: `did:dkg:context-graph:${CG}/_meta`, entityCount: 99, tripleCount: 99 },
      { graph: 'did:dkg:context-graph:other/docs', entityCount: 99, tripleCount: 99 },
    ]);
    await routes[5].run(h.ctx);
    expect(h.agent.readContextGraphNamedGraphStats).toHaveBeenCalledExactlyOnceWith(CG, {
      callerAgentAddress: CALLER, signal: expect.any(AbortSignal),
      priority: 'background', source: 'node-ui.sub-graph-stats',
    });
    expect(h.agent.readContextGraphNamedGraphStats.mock.calls[0][1]?.signal?.aborted).toBe(false);
    expect(h.query).not.toHaveBeenCalled();
    expect(CALLER).not.toBe(nodeAddress);
    expect(JSON.parse(h.res.body)).not.toHaveProperty('rootMemory');
    expect(h.res.statusCode).toBe(200);
    expect(JSON.parse(h.res.body)).toMatchObject({ contextGraphId: CG,
      subGraphs: [{ name: 'docs', entityCount: 5, tripleCount: 12 }],
    });
  });

  it('forwards HTTP cancellation to the typed statistics operation', async () => {
    const h = fixture(routes[5], decisions.allowed);
    let suppliedSignal: AbortSignal | undefined;
    let initiallyAborted: boolean | undefined;
    h.agent.readContextGraphNamedGraphStats.mockImplementation(async (_id, options) => {
      suppliedSignal = options?.signal;
      initiallyAborted = suppliedSignal?.aborted;
      h.ctx.req.emit('aborted');
      return [];
    });
    await routes[5].run(h.ctx);
    expect(h.agent.readContextGraphNamedGraphStats).toHaveBeenCalledOnce();
    expect(suppliedSignal).toBeInstanceOf(AbortSignal);
    expect(initiallyAborted).toBe(false);
    expect(suppliedSignal?.aborted).toBe(true);
    expect(h.res.writableEnded).toBe(false);
    expect(h.res.body).toBe('');
  });

  it('keeps an accepted agent credential scoped when authentication is disabled', async () => {
    const h = fixture(routes[0], decisions.denied);
    Object.assign(h.ctx, { authentication: requestAuthentication({ kind: 'agent', agentAddress: CALLER, mode: 'disabled' }) });
    await routes[0].run(h.ctx);
    expect(h.res.statusCode).toBe(403);
    expect(h.authority).toHaveBeenCalled();
    expect(h.read).not.toHaveBeenCalled();
  });

  it.each(['allowed', 'denied', 'unavailable'] as const)(
    'extraction status uses one normalized subgraph scope for %s authority', async outcome => {
      const route = { name: 'extraction status', path: `/api/knowledge-assets/asset/wm/extraction-status?contextGraphId=did:dkg:context-graph:${CG}&subGraphName=docs&agentAddress=0x3333333333333333333333333333333333333333`, run: handleKnowledgeAssetsRoutes };
      const h = fixture(route, decisions[outcome]);
      const assertionUri = contextGraphAssertionUri(CG, CALLER, 'asset', 'docs');
      h.ctx.extractionStatus.set(assertionUri, {
        status: 'completed', fileHash: 'secret-file-hash', rootEntity: 'urn:private:entity',
        detectedContentType: 'application/pdf', pipelineUsed: 'test', tripleCount: 1, startedAt: new Date().toISOString(),
      });
      await route.run(h.ctx);
      expect(h.authority).toHaveBeenCalledExactlyOnceWith(CG, expect.objectContaining({ callerAgentAddress: CALLER }));
      expect(h.res.statusCode).toBe(outcome === 'allowed' ? 200 : outcome === 'denied' ? 403 : 503);
      if (outcome === 'allowed') expect(JSON.parse(h.res.body)).toMatchObject({ assertionUri, fileHash: 'secret-file-hash', rootEntity: 'urn:private:entity' });
      else {
        expect(h.res.body).not.toContain('secret-file-hash');
        expect(h.res.body).not.toContain('urn:private:entity');
      }
    },
  );

  it.each(['caller', 'public', 'node'] as const)('uses canonical %s admission through both graph and KA HTTP consumers', async grantScope => {
    for (const route of [routes[0], routes[2]]) {
      const h = fixture(route, { ...decisions.allowed, grantScope });
      await route.run(h.ctx);
      expect(h.res.statusCode).toBe(grantScope === 'node' ? 403 : 200);
      expect(h.read).toHaveBeenCalledTimes(grantScope === 'node' ? 0 : 1);
      Object.assign(h.ctx, { authentication: requestAuthentication({ kind: 'anonymous' }) });
      h.res.writableEnded = false;
      await route.run(h.ctx);
      expect(h.res.statusCode).toBe(200);
      expect(h.authority).toHaveBeenLastCalledWith(CG, expect.objectContaining({ callerAgentAddress: undefined }));
    }
  });

  it('refuses the membership cache with the same response as the participant roster', async () => {
    const members = fixture(membersRoute, decisions.denied);
    const participants = fixture(routes[6], decisions.denied);
    await membersRoute.run(members.ctx);
    await routes[6].run(participants.ctx);
    expect(members.res.statusCode).toBe(403);
    expect(members.res.body).toBe(participants.res.body);
  });

  it.each([false, true])('returns the membership cache unchanged to an admitted reader (operator=%s)', async operator => {
    const h = fixture(membersRoute, decisions.allowed, operator);
    const rows = [{ context_graph_id: CG, principal_type: 'agent', principal_id: CALLER, status: 'active' }];
    const list = vi.fn(() => rows);
    Object.assign(h.ctx, { dashDb: { listContextGraphMembers: list } });
    await membersRoute.run(h.ctx);
    expect(h.res.statusCode).toBe(200);
    expect(JSON.parse(h.res.body)).toEqual({ contextGraphId: CG, members: rows });
    expect(list).toHaveBeenCalledExactlyOnceWith(CG);
    expect(h.authority).toHaveBeenCalledTimes(operator ? 0 : 1);
  });

  it('rejects an invalid membership-cache id before resolving authority', async () => {
    const route = { ...membersRoute, path: '/api/context-graph/not%20valid/members' };
    const h = fixture(route, decisions.allowed);
    await route.run(h.ctx);
    expect(h.res.statusCode).toBe(400);
    expect(JSON.parse(h.res.body)).toEqual({ error: 'Invalid context graph id' });
    expect(h.authority).not.toHaveBeenCalled();
    expect(h.read).not.toHaveBeenCalled();
  });

  it('propagates unrelated authority failures while removing the request listeners', async () => {
    const h = fixture(routes[0], decisions.allowed);
    const error = new Error('unrelated programming failure');
    h.authority.mockRejectedValue(error);
    await expect(routes[0].run(h.ctx)).rejects.toBe(error);
    expect(h.read).not.toHaveBeenCalled();
    expect(h.ctx.req.listenerCount('aborted')).toBe(0);
    expect(h.ctx.res.listenerCount('close')).toBe(0);
  });

});
