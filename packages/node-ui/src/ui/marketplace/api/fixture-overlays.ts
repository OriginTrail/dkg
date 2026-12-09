// What the fixture node adds to its sample answers for browsing and calling:
// knowledge services (a saved query and a program) in the catalog, sellers'
// names and fees, a knowledge budget in the click-through's running epoch,
// top-ups and "add it now" that stay, calls to knowledge services through the
// gateway with why each seller was picked, keys made for an agent, and the
// node's local agent integrations those agents are.
import { FIXTURE_IDS, FIXTURE_SECRET, amount, fundedScenario, tracWei, txHash, type FixtureScenario, type FixtureWorld } from './fixtures.js';
import type { Budget, CatalogAnswer, ChatCompletion, Key, Offer, Plan, Service, ServiceDetail, Storefront, Subscription } from './types.js';
import type { CallFacts, CallRunAnswer, RouteReason, RouteStep, SellersAnswer, Statement } from './pending-types.js';

const I = FIXTURE_IDS;
const GRAPH = 'pharma-drug-interactions';
export const QUERY_IRI = `urn:dkg:profile:${GRAPH}:query:interactions-by-compound`;
export const OPERATION_IRI = `urn:dkg:operation:${GRAPH}:interaction-risk`;

/** What simulated buying, calling and key writes keep. */
export interface CallMemory {
  /** Subscriptions as top-ups left them, by id. */
  subscriptions: Map<string, Subscription>;
  /** Keys made with an agent or renewal named, and changes to the sample's. */
  keys: Key[];
  renew: Map<string, boolean>;
  revoked: Set<string>;
  /** The seller each service's calls went to last: the router keeps calling it while it serves. */
  inUse: Map<string, number>;
}

export const freshCallMemory = (): CallMemory => ({ subscriptions: new Map(), keys: [], renew: new Map(), revoked: new Set(), inUse: new Map() });

/** The knowledge services the catalog lists: what each sells, as its offers' definition says. */
export const CALL_FACTS: Record<string, CallFacts> = {
  [I.savedQuery]: {
    kind: 'catalog-query', name: 'Interactions by compound', description: 'Every known interaction of one compound, with its severity and source.',
    contextGraphId: GRAPH, target: QUERY_IRI, parameters: [{ name: 'compound', type: 'string', label: 'Compound', description: 'A compound name, such as aspirin', required: true }],
    limits: { maxRows: 1_000, maxResultBytes: 1_048_576, timeoutMs: 30_000 },
  },
  [I.program]: {
    kind: 'graph-operation', name: 'Interaction risk score', description: 'Scores the interaction risk of a list of compounds from the graph\'s Verifiable Memory.',
    contextGraphId: GRAPH, target: OPERATION_IRI, programIri: 'urn:dkg:program:interaction-risk',
    limits: { maxResultBytes: 1_048_576, timeoutMs: 40_000 },
  },
};

/** Whether each model takes tool calls, as its sellers' quotes say: unknown for one no seller has been quoted on yet. */
const TOOLS: Record<string, boolean | null> = { [I.qwen14b]: true, [I.qwen7b]: true, [I.mistral24b]: false, [I.llama8b]: null };

/** Whether a model takes tool calls, as the catalog and its page say. */
export const toolsOf = (serviceId: string): boolean | null => TOOLS[serviceId] ?? null;

function callOffer(world: FixtureWorld, serviceId: string, seller: number, trac: string): Offer {
  return {
    serviceId, seller, epoch: world.epoch, unit: 'call', ...amount('pricePerUnit', tracWei(trac)), ...amount('nextPricePerUnit', tracWei(trac)),
    provenance: 'weights-pinned', available: true, quotedAt: world.now - 240, measured: { latencyMs: 85, tokensPerSecond: null },
  };
}

function callService(world: FixtureWorld, serviceId: string, offers: Offer[], covered?: { left: string; leftTrac: string }): Service {
  const sorted = [...offers].sort((a, b) => (BigInt(a.pricePerUnit) < BigInt(b.pricePerUnit) ? -1 : 1));
  return {
    serviceId, serviceClass: 'query', label: CALL_FACTS[serviceId]!.target, offers: sorted, unit: 'call', call: CALL_FACTS[serviceId],
    ...amount('priceMin', BigInt(sorted[0]!.pricePerUnit)), ...amount('priceMax', BigInt(sorted[sorted.length - 1]!.pricePerUnit)),
    ...(covered ? { covered } : {}),
  };
}

/** The knowledge services on offer this epoch: this node's saved query, and a program two sellers sell. */
export function callServices(world: FixtureWorld, coveredOf: (serviceId: string) => { left: string; leftTrac: string } | undefined): Service[] {
  return [
    callService(world, I.savedQuery, [callOffer(world, I.savedQuery, I.sellerA, '0.02')], coveredOf(I.savedQuery)),
    callService(world, I.program, [callOffer(world, I.program, I.sellerA, '0.05'), callOffer(world, I.program, I.sellerB, '0.06')], coveredOf(I.program)),
  ];
}

