// The section's one data source: the node's marketplace routes under
// /api/marketplace, sent with the token the node UI already uses for /api, and
// the gateway under /api/marketplace/v1, sent with an access key and nothing
// else. The gateway refuses a node or agent token, so this module never puts
// one on a gateway call.
import { authHeaders } from '../../http.js';
import { onFixtureNode, onlyReads } from './fixture-mode.js';
import { PENDING_FIELDS, fieldOnNode, matchPending, pendingFieldIn, routeOnNode, type PendingFieldId } from './pending-routes.js';
import type {
  AccountsAnswer, ActivityAnswer, BuyerLimits, CatalogAnswer, ChatCompletion, Consent, Contracts, FundedAnswer,
  Funding, FundingRequest, GatewayModels, GatewayRefusalBody, Key, KeyRequest, KeysAnswer, LandNowAnswer, MadeKey,
  KeyAgent, NextPriceRequest, Offering, Plan, Preview, ReconciliationAnswer, SellerStatus, ServiceDetail, ServiceRequest,
  Storefront, SubscriptionsAnswer, TopUpAnswer, TopUpRequest, Tx,
} from './types.js';
import type { CallRunAnswer, CallRunRequest } from './pending-types.js';

const MARKETPLACE_BASE = '/api/marketplace';
export const GATEWAY_BASE = `${MARKETPLACE_BASE}/v1`;

/** An access key's secret, as `POST /keys` makes it. */
export const ACCESS_KEY_RE = /^dkgmk_[0-9a-f]{48}$/;

type GatewayExtra = Omit<GatewayRefusalBody, 'error'>;

/** A refusal, in either of the node's shapes; no answer at all (status 0); or a success whose body could not be read. */
export class MarketplaceError extends Error {
  readonly status: number;
  readonly code: string;
  readonly args: string[];
  readonly retryable: boolean;
  /** Seconds to wait before trying again, from `Retry-After`. */
  readonly retryAfter: number | null;
  /** The gateway's fields beside its error: the service, what is left, the fork, the seller's code. */
  readonly extra: GatewayExtra;
  readonly body: unknown;
  /** Refused by these pages before the request went out: nothing it asked for was done. */
  readonly unsent: boolean;
  constructor(init: { status: number; code: string; message: string; args?: string[]; retryable: boolean; retryAfter?: number | null; extra?: GatewayExtra; body?: unknown; unsent?: boolean }) {
    super(init.message);
    this.name = 'MarketplaceError';
    this.status = init.status;
    this.code = init.code;
    this.args = init.args ?? [];
    this.retryable = init.retryable;
    this.retryAfter = init.retryAfter ?? null;
    this.extra = init.extra ?? {};
    this.body = init.body;
    this.unsent = init.unsent ?? false;
  }
}

export const isMarketplaceError = (e: unknown): e is MarketplaceError => e instanceof MarketplaceError;

/** Whether a refusal says the marketplace (or selling) is off on this node. */
export const isMarketplaceOff = (e: unknown): boolean => isMarketplaceError(e) && e.code === 'MarketplaceOff';

/**
 * Whether the node has no marketplace routes at all, as a node built without
 * the marketplace: they answer 404 without naming a refusal, where a node
 * with them names what it did not find.
 */
export const isMarketplaceAbsent = (e: unknown): boolean => isMarketplaceError(e) && e.code === 'MarketplaceAbsent';

/** Whether a refusal needs the node-admin token. */
export const needsNodeAdmin = (e: unknown): boolean => isMarketplaceError(e) && e.code === 'NodeAdminRequired';

