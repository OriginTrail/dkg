import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import { EventEmitter } from 'node:events';
import { answerReadAccess } from '../src/daemon/routes/context-graph-read-access.js';
import { ContextGraphRegistryMethods } from '@origintrail-official/dkg-agent/dist/dkg-agent-cg-registry.js';
import {createServer, type Server} from 'node:http';
import {handleContextGraphRoutes} from '../src/daemon/routes/context-graph.js';
import {requestAuthentication} from './_helpers/request-authentication.js';

describe('targeted Context Graph read precondition', () => {
  let server: Server;
  let origin: string;
  const graphId = '0x1111111111111111111111111111111111111111/jpb-data';
  const path = '/api/context-graph/' + encodeURIComponent(graphId) + '/read-access';
  const caller = '0x' + '22'.repeat(20);
  const allowed = { source:'registered-chain', reason:'chain-participant', onChainId:22n, grantScope:'caller', outcome:'allowed' };
  const agent = {
    resolveContextGraphReadAuthority:vi.fn(), keepsContextGraphLocally:vi.fn().mockReturnValue(true),
    store: { hasGraph: vi.fn(), listGraphsByPrefix: vi.fn() },
    contextGraphExists: vi.fn(), getExplicitAccessPolicy: vi.fn(),
    getContextGraphCurator: vi.fn(), getContextGraphOnChainId: vi.fn(),
    getContextGraphAllowedAgents: vi.fn(), listContextGraphs: vi.fn(),
  };
  beforeEach(async () => {
    vi.resetAllMocks();
    agent.resolveContextGraphReadAuthority.mockResolvedValue(allowed);
    agent.keepsContextGraphLocally.mockReturnValue(true);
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
      await handleContextGraphRoutes({req, res, url, path:url.pathname, agent, authentication,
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
    return {status:response.status, body:await response.json()};
  };
  it('binds both observations to an agent, disregards a supplied identity and never lists', async () => {
    expect(await request('agent', path+'?agentAddress=0x'+'33'.repeat(20))).toMatchObject({status:200,body:{
      contextGraphId:graphId,callerAgentAddress:caller,canRead:true,accessPolicy:'private',onChainId:'22'}});
    expect(agent.resolveContextGraphReadAuthority).toHaveBeenCalledTimes(2);
    for (const call of [1, 2]) expect(agent.resolveContextGraphReadAuthority).toHaveBeenNthCalledWith(call, graphId, {
      callerAgentAddress:caller, authorityReadMode:'live-current', freshness:'live', allowSubscriptionFallback:false, signal:expect.any(AbortSignal),
    });
    expect(agent.listContextGraphs).not.toHaveBeenCalled();
    expect(agent.getContextGraphAllowedAgents).not.toHaveBeenCalled();
    expect(agent.getExplicitAccessPolicy).not.toHaveBeenCalled();
  });
  it('rechecks a public result without inferring privacy from membership', async () => {
    agent.resolveContextGraphReadAuthority.mockResolvedValue({...allowed,reason:'chain-public',grantScope:'public'});
    expect((await request('agent')).body.accessPolicy).toBe('public');
  });
  it('collapses explicit denial, revocation, missing actor and node-only grants', async () => {
    const denied=await request('admin');
    expect(denied.status).toBe(403);
    expect(await request()).toEqual(denied);
    expect(agent.resolveContextGraphReadAuthority).not.toHaveBeenCalled();
    agent.resolveContextGraphReadAuthority.mockResolvedValueOnce(allowed).mockResolvedValueOnce({...allowed,outcome:'denied',grantScope:'none'});
    expect(await request('agent')).toEqual(denied);
    agent.resolveContextGraphReadAuthority.mockResolvedValue({...allowed,grantScope:'node'});
    expect(await request('agent')).toEqual(denied);
  });
  it('rejects malformed target and treats mismatches and dependency failures as retryable', async () => {
    expect((await request('agent','/api/context-graph/%ZZ/read-access')).status).toBe(400);
    const unavailable = {status:503,body:{retryable:true,code:'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE'}};
    agent.resolveContextGraphReadAuthority.mockResolvedValueOnce(allowed).mockResolvedValueOnce({...allowed,onChainId:23n});
    expect(await request('agent')).toMatchObject(unavailable);
    agent.resolveContextGraphReadAuthority.mockResolvedValueOnce({...allowed,source:'legacy-local'});
    agent.getExplicitAccessPolicy.mockResolvedValue(null);
    expect(await request('agent')).toMatchObject(unavailable);
    agent.resolveContextGraphReadAuthority.mockResolvedValueOnce({outcome:'unavailable',source:'registered-chain',
      dependency:'chain',reason:'SECRET'});
    const outage=await request('agent');
    expect(outage).toMatchObject(unavailable);
    expect(JSON.stringify(outage)).not.toContain('SECRET');
    agent.resolveContextGraphReadAuthority.mockRejectedValue(new Error('SECRET'));
    expect(await request('agent')).toEqual(outage);
  });
  it('conceals absent and locally unheld registered targets like explicit denial', async () => {
    agent.keepsContextGraphLocally.mockReturnValue(false);
    agent.contextGraphExists.mockResolvedValue(false);
    agent.store.hasGraph.mockResolvedValue(false);
    agent.store.listGraphsByPrefix.mockResolvedValue([]);
    agent.resolveContextGraphReadAuthority.mockResolvedValueOnce({outcome:'denied', grantScope:'none',
      source:'registered-chain',reason:'agent-not-in-chain-roster'});
    const denied = await request('agent');
    expect(denied.status).toBe(403);
    agent.resolveContextGraphReadAuthority.mockResolvedValueOnce({outcome:'unavailable', source:'registered-chain',
      reason:'finalized-name-absence-unaccepted', dependency:'chain'});
    expect(await request('agent')).toEqual(denied);
    expect(agent.contextGraphExists).toHaveBeenCalledTimes(1);
    expect(await request('agent')).toEqual(denied);
    expect(agent.store.hasGraph).toHaveBeenCalledTimes(1);
    agent.store.hasGraph.mockResolvedValue(true);
    expect((await request('agent')).status).toBe(200);
  });
  it('refuses a revoked member even when the bounded roster would grant', async () => {
    agent.resolveContextGraphReadAuthority.mockImplementation(async (_, options) =>
      options.freshness === 'live' ? { ...allowed, outcome: 'denied', grantScope: 'none' } : allowed);
    expect((await request('agent')).status).toBe(403);
  });
  it('withholds a grant if policy, authority source or registration evidence changes', async () => {
    for (const changed of [
      { ...allowed, grantScope: 'public', reason: 'chain-public' },
      { ...allowed, source: 'legacy-local', onChainId: undefined },
      { ...allowed, onChainId: undefined },
    ]) {
      agent.resolveContextGraphReadAuthority.mockResolvedValueOnce(allowed).mockResolvedValueOnce(changed);
      expect(await request('agent')).toMatchObject({ status: 503, body: { retryable: true } });
    }
  });
  it('isolates concurrent exact targets and allows only explicit matching local policy', async () => {
    agent.resolveContextGraphReadAuthority.mockImplementation(async (id) => id === graphId
      ? {...allowed,source:'legacy-local',onChainId:undefined}
      : {...allowed,outcome:'denied',grantScope:'none'});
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
        if (target===path && i===10) agent.resolveContextGraphReadAuthority.mockRejectedValueOnce(new Error('offline'));
        const start=performance.now();
        const reply=await request('agent',target);
        times.push(performance.now()-start);
        if (target===path) {
          if (reply.status===503) failures++;
          else expect(reply.body.accessPolicy).toBe('private');
        } else expect(reply.body.contextGraphs[0]).toEqual(incomplete);
      }
      times.sort((a,b)=>a-b);
      console.log(JSON.stringify({mode:target===path?'exact':'discovery',samples:times.length,
        p50:times[9],p95:times[18],max:times[19],failures}));
      expect(failures).toBe(target===path?1:0);
    }
    expect(agent.listContextGraphs).toHaveBeenCalledTimes(20);
  });
  function directRequest() {
    const req = new EventEmitter();
    const res = Object.assign(new EventEmitter(), { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() });
    const done = answerReadAccess({
      req, res, agent, authentication: requestAuthentication({ kind: 'agent', token: 'agent', agentAddress: caller }),
    } as any, encodeURIComponent(graphId));
    return { req, res, done };
  }
  it('shares one deadline across both reads and ignores a late second grant', async () => {
    vi.useFakeTimers();
    try {
      let finish!: (value: typeof allowed) => void;
      agent.resolveContextGraphReadAuthority
        .mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(allowed), 3200)))
        .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const { res, done } = directRequest();
      await vi.advanceTimersByTimeAsync(4999);
      expect(agent.resolveContextGraphReadAuthority).toHaveBeenCalledTimes(2);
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
      const registry = Object.assign(Object.create(ContextGraphRegistryMethods.prototype), {
        store: { query }, localContextGraphProvenance: { hasLocalCreate: () => true },
        subscribedContextGraphs: new Map(),
      });
      agent.resolveContextGraphReadAuthority.mockImplementation(async (id, options) => {
        await registry.isLocalFirstUnregisteredContextGraph(id, options.signal);
        return allowed;
      });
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
