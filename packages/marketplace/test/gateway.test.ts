// SPDX-License-Identifier: Apache-2.0
/**
 * The buyer's gateway, router and access keys against MockChainAdapter, with
 * the real seller in the same process as the far end (`send` calls it), and a
 * stub backend: a call through to its receipt, the soft ceiling, the boundary,
 * a bad receipt taking its seller out of routing, the router's order and its
 * memory, the sellers pinned for a call's epoch and the seller it stays with
 * across epochs, the keys' scopes, and what landed: the held value at the gateway's
 * tick, reconciliation, and an ended epoch made final.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  MockChainAdapter,
  hashQueryInferenceReceipt,
  marketplaceChainOf,
  requestDomain,
  subscriptionIdOf,
  type MarketplaceChainAdapter,
  type MarketplaceContracts,
  type MarketplaceDomain,
} from '@origintrail-official/dkg-chain';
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
  SIGNER_TTL_MS,
  UNREACHABLE_MS,
  hashServiceOffer,
  parseStoredPlan,
  pinnedFromPlan,
  receiptFromWire,
  serviceIdOf,
  signServiceOffer,
  type Connector,
  type AccessKey,
  type GatewayAnswer,
  type GatewayDeps,
  type RouterDeps,
  type ServeResponse,
  type ServiceOffer,
} from '../src/index.js';

const NODE = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const MODEL = 'urn:test:model:gateway';
const SERVICE = serviceIdOf(MODEL);
const PRICE = 10n;
const CHAT = { model: MODEL, messages: [{ role: 'user', content: 'synthetic question' }], max_tokens: 20 };

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let seller: Seller;
let router: Router;
let gateway: Gateway;
let gatewayDeps: GatewayDeps;
let keys: AccessKeys;
let offers: ServiceOffer[];
function assertModelResponse(answer: Awaited<ReturnType<Seller['serve']>>): asserts answer is ServeResponse {
  if (answer.ok && 'kind' in answer.result) throw new Error('Expected a model response in the chat fixture');
}

let tamper: ((answer: ServeResponse) => ServeResponse) | undefined;
let reachable: boolean;
let DOMAIN: MarketplaceDomain | undefined;
let caller: { key: AccessKey };
const call = (chat: unknown = CHAT, g: Gateway = gateway) => g.chatCompletion(caller, chat);

const backend: Connector = { kind: 'openai', complete: async () => ({ content: 'synthetic answer', promptTokens: 7, completionTokens: 5 }) };
const body = (a: GatewayAnswer) => a.body as any;
/** The ledger's records of one kind, oldest first. */
const ledgerLines = async (type: string) => (await readFile(join(dir, 'buyer', BUYER_LEDGER_FILE), 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
  .filter((e) => e.type === type);

async function setUp(value = 10n ** 6n, models: string[] = [MODEL]): Promise<void> {
  // One mock chain for both ends: the node's wallet buys, and its identity sells.
  await mock.ensureProfile();
  const buyer = new Buyer({ chain, store: new BuyerStore(join(dir, 'buyer')), config: { enabled: true, buyerWallet: NODE.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  const { epoch } = await chain.getEpochTimes();
  await buyer.fund({ epoch, source: { kind: 'wallet' }, services: models.map((m) => ({ serviceId: serviceIdOf(m), serviceClass: 1, value, maxPricePerUnit: 100n })) });
  seller = new Seller({
    chain, dir: join(dir, 'seller'), signer: NODE.address, peerId: 'seller-peer', stopServingSeconds: 180, tickSeconds: 300,
    services: models.map((m) => ({ model: m, serviceId: serviceIdOf(m), pricePerUnit: PRICE, capacity: null, provenance: 'upstream-claimed' as const, connector: backend })),
  });
  await seller.load();
  await seller.tick();
  const domain = (await chain.getMarketplaceContracts()).requestDomain;
  offers = await Promise.all(models.map((m) => signServiceOffer(chain, NODE.address, domain, {
    seller: seller.gate.identityId, serviceId: serviceIdOf(m), serviceClass: 1, unit: 'token', model: m, provenance: 'upstream-claimed',
    capacity: null, peerId: 'seller-peer', pricePerUnit: PRICE, priceEpoch: epoch, validUntilEpoch: epoch + 12, withdrawn: false, signedAt: 1,
  })));
  router = new Router({
    chain,
    offers: async () => offers,
    quote: async (_peer, services) => {
      if (!reachable) throw new Error('unreachable');
      return seller.quote({ services });
    },
  });
  keys = new AccessKeys(join(dir, 'buyer'));
  gatewayDeps = {
    chain, buyerWallet: NODE.address, store: buyer.store, router, keys,
    send: async (_peer, payload) => {
      if (!reachable) throw new Error('unreachable');
      const answer = await seller.serve(decodeMessage(payload), 'buyer-peer');
      assertModelResponse(answer);
      return encodeMessage(tamper ? tamper(answer) : answer);
    },
    modelOf: async (serviceId) => offers.find((o) => o.serviceId === serviceId)?.model,
  };
  gateway = new Gateway(gatewayDeps);
  await gateway.load();
  caller = { key: (await keys.make({ label: 'test-agent', budget: 10n ** 30n, services: null, rps: 1_000, expiresAt: null }, 0)).key };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-gateway-'));
  mock = new MockChainAdapter('mock:31337', NODE.address);
  mock.setMockACKSigner(NODE);
  chain = marketplaceChainOf(mock)!;
  tamper = undefined;
  reachable = true;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('a call through the gateway', () => {
  it('trades through a live Hub replacement with a warm seller, router and gateway and a restarted buyer', async () => {
    await setUp();
    expect((await call()).status).toBe(200);
    const old = await chain.getMarketplaceContracts();
    const replacement = requestDomain(old.chainId, ethers.Wallet.createRandom().address);
    vi.spyOn(chain, 'getMarketplaceContracts').mockResolvedValue({
      ...old, requestDomain: replacement, queryInferenceStorage: replacement.verifyingContract,
    });
    await seller.tick();
    expect(await router.pick(SERVICE, 1, 100n)).toBeNull();
    const { signature: _before, ...terms } = offers[0]!;
    offers = [await signServiceOffer(chain, NODE.address, replacement, { ...terms, signedAt: 2 })];
    expect((await call()).status).toBe(200);
    const restarted = new Gateway({ ...gatewayDeps, keys: new AccessKeys(join(dir, 'buyer')), router: new Router({
      chain, offers: async () => offers, quote: async (_peer, services) => seller.quote({ services }),
    }) });
    await restarted.load();
    expect((await call(CHAT, restarted)).status).toBe(200);
  });

  it('is served by the routed seller, its receipt checked and kept, and the answer is OpenAI-shaped', async () => {
    await setUp();
    expect(body(await gateway.models())).toEqual({ object: 'list', data: [{ id: MODEL, object: 'model', owned_by: 'dkg-marketplace', service_id: SERVICE, max_request_bytes: 516_096 }] });
    const answer = await call();
    expect(answer.status).toBe(200);
    expect(body(answer)).toMatchObject({
      object: 'chat.completion', model: MODEL, choices: [{ message: { role: 'assistant', content: 'synthetic answer' } }], usage: { total_tokens: 12 },
      marketplace: { serviceId: SERVICE, seller: Number(seller.gate.identityId), units: 12, value: '120' },
    });
    // The next call gets the next nonce; a restart remembers it.
    const restarted = new Gateway({ ...gatewayDeps, keys: new AccessKeys(join(dir, 'buyer')) });
    await restarted.load();
    expect((await call(CHAT, restarted)).status).toBe(200);
  });

  it('runs calls on two services of one subscription at once, each with its own nonce', async () => {
    const other = 'urn:test:model:gateway-two';
    await setUp(10n ** 6n, [MODEL, other]);
    const answers = await Promise.all([call(), call({ ...CHAT, model: other })]);
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    const nonces = (await ledgerLines('nonce')).map((l) => l.nonce);
    expect(nonces.sort()).toEqual(['0', '1']);
  });

  it('answers without a subscription, at the soft ceiling, and in the boundary gap', async () => {
    // 700 wei: the soft ceiling is 665, and a call reserves 62 units (18 bytes, 24 of allowance, 20 tokens) × 10 wei.
    await setUp(700n);
    expect(body(await call({ ...CHAT, model: 'urn:test:model:none' })).error.code).toBe('no_subscription');
    const first = await call();
    expect(first.status).toBe(200);
    const ceiling = await call();
    expect(ceiling.status).toBe(402);
    expect(body(ceiling)).toMatchObject({ error: { code: 'soft_ceiling' }, serviceId: SERVICE, fork: { topUp: true } });

    const times = await chain.getEpochTimes();
    vi.spyOn(chain, 'getEpochTimes').mockResolvedValue({ ...times, now: times.endsAt - 100 });
    const gap = await call();
    expect(gap).toMatchObject({ status: 503, headers: { 'Retry-After': '100' } });
    expect(body(gap).error.code).toBe('epoch_ending');
  });

  it('takes a seller whose receipt over-reports out of routing for the epoch', async () => {
    await setUp();
    tamper = (answer) => (answer.ok ? { ...answer, receipt: { ...answer.receipt, units: '100000', valueWei: '1000000' } } : answer);
    const bad = await call();
    expect(bad.status).toBe(502);
    expect(body(bad)).toMatchObject({ error: { code: 'bad_receipt' }, problem: 'units_over_max' });
    tamper = undefined;
    expect(body(await call()).error.code).toBe('no_seller');
  });

  it.each([
    ['result_mismatch', (a: ServeResponse) => (a.ok ? { ...a, result: { content: 'another answer' } } : a)],
    ['other_request', (a: ServeResponse) => (a.ok ? { ...a, receipt: { ...a.receipt, requestDigest: ethers.ZeroHash } } : a)],
    ['bad_signature', (a: ServeResponse) => (a.ok ? { ...a, receiptSignature: '0x00' } : a)],
    ['value_mismatch', (a: ServeResponse) => (a.ok ? { ...a, receipt: { ...a.receipt, valueWei: '1' } } : a)],
    ['other_budget', (a: ServeResponse) => (a.ok ? { ...a, budgetIndex: 3 } : a)],
    ['malformed', (a: ServeResponse) => (a.ok ? { ...a, receipt: { ...a.receipt, units: 12 as unknown as string } } : a)],
    ['not_a_seller_key', (a: ServeResponse) => {
      if (!a.ok) return a;
      const stranger = new ethers.Wallet(`0x${'66'.repeat(32)}`);
      return { ...a, receiptSignature: stranger.signingKey.sign(hashQueryInferenceReceipt(DOMAIN!, receiptFromWire(a.receipt))).serialized };
    }],
  ])('refuses a receipt with %s', async (problem, t) => {
    await setUp();
    DOMAIN = (await chain.getMarketplaceContracts()).requestDomain;
    tamper = t;
    expect(body(await call())).toMatchObject({ problem });
  });

  it.each([
    ['a result without text', (a: ServeResponse) => ({ ...a, result: { content: 7 } })],
    ['a refusal with an unknown code', () => ({ ok: false, code: 'NoSuchCode', retry: true })],
    ['no ok', () => ({ answer: 'synthetic answer' })],
  ])('takes an answer with %s as no answer: the call stays held, and the seller is left out', async (_what, t) => {
    await setUp();
    tamper = t as unknown as (a: ServeResponse) => ServeResponse;
    expect(await call()).toMatchObject({ status: 503, body: { error: { code: 'seller_unreachable' } } });
    expect(gateway.heldValue(subscriptionIdOf(NODE.address, (await chain.getEpochTimes()).epoch), 0)).toBe(620n);
    tamper = undefined;
    expect(body(await call()).error.code).toBe('no_seller');
  });

  it("keeps a receipt whose signer the chain could not check, and retries a lost answer once", async () => {
    await setUp();
    vi.spyOn(chain, 'verifyACKIdentityDetailed').mockResolvedValueOnce({ valid: false, reason: 'rpc-error' });
    expect((await call()).status).toBe(200);
    const send = gatewayDeps.send;
    let first = true;
    gatewayDeps.send = async (peer, payload, messageId) => {
      if (first) { first = false; return new TextEncoder().encode('RESPONSE_GONE'); }
      expect(messageId.endsWith(':1')).toBe(true);
      return send(peer, payload, messageId);
    };
    expect((await call()).status).toBe(200);
  });

  it('asks for a new quote after a price change, and answers without the session key', async () => {
    await setUp();
    tamper = () => ({ ok: false, code: 'WrongPrice', retry: true });
    expect(body(await call())).toMatchObject({ sellerCode: 'WrongPrice' });
    tamper = () => ({ ok: false, code: 'EpochEnding', retry: true });
    expect(body(await call())).toMatchObject({ sellerCode: 'EpochEnding' });
    tamper = undefined;
    // A gateway that has not opened the subscription's session key, which this node does not hold.
    const fresh = new Gateway(gatewayDeps);
    vi.spyOn(gatewayDeps.store, 'sessionKeyAddress').mockResolvedValueOnce(null);
    expect(await call(CHAT, fresh)).toMatchObject({ status: 500, body: { error: { code: 'session_key_missing' } } });
    expect(fresh.keys).toBe(keys);
    // Without a subscription, no models.
    vi.spyOn(chain, 'subscriptionExists').mockResolvedValueOnce(false);
    expect(body(await gateway.models()).data).toEqual([]);
  });

  it('moves on from a seller that does not answer', async () => {
    await setUp();
    reachable = false;
    expect(body(await call()).error.code).toBe('no_seller');
    reachable = true;
    // Left out for ten minutes.
    expect(body(await call()).error.code).toBe('no_seller');
  });

  it('answers 503 when the quoted seller does not answer the call', async () => {
    await setUp();
    gatewayDeps.send = async () => { throw new Error('timed out'); };
    expect(await call()).toMatchObject({ status: 503, body: { error: { code: 'seller_unreachable' } } });
  });

  it("passes on a seller's refusal", async () => {
    await setUp();
    tamper = () => ({ ok: false, code: 'UpstreamError', retry: true });
    expect(body(await call())).toMatchObject({ error: { code: 'seller_refused' }, sellerCode: 'UpstreamError', retry: true });
  });

  it('refuses media fields before paying for only the text part of a request', async () => {
    await setUp();
    const dispatch = vi.spyOn(gateway, 'paidCall');
    try {
      for (const extra of [
        { modalities: ['audio'] }, { modalities: ['text', 'image'] }, { modalities: 'video' },
        { audio: { format: 'wav' } }, { images: ['image'] }, { video_url: 'video' },
        { messages: [{ ...CHAT.messages[0], attachments: [{ id: 'item' }] }] },
        { messages: [{ ...CHAT.messages[0], audio: { id: 'item' } }] },
        { messages: [{ ...CHAT.messages[0], image_url: 'image' }] },
      ]) {
        expect(await call({ ...CHAT, ...extra })).toMatchObject({
          status: 400, body: { error: { code: 'bad_request' } },
        });
      }
      expect(dispatch).not.toHaveBeenCalled();
      expect((await call({ ...CHAT, modalities: ['text'], audio: null, attachments: [] })).status).toBe(200);
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      dispatch.mockRestore();
    }
  });

  it('refuses a bad body, and a call larger than a seller takes without blaming the seller', async () => {
    await setUp(10n ** 12n);
    for (const bad of [{ ...CHAT, model: '' }, { ...CHAT, stream: 'yes' }, { ...CHAT, messages: [] }, null]) {
      expect((await call(bad)).status).toBe(400);
    }
    const large = await call({ ...CHAT, messages: [{ role: 'user', content: 'x'.repeat(600 * 1024) }] });
    expect(large).toMatchObject({ status: 413, body: { error: { code: 'request_too_large' } } });
    expect((await call()).status).toBe(200);
  });
});

describe('access keys', () => {
  /** A call as the gateway's route makes it: the caller checked first, then the body. */
  const callWith = async (token: string | undefined, chat: unknown = CHAT): Promise<GatewayAnswer> => {
    const checked = await gateway.callerOf(token);
    return 'answer' in checked ? checked.answer : gateway.chatCompletion(checked.caller, chat);
  };

  it('are shown once, kept hashed, and hold their scopes: services, budget, rate, expiry, revocation', async () => {
    await setUp();
    const now = Math.floor(Date.now() / 1000);
    const { secret, key } = await keys.make({ label: 'test-agent', budget: 700n, services: [SERVICE], rps: 1, expiresAt: now + 3_600 }, now);
    expect(secret).toMatch(/^dkgmk_[0-9a-f]{48}$/);
    // The id is the secret's first 16 hex digits after the prefix: 64 bits.
    expect(key).toMatchObject({ keyId: secret.slice(0, 22), label: 'test-agent', budget: '700', spent: '0', revoked: false });
    expect(JSON.stringify(await keys.list())).not.toContain(secret.slice(14));

    // Refused before the body is looked at: no key, a key of another node, a node or agent token.
    for (const token of [undefined, `dkgmk_${'00'.repeat(24)}`, 'a-node-or-agent-token']) {
      expect(await callWith(token, null)).toMatchObject({ status: 401 });
    }
    expect((await callWith(secret)).status).toBe(200);
    expect((await keys.list()).find((k) => k.keyId === key.keyId)!.spent).toBe('120');
    // One call a second.
    expect(body(await callWith(secret)).error.code).toBe('key_rate');
    await new Promise((r) => setTimeout(r, 1_050));
    // Out of its services, before any chain read.
    const reads = vi.spyOn(chain, 'getEpochTimes');
    expect(await callWith(secret, { ...CHAT, model: 'urn:test:model:other' })).toMatchObject({ status: 401, body: { error: { code: 'service_not_allowed' } } });
    expect(reads).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 1_050));
    // Its budget: 700 wei, 120 spent, and a call may cost 620.
    expect(body(await callWith(secret)).error.code).toBe('key_budget');

    expect(await keys.check(secret, now + 3_600)).toMatchObject({ ok: false, code: 'expired_key' });
    await keys.revoke(key.keyId, now);
    expect(await keys.check(secret, now)).toMatchObject({ ok: false, code: 'revoked_key' });
    expect(await keys.revoke('dkgmk_none', now)).toBeNull();
    await expect(keys.make({ label: 'x', budget: 1n, services: null, rps: 0, expiresAt: null }, now)).rejects.toThrow(/rps/);
  });
});

describe('the router', () => {
  const domain = requestDomain(31337, ethers.Wallet.createRandom().address);
  /** Each seller's operational wallet, made at runtime; the chain below maps it to the seller. */
  const wallets = new Map<bigint, ethers.HDNodeWallet>();
  const walletOf = (seller: bigint) => wallets.get(seller) ?? wallets.set(seller, ethers.Wallet.createRandom()).get(seller)!;
  /** An offer of `seller` from epoch 1 on, naming `peer-<seller>`, signed at 1 by the seller's wallet. */
  const offer = (seller: bigint, price: bigint, over: { epoch?: number; by?: ethers.HDNodeWallet; peerId?: string; signedAt?: number } = {}): ServiceOffer => {
    const unsigned = {
      seller, serviceId: SERVICE, serviceClass: 1, unit: 'token' as const, model: MODEL, provenance: 'upstream-claimed' as const, capacity: null,
      peerId: over.peerId ?? `peer-${seller}`, pricePerUnit: price, priceEpoch: over.epoch ?? 1, validUntilEpoch: 12, withdrawn: false,
      signedAt: over.signedAt ?? 1,
    };
    return { ...unsigned, signature: (over.by ?? walletOf(seller)).signingKey.sign(hashServiceOffer(domain, unsigned)).serialized };
  };
  let clock: number;
  let quoted: string[];
  /** The epoch the sellers quote for. */
  let quotedEpoch: number;
  let list: ServiceOffer[];
  /** The wallets the chain was asked about, in order; while `chainDown`, every read fails. */
  let identityReads: string[];
  let chainDown: boolean;
  const routerWith = (pinned: bigint[] | RouterDeps['pinned'] = []) => new Router({
    chain: {
      isShardingTableMember: async (id) => id !== 9n,
      getMarketplaceContracts: async () => ({ requestDomain: domain }) as MarketplaceContracts,
      getIdentityIdForAddress: async (address) => {
        identityReads.push(address);
        if (chainDown) throw new Error('socket hang up');
        return [...wallets].find(([, w]) => w.address === address)?.[0] ?? 0n;
      },
    },
    offers: async () => list,
    quote: async (peer, services) => {
      quoted.push(peer);
      if (peer === 'peer-3') throw new Error('unreachable');
      if (peer === 'peer-11') return { seller: '11', epoch: 1, offers: 'none' };
      const id = peer.slice(5);
      return { seller: id, epoch: quotedEpoch, offers: services.map((s) => ({ serviceId: s, pricePerUnit: String(list.find((o) => String(o.seller) === id)!.pricePerUnit), available: true, capacity: null })) };
    },
    pinned: typeof pinned === 'function' ? pinned : async () => ({ sellers: pinned }),
    clock: () => clock,
  });

  beforeEach(() => { clock = 0; quoted = []; quotedEpoch = 1; list = []; identityReads = []; chainDown = false; wallets.clear(); });

  it('keeps only the offers an operational wallet of their seller signed, asking the chain once per wallet for five minutes', async () => {
    const stranger = ethers.Wallet.createRandom();
    list = [
      offer(1n, 30n),
      offer(2n, 20n, { by: stranger }),
      offer(3n, 10n, { by: walletOf(1n) }),
      { ...offer(4n, 10n), signature: '0x' },
      { ...offer(5n, 10n), pricePerUnit: 9n },
    ];
    const router = routerWith();
    expect((await router.offersOf([1])).map((o) => o.seller)).toEqual([1n]);
    // A wallet of no node, a wallet of another node, no signature, and a field changed after signing are all left out.
    expect(identityReads).toHaveLength(3);
    expect(identityReads.filter((a) => a === walletOf(1n).address)).toHaveLength(1);
    expect(identityReads).toContain(stranger.address);
    expect(await router.pick(SERVICE, 1, 100n)).toEqual({ seller: 1n, peerId: 'peer-1', pricePerUnit: 30n });
    expect(quoted).toEqual(['peer-1']);
    expect(identityReads).toHaveLength(3);

    // Five minutes on, the chain is asked again, and what it says now applies: the wallet is no longer one of the seller's.
    clock += SIGNER_TTL_MS - 1;
    await router.offersOf([1]);
    expect(identityReads).toHaveLength(3);
    wallets.delete(1n);
    clock += 1;
    expect(await router.offersOf([1])).toEqual([]);
    expect(identityReads).toHaveLength(6);
  });

  it('leaves out an offer while the chain cannot say who signed it, and asks again at the next read', async () => {
    list = [offer(1n, 30n)];
    const router = routerWith();
    chainDown = true;
    expect(await router.offersOf([1])).toEqual([]);
    expect(await router.pick(SERVICE, 1, 100n)).toBeNull();
    expect(quoted).toEqual([]);
    chainDown = false;
    expect((await router.offersOf([1])).map((o) => o.seller)).toEqual([1n]);
    expect(identityReads).toHaveLength(3);
  });

  it("keeps a seller's newest offer for a service and epoch, among those its wallet signed", async () => {
    // The newer copy's price is over the cap: routing goes by it, and asks no quote.
    list = [offer(1n, 30n, { signedAt: 5 }), offer(1n, 500n, { signedAt: 6 })];
    const router = routerWith();
    expect((await router.offersOf([1])).map((o) => o.pricePerUnit)).toEqual([500n]);
    expect(await router.pick(SERVICE, 1, 100n)).toBeNull();
    expect(quoted).toEqual([]);
    // A newer copy someone else signed hides nothing; of two copies signed at once, the higher signature is kept.
    const tied = [offer(2n, 20n, { signedAt: 5 }), offer(2n, 21n, { signedAt: 5 })];
    list = [offer(1n, 30n, { signedAt: 5 }), offer(1n, 10n, { signedAt: 9, by: ethers.Wallet.createRandom() }), ...tied];
    const newest = tied[0]!.signature.localeCompare(tied[1]!.signature) > 0 ? tied[0]! : tied[1]!;
    const kept = (await router.offersOf([1])).sort((a, b) => Number(a.seller - b.seller));
    expect(kept.map((o) => [o.seller, o.pricePerUnit])).toEqual([[1n, 30n], [2n, newest.pricePerUnit]]);
  });

  it("dials the peer an offer names, and routes only when it answers as the offer's seller", async () => {
    list = [offer(8n, 10n, { peerId: 'peer-2' }), offer(2n, 20n)];
    expect(await routerWith().pick(SERVICE, 1, 100n)).toEqual({ seller: 2n, peerId: 'peer-2', pricePerUnit: 20n });
    expect(quoted).toEqual(['peer-2', 'peer-2']);
  });

  it('orders by pin, price and latency, keeps to sellers in the table under the cap, and stays with the one that answered', async () => {
    list = [offer(1n, 30n), offer(2n, 20n), offer(9n, 1n), offer(4n, 500n), offer(5n, 10n, { by: walletOf(8n) }), offer(6n, 20n, { epoch: 2 })];
    const router = routerWith();
    router.measured(1n, 5);
    expect(await router.pick(SERVICE, 1, 100n)).toEqual({ seller: 2n, peerId: 'peer-2', pricePerUnit: 20n });
    expect(await routerWith([1n]).pick(SERVICE, 1, 100n)).toMatchObject({ seller: 1n });
    // A `pinned` that answers with an array, its earlier answer, pins the sellers in it.
    expect(await routerWith(async () => [1n]).pick(SERVICE, 1, 100n)).toMatchObject({ seller: 1n });
    // Sticky: the cheaper seller that appears later does not take over.
    list.push(offer(7n, 15n));
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 2n });
    // Quotes are kept five minutes.
    expect(quoted.filter((p) => p === 'peer-2')).toHaveLength(1);
    clock += 5 * 60_000;
    await router.pick(SERVICE, 1, 100n);
    expect(quoted.filter((p) => p === 'peer-2')).toHaveLength(2);
    // A `pinned` that answers with nothing, as one written in JavaScript may, pins none: the cheapest is first.
    expect(await routerWith(async () => null as never).pick(SERVICE, 1, 100n)).toMatchObject({ seller: 7n });
  });

  /** A service of a plan, as `plan.json` holds it. */
  const planned = (pinnedSeller?: number) =>
    ({ serviceId: SERVICE, serviceClass: 'inference', value: '1000', maxPricePerUnit: '100', ...(pinnedSeller ? { pinnedSeller } : {}) });
  /** One router whose pins come from the plan `plan()` says, as the node reads it from `plan.json`: its pick in an epoch. */
  const routerOf = (plan: () => object) => {
    const router = routerWith(pinnedFromPlan({ readPlan: async () => parseStoredPlan({ source: { kind: 'wallet' }, renew: false, ...plan() }) }));
    return async (epoch: number) => {
      quotedEpoch = epoch;
      return (await router.pick(SERVICE, epoch, 100n))?.seller;
    };
  };

  it("tries first the sellers pinned for a call's epoch: a plan saved for a later epoch moves no call before then, and moves them from then", async () => {
    // Seller 1 at 1 wei, seller 2 at 10 and seller 5 at 30.
    list = [offer(1n, 1n), offer(2n, 10n), offer(5n, 30n)];
    // A plan from epoch 2 pins seller 2: epoch 1's calls stay with the cheaper seller, and epoch 2's go to seller 2.
    const pinsSeller2 = routerOf(() => ({ fromEpoch: 2, services: [planned(2)] }));
    expect([await pinsSeller2(1), await pinsSeller2(1), await pinsSeller2(2), await pinsSeller2(2)]).toEqual([1n, 1n, 2n, 2n]);
    // And the other way: seller 2 is pinned when the plan from epoch 2, which pins none, is saved.
    const pinnedWhenSaved = routerOf(() => ({ fromEpoch: 2, services: [planned()], pinnedBefore: [{ serviceId: SERVICE, seller: 2 }] }));
    expect([await pinnedWhenSaved(1), await pinnedWhenSaved(2)]).toEqual([2n, 1n]);
    // Seller 2 is pinned when the plan from epoch 2, pinning seller 5, is saved.
    const pinsAnother = routerOf(() => ({ fromEpoch: 2, services: [planned(5)], pinnedBefore: [{ serviceId: SERVICE, seller: 2 }] }));
    expect([await pinsAnother(1), await pinsAnother(2)]).toEqual([2n, 5n]);
  });

  it('stays with the seller that answered across epochs, and moves the calls at once when PUT /plan pins another, or no seller', async () => {
    list = [offer(1n, 10n), offer(2n, 20n)];
    let plan: object = { services: [planned()] };
    const pick = routerOf(() => plan);
    expect(await pick(1)).toBe(1n);
    // A cheaper seller appears and the next epoch starts: the calls stay with seller 1.
    list.push(offer(7n, 5n));
    expect(await pick(2)).toBe(1n);
    // A plan in force at once pins seller 2: the calls move to seller 2 at once, and stay with it into the next epoch.
    plan = { services: [planned(2)] };
    expect([await pick(2), await pick(2), await pick(3)]).toEqual([2n, 2n, 2n]);
    // The same pin saved again moves nothing.
    plan = { services: [planned(2)] };
    expect(await pick(3)).toBe(2n);
    // The pin is taken off: the next pick goes by price, to seller 7, and the calls stay with it.
    plan = { services: [planned()] };
    expect(await pick(3)).toBe(7n);
    list.push(offer(8n, 1n));
    expect(await pick(3)).toBe(7n);
  });

  it('leaves a seller chosen under other pins once a plan saved for later puts its pins in force, after another change in that epoch too', async () => {
    list = [offer(1n, 1n), offer(2n, 10n), offer(5n, 30n)];
    let plan: object = { services: [planned()] };
    const pick = routerOf(() => plan);
    // Seller 1 is chosen under no pins; in epoch 1 a plan from epoch 2 pins seller 2, and epoch 1's calls stay with seller 1.
    expect(await pick(1)).toBe(1n);
    plan = { fromEpoch: 2, services: [planned(2)] };
    expect(await pick(1)).toBe(1n);
    // In epoch 2, before any of its calls, another change from epoch 3 pins seller 5, keeping the pins of epoch 2 and since when.
    plan = { fromEpoch: 3, services: [planned(5)], pinnedBefore: [{ serviceId: SERVICE, seller: 2 }], pinnedSince: 2 };
    // Epoch 2's calls go to seller 2, as with the first plan alone, and epoch 3's to seller 5.
    expect([await pick(2), await pick(2), await pick(3), await pick(3)]).toEqual([2n, 2n, 5n, 5n]);
  });

  it('stays, from the first epoch of a plan saved for later, with the seller it chose under the same pins', async () => {
    list = [offer(1n, 10n), offer(2n, 20n)];
    let plan: object = { services: [planned()] };
    const pick = routerOf(() => plan);
    expect(await pick(1)).toBe(1n);
    // Saved in epoch 1, from epoch 2, pinning none, as the plan in force does; then a cheaper seller appears.
    plan = { fromEpoch: 2, services: [planned()] };
    list.push(offer(7n, 5n));
    expect([await pick(1), await pick(2), await pick(2)]).toEqual([1n, 1n, 1n]);
  });

  it('moves the calls at once to the seller a pin PUT /plan saves, and keeps them there until a plan saved for later starts, whose pins then order the pick', async () => {
    list = [offer(1n, 1n), offer(2n, 10n), offer(5n, 30n)];
    // The plan saved for later pins seller 5, or seller 2 as the plan in force at once does.
    for (const [seller, atStart] of [[5, 5n], [2, 2n]] as const) {
      let plan: object = { services: [planned()] };
      const pick = routerOf(() => plan);
      expect(await pick(1)).toBe(1n);
      plan = { services: [planned(2)] };
      expect(await pick(1)).toBe(2n);
      // Saved in epoch 1, from epoch 3: the pins of epochs 1 and 2 are those a plan in force at once put in force.
      plan = { fromEpoch: 3, services: [planned(seller)], pinnedBefore: [{ serviceId: SERVICE, seller: 2 }] };
      expect([await pick(1), await pick(2), await pick(3), await pick(3)], String(seller)).toEqual([2n, 2n, atStart, atStart]);
    }
  });

  it('returns to the pinned seller once it can take calls after a hold-out', async () => {
    list = [offer(1n, 10n), offer(2n, 20n)];
    const router = routerWith([2n]);
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 2n });

    router.unreachable(2n);
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 1n });
    clock += UNREACHABLE_MS;
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 2n });

    router.demote(2n);
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 1n });
    clock += UNREACHABLE_MS;
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 2n });
  });

  it('tries the pinned seller again in a new epoch after receipt failure', async () => {
    list = [offer(1n, 10n), offer(2n, 20n)];
    const router = routerWith([2n]);
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 2n });

    router.failed(2n, 1);
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 1n });
    quotedEpoch = 2;
    expect(await router.pick(SERVICE, 2, 100n)).toMatchObject({ seller: 2n });
  });

  it('no longer stays with a seller it demoted, once the demotion is over', async () => {
    list = [offer(2n, 20n)];
    const router = routerWith();
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 2n });
    list.push(offer(1n, 10n));
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 2n });
    router.demote(2n);
    clock += UNREACHABLE_MS;
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 1n });
  });

  it("asks again right after an epoch's boundary, while the last epoch's quote is within its five minutes", async () => {
    // One offer prices both epochs.
    list = [offer(2n, 20n)];
    const router = routerWith();
    expect(await router.pick(SERVICE, 1, 100n)).toEqual({ seller: 2n, peerId: 'peer-2', pricePerUnit: 20n });
    // A minute on, the next epoch starts: the quote for epoch 1 is kept for epoch 1 only.
    clock += 60_000;
    quotedEpoch = 2;
    expect(await router.pick(SERVICE, 2, 100n)).toEqual({ seller: 2n, peerId: 'peer-2', pricePerUnit: 20n });
    expect(quoted).toEqual(['peer-2', 'peer-2']);
    // Within its five minutes, the new quote is kept.
    expect(await router.pick(SERVICE, 2, 100n)).toMatchObject({ seller: 2n });
    expect(quoted).toEqual(['peer-2', 'peer-2']);
  });

  it('leaves out for ten minutes a seller whose quote does not read as one', async () => {
    list = [offer(11n, 10n)];
    const router = routerWith();
    expect(await router.pick(SERVICE, 1, 100n)).toBeNull();
    expect(await router.pick(SERVICE, 1, 100n)).toBeNull();
    expect(quoted).toEqual(['peer-11']);
    clock += UNREACHABLE_MS;
    expect(await router.pick(SERVICE, 1, 100n)).toBeNull();
    expect(quoted).toEqual(['peer-11', 'peer-11']);
  });

  it('routes a call past a seller whose quote does not read as one, to the next seller', async () => {
    list = [offer(11n, 10n), offer(2n, 20n)];
    const router = routerWith();
    expect((await router.pick(SERVICE, 1, 100n))?.seller).toBe(2n);
    expect(quoted).toEqual(['peer-11', 'peer-2']);
  });

  it('leaves out an unreachable seller for ten minutes and a failed one for the epoch', async () => {
    list = [offer(3n, 10n), offer(2n, 20n)];
    const router = routerWith();
    expect(await router.pick(SERVICE, 1, 100n)).toMatchObject({ seller: 2n });
    clock += 10 * 60_000;
    expect(quoted.filter((p) => p === 'peer-3')).toHaveLength(1);
    router.failed(2n, 1);
    expect(await router.pick(SERVICE, 1, 100n)).toBeNull();
    expect(await routerWith().pick(SERVICE, 1, 10n)).toBeNull();
  });
});

