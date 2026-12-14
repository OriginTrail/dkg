// The fixture node as a seller: what selling needs, the services it sells
// (models, a saved query and a Graph Computer program), the graphs it could
// sell from, test calls, landing and its wallets. Simulated changes live in
// the seller part of the fixture node's memory. Addresses, hashes and ids are
// synthetic.
import { FIXTURE_IDS, amount, hex, microWei, notSelling, tracWei, txHash, type FixtureScenario, type FixtureWorld } from './fixtures.js';
import type {
  AddServiceRequest, LandingPage, LandingSettings, NodeWallet, OperationalWallet, Readiness, ReceiptStates, SellableAnswer, SellerService, ServiceEdit,
  ServiceSetup, TestCallRequest, TestCallResult, WalletsAnswer,
} from './pending-types.js';
import { waitingOf } from './pending-types.js';
import { canPayOffer } from '../parts/wallets.js';
import type { NextPriceRequest, Offering } from './types.js';

/** The node's own landing defaults (packages/marketplace: landing.ts, seller.ts). */
const DEFAULT_LANDING: LandingSettings = { landingIntervalMinutes: 120, nearLimitShare: 0.5, stopServingSeconds: 180 };

const I = FIXTURE_IDS;
const GRAPH = 'pharma-drug-interactions';
const QUERY_IRI = `urn:dkg:profile:${GRAPH}:query:interactions-by-compound`;
const OPERATION_IRI = `urn:dkg:operation:${GRAPH}:interaction-risk`;

/** What simulated writes changed on the selling side. */
export interface SellerMemory {
  /** Services as the operator changed them, and the ones added, by id. */
  services: Map<string, SellerService>;
  added: string[];
  landing: LandingSettings | null;
  /** Selling turned on by adding a first service. */
  started: boolean;
  /**
   * What writes saved to the node config that the running node applies only once it restarts: services added, the
   * settings of services, and the landing settings.
   */
  saved: SellerService[];
  edits: Map<string, ServiceEdit>;
  savedLanding: LandingSettings | null;
}

export const freshSellerMemory = (): SellerMemory => ({ services: new Map(), added: [], landing: null, started: false, saved: [], edits: new Map(), savedLanding: null });

/** Whether the seller's config holds changes the running node has not applied. */
export const sellerRestartNeeded = (m: SellerMemory): boolean => m.saved.length > 0 || m.edits.size > 0 || m.savedLanding !== null;

/** A service's settings with a saved edit applied, as the node holds them once it restarts. */
export function withEdit(s: SellerService, e: ServiceEdit): SellerService {
  const { pendingSettings: _saved, ...next } = s;
  if (typeof e.tools === 'boolean') next.tools = e.tools;
  for (const k of ['capacity', 'timeoutMs', 'maxRows', 'maxResultBytes'] as const) if (typeof e[k] === 'number') next[k] = e[k];
  if (typeof e.baseUrl === 'string') next.backend = { ...s.backend, host: hostOf(e.baseUrl) };
  return next;
}

/** The seller's side of a restart: what was saved to the config, applied. */
export function restartSeller(memory: SellerMemory, scenario: FixtureScenario, world: FixtureWorld): void {
  for (const [id, e] of memory.edits) {
    const s = sellerServices(scenario, world, memory).find((x) => x.serviceId === id);
    if (s) memory.services.set(id, withEdit(s, e));
  }
  for (const s of memory.saved) keepService(memory, s);
  if (memory.savedLanding) memory.landing = memory.savedLanding;
  memory.saved = []; memory.edits = new Map(); memory.savedLanding = null;
}

/** What one offer costs to publish or extend, from an operational wallet that holds it. */
const OFFER_COST = tracWei('0.4');

/** The operational wallets: the best-funded holds a little TRAC in most scenarios, none for a node that does not sell yet. */
function operationalWallets(scenario: FixtureScenario): OperationalWallet[] {
  const w = (address: string, eth: string, trac: bigint): OperationalWallet => ({ address, ...amount('eth', tracWei(eth)), ethEther: eth, ...amount('trac', trac) });
  return [w(I.sellerWallet, '0.042', scenario === 'starting' ? 0n : tracWei('0.1')), w(I.nodeWallet, '0.006', 0n)];
}

