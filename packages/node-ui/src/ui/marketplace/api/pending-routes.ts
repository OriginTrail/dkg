// The routes under /api/marketplace that these pages read or write and that
// the node does not have yet. Every call to one is built from this list
// (pending-client.ts), so the list is complete; the fixture node answers each
// of them (fixture-pending.ts), and a node without one answers 404, which the
// pages show as "this needs a newer node". Each entry is backend work still
// to do: what it answers or does, and the pages that use it.

export type PendingMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface PendingRoute {
  method: PendingMethod;
  /** Under /api/marketplace; `:name` stands for a value. */
  path: string;
  /** What the node answers, or what it does. */
  does: string;
  /** The pages that use it. */
  pages: string;
}

export const PENDING_ROUTES = {
  status: {
    method: 'GET', path: '/status', pages: 'Every page (the epoch clock), Overview',
    does: 'Answers while the marketplace is off: the epoch and its start and end, the epoch length, the chain, whether buying and selling are on, the buyer wallet, the node role and seller identity, the Marketplace graph and whether it admitted this node, and the reference rate with when it was set.',
  },
  settings: {
    method: 'PUT', path: '/settings', pages: 'Overview',
    does: 'Writes the marketplace settings to the node config: buying on or off, selling on or off, the buyer wallet, the reference rate. Answers the new status.',
  },
  alerts: {
    method: 'GET', path: '/alerts', pages: 'Overview',
    does: 'What needs the operator, each raised once per epoch with its cause: a budget at its ceiling, an offer that is not listed, a backend that stopped answering, a renewal the node would refuse, receipts that may not land in time, a wallet running low.',
  },
  readiness: {
    method: 'GET', path: '/seller/readiness', pages: 'Operate (Start selling)',
    does: 'Answers while selling is off: the node role and identity, stake against the minimum, the sharding table, admission to the Marketplace graph, the operational wallet\'s ETH and the batches it covers, the publishing wallet\'s TRAC against what an offer costs, how many services are set up, whether the node proved this epoch, and where stake is added.',
  },
  sellable: {
    method: 'GET', path: '/seller/sellable', pages: 'Operate › Services (Add a service)',
    does: 'The graphs whose saved queries and approved Graph Computer operations this node could sell: each graph\'s access and whether this node\'s identity owns it, each saved query with its parameters, whether it is a SELECT and the view it runs on, and each operation with its program and the identities of this node its approval lets run it.',
  },
  serviceTest: {
    method: 'POST', path: '/seller/services/test', pages: 'Operate › Services (Add a service)',
    does: 'Makes one call to a service that is not saved yet, as a buyer\'s would go, and answers what came back. Charges nothing and lists nothing.',
  },
  services: {
    method: 'GET', path: '/seller/services', pages: 'Overview, Operate › Services',
    does: 'Every service this node sells, models and call services alike: its listing and why it is not listed, paused or not, the backend\'s last check, its limits, this epoch\'s price and the next with whether it stands, the other sellers\' prices, and calls and buyers this epoch.',
  },
  serviceAdd: {
    method: 'POST', path: '/seller/services', pages: 'Operate › Services (Add a service)',
    does: 'Writes a service to the node config (marketplace.seller.services or marketplace.seller.calls), keeps a pasted backend key in a protected file, and lists the service from the epoch named.',
  },
  servicePrice: {
    method: 'PUT', path: '/seller/services/:serviceId/price', pages: 'Operate › Services',
    does: 'Sets a price from an epoch on: a standing price that stays until changed, or one for that epoch only, after which the price in the node config applies again.',
  },
  serviceEdit: {
    method: 'PUT', path: '/seller/services/:serviceId', pages: 'Operate › Services',
    does: 'Changes a service\'s settings in the node config: its backend address, tools, calls at once and limits.',
  },
  servicePause: {
    method: 'POST', path: '/seller/services/:serviceId/pause', pages: 'Operate › Services',
    does: 'Stops serving the service at once and publishes nothing; its offer stays listed until it expires.',
  },
  serviceResume: {
    method: 'POST', path: '/seller/services/:serviceId/resume', pages: 'Operate › Services',
    does: 'Serves a paused service again.',
  },
  serviceWithdraw: {
    method: 'POST', path: '/seller/services/:serviceId/withdraw', pages: 'Operate › Services',
    does: 'Publishes the withdrawal of the service\'s offer, once, and stops serving it.',
  },
  servicePublish: {
    method: 'POST', path: '/seller/services/:serviceId/publish', pages: 'Operate › Services',
    does: 'Tries to publish the service\'s offer now, instead of at the next retry.',
  },
  serviceCheck: {
    method: 'POST', path: '/seller/services/:serviceId/check', pages: 'Overview, Operate › Services',
    does: 'Checks a service\'s backend now, as the regular check does, and answers what it found and when the backend last answered.',
  },
  planSchedule: {
    method: 'GET', path: '/plan/schedule', pages: 'Overview, Plans › This epoch',
    does: 'The renewal job\'s next actions: each epoch it will pay for, what each costs and from which source, which are paid already, and the epoch after which it stops.',
  },
  planChanges: {
    method: 'POST', path: '/plan/changes', pages: 'Plans › This epoch, Plans › Funding',
    does: 'Saves a plan from a named epoch on, never the running one, and adds to the running epoch only when the request names it (addNow). Replaces PUT /plan for the UI: a plan saved from the UI never makes the renewal job pay for the running epoch.',
  },
  landing: {
    method: 'GET', path: '/seller/landing', pages: 'Operate › Landing',
    does: 'Receipts by state from the seller\'s ledger, without request or answer content: what waits to land and its value, the next landing, whether the node proved this epoch, the gas wallet and the batches it covers, this epoch\'s served, landed, counted, refused and missed, the batches by time with reverted ones kept, the chain explorer, and the landing settings.',
  },
  landingSettings: {
    method: 'PUT', path: '/seller/landing/settings', pages: 'Operate › Landing',
    does: 'Writes the landing settings to the node config: how often a batch lands, the receipts that land one sooner, and how long before the epoch ends the node stops serving.',
  },
  wallets: {
    method: 'GET', path: '/wallets', pages: 'Operate › Wallets, Operate (Start selling)',
    does: 'Every wallet of the node with its roles (operational, publishing, buyer, admin) and its TRAC and ETH.',
  },
  grants: {
    method: 'GET', path: '/accounts/grants', pages: 'Plans › Funding',
    does: 'The access this node gives: other nodes\' buyer wallets on accounts it owns, with their limits, expiry, buyer names and what each used this epoch; and the access it asked for: the consents it signed for other owners\' accounts, and whether each owner has added it.',
  },
  walletAccounts: {
    method: 'GET', path: '/accounts/of/:owner', pages: 'Plans › Funding (Use an account from my wallet)',
    does: 'The Conviction Accounts a browser wallet owns, read on chain, with whether each can pay for services and its discount.',
  },
  walletGrant: {
    method: 'POST', path: '/accounts/:accountId/wallet-grant', pages: 'Plans › Funding (Use an account from my wallet)',
    does: 'Prepares the transaction an account\'s owner signs in a browser wallet to add this node\'s buyer wallet with a limit per epoch and an expiry, and reads the result once it lands. The node never holds the owner\'s key.',
  },
  statements: {
    method: 'GET', path: '/statements', pages: 'Plans › History',
    does: 'A statement per epoch this node funded, built from its receipts and the chain: what the plan paid into the pool and from where, the budgets\' value, what landed and counted, what is still held, what stayed unused, the calls, and per service and seller the counted value with the batch transactions.',
  },
  sellers: {
    method: 'GET', path: '/sellers', pages: 'Browse',
    does: 'The sellers in the catalog this epoch, each with its own name, whether it is answering, how many services it sells, its stake, its operator fee and what it landed in the last ended epoch. The catalog and service answers also carry, per service, its unit (token or call), whether it takes tool calls, and for a call service the definition its offers carry; a seller\'s answer carries its name and operator fee. Needs the catalog to list call services\' offers, as the gateway does.',
  },
  agents: {
    method: 'GET', path: '/agents', pages: 'Access',
    does: 'The agents this node can write a key into: its local integrations. POST /keys then takes agentId and renewsWithPlan: it writes the key into that agent\'s settings instead of answering its secret, and with renewsWithPlan its budget is per epoch and starts again each epoch the plan pays for. GET /keys answers each key\'s agent and renewsWithPlan; PUT /keys/:keyId changes renewsWithPlan.',
  },
  keyRenew: {
    method: 'PUT', path: '/keys/:keyId', pages: 'Access',
    does: 'Changes whether a key\'s budget renews with the plan, each epoch the plan pays for.',
  },
  callsRun: {
    method: 'POST', path: '/v1/calls/run', pages: 'Browse › Playground',
    does: 'The gateway\'s paid call to a call service, with an access key: answered by nodes that sell saved queries and programs, not yet by testnet-canary. The playground also sends a seller to pin (seller) and reads why each seller was picked or skipped (marketplace.route), on chat answers as on calls.',
  },
  earnings: {
    method: 'GET', path: '/seller/earnings', pages: 'Overview, Operate › Earnings',
    does: 'How this node is paid: served, landed and counted value, the pool so far, the share by value and by value weighted by stake, the estimated reward with the operator fee and the delegators\' part, receipts waiting, and per ended epoch the pool, landed value, share, reward, fee and landing gas. Needs the reads for stake, network totals, the operator fee and rewards.',
  },
} as const satisfies Record<string, PendingRoute>;

export type PendingRouteId = keyof typeof PENDING_ROUTES;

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
