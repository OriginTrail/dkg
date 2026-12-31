// SPDX-License-Identifier: Apache-2.0
//
// Who may call which daemon route: one row per method and path. The daemon
// looks a request up here before it hands the request on. A route without a
// row is served to callers who administer the node, and to nobody else, so a
// new route needs its row here (test/route-access.test.ts names a missing one).
// The same holds for a route plugin: it declares the routes that others than
// the operator may call (`RoutePlugin.routes` in plugin-api.ts).
//
// A row is the first decision about a caller. Which graph, asset, job or
// message a caller may see or change stays with the route itself.

import type { ServerResponse } from 'node:http';
import { canAdministerNode, type AllowedHttpAuthentication } from '../auth.js';
import { jsonResponse } from './http-utils.js';

/**
 * - `public`: no credential needed.
 * - `accessKey`: the marketplace gateway, which checks its own access keys.
 * - `token`: any accepted token.
 * - `graphRead`: any accepted token; the route answers for the graphs its caller may read.
 * - `owner`: any accepted token; the route acts for the owner (of the graph, asset, job, message
 *   or agent key the request is about) or for the node operator.
 * - `operator`: the node operator alone. This one is decided here, for every such route.
 */
export type RouteAccess = 'public' | 'accessKey' | 'token' | 'graphRead' | 'owner' | 'operator';

export interface RouteAccessRow {
  /** One method, or several with a space between them. */
  readonly methods: string;
  /** `:name` stands for one segment, a `*` at the end for one or more. */
  readonly path: string;
  readonly access: RouteAccess;
  /** Of an operator row: what an agent-scoped token cannot do, for the refusal. */
  readonly action?: string;
  /** Of an operator row: the refusal's code, where the clients of the route read one. */
  readonly code?: string;
}

const rows = (access: Exclude<RouteAccess, 'operator'>, ...routes: string[]): RouteAccessRow[] =>
  routes.map((route) => ({ ...splitRoute(route), access }));
const operator = (action: string, routes: readonly string[], code?: string): RouteAccessRow[] =>
  routes.map((route) => ({ ...splitRoute(route), access: 'operator', action, ...(code ? { code } : {}) }));

function splitRoute(route: string): { methods: string; path: string } {
  const at = route.indexOf(' /');
  return { methods: route.slice(0, at), path: route.slice(at + 1) };
}

const MARKETPLACE_CODE = 'NodeAdminRequired';

