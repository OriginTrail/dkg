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
