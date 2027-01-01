import { WalletMembershipConflictError } from '@origintrail-official/dkg-agent';
// SPDX-License-Identifier: Apache-2.0
//
// The rows of the route table that let an agent in: for each, what keeps one
// agent from what is another's. That is a case below, a case in another test
// file, or the reason why the route has nothing of another agent to give.

import { existsSync, readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { AllowedHttpAuthentication } from '../src/auth.js';
import { dispatchDaemonRequest } from '../src/daemon/dispatch-daemon-request.js';
import type { HandleRequestInput } from '../src/daemon/handle-request.js';
import { ROUTE_ACCESS, admitRoute, routeAccessRow } from '../src/daemon/route-access.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const OWNER = `0x${'ab'.repeat(20)}`;
const OTHER = `0x${'cd'.repeat(20)}`;
const MEMBER = `0x${'ef'.repeat(20)}`;
const GRAPH = `${OWNER}/graph-of-the-owner`;
const G = encodeURIComponent(GRAPH);
const as = (agentAddress: string) => requestAuthentication({ kind: 'agent', agentAddress });

async function call(authentication: AllowedHttpAuthentication, method: string, target: string, parts: object, body?: object) {
  const answer = { status: 0, text: '' };
  const res = {
    writableEnded: false, headersSent: false, destroyed: false,
    writeHead(status: number) { answer.status = status; res.headersSent = true; return res; },
    setHeader() { return res; }, once() { return res; }, on() { return res; }, off() { return res; }, removeListener() { return res; },
    end(text?: string) { answer.text = text ?? ''; res.writableEnded = true; return res; },
  };
  const url = new URL(`http://127.0.0.1${target}`);
  if (!admitRoute(authentication, method, url.pathname, res as never)) return answer;
  await dispatchDaemonRequest({
    req: Object.assign(Readable.from([]), {
      method, url: target, headers: { host: '127.0.0.1' }, socket: {}, __dkgPrebufferedBody: Buffer.from(JSON.stringify(body ?? {})),
    }),
    res, authentication, publisherState: {}, routePlugins: [], config: {}, memoryManager: { forAgent: () => undefined },
    ...parts,
  } as unknown as HandleRequestInput, { url, staticDir: '/nonexistent' });
  return answer;
}

/** An agent that knows the graph, and does what its owner alone may do for the owner alone. */
function ownersAgent() {
  const asked: string[] = [];
  const ownerOnly = (name: string) => async (...args: unknown[]) => {
    asked.push(name);
    const caller = args.map((arg) => (typeof arg === 'object' && arg ? (arg as { callerAgentAddress?: string }).callerAgentAddress : arg)).filter((arg) => arg === OWNER || arg === OTHER).at(-1);
    if (caller !== OWNER) throw new Error('Only the context graph curator may do this');
    return name.startsWith('list') ? [] : { mode: 'manual', policyUri: 'urn:policy' };
  };
  const agent: Record<string, unknown> = {
    resolveAgentAddress: () => undefined, getDefaultAgentAddress: () => undefined, resolveAgentByToken: () => undefined, listLocalAgents: () => [],
    listContextGraphs: async () => [{ id: GRAPH, uri: `did:dkg:context-graph:${GRAPH}`, name: 'graph', subscribed: true, synced: true }],
    contextGraphExists: async () => true, getStoredContextGraphRegistrationOptions: async () => ({}), getContextGraphOnChainId: async () => null,
    getSubscribedContextGraphs: () => new Map([[GRAPH, { subscribed: true, synced: true, metaSynced: true }]]),
  };
  for (const name of ['registerContextGraph', 'inviteToContextGraph', 'renameContextGraph', 'inviteAgentToContextGraph', 'removeAgentFromContextGraph',
    'getContextGraphJoinPolicy', 'setContextGraphJoinPolicy', 'listPendingJoinRequests', 'approveJoinRequest', 'redeliverJoinApproval', 'rejectJoinRequest',
    'assertContextGraphOwner', 'approveCclPolicy', 'revokeCclPolicy']) agent[name] = ownerOnly(name);
  return { agent, asked };
}

/** Route, body, and what of the agent answers for the caller. */
const OWNER_ACTIONS: ReadonlyArray<readonly [route: string, target: string, act: string, body?: object]> = [
  ['POST /api/context-graph/register', '/api/context-graph/register', 'registerContextGraph', { id: GRAPH }],
  ['POST /api/context-graph/invite', '/api/context-graph/invite', 'inviteToContextGraph', { contextGraphId: GRAPH, peerId: '12D3KooWpeer' }],
  ['POST /api/context-graph/rename', '/api/context-graph/rename', 'renameContextGraph', { contextGraphId: GRAPH, name: 'new' }],
  ['POST /api/context-graph/:id/add-participant', `/api/context-graph/${G}/add-participant`, 'inviteAgentToContextGraph', { agentAddress: MEMBER }],
  ['POST /api/context-graph/:id/remove-participant', `/api/context-graph/${G}/remove-participant`, 'removeAgentFromContextGraph', { agentAddress: MEMBER }],
  ['GET /api/context-graph/:id/join-policy', `/api/context-graph/${G}/join-policy`, 'getContextGraphJoinPolicy'],
  ['PUT /api/context-graph/:id/join-policy', `/api/context-graph/${G}/join-policy`, 'setContextGraphJoinPolicy', { mode: 'manual' }],
  ['GET /api/context-graph/:id/join-requests', `/api/context-graph/${G}/join-requests`, 'listPendingJoinRequests'],
  ['POST /api/context-graph/:id/approve-join', `/api/context-graph/${G}/approve-join`, 'approveJoinRequest', { agentAddress: MEMBER }],
  ['POST /api/context-graph/:id/redeliver-approval', `/api/context-graph/${G}/redeliver-approval`, 'redeliverJoinApproval', { agentAddress: MEMBER }],
  ['POST /api/context-graph/:id/reject-join', `/api/context-graph/${G}/reject-join`, 'rejectJoinRequest', { agentAddress: MEMBER }],
  ['POST /api/context-graph/:id/manifest/publish', `/api/context-graph/${G}/manifest/publish`, 'assertContextGraphOwner', {}],
  ['POST /api/ccl/policy/approve', '/api/ccl/policy/approve', 'approveCclPolicy', { contextGraphId: GRAPH, policyUri: 'urn:policy' }],
  ['POST /api/ccl/policy/revoke', '/api/ccl/policy/revoke', 'revokeCclPolicy', { contextGraphId: GRAPH, policyUri: 'urn:policy' }],
];

describe('what the owner of a graph decides', () => {
  it('returns an actionable conflict for a wallet-only graph', async () => {
    const { agent } = ownersAgent();
    const code = 'CONTEXT_GRAPH_WALLET_MEMBERSHIP';
    agent.inviteToContextGraph = async () => { throw new WalletMembershipConflictError(GRAPH); };
    const result = await call(as(OWNER), 'POST', '/api/context-graph/invite', { agent }, { contextGraphId: GRAPH, peerId: '12D3KooWpeer' });
    expect(result.status).toBe(409);
    expect(JSON.parse(result.text)).toMatchObject({ code, error: expect.stringContaining('dkg context-graph add-agent') });
  });

  it.each(OWNER_ACTIONS)('%s is refused to another agent and done for the owner', async (_route, target, act, body) => {
    const method = _route.slice(0, _route.indexOf(' '));
    const { agent, asked } = ownersAgent();
    const refused = await call(as(OTHER), method, target, { agent }, body).catch((error: Error) => ({ status: 500, text: error.message }));
    expect(asked).toEqual([act]);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.text).toContain('Only the context graph curator');
    const { text } = await call(as(OWNER), method, target, { agent }, body).catch((error: Error) => ({ text: error.message }));
    expect(asked.slice(0, 2)).toEqual([act, act]);
    expect(text).not.toContain('Only the context graph curator');
  });
});

