// The fixture node's answers to the routes the node does not have yet
// (pending-routes.ts), and what its simulated writes keep (FixtureMemory).
// Every pending route has a handler here, and a write changes only this
// memory: nothing reaches a node or a chain.
import { matchPending, type PendingRouteId } from './pending-routes.js';
import {
  FIXTURE_IDS, amount, fixtureAnswer, fixtureWorld, fundedScenario, neverBought, notSelling, tracWei, txHash,
  type FixtureAnswer, type FixtureRequest, type FixtureScenario, type FixtureWorld,
} from './fixtures.js';
import {
  callDetail, catalogWith, chatWithRoute, toolsOf, freshCallMemory, keyFor, keysWith, planWithKnowledge, runCall, sellers, statementWithKnowledge, storefrontWith, withKnowledge, type CallMemory,
} from './fixture-overlays.js';
import {
  accountsAnswerWith, accountsWith, askGrant, freshBuyerMemory, fundingWith, giveGrant, prepareWalletGrant, statements, walletAccounts, walletAccountsAdded, type BuyerMemory,
} from './fixture-buyer.js';
import type { ActivityAnswer, Budget, CatalogAnswer, ChatCompletion, Key, Plan, PlanRequest, SellerStatus, ServiceRequest, Source, SourceRequest, Storefront, Subscription } from './types.js';
import { receiptsOf, waitingOf } from './pending-types.js';
import type {
  AddServiceRequest, Alert, AlertsAnswer, BackendCheck, Earnings, LandingSettings, MarketplaceStatus, PaySchedule, PayStep, PlanChangeAnswer,
  PlanChangeRequest, SellerService, ServiceEdit, ServiceSetup, SettingsRequest, TestCallRequest,
} from './pending-types.js';
import {
  freshSellerMemory, landingPage, newService, offeringOf, offeringsListed, readiness, restartSeller, sellable, sellerRestartNeeded, sellerServices, setPrice, testCall, wallets, type SellerMemory,
} from './fixture-seller.js';

const I = FIXTURE_IDS;

/** What the pages' simulated writes changed since the fixture node started. */
export interface FixtureMemory {
  /** The marketplace settings the node runs with, and those saved to its config that apply when it restarts. */
  settings: SettingsRequest;
  savedSettings: SettingsRequest | null;
  /** The plan saved from the UI, and the epoch it starts with. */
  plan: { plan: Plan; fromEpoch: number } | null;
  /** What a plan change added to the running epoch's budgets, by service. */
  addedNow: Map<string, ServiceRequest>;
  /** Alerts the operator dealt with. */
  resolved: Set<string>;
  seller: SellerMemory;
  buyer: BuyerMemory;
  calls: CallMemory;
  /** The click-through's own sample: a knowledge budget in the running epoch and the plan. Tests start without it. */
  extras: boolean;
  /** Whether Land now was simulated this epoch. */
  landed: boolean;
}

export const freshMemory = (extras = false): FixtureMemory => ({
  settings: {}, savedSettings: null, plan: null, addedNow: new Map(), resolved: new Set(), seller: freshSellerMemory(), buyer: freshBuyerMemory(), calls: freshCallMemory(), landed: false, extras,
});

/** Whether the node sells now: as the scenario has it, unless the settings or a first service changed that. */
const sellingOn = (scenario: FixtureScenario, memory: FixtureMemory): boolean =>
  scenario !== 'edge' && (memory.settings.selling ?? (!notSelling(scenario) || memory.seller.started));

type Body = Record<string, unknown>;
interface Ctx { scenario: FixtureScenario; memory: FixtureMemory; world: FixtureWorld; params: Record<string, string>; body: Body; query: URLSearchParams; nowMs: number; auth: string }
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
    topUpLimit: r.topUpLimit ?? 1,
  };
}

/** The plan the node holds now: the one saved from the UI, else the sample's. Null for a node that never bought. */
export function currentPlan(c: Pick<Ctx, 'scenario' | 'memory' | 'world'>): Plan | null {
  if (c.memory.plan) return c.memory.plan.plan;
  if (neverBought(c.scenario)) return null;
  const plan = c.world.plan(fundedScenario(c.scenario));
  return c.memory.extras && fundedScenario(c.scenario) ? planWithKnowledge(plan) : plan;
}