/** About how many landing batches the operational wallets' ETH covers at this epoch's gas. */
const BATCHES = 114;

function service(world: FixtureWorld, s: Partial<SellerService> & Pick<SellerService, 'serviceId' | 'kind' | 'name' | 'target' | 'unit' | 'price' | 'nextPrice'>): SellerService {
  return {
    listing: null, paused: false, backend: { state: 'up', host: 'gpu-1.local', checkedAt: world.now - 120, lastAnsweredAt: world.now - 120 },
    capacity: 4, standing: true, others: [], demand: { calls: 0, buyers: 0 }, offer: null,
    ...s,
    ...amount('price', BigInt(s.price)), ...amount('nextPrice', BigInt(s.nextPrice)),
  };
}

/** The services the fixture node sells before anything is changed. */
function sampleServices(world: FixtureWorld): SellerService[] {
  const e = world.epoch;
  const offer = (ka: string, until: number) => ({ kaId: ka, validUntilEpoch: until, signedAt: world.now - 26 * 3_600 });
  return [
    service(world, {
      serviceId: I.qwen14b, kind: 'model', name: 'qwen2.5-14b-instruct', target: world.labels[I.qwen14b]!, unit: 'token',
      listing: { listed: true, kaId: '81', validUntilEpoch: e + 2, withdrawn: false }, tools: true, provenance: 'weights-pinned',
      price: microWei('0.6').toString(), nextPrice: microWei('0.6').toString(),
      others: [{ seller: I.sellerB, ...amount('price', microWei('0.7')) }], demand: { calls: 268, buyers: 3 }, offer: offer('81', e + 2),
    }),
    service(world, {
      serviceId: I.qwen7b, kind: 'model', name: 'qwen2.5-7b-instruct', target: world.labels[I.qwen7b]!, unit: 'token',
      listing: { listed: false, problem: 'no-trac', retryAt: world.now + 15 * 60, message: 'No operational wallet has enough funds to publish to Verifiable Memory' },
      tools: true, provenance: 'weights-pinned', price: microWei('0.3').toString(), nextPrice: microWei('0.32').toString(),
      others: [{ seller: I.sellerB, ...amount('price', microWei('0.35')) }],
    }),
    service(world, {
      serviceId: I.mistral24b, kind: 'model', name: 'mistral-small-24b-instruct', target: world.labels[I.mistral24b]!, unit: 'token',
      listing: { listed: true, kaId: '83', validUntilEpoch: e + 1, withdrawn: false }, paused: true, tools: false, provenance: 'upstream-claimed',
      backend: { state: 'down', host: 'gpu-2.local', checkedAt: world.now - 300, lastAnsweredAt: world.now - 2 * 3_600 },
      price: microWei('3.3').toString(), nextPrice: microWei('3.0').toString(), standing: false, offer: offer('83', e + 1),
    }),
    service(world, {
      serviceId: I.savedQuery, kind: 'catalog-query', name: 'Interactions by compound', target: QUERY_IRI, unit: 'call',
      description: 'Every known interaction of one compound, with its severity and source.',
      listing: { listed: true, kaId: '91', validUntilEpoch: e + 2, withdrawn: false }, contextGraphId: GRAPH,
      parameters: [{ name: 'compound', type: 'string', label: 'Compound', required: true }],
      backend: { state: 'up', host: 'this node', checkedAt: world.now - 120, lastAnsweredAt: world.now - 120 },
      capacity: 2, timeoutMs: 30_000, maxRows: 1_000, maxResultBytes: 1_048_576,
      price: tracWei('0.02').toString(), nextPrice: tracWei('0.02').toString(), demand: { calls: 41, buyers: 2 }, offer: offer('91', e + 2),
    }),
    service(world, {
      serviceId: I.program, kind: 'graph-operation', name: 'Interaction risk score', target: OPERATION_IRI, unit: 'call',
      description: 'Scores the interaction risk of a list of compounds from the graph\'s Verifiable Memory.',
      listing: { listed: true, kaId: '92', validUntilEpoch: e + 2, withdrawn: false }, contextGraphId: GRAPH, invokeAs: I.nodeWallet,
      backend: { state: 'up', host: 'this node', checkedAt: world.now - 120, lastAnsweredAt: world.now - 120 },
      capacity: 2, timeoutMs: 40_000, maxResultBytes: 1_048_576,
      price: tracWei('0.05').toString(), nextPrice: tracWei('0.05').toString(),
      others: [{ seller: I.sellerB, ...amount('price', tracWei('0.06')) }], demand: { calls: 12, buyers: 1 }, offer: offer('92', e + 2),
    }),
  ];
}

