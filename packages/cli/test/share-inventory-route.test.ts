import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { ApiClient } from '../src/api-client.js';
import { handleKnowledgeAssetsRoutes } from '../src/daemon/routes/knowledge-assets.js';
import type { AllowedHttpAuthentication } from '../src/auth.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { shareInventoryPath } from '../src/share-job-client-paths.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const caller = '0x2222222222222222222222222222222222222222';
const other = '0x3333333333333333333333333333333333333333';
const graph = 'private-cg';
const MiB = 1024 * 1024;
const view = {
  limits: { flatRows: 100_000, flatBytes: 64 * MiB, wireBytes: 8 * MiB, pagedFromBytes: 8 * MiB, pagedRows: 1_000_000 },
  inventories: [{
    authorAddress: caller, subGraphName: null, era: '0', ownershipTransitionDigest: null, scopeDigest: `0x${'cd'.repeat(32)}`,
    format: 'flat', headType: 'SwmAuthorInventoryHeadV1', rows: 42, rowLimit: 100_000, conversion: null,
    version: '43', headDigest: `0x${'ef'.repeat(32)}`, issuedAt: '1700000000200',
  }],
};
const allowed = { outcome: 'allowed', grantScope: 'caller', source: 'registered-chain',
  reason: 'chain-participant', metadataBootstrap: 'eligible' };

function fixture(query = `contextGraphId=${graph}`) {
  const url = new URL(`http://localhost/api/knowledge-assets/swm/share-inventory?${query}`);
  const req = Object.assign(new EventEmitter(), { method: 'GET', headers: {}, aborted: false });
  const res = Object.assign(new EventEmitter(), { statusCode: 0, body: '', writableEnded: false, destroyed: false,
    writeHead(status: number) { this.statusCode = status; }, setHeader: vi.fn(),
    end(body = '') { this.body = body; this.writableEnded = true; },
  });
  const readShareInventory = vi.fn(async (): Promise<typeof view | null> => view);
  const authority = vi.fn(async () => allowed);
  const ctx = { req, res, url, path: url.pathname, requestAgentAddress: caller,
    authentication: requestAuthentication({ kind: 'agent', agentAddress: caller }),
    agent: { resolveContextGraphReadAuthority: authority, assertion: { readShareInventory } },
  } as unknown as RequestContext;
  return { ctx, res, readShareInventory, authority };
}

/** An agent-key signature, from an address configured as the node operator or not. */
function signed(agentAddress: string, nodeOperator = false): AllowedHttpAuthentication {
  return { allowed: true, mode: 'authenticated', credential: 'agent-key', acceptedToken: undefined, presentedToken: undefined,
    principal: { kind: 'agent', agentAddress, nodeOperator } };
}

afterEach(() => vi.unstubAllGlobals());