/** A budget of the running epoch, raised by what a plan change added now, or added. */
function addToBudgets(s: Subscription, add: ServiceRequest): Subscription {
  const more = BigInt(add.value);
  const has = s.budgets.find((b) => b.serviceId === add.serviceId);
  const budgets: Budget[] = has
    ? s.budgets.map((b) => (b !== has ? b : { ...b, ...amount('value', BigInt(b.value) + more), ...amount('left', BigInt(b.left) + more), ...amount('softCeiling', ((BigInt(b.value) + more) * 95n) / 100n) }))
    : [...s.budgets, {
      budgetIndex: s.budgets.length, serviceId: add.serviceId, serviceClass: add.serviceClass, ...amount('value', more), ...amount('maxPricePerUnit', BigInt(add.maxPricePerUnit)),
      ...amount('used', 0n), ...amount('held', 0n), ...amount('left', more), ...amount('softCeiling', (more * 95n) / 100n),
    }];
  return { ...s, ...amount('value', BigInt(s.value) + more), ...amount('cost', BigInt(s.cost) + more), budgets };
}

/** The subscriptions as the node reads them now: after top-ups, a plan change that added to this epoch, and the click-through's knowledge budget. */
function subscriptionsNow(c: Pick<Ctx, 'scenario' | 'memory' | 'world'>, base: Subscription[]): Subscription[] {
  return base.map((s) => {
    let x = c.memory.calls.subscriptions.get(s.subscriptionId) ?? s;
    // The click-through's plan carries the saved query, so the next epoch, already funded from it, does too.
    if (c.memory.extras && s.epoch === c.world.epoch + 1) return withKnowledge(x);
    if (s.epoch !== c.world.epoch) return x;
    if (c.memory.extras) x = withKnowledge(x);
    for (const add of c.memory.addedNow.values()) x = addToBudgets(x, add);
    return x;
  });
}

/** The plan's preferred seller for a service, which the router tries before price decides. */
function preferredOf(c: Pick<Ctx, 'scenario' | 'memory' | 'world'>, serviceId: string): number | undefined {
  return currentPlan(c)?.services.find((s) => s.serviceId === serviceId)?.pinnedSeller;
}

/** This epoch's budgets as the node holds them now. */
function budgetsNow(c: Pick<Ctx, 'scenario' | 'memory' | 'world' | 'nowMs'>): Budget[] {
  const base = fixtureAnswer(c.scenario, { method: 'GET', url: '/api/marketplace/subscriptions' }, c.nowMs);
  const all = base?.status === 200 ? (base.body as { subscriptions: Subscription[] }).subscriptions : [];
  return subscriptionsNow(c, all).find((s) => s.epoch === c.world.epoch)?.budgets ?? [];
}

/** What this epoch's subscription has left for a service, less what the node holds: the catalog's `covered`. */
function coveredOf(c: Pick<Ctx, 'scenario' | 'memory' | 'world' | 'nowMs'>): (serviceId: string) => { left: string; leftTrac: string } | undefined {
  const budgets = budgetsNow(c);
  return (serviceId) => {
    const b = budgets.find((x) => x.serviceId === serviceId);
    if (!b) return undefined;
    const left = BigInt(b.left) - BigInt(b.held);
    return amount('left', left > 0n ? left : 0n);
  };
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
    ...(restartNeeded(memory) ? { restartNeeded: true } : {}),
    ...(memory.savedSettings ? { pendingSettings: memory.savedSettings } : {}),
  };
}

/** Whether the node config holds changes the running node applies only once it restarts. */
const restartNeeded = (memory: FixtureMemory): boolean => memory.savedSettings !== null || sellerRestartNeeded(memory.seller);

/**
 * A restart of the fixture node: it applies what was saved to its config, as a node reads its marketplace config
 * when it starts. What a node keeps in memory only, such as a backend's last check, would start again; the sample's stay.
 */