/** Where two rows of one method fit a path, the row that comes first decides; an exact path always goes first. */
export const ROUTE_ACCESS: readonly RouteAccessRow[] = Object.freeze([
  // ── Node status, documents and the dashboard ──
  ...rows('public',
    'GET HEAD /.well-known/skill.md',
    'GET HEAD /.well-known/skill-importer.md',
    'GET HEAD /api/status',
    'GET HEAD /api/chain/rpc-health',
    'GET /ui',
    'GET /ui/*',
    'GET /apps/*'),
  ...rows('token',
    'GET /apps',
    'GET POST PUT DELETE /api/apps',
    'GET POST PUT DELETE /api/apps/*',
    'POST PUT DELETE /apps/*',
    'GET /api/info',
    'GET /api/connections',
    'GET /api/host/info',
    'GET /api/integrations/registry',
    // The answers to an agent leave the addresses and the RPC endpoints out.
    'GET /api/wallet',
    'GET /api/wallets',
    'GET /api/wallets/balances',
    'GET /api/identity',
    'GET /api/random-sampling/status',
    // From this computer only.
    'GET /api/diagnostics/rpc-usage',
    'GET /api/events',
    'GET /api/settings/shared-memory-ttl',
    'GET /api/settings/workspace-ttl'),
  ...operator('list the integrations and context graphs of the node', ['GET /api/integrations']),
  ...operator('connect local agent integrations', [
    'POST /api/register-adapter',
    'POST /api/local-agent-integrations/connect',
  ]),
  ...operator('read the counters of the node', ['GET /api/slo', 'GET /api/diagnostics/backpressure']),
  ...operator('read the replication records of the node', [
    'GET /api/replication/per-cg',
    'GET /api/replication/timeline',
    'GET /api/replication/cursors',
    'GET /api/replication/events',
  ]),
  ...operator('list or change the subscriptions and snapshots of the node', [
    'GET DELETE /api/context-graph/subscriptions',
    'GET POST /api/context-graph/snapshot-checkpoint',
    'GET POST /api/context-graph/snapshot-sync',
  ]),
  ...operator('retire share jobs', ['GET POST /api/knowledge-assets/swm/share-jobs/:jobId/retire']),
  ...operator('create the node identity', ['POST /api/identity/ensure']),
  ...operator('rewrite node metadata', ['POST /api/random-sampling/backfill-percgid-meta']),
  ...operator('stop the node', ['POST /api/shutdown']),
  ...operator('record a CPU profile of the node', ['POST /api/diagnostics/cpu-profile']),
  ...operator('read the view comparison of the node', ['GET /api/query/view-semantics-delta']),
  ...operator('list the read graphs of the node', ['GET /api/store/read-graphs']),
  ...operator('check the read graphs of the node', ['POST /api/store/read-graphs/check']),
  ...operator('rebuild the read graphs of the node', ['POST /api/store/read-graphs/rebuild']),
  ...operator('drop the read graphs of the node', ['POST /api/store/read-graphs/drop']),

  // ── Dashboard data and node settings ──
  ...rows('token',
    'GET /api/metrics',
    'GET /api/metrics/history',
    'GET /api/relay/stats',
    'GET /api/replication/summary',
    'GET /api/operation-stats',
    'GET /api/success-rates',
    'GET /api/per-type-stats',
    'GET /api/economics',
    'GET /api/settings/retention',
    'GET /api/settings/telemetry',
    'GET /api/settings/llm'),
  ...operator('use the operation and query records', [
    'GET /api/operations',
    'GET /api/operations/*',
    'GET /api/failed-operations',
    'GET /api/error-hotspots',
    'GET /api/query-history',
    'GET POST /api/saved-queries',
    'PUT DELETE /api/saved-queries/*',
  ]),
  ...operator('read node logs', ['GET /api/logs', 'GET /api/node-log']),
  ...operator('change node settings', [
    'PUT /api/settings/retention',
    'PUT /api/settings/telemetry',
    'PUT /api/settings/llm',
    'PUT /api/settings/shared-memory-ttl',
    'PUT /api/settings/workspace-ttl',
  ]),

  // ── Agents, messages and memory ──
  ...rows('token',
    'GET /api/agent/identity',
    'GET /api/agents',
    'GET /api/peer-info',
    'GET /api/skills',
    'POST /api/invoke-skill',
    'POST /api/chat',
    'GET /api/messages',
    'POST /api/connect'),
  ...rows('owner',
    'POST /api/agent/encryption-enrollments/activate',
    'POST /api/agent/:address/rotate-encryption-key',
    'POST /api/agent/:address/revoke-encryption-key',
    'GET /api/agent/:address/encryption-keys',
    // The chat memory of the calling agent, or of the node for its operator.
    'GET /api/memory/sessions',
    'GET /api/memory/sessions/*',
    'POST /api/memory/sessions/:id/publish',
    'POST /api/memory/import',
    'GET /api/memory/stats',
    'POST /api/memory/turn',
    'GET /api/notifications',
    'POST /api/notifications/read'),
  ...rows('graphRead', 'POST /api/memory/search'),
  ...operator('register agents', ['POST /api/agent/register']),
  ...operator('trigger a profile republish', ['POST /api/agent/publish-profile']),
  ...operator('prepare encryption custody', ['POST /api/agent/encryption-enrollments']),

  // ── Local agents and their channels ──
  ...rows('token',
    'GET /api/openclaw-agents',
    'POST /api/chat-openclaw',
    'GET /api/openclaw-channel/health',
    'GET /api/hermes-channel/health',
    'GET /api/prime-agent-channel/health',
    'GET /api/local-agent-integrations',
    'GET /api/local-agent-integrations/*'),
  // A turn goes into the chat memory of the calling agent.
  ...rows('owner',
    'POST /api/openclaw-channel/persist-turn',
    'POST /api/hermes-channel/persist-turn',
    'POST /api/prime-agent-channel/persist-turn'),
  ...operator("send messages to the operator's local agents", [
    'POST /api/openclaw-channel/send',
    'POST /api/openclaw-channel/stream',
    'POST /api/hermes-channel/send',
    'POST /api/hermes-channel/stream',
    'POST /api/prime-agent-channel/send',
    'POST /api/prime-agent-channel/stream',
  ]),
  ...operator('refresh local agent integrations', ['POST /api/local-agent-integrations/:id/refresh']),
  ...operator('update local agent integrations', ['PUT /api/local-agent-integrations/*']),
  ...operator('access or clear the shared operator session', [
    'GET /api/local-llm/health',
    'POST /api/local-llm/chat',
    'POST /api/local-llm/session/clear',
  ], 'LOCAL_LLM_FORBIDDEN'),

  // ── Context graphs ──
  ...rows('token',
    'POST /api/context-graph/create',
    'POST /api/context-graph/subscribe',
    'POST /api/subscribe',
    'POST /api/context-graph/unsubscribe',
    'POST /api/unsubscribe',
    'POST /api/context-graph/:id/request-join',
    'POST /api/context-graph/:id/sign-join'),
  ...rows('graphRead',
    'GET /api/context-graph/list',
    'GET /api/context-graph/exists',
    'GET /api/context-graph/:id/members',
    'GET /api/context-graph/:id/authority',
    'GET /api/context-graph/:id/participants',
    'GET /api/context-graph/:id/join-policy',
    'GET /api/sub-graph/list',
    'GET /api/sync/catchup-status',
    'POST /api/shared-memory/catchup',
    'POST /api/shared-memory/host-catchup',
    'POST /api/shared-memory/host-mode/subscribe',
    'GET /api/shared-memory/host-mode/stats',
    'POST /api/shared-memory/verify-batch'),
  ...rows('owner',
    'POST /api/context-graph/register',
    'POST /api/context-graph/invite',
    'POST /api/context-graph/rename',
    'POST /api/context-graph/:id/add-participant',
    'POST /api/context-graph/:id/remove-participant',
    'PUT /api/context-graph/:id/join-policy',
    'GET /api/context-graph/:id/join-requests',
    'POST /api/context-graph/:id/approve-join',
    'POST /api/context-graph/:id/redeliver-approval',
    'POST /api/context-graph/:id/reject-join',
    'POST /api/context-graph/:id/manifest/publish',
    'GET /api/context-graphs/pending-redeliveries',
    'POST /api/sub-graph/create'),
  ...operator("set up files on the node's computer", [
    'POST /api/context-graph/:id/manifest/plan-install',
    'POST /api/context-graph/:id/manifest/install',
  ]),
  ...operator('reconcile a context graph of the node', ['POST /api/context-graph/reconcile']),
  ...operator('fetch assets for the node', ['POST /api/context-graph/fetch-assets']),
  ...operator('replace the shared memory of the node', ['POST /api/context-graph/recover-shared-memory']),
  ...operator('retry private catalog repairs', ['POST /api/rfc64/private-placement/retry-failed']),

  // ── Queries, attestations, policies and programs ──
  ...rows('token',
    'GET /api/query/bounded',
    'POST /api/query-remote',
    'POST /api/attestation/verify',
    'POST /api/genui/render',
    'GET /api/programs/agents',
    'GET /api/programs/tools',
    'POST /api/programs/execute',
    'GET /api/semantic-runtime/resolve',
    'POST /api/semantic-runtime/programs/fork'),
  ...rows('graphRead',
    'POST /api/query',
    'POST /api/query/bounded',
    'POST /api/entities/search',
    'POST /api/entities/readiness',
    'POST /api/profile/query-catalog/read',
    'GET /api/programs/source',
    'GET /api/ccl/policy/list',
    'GET /api/ccl/policy/resolve',
    'POST /api/ccl/eval',
    'GET /api/ccl/results',
    'GET /api/epcis/events',
    'GET /api/epcis/capture/*'),
  ...rows('owner',
    'POST /api/attestation/mint',
    'POST /api/verify',
    'POST /api/endorse',
    'POST /api/update',
    'POST /api/profile/query-catalog/write',
    'POST /api/epcis/capture',
    'POST /api/ccl/policy/publish',
    'POST /api/ccl/policy/approve',
    'POST /api/ccl/policy/revoke',
    'GET POST PUT DELETE /api/programs/bindings'),
  ...operator('index entities', ['POST /api/entities/index'], 'NODE_OPERATOR_REQUIRED'),
  ...operator('manage Program routes', ['GET POST PUT DELETE /api/programs/routes'], 'PROGRAM_CONFIGURATION_FORBIDDEN'),
  ...operator('request private content as the node', ['POST /api/access/request']),
  ...operator('list who may read private content', ['GET /api/access/open-private']),

  // ── Knowledge assets, files and share jobs ──
  ...rows('graphRead',
    'GET /api/knowledge-assets/swm/share-inventory',
    'GET /api/knowledge-assets/swm/share-jobs',
    'GET /api/knowledge-assets/swm/share-jobs/reconcile',
    'GET /api/knowledge-assets/swm/share-jobs/:jobId',
    'POST /api/knowledge-assets/import-artifact/resolve',
    'POST /api/knowledge-assets/import-artifact/read',
    'POST /api/knowledge-assets/import-artifact/read-markdown',
    'GET /api/knowledge-assets/:name',
    'GET /api/knowledge-assets/:name/wm',
    'GET /api/knowledge-assets/:name/swm',
    'GET /api/knowledge-assets/:name/vm',
    'GET /api/file/*',
    'GET /api/kc/:id',
    'GET /api/kc/:id/author'),
  ...rows('owner',
    'DELETE /api/knowledge-assets/swm/share-jobs/:jobId',
    'POST /api/knowledge-assets/swm/share-jobs/:jobId/recover',
    'POST /api/knowledge-assets/swm/share-jobs/:jobId/clear',
    'POST /api/knowledge-assets',
    // Retired; the route names the ones to use instead.
    'POST /api/knowledge-assets/publish',
    'POST /api/knowledge-assets/batch-rejections/report',
    'POST /api/knowledge-assets/semantic-enrichment/write',
    'GET /api/knowledge-assets/:name/wm/quads',
    'GET /api/knowledge-assets/:name/wm/extraction-status',
    'POST /api/knowledge-assets/:name/wm/import-file',
    'POST /api/knowledge-assets/:name/wm/write',
    'POST /api/knowledge-assets/:name/wm/finalize',
    'POST /api/knowledge-assets/:name/wm/finalize-guarded',
    'POST /api/knowledge-assets/:name/wm/discard',
    'POST /api/knowledge-assets/:name/wm/pull-from',
    'POST /api/knowledge-assets/:name/swm/share',
    'POST /api/knowledge-assets/:name/swm/share-async',
    'POST /api/knowledge-assets/:name/vm/publish',
    'POST /api/knowledge-assets/:name/vm/publish-async',
    'POST /api/knowledge-assets/:name/vm/observe-confirmed'),
  ...operator('repair a published descriptor', ['POST /api/knowledge-assets/:name/vm/repair-descriptor']),

  // ── Publisher jobs ──
  ...rows('graphRead',
    'GET /api/publisher/jobs',
    'GET /api/publisher/jobs/*',
    'GET /api/publisher/job',
    'GET /api/publisher/job-payload',
    'GET /api/publisher/job-by-intent',
    'GET /api/publisher/journal'),
  ...rows('token', 'GET /api/publisher/stats'),
  ...rows('owner', 'POST /api/publisher/clear-job'),
  ...operator('cancel publisher jobs', ['POST /api/publisher/cancel']),
  ...operator('reaccept publisher jobs', ['POST /api/publisher/retry']),
  ...operator('clear publisher jobs', ['POST /api/publisher/clear']),
  ...operator('control the node publisher', [
    'GET /api/publisher/control',
    'POST /api/publisher/pause',
    'POST /api/publisher/resume',
  ]),

  // ── Wallets of the node and Publishing Conviction Accounts ──
  ...operator('list or change the operational wallets', [
    'GET POST /api/operational-wallets',
    'DELETE /api/operational-wallets/:address',
  ]),
  ...rows('token',
    'GET /api/identity-wallets/contracts',
    'POST /api/identity-wallets/rpc',
    'GET /api/pca',
    'GET /api/pca/mine',
    'GET /api/pca/designatable-nodes',
    'GET /api/pca/contracts',
    'POST /api/pca/rpc',
    'GET /api/pca/agent/:address',
    'GET /api/pca/:id',
    'GET /api/pca/:id/agents',
    // Open to everyone on the chain as well.
    'POST /api/pca/:id/settle'),
  ...operator('drive owner-signed PCA writes', [
    'POST /api/pca',
    'POST /api/pca/:id/agent',
    'DELETE /api/pca/:id/agent/:address',
    'POST /api/pca/:id/funds',
    'POST /api/pca/:id/primary-node',
  ]),

  // ── Marketplace ──
  ...rows('accessKey',
    'GET /api/marketplace/v1/models',
    'POST /api/marketplace/v1/chat/completions',
    'GET /api/marketplace/v1/calls',
    'POST /api/marketplace/v1/calls/run'),
  ...rows('token',
    'GET /api/marketplace/status',
    // What agents may do here is what the operator set.
    'GET /api/marketplace/agent',
    'GET /api/marketplace/agent/services',
    'POST /api/marketplace/agent/purchases/preview',
    'POST /api/marketplace/agent/purchases',
    'POST /api/marketplace/agent/chat',
    'GET /api/marketplace/subscriptions',
    'GET /api/marketplace/plan',
    'GET /api/marketplace/plan/schedule',
    'GET /api/marketplace/catalog',
    'GET /api/marketplace/services/:id',
    'GET /api/marketplace/sellers/:id',
    'GET /api/marketplace/reconciliation',
    'GET /api/marketplace/funding',
    'GET /api/marketplace/accounts',
    'GET /api/marketplace/accounts/contracts',
    'GET /api/marketplace/accounts/of/:owner',
    'GET /api/marketplace/seller',
    'GET /api/marketplace/seller/readiness',
    'GET /api/marketplace/seller/offerings'),
  ...operator('see what the marketplace earns and spends', [
    'GET /api/marketplace/activity',
    'GET /api/marketplace/statements',
    'GET /api/marketplace/wallets',
    'GET /api/marketplace/seller/earnings',
    'GET /api/marketplace/seller/landing',
    'GET /api/marketplace/seller/activity',
  ], MARKETPLACE_CODE),
  ...operator('manage access keys', [
    'GET POST /api/marketplace/keys',
    'PUT /api/marketplace/keys/:keyId',
    'POST /api/marketplace/keys/:keyId/revoke',
  ], MARKETPLACE_CODE),
  ...operator('buy, fund or act as an account owner', [
    'POST /api/marketplace/subscriptions',
    'POST /api/marketplace/subscriptions/preview',
    'POST /api/marketplace/subscriptions/:id/top-up',
    'POST /api/marketplace/subscriptions/:id/top-up/preview',
    'PUT /api/marketplace/plan',
    'POST /api/marketplace/plan/changes',
    'POST /api/marketplace/accounts/:id/buyer-consent',
    'POST /api/marketplace/accounts/:id/service-spending',
    'POST /api/marketplace/accounts/:id/wallet-grant',
    'POST /api/marketplace/accounts/:id/buyers',
    'POST /api/marketplace/accounts/:id/buyers/:buyer/limits',
    'DELETE /api/marketplace/accounts/:id/buyers/:buyer',
  ], MARKETPLACE_CODE),
  ...operator('change what the node sells', [
    'PUT /api/marketplace/settings',
    'PUT /api/marketplace/seller/landing/settings',
    'POST /api/marketplace/seller/land',
    'POST /api/marketplace/seller/offerings',
    'POST /api/marketplace/seller/offerings/test',
    'PUT /api/marketplace/seller/offerings/:id',
    'PUT /api/marketplace/seller/offerings/:id/price',
    'POST /api/marketplace/seller/offerings/:id/pause',
    'POST /api/marketplace/seller/offerings/:id/resume',
    'POST /api/marketplace/seller/offerings/:id/withdraw',
    'POST /api/marketplace/seller/offerings/:id/publish',
    'POST /api/marketplace/seller/offerings/:id/check',
  ], MARKETPLACE_CODE),
]);