describe('share inventory size HTTP and SDK', () => {
  it('answers an agent with its own inventories, before generic asset names', async () => {
    const h = fixture();
    await handleKnowledgeAssetsRoutes(h.ctx);
    expect(h.res.statusCode).toBe(200);
    expect(JSON.parse(h.res.body)).toEqual({ schemaVersion: 1, contextGraphId: graph, ...view });
    expect(h.readShareInventory).toHaveBeenCalledExactlyOnceWith({ contextGraphId: graph, authorAddress: caller });
    expect(h.authority).toHaveBeenCalledWith(graph, expect.objectContaining({ callerAgentAddress: caller }));
  });

  it('accepts the agent\'s own address in any letter case', async () => {
    const h = fixture(`contextGraphId=${graph}&authorAddress=${caller.toUpperCase().replace('0X', '0x')}&subGraphName=lane-a`);
    await handleKnowledgeAssetsRoutes(h.ctx);
    expect(h.res.statusCode).toBe(200);
    expect(h.readShareInventory).toHaveBeenCalledWith({ contextGraphId: graph, authorAddress: caller, subGraphName: 'lane-a' });
  });

  it.each(['disabled', 'public'] as const)('rejects anonymous %s access even with a claimed agent address', async mode => {
    const h = fixture();
    h.ctx.authentication = requestAuthentication({ kind: 'anonymous', mode });
    await handleKnowledgeAssetsRoutes(h.ctx);
    expect(h.res.statusCode).toBe(403);
    expect(h.authority).not.toHaveBeenCalled();
    expect(h.readShareInventory).not.toHaveBeenCalled();
  });

  it('rejects an agent asking for another author before any read', async () => {
    const h = fixture(`contextGraphId=${graph}&authorAddress=${other}`);
    await handleKnowledgeAssetsRoutes(h.ctx);
    expect(h.res.statusCode).toBe(403);
    expect(h.authority).not.toHaveBeenCalled();
    expect(h.readShareInventory).not.toHaveBeenCalled();
  });

  it('lets the operator read every author, or one, without a chain lookup', async () => {
    const all = fixture();
    all.ctx.authentication = requestAuthentication({ kind: 'nodeOperator' });
    await handleKnowledgeAssetsRoutes(all.ctx);
    expect(all.res.statusCode).toBe(200);
    expect(all.readShareInventory).toHaveBeenCalledExactlyOnceWith({ contextGraphId: graph });
    expect(all.authority).not.toHaveBeenCalled();

    const one = fixture(`contextGraphId=${graph}&authorAddress=${other.toUpperCase().replace('0X', '0x')}`);
    one.ctx.authentication = requestAuthentication({ kind: 'nodeOperator' });
    await handleKnowledgeAssetsRoutes(one.ctx);
    expect(one.res.statusCode).toBe(200);
    expect(one.readShareInventory).toHaveBeenCalledExactlyOnceWith({ contextGraphId: graph, authorAddress: other });
  });

  it('treats an agent key configured as the node operator as the operator', async () => {
    const one = fixture(`contextGraphId=${graph}&authorAddress=${other}`);
    one.ctx.authentication = signed(caller, true);
    await handleKnowledgeAssetsRoutes(one.ctx);
    expect(one.res.statusCode).toBe(200);
    expect(one.readShareInventory).toHaveBeenCalledExactlyOnceWith({ contextGraphId: graph, authorAddress: other });
    expect(one.authority).not.toHaveBeenCalled();

    const all = fixture();
    all.ctx.authentication = signed(caller, true);
    await handleKnowledgeAssetsRoutes(all.ctx);
    expect(all.res.statusCode).toBe(200);
    expect(all.readShareInventory).toHaveBeenCalledExactlyOnceWith({ contextGraphId: graph });
    expect(all.authority).not.toHaveBeenCalled();
  });

  it('keeps an agent key without the operator role to its own inventories', async () => {
    const own = fixture();
    own.ctx.authentication = signed(caller);
    await handleKnowledgeAssetsRoutes(own.ctx);
    expect(own.res.statusCode).toBe(200);
    expect(own.readShareInventory).toHaveBeenCalledExactlyOnceWith({ contextGraphId: graph, authorAddress: caller });
    expect(own.authority).toHaveBeenCalledWith(graph, expect.objectContaining({ callerAgentAddress: caller }));

    const another = fixture(`contextGraphId=${graph}&authorAddress=${other}`);
    another.ctx.authentication = signed(caller);
    await handleKnowledgeAssetsRoutes(another.ctx);
    expect(another.res.statusCode).toBe(403);
    expect(another.authority).not.toHaveBeenCalled();
    expect(another.readShareInventory).not.toHaveBeenCalled();
  });

  it.each(['denied', 'unavailable'] as const)('reads nothing when context authority is %s', async outcome => {
    const h = fixture();
    h.authority.mockResolvedValue({ ...allowed, outcome, grantScope: 'none' });
    await handleKnowledgeAssetsRoutes(h.ctx);
    expect(h.res.statusCode).toBe(outcome === 'denied' ? 403 : 503);
    expect(h.readShareInventory).not.toHaveBeenCalled();
    expect(h.res.body).not.toContain(graph);
  });

  it.each([
    ['a missing graph', ''],
    ['an unknown parameter', `contextGraphId=${graph}&limit=5`],
    ['a duplicate parameter', `contextGraphId=${graph}&contextGraphId=other-cg`],
    ['a malformed author', `contextGraphId=${graph}&authorAddress=0x1234`],
    ['an empty sub-graph', `contextGraphId=${graph}&subGraphName=`],
  ])('rejects %s with 400 before any read', async (_, query) => {
    const h = fixture(query);
    await handleKnowledgeAssetsRoutes(h.ctx);
    expect(h.res.statusCode).toBe(400);
    expect(h.authority).not.toHaveBeenCalled();
    expect(h.readShareInventory).not.toHaveBeenCalled();
  });

  it('answers 503 while the inventory store is not open', async () => {
    const h = fixture();
    h.readShareInventory.mockResolvedValue(null);
    await handleKnowledgeAssetsRoutes(h.ctx);
    expect(h.res.statusCode).toBe(503);
    expect(JSON.parse(h.res.body)).toEqual({ error: expect.stringContaining('retry') });
  });

  it('round-trips the SDK filter through the real collection route', async () => {
    const h = fixture();
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      h.ctx.url = new URL(String(url));
      h.ctx.path = h.ctx.url.pathname;
      await handleKnowledgeAssetsRoutes(h.ctx);
      return new Response(h.res.body, { status: h.res.statusCode });
    }));
    const filter = { contextGraphId: graph, authorAddress: caller, subGraphName: 'lane-a' };
    expect(shareInventoryPath(filter))
      .toBe(`/api/knowledge-assets/swm/share-inventory?contextGraphId=${graph}&authorAddress=${caller}&subGraphName=lane-a`);
    expect(await new ApiClient(8899, 'token').knowledgeAssetShareInventory(filter))
      .toEqual({ schemaVersion: 1, contextGraphId: graph, ...view });
    expect(h.readShareInventory).toHaveBeenCalledWith(filter);
  });
});
