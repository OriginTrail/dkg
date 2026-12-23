import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { requestDomain } from '@origintrail-official/dkg-chain';
import {
  callOfferIn,
  callServiceOffersFromBindings,
  callServiceOffersQuery,
  callServiceOfferSignerOf,
  serviceOfferSubject,
  type CallOffer,
} from '@origintrail-official/dkg-marketplace';
import { LocalNode, marketGraph, market, buyer, until, json, save, type Chain } from './network.js';
import { price } from './approve.js';
import { BeforeDispatch } from '../boundary.js';

export async function query(
  node: LocalNode,
  sparql: string,
  semantics: 'per-asset' | 'merged' = 'per-asset',
) {
  const answer = await node.api<{ result: { type: string; bindings: Record<string, string>[] } }>(
    '/api/query',
    { contextGraphId: marketGraph, view: 'verifiable-memory', semantics, sparql },
  );
  if (answer.result.type !== 'bindings' || !Array.isArray(answer.result.bindings))
    throw new Error('Expected SELECT bindings');
  return answer.result.bindings;
}

// Independently check the signed VM records. The gateway also makes its
// own routing decision and verifies quotes, signatures and receipts.
export async function active(c: Chain, node = new LocalNode(buyer)) {
  const epoch = Number(await c.clock.getCurrentEpoch());
  const domain = requestDomain(31337, await c.qis.getAddress());
  const raw = callServiceOffersFromBindings(await query(node, callServiceOffersQuery()));
  const selected = new Set<string>();
  const offers: CallOffer[] = [];
  for (const record of raw.sort(
    (a, b) => b.signedAt - a.signedAt || b.signature.localeCompare(a.signature),
  )) {
    const key = String(record.seller) + '/' + record.serviceId;
    if (selected.has(key)) continue;
    const signer = callServiceOfferSignerOf(domain, record);
    if (!signer || (await c.identity.getIdentityId(signer)) !== record.seller) continue;
    selected.add(key);
    const offer = callOfferIn(record, epoch);
    if (offer && offer.kind === 'graph-operation' && (await c.table.nodeExists(offer.seller)))
      offers.push(offer);
  }
  return offers.sort((a, b) => a.serviceId.localeCompare(b.serviceId));
}

export function unique(offers: CallOffer[], target: string) {
  const matches = offers.filter((o) => o.target === target);
  if (matches.length !== 1 || matches[0].pricePerUnit !== price)
    throw new Error('Ambiguous or missing offer: ' + target);
  return matches[0];
}
export function offerIri(offer: CallOffer) {
  return serviceOfferSubject(offer.signature);
}

const credentials = () => join(new LocalNode(buyer).dir, 'search-key.json');
export async function openBuyer() {
  const edge = new LocalNode(buyer);
  await edge.setMarket({ enabled: true, tickSeconds: 5 });
  await until('Edge marketplace gateway', async () => (await edge.status()).buying || undefined);
  if (!existsSync(credentials())) {
    const k = await edge.api<{ keyId: string; secret: string }>(market + '/keys', {
      label: 'Local search coordinator',
      budget: String(10n ** 18n),
      rps: 20,
    });
    if (!k.secret) throw new Error('Missing marketplace key');
    save(credentials(), { keyId: k.keyId, secret: k.secret });
  }
}

type Service = {
  id?: string;
  service_id: string;
  sellers: number;
  funded: boolean;
  priceMin: string;
  priceMax: string;
};
export async function services() {
  const result = await new LocalNode(buyer).api<{ data: Service[] }>(
    market + '/v1/calls',
    undefined,
    json(credentials()).secret,
  );
  return result.data;
}

export async function waitForOffers(c: Chain, names: string[]) {
  return until(
    'verified call services: ' + names.join(', '),
    async () => {
      const inventory = await active(c);
      const visible = await services();
      if (!names.every((name) => inventory.some((o) => o.target === 'urn:local:operation:' + name))) return;
      const results = names.map((name) => unique(inventory, 'urn:local:operation:' + name));
      if (!results.every((o) => visible.some((s) => s.service_id === o.serviceId && s.sellers === 1))) return;
      return results;
    },
    420_000,
  );
}

export type CallResult = {
  id: string;
  service: string;
  kind: string;
  output: string[] | { failed: string };
  marketplace: {
    callId: string;
    serviceId: string;
    seller: number;
    units: number;
    value: string;
    budgetLeft: string;
  };
};
export async function call(offer: CallOffer, inputs: unknown[]) {
  const known = (await services()).find((s) => s.service_id === offer.serviceId);
  if (
    !known?.funded ||
    known.sellers !== 1 ||
    known.id !== offer.target ||
    BigInt(known.priceMin) !== price ||
    BigInt(known.priceMax) !== price
  )
    throw new BeforeDispatch(known && !known.funded ? 'BUDGET_EXCEEDED' : 'OFFER_CHANGED');
  const result = await new LocalNode(buyer).api<CallResult>(
    market + '/v1/calls/run',
    { service: offer.serviceId, inputs },
    json(credentials()).secret,
  );
  const receipt = result.marketplace;
  if (
    result.kind !== 'graph-operation' ||
    result.id !== receipt.callId ||
    receipt.serviceId !== offer.serviceId ||
    BigInt(receipt.seller) !== offer.seller ||
    receipt.units !== 1 ||
    BigInt(receipt.value) !== price
  )
    throw new Error('Unexpected marketplace call evidence. Reconcile ' + result.id);
  return result;
}