/** The running epoch's knowledge budget the click-through starts with: the saved query, partly used. */
export function knowledgeBudget(index: number): Budget {
  const value = tracWei('0.5');
  const used = tracWei('0.06');
  const held = tracWei('0.02');
  return {
    budgetIndex: index, serviceId: I.savedQuery, serviceClass: 'query', ...amount('value', value), ...amount('maxPricePerUnit', tracWei('0.025')),
    ...amount('used', used), ...amount('held', held), ...amount('left', value - used), ...amount('softCeiling', (value * 95n) / 100n),
  };
}

/** A subscription with the knowledge budget added, its value and cost with it. */
export function withKnowledge(s: Subscription): Subscription {
  if (s.budgets.some((b) => b.serviceId === I.savedQuery)) return s;
  const b = knowledgeBudget(s.budgets.length);
  const value = BigInt(s.value) + BigInt(b.value);
  const cost = BigInt(s.cost) + BigInt(b.value);
  return { ...s, ...amount('value', value), ...amount('cost', cost), budgets: [...s.budgets, b] };
}

/** The running epoch's statement with the knowledge budget's payment, its counted and held calls. */
export function statementWithKnowledge(s: Statement): Statement {
  if (s.lines.some((l) => l.serviceId === I.savedQuery)) return s;
  const add = (name: 'paid' | 'value' | 'counted' | 'held', trac: string) => amount(name, BigInt(s[name]) + tracWei(trac));
  return {
    ...s, ...add('paid', '0.5'), ...add('value', '0.5'), ...add('counted', '0.06'), ...add('held', '0.02'), calls: s.calls + 4,
    lines: [...s.lines, { serviceId: I.savedQuery, seller: I.sellerA, calls: 4, ...amount('counted', tracWei('0.06')), txs: [txHash(0xa4)] }],
  };
}

export function planWithKnowledge(p: Plan): Plan {
  if (p.services.some((s) => s.serviceId === I.savedQuery)) return p;
  return { ...p, services: [...p.services, { serviceId: I.savedQuery, serviceClass: 'query', ...amount('value', tracWei('0.5')), ...amount('maxPricePerUnit', tracWei('0.025')) }] };
}

/** The catalog with its models' units and tools, and the knowledge services. */
export function catalogWith(c: CatalogAnswer, world: FixtureWorld, coveredOf: (serviceId: string) => { left: string; leftTrac: string } | undefined): CatalogAnswer {
  const models = c.services.map((s) => ({ ...s, unit: 'token' as const, tools: toolsOf(s.serviceId), ...(coveredOf(s.serviceId) ? { covered: coveredOf(s.serviceId) } : {}) }));
  return { ...c, services: [...models, ...callServices(world, coveredOf)] };
}

const SELLER_NAMES: Record<number, string> = { [I.sellerA]: 'fixture-core-1', [I.sellerB]: 'hermes-core' };
const FEES: Record<number, number> = { [I.sellerA]: 1_000, [I.sellerB]: 800 };

export function sellers(world: FixtureWorld, catalog: CatalogAnswer): SellersAnswer {
  const ids = [...new Set(catalog.services.flatMap((s) => s.offers.map((o) => o.seller)))].sort((a, b) => a - b);
  return {
    epoch: world.epoch,
    sellers: ids.map((id) => ({
      identityId: id, name: SELLER_NAMES[id] ?? null, thisNode: id === I.sellerA, available: true,
      services: catalog.services.filter((s) => s.offers.some((o) => o.seller === id)).length,
      ...amount('stake', tracWei(id === I.sellerA ? '50000' : '118000')), operatorFeeBps: FEES[id] ?? 1_000,
      ...amount('landedLastEpoch', tracWei(id === I.sellerA ? '1.21' : '2.2')),
    })),
  };
}

export const storefrontWith = (s: Storefront, world: FixtureWorld): Storefront => ({
  ...s, name: SELLER_NAMES[s.identityId] ?? null, operatorFeeBps: FEES[s.identityId] ?? 1_000,
  offers: [...s.offers, ...callServices(world, () => undefined).flatMap((x) => x.offers.filter((o) => o.seller === s.identityId))],
});

/** A knowledge service's own page: its card and its sellers' storefronts. */
export function callDetail(world: FixtureWorld, serviceId: string, storefront: (id: number) => Storefront, coveredOf: (id: string) => { left: string; leftTrac: string } | undefined): ServiceDetail | null {
  const svc = callServices(world, coveredOf).find((s) => s.serviceId === serviceId);
  if (!svc) return null;
  return { ...svc, fx: world.fx, sellers: [...new Set(svc.offers.map((o) => o.seller))].map((id) => storefrontWith(storefront(id), world)) };
}