function retryAfterOf(header: string | null): number | null {
  if (!header) return null;
  const s = Number(header);
  return Number.isFinite(s) && s >= 0 ? Math.ceil(s) : null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The error a refused answer carries: `{ error: { code, message } , …}` from the gateway, `{ error, code, args, retryable }` from the rest. */
export function errorOf(status: number, body: unknown, retryAfterHeader: string | null = null): MarketplaceError {
  const retryAfter = retryAfterOf(retryAfterHeader);
  if (isRecord(body) && isRecord(body.error) && typeof body.error.code === 'string') {
    const { error, ...extra } = body as unknown as GatewayRefusalBody;
    return new MarketplaceError({
      status, code: error.code, message: error.message ?? error.code, retryAfter, extra: extra as GatewayExtra, body,
      // Busy (503) or too many waiting (429) passes; a refusal that says `retry: false` does not.
      retryable: extra.retry ?? (status === 503 || status === 429 || status === 0),
    });
  }
  if (isRecord(body) && typeof body.error === 'string') {
    const code = typeof body.code === 'string' ? body.code : status === 404 ? 'NotFound' : status === 401 ? 'Unauthorized' : `HTTP_${status}`;
    const args = Array.isArray(body.args) ? body.args.map(String) : [];
    return new MarketplaceError({
      status, code, message: body.error, args, retryAfter, body,
      retryable: typeof body.retryable === 'boolean' ? body.retryable : status >= 500,
    });
  }
  return new MarketplaceError({ status, code: `HTTP_${status}`, message: `HTTP ${status}`, retryable: status >= 500, retryAfter, body });
}

function offline(err: unknown): MarketplaceError {
  return new MarketplaceError({ status: 0, code: 'Offline', message: err instanceof Error ? err.message : String(err), retryable: true });
}

/**
 * A success whose body stopped partway or is not JSON: whatever was sent may
 * have been carried out, but the answer that says so is not there.
 */
function unreadable(status: number, err: unknown): MarketplaceError {
  return new MarketplaceError({ status, code: 'UnreadableAnswer', message: err instanceof Error ? err.message : String(err), retryable: true });
}

async function answerOf<T>(res: Response, { nodeRoute = false }: { nodeRoute?: boolean } = {}): Promise<T> {
  let body: unknown;
  try {
    body = await res.json();
  } catch (err) {
    // A success is only as good as its answer, so one that cannot be read is no answer; a refusal is still the refusal its status says.
    if (res.ok) throw unreadable(res.status, err);
    body = {};
  }
  // Every refusal of the node's marketplace routes names its code; a 404 without one is a route the node does not have.
  if (nodeRoute && res.status === 404 && !(isRecord(body) && typeof body.code === 'string')) {
    throw new MarketplaceError({ status: 404, code: 'MarketplaceAbsent', message: 'This node has no marketplace routes', retryable: false, body });
  }
  if (!res.ok) throw errorOf(res.status, body, res.headers.get('Retry-After'));
  return body as T;
}

/** The code of a write to a route the node does not have yet, refused before it is sent. */
export const NEEDS_NEWER_NODE = 'NeedsNewerNode';

/** Whether the node takes a field of the pending list (pending-routes.ts): one marked onNode, and any on the fixture node. */
export function nodeTakes(field: PendingFieldId): boolean {
  return !(field in PENDING_FIELDS) || fieldOnNode(field) || onFixtureNode();
}

const needsNewer = (what: string): MarketplaceError =>
  new MarketplaceError({ status: 0, code: NEEDS_NEWER_NODE, message: `${what} needs a newer node`, retryable: false, unsent: true });

/** Away from the fixture node, a request that sets a field the node does not take yet: refused, since the node would ignore it. */
function fieldNotTaken(method: string, route: string, body: unknown): MarketplaceError | null {
  if (onFixtureNode()) return null;
  const field = pendingFieldIn(method, route, body);
  return field ? needsNewer(`${method} ${route} with ${PENDING_FIELDS[field].field}`) : null;
}

/**
 * A request these pages do not send. `PUT /plan`, never: a node that takes it can pay for the running epoch, and the
 * pages save a plan from the next epoch through `POST /plan/changes`. And, away from the fixture node, a write to a
 * route the node does not have yet, or one that sets a field it does not take yet (pending-routes.ts), until the PR
 * that adds it marks it onNode. Reads, dry runs and the writes to the routes the node has are sent.
 */
function notSent(method: string, path: string, body: unknown): MarketplaceError | null {
  const route = path.split('?')[0] ?? path;
  if (method === 'PUT' && route === '/plan') {
    return new MarketplaceError({ status: 0, code: 'PlanStartsInRunningEpoch', message: 'PUT /plan is never sent: a plan is saved from the next epoch', retryable: false, unsent: true });
  }
  const field = fieldNotTaken(method, route, body);
  if (field) return field;
  if (onlyReads(method, path) || onFixtureNode()) return null;
  const pending = matchPending(method, route);
  return pending && !routeOnNode(pending.id) ? needsNewer(`${method} ${route}`) : null;
}

/** One request to the node's marketplace routes, with this page's token. The pending client (pending-client.ts) sends through it too. */
export async function nodeCall<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
  return call<T>(method, path, body);
}

