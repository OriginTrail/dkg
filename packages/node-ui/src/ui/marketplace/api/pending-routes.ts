// The routes under /api/marketplace that these pages read or write beyond the
// node's first marketplace routes. Every call to one is built from this list
// (pending-client.ts), so the list is complete; the fixture node answers each
// of them (fixture-pending.ts). A route marked onNode is one the node answers,
// so a write to it is sent; away from the fixture node a write to any other is
// not sent (client.ts), and a node without a route answers 404, which the pages
// show as "this needs a newer node". The backend PR that adds a route marks it
// onNode. Each entry says what the route answers or does, and the pages that
// use it.

export type PendingMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface PendingRoute {
  method: PendingMethod;
  /** Under /api/marketplace; `:name` stands for a value. */
  path: string;
  /** The node answers it, so a write to it is sent. */
  onNode?: true;
  /** What the node answers, or what it does. */
  does: string;
  /** The pages that use it. */
  pages: string;
}

export const PENDING_ROUTES = {
  status: {
    method: 'GET', path: '/status', onNode: true, pages: 'Every page (the epoch clock), Overview',
    does: 'Answers while the marketplace is off: the epoch and its start and end, the epoch length, the chain, whether buying and selling are on, the buyer wallet, the node role and seller identity, the Marketplace graph and whether it admitted this node, and the reference rate with when it was set.',
  },
  settings: {
    method: 'PUT', path: '/settings', onNode: true, pages: 'Overview',
    does: 'Writes the marketplace settings to the node config: buying on or off, selling on or off, the buyer wallet, the reference rate. Answers the status, with restartNeeded when they apply only once the node restarts; GET /status then carries restartNeeded and the saved settings until it does.',
  },
  alerts: {
    method: 'GET', path: '/alerts', pages: 'Overview',
    does: 'What needs the operator, each raised once per epoch with its cause: a budget at its ceiling, an offer that is not listed, a backend that stopped answering, a renewal the node would refuse, receipts that may not land in time, a wallet running low.',
  },
  readiness: {
    method: 'GET', path: '/seller/readiness', onNode: true, pages: 'Operate (Start selling)',
    does: 'Answers while selling is off: the node role and identity, stake against the minimum, the sharding table, admission to the Marketplace graph, the operational wallets with their ETH and TRAC and the batches their ETH covers, what an offer costs (paid from an operational wallet that holds it), how many services are set up, whether the node proved this epoch, and where stake is added.',
  },
  sellable: {
    method: 'GET', path: '/seller/sellable', pages: 'Operate › Services (Add a service)',
    does: 'The graphs whose saved queries and approved Graph Computer operations this node could sell: each graph\'s access and whether this node\'s identity owns it, each saved query with its parameters, whether it is a SELECT and the view it runs on, and each operation with its program and the identities of this node its approval lets run it.',
  },
  serviceTest: {
    method: 'POST', path: '/seller/offerings/test', onNode: true, pages: 'Operate › Services (Add a service)',
    does: 'Makes one call to a service that is not saved yet, as a buyer\'s would go, and answers what came back. Charges nothing and lists nothing.',
  },
  services: {
    method: 'GET', path: '/seller/offerings', onNode: true, pages: 'Overview, Operate › Services',
    does: 'Every service this node sells, models and call services alike: its listing and why it is not listed, paused or not, the backend\'s last check, its limits, this epoch\'s price and the next with whether it stands, the other sellers\' prices, and calls and buyers this epoch.',
  },
  serviceAdd: {
    method: 'POST', path: '/seller/offerings', onNode: true, pages: 'Operate › Services (Add a service)',
    does: 'Writes a service to the node config (marketplace.seller.services or marketplace.seller.calls), keeps a pasted backend key in a protected file, and lists the service from the epoch named. Answers restartNeeded when the service is served only once the node restarts, and GET /seller/offerings lists it as waiting for that.',
  },
  serviceEdit: {
    method: 'PUT', path: '/seller/offerings/:serviceId', onNode: true, pages: 'Operate › Services',
    does: 'Changes a service\'s settings in the node config: its backend address, tools, calls at once and limits. Answers restartNeeded when they apply only once the node restarts, and the service then carries the saved settings until it does.',
  },
  servicePause: {
    method: 'POST', path: '/seller/offerings/:serviceId/pause', onNode: true, pages: 'Operate › Services',
    does: 'Stops serving the service at once and publishes nothing; its offer stays listed until it expires.',
  },
  serviceResume: {
    method: 'POST', path: '/seller/offerings/:serviceId/resume', onNode: true, pages: 'Operate › Services',
    does: 'Serves a paused service again.',
  },
  serviceWithdraw: {
    method: 'POST', path: '/seller/offerings/:serviceId/withdraw', onNode: true, pages: 'Operate › Services',
    does: 'Publishes the withdrawal of the service\'s offer, once, and stops serving it.',
  },
  servicePublish: {
    method: 'POST', path: '/seller/offerings/:serviceId/publish', onNode: true, pages: 'Operate › Services',
    does: 'Tries to publish the service\'s offer now, instead of at the next retry.',
  },
  serviceCheck: {
    method: 'POST', path: '/seller/offerings/:serviceId/check', onNode: true, pages: 'Overview, Operate › Services',
    does: 'Checks a service\'s backend now, as the regular check does, and answers what it found and when the backend last answered.',
  },
  planSchedule: {
    method: 'GET', path: '/plan/schedule', onNode: true, pages: 'Overview, Plans › This epoch',
    does: 'The renewal job\'s next actions: each epoch it will pay for, what each costs and from which source, which are paid already, and the epoch after which it stops.',
  },
  planChanges: {
    method: 'POST', path: '/plan/changes', onNode: true, pages: 'Plans › This epoch, Plans › Funding',
    does: 'Saves a plan from a named epoch on, never the running one, and adds to the running epoch only when the request names it (addNow). Replaces PUT /plan for the UI: a plan saved from the UI never makes the renewal job pay for the running epoch.',
  },
  landing: {
    method: 'GET', path: '/seller/landing', onNode: true, pages: 'Operate › Landing',
    does: 'This epoch\'s receipts by the state each is in now (served and not sent, sent, landed, refused, missed), as the seller\'s ledger counts them, without request or answer content: what waits to land and its value, the next landing, whether the node proved this epoch, the gas for landing and the batches it covers, the value landed and counted, the batches by time with reverted ones kept, the chain explorer, and the landing settings.',
  },
  landingSettings: {
    method: 'PUT', path: '/seller/landing/settings', onNode: true, pages: 'Operate › Landing',
    does: 'Writes the landing settings to the node config, in its own names: landingIntervalMinutes, nearLimitShare (a batch lands sooner once a budget\'s unlanded value reaches that share of what it has left; 0 turns it off) and stopServingSeconds. Answers restartNeeded when they apply only once the node restarts, and GET /seller/landing then carries the saved settings until it does.',
  },
  wallets: {
    method: 'GET', path: '/wallets', onNode: true, pages: 'Operate › Wallets, Operate (Start selling)',
    does: 'Every wallet of the node with its roles (operational, buyer, admin, publisher) and its TRAC and ETH, outside the buyer routes, so it answers while buying is off.',
  },
  walletAccounts: {
    method: 'GET', path: '/accounts/of/:owner', onNode: true, pages: 'Plans › Funding (Use an account from my wallet)',
    does: 'The Conviction Accounts a browser wallet owns, read on chain: each one\'s discount, whether its service spending is on, its grant nonce, and the grant to this node\'s buyer wallet once the owner added it, which is how the page reads the result of the wallet\'s transaction.',
  },
  walletGrant: {
    method: 'POST', path: '/accounts/:accountId/wallet-grant', onNode: true, pages: 'Plans › Funding (Use an account from my wallet)',
    does: 'Prepares what an account\'s owner sends from a browser wallet to add this node\'s buyer wallet with a limit per epoch and an expiry: a transaction that turns service spending on when it is off, then the grant with this node\'s consent at the account\'s grant nonce. Sends nothing; the node never holds the owner\'s key.',
  },
  statements: {
    method: 'GET', path: '/statements', onNode: true, pages: 'Plans › History',
    does: 'A statement per epoch this node funded, built from its receipts and the chain: what the plan paid into the pool and from where, the budgets\' value, what landed and counted, what is still held, what stayed unused, the calls, and per service and seller the counted value with the batch transactions.',
  },
  sellers: {
    method: 'GET', path: '/sellers', pages: 'Browse',
    does: 'The sellers in the catalog this epoch, each with its own name, whether it is answering, how many services it sells, its stake, its operator fee and what it landed in the last ended epoch. The catalog and service answers also carry, per service, its unit (token or call), whether it takes tool calls, and for a call service the definition its offers carry; a seller\'s answer carries its name and operator fee. Needs the catalog to list call services\' offers, as the gateway does.',
  },
  keyRenew: {
    method: 'PUT', path: '/keys/:keyId', onNode: true, pages: 'API keys',
    does: 'Changes whether a key\'s budget renews with the plan, each epoch the plan pays for. POST /keys also takes agentId, the local agent integration a key is for, and renewsWithPlan, which makes its budget per epoch, starting again each epoch the plan pays for; GET /keys answers both. The secret is answered as for any key, to paste into the agent\'s settings.',
  },
  callsRun: {
    method: 'POST', path: '/v1/calls/run', pages: 'Browse › Playground',
    does: 'The gateway\'s paid call to a call service, with an access key: answered by nodes that sell saved queries and programs, not yet by testnet-canary. The playground names a seller to call in marketplace.seller, on calls as on chat, and reads the router\'s own reason for each seller in marketplace.route, on chat answers as on calls.',
  },
  earnings: {
    method: 'GET', path: '/seller/earnings', onNode: true, pages: 'Overview, Operate › Earnings',
    does: 'How this node is paid, as the chain computes it: served, landed and counted value, the pool so far, the share by value (R against the network\'s) and by value at the stake factor (QueryInferenceScore against the network\'s), blended by the epoch\'s λ, whether the node has the proof score without which the chain pays no reward, the estimated reward with the operator fee and the delegators\' part, receipts waiting, and per ended epoch the pool, landed value, share, reward, fee and landing gas. Needs the reads for the operator fee and net rewards.',
  },
} as const satisfies Record<string, PendingRoute>;

