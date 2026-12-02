// The fixture node's answers to the routes the node does not have yet
// (pending-routes.ts), and what its simulated writes keep (FixtureMemory).
// Every pending route has a handler here, and a write changes only this
// memory: nothing reaches a node or a chain.
import { matchPending, type PendingRouteId } from './pending-routes.js';
import {
  FIXTURE_IDS, amount, fixtureWorld, fundedScenario, neverBought, notSelling, tracWei, txHash,
  type FixtureAnswer, type FixtureRequest, type FixtureScenario, type FixtureWorld,
} from './fixtures.js';
import type { Plan, PlanRequest, Source, SourceRequest } from './types.js';
import type {
  Alert, AlertsAnswer, BackendCheck, Earnings, MarketplaceStatus, PaySchedule, PayStep, PlanChangeAnswer, PlanChangeRequest, SettingsRequest,
} from './pending-types.js';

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
}

export const freshMemory = (): FixtureMemory => ({ settings: {}, plan: null, addedNow: new Map(), resolved: new Set() });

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
    selling: memory.settings.selling ?? (scenario !== 'off' && !notSelling(scenario)),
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

/** Writes a caller without the node-admin token may not make, and reads the marketplace being off refuses. */
function gate(id: PendingRouteId, method: string, scenario: FixtureScenario, memory: FixtureMemory): FixtureAnswer | null {
  if (id === 'status') return null;
  const on = memory.settings.buying ?? scenario !== 'off';
  if (!on && id !== 'settings') return refuse(503, 'MarketplaceOff');
  if (scenario === 'viewer' && method !== 'GET') return refuse(403, 'NodeAdminRequired');
  const selling = memory.settings.selling ?? !notSelling(scenario);
  if (SELLER_ROUTES.has(id) && !selling) return refuse(503, 'MarketplaceOff');
  return null;
}

/** The routes of a selling node: refused as off while selling is. */
const SELLER_ROUTES = new Set<PendingRouteId>(['earnings', 'serviceCheck']);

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
  serviceCheck: (c) => {
    const id = c.params.serviceId!.toLowerCase();
    const offering = c.world.sellerStatus.offerings.find((o) => o.serviceId === id);
    if (!offering) return refuse(404, 'ServiceNotFound', [id]);
    const now = Math.floor(c.nowMs / 1000);
    const up = offering.connector === 'up';
    return ok({ serviceId: id, state: up ? 'up' : 'down', checkedAt: now, lastAnsweredAt: up ? now : c.world.now - 2 * 3_600 } satisfies BackendCheck);
  },
  planSchedule: (c) => ok(schedule(c)),
  planChanges: changePlan,
  earnings: (c) => ok(earnings(c)),
};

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
    return null;
  }
  const refused = gate(hit.id, method, scenario, memory);
  if (refused) return refused;
  return HANDLERS[hit.id]({ scenario, memory, world, params: hit.params, body: (req.body ?? {}) as Body, query: url.searchParams, nowMs });
}