/** The services as the node holds them now: the sample's (none for a node that does not sell yet), changed and added. */
export function sellerServices(scenario: FixtureScenario, world: FixtureWorld, memory: SellerMemory): SellerService[] {
  const base = notSelling(scenario) ? [] : sampleServices(world);
  const all = [...base.map((s) => memory.services.get(s.serviceId) ?? s), ...memory.added.map((id) => memory.services.get(id)!)];
  return all;
}

/** The services as `GET /seller/offerings` lists them: those served, with their saved settings, and those saved to serve after a restart. */
export function offeringsListed(scenario: FixtureScenario, world: FixtureWorld, memory: SellerMemory): SellerService[] {
  const served = sellerServices(scenario, world, memory).map((s) => (memory.edits.has(s.serviceId) ? { ...s, pendingSettings: memory.edits.get(s.serviceId) } : s));
  return [...served, ...memory.saved.map((s) => ({ ...s, listing: null, waitsForRestart: true }))];
}

export function readiness(scenario: FixtureScenario, world: FixtureWorld, memory: SellerMemory, sellingOn: boolean): Readiness {
  const edge = scenario === 'edge';
  return {
    epoch: world.epoch, role: edge ? 'edge' : 'core', identityId: edge ? null : I.sellerA, selling: sellingOn,
    ...amount('stake', edge ? 0n : tracWei('50000')), ...amount('minimumStake', tracWei('50000')),
    shardingTable: !edge, graph: edge ? null : { id: 'testnet-marketplace', admitted: true },
    operational: { wallets: operationalWallets(scenario), batches: BATCHES },
    ...amount('offerCost', OFFER_COST),
    services: sellerServices(scenario, world, memory).length + memory.saved.length,
    proved: !notSelling(scenario),
    stakingUrl: null,
  };
}

export function sellable(): SellableAnswer {
  const p = (name: string) => [{ name, type: 'string', label: name[0]!.toUpperCase() + name.slice(1), required: true }];
  return {
    graphs: [
      {
        id: GRAPH, name: 'Pharma drug interactions', access: 'public', ownedByThisNode: true,
        queries: [
          { iri: QUERY_IRI, name: 'Interactions by compound', description: 'Every known interaction of one compound, with its severity and source.', parameters: p('compound'), select: true, view: 'verifiable-memory' },
          { iri: `urn:dkg:profile:${GRAPH}:query:compounds-by-class`, name: 'Compounds by class', description: 'The compounds of one drug class.', parameters: p('class'), select: true, view: 'verifiable-memory' },
          { iri: `urn:dkg:profile:${GRAPH}:query:trial-summary`, name: 'Trial summary', description: 'Builds a summary graph of a trial.', parameters: p('trial'), select: false, view: 'verifiable-memory' },
          { iri: `urn:dkg:profile:${GRAPH}:query:draft-notes`, name: 'Draft notes', description: 'Notes not published yet.', parameters: [], select: true, view: 'shared-working-memory' },
        ],
        operations: [
          { iri: OPERATION_IRI, name: 'Interaction risk score', description: 'Scores the interaction risk of a list of compounds.', programIri: 'urn:dkg:program:interaction-risk', sourceHash: hex('7a', 32), invokeAs: [I.nodeWallet], timeoutMs: 30_000, tools: [] },
          { iri: `urn:dkg:operation:${GRAPH}:batch-screen`, name: 'Batch screen', description: 'Screens a batch of compound pairs at once.', programIri: 'urn:dkg:program:batch-screen', sourceHash: hex('7b', 32), invokeAs: [I.nodeWallet], timeoutMs: 30_000, tools: ['llm'] },
        ],
      },
      {
        id: 'clinical-trials', name: 'Clinical trials', access: 'private', ownedByThisNode: false,
        queries: [{ iri: 'urn:dkg:profile:clinical-trials:query:enrolment', name: 'Enrolment by site', parameters: p('site'), select: true, view: 'verifiable-memory' }],
        operations: [],
      },
      {
        id: 'supply-chain-eu', name: 'EU supply chain', access: 'public', ownedByThisNode: false,
        queries: [{ iri: 'urn:dkg:profile:supply-chain-eu:query:shipments-by-port', name: 'Shipments by port', description: 'Shipments that passed one port, with their dates.', parameters: p('port'), select: true, view: 'verifiable-memory' }],
        operations: [],
      },
    ],
  };
}