async function call<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
  const refused = notSent(method, path, body);
  if (refused) throw refused;
  const headers: Record<string, string> = { ...authHeaders() };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(`${MARKETPLACE_BASE}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  } catch (err) {
    throw offline(err);
  }
  return answerOf<T>(res, { nodeRoute: true });
}

const queryOf = (q: Record<string, string | number | undefined>): string => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined) p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};

/** The node's marketplace routes. Reads take any valid token; the rest need the node-admin token. */
export const marketplaceApi = {
  catalog: () => call<CatalogAnswer>('GET', '/catalog'),
  service: (serviceId: string) => call<ServiceDetail>('GET', `/services/${serviceId}`),
  seller: (identityId: number) => call<Storefront>('GET', `/sellers/${identityId}`),
  /** This and the next epoch's subscriptions, or one epoch's. */
  subscriptions: (epoch?: number) => call<SubscriptionsAnswer>('GET', `/subscriptions${queryOf({ epoch })}`),
  preview: (request: FundingRequest) => call<Preview>('POST', '/subscriptions/preview', request),
  fund: (request: FundingRequest) => call<FundedAnswer>('POST', '/subscriptions', request),
  /** A dry run of a top-up: what it would cost from the subscription's source, and the refusal it would meet. Sends nothing. */
  topUpPreview: (subscriptionId: string, services: ServiceRequest[]) => call<Preview>('POST', `/subscriptions/${subscriptionId}/top-up/preview`, { services }),
  /** A top-up, sent as given: a repeat with the same key gets the first answer and adds nothing. */
  topUp: (subscriptionId: string, request: TopUpRequest) => call<TopUpAnswer>('POST', `/subscriptions/${subscriptionId}/top-up`, request),
  /** The standing plan; null while there is none. */
  plan: async (): Promise<Plan | null> => {
    try {
      return await call<Plan>('GET', '/plan');
    } catch (err) {
      if (isMarketplaceError(err) && err.code === 'PlanNotFound') return null;
      throw err;
    }
  },
  funding: () => call<Funding>('GET', '/funding'),
  accounts: () => call<AccountsAnswer>('GET', '/accounts'),
  contracts: () => call<Contracts>('GET', '/accounts/contracts'),
  buyerConsent: (accountId: string, limits: BuyerLimits) => call<Consent>('POST', `/accounts/${accountId}/buyer-consent`, limits),
  serviceSpending: (accountId: string, enabled: boolean) => call<Tx>('POST', `/accounts/${accountId}/service-spending`, { enabled }),
  addBuyer: (accountId: string, body: BuyerLimits & { buyer?: string; buyerSignature?: string }) => call<Tx>('POST', `/accounts/${accountId}/buyers`, body),
  setBuyerLimits: (accountId: string, buyer: string, limits: BuyerLimits) => call<Tx>('POST', `/accounts/${accountId}/buyers/${buyer}/limits`, limits),
  removeBuyer: (accountId: string, buyer: string) => call<Tx>('DELETE', `/accounts/${accountId}/buyers/${buyer}`),
  /** The gateway's calls in an epoch (this one by default), for one key or all. */
  activity: (q: { epoch?: number; key?: string } = {}) => call<ActivityAnswer>('GET', `/activity${queryOf(q)}`),
  reconciliation: (epoch?: number) => call<ReconciliationAnswer>('GET', `/reconciliation${queryOf({ epoch })}`),
  keys: () => call<KeysAnswer>('GET', '/keys'),
  makeKey: (request: KeyRequest) => call<MadeKey>('POST', '/keys', request),
  revokeKey: (keyId: string) => call<Key>('POST', `/keys/${encodeURIComponent(keyId)}/revoke`, {}),
  sellerStatus: () => call<SellerStatus>('GET', '/seller'),
  landNow: () => call<LandNowAnswer>('POST', '/seller/land', {}),
  /** The next epoch's price; `standing` keeps it for every epoch after that too. A node that predates it ignores `standing`. */
  setNextPrice: (serviceId: string, request: NextPriceRequest) => call<Offering>('PUT', `/seller/offerings/${serviceId}/price`, request),
};

/** A local agent integration as `GET /api/local-agent-integrations` lists it: the fields read here. */
interface LocalIntegration { id: string; name: string; enabled?: boolean }

/** The integration of the node's own local model chat, which calls no gateway, so takes no key. */
const OWN_CHAT = 'local-llm';

/** The agents a key can be made for: the node's local agent integrations that are set up, but its own local model chat. */
export async function localAgents(): Promise<KeyAgent[]> {
  let res: Response;
  try {
    res = await fetch('/api/local-agent-integrations', { headers: { ...authHeaders() } });
  } catch (err) {
    throw offline(err);
  }
  const body = await answerOf<{ integrations?: LocalIntegration[] }>(res);
  return (body.integrations ?? []).filter((i) => i.enabled === true && i.id !== OWN_CHAT).map((i) => ({ id: i.id, name: i.name }));
}

export interface ChatRequest {
  model: string; messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>; max_tokens?: number;
  /** Not taken by the gateway yet (PENDING_FIELDS): the seller to send this call to, in place of the one the node's router would pick. */
  marketplace?: { seller?: number };
}

async function gatewayCall<T>(method: 'GET' | 'POST', path: string, secret: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  // Only an access key goes to the gateway: never the node's token, which it would refuse.
  if (!ACCESS_KEY_RE.test(secret)) throw new MarketplaceError({ status: 0, code: 'missing_key', message: 'an access key is needed', retryable: false, unsent: true });
  // The gateway's calls go to any node, but not with a field it would ignore, such as the seller to call.
  const refused = fieldNotTaken(method, `/v1${path}`, body);
  if (refused) throw refused;
  const headers: Record<string, string> = { Authorization: `Bearer ${secret}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(`${GATEWAY_BASE}${path}`, { method, headers, credentials: 'omit', ...(signal ? { signal } : {}), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  } catch (err) {
    throw offline(err);
  }
  return answerOf<T>(res);
}

/** The gateway, OpenAI-compatible: the services this epoch's subscription funds, and a chat call. */
export const marketplaceGateway = {
  models: (secret: string) => gatewayCall<GatewayModels>('GET', '/models', secret),
  chat: (secret: string, request: ChatRequest, signal?: AbortSignal) => gatewayCall<ChatCompletion>('POST', '/chat/completions', secret, request, signal),
  /** A paid call to a call service (a saved query or a program): not in testnet-canary's gateway yet (pending-routes.ts). */
  runCall: (secret: string, request: CallRunRequest, signal?: AbortSignal) => gatewayCall<CallRunAnswer>('POST', '/calls/run', secret, request, signal),
};
