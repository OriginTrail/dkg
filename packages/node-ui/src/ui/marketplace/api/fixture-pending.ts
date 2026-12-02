// The fixture node's answers to the routes the node does not have yet
// (pending-routes.ts), and what its simulated writes keep (FixtureMemory).
// Every pending route has a handler here, and a write changes only this
// memory: nothing reaches a node or a chain.
import { matchPending, type PendingRouteId } from './pending-routes.js';
import {
  FIXTURE_IDS, amount, fixtureAnswer, fixtureWorld, fundedScenario, neverBought, notSelling, tracWei, txHash,
  type FixtureAnswer, type FixtureRequest, type FixtureScenario, type FixtureWorld,
} from './fixtures.js';
import { askGrant, freshBuyerMemory, fundingWith, giveGrant, grants, statements, walletAccount, walletAccounts, walletGrant, type BuyerMemory } from './fixture-buyer.js';
import type { Plan, PlanRequest, SellerStatus, Source, SourceRequest } from './types.js';
import type {
  AddServiceRequest, Alert, AlertsAnswer, BackendCheck, Earnings, LandingSettings, MarketplaceStatus, PaySchedule, PayStep, PlanChangeAnswer,
  PlanChangeRequest, SellerService, ServicePriceRequest, ServiceSetup, SettingsRequest, TestCallRequest,
} from './pending-types.js';
import {
  addService, freshSellerMemory, landingPage, readiness, sellable, sellerServices, setPrice, testCall, wallets, type SellerMemory,
} from './fixture-seller.js';

const I = FIXTURE_IDS;

/** What the pages' simulated writes changed since the fixture node started. */
export interface FixtureMemory {
  settings: SettingsRequest;
  /** The plan saved from the UI, and the epoch it starts with. */
  plan: { plan: Plan; fromEpoch: number } | null;
  /** Value added to the running epoch's budgets by a plan change, by service. */
  addedNow: Map<string, bigint>;
  /** Alerts the operator dealt with. */
  resolved: Set<string>;
  seller: SellerMemory;
  buyer: BuyerMemory;
  /** Whether Land now was simulated this epoch. */
  landed: boolean;
}

export const freshMemory = (): FixtureMemory => ({ settings: {}, plan: null, addedNow: new Map(), resolved: new Set(), seller: freshSellerMemory(), buyer: freshBuyerMemory(), landed: false });

/** Whether the node sells now: as the scenario has it, unless the settings or a first service changed that. */
const sellingOn = (scenario: FixtureScenario, memory: FixtureMemory): boolean =>
  scenario !== 'edge' && (memory.settings.selling ?? (!notSelling(scenario) || memory.seller.started));

type Body = Record<string, unknown>;
interface Ctx { scenario: FixtureScenario; memory: FixtureMemory; world: FixtureWorld; params: Record<string, string>; body: Body; query: URLSearchParams; nowMs: number }
type Handler = (c: Ctx) => FixtureAnswer;

const ok = (body: unknown): FixtureAnswer => ({ status: 200, body });
const refuse = (status: number, code: string, args: string[] = []): FixtureAnswer =>
  ({ status, body: { error: `${code}(${args.join(', ')})`, code, ...(args.length ? { args } : {}), retryable: status === 503 } });

function sourceOf(world: FixtureWorld, s: SourceRequest): Source {
  if (s.kind === 'wallet') return { kind: 'wallet' };
  return { kind: 'account', accountId: s.accountId, discountBps: world.accounts.find((a) => a.accountId === s.accountId)?.discountBps ?? 0 };
}

function planOf(world: FixtureWorld, r: PlanRequest): Plan {
  return {
    services: r.services.map((s) => ({
      serviceId: s.serviceId, serviceClass: s.serviceClass, ...amount('value', BigInt(s.value)), ...amount('maxPricePerUnit', BigInt(s.maxPricePerUnit)),
      ...(s.pinnedSeller !== undefined ? { pinnedSeller: s.pinnedSeller } : {}),
    })),
    source: sourceOf(world, r.source), renew: r.renew, ...(r.renewUntilEpoch !== undefined ? { renewUntilEpoch: r.renewUntilEpoch } : {}),
  };
}