describe('landing, reconciliation and pruning', () => {
  /** The chain's time 31 seconds on, past the seller's margin for receipts just completed. */
  function laterBy(seconds: number): void {
    const real = chain.getEpochTimes.bind(chain);
    vi.spyOn(chain, 'getEpochTimes').mockImplementation(async () => {
      const t = await real();
      return { ...t, now: t.now + seconds };
    });
  }
  async function landAll(): Promise<void> {
    seller.lander.landNow();
    expect(await seller.lander.tick()).toMatchObject({ sent: [expect.anything()] });
  }

  it.each(['early', 'end', 'opening', 'intermediate', 'offline'])('upgrades legacy digests at the %s binding', async binding => {
    const early = binding === 'early';
    await setUp();
    const { epoch } = await chain.getEpochTimes();
    const original = (await chain.getMarketplaceContracts()).requestDomain;
    expect((await call()).status).toBe(200);
    laterBy(31);
    await landAll();
    const file = join(dir, 'buyer', BUYER_LEDGER_FILE);
    const journal = await readFile(file, 'utf8');
    expect(journal).toContain('receiptDigest');
    await writeFile(file, journal.split('\n').map(line => {
      if (!line) return line;
      const e = JSON.parse(line);
      delete e.receiptDigest;
      return JSON.stringify(e);
    }).join('\n'));
    const restart = async () => {
      const keys = new AccessKeys(join(dir, 'buyer'));
      const snapshots = keys.ledger.callsOf.bind(keys.ledger);
      vi.spyOn(keys.ledger, 'callsOf').mockImplementation(e => snapshots(e).map(r => ({ ...r })));
      const g = new Gateway({ ...gatewayDeps, keys });
      await g.load();
      return g;
    };
    if (early) await restart();
    vi.spyOn(mock, 'getEvmChainId').mockResolvedValue((await mock.getEvmChainId()) + 1n);
    const upgraded = await restart();
    if (!early) {
      await expect(upgraded.reconciliation(epoch)).rejects.toThrow('historical signing domain');
      const landed = await chain.listReceiptsLanded(subscriptionIdOf(NODE.address, epoch));
      const block = landed.groups[0]!.blockNumber;
      const current = (await chain.getMarketplaceContracts()).requestDomain;
      if (binding === 'offline') {
        const preserved = await readFile(file, 'utf8');
        const records = preserved.trim().split('\n').map(line => JSON.parse(line));
        expect(records.map(r => r.type)).toEqual(expect.arrayContaining(['call', 'nonce']));
        expect(records.some(r => r.type === 'final')).toBe(false);
        mock.__advanceEpoch();
        mock.__advanceEpoch();
        await expect(upgraded.tick()).rejects.toThrow('historical signing domain');
        expect(await readFile(file, 'utf8')).toBe(preserved);
      }
      chain.marketplaceDomainHistory = async function* (blocks) {
        expect(blocks).toContain(block);
        if (binding !== 'end') yield current;
        if (binding === 'intermediate') yield { ...current, chainId: current.chainId + 1 };
        yield original;
        throw new Error('should stop after verifying the last receipt');
      };
    }
    const recovered = binding === 'offline' ? await restart() : upgraded;
    if (binding === 'offline') await recovered.tick();
    expect((await recovered.reconciliation(epoch)).rows[0]!.landed.matched).toBe(1);
    if (binding !== 'offline') expect(await readFile(file, 'utf8')).toContain('receiptDigest');
    delete chain.marketplaceDomainHistory;
    const restarted = await restart();
    mock.__advanceEpoch();
    mock.__advanceEpoch();
    await restarted.tick();
    expect(await restarted.reconciliation(epoch)).toMatchObject({
      final: true, rows: [{ landed: { count: 1, matched: 1 } }],
    });
  });

  it('matches both signing domains after a restart and finalization', async () => {
    await setUp();
    const { epoch } = await chain.getEpochTimes();
    expect((await call()).status).toBe(200);
    laterBy(31);
    await landAll();
    expect((await gateway.reconciliation()).rows[0]!.landed.matched).toBe(1);
    vi.mocked(chain.getEpochTimes).mockRestore();
    // The mock contract derives both its verification and request domains from chainId.
    vi.spyOn(mock, 'getEvmChainId').mockResolvedValue((await mock.getEvmChainId()) + 1n);
    await seller.tick();
    const { requestDomain: current } = await chain.getMarketplaceContracts();
    const { signature: _old, ...terms } = offers[0]!;
    offers = [await signServiceOffer(chain, NODE.address, current, { ...terms, signedAt: 2 })];
    expect((await call()).status).toBe(200);
    laterBy(31);
    await landAll();
    const restarted = new Gateway({ ...gatewayDeps, keys: new AccessKeys(join(dir, 'buyer')) });
    await restarted.load();
    expect((await restarted.reconciliation(epoch)).rows[0]!.landed).toMatchObject({ count: 2, matched: 2 });
    mock.__advanceEpoch();
    mock.__advanceEpoch();
    await restarted.tick();
    expect(await restarted.reconciliation(epoch)).toMatchObject({
      final: true, rows: [{ landed: { count: 2, matched: 2 } }],
    });
  });

  it('takes the receipts that landed out of the held value at its tick, and matches them to what landed', async () => {
    // 1,000 wei: the soft ceiling is 950, and a call costs 120 and may cost 620.
    await setUp(1_000n);
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(200);
    laterBy(31);
    await landAll();
    const { epoch } = await chain.getEpochTimes();
    const id = subscriptionIdOf(NODE.address, epoch);
    expect(gateway.heldValue(id, 0)).toBe(240n);
    await gateway.tick();
    expect(gateway.heldValue(id, 0)).toBe(0n);
    expect((await call()).status).toBe(200);

    const reconciled = await gateway.reconciliation();
    expect(reconciled).toMatchObject({ epoch, final: false });
    expect(reconciled.rows).toEqual([{
      subscriptionId: expect.any(String), budgetIndex: 0, serviceId: SERVICE, seller: Number(seller.gate.identityId),
      held: { count: 1, value: '120', valueTrac: '0.00000000000000012' },
      landed: { count: 2, matched: 2, value: '240', valueTrac: '0.00000000000000024', counted: '240', countedTrac: '0.00000000000000024', txs: [expect.any(String)] },
    }]);
    // Read on from where it ended: the next read finds the same groups once.
    expect((await gateway.reconciliation()).rows[0]!.landed.count).toBe(2);
    expect((await gateway.reconciliation(epoch + 5)).rows).toEqual([]);

    // The calls, newest first: the two that landed, and the one still held, whose value the held value counts.
    const { subscriptionId } = reconciled.rows[0]!;
    expect(gateway.heldValue(subscriptionId.toUpperCase().replace('0X', '0x'), 0)).toBe(120n);
    const { calls } = await gateway.activity();
    expect(calls.map((c) => c.state)).toEqual(['held', 'landed', 'landed']);
    expect(calls[0]).toMatchObject({ serviceId: SERVICE, seller: Number(seller.gate.identityId), keyId: caller.key.keyId, units: 12, value: '120' });
    expect((await gateway.activity(undefined, 'dkgmk_none')).calls).toEqual([]);
    // Once the epoch ends, what did not land is missed.
    mock.__advanceEpoch();
    expect((await gateway.activity(epoch)).calls.map((c) => c.state)).toEqual(['missed', 'landed', 'landed']);
  });

  it('reads what landed from the block its subscription was funded in', async () => {
    await setUp();
    expect((await call()).status).toBe(200);
    const { epoch } = await chain.getEpochTimes();
    const subscriptionId = subscriptionIdOf(NODE.address, epoch);
    const funded = await gatewayDeps.store.fundingBlock(subscriptionId);
    expect(funded).toBeGreaterThan(0);
    const reads = vi.spyOn(chain, 'listReceiptsLanded');
    await gateway.reconciliation();
    expect(reads).toHaveBeenCalledWith(subscriptionId, funded);
    // Without the record, from the settlement's deployment.
    const elsewhere = new Gateway({ ...gatewayDeps, store: new BuyerStore(join(dir, 'elsewhere')) });
    await elsewhere.reconciliation();
    expect(reads).toHaveBeenLastCalledWith(subscriptionId, undefined);
  });

  it("does not match a receipt it refused, and makes an epoch final once the next one ends", async () => {
    await setUp();
    expect((await call()).status).toBe(200);
    // The seller keeps and lands its own receipt of a call whose answer the node refused.
    tamper = (answer) => (answer.ok ? { ...answer, receiptSignature: '0x00' } : answer);
    expect(body(await call())).toMatchObject({ problem: 'bad_signature' });
    tamper = undefined;
    const { epoch } = await chain.getEpochTimes();
    const id = subscriptionIdOf(NODE.address, epoch);
    expect(gateway.budgetExposure(id, 0)).toEqual({ held: 740n, reserved: 620n });
    laterBy(31);
    await landAll();
    await gateway.tick();
    expect(gateway.budgetExposure(id, 0)).toEqual({ held: 0n, reserved: 0n });
    await gateway.tick();
    expect(gateway.budgetExposure(id, 0)).toEqual({ held: 0n, reserved: 0n });
    const rows = (await gateway.reconciliation()).rows;
    expect(rows).toMatchObject([{ held: { count: 0 }, landed: { count: 2, matched: 0, value: '240' } }]);

    mock.__advanceEpoch();
    expect(await gateway.reconciliation(epoch)).toEqual({ epoch, final: true, rows });
    await gateway.tick();
    // Two calls, each with its record from before it was sent and what came back in its place.
    const records = await ledgerLines('call');
    expect(records.map((r) => r.state)).toEqual(['open', 'held', 'open', 'refused']);
    expect(new Set(records.map((r) => r.callId)).size).toBe(2);
    mock.__advanceEpoch();
    await gateway.tick();
    // Its rows kept, its receipts and nonce counters gone, and the keys' costs folded in. The call whose receipt the
    // node refused landed too: its key is charged the most its request allowed (620), all the node can tell of it.
    expect(await ledgerLines('final')).toEqual([{ type: 'final', epoch, rows }]);
    expect(await ledgerLines('call')).toEqual([]);
    expect(await ledgerLines('nonce')).toEqual([]);
    expect(await ledgerLines('key')).toMatchObject([{ type: 'key', spent: '740' }]);
    expect((await keys.list())[0]).toMatchObject({ spent: '740', lastUsedAt: expect.any(Number) });
    const restarted = new Gateway({ ...gatewayDeps, keys: new AccessKeys(join(dir, 'buyer')) });
    await restarted.load();
    expect(await restarted.reconciliation(epoch)).toEqual({ epoch, final: true, rows });
  });

  it('runs its job at start and on a timer, and logs a tick that fails, which has not looked which calls landed', async () => {
    await setUp();
    const logs: string[] = [];
    const job = new Gateway({ ...gatewayDeps, log: (m) => logs.push(m) });
    await job.load();
    let looked = false;
    void job.looked.then(() => { looked = true; });
    vi.spyOn(chain, 'getEpochTimes').mockRejectedValueOnce(new Error('socket hang up'));
    job.start(3_600);
    job.start(3_600);
    await vi.waitFor(() => expect(logs).toEqual([expect.stringMatching(/gateway tick failed: socket hang up/)]), { timeout: 10_000 });
    expect(looked).toBe(false);
    await job.tick();
    await job.looked;
    expect(looked).toBe(true);
    await job.stop();
    await job.stop();
  });

  it('has looked which calls landed only once a tick has read their nonces', async () => {
    await setUp();
    expect((await call()).status).toBe(200);
    let looked = false;
    void gateway.looked.then(() => { looked = true; });
    vi.spyOn(chain, 'nonceWord').mockRejectedValueOnce(new Error('socket hang up'));
    await expect(gateway.tick()).rejects.toThrow('socket hang up');
    expect(looked).toBe(false);
    await gateway.tick();
    await gateway.looked;
    expect(looked).toBe(true);
  });

  it('looks which calls landed when asked, the first step of its tick, without the rest of it', async () => {
    await setUp();
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(200);
    laterBy(31);
    await landAll();
    const id = subscriptionIdOf(NODE.address, (await chain.getEpochTimes()).epoch);
    expect(gateway.heldValue(id, 0)).toBe(240n);
    const tick = vi.spyOn(gateway, 'tick');
    await gateway.look();
    // The two that landed leave the held value.
    expect(gateway.heldValue(id, 0)).toBe(0n);
    expect(tick).not.toHaveBeenCalled();
  });

  describe('at the soft ceiling, between two ticks of its job', () => {
    let id: string;
    let landings: number;
    const OTHER_CHAT = { ...CHAT, model: 'urn:test:model:gateway-two' };
    // 1,000 wei for each of two services, the first the one `call()` uses: the soft ceiling is 950, and a call costs
    // 120 and may cost 620.
    beforeEach(async () => {
      await setUp(1_000n, [MODEL, OTHER_CHAT.model]);
      id = subscriptionIdOf(NODE.address, (await chain.getEpochTimes()).epoch);
      landings = 0;
    });
    /** What the seller holds lands, all but a call `tooLate` makes, and the gateway's job has not looked since. */
    async function land(tooLate = async (): Promise<void> => {}): Promise<void> {
      if (landings > 0) vi.mocked(chain.getEpochTimes).mockRestore();
      laterBy(31 * ++landings);
      await tooLate();
      await landAll();
    }
    async function twoLanded(): Promise<void> {
      expect((await call()).status).toBe(200);
      expect((await call()).status).toBe(200);
      await land();
    }
    /** The next read of what the budget used answers what it is now, once `meanwhile` is done. */
    function duringBalanceRead(meanwhile: () => Promise<void>): void {
      const read = chain.budgetUsed.bind(chain);
      vi.spyOn(chain, 'budgetUsed').mockImplementationOnce(async (...of) => {
        const used = await read(...of);
        await meanwhile();
        return used;
      });
    }
    /** A call that the seller serves and will land, while its answer is lost on the way: the gateway has no receipt. */
    async function lostCall(): Promise<void> {
      tamper = () => ({ ok: false, code: 'EpochEnding', retry: true });
      expect((await call()).status).toBe(502);
      tamper = undefined;
    }
    const busy = { status: 503, headers: { 'Retry-After': '5' }, body: { error: { code: 'gateway_busy' }, serviceId: SERVICE } };
    const usedUp = { status: 402, body: { error: { code: 'soft_ceiling' }, serviceId: SERVICE, left: '590', fork: { topUp: true } } };

    it('counts a call that landed once: the next one that fits goes through, and one that does not is told what is left', async () => {
      await twoLanded();
      // 240 used, and the same 240 still held.
      expect(gateway.heldValue(id, 0)).toBe(240n);
      expect((await call()).status).toBe(200);
      // 240 used, 120 held and 620 is over 950.
      expect(await call()).toMatchObject(usedUp);
      await land();
      // 360 used and nothing held: as much is left.
      expect(await call()).toMatchObject(usedUp);
    });

    it('looks for calls that landed only at the ceiling, and only when the chain counts more than it has seen land', async () => {
      const balance = vi.spyOn(chain, 'budgetUsed');
      const nonces = vi.spyOn(chain, 'nonceWord');
      const readsOf = async (status: number): Promise<{ balance: number; nonces: number }> => {
        balance.mockClear();
        nonces.mockClear();
        expect((await call()).status).toBe(status);
        return { balance: balance.mock.calls.length, nonces: nonces.mock.calls.length };
      };
      expect(await readsOf(200)).toEqual({ balance: 1, nonces: 0 });
      await land();
      expect(await readsOf(200)).toEqual({ balance: 1, nonces: 0 });
      expect(await readsOf(200)).toEqual({ balance: 2, nonces: 1 });
      // Used up, and its caller goes on calling.
      expect(await readsOf(402)).toEqual({ balance: 1, nonces: 0 });
      expect(await readsOf(402)).toEqual({ balance: 1, nonces: 0 });
      await land();
      expect(await readsOf(402)).toEqual({ balance: 2, nonces: 1 });
      expect(await readsOf(402)).toEqual({ balance: 1, nonces: 0 });
    });

    it.each(['nonceWord', 'budgetUsed'] as const)('sends nothing and asks for another try when the chain does not answer its %s', async (read) => {
      await twoLanded();
      const failing = vi.spyOn(chain, read);
      // The balance as first read is over the ceiling; the read after the look fails.
      if (read === 'budgetUsed') failing.mockResolvedValueOnce(240n);
      failing.mockRejectedValueOnce(new Error('socket hang up'));
      expect(await call()).toMatchObject(busy);
      expect((await ledgerLines('call')).map((r) => r.state)).toEqual(['open', 'held', 'open', 'held']);
      expect(keys.reservedOf(caller.key.keyId)).toBe(0n);
      expect((await call()).status).toBe(200);
    });

    it('reads the budget again before it refuses a call, once, and asks for another try when the chain does not answer', async () => {
      await twoLanded();
      expect((await call()).status).toBe(200);
      const budgets = vi.spyOn(chain, 'getBudgets');
      expect(await call()).toMatchObject(usedUp);
      // The first read is the one every call starts with.
      expect(budgets).toHaveBeenCalledTimes(2);
      budgets.mockResolvedValueOnce(await chain.getBudgets(id)).mockRejectedValueOnce(new Error('socket hang up'));
      expect(await call()).toMatchObject(busy);
      expect(await call()).toMatchObject(usedUp);
    });

    it('counts a call that its job sees land while the balance is read', async () => {
      await twoLanded();
      // The balance has the two calls, and by the time it is there they have left the held value.
      duringBalanceRead(() => gateway.tick());
      expect((await call()).status).toBe(200);
      // The balance does not have the third yet, and by the time it is there the third has left the held value.
      duringBalanceRead(async () => {
        await land();
        await gateway.tick();
      });
      expect(await call()).toMatchObject(usedUp);
      expect(gateway.heldValue(id, 0)).toBe(0n);
    });

    it('counts a call whose receipt never came when its job sees it land while the balance is read', async () => {
      await twoLanded();
      await gateway.look();
      await lostCall();
      duringBalanceRead(async () => {
        await land();
        await gateway.tick();
      });
      // 240 used by this balance, up to 620 for the lost call, and 620 is over 950.
      expect(await call()).toMatchObject({ status: 402, body: { error: { code: 'soft_ceiling' } } });
      expect(gateway.heldValue(id, 0)).toBe(0n);
      // The next balance has what the lost call really cost.
      expect(await call()).toMatchObject(usedUp);
    });

    it('counts a lost call it has just seen land when the balance is then read a block behind', async () => {
      await lostCall();
      await land();
      expect(gateway.heldValue(id, 0)).toBe(620n);
      vi.spyOn(chain, 'budgetUsed').mockResolvedValueOnce(120n).mockResolvedValueOnce(0n);
      // 120 used and 840 is over 950.
      expect(await call({ ...CHAT, max_tokens: 42 })).toMatchObject({ status: 402, body: { error: { code: 'soft_ceiling' }, left: '830' } });
    });

    it('counts a call it has just seen land when the balance is then read a block behind', async () => {
      await twoLanded();
      expect((await call()).status).toBe(200);
      const behind = await chain.budgetUsed(id, 0);
      await land();
      const now = await chain.budgetUsed(id, 0);
      vi.spyOn(chain, 'budgetUsed').mockResolvedValueOnce(now).mockResolvedValueOnce(behind);
      // 240 used and 620 would fit: the third call has left the held value, and this balance does not have it.
      expect(await call()).toMatchObject(usedUp);
    });

    it('counts the calls it has seen land when a later call reads an older balance', async () => {
      const older = await chain.budgetUsed(id, 0);
      await twoLanded();
      // This call looks, and the two leave the held value.
      expect((await call()).status).toBe(200);
      vi.spyOn(chain, 'budgetUsed').mockResolvedValueOnce(older);
      // 240 used, 120 held and 620 is over 950: this balance has none of the 240.
      expect(await call()).toMatchObject(usedUp);
    });

    it('sends a call whose budget is topped up between the reads of its value and of its balance', async () => {
      await twoLanded();
      expect((await call()).status).toBe(200);
      await land();
      // 360 used, all seen landed.
      expect(await call()).toMatchObject(usedUp);
      const before = await chain.getBudgets(id);
      await chain.approveServiceSubscriptionsWallet(1_000n);
      await chain.topUpFromWallet(id, [{ ...before[0]!, value: 1_000n }], ethers.ZeroHash);
      vi.spyOn(chain, 'getBudgets').mockResolvedValueOnce(before);
      expect((await call()).status).toBe(200);
    });

    it('does not take the money of a top-up as used when the balance is read a block behind', async () => {
      await twoLanded();
      expect((await call()).status).toBe(200);
      const behind = await chain.budgetUsed(id, 0);
      await land();
      expect(await call()).toMatchObject(usedUp);
      const before = await chain.getBudgets(id);
      await chain.approveServiceSubscriptionsWallet(2_000n);
      await chain.topUpFromWallet(id, [{ ...before[0]!, value: 2_000n }], ethers.ZeroHash);
      vi.spyOn(chain, 'getBudgets').mockResolvedValueOnce(before);
      vi.spyOn(chain, 'budgetUsed').mockResolvedValueOnce(behind);
      // 360 used and 620 is far under 2,850.
      expect((await call()).status).toBe(200);
    });

    it('looks when calls landed on the budget a call uses, whatever it has seen land on another', async () => {
      await twoLanded();
      await gateway.tick();
      expect((await call(OTHER_CHAT)).status).toBe(200);
      expect((await call(OTHER_CHAT)).status).toBe(200);
      await land();
      // 240 used of the other budget too, and the same 240 still held.
      expect((await call(OTHER_CHAT)).status).toBe(200);
    });

    it('looks only at the calls on the budget that is at its ceiling, which is no look for its job', async () => {
      let looked = false;
      void gateway.looked.then(() => { looked = true; });
      // A call on the other budget, with its nonce in a word of its own.
      vi.spyOn(keys.ledger, 'takeNonce').mockResolvedValueOnce(300n);
      expect((await call(OTHER_CHAT)).status).toBe(200);
      await twoLanded();
      const nonces = vi.spyOn(chain, 'nonceWord');
      expect((await call()).status).toBe(200);
      expect(nonces.mock.calls.map(([, , word]) => word)).toEqual([0n]);
      expect(gateway.heldValue(id, 1)).toBe(120n);
      expect(looked).toBe(false);
      // Its job looks at all of them.
      await gateway.tick();
      expect(nonces.mock.calls.map(([, , word]) => word)).toEqual([0n, 1n, 0n]);
      expect(gateway.heldValue(id, 1)).toBe(0n);
      await gateway.looked;
    });

    it('counts a call that has not landed when it sees the others land', async () => {
      expect((await call()).status).toBe(200);
      expect((await call()).status).toBe(200);
      await land(async () => { expect((await call()).status).toBe(200); });
      expect(gateway.heldValue(id, 0)).toBe(360n);
      // 240 used, 120 held and 620 is over 950.
      expect(await call()).toMatchObject(usedUp);
      expect(gateway.heldValue(id, 0)).toBe(120n);
    });
  });

  it('keeps a revocation when it folds the keys', async () => {
    await setUp();
    const { key } = await keys.make({ label: 'revoked', budget: 1n, services: null, rps: 1, expiresAt: null }, 5);
    expect((await call()).status).toBe(200);
    await keys.revoke(key.keyId, 9);
    const before = await keys.list();
    // The keys are folded when an epoch is made final.
    mock.__advanceEpoch();
    mock.__advanceEpoch();
    await gateway.tick();
    expect(await keys.list()).toEqual(before);
    expect((await ledgerLines('key')).map((l) => l.keyId)).toEqual([caller.key.keyId, key.keyId]);
    expect((await ledgerLines('revoke')).map((l) => l.keyId)).toEqual([key.keyId]);
    expect(await new AccessKeys(join(dir, 'buyer')).list()).toEqual(before);
  });
});