/** How a call is routed: the seller it names, the one its service's calls went to last, and the plan's preferred seller. */
export interface RouteAsk { named?: number; inUse?: number; preferred?: number }

/**
 * The seller the node's router picks for a call, and its reasons for each seller, in the router's own order
 * (packages/marketplace/src/router.ts): sellers over the cap or not answering are left out; a call that names a
 * seller goes to that one alone; otherwise the rest rank by the seller already in use, the plan's preferred seller,
 * price and latency, and the first is picked, as every sample seller serves once asked.
 */
function routeOf(offers: Offer[], cap: bigint | null, ask: RouteAsk): { seller: number; route: RouteStep[] } | null {
  const leftOut = (o: Offer): RouteReason | null => (cap !== null && BigInt(o.pricePerUnit) > cap ? 'over-cap' : o.available === false ? 'not-answering' : null);
  const key = (o: Offer) => [o.seller === ask.inUse ? 0 : 1, o.seller === ask.preferred ? 0 : 1];
  const ranked = offers.filter((o) => leftOut(o) === null).sort((a, b) => {
    const [ka, kb] = [key(a), key(b)];
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i]! - kb[i]!;
    if (a.pricePerUnit !== b.pricePerUnit) return BigInt(a.pricePerUnit) < BigInt(b.pricePerUnit) ? -1 : 1;
    return (a.measured.latencyMs ?? Infinity) - (b.measured.latencyMs ?? Infinity);
  });
  const pick = ask.named !== undefined ? ranked.find((o) => o.seller === ask.named) : ranked[0];
  if (!pick) return null;
  // What ranked the pick first: the first of the router's keys on which it beats the next seller.
  const why = (): RouteReason => {
    if (ask.named !== undefined) return 'named';
    const next = ranked[1];
    if (!next) return 'only';
    const [kp, kn] = [key(pick), key(next)];
    if (kp[0] !== kn[0]) return 'in-use';
    if (kp[1] !== kn[1]) return 'preferred';
    if (BigInt(pick.pricePerUnit) < BigInt(next.pricePerUnit)) return 'cheapest';
    return (pick.measured.latencyMs ?? Infinity) < (next.measured.latencyMs ?? Infinity) ? 'faster' : 'cheapest';
  };
  const step = (o: Offer, picked: boolean, reason: RouteReason): RouteStep => ({ seller: o.seller, price: o.pricePerUnit, picked, reason });
  return {
    seller: pick.seller,
    route: [step(pick, true, why()), ...offers.filter((o) => o !== pick).map((o) => step(o, false, leftOut(o) ?? (ask.named !== undefined ? 'not-named' : 'ranked-lower')))],
  };
}

/** A chat answer as the gateway sends it, from the seller the router picks, with its reasons for each seller; the pick is kept as in use. */
export function chatWithRoute(answer: ChatCompletion, world: FixtureWorld, ask: RouteAsk, budgets: Budget[], memory: CallMemory): ChatCompletion {
  const serviceId = answer.marketplace.serviceId;
  const cap = budgets.find((b) => b.serviceId === serviceId)?.maxPricePerUnit;
  const routed = routeOf(world.offers[serviceId] ?? [], cap ? BigInt(cap) : null, { ...ask, inUse: memory.inUse.get(serviceId) });
  if (!routed) return answer;
  memory.inUse.set(serviceId, routed.seller);
  const offer = world.offers[serviceId]!.find((o) => o.seller === routed.seller)!;
  const value = BigInt(offer.pricePerUnit) * BigInt(answer.marketplace.units);
  return { ...answer, marketplace: { ...answer.marketplace, seller: routed.seller, ...amount('value', value), route: routed.route } };
}