/** The plan the node holds now: the one saved from the UI, else the sample's. Null for a node that never bought. */
export function currentPlan(c: Pick<Ctx, 'scenario' | 'memory' | 'world'>): Plan | null {
  if (c.memory.plan) return c.memory.plan.plan;
  return neverBought(c.scenario) ? null : c.world.plan(fundedScenario(c.scenario));
}

function status(c: Ctx): MarketplaceStatus {
  const { world, scenario, memory } = c;
  const edge = scenario === 'edge';
  return {
    buying: memory.settings.buying ?? scenario !== 'off',
    selling: scenario !== 'off' && sellingOn(scenario, memory),
    role: edge ? 'edge' : 'core',
    epoch: world.epoch, startsAt: world.startsAt, endsAt: world.endsAt, epochSeconds: 86_400,
    chain: { chainId: 84532, name: 'Base Sepolia' },
    buyerWallet: I.buyerWallet,
    identityId: edge ? null : I.sellerA,
    graph: edge ? null : { id: 'testnet-marketplace', admitted: true },
    fx: memory.settings.tracUsd !== undefined ? { ...world.fx, tracUsd: memory.settings.tracUsd, asOf: Math.floor(c.nowMs / 1000) } : world.fx,
  };
}

function alerts(c: Ctx): AlertsAnswer {
  const { world, scenario, memory } = c;
  const out: Alert[] = [];
  const at = world.now - 40 * 60;
  if (fundedScenario(scenario) && !memory.addedNow.has(I.llama8b)) {
    out.push({ id: `ceiling-${I.llama8b}`, kind: 'budget-ceiling', tone: 'warning', epoch: world.epoch, raisedAt: at, serviceId: I.llama8b, facts: { next: world.epoch + 1, endsAt: world.endsAt } });
  }
  if (!notSelling(scenario) && scenario !== 'off') {
    const retryAt = world.sellerStatus.offerings.find((o) => o.serviceId === I.qwen7b)?.listing?.retryAt ?? world.now;
    out.push({ id: `unlisted-${I.qwen7b}`, kind: 'offer-unlisted', tone: 'danger', epoch: world.epoch, raisedAt: at, serviceId: I.qwen7b, facts: { problem: 'no-trac', retryAt } });
    out.push({ id: `backend-${I.mistral24b}`, kind: 'backend-down', tone: 'danger', epoch: world.epoch, raisedAt: at, serviceId: I.mistral24b, facts: { since: world.now - 2 * 3_600 } });
  }
  return { epoch: world.epoch, alerts: out.filter((a) => !memory.resolved.has(a.id)) };
}

function schedule(c: Ctx): PaySchedule {
  const { world } = c;
  const plan = currentPlan(c);
  const holds = amount('trac', BigInt(world.funding.buyerWallet.trac));
  if (!plan) return { epoch: world.epoch, renew: false, renewUntilEpoch: null, steps: [], sourceHolds: holds };
  const each = plan.services.reduce((s, x) => s + BigInt(x.value), 0n);
  const cost = plan.source.kind === 'account' ? (each * BigInt(10_000 - plan.source.discountBps)) / 10_000n : each;
  const next = world.epoch + 1;
  const funded = fundedScenario(c.scenario);
  const steps: PayStep[] = [];
  const after = (e: number) => world.endsAt + (e - next) * 86_400;
  if (funded) steps.push({ fromEpoch: next, toEpoch: next, state: 'paid', at: world.endsAt, ...amount('each', BigInt(world.next.cost)), budgets: world.next.budgets.length, source: world.next.source });
  const first = funded ? next + 1 : next;
  const last = plan.renew ? plan.renewUntilEpoch ?? first : first - 1;
  if (last >= first) {
    const n = BigInt(last - first + 1);
    steps.push({ fromEpoch: first, toEpoch: last, state: 'scheduled', at: after(first), ...amount('each', cost), ...amount('total', cost * n), budgets: plan.services.length, source: plan.source });
  }
  steps.push({ fromEpoch: Math.max(first, last + 1), toEpoch: null, state: 'none', at: after(Math.max(first, last + 1)) });
  return { epoch: world.epoch, renew: plan.renew, renewUntilEpoch: plan.renewUntilEpoch ?? null, steps, sourceHolds: holds };
}

