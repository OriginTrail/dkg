import { handleRequest, type HandleRequestInput } from '../src/daemon/handle-request.js';
import * as knowledge from '../src/daemon/routes/knowledge-assets.js';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import { EventEmitter } from 'node:events';
import { answerReadAccess } from '../src/daemon/routes/context-graph-read-access.js';
import { DKGAgent } from '@origintrail-official/dkg-agent';
import {createServer, type Server} from 'node:http';
import {handleContextGraphRoutes} from '../src/daemon/routes/context-graph.js';
import { createRequestActor } from '../src/daemon/routes/context.js';
import {requestAuthentication} from './_helpers/request-authentication.js';

describe('targeted Context Graph read precondition', () => {
  let server: Server;
  let origin: string;
  const graphId = '0x1111111111111111111111111111111111111111/jpb-data';
  const path = '/api/context-graph/' + encodeURIComponent(graphId) + '/read-access';
  const caller = '0x' + '22'.repeat(20);
  const decision = { source:'registered-chain', reason:'chain-participant', onChainId:22n, grantScope:'caller', outcome:'allowed' };
  const allowed = { ...decision, accessPolicy: 'private' };
  const legacy = { ...allowed, source: 'legacy-local', onChainId: undefined, legacyGateCurrent: () => true };
  const refused = { ...decision, outcome: 'denied', grantScope: 'none' };
  const agent = {
    getOwnCgMetaFacts: vi.fn(), resolveContextGraphNameHashBindingTarget: () => null,
    isContextGraphRegistrationInFlight: () => false,
    resolveCallerReadEvidence:vi.fn(), keepsContextGraphLocally:vi.fn().mockReturnValue(true),
    store: { hasGraph: vi.fn(), listGraphsByPrefix: vi.fn(), query: vi.fn() },
    contextGraphExists: vi.fn(), getExplicitAccessPolicy: vi.fn(),
    getContextGraphCurator: vi.fn(), getContextGraphOnChainId: vi.fn(),
    getContextGraphAllowedAgents: vi.fn(), listContextGraphs: vi.fn(),
  };
  beforeEach(async () => {
    vi.resetAllMocks();
    agent.store.query.mockResolvedValue({ type: 'bindings', bindings: [] });
    agent.resolveCallerReadEvidence.mockResolvedValue(allowed);
    agent.keepsContextGraphLocally.mockReturnValue(true);
    agent.getOwnCgMetaFacts.mockResolvedValue({ declared: false });
    agent.contextGraphExists.mockResolvedValue(true);
    agent.getExplicitAccessPolicy.mockResolvedValue('private');
    agent.getContextGraphCurator.mockResolvedValue('did:dkg:agent:owner');
    agent.getContextGraphOnChainId.mockResolvedValue(null);
    agent.getContextGraphAllowedAgents.mockResolvedValue(['owner']);
    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const token = req.headers.authorization?.replace(/^Bearer /, '');
      const authentication = token === 'admin' ? requestAuthentication({kind:'nodeOperator', token})
        : token === 'agent' ? requestAuthentication({kind:'agent', token, agentAddress:caller})
        : requestAuthentication({kind:'anonymous'});
      // Even non-agent callers have a valid effective node identity.
      const actor = createRequestActor(authentication, () => caller);
      await handleContextGraphRoutes({req, res, url, path:url.pathname, agent, authentication, actor,
        config:{auth:{enabled:true}}} as any);
      if (!res.writableEnded) {res.writeHead(404); res.end('{}');}
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test listener');
    origin = 'http://127.0.0.1:' + address.port;
  });
  afterEach(async () => {await new Promise<void>(resolve => server.close(() => resolve()));});
  const request = async (token?: string, target = path) => {
    const response = await fetch(origin + target, {headers:token ? {authorization:'Bearer ' + token} : {}});
    return {status:response.status, body:await response.json(), cacheControl:response.headers.get('cache-control'),
      retry:response.headers.get('retry-after'), operation:response.headers.get('x-dkg-operation-id')};
  };
  it('binds both observations to an agent, disregards a supplied identity and never lists', async () => {
    expect(await request('agent', path+'?agentAddress=0x'+'33'.repeat(20))).toMatchObject({status:200,cacheControl:'no-store',body:{
      contextGraphId:graphId,callerAgentAddress:caller,canRead:true,accessPolicy:'private',onChainId:'22'}});
    expect(agent.resolveCallerReadEvidence).toHaveBeenCalledTimes(2);
    for (const call of [1, 2]) {
      expect(agent.resolveCallerReadEvidence).toHaveBeenNthCalledWith(call, graphId, caller, expect.any(AbortSignal));
    }
    expect(agent.listContextGraphs).not.toHaveBeenCalled();
    expect(agent.getContextGraphAllowedAgents).not.toHaveBeenCalled();
    expect(agent.getExplicitAccessPolicy).not.toHaveBeenCalled();
  });
  it('rechecks a public result without inferring privacy from membership', async () => {
    agent.resolveCallerReadEvidence.mockResolvedValue({
      ...decision, reason: 'chain-public', grantScope: 'public', accessPolicy: 'public',
    });
    expect((await request('agent')).body.accessPolicy).toBe('public');
  });
  it('collapses explicit denial, revocation, missing actor and node-only grants', async () => {
    const denied=await request('admin');
    expect(denied.status).toBe(403);
    expect(await request()).toEqual(denied);
    expect(agent.resolveCallerReadEvidence).not.toHaveBeenCalled();
    agent.resolveCallerReadEvidence.mockResolvedValueOnce(allowed).mockResolvedValueOnce(refused);
    expect(await request('agent')).toEqual(denied);
    agent.resolveCallerReadEvidence.mockResolvedValue({ ...allowed, grantScope: 'node' });
    expect(await request('agent')).toEqual(denied);
  });
  it('rejects malformed target and treats mismatches and dependency failures as retryable', async () => {
    for (const segment of ['%ZZ', 'name%20with%20spaces']) {
      expect((await request('agent', `/api/context-graph/${segment}/read-access`)).status).toBe(400);
    }
    expect(agent.resolveCallerReadEvidence).not.toHaveBeenCalled();
    const unavailable = {status:503,body:{retryable:true,code:'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE'}};
    agent.resolveCallerReadEvidence.mockResolvedValueOnce(allowed).mockResolvedValueOnce({ ...allowed, onChainId: 23n });
    expect(await request('agent')).toMatchObject(unavailable);
    agent.resolveCallerReadEvidence.mockResolvedValueOnce(legacy);
    agent.getExplicitAccessPolicy.mockResolvedValue(null);
    expect(await request('agent')).toMatchObject(unavailable);
    agent.resolveCallerReadEvidence.mockResolvedValueOnce({outcome:'unavailable',source:'registered-chain',
      dependency:'chain',reason:'SECRET'});
    const outage=await request('agent');
    expect(outage).toMatchObject(unavailable);
    expect(JSON.stringify(outage)).not.toContain('SECRET');
    agent.resolveCallerReadEvidence.mockRejectedValue(new Error('SECRET'));
    const failure = await request('agent');
    for (const result of [outage, failure]) {
      expect(result).toMatchObject({ ...unavailable, retry: '3', operation: expect.stringMatching(/.+/) });
    }
    expect(failure.operation).not.toBe(outage.operation);
  });
  it('conceals absent and locally unheld registered targets like explicit denial', async () => {
    agent.keepsContextGraphLocally.mockReturnValue(false);
    agent.contextGraphExists.mockResolvedValue(false);
    agent.store.hasGraph.mockResolvedValue(false);
    agent.store.listGraphsByPrefix.mockResolvedValue([]);
    agent.resolveCallerReadEvidence.mockResolvedValueOnce({outcome:'denied', grantScope:'none',
      source:'registered-chain',reason:'agent-not-in-chain-roster'});
    const denied = await request('agent');
    expect(denied.status).toBe(403);
    agent.resolveCallerReadEvidence.mockResolvedValueOnce({outcome:'unavailable', source:'registered-chain',
      reason:'finalized-name-absence-unaccepted', dependency:'chain', confirmedRegistrationAbsence:true});
    expect(await request('agent')).toEqual(denied);
    expect(agent.contextGraphExists).not.toHaveBeenCalled();
    expect(await request('agent')).toEqual(denied);
    // A wallet/name root is also the URI of the wallet graph's subgraph.
    agent.store.hasGraph.mockResolvedValue(true);
    expect(await request('agent')).toEqual(denied);
    expect(agent.store.hasGraph).not.toHaveBeenCalled();
    agent.getOwnCgMetaFacts.mockImplementation(async key => ({ declared: key === graphId }));
    expect((await request('agent')).status).toBe(200);
    agent.getOwnCgMetaFacts.mockResolvedValue({ declared: false });
    expect((await request('agent', '/api/context-graph/simple/read-access')).status).toBe(200);
    expect(agent.store.hasGraph).toHaveBeenCalledTimes(2);
  });
  it('conceals a registered graph whose only local holding disappears between observations', async () => {
    agent.keepsContextGraphLocally.mockReturnValue(false);
    agent.getOwnCgMetaFacts.mockResolvedValue({ declared: false });
    agent.store.hasGraph.mockResolvedValueOnce(true).mockResolvedValue(false);
    agent.store.listGraphsByPrefix.mockResolvedValue([]);
    const target = '/api/context-graph/simple/read-access';
    const lost = await request('agent', target);
    expect(agent.store.hasGraph).toHaveBeenCalledTimes(2);
    expect(lost.status).toBe(403);
    agent.resolveCallerReadEvidence.mockResolvedValue(refused);
    expect(await request('agent', target)).toEqual(lost);
  });

  it('retries when the final legacy gate changed during the last policy read', async () => {
    const current = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    agent.resolveCallerReadEvidence.mockResolvedValue({ ...legacy, legacyGateCurrent: current });
    agent.getExplicitAccessPolicy.mockResolvedValue('private');
    expect(await request('agent')).toMatchObject({ status: 503, body: { retryable: true } });
    expect(current).toHaveBeenCalledTimes(2);
  });
  it('withholds the grant when the second explicit legacy policy disappears', async () => {
    agent.resolveCallerReadEvidence.mockResolvedValue(legacy);
    agent.getExplicitAccessPolicy.mockResolvedValueOnce('private').mockResolvedValueOnce(null);
    expect(await request('agent')).toMatchObject({ status: 503, body: { retryable: true } });
    expect(agent.getExplicitAccessPolicy).toHaveBeenCalledTimes(2);
  });

  it('rejects a lower second authority block and preserves an explicit second denial', async () => {
    const first = { ...allowed, authorityBlock: { number: 10, hash: 'current' } };
    agent.resolveCallerReadEvidence.mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ ...allowed, authorityBlock: { number: 9, hash: 'older' } });
    expect(await request('agent')).toMatchObject({ status: 503, body: { retryable: true } });
    agent.resolveCallerReadEvidence.mockResolvedValueOnce(first).mockResolvedValueOnce(refused);
    expect((await request('agent')).status).toBe(403);
  });
  it('conceals a conclusively missing numeric slot and retains retry for a timeout', async () => {
    const target = '/api/context-graph/999999/read-access';
    agent.resolveCallerReadEvidence.mockResolvedValueOnce(refused).mockResolvedValueOnce({
      outcome: 'unavailable', source: 'registered-chain', dependency: 'chain', reason: 'chain-access-policy-timeout',
    });
    expect((await request('agent', target)).status).toBe(403);
    expect(await request('agent', target)).toMatchObject({ status: 503, body: { retryable: true } });
  });
  it('rejects a source-only change with matching private policy and no numeric registration', async () => {
    const rfc64 = { ...legacy, source: 'rfc64-private', reason: 'private-roster' };
    agent.resolveCallerReadEvidence.mockResolvedValueOnce(rfc64).mockResolvedValueOnce(rfc64);
    expect((await request('agent')).status).toBe(200);
    agent.resolveCallerReadEvidence.mockResolvedValueOnce(rfc64).mockResolvedValueOnce(legacy);
    expect(await request('agent')).toMatchObject({ status: 503, body: { retryable: true } });
    expect(agent.getExplicitAccessPolicy).toHaveBeenCalledTimes(1);
  });
  it('withholds a grant if policy, authority source or registration evidence changes', async () => {
    for (const changed of [
      { ...allowed, accessPolicy: 'public' },
      legacy,
      decision,
    ]) {
      agent.resolveCallerReadEvidence.mockResolvedValueOnce(allowed).mockResolvedValueOnce(changed);
      expect(await request('agent')).toMatchObject({ status: 503, body: { retryable: true } });
    }
  });
  it('isolates concurrent exact targets and allows only explicit matching local policy', async () => {
    agent.resolveCallerReadEvidence.mockImplementation(async (id) => id === graphId
      ? legacy
      : refused);
    const [a,b] = await Promise.all([request('agent'),request('agent','/api/context-graph/another/read-access')]);
    expect(a.body).toMatchObject({accessPolicy:'private',onChainId:null});
    expect(b.status).toBe(403);
  });
  it('compares a degraded 1001-row discovery reply with a bounded strict read', async () => {
    const incomplete={id:graphId,callerInvolved:true};
    agent.listContextGraphs.mockResolvedValue([incomplete,...Array.from({length:1000},(_,i)=>({id:'other'+i}))]);
    for (const target of ['/api/context-graph/list',path]) {
      const times:number[]=[];
      let failures=0;
      for (let i=0;i<20;i++) {
        if (target===path && i===10) agent.resolveCallerReadEvidence.mockRejectedValueOnce(new Error('offline'));
        const start=performance.now();
        const reply=await request('agent',target);
        times.push(performance.now()-start);
        if (target === path && i === 10) {
          expect(reply).toMatchObject({ status: 503, body: { retryable: true } });
          failures++;
          continue;
        }
        expect(reply.status).toBe(200);
        if (target === path) {
          expect(reply.body).toEqual({
            contextGraphId: graphId, callerAgentAddress: caller, canRead: true, onChainId: '22',
            accessPolicy: 'private', authority: 'registered-chain', elapsedMs: expect.any(Number),
          });
        } else {
          expect(reply.body.contextGraphs).toHaveLength(1001);
          expect(reply.body.contextGraphs[0]).toEqual(incomplete);
        }
      }
      times.sort((a,b)=>a-b);
      console.log(JSON.stringify({mode:target===path?'exact':'discovery',samples:times.length,
        p50:times[9],p95:times[18],max:times[19],failures}));
      expect(failures).toBe(target===path?1:0);
    }
    expect(agent.listContextGraphs).toHaveBeenCalledTimes(20);
  });
  it.each(['request', 'response'])('stops dispatch on %s disconnect', async side => {
    const req = Object.assign(new EventEmitter(), {
      method: 'GET', url: path, headers: { host: 'localhost' }, aborted: false,
    });
    const res = Object.assign(new EventEmitter(), {
      writableEnded: false, destroyed: false, setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn(),
    });
    let started!: (signal: AbortSignal) => void;
    const lookup = new Promise<AbortSignal>(resolve => { started = resolve; });
    agent.resolveCallerReadEvidence.mockImplementationOnce((_id, _caller, signal) => {
      started(signal);
      return new Promise(() => {});
    });
    const next = vi.spyOn(knowledge, 'handleKnowledgeAssetsRoutes');
    try {
      const done = handleRequest({
        req, res, agent: { ...agent, resolveAgentAddress: () => caller },
        authentication: requestAuthentication({ kind: 'agent', token: 'agent', agentAddress: caller }),
      } as unknown as HandleRequestInput);
      const signal = await Promise.race([lookup, done.then(() => { throw new Error('No read started'); })]);
      if (side === 'request') {
        req.aborted = true;
        req.emit('aborted');
      } else {
        res.destroyed = true;
        res.emit('close');
      }
      await done;
      expect(res.writeHead).not.toHaveBeenCalled();
      expect(signal.aborted).toBe(true);
      expect(next).not.toHaveBeenCalled();
      expect(res.end).not.toHaveBeenCalled();
    } finally { next.mockRestore(); }
  });

  function directRequest() {
    const req = new EventEmitter();
    const res = Object.assign(new EventEmitter(), { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() });
    const done = answerReadAccess({
      req, res, agent, authentication: requestAuthentication({ kind: 'agent', token: 'agent', agentAddress: caller }),
    } as any, encodeURIComponent(graphId));
    return { req, res, done };
  }
  it('rejects a late second grant before the delayed timeout callback runs', async () => {
    vi.useFakeTimers();
    try {
      let signal!: AbortSignal;
      agent.resolveCallerReadEvidence.mockResolvedValueOnce(allowed)
        .mockImplementationOnce(async (_id, _caller, observed) => {
          signal = observed;
          vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 5001);
          return allowed;
        });
      const { res, done } = directRequest();
      await done;
      expect(agent.resolveCallerReadEvidence).toHaveBeenCalledTimes(2);
      expect(signal.aborted).toBe(false);
      expect(res.writeHead).toHaveBeenCalledWith(503, expect.anything());
      expect(JSON.parse(res.end.mock.calls[0][0])).toMatchObject({ retryable: true });
    } finally { vi.restoreAllMocks(); vi.useRealTimers(); }
  });

  it('shares one deadline across both reads and ignores a late second grant', async () => {
    vi.useFakeTimers();
    try {
      let finish!: (value: typeof allowed) => void;
      agent.resolveCallerReadEvidence
        .mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(allowed), 3200)))
        .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const { res, done } = directRequest();
      await vi.advanceTimersByTimeAsync(4999);
      expect(agent.resolveCallerReadEvidence).toHaveBeenCalledTimes(2);
      expect(res.end).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(res.writeHead).toHaveBeenCalledWith(503, expect.anything());
      expect(JSON.parse(res.end.mock.calls[0][0])).toMatchObject({ retryable: true });
      finish(allowed);
      await vi.advanceTimersByTimeAsync(1);
      expect(res.end).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
  it.each(['deadline', 'disconnect'])('propagates %s to local registration status', async cause => {
    vi.useFakeTimers();
    try {
      const query = vi.fn((_sparql: string, _options: { signal: AbortSignal }) => new Promise(() => {}));
      const native = Object.assign(Object.create(DKGAgent.prototype), {
        config: {}, chain: {}, hasAcceptedRfc64UnregisteredAuthorityV1: () => false,
        resolveContextGraphNameHashBindingTarget: () => null,
        contextGraphMetaProjection: { peerGateRevision: { read: () => 0 } },
        store: { query }, localContextGraphProvenance: { hasLocalCreate: () => true },
        subscribedContextGraphs: new Map(),
      });
      agent.resolveCallerReadEvidence.mockImplementation(native.resolveCallerReadEvidence.bind(native));
      const { req, res, done } = directRequest();
      await vi.advanceTimersByTimeAsync(1);
      const signal = query.mock.calls[0][1].signal;
      expect(signal.aborted).toBe(false);
      if (cause === 'deadline') await vi.advanceTimersByTimeAsync(4999);
      else req.emit('aborted');
      await done;
      expect(signal.aborted).toBe(true);
      if (cause === 'deadline') expect(res.writeHead).toHaveBeenCalledWith(503, expect.anything());
      else expect(res.end).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});
