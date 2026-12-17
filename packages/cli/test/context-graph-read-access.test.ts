import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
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
    expect(await request('agent', path+'?agentAddress=foreign')).toMatchObject({status:200,body:{
      contextGraphId:graphId,callerAgentAddress:caller,canRead:true,accessPolicy:'private',onChainId:'22'}});
    expect(agent.resolveContextGraphReadAuthority).toHaveBeenCalledTimes(2);
    expect(agent.resolveContextGraphReadAuthority).toHaveBeenCalledWith(graphId, {
      callerAgentAddress:caller, authorityReadMode:'live-current', allowSubscriptionFallback:false, signal:expect.any(AbortSignal),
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
  it('conceals an unheld target in the same way as an explicit denial', async () => {
    agent.resolveContextGraphReadAuthority.mockResolvedValue({outcome:'denied',grantScope:'none',
      source:'legacy-local',reason:'context-graph-not-held'});
    expect(await request('agent')).toEqual(await request());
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
  it('aborts even a dependency ignoring its cancellation and returns no late grant', async () => {
    agent.resolveContextGraphReadAuthority.mockReturnValue(new Promise(() => {}));
    expect(await request('agent')).toMatchObject({status:503, body:{retryable:true}});
    expect(agent.resolveContextGraphReadAuthority.mock.calls[0][1].signal.aborted).toBe(true);
  }, 10000);
});