function changePlan(c: Ctx): FixtureAnswer {
  const r = c.body as unknown as PlanChangeRequest;
  if (!r?.plan || !Number.isInteger(r.fromEpoch)) return refuse(400, 'InvalidRequest');
  if (r.fromEpoch <= c.world.epoch) return refuse(409, 'PlanStartsInRunningEpoch', [String(r.fromEpoch)]);
  if (r.addNow && r.addNow.epoch !== c.world.epoch) return refuse(409, 'EpochStarted', [String(r.addNow.epoch)]);
  const plan = planOf(c.world, r.plan);
  c.memory.plan = { plan, fromEpoch: r.fromEpoch };
  let addedNow: PlanChangeAnswer['addedNow'];
  if (r.addNow) {
    let cost = 0n;
    for (const s of r.addNow.services) {
      c.memory.addedNow.set(s.serviceId, (c.memory.addedNow.get(s.serviceId) ?? 0n) + BigInt(s.value));
      cost += BigInt(s.value);
    }
    addedNow = { epoch: r.addNow.epoch, txHash: txHash(0xe1), ...amount('cost', cost) };
  }
  return ok({ plan, fromEpoch: r.fromEpoch, schedule: schedule(c), ...(addedNow ? { addedNow } : {}) } satisfies PlanChangeAnswer);
}

const bps = (part: bigint, whole: bigint): number => (whole > 0n ? Number((part * 10_000n) / whole) : 0);

function earnings(c: Ctx): Earnings {
  const { world } = c;
  const s = world.sellerStatus;
  const counted = BigInt(s.ledger.counted);
  const networkCounted = tracWei('4');
  const stake = tracWei('50000');
  const averageStake = tracWei('84000');
  const byValueBps = bps(counted, networkCounted);
  // By value weighted by stake: this node's 50,000 against the 84,000 the nodes that sold average, about 3.0%.
  const byStakeBps = 300;
  const blendedBps = Math.round((byValueBps + byStakeBps) / 2);
  const pool = BigInt(s.thisEpoch.poolSoFar);
  const reward = (pool * BigInt(blendedBps)) / 10_000n;
  const feeBps = 1_000;
  const operator = (reward * BigInt(feeBps)) / 10_000n;
  const ended = [
    ['663', '31.2', '1.21', 580, '1.8', '0.18', '0.0041'], ['662', '28.4', '1.05', 560, '1.6', '0.16', '0.0038'], ['661', '26.9', '0.92', 410, '1.1', '0.11', '0.0035'],
  ] as const;
  return {
    epoch: world.epoch, endsAt: world.endsAt,
    served: { calls: s.ledger.served, ...amount('value', BigInt(s.thisEpoch.servedValue)) },
    landed: { receipts: s.ledger.landed, ...amount('value', BigInt(s.ledger.landedValue)) },
    counted: amount('value', counted),
    pool: amount('value', pool),
    share: {
      byValueBps, byStakeBps, blendedBps, valueWeightBps: 5_000,
      ...amount('counted', counted), ...amount('networkCounted', networkCounted), ...amount('stake', stake), ...amount('averageStake', averageStake),
    },
    reward: amount('value', reward),
    operatorFeeBps: feeBps,
    operator: amount('value', operator),
    delegators: amount('value', reward - operator),
    waiting: { receipts: s.ledger.served - s.ledger.landed, ...amount('value', BigInt(s.ledger.heldValue)) },
    ended: ended.map(([e, p, l, share, r, f, g]) => ({
      epoch: Number(e), ...amount('pool', tracWei(p)), ...amount('landed', tracWei(l)), shareBps: share,
      ...amount('reward', tracWei(r)), ...amount('operatorFee', tracWei(f)), gas: tracWei(g).toString(), gasEther: g,
    })),
    costs: { landing: { batches: s.batches.length, gas: tracWei('0.0012').toString(), gasEther: '0.0012' }, offers: { extended: 1, ...amount('trac', tracWei('0.4')) } },
  };
}