/** A call to a knowledge service, as the gateway answers it, or the refusal it meets. */
export function runCall(world: FixtureWorld, scenario: FixtureScenario, budgets: Budget[], body: { service?: unknown; inputs?: unknown; marketplace?: unknown }, ask: RouteAsk, memory: CallMemory): { status: number; body: unknown } {
  const serviceId = typeof body.service === 'string' ? body.service.toLowerCase() : '';
  const facts = CALL_FACTS[serviceId];
  const refuse = (status: number, code: string, message: string, more: Record<string, unknown> = {}) => ({ status, body: { error: { code, message, type: 'marketplace' }, ...more } });
  if (!facts) return refuse(404, 'unknown_service', 'no seller offers this call service in this epoch', { serviceId });
  if (!fundedScenario(scenario)) return refuse(402, 'no_subscription', 'no subscription funds this service in this epoch', { serviceId, fork: { fund: true } });
  const budget = budgets.find((b) => b.serviceId === serviceId);
  if (!budget) return refuse(402, 'no_subscription', 'no subscription funds this service in this epoch', { serviceId, fork: { fund: true } });
  if (facts.kind === 'catalog-query' && (typeof body.inputs !== 'object' || body.inputs === null || !String((body.inputs as Record<string, unknown>).compound ?? '').trim())) {
    return refuse(400, 'bad_inputs', 'compound is required');
  }
  if (facts.kind === 'graph-operation' && !Array.isArray(body.inputs)) return refuse(400, 'bad_inputs', 'an operation takes a JSON list of inputs');
  const offers = callServices(world, () => undefined).find((s) => s.serviceId === serviceId)!.offers;
  const named = (body.marketplace as { seller?: unknown } | undefined)?.seller;
  const routed = routeOf(offers, BigInt(budget.maxPricePerUnit), { ...ask, named: typeof named === 'number' ? named : undefined, inUse: memory.inUse.get(serviceId) });
  if (!routed) return refuse(503, 'no_seller', 'no seller serves this service under the cap right now');
  memory.inUse.set(serviceId, routed.seller);
  const price = BigInt(offers.find((o) => o.seller === routed.seller)!.pricePerUnit);
  const left = BigInt(budget.left) - BigInt(budget.held) - price;
  const compound = String((body.inputs as Record<string, unknown>)?.compound ?? '');
  const output = facts.kind === 'catalog-query'
    ? { bindings: [
      { other: 'warfarin', severity: 'major', source: 'urn:dkg:asset:interactions/1189' },
      { other: 'heparin', severity: 'major', source: 'urn:dkg:asset:interactions/1190' },
      { other: 'ibuprofen', severity: 'moderate', source: 'urn:dkg:asset:interactions/1204' },
    ].map((r) => ({ compound, ...r })) }
    : [{ risk: 'high', pairs: Array.isArray(body.inputs) ? body.inputs.length : 0 }];
  const answer: CallRunAnswer = {
    id: txHash(0x71), object: 'call', service: facts.target, kind: facts.kind, output,
    marketplace: { callId: txHash(0x71), serviceId, seller: routed.seller, units: 1, ...amount('value', price), ...amount('budgetLeft', left > 0n ? left : 0n), route: routed.route },
  };
  return { status: 200, body: answer };
}

/** The keys as the node holds them: the sample's with their changes, and those made with an agent. */
export function keysWith(keys: Key[], memory: CallMemory): Key[] {
  const sample = keys.map((k) => ({
    ...k, agent: k.label === 'my-agent' ? { id: 'openclaw', name: 'OpenClaw' } : null,
    // The agent's key was made during onboarding for one epoch's budget: it does not renew with the plan until changed.
    renewsWithPlan: memory.renew.get(k.keyId) ?? false,
    revoked: k.revoked || memory.revoked.has(k.keyId),
  }));
  return [...memory.keys.map((k) => ({ ...k, revoked: memory.revoked.has(k.keyId), renewsWithPlan: memory.renew.get(k.keyId) ?? k.renewsWithPlan })), ...sample];
}

let keyN = 0;

/** A key made with an agent or a renewal named: its secret is answered as for any key, to paste into the agent's settings. */
export function keyFor(body: Record<string, unknown>): Key & { secret: string } {
  keyN += 1;
  const keyId = `dkgmk_${(0xa0 + keyN).toString(16)}${'0'.repeat(14)}`.slice(0, 22);
  return {
    keyId, label: String(body.label ?? 'key'), budget: String(body.budget ?? '0'), spent: '0', reserved: '0',
    services: (body.services as string[] | null | undefined) ?? null, rps: Number(body.rps ?? 5), expiresAt: (body.expiresAt as number | null | undefined) ?? null,
    revoked: false, lastUsedAt: null, renewsWithPlan: body.renewsWithPlan === true, secret: FIXTURE_SECRET,
    agent: LOCAL_INTEGRATIONS.filter((i) => i.id === body.agentId).map((i) => ({ id: i.id, name: i.name }))[0] ?? null,
  };
}

/**
 * The node's local agent integrations, as `GET /api/local-agent-integrations` lists them: two agents set up on this
 * node, which a key can be made for. Neither offers chat here, so the shell reads nothing more of them.
 */
export const LOCAL_INTEGRATIONS = [
  { id: 'openclaw', name: 'OpenClaw', description: 'Connect a local OpenClaw agent through the DKG node.', enabled: true, capabilities: { localChat: false, connectFromUi: false }, runtime: { status: 'configured' } },
  { id: 'hermes', name: 'Hermes', description: 'Connect a local Hermes agent through the DKG node.', enabled: true, capabilities: { localChat: false, connectFromUi: false }, runtime: { status: 'configured' } },
];