export function testCall(r: TestCallRequest): TestCallResult {
  const s = r.setup;
  if (s.kind === 'model') {
    let host = '';
    try { host = new URL(s.config.backend.baseUrl).hostname; } catch { return { ok: false, latencyMs: 0, sample: '', size: {}, problem: 'The backend address is not a URL.' }; }
    if (host.includes('down')) return { ok: false, latencyMs: 30_000, sample: '', size: {}, problem: 'The backend did not answer within 30 s.' };
    return { ok: true, latencyMs: 412, sample: 'A knowledge graph links facts as nodes and edges, so an answer can cite where each fact came from.', size: { tokens: 38 } };
  }
  if (s.kind === 'catalog-query') return { ok: true, latencyMs: 85, sample: 'aspirin, warfarin: major · ibuprofen, warfarin: moderate · aspirin, heparin: major', size: { rows: 3, bytes: 612 } };
  return { ok: true, latencyMs: 1_840, sample: '{"risk":"high","pairs":2}', size: { bytes: 26 } };
}

let nextId = 0x60;

/** The service a request adds, as the node will hold it once it applies the config: nothing is kept here. */
export function newService(scenario: FixtureScenario, world: FixtureWorld, memory: SellerMemory, r: AddServiceRequest): SellerService {
  const s: ServiceSetup = r.setup;
  const serviceId = hex((nextId++ % 0xff).toString(16).padStart(2, '0'), 32);
  const funded = canPayOffer(operationalWallets(scenario), OFFER_COST);
  const listing = funded
    ? { listed: true, kaId: String(100 + memory.added.length + memory.saved.length), validUntilEpoch: r.fromEpoch + 1, withdrawn: false }
    : { listed: false, problem: 'no-trac' as const, retryAt: world.now + 15 * 60, message: 'No operational wallet has enough funds to publish to Verifiable Memory' };
  const base = { serviceId, listing, price: s.config.pricePerUnit, nextPrice: s.config.pricePerUnit, demand: { calls: 0, buyers: 0 } };
  const added = s.kind === 'model'
    ? service(world, {
      ...base, kind: 'model', name: s.config.model.slice(s.config.model.lastIndexOf(':') + 1), target: s.config.model, unit: 'token',
      tools: s.config.tools, provenance: s.config.provenance, capacity: s.config.capacity ?? 4,
      backend: { state: 'up', host: hostOf(s.config.backend.baseUrl), checkedAt: world.now, lastAnsweredAt: world.now },
    })
    : service(world, {
      ...base, kind: s.kind, unit: 'call', contextGraphId: s.config.contextGraphId,
      name: s.kind === 'catalog-query' ? nameOfIri(s.config.query) : nameOfIri(s.config.operationIri),
      target: s.kind === 'catalog-query' ? s.config.query : s.config.operationIri,
      ...(s.kind === 'graph-operation' ? { invokeAs: s.config.invokeAs } : { maxRows: s.config.maxRows ?? 1_000 }),
      capacity: s.config.capacity ?? 2, timeoutMs: s.config.timeoutMs ?? (s.kind === 'graph-operation' ? 40_000 : 30_000), maxResultBytes: s.config.maxResultBytes ?? 1_048_576,
      backend: { state: 'up', host: 'this node', checkedAt: world.now, lastAnsweredAt: world.now },
    });
  return added;
}

/** A service the node now serves: kept, and selling started with it. */
export function keepService(memory: SellerMemory, added: SellerService): void {
  memory.services.set(added.serviceId, added);
  memory.added.push(added.serviceId);
  memory.started = true;
}