/** Run `then` on the service the route names, or refuse it as unknown. */
function withService(c: Ctx, then: (s: SellerService) => FixtureAnswer): FixtureAnswer {
  const id = (c.params.serviceId ?? '').toLowerCase();
  const svc = sellerServices(c.scenario, c.world, c.memory.seller).find((s) => s.serviceId === id);
  return svc ? then(svc) : refuse(404, 'ServiceNotFound', [id]);
}

/** Keep a changed service and answer it. */
function keep(c: Ctx, s: SellerService): FixtureAnswer {
  c.memory.seller.services.set(s.serviceId, s);
  return ok(s);
}

/** Writes a caller without the node-admin token may not make, and reads the marketplace being off refuses. */
function gate(id: PendingRouteId, method: string, scenario: FixtureScenario, memory: FixtureMemory): FixtureAnswer | null {
  if (id === 'status') return null;
  const on = memory.settings.buying ?? scenario !== 'off';
  if (!on && id !== 'settings') return refuse(503, 'MarketplaceOff');
  if (scenario === 'viewer' && method !== 'GET') return refuse(403, 'NodeAdminRequired');
  if (SELLER_ROUTES.has(id) && !sellingOn(scenario, memory)) return refuse(503, 'MarketplaceOff');
  return null;
}

/** The routes of a selling node: refused as off while selling is. What selling needs, and adding a first service, are not. */
const SELLER_ROUTES = new Set<PendingRouteId>([
  'earnings', 'serviceCheck', 'servicePrice', 'serviceEdit', 'servicePause', 'serviceResume', 'serviceWithdraw', 'servicePublish', 'landing', 'landingSettings',
]);