export type PendingRouteId = keyof typeof PENDING_ROUTES;

/**
 * A field of a route the node has that came after the route. A node without
 * it ignores it, so the request would do less than the page says: away from
 * the fixture node no request carrying one is sent (client.ts), and the control
 * that sets it says it needs a newer node. A field marked onNode is one the
 * node takes; the backend PR that adds one marks it.
 */
export interface PendingField {
  method: PendingMethod;
  /** The routes that will take it, under /api/marketplace. */
  paths: readonly string[];
  /** Where it sits in the request's body, dotted. */
  field: string;
  /** The node takes it, so a request carrying it is sent. */
  onNode?: true;
  /** What the node does with it. */
  does: string;
  /** The pages that set it. */
  pages: string;
}

export const PENDING_FIELDS = {
  callSeller: {
    method: 'POST', paths: ['/v1/chat/completions', '/v1/calls/run'], field: 'marketplace.seller', pages: 'Browse › Playground, Browse (a service\'s sellers)',
    does: 'Sends the call to the named seller in place of the one the node\'s router would pick, and refuses it when that seller cannot take it now.',
  },
  keyRenewal: {
    method: 'POST', paths: ['/keys'], field: 'renewsWithPlan', onNode: true, pages: 'API keys',
    does: 'Makes a key whose budget renews each epoch the plan pays for, in place of one budget for the key\'s whole life.',
  },
  keyAgent: {
    method: 'POST', paths: ['/keys'], field: 'agentId', onNode: true, pages: 'API keys',
    does: 'Keeps the local agent integration a key is for, and answers it with the key in GET /keys.',
  },
} as const satisfies Record<string, PendingField>;