type RowOf = (method: string | undefined, path: string) => RouteAccessRow | undefined;
interface PathPattern { readonly segments: readonly string[]; readonly open: boolean; readonly row: RouteAccessRow }

/** Whether a path has the segments of a pattern; a slash at the end makes no difference. */
function fits({ segments, open }: PathPattern, path: readonly string[]): boolean {
  const asked = !open && path.at(-1) === '' ? path.slice(0, -1) : path;
  if (open ? asked.length <= segments.length : asked.length !== segments.length) return false;
  return segments.every((segment, i) => (segment.startsWith(':') ? asked[i] !== '' : segment === asked[i]));
}

/** The look-up of a table's rows, by method and path. */
function tableOf(table: readonly RouteAccessRow[]): RowOf {
  const exact = new Map<string, RouteAccessRow>();
  const byMethod = new Map<string, PathPattern[]>();
  for (const row of table) {
    for (const method of row.methods.split(' ')) {
      if (!/[:*]/.test(row.path)) {
        exact.set(`${method} ${row.path}`, row);
        continue;
      }
      const open = row.path.endsWith('/*');
      const segments = (open ? row.path.slice(0, -2) : row.path).split('/');
      byMethod.set(method, [...(byMethod.get(method) ?? []), { segments, open, row }]);
    }
  }
  return (method, path) => {
    const row = exact.get(`${method} ${path}`);
    if (row) return row;
    const patterns = byMethod.get(method ?? '');
    if (!patterns) return undefined;
    const asked = path.split('/');
    return patterns.find((pattern) => fits(pattern, asked))?.row;
  };
}

