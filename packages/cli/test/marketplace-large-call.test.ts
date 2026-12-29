// SPDX-License-Identifier: Apache-2.0
/** A chat call past 512 KiB through the gateway's route, to a real seller in one process whose service names its model's context. */
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, marketplaceChainOf } from '@origintrail-official/dkg-chain';
import {
  AccessKeys, Buyer, BuyerStore, Gateway, Router, Seller, decodeMessage, encodeMessage, serviceIdOf, signServiceOffer, type QuoteResponse,
} from '@origintrail-official/dkg-marketplace';
import { handleMarketplaceRoutes } from '../src/daemon/routes/marketplace.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const NODE = new ethers.Wallet(`0x${'11'.repeat(32)}`);
const MODEL = 'urn:test:model:long-context';
const PATH = '/api/marketplace/v1/chat/completions';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'marketplace-large-call-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it('answers a call of 600 KiB when its seller has the context for it', async () => {
  const mock = new MockChainAdapter('mock:31337', NODE.address);
  mock.setMockACKSigner(NODE);
  const chain = marketplaceChainOf(mock)!;
  await mock.ensureProfile();
  const store = new BuyerStore(join(dir, 'buyer'));
  const buyer = new Buyer({ chain, store, config: { enabled: true, buyerWallet: NODE.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  const { epoch } = await chain.getEpochTimes();
  await buyer.fund({ epoch, source: { kind: 'wallet' }, services: [{ serviceId: serviceIdOf(MODEL), serviceClass: 1, value: 10n ** 9n, maxPricePerUnit: 100n }] });
  const seller = new Seller({
    chain, dir: join(dir, 'seller'), signer: NODE.address, peerId: 'seller-peer', stopServingSeconds: 180, tickSeconds: 300,
    services: [{
      model: MODEL, serviceId: serviceIdOf(MODEL), pricePerUnit: 10n, capacity: null, provenance: 'upstream-claimed', contextTokens: 200_000,
      connector: { kind: 'openai', complete: async () => ({ content: 'synthetic answer', promptTokens: 150_000, completionTokens: 5 }) },
    }],
  });
  await seller.load();
  await seller.tick();
  const offers = [await signServiceOffer(chain, NODE.address, (await chain.getMarketplaceContracts()).requestDomain, {
    seller: seller.gate.identityId, serviceId: serviceIdOf(MODEL), serviceClass: 1, unit: 'token', model: MODEL, provenance: 'upstream-claimed',
    capacity: null, peerId: 'seller-peer', pricePerUnit: 10n, priceEpoch: epoch, validUntilEpoch: epoch + 12, withdrawn: false, signedAt: 1,
  })];
  const keys = new AccessKeys(join(dir, 'buyer'));
  const gateway = new Gateway({
    chain, buyerWallet: NODE.address, store, keys,
    router: new Router({ chain, offers: async () => offers, quote: async (_peer, services, large) => seller.quote({ services, large }, 'buyer-peer') as Promise<QuoteResponse> }),
    send: async (_peer, payload) => encodeMessage(await seller.serve(decodeMessage(payload), 'buyer-peer')),
    large: {
      peerId: 'buyer-peer',
      send: async (_peer, payload) => {
        const grant = seller.large.grants('buyer-peer', () => undefined);
        try {
          expect(payload.length).toBeLessThanOrEqual(grant.maxBytes);
          return encodeMessage(await seller.serve(decodeMessage(payload), 'buyer-peer', true));
        } finally {
          grant.release?.();
        }
      },
    },
  });
  await gateway.load();
  const { secret } = await keys.make({ label: 'test-agent', budget: 10n ** 18n, services: null, rps: 1_000, expiresAt: null }, 0);

  const res: any = Object.assign(new EventEmitter(), { statusCode: 0, body: '', writableEnded: false, destroyed: false });
  res.writeHead = (status: number) => { res.statusCode = status; };
  res.setHeader = () => undefined;
  res.end = (text: string) => { res.body = text; res.writableEnded = true; };
  const body = JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'x'.repeat(600 * 1024) }], max_tokens: 20 });
  const url = new URL(`http://127.0.0.1${PATH}`);
  await handleMarketplaceRoutes({
    req: Object.assign(new EventEmitter(), { method: 'POST', url: PATH, __dkgPrebufferedBody: Buffer.from(body) }), res, url, path: PATH, marketplaceGateway: gateway,
    actor: { authentication: requestAuthentication({ kind: 'anonymous', mode: 'public', presentedToken: secret }) },
  } as unknown as RequestContext);

  expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
  expect(JSON.parse(res.body)).toMatchObject({ choices: [{ message: { content: 'synthetic answer' } }], usage: { prompt_tokens: 150_000 } });
});