describe('what an agent gets of its own', () => {
  it.each([
    ['GET', '/api/memory/sessions'], ['GET', '/api/memory/sessions/s-1'], ['GET', '/api/memory/sessions/s-1/graph-delta?turnId=t-1'], ['GET', '/api/memory/stats'],
  ])('%s %s reads the chat memory of the calling agent', async (method, target) => {
    const chosen: string[] = [];
    const memoryOf = (whose: string): object => new Proxy({}, {
      get: (_target, name) => (name === 'forAgent' ? (address: string) => memoryOf(address) : async () => { chosen.push(whose); return { messages: [] }; }),
    });
    const memoryManager = memoryOf('the node');
    const parts = { agent: ownersAgent().agent, memoryManager };
    await call(as(OTHER), method, target, parts);
    expect(chosen.length).toBeGreaterThan(0);
    expect(new Set(chosen)).toEqual(new Set([OTHER]));
    chosen.length = 0;
    await call(requestAuthentication({ kind: 'nodeOperator' }), method, target, parts);
    expect(new Set(chosen)).toEqual(new Set(['the node']));
  });

  it.each([
    ['wm/write', { quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"o"', graph: '' }] }],
    ['wm/discard', {}], ['wm/finalize', {}],
  ])('POST /api/knowledge-assets/:name/%s changes the draft of the calling agent', async (verb, body) => {
    const lanes: unknown[] = [];
    const assertion = new Proxy({}, { get: () => async (...args: unknown[]) => { lanes.push((args.at(-1) as { agentAddress?: string }).agentAddress); return null; } });
    // The body names another agent; the draft is that of the caller all the same.
    await call(as(OTHER), 'POST', `/api/knowledge-assets/draft/${verb}`, { agent: { ...ownersAgent().agent, assertion } }, { contextGraphId: GRAPH, agentAddress: OWNER, ...body });
    expect(lanes.length).toBeGreaterThan(0);
    expect(new Set(lanes)).toEqual(new Set([OTHER]));
  });

  it('GET /api/context-graph/list and pending-redeliveries ask for the calling agent', async () => {
    const callers: unknown[] = [];
    const agent = {
      ...ownersAgent().agent,
      listContextGraphs: async (options: { callerAgentAddress: string }) => { callers.push(options.callerAgentAddress); return []; },
      listPendingJoinApprovalRetries: async (caller: string) => { callers.push(caller); return []; },
    };
    expect((await call(as(OTHER), 'GET', '/api/context-graph/list', { agent })).status).toBe(200);
    expect((await call(as(OTHER), 'GET', '/api/context-graphs/pending-redeliveries', { agent })).status).toBe(200);
    expect(callers).toEqual([OTHER, OTHER]);
  });
});

/** A case in another test file, by its title, or the reason why the row needs none. */
type Kept = { readonly file: string; readonly title: string } | { readonly why: string };
const kept: Array<readonly [Kept, readonly string[]]> = [];
const elsewhere = (file: string, title: string, ...routes: string[]) => { kept.push([{ file, title }, routes]); };
const notNeeded = (why: string, ...routes: string[]) => { kept.push([{ why }, routes]); };

elsewhere('context-graph-route-read-authority.test.ts', "it.each(routes)('$name refuses the caller before content lookup'",
  'GET /api/ccl/results', 'POST /api/ccl/eval', 'GET /api/ccl/policy/list', 'GET /api/ccl/policy/resolve', 'GET /api/epcis/events', 'POST /api/genui/render',
  'GET /api/sub-graph/list', 'GET /api/context-graph/:id/participants', 'GET /api/context-graph/:id/members',
  'GET /api/knowledge-assets/:name', 'GET /api/knowledge-assets/:name/wm', 'GET /api/knowledge-assets/:name/swm', 'GET /api/knowledge-assets/:name/vm',
  'GET /api/knowledge-assets/:name/wm/quads', 'GET /api/knowledge-assets/swm/share-jobs', 'GET /api/knowledge-assets/swm/share-jobs/:jobId',
  'GET /api/publisher/jobs', 'GET /api/publisher/jobs/*', 'GET /api/publisher/job', 'GET /api/publisher/job-payload', 'GET /api/publisher/job-by-intent', 'GET /api/publisher/journal');
elsewhere('context-graph-authority-route.test.ts', 'rejects foreign agent and anonymous callers before disclosing existence', 'GET /api/context-graph/:id/authority');
elsewhere('context-graph-name-hash-catchup-status.test.ts', 'shows a job that continued under the cleartext id to the operator and an admitted agent only', 'GET /api/sync/catchup-status');
elsewhere('share-inventory-route.test.ts', 'reads nothing when context authority is %s', 'GET /api/knowledge-assets/swm/share-inventory');
elsewhere('share-reconciliation-route.test.ts', 'does not read private evidence when context authority is %s', 'GET /api/knowledge-assets/swm/share-jobs/reconcile');
elsewhere('share-job-owner-routes.test.ts', 'share job changes by caller',
  'DELETE /api/knowledge-assets/swm/share-jobs/:jobId', 'POST /api/knowledge-assets/swm/share-jobs/:jobId/recover', 'POST /api/knowledge-assets/swm/share-jobs/:jobId/clear');
elsewhere('route-answers-by-caller.test.ts', 'keeps the job %s', 'POST /api/publisher/clear-job');
elsewhere('import-artifact-routes.test.ts', 'rejects cross-agent import artifact metadata and Markdown reads',
  'POST /api/knowledge-assets/import-artifact/resolve', 'POST /api/knowledge-assets/import-artifact/read', 'POST /api/knowledge-assets/import-artifact/read-markdown');
elsewhere('import-artifact-routes.test.ts', 'rejects semantic enrichment of imported assertions owned by another agent', 'POST /api/knowledge-assets/semantic-enrichment/write');
elsewhere('knowledge-assets-local-curator-read.test.ts', 'refuses compact-name extraction for %s before reading the actor record', 'GET /api/knowledge-assets/:name/wm/extraction-status');
elsewhere('knowledge-assets-route.test.ts', 'atomic create without an explicit author seals as the agent-scoped token', 'POST /api/knowledge-assets');
elsewhere('import-file-integration.part-03.test.ts', 'uses the request agent address for skipped import lifecycle and metadata', 'POST /api/knowledge-assets/:name/wm/import-file');
elsewhere('knowledge-asset-pull-recovery.test.ts', 'retains %s recovery evidence and the authenticated actor lane', 'POST /api/knowledge-assets/:name/wm/pull-from');
elsewhere('knowledge-assets-author-errors.test.ts', '%s rejects another author lane for an agent-scoped caller', 'POST /api/knowledge-assets/:name/swm/share', 'POST /api/knowledge-assets/:name/swm/share-async');
elsewhere('knowledge-assets-publish-errors-2.test.ts', 'vm/publish-async binds the queued intent to the bearer-token agent namespace', 'POST /api/knowledge-assets/:name/vm/publish-async');
elsewhere('knowledge-assets-publish-authority-route.test.ts', 'answers 400 and publishes nothing when somebody else has registered the name', 'POST /api/knowledge-assets/:name/vm/publish');
elsewhere('confirmed-catalog-obligation-http.test.ts', 'lets the curator recover a member publication while refusing foreign callers', 'POST /api/knowledge-assets/:name/vm/observe-confirmed');
elsewhere('daemon-ka-transport.test.ts', 'rejects a mismatched explicit rejectedBy before writing lifecycle state', 'POST /api/knowledge-assets/batch-rejections/report');
elsewhere('agent-encryption-key-routes.test.ts', 'rejects with 403 when a different agent\\\'s token tries to rotate (cross-agent)', 'POST /api/agent/:address/rotate-encryption-key');
elsewhere('agent-encryption-key-routes.test.ts', 'rejects 403 cross-agent revoke', 'POST /api/agent/:address/revoke-encryption-key');
elsewhere('agent-encryption-key-routes.test.ts', 'rejects a cross-agent token with 403', 'GET /api/agent/:address/encryption-keys');
elsewhere('encryption-enrollment-routes.test.ts', 'requires recipient identity even for an operator; bearer authority alone cannot consent', 'POST /api/agent/encryption-enrollments/activate');
elsewhere('notifications-route.test.ts', "agent B does NOT see the curator's moderation row (caller scoping)", 'GET /api/notifications');
elsewhere('notifications-route-pca.test.ts', 'does not let same-CG membership mark another publisher’s PCA discount row read', 'POST /api/notifications/read');
elsewhere('memory-turn-route.test.ts', 'writes layer %s only to the authenticated WM lane', 'POST /api/memory/turn');
elsewhere('memory-search-read-authority.test.ts', 'denies an agent-scoped caller that has no read authority for the named CG', 'POST /api/memory/search');
elsewhere('openclaw-persist-turn.e2e.test.ts', 'keeps authenticated $name writes, history and deltas in one namespace',
  'POST /api/openclaw-channel/persist-turn', 'POST /api/hermes-channel/persist-turn', 'POST /api/prime-agent-channel/persist-turn');
elsewhere('bounded-query.test.ts', 'keeps dashboard WM reads scoped to caller %s, including identity aliases', 'POST /api/query', 'POST /api/query/bounded');
elsewhere('entity-search.test.ts', 'uses the authenticated agent for search revalidation and readiness authorization', 'POST /api/entities/search', 'POST /api/entities/readiness');
elsewhere('query-catalog-profile-route.test.ts', 'denies an agent-scoped private catalog read before querying any graph', 'POST /api/profile/query-catalog/read');
elsewhere('context-graph-write-path-validation.test.ts', 'does NOT use the existence fallback for an explicit (scoped) caller', 'POST /api/profile/query-catalog/write', 'POST /api/sub-graph/create');
elsewhere('semantic-runtime-configuration-api.test.ts', 'checks the current graph owner and prevents a stale update from undoing revocation',
  'GET /api/programs/bindings', 'POST /api/programs/bindings', 'PUT /api/programs/bindings', 'DELETE /api/programs/bindings');
elsewhere('semantic-runtime-configuration-api.test.ts', "cannot turn graph ownership into access to another custodial agent\\'s private WM", 'GET /api/programs/source');
elsewhere('semantic-runtime-program-bindings.test.ts', 'denies %s before reading data', 'POST /api/programs/execute');
elsewhere('agent-chat-update-route.test.ts', 'rejects an agent token with another agent update attestation before update', 'POST /api/update');
elsewhere('wallet-addresses-view.test.ts', 'describe(', 'GET /api/wallet', 'GET /api/wallets', 'GET /api/wallets/balances');
elsewhere('marketplace-route-status.test.ts', "answers an agent's token the same without the buyer wallet's address", 'GET /api/marketplace/status');
elsewhere('marketplace-routes.test.ts', "An agent's token reads the amounts and the contracts, and no wallet of the node.",
  'GET /api/marketplace/funding', 'GET /api/marketplace/accounts', 'GET /api/marketplace/accounts/contracts');
elsewhere('marketplace-routes.test.ts', 'show Operate to any reader, and land or set the next price for the node admin only', 'GET /api/marketplace/seller');
elsewhere('marketplace-seller-reads.test.ts', 'answers while buying and selling are off, to any valid token', 'GET /api/marketplace/seller/readiness');
elsewhere('marketplace-agent-routes.test.ts', "open to an agent's token or the node operator's, and to no one else",
  'GET /api/marketplace/agent', 'GET /api/marketplace/agent/services', 'POST /api/marketplace/agent/purchases/preview', 'POST /api/marketplace/agent/purchases', 'POST /api/marketplace/agent/chat');

notNeeded('open to everyone without a credential',
  'GET /.well-known/skill.md', 'HEAD /.well-known/skill.md', 'GET /.well-known/skill-importer.md', 'HEAD /.well-known/skill-importer.md',
  'GET /api/status', 'HEAD /api/status', 'GET /api/chain/rpc-health', 'HEAD /api/chain/rpc-health', 'GET /ui', 'GET /ui/*', 'GET /apps/*');
notNeeded('not built: every caller gets a 501', 'POST /api/memory/sessions/:id/publish');
notNeeded('retired: the answer says what to use instead',
  'GET /apps', 'POST /apps/*', 'PUT /apps/*', 'DELETE /apps/*', 'POST /api/memory/import', 'POST /api/knowledge-assets/publish',
  ...['GET', 'POST', 'PUT', 'DELETE'].flatMap((method) => [`${method} /api/apps`, `${method} /api/apps/*`]));
notNeeded('facts and totals of the node, without what an agent has or does',
  'GET /api/info', 'GET /api/connections', 'GET /api/host/info', 'GET /api/integrations/registry', 'GET /api/identity', 'GET /api/random-sampling/status',
  'GET /api/diagnostics/rpc-usage', 'GET /api/settings/shared-memory-ttl', 'GET /api/settings/workspace-ttl', 'GET /api/metrics', 'GET /api/metrics/history',
  'GET /api/relay/stats', 'GET /api/replication/summary', 'GET /api/operation-stats', 'GET /api/success-rates', 'GET /api/per-type-stats', 'GET /api/economics',
  'GET /api/settings/retention', 'GET /api/settings/telemetry', 'GET /api/settings/llm', 'GET /api/publisher/stats', 'GET /api/shared-memory/host-mode/stats',
  'GET /api/openclaw-agents', 'GET /api/openclaw-channel/health', 'GET /api/hermes-channel/health', 'GET /api/prime-agent-channel/health',
  'GET /api/local-agent-integrations', 'GET /api/local-agent-integrations/*', 'GET /api/query/bounded');
notNeeded('what is on the chain, or a call the caller could send to any node of the chain',
  'GET /api/kc/:id', 'GET /api/kc/:id/author', 'GET /api/identity-wallets/contracts', 'POST /api/identity-wallets/rpc', 'GET /api/pca', 'GET /api/pca/mine',
  'GET /api/pca/designatable-nodes', 'GET /api/pca/contracts', 'POST /api/pca/rpc', 'GET /api/pca/agent/:address', 'GET /api/pca/:id', 'GET /api/pca/:id/agents',
  'POST /api/pca/:id/settle', 'GET /api/marketplace/accounts/of/:owner');
notNeeded('the marketplace of the whole node, which its agents share',
  'GET /api/marketplace/subscriptions', 'GET /api/marketplace/plan', 'GET /api/marketplace/plan/schedule', 'GET /api/marketplace/catalog', 'GET /api/marketplace/services/:id',
  'GET /api/marketplace/sellers/:id', 'GET /api/marketplace/reconciliation', 'GET /api/marketplace/seller/offerings',
  // The gateway checks its access keys itself (marketplace-routes.test.ts).
  'GET /api/marketplace/v1/models', 'POST /api/marketplace/v1/chat/completions', 'GET /api/marketplace/v1/calls', 'POST /api/marketplace/v1/calls/run');
notNeeded('the network side of the node, which its agents share: the peers, the messages, the events, and calls to other nodes',
  'GET /api/agents', 'GET /api/peer-info', 'GET /api/skills', 'POST /api/invoke-skill', 'POST /api/chat', 'POST /api/chat-openclaw', 'GET /api/messages', 'POST /api/connect',
  'POST /api/query-remote', 'GET /api/events');
notNeeded('acts for the calling agent, or asks for its access, as the credential names it',
  'GET /api/agent/identity', 'POST /api/context-graph/create', 'POST /api/context-graph/:id/request-join', 'POST /api/context-graph/:id/sign-join',
  'POST /api/context-graph/subscribe', 'POST /api/subscribe', 'POST /api/context-graph/unsubscribe', 'POST /api/unsubscribe', 'POST /api/endorse', 'POST /api/attestation/mint',
  'POST /api/epcis/capture', 'GET /api/programs/agents', 'GET /api/programs/tools', 'GET /api/semantic-runtime/resolve', 'POST /api/semantic-runtime/programs/fork');
notNeeded('works out an answer from what the caller sends along', 'POST /api/attestation/verify', 'POST /api/shared-memory/verify-batch');
notNeeded('a policy counts once the owner of the graph approves it', 'POST /api/ccl/policy/publish');
notNeeded('answers a caller that names the exact graph, file or job, with no list to find one', 'GET /api/context-graph/exists', 'GET /api/file/*', 'GET /api/epcis/capture/*');
notNeeded('has the node fetch, host or check a graph; the answer has counts and states', 'POST /api/shared-memory/catchup', 'POST /api/shared-memory/host-catchup',
  'POST /api/shared-memory/host-mode/subscribe', 'POST /api/verify');

describe('the rows that let an agent in', () => {
  const HERE = [
    ...OWNER_ACTIONS.map(([route]) => route),
    'GET /api/memory/sessions', 'GET /api/memory/sessions/*', 'GET /api/memory/stats',
    'POST /api/knowledge-assets/:name/wm/write', 'POST /api/knowledge-assets/:name/wm/discard',
    'POST /api/knowledge-assets/:name/wm/finalize', 'POST /api/knowledge-assets/:name/wm/finalize-guarded',
    'GET /api/context-graph/list', 'GET /api/context-graphs/pending-redeliveries',
  ];

  it('each have a case, or a reason why they need none', () => {
    const open = ROUTE_ACCESS.filter(({ access }) => access !== 'operator').flatMap(({ methods, path }) => methods.split(' ').map((method) => `${method} ${path}`));
    const named = [...HERE, ...kept.flatMap(([, routes]) => routes)];
    expect(open.filter((route) => !named.includes(route))).toEqual([]);
    expect(named.filter((route) => !open.includes(route))).toEqual([]);
    expect(named.filter((route, i) => named.indexOf(route) !== i)).toEqual([]);
  });

  it('owner rows need a case', () => {
    const reasons = kept.flatMap(([how, routes]) => ('why' in how ? routes : []));
    const owners = reasons.filter((route) => routeAccessRow(route.slice(0, route.indexOf(' ')), route.slice(route.indexOf(' ') + 1))?.access === 'owner');
    expect(owners.sort()).toEqual([
      // Retired or not built, or acting for the calling agent alone, or without effect before the owner approves.
      'POST /api/attestation/mint', 'POST /api/ccl/policy/publish', 'POST /api/endorse', 'POST /api/epcis/capture',
      'POST /api/knowledge-assets/publish', 'POST /api/memory/import', 'POST /api/memory/sessions/:id/publish', 'POST /api/verify',
    ]);
  });

  it.each(kept.flatMap(([how]) => ('file' in how ? [[how.file, how.title] as const] : [])))('%s has the case "%s"', (file, title) => {
    const at = fileURLToPath(new URL(file, import.meta.url));
    expect(existsSync(at)).toBe(true);
    expect(readFileSync(at, 'utf8')).toContain(title);
  });
});