export type PendingFieldId = keyof typeof PENDING_FIELDS;

const valueAt = (body: unknown, field: string): unknown =>
  field.split('.').reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), body);

/** Whether the node answers the route, so a write to it is sent. */
export function routeOnNode(id: PendingRouteId): boolean {
  return (PENDING_ROUTES[id] as PendingRoute).onNode === true;
}

/** Whether the node takes the field, so a request carrying it is sent. */
export function fieldOnNode(id: PendingFieldId): boolean {
  return (PENDING_FIELDS[id] as PendingField).onNode === true;
}

/** The field a request sets (to anything but nothing or false) that the node does not take yet, if any. */
export function pendingFieldIn(method: string, path: string, body: unknown): PendingFieldId | null {
  const upper = method.toUpperCase();
  for (const [id, f] of Object.entries(PENDING_FIELDS) as Array<[PendingFieldId, PendingField]>) {
    if (f.onNode || f.method !== upper || !f.paths.includes(path)) continue;
    const v = valueAt(body, f.field);
    if (v !== undefined && v !== null && v !== false) return id;
  }
  return null;
}

/** The route's path with its `:name` parts filled in. */
export function pendingPath(id: PendingRouteId, params: Record<string, string | number> = {}): string {
  return PENDING_ROUTES[id].path.replace(/:([a-zA-Z]+)/g, (_, name: string) => {
    if (!(name in params)) throw new Error(`pendingPath(${id}): no value for :${name}`);
    return encodeURIComponent(String(params[name]));
  });
}

/** The pending route a request is for, with the values its `:name` parts stand for; null for any other. */
export function matchPending(method: string, path: string): { id: PendingRouteId; params: Record<string, string> } | null {
  const upper = method.toUpperCase();
  for (const [id, route] of Object.entries(PENDING_ROUTES) as Array<[PendingRouteId, PendingRoute]>) {
    if (route.method !== upper) continue;
    const names: string[] = [];
    const pattern = new RegExp(`^${route.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:([a-zA-Z]+)/g, (_, n: string) => { names.push(n); return '([^/]+)'; })}$`);
    const m = pattern.exec(path);
    if (!m) continue;
    const params: Record<string, string> = {};
    names.forEach((n, i) => { params[n] = decodeURIComponent(m[i + 1]!); });
    return { id, params };
  }
  return null;
}