const HANDLERS: Record<PendingRouteId, Handler> = {
  status: (c) => ok(status(c)),
  settings: (c) => {
    const b = c.body as SettingsRequest;
    if (typeof b.buying === 'boolean') c.memory.settings.buying = b.buying;
    if (typeof b.selling === 'boolean') c.memory.settings.selling = b.selling;
    if (b.tracUsd === null || typeof b.tracUsd === 'number') c.memory.settings.tracUsd = b.tracUsd;
    return ok(status(c));
  },
  alerts: (c) => ok(alerts(c)),
  serviceCheck: (c) => withService(c, (svc) => {
    const now = Math.floor(c.nowMs / 1000);
    const up = svc.backend.state === 'up';
    const checked = { ...svc, backend: { ...svc.backend, checkedAt: now, ...(up ? { lastAnsweredAt: now } : {}) } };
    c.memory.seller.services.set(svc.serviceId, checked);
    return ok({ serviceId: svc.serviceId, state: svc.backend.state, checkedAt: now, lastAnsweredAt: checked.backend.lastAnsweredAt } satisfies BackendCheck);
  }),
  readiness: (c) => ok(readiness(c.scenario, c.world, c.memory.seller, sellingOn(c.scenario, c.memory))),
  sellable: () => ok(sellable()),
  serviceTest: (c) => {
    const r = c.body as unknown as TestCallRequest;
    return r?.setup ? ok(testCall(r)) : refuse(400, 'InvalidRequest');
  },
  services: (c) => ok({ epoch: c.world.epoch, services: sellerServices(c.scenario, c.world, c.memory.seller) }),
  serviceAdd: (c) => {
    if (c.scenario === 'edge') return refuse(409, 'NotCoreNode');
    const r = c.body as unknown as AddServiceRequest;
    if (!r?.setup || !Number.isInteger(r.fromEpoch) || r.fromEpoch <= c.world.epoch) return refuse(400, 'InvalidRequest');
    const setup: ServiceSetup = r.setup.kind === 'model' ? { kind: 'model', config: r.setup.config } : r.setup;
    // A pasted backend key stays out of the fixture node's memory: only that one was given is kept.
    return ok(addService(c.scenario, c.world, c.memory.seller, { setup, fromEpoch: r.fromEpoch }));
  },
  servicePrice: (c) => withService(c, (svc) => {
    const r = c.body as unknown as ServicePriceRequest;
    if (!/^[1-9]\d*$/.test(String(r?.price)) || r.fromEpoch <= c.world.epoch) return refuse(400, 'InvalidRequest');
    return keep(c, setPrice(c.world, svc, r));
  }),
  serviceEdit: (c) => withService(c, (svc) => {
    const b = c.body as Partial<SellerService> & { baseUrl?: string };
    const next = { ...svc };
    if (typeof b.tools === 'boolean') next.tools = b.tools;
    for (const k of ['capacity', 'timeoutMs', 'maxRows', 'maxResultBytes'] as const) if (typeof b[k] === 'number') next[k] = b[k];
    if (typeof b.baseUrl === 'string') { try { next.backend = { ...svc.backend, host: new URL(b.baseUrl).host }; } catch { return refuse(400, 'InvalidRequest'); } }
    return keep(c, next);
  }),
  servicePause: (c) => withService(c, (svc) => keep(c, { ...svc, paused: true })),
  serviceResume: (c) => withService(c, (svc) => keep(c, { ...svc, paused: false })),
  serviceWithdraw: (c) => withService(c, (svc) => keep(c, { ...svc, paused: true, listing: { listed: false, withdrawn: true, kaId: svc.listing?.kaId, validUntilEpoch: c.world.epoch } })),
  servicePublish: (c) => withService(c, (svc) => keep(c, svc.listing && !svc.listing.listed && svc.listing.problem
    ? { ...svc, listing: { ...svc.listing, retryAt: Math.floor(c.nowMs / 1000) + 15 * 60 } }
    : svc)),
  landing: (c) => ok(landingPage(c.world, c.memory.seller, c.memory.landed)),
  landingSettings: (c) => {
    const b = c.body as Partial<LandingSettings>;
    const whole = (v: unknown, min: number) => Number.isInteger(v) && (v as number) >= min;
    if (!whole(b.everyMinutes, 5) || !whole(b.atReceipts, 1) || !whole(b.stopServingMinutes, 1)) return refuse(400, 'InvalidRequest');
    c.memory.seller.landing = { everyMinutes: b.everyMinutes!, atReceipts: b.atReceipts!, stopServingMinutes: b.stopServingMinutes! };
    return ok(landingPage(c.world, c.memory.seller, c.memory.landed));
  },
  wallets: (c) => ok(wallets(c.scenario, c.world)),
  grants: (c) => ok(grants(c.world, c.memory.buyer)),
  walletAccounts: (c) => ok(walletAccounts(c.params.owner ?? '')),
  walletGrant: (c) => {
    const b = c.body as Partial<import('./pending-types.js').WalletGrantRequest>;
    if (typeof b.owner !== 'string' || !/^[1-9]\d*$/.test(String(b.maxCostPerEpoch)) || !Number.isInteger(b.expiresAt)) return refuse(400, 'InvalidRequest');
    const done = walletGrant(c.world, c.memory.buyer, c.params.accountId ?? '', { owner: b.owner, maxCostPerEpoch: String(b.maxCostPerEpoch), expiresAt: b.expiresAt! });
    return done ? ok(done) : refuse(409, 'NotAccountOwner', [c.params.accountId ?? '']);
  },
  statements: (c) => ok(statements(c.scenario, c.world)),
  planSchedule: (c) => ok(schedule(c)),
  planChanges: changePlan,
  earnings: (c) => ok(earnings(c)),
};

/**
 * What the buyer's simulated writes change in the node's own answers: the account a browser wallet
 * added it to, in the funding and account reads; and grants and consents, kept for Access you give and
 * Access you asked for. The node's own answer to each write stands (null).
 */