/** The row of a request's route, or `undefined` for a route that has none. */
export const routeAccessRow: RowOf = tableOf(ROUTE_ACCESS);

/**
 * A route that a plugin opens to callers other than the node operator. The plugin's handler makes
 * the finer decision, as `RouteAccess` says; a path it does not declare is for the operator.
 */
export interface PluginRouteAccess {
  /** One method, or several with a space between them. */
  readonly methods: string;
  /** `:name` stands for one segment, a `*` at the end for one or more. */
  readonly path: string;
  readonly access: 'token' | 'graphRead' | 'owner';
}

const PLUGIN_ACCESS: ReadonlySet<unknown> = new Set<PluginRouteAccess['access']>(['token', 'graphRead', 'owner']);

/** Whether a plugin's `routes` can be read as rows; a plugin that declares anything else declares nothing. */
export function arePluginRoutes(value: unknown): value is readonly PluginRouteAccess[] {
  return Array.isArray(value) && value.length > 0 && value.every((row: Partial<PluginRouteAccess> | null) => (
    typeof row?.methods === 'string' && typeof row.path === 'string' && row.path.startsWith('/') && PLUGIN_ACCESS.has(row.access)));
}

const pluginTables = new WeakMap<object, RowOf>();

/** Whether a plugin answers this caller: the node operator on every path, others on the routes it declares. */
export function pluginAnswers(
  plugin: { readonly routes?: readonly PluginRouteAccess[] },
  authentication: AllowedHttpAuthentication,
  method: string | undefined,
  path: string,
): boolean {
  if (canAdministerNode(authentication)) return true;
  const { routes } = plugin;
  if (!arePluginRoutes(routes)) return false;
  let rowOf = pluginTables.get(routes);
  if (!rowOf) pluginTables.set(routes, rowOf = tableOf(routes));
  return rowOf(method, path) !== undefined;
}

/** Whether the daemon's own routes answer this caller: a route without a row is for the node operator. */
export function hasRouteFor(authentication: AllowedHttpAuthentication, method: string | undefined, path: string): boolean {
  return canAdministerNode(authentication) || routeAccessRow(method, path) !== undefined;
}

/** Answer the request of a caller an operator row keeps out: `false` once refused, `true` to hand it on. */
export function admitRoute(
  authentication: AllowedHttpAuthentication,
  method: string | undefined,
  path: string,
  res: ServerResponse,
): boolean {
  if (canAdministerNode(authentication)) return true;
  const row = routeAccessRow(method, path);
  if (row?.access !== 'operator') return true;
  jsonResponse(res, 403, {
    error: `${method} ${row.path} requires a node-level admin token; agent-scoped tokens cannot ${row.action}.`,
    ...(row.code ? { code: row.code } : {}),
    ...(row.code === MARKETPLACE_CODE ? { retryable: false } : {}),
  });
  return false;
}
