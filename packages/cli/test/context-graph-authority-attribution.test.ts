import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger, type CanonicalLogRecord } from '@origintrail-official/dkg-core';
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { readContextGraphSubscriptionAdmission } from '../src/daemon/context-graph-subscription-admission.js';
import { handleContextGraphRoutes } from '../src/daemon/routes/context-graph.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const GRAPH = 'private-graph-name';
const CALLER = '0x1111111111111111111111111111111111111111';
const decision = { outcome: 'unavailable', source: 'registered-chain',
  reason: 'chain-access-policy-timeout', dependency: 'chain', metadataBootstrap: 'eligible' };

async function invoke(operation: 'subscribe' | 'unsubscribe', authority: unknown, throws = false) {
  const records: CanonicalLogRecord[] = [];
  Logger.setSink(record => { records.push(record); });
  const agent = { getDefaultAgentAddress: () => CALLER,
    resolveContextGraphOnChainIdReference: async () => ({ kind: 'as-given', contextGraphId: GRAPH }),
    resolveContextGraphIdAlias: () => 'resolved-private-graph',
    resolveContextGraphSubscriptionBootstrapAuthority: vi.fn(async (_id: string, _options: object) => { if (throws) throw authority; return authority; }),
    subscribeToContextGraph: vi.fn(), unsubscribeFromContextGraph: vi.fn() };
  const path = `/api/context-graph/${operation}`;
  const server = createServer(async (req, res) => {
    try {
      await handleContextGraphRoutes({ req, res, agent, path, url: new URL(path, 'http://localhost'),
        requestAgentAddress: CALLER, authentication: requestAuthentication({ kind: 'agent', agentAddress: CALLER }),
        config: {}, catchupTracker: { jobs: new Map(), latestByContextGraph: new Map() } } as any);
    } catch (error) { res.statusCode = 500; res.end(String(error)); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('server did not bind');
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contextGraphId: GRAPH }), signal: AbortSignal.timeout(5_000),
    });
    const res = { statusCode: response.status, body: await response.text() };
    return { res, headers: Object.fromEntries(response.headers), records, agent };
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }

}

afterEach(() => { Logger.setSink(null); vi.restoreAllMocks(); });

describe('subscription authority refusal attribution (#2843)', () => {
  it.each(['subscribe', 'unsubscribe'] as const)('correlates %s refusal to exactly one bounded server-side log', async operation => {
    const { res, headers, records, agent } = await invoke(operation, decision);
    expect(res.statusCode).toBe(503);
    expect(headers['retry-after']).toBe('3');
    expect(JSON.parse(res.body)).toEqual({
      error: 'Context Graph read authority is temporarily unavailable; retry once chain and metadata access recover.',
      code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', retryable: true,
    });
    expect(headers['x-dkg-operation-id']).toMatch(/^[a-z0-9-]+$/i);
    const lines = records.filter(line => line.operationId === headers['x-dkg-operation-id']);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.message).toContain(operation === 'subscribe'
      ? 'source=registered-chain reason=chain-access-policy-timeout dependency=chain'
      : 'source=unknown reason=unknown dependency=unknown');
    expect(res.body).not.toContain(GRAPH);
    expect(lines[0]!.message).not.toContain(GRAPH);
    expect(agent.subscribeToContextGraph).not.toHaveBeenCalled();
    expect(agent.unsubscribeFromContextGraph).not.toHaveBeenCalled();
  });

  it.each(['subscribe', 'unsubscribe'] as const)('attributes thrown %s reads without exposing raw errors', async operation => {
    const { res, headers, records } = await invoke(operation, new Error('RPC https://secret@host/private-graph-name'), true);
    expect(res.statusCode).toBe(503);
    expect(headers['x-dkg-operation-id']).toBeTruthy();
    const lines = records.filter(line => line.operationId === headers['x-dkg-operation-id']);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.message).toContain('source=unknown reason=unknown dependency=unknown');
    expect(JSON.stringify(lines)).not.toContain('secret');
    expect(res.body).not.toContain('secret');
  });

  it('lets only the subscribe itself connect to the node of the graph\'s owner', async () => {
    const { agent } = await invoke('subscribe', decision);
    expect(agent.resolveContextGraphSubscriptionBootstrapAuthority.mock.calls).toEqual([
      ['resolved-private-graph', { callerAgentAddress: CALLER, allowSubscriptionFallback: false, connectToOwner: true }],
    ]);
    const other = await invoke('unsubscribe', decision);
    expect(other.agent.resolveContextGraphSubscriptionBootstrapAuthority.mock.calls).toEqual([
      ['resolved-private-graph', { callerAgentAddress: CALLER, allowSubscriptionFallback: false }],
    ]);
  });

  it('passes only the option it knows on to the read', async () => {
    const resolveContextGraphSubscriptionBootstrapAuthority = vi.fn(async () => decision);
    const agent = { getDefaultAgentAddress: () => CALLER, resolveContextGraphSubscriptionBootstrapAuthority } as unknown as DKGAgent;
    const options = { connectToOwner: true as const, allowSubscriptionFallback: true, callerAgentAddress: 'somebody-else' };
    await readContextGraphSubscriptionAdmission(agent, GRAPH, undefined, undefined, options);
    expect(resolveContextGraphSubscriptionBootstrapAuthority.mock.calls).toEqual([
      [GRAPH, { callerAgentAddress: CALLER, allowSubscriptionFallback: false, connectToOwner: true }],
    ]);
  });

  it.each([
    ['owner-is-this-node', /^The id starts with a wallet of this node, which has no public graph with that name\. Check the id, or try again soon if another node with this wallet made it\.$/],
    ['owner-node-unknown', /its owner's node isn't known yet\. Check the id and that the node is online\. Try again soon; it may take hours\.$/],
    ['owner-node-unreachable', /its owner's node could not be reached\. Make sure it is online and try again in a minute\.$/],
    ['owner-node-without-settings', /^The owner's node gave no settings .*Try again in a minute\..*check the id and ask the owner whether the graph is public\.$/],
    ['anything-else', /; retry once chain and metadata access recover\.$/],
  ])('says what came of looking for the owner\'s node: %s', async (ownerSearch, sentence) => {
    const { res, headers, agent } = await invoke('subscribe', { ...decision, reason: 'finalized-name-absence-unaccepted', ownerSearch });
    expect(res.statusCode).toBe(503);
    expect(headers['retry-after']).toBe('3');
    const { error, ...rest } = JSON.parse(res.body);
    expect(rest).toEqual({ code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', retryable: true });
    expect(error).toMatch(sentence);
    // `mcp-dkg join` cuts the line at 200 characters, and the advice stands last.
    if (ownerSearch.startsWith('owner-')) {
      expect(`POST /api/context-graph/subscribe → 503: ${error}`.length).toBeLessThanOrEqual(200);
    }
    expect(res.body).not.toContain(GRAPH);
    expect(agent.subscribeToContextGraph).not.toHaveBeenCalled();
  });
});