export function restartNode(scenario: FixtureScenario, memory: FixtureMemory, nowMs: number): void {
  if (memory.savedSettings) memory.settings = { ...memory.settings, ...memory.savedSettings };
  memory.savedSettings = null;
  restartSeller(memory.seller, scenario, fixtureWorld(nowMs));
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
  const nextSub = c.memory.extras ? withKnowledge(world.next) : world.next;
  if (funded) steps.push({ fromEpoch: next, toEpoch: next, state: 'paid', at: world.endsAt, ...amount('each', BigInt(nextSub.cost)), budgets: nextSub.budgets.length, source: nextSub.source });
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
  // As the node: an addition goes with a key, without which a retry could not tell it landed from a second one.
  if (r.addNow && r.idempotencyKey === undefined) return refuse(400, 'IdempotencyKeyRequired');
  if (r.fromEpoch <= c.world.epoch) return refuse(409, 'PlanStartsInRunningEpoch', [String(r.fromEpoch)]);
  if (r.addNow && r.addNow.epoch !== c.world.epoch) return refuse(409, 'EpochStarted', [String(r.addNow.epoch)]);
  const plan = planOf(c.world, r.plan);
  c.memory.plan = { plan, fromEpoch: r.fromEpoch };
  let addedNow: PlanChangeAnswer['addedNow'];
  if (r.addNow) {
    let cost = 0n;
    for (const s of r.addNow.services) {
      const before = c.memory.addedNow.get(s.serviceId);
      c.memory.addedNow.set(s.serviceId, { ...s, value: (BigInt(before?.value ?? '0') + BigInt(s.value)).toString() });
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
  // This node's counted value at its stake factor, and every node's: the chain's QueryInferenceScore.
  const weighted = tracWei('0.12');
  const networkWeighted = tracWei('4');
  const lambdaBps = 5_000;
  const byValueBps = bps(counted, networkCounted);
  const byWeightedBps = networkWeighted > 0n ? bps(weighted, networkWeighted) : byValueBps;
  const blendedBps = Math.round(((10_000 - lambdaBps) * byValueBps + lambdaBps * byWeightedBps) / 10_000);
  const pool = BigInt(s.thisEpoch.poolSoFar);
  const reward = (pool * BigInt(blendedBps)) / 10_000n;
  const feeBps = 1_000;
  const operator = (reward * BigInt(feeBps)) / 10_000n;
  const ended = [
    ['663', '31.2', '1.21', 580, '1.8', '0.18', '0.0041'], ['662', '28.4', '1.05', 560, '1.6', '0.16', '0.0038'], ['661', '26.9', '0.92', 410, '1.1', '0.11', '0.0035'],
  ] as const;
  return {
    epoch: world.epoch, endsAt: world.endsAt,
    served: { calls: receiptsOf(s.ledger), ...amount('value', BigInt(s.thisEpoch.servedValue)) },
    landed: { receipts: s.ledger.landed, ...amount('value', BigInt(s.ledger.landedValue)) },
    counted: amount('value', counted),
    pool: amount('value', pool),
    share: {
      lambdaBps, byValueBps, byWeightedBps, blendedBps,
      ...amount('counted', counted), ...amount('networkCounted', networkCounted), ...amount('weighted', weighted), ...amount('networkWeighted', networkWeighted),
    },
    reward: amount('value', reward),
    proved: s.scoredThisEpoch,
    operatorFeeBps: feeBps,
    operator: amount('value', operator),
    delegators: amount('value', reward - operator),
    waiting: { receipts: waitingOf(s.ledger), ...amount('value', BigInt(s.ledger.heldValue)) },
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
  // The gateway checks its caller's access key itself, as the node's gateway does.
  if (id === 'callsRun') return scenario === 'off' ? { status: 503, body: { error: { code: 'MarketplaceOff', message: 'The marketplace is off on this node', type: 'marketplace' } } } : null;
  const on = memory.settings.buying ?? scenario !== 'off';
  if (!on && id !== 'settings') return refuse(503, 'MarketplaceOff');
  if (scenario === 'viewer' && method !== 'GET') return refuse(403, 'NodeAdminRequired');
  if (SELLER_ROUTES.has(id) && !sellingOn(scenario, memory)) return refuse(503, 'MarketplaceOff');
  return null;
}

/** The routes of a selling node: refused as off while selling is. What selling needs, and adding a first service, are not. */
const SELLER_ROUTES = new Set<PendingRouteId>([
  'earnings', 'serviceCheck', 'serviceEdit', 'servicePause', 'serviceResume', 'serviceWithdraw', 'servicePublish', 'landing', 'landingSettings',
]);

const HANDLERS: Record<PendingRouteId, Handler> = {
  status: (c) => ok(status(c)),
  settings: (c) => {
    // Saved to the node config: the running node applies it when it restarts.
    const b = c.body as SettingsRequest;
    const saved: SettingsRequest = { ...c.memory.savedSettings };
    if (typeof b.buying === 'boolean') saved.buying = b.buying;
    if (typeof b.selling === 'boolean') saved.selling = b.selling;
    if (b.tracUsd === null || typeof b.tracUsd === 'number') saved.tracUsd = b.tracUsd;
    c.memory.savedSettings = saved;
    return ok({ ...status(c), restartNeeded: true });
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
  services: (c) => ok({ epoch: c.world.epoch, services: offeringsListed(c.scenario, c.world, c.memory.seller) }),
  serviceAdd: (c) => {
    if (c.scenario === 'edge') return refuse(409, 'NotCoreNode');
    const r = c.body as unknown as AddServiceRequest;
    if (!r?.setup || !Number.isInteger(r.fromEpoch) || r.fromEpoch <= c.world.epoch) return refuse(400, 'InvalidRequest');
    const setup: ServiceSetup = r.setup.kind === 'model' ? { kind: 'model', config: r.setup.config } : r.setup;
    // A pasted backend key stays out of the fixture node's memory: only that one was given is kept.
    // Saved to the node config: the node serves it, and lists it, once it restarts.
    const added = newService(c.scenario, c.world, c.memory.seller, { setup, fromEpoch: r.fromEpoch });
    c.memory.seller.saved.push(added);
    return ok({ ...added, listing: null, waitsForRestart: true, restartNeeded: true });
  },
  serviceEdit: (c) => withService(c, (svc) => {
    const b = c.body as ServiceEdit;
    const edit: ServiceEdit = { ...c.memory.seller.edits.get(svc.serviceId) };
    if (typeof b.tools === 'boolean') edit.tools = b.tools;
    for (const k of ['capacity', 'timeoutMs', 'maxRows', 'maxResultBytes'] as const) if (typeof b[k] === 'number') edit[k] = b[k];
    if (typeof b.baseUrl === 'string') { try { new URL(b.baseUrl); edit.baseUrl = b.baseUrl; } catch { return refuse(400, 'InvalidRequest'); } }
    // Saved to the node config: the running node applies it when it restarts.
    c.memory.seller.edits.set(svc.serviceId, edit);
    return ok({ ...svc, pendingSettings: edit, restartNeeded: true });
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
    // As the node's config check takes them (packages/marketplace/src/config.ts).
    const whole = (v: unknown, min: number) => Number.isInteger(v) && (v as number) >= min;
    const share = typeof b.nearLimitShare === 'number' && b.nearLimitShare >= 0 && b.nearLimitShare <= 1;
    if (!whole(b.landingIntervalMinutes, 1) || !share || !whole(b.stopServingSeconds, 0)) return refuse(400, 'InvalidRequest');
    // Saved to the node config: the running node applies it when it restarts.
    c.memory.seller.savedLanding = { landingIntervalMinutes: b.landingIntervalMinutes!, nearLimitShare: b.nearLimitShare!, stopServingSeconds: b.stopServingSeconds! };
    return ok({ ...landingPage(c.world, c.memory.seller, c.memory.landed), restartNeeded: true });
  },
  wallets: (c) => ok(wallets(c.scenario, c.world)),
  walletAccounts: (c) => ok(walletAccounts(c.world, c.memory.buyer, c.params.owner ?? '')),
  walletGrant: (c) => {
    const b = c.body as Partial<import('./pending-types.js').WalletGrantRequest>;
    if (typeof b.owner !== 'string' || !/^[1-9]\d*$/.test(String(b.maxCostPerEpoch)) || !Number.isInteger(b.expiresAt)) return refuse(400, 'InvalidRequest');
    const prepared = prepareWalletGrant(c.world, c.memory.buyer, c.params.accountId ?? '', { owner: b.owner, maxCostPerEpoch: String(b.maxCostPerEpoch), expiresAt: b.expiresAt! });
    return prepared ? ok(prepared) : refuse(409, 'NotAccountOwner', [c.params.accountId ?? '']);
  },
  statements: (c) => {
    const all = statements(c.scenario, c.world);
    if (!c.memory.extras || !fundedScenario(c.scenario)) return ok(all);
    return ok({ statements: all.statements.map((x) => (x.epoch === c.world.epoch ? statementWithKnowledge(x) : x)) });
  },
  sellers: (c) => {
    const base = fixtureAnswer(c.scenario, { method: 'GET', url: '/api/marketplace/catalog' }, c.nowMs);
    return base?.status === 200 ? ok(sellers(c.world, catalogWith(base.body as CatalogAnswer, c.world, coveredOf(c)))) : base!;
  },
  keyRenew: (c) => {
    const id = c.params.keyId ?? '';
    const base = fixtureAnswer(c.scenario, { method: 'GET', url: '/api/marketplace/keys' }, c.nowMs);
    const key = keysWith(base?.status === 200 ? (base.body as { keys: Key[] }).keys : [], c.memory.calls).find((k) => k.keyId === id);
    if (!key) return refuse(404, 'KeyNotFound', [id]);
    const renew = (c.body as { renewsWithPlan?: unknown }).renewsWithPlan === true;
    c.memory.calls.renew.set(id, renew);
    return ok({ ...key, renewsWithPlan: renew });
  },
  callsRun: (c) => {
    if (!/^Bearer dkgmk_[0-9a-f]{48}$/.test(c.auth)) return { status: 401, body: { error: { code: 'unknown_key', message: 'an access key of this node is needed', type: 'marketplace' } } };
    const serviceId = String((c.body as { service?: unknown }).service ?? '').toLowerCase();
    return runCall(c.world, c.scenario, budgetsNow(c), c.body as Record<string, unknown>, { preferred: preferredOf(c, serviceId) }, c.memory.calls);
  },
  planSchedule: (c) => ok(schedule(c)),
  planChanges: changePlan,
  earnings: (c) => ok(earnings(c)),
};

/**
 * What browsing and calling add to the node's own answers: the catalog's knowledge services and units, sellers'
 * names and fees, the subscriptions after top-ups and changes, calls through the gateway with their route, and keys
 * written into an agent. Null where the sample answer stands.
 */
function callOverlay(c: Pick<Ctx, 'scenario' | 'memory' | 'world' | 'nowMs'>, req: FixtureRequest, method: string, route: string): FixtureAnswer | null {
  const { scenario, memory, world, nowMs } = c;
  if (scenario === 'off') return null;
  const base = () => fixtureAnswer(scenario, req, nowMs);
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (method === 'GET' && route === '/catalog') {
    const b = base();
    return b?.status === 200 ? ok(catalogWith(b.body as CatalogAnswer, world, coveredOf(c))) : b;
  }
  const service = /^\/services\/(0x[0-9a-f]{64})$/.exec(route);
  if (method === 'GET' && service) {
    const detail = callDetail(world, service[1]!, world.storefront, coveredOf(c));
    if (detail) return ok(detail);
    const b = base();
    if (b?.status !== 200) return b;
    const d = b.body as import('./types.js').ServiceDetail;
    const covered = coveredOf(c)(d.serviceId);
    return ok({ ...d, unit: 'token', tools: toolsOf(d.serviceId), sellers: d.sellers.map((x) => storefrontWith(x, world)), ...(covered ? { covered } : {}) });
  }
  if (method === 'GET' && /^\/sellers\/\d+$/.test(route)) {
    const b = base();
    return b?.status === 200 ? ok(storefrontWith(b.body as Storefront, world)) : b;
  }
  if (method === 'GET' && route === '/subscriptions') {
    const b = base();
    return b?.status === 200 ? ok({ subscriptions: subscriptionsNow(c, (b.body as { subscriptions: Subscription[] }).subscriptions) }) : b;
  }
  if (method === 'POST' && /^\/subscriptions\/0x[0-9a-f]{64}\/top-up$/.test(route)) {
    const b = base();
    const s = (b?.body as { subscription?: Subscription } | undefined)?.subscription;
    if (b?.status === 200 && s) memory.calls.subscriptions.set(s.subscriptionId, s);
    return b;
  }
  if (method === 'GET' && route === '/activity' && memory.extras && fundedScenario(scenario)) {
    const b = base();
    if (b?.status !== 200) return b;
    const a = b.body as ActivityAnswer;
    return ok({ calls: [{ callId: txHash(0x6f), at: world.now - 8 * 60, serviceId: I.savedQuery, seller: I.sellerA, keyId: 'dkgmk_1a2b3c4d', units: 1, ...amount('value', tracWei('0.02')), state: 'held' as const }, ...a.calls] });
  }
  if (route === '/keys' && method === 'GET') {
    const b = base();
    return b?.status === 200 ? ok({ keys: keysWith((b.body as { keys: Key[] }).keys, memory.calls) }) : b;
  }
  if (route === '/keys' && method === 'POST' && scenario !== 'viewer' && (body.agentId !== undefined || body.renewsWithPlan !== undefined)) {
    const made = keyFor(body);
    // The node keeps a key without its secret: only this answer carries it.
    const { secret: _secret, ...kept } = made;
    memory.calls.keys.unshift(kept);
    return ok(made);
  }
  const revoke = /^\/keys\/([^/]+)\/revoke$/.exec(route);
  if (method === 'POST' && revoke && scenario !== 'viewer') {
    const id = decodeURIComponent(revoke[1]!);
    const made = memory.calls.keys.find((k) => k.keyId === id);
    memory.calls.revoked.add(id);
    return made ? ok({ ...made, revoked: true }) : null;
  }
  if (method === 'POST' && route === '/v1/chat/completions') {
    const b = base();
    if (b?.status !== 200) return b;
    const named = (body.marketplace as { seller?: unknown } | undefined)?.seller;
    const serviceId = (b.body as ChatCompletion).marketplace.serviceId;
    return ok(chatWithRoute(b.body as ChatCompletion, world, { named: typeof named === 'number' ? named : undefined, preferred: preferredOf(c, serviceId) }, budgetsNow(c), memory.calls));
  }
  return null;
}

/**
 * What the buyer's simulated writes change in the node's own answers: the grants this node gave and the
 * consents it signed, which its account read carries, and the account a browser wallet added it to, in
 * the funding and account reads. The node's own answer to each write stands (null).
 */
function buyerOverlay(scenario: FixtureScenario, memory: FixtureMemory, world: FixtureWorld, req: FixtureRequest, method: string, route: string, nowMs: number): FixtureAnswer | null {
  if (method === 'GET' && (route === '/funding' || route === '/accounts')) {
    const base = fixtureAnswer(scenario, req, nowMs);
    if (base?.status !== 200) return base;
    const added = walletAccountsAdded(memory.buyer);
    if (route === '/funding') {
      const body = base.body as import('./types.js').Funding;
      return ok(fundingWith({ ...body, accounts: accountsWith(world, memory.buyer, body.accounts) }, added));
    }
    const body = accountsAnswerWith(world, memory.buyer, base.body as import('./types.js').AccountsAnswer);
    return ok({ ...body, accounts: [...body.accounts, ...added] });
  }
  if (scenario === 'viewer' || scenario === 'off') return null;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const add = /^\/accounts\/(\d+)\/buyers$/.exec(route);
  if (method === 'POST' && add && typeof b.buyer === 'string' && b.buyer.toLowerCase() !== I.buyerWallet) {
    // As the node: another node's buyer is added only with the consent it signed. The grant keeps its terms, not the signature.
    if (typeof b.buyerSignature !== 'string') return refuse(400, 'ConsentMissing', [b.buyer]);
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
    // What a plan saved from the UI changed in the node's own answers, and the click-through's knowledge budget in its plan.
    if (method === 'GET' && route === '/plan' && scenario !== 'off' && (memory.plan || (memory.extras && fundedScenario(scenario)))) {
      const plan = currentPlan({ scenario, memory, world });
      if (plan) return ok(plan);
    }
    // Land now, simulated: the landing page shows the batch it landed.
    if (method === 'POST' && route === '/seller/land' && sellingOn(scenario, memory)) { memory.landed = true; return null; }
    // The next epoch's price, on every service the node sells, and whether it stands.
    const price = /^\/seller\/offerings\/(0x[0-9a-f]{64})\/price$/.exec(route);
    if (method === 'PUT' && price && scenario !== 'viewer' && scenario !== 'off' && sellingOn(scenario, memory)) {
      const svc = sellerServices(scenario, world, memory.seller).find((s) => s.serviceId === price[1]);
      const b = (req.body ?? {}) as { price?: unknown; standing?: unknown };
      if (!svc) return refuse(404, 'ServiceNotFound', [price[1]!]);
      if (!/^[1-9]\d*$/.test(String(b.price))) return refuse(400, 'InvalidRequest');
      const next = setPrice(svc, { price: String(b.price), standing: b.standing === true });
      memory.seller.services.set(svc.serviceId, next);
      return ok(offeringOf(next));
    }
    // A Core node that started selling from the UI: its seller status, with the services it added.
    if (method === 'GET' && route === '/seller' && notSelling(scenario) && sellingOn(scenario, memory)) return ok(startedSeller(world, memory));
    return callOverlay({ scenario, memory, world, nowMs }, req, method, route) ?? buyerOverlay(scenario, memory, world, req, method, route, nowMs);
  }
  const refused = gate(hit.id, method, scenario, memory);
  if (refused) return refused;
  const auth = Object.entries(req.headers ?? {}).find(([k]) => k.toLowerCase() === 'authorization')?.[1] ?? '';
  return HANDLERS[hit.id]({ scenario, memory, world, params: hit.params, body: (req.body ?? {}) as Body, query: url.searchParams, nowMs, auth });
}