function buyerOverlay(scenario: FixtureScenario, memory: FixtureMemory, world: FixtureWorld, req: FixtureRequest, method: string, route: string, nowMs: number): FixtureAnswer | null {
  const added = walletAccount(memory.buyer);
  if (method === 'GET' && added && (route === '/funding' || route === '/accounts')) {
    const base = fixtureAnswer(scenario, req, nowMs);
    if (base?.status !== 200) return base;
    const body = base.body as import('./types.js').Funding;
    return ok(route === '/funding' ? fundingWith(body, added) : { ...body, accounts: [...body.accounts, added] });
  }
  if (scenario === 'viewer' || scenario === 'off') return null;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const add = /^\/accounts\/(\d+)\/buyers$/.exec(route);
  if (method === 'POST' && add && typeof b.buyer === 'string' && b.buyer.toLowerCase() !== I.buyerWallet) {
    giveGrant(world, memory.buyer, add[1]!, b.buyer, { maxCostPerEpoch: String(b.maxCostPerEpoch ?? '0'), expiresAt: Number(b.expiresAt ?? 0) });
  }
  const limits = /^\/accounts\/(\d+)\/buyers\/(0x[0-9a-fA-F]{40})\/limits$/.exec(route);
  if (method === 'POST' && limits && limits[2]!.toLowerCase() !== I.buyerWallet) {
    giveGrant(world, memory.buyer, limits[1]!, limits[2]!, { maxCostPerEpoch: String(b.maxCostPerEpoch ?? '0'), expiresAt: Number(b.expiresAt ?? 0) });
  }
  const remove = /^\/accounts\/(\d+)\/buyers\/(0x[0-9a-fA-F]{40})$/.exec(route);
  if (method === 'DELETE' && remove && remove[2]!.toLowerCase() !== I.buyerWallet) giveGrant(world, memory.buyer, remove[1]!, remove[2]!, null);
  const consent = /^\/accounts\/(\d+)\/buyer-consent$/.exec(route);
  if (method === 'POST' && consent) askGrant(world, memory.buyer, world.consent(consent[1]!, String(b.maxCostPerEpoch ?? '0'), Number(b.expiresAt ?? 0)));
  return null;
}

/** The seller status of a node that has just started selling: its services, and nothing served yet. */
function startedSeller(world: FixtureWorld, memory: FixtureMemory): SellerStatus {
  const services = sellerServices('starting', world, memory.seller);
  const zero = amount('heldValue', 0n);
  return {
    ...world.sellerStatus, scoredThisEpoch: false,
    offerings: services.map((s) => ({ serviceId: s.serviceId, connector: s.backend.state, ...amount('price', BigInt(s.price)), ...amount('nextPrice', BigInt(s.nextPrice)), listing: s.listing })),
    ledger: { served: 0, sent: 0, landed: 0, refused: 0, missed: 0, ...zero, ...amount('landedValue', 0n), ...amount('counted', 0n) },
    batches: [], lastLanding: null,
    thisEpoch: { ...amount('servedValue', 0n), ...amount('weightedValue', 0n), poolSoFar: world.sellerStatus.thisEpoch.poolSoFar, poolSoFarTrac: world.sellerStatus.thisEpoch.poolSoFarTrac },
  };
}

/**
 * The fixture node's answer to a pending route, or to a route whose answer a
 * simulated write changed (the plan); null when the sample answer stands.
 */
export function pendingAnswer(scenario: FixtureScenario, memory: FixtureMemory, req: FixtureRequest, nowMs: number): FixtureAnswer | null {
  const url = new URL(req.url, 'http://fixture.localhost');
  const route = url.pathname.slice('/api/marketplace'.length);
  const method = req.method.toUpperCase();
  const hit = matchPending(method, route);
  const world = fixtureWorld(nowMs);
  if (!hit) {
    // What a plan saved from the UI changed in the node's own answers.
    if (method === 'GET' && route === '/plan' && memory.plan && scenario !== 'off') return ok(memory.plan.plan);
    // Land now, simulated: the landing page shows the batch it landed.
    if (method === 'POST' && route === '/seller/land' && sellingOn(scenario, memory)) { memory.landed = true; return null; }
    // A Core node that started selling from the UI: its seller status, with the services it added.
    if (method === 'GET' && route === '/seller' && notSelling(scenario) && sellingOn(scenario, memory)) return ok(startedSeller(world, memory));
    return buyerOverlay(scenario, memory, world, req, method, route, nowMs);
  }
  const refused = gate(hit.id, method, scenario, memory);
  if (refused) return refused;
  return HANDLERS[hit.id]({ scenario, memory, world, params: hit.params, body: (req.body ?? {}) as Body, query: url.searchParams, nowMs });
}