const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };
/** `interactions-by-compound` → `Interactions by compound`: a name for an IRI the sample has no name for. */
function nameOfIri(iri: string): string {
  const slug = iri.slice(iri.lastIndexOf(':') + 1).replace(/-/g, ' ');
  return slug ? slug[0]!.toUpperCase() + slug.slice(1) : iri;
}

/** The next epoch's price, kept for every epoch after it too when it stands. */
export function setPrice(s: SellerService, r: NextPriceRequest): SellerService {
  return { ...s, ...amount('nextPrice', BigInt(r.price)), standing: r.standing === true };
}

/** A service as the price route answers it: the node's offering, with whether its next price stands. */
export function offeringOf(s: SellerService): Offering {
  return {
    serviceId: s.serviceId, connector: s.backend.state, ...amount('price', BigInt(s.price)), ...amount('nextPrice', BigInt(s.nextPrice)), listing: s.listing, standing: s.standing,
  };
}

export function landingPage(world: FixtureWorld, memory: SellerMemory, landedNow: boolean): LandingPage {
  const st = world.sellerStatus;
  const batches = st.batches.map((b) => ({ ...b, reverted: false }));
  batches.push({ tx: txHash(0xbe), at: world.now - 400 * 60, items: 96, ...amount('value', tracWei('0.05')), ...amount('counted', 0n), gasUsed: 61_000, reverted: true });
  if (landedNow) batches.unshift({ ...world.landNow.batches[0]!, reverted: false });
  const l = st.ledger;
  // Land now, simulated, lands every receipt that waits: those not sent yet and those on their way.
  const waiting = landedNow ? 0 : waitingOf(l);
  const receipts: ReceiptStates = landedNow
    ? { served: 0, sent: 0, landed: l.landed + waitingOf(l), refused: l.refused, missed: l.missed }
    : { served: l.served, sent: l.sent, landed: l.landed, refused: l.refused, missed: l.missed };
  return {
    epoch: world.epoch, endsAt: world.endsAt,
    waiting: { receipts: waiting, ...amount('value', landedNow ? 0n : BigInt(l.heldValue)) },
    nextLandingAt: st.nextLandingAt, proved: st.scoredThisEpoch,
    gas: { wallets: 2, ...amount('eth', tracWei('0.048')), ethEther: '0.048', batches: BATCHES },
    thisEpoch: {
      receipts,
      landed: { ...amount('value', BigInt(l.landedValue)), batches: st.batches.length + (landedNow ? 1 : 0) },
      counted: amount('value', BigInt(l.counted)),
    },
    batches, explorer: 'https://base-sepolia.blockscout.com',
    settings: memory.landing ?? DEFAULT_LANDING,
    ...(memory.savedLanding ? { pendingSettings: memory.savedLanding } : {}),
    lastLanding: landedNow
      ? { sent: world.landNow.batches.map((b) => ({ txHash: b.tx, items: b.items, value: b.value, valueTrac: b.valueTrac, counted: b.counted, countedTrac: b.countedTrac })), refused: 0, waiting: false }
      : st.lastLanding,
  };
}

export function wallets(scenario: FixtureScenario, world: FixtureWorld): WalletsAnswer {
  const w = (address: string, roles: NodeWallet['roles'], trac: bigint, eth: string): NodeWallet => ({ address, roles, ...amount('trac', trac), ...amount('eth', tracWei(eth)), ethEther: eth });
  const buyer = w(I.buyerWallet, ['buyer'], BigInt(world.funding.buyerWallet.trac), world.funding.buyerWallet.ethEther);
  if (scenario === 'edge') return { wallets: [buyer, w(I.ownerWallet, ['admin'], 0n, '0.01')] };
  const operational = operationalWallets(scenario).map((o) => w(o.address, ['operational'], BigInt(o.trac), o.ethEther));
  // A node whose plan ended pays its plan from one of its operational wallets, which the page warns about.
  if (scenario === 'ended') return { wallets: [operational[0]!, { ...buyer, roles: ['buyer', 'operational'] }, w(I.ownerWallet, ['admin'], 0n, '0.01')] };
  return { wallets: [...operational, buyer, w(I.ownerWallet, ['admin'], 0n, '0.01'), w(I.publisherWallet, ['publisher'], 0n, '0.004')] };
}

