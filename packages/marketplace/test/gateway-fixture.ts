import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, marketplaceChainOf } from '@origintrail-official/dkg-chain';
import {
  AccessKeys,
  BUYER_LEDGER_FILE,
  Buyer,
  BuyerStore,
  Gateway,
  Router,
  Seller,
  decodeMessage,
  encodeMessage,
  serviceIdOf,
  signServiceOffer,
  type AccessKey,
  type Connector,
  type GatewayAnswer,
  type GatewayDeps,
  type QuoteResponse,
  type SellerDeps,
  type ServeRequest,
  type ServeResponse,
  type ServiceOffer,
} from '../src/index.js';

const NODE = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const MODEL = 'urn:test:model:gateway';
const SERVICE = serviceIdOf(MODEL);
const PRICE = 10n;
const CHAT = { model: MODEL, messages: [{ role: 'user', content: 'synthetic question' }], max_tokens: 20 };

const body = (a: GatewayAnswer) => a.body as any;
export { NODE, MODEL, SERVICE, CHAT, body };

export async function createGatewayFixture() {
  const mock = new MockChainAdapter('mock:31337', NODE.address);
  mock.setMockACKSigner(NODE);
  const chain = marketplaceChainOf(mock)!;
  /** The same chain as the gateway reads it, for a test that has it read in another way than the seller does. */
  const gatewayChain: typeof chain = Object.create(chain);
  const dir = await mkdtemp(join(tmpdir(), 'marketplace-gateway-'));
  async function close() {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
  let seller: Seller;
  let router: Router;
  let gateway: Gateway;
  let gatewayDeps: GatewayDeps;
  let keys: AccessKeys;
  let offers: ServiceOffer[];
  function useOffer(offer: ServiceOffer): void { offers = [offer]; }
  const behavior: {
    tamper?: (answer: ServeResponse) => ServeResponse;
    /** The seller's quote as the router gets it, for one that says something else. */
    quoted?: (quote: QuoteResponse) => unknown;
    /** What stands between a call sent and the seller, which `serve` has answer it. */
    carry?: (message: ServeRequest, serve: () => Promise<ServeResponse>) => Promise<ServeResponse>;
    reachable: boolean;
  } = { reachable: true };
  let caller: { key: AccessKey };
  const call = (chat: unknown = CHAT, g: Gateway = gateway) => g.chatCompletion(caller, chat);
  const callerWith = async (budget: bigint, label = 'another-agent') =>
    ({ key: (await keys.make({ label, budget, services: null, rps: 1_000, expiresAt: null }, 0)).key });

  const backend: Connector = { kind: 'openai', complete: async () => ({ content: 'synthetic answer', promptTokens: 7, completionTokens: 5 }) };
  /** The ledger's records of one kind, oldest first. */
  const ledgerLines = async (type: string) => (await readFile(join(dir, 'buyer', BUYER_LEDGER_FILE), 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
    .filter((e) => e.type === type);

  async function setUp(value = 10n ** 6n, models: string[] = [MODEL], over: { turns?: GatewayDeps['turns']; seller?: Partial<SellerDeps> } = {}): Promise<void> {
    // One mock chain for both ends: the node's wallet buys, and its identity sells.
    await mock.ensureProfile();
    const buyer = new Buyer({ chain, store: new BuyerStore(join(dir, 'buyer')), config: { enabled: true, buyerWallet: NODE.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
    const { epoch } = await chain.getEpochTimes();
    await buyer.fund({ epoch, source: { kind: 'wallet' }, services: models.map((m) => ({ serviceId: serviceIdOf(m), serviceClass: 1, value, maxPricePerUnit: 100n })) });
    seller = new Seller({
      chain, dir: join(dir, 'seller'), signer: NODE.address, peerId: 'seller-peer', stopServingSeconds: 180, tickSeconds: 300,
      services: models.map((m) => ({ model: m, serviceId: serviceIdOf(m), pricePerUnit: PRICE, capacity: null, provenance: 'upstream-claimed' as const, connector: backend })),
      ...over.seller,
    });
    await seller.load();
    await seller.tick();
    const domain = (await chain.getMarketplaceContracts()).requestDomain;
    offers = await Promise.all(models.map((m) => signServiceOffer(chain, NODE.address, domain, {
      seller: seller.gate.identityId, serviceId: serviceIdOf(m), serviceClass: 1, unit: 'token', model: m, provenance: 'upstream-claimed',
      capacity: null, peerId: 'seller-peer', pricePerUnit: PRICE, priceEpoch: epoch, validUntilEpoch: epoch + 12, withdrawn: false, signedAt: 1,
    })));
    router = newRouter();
    keys = new AccessKeys(join(dir, 'buyer'));
    gatewayDeps = {
      chain: gatewayChain, buyerWallet: NODE.address, store: buyer.store, router, keys,
      send: async (_peer, payload) => {
        if (!behavior.reachable) throw new Error('unreachable');
        const message = decodeMessage(payload) as ServeRequest;
        const serve = () => seller.serve(message) as Promise<ServeResponse>;
        const answer = await (behavior.carry ? behavior.carry(message, serve) : serve());
        return encodeMessage(behavior.tamper ? behavior.tamper(answer) : answer);
      },
      modelOf: async (serviceId) => offers.find((o) => o.serviceId === serviceId)?.model,
      ...(over.turns ? { turns: over.turns } : {}),
    };
    gateway = new Gateway(gatewayDeps);
    await gateway.load();
    caller = { key: (await keys.make({ label: 'test-agent', budget: 10n ** 30n, services: null, rps: 1_000, expiresAt: null }, 0)).key };
  }

  /** The chain's time 31 seconds on, past the seller's margin for receipts just completed. */
  function laterBy(seconds: number): void {
    const real = chain.getEpochTimes.bind(chain);
    vi.spyOn(chain, 'getEpochTimes').mockImplementation(async () => {
      const t = await real();
      return { ...t, now: t.now + seconds };
    });
  }
  const newRouter = () => new Router({
    chain,
    offers: async () => offers,
    quote: async (_peer, services) => {
      if (!behavior.reachable) throw new Error('unreachable');
      const quote = await seller.quote({ services }) as QuoteResponse;
      return behavior.quoted ? behavior.quoted(quote) : quote;
    },
  });
  /** The gateway and its keys read back from disk, and a router that knows no seller yet: a restart. The calls running are the old one's. */
  async function restart(): Promise<void> {
    keys = new AccessKeys(join(dir, 'buyer'));
    router = newRouter();
    gatewayDeps = { ...gatewayDeps, keys, router };
    gateway = new Gateway(gatewayDeps);
    await gateway.load();
  }
  async function landAll(): Promise<void> {
    seller.lander.landNow();
    expect(await seller.lander.tick()).toMatchObject({ sent: [expect.anything()] });
  }

  return {
    dir, mock, chain, gatewayChain, behavior, call, callerWith, ledgerLines, setUp, laterBy, landAll, restart, useOffer, close,
    get seller() { return seller; },
    get router() { return router; },
    get gateway() { return gateway; },
    get gatewayDeps() { return gatewayDeps; },
    get keys() { return keys; },
    get offers() { return offers; },
    get caller() { return caller; },
  };
}
