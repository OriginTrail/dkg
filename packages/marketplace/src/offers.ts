// SPDX-License-Identifier: Apache-2.0

/**
 * Offers (OT-RFC-27): what a seller publishes in the Marketplace Context
 * Graph's Verifiable Memory, and how a buyer reads them.
 *
 * A seller has one Knowledge Asset per service, `offer-<serviceId>`, holding
 * its `ServiceOffer`: the seller's identity, the service, its class and unit,
 * the model it serves by its URN, with the model's provenance and tokenizer,
 * the capacity, the node's libp2p peer id, which buyers dial, the price
 * schedule, the last epoch the asset is stored through (`validUntilEpoch`),
 * and whether it is withdrawn. `serviceId` is keccak256 of the model's URN, so
 * every seller of one model serves one budget. The model's own Knowledge Asset
 * is not written by sellers: an offer refers to it. When anything in the offer
 * changes, the seller publishes the asset again: an update, under the same id.
 *
 * **The price schedule.** `pricePerUnit` applies from `priceEpoch` on, and
 * `nextPricePerUnit`, when set, from the epoch after it on. An offer prices no
 * epoch before `priceEpoch` or after `validUntilEpoch`, and none once
 * withdrawn.
 *
 * **Signed.** One of the node's operational wallets signs it: an EIP-712
 * `ServiceOffer` over every other field, in the request domain, `signedAt`
 * included. No contract reads it, and Verifiable Memory does not say who
 * published an asset, so a buyer keeps an offer only when the chain says its
 * signer is an operational wallet of the offer's seller, and of a seller's
 * offers for one service only the newest (router.ts). The node that publishes
 * an asset keeps its earlier versions' triples beside the newest; other nodes
 * hold the newest alone.
 *
 * Its subject is named after its signature, so the triples of two offers
 * never share one, and every field is always written: triples someone else
 * adds under it only add rows to a buyer's query, and the seller's own row
 * stays among them.
 */
import { ethers } from 'ethers';
import {
  SERVICE_CLASS_INFERENCE,
  recoverSigner,
  type MarketplaceChainAdapter,
  type MarketplaceDomain,
} from '@origintrail-official/dkg-chain';
import {
  literalValue,
  offerFieldsFrom,
  offerFromWire,
  offerQuadsOf,
  offerToWire,
  offerWith,
  offersQueryOf,
  signedOfferValues,
  type OfferQuad,
  type OfferWire,
} from './offer-codec.js';

export { MARKETPLACE_NS, serviceOfferSubject, type OfferQuad } from './offer-codec.js';

/** A seller's signed offer of one service, as its Knowledge Asset holds it. */
export interface ServiceOffer {
  seller: bigint;
  serviceId: string;
  serviceClass: number;
  unit: 'token';
  /** The model's URN; its keccak256 is `serviceId`. */
  model: string;
  provenance: 'weights-pinned' | 'upstream-claimed';
  tokenizerBundle?: string;
  /** A positive integer, or `null` when the seller states none. */
  capacity: number | null;
  /** The seller node's libp2p peer id, which buyers dial. */
  peerId: string;
  /** Wei per unit, from `priceEpoch` on. */
  pricePerUnit: bigint;
  priceEpoch: number;
  /** Wei per unit from the epoch after `priceEpoch` on, when it differs. */
  nextPricePerUnit?: bigint;
  /** The last epoch the offer's asset is stored through: its end epoch on chain. */
  validUntilEpoch: number;
  withdrawn: boolean;
  /** When the seller signed it, in chain seconds. */
  signedAt: number;
  /** An operational wallet's EIP-712 signature over every other field. */
  signature: string;
}

/** One epoch of an offer, as its schedule prices that epoch: what routing, the catalog and the gateway read. */
export interface Offer {
  seller: bigint;
  serviceId: string;
  serviceClass: number;
  unit: 'token';
  pricePerUnit: bigint;
  epoch: number;
  capacity: number | null;
  model: string;
  provenance: 'weights-pinned' | 'upstream-claimed';
  tokenizerBundle?: string;
  peerId: string;
  signedAt: number;
  signature: string;
}

/**
 * The EIP-712 type an offer is signed as, in the request domain. A capacity
 * the seller states none of is 0, no tokenizer the empty string, and no next
 * price 0, as the offer's quads carry them.
 */
export const SERVICE_OFFER_TYPES = {
  ServiceOffer: [
    { name: 'seller', type: 'uint72' },
    { name: 'serviceId', type: 'bytes32' },
    { name: 'serviceClass', type: 'uint8' },
    { name: 'unit', type: 'string' },
    { name: 'model', type: 'string' },
    { name: 'provenance', type: 'string' },
    { name: 'tokenizerBundle', type: 'string' },
    { name: 'capacity', type: 'uint64' },
    { name: 'peerId', type: 'string' },
    { name: 'pricePerUnit', type: 'uint96' },
    { name: 'priceEpoch', type: 'uint64' },
    { name: 'nextPricePerUnit', type: 'uint96' },
    { name: 'validUntilEpoch', type: 'uint64' },
    { name: 'withdrawn', type: 'bool' },
    { name: 'signedAt', type: 'uint64' },
  ],
};

/** The service id of a model: keccak256 of its URN. */
export function serviceIdOf(modelUrn: string): string {
  return ethers.id(modelUrn);
}

/** The fields an offer's signature is over, as `SERVICE_OFFER_TYPES` takes them. */
function signedFields(offer: Omit<ServiceOffer, 'signature'>): Record<string, unknown> {
  return signedOfferValues(offer, { model: offer.model, provenance: offer.provenance, tokenizerBundle: offer.tokenizerBundle ?? '' });
}

/** The digest an offer's signature is over. */
export function hashServiceOffer(domain: MarketplaceDomain, offer: Omit<ServiceOffer, 'signature'>): string {
  return ethers.TypedDataEncoder.hash(domain, SERVICE_OFFER_TYPES, signedFields(offer));
}

/** `offer`, signed by the operational wallet `signer` through the chain adapter, which holds its key. */
export async function signServiceOffer(
  chain: Pick<MarketplaceChainAdapter, 'signTypedDataAs'>,
  signer: string,
  domain: MarketplaceDomain,
  offer: Omit<ServiceOffer, 'signature'>,
): Promise<ServiceOffer> {
  return { ...offer, signature: await chain.signTypedDataAs(signer, domain, SERVICE_OFFER_TYPES, signedFields(offer)) };
}

/** The wallet that signed `offer`; `null` when its signature recovers to none, or a field does not fit its type. */
export function serviceOfferSignerOf(domain: MarketplaceDomain, offer: ServiceOffer): string | null {
  try {
    return recoverSigner(hashServiceOffer(domain, offer), offer.signature);
  } catch {
    return null;
  }
}

/** What the schedule asks in `epoch`, whatever the offer's validity; `null` before its `priceEpoch`. */
export function scheduledPrice(offer: Pick<ServiceOffer, 'pricePerUnit' | 'priceEpoch' | 'nextPricePerUnit'>, epoch: number): bigint | null {
  if (epoch < offer.priceEpoch) return null;
  return epoch > offer.priceEpoch && offer.nextPricePerUnit !== undefined ? offer.nextPricePerUnit : offer.pricePerUnit;
}

/** The offer's price in `epoch`; `null` once withdrawn, after its last epoch, or before its schedule starts. */
export function offerPriceIn(
  offer: Pick<ServiceOffer, 'withdrawn' | 'validUntilEpoch' | 'pricePerUnit' | 'priceEpoch' | 'nextPricePerUnit'>,
  epoch: number,
): bigint | null {
  return offer.withdrawn || epoch > offer.validUntilEpoch ? null : scheduledPrice(offer, epoch);
}

/** The offer as one epoch sees it; `null` for an epoch it does not price. */
export function offerIn(offer: ServiceOffer, epoch: number): Offer | null {
  const pricePerUnit = offerPriceIn(offer, epoch);
  if (pricePerUnit === null) return null;
  return {
    seller: offer.seller, serviceId: offer.serviceId, serviceClass: offer.serviceClass, unit: offer.unit, pricePerUnit, epoch,
    capacity: offer.capacity, model: offer.model, provenance: offer.provenance,
    ...(offer.tokenizerBundle ? { tokenizerBundle: offer.tokenizerBundle } : {}), peerId: offer.peerId, signedAt: offer.signedAt,
    signature: offer.signature,
  };
}

/** A model's own fields, as its offer's quads write them after the class and unit. */
const MODEL_FIELDS = ['model', 'provenance', 'tokenizerBundle'] as const;

export function serviceOfferQuads(offer: ServiceOffer): OfferQuad[] {
  return offerQuadsOf('ServiceOffer', offer, offer.serviceClass === SERVICE_CLASS_INFERENCE ? 'inference' : 'query', {
    model: offer.model, provenance: offer.provenance, tokenizerBundle: offer.tokenizerBundle ?? '',
  });
}

/** The query for every offer, over the Marketplace Context Graph's Verifiable Memory. */
export function serviceOffersQuery(): string {
  return offersQueryOf('ServiceOffer', MODEL_FIELDS);
}

/**
 * The offers `offerOf` reads from a query's rows. A row it drops, or one it cannot read at all (an escape JSON does
 * not know, text that cannot be hashed), is left out: one row never keeps the others from being read.
 */
export function offersFromRows<O>(rows: ReadonlyArray<Record<string, unknown>>, offerOf: (row: Record<string, unknown>) => O | undefined): O[] {
  const offers: O[] = [];
  for (const row of rows) {
    let offer: O | undefined;
    try {
      offer = offerOf(row);
    } catch {
      offer = undefined;
    }
    if (offer !== undefined) offers.push(offer);
  }
  return offers;
}

/**
 * The well-formed offers among a query's rows, each field as it was written;
 * anything else is dropped. Their signatures are checked by the router.
 */
export function serviceOffersFromBindings(rows: ReadonlyArray<Record<string, unknown>>): ServiceOffer[] {
  return offersFromRows(rows, serviceOfferOf);
}

const INFERENCE = { serviceClass: SERVICE_CLASS_INFERENCE, written: 'inference', unit: 'token' } as const;

function serviceOfferOf(row: Record<string, unknown>): ServiceOffer | undefined {
  const fields = offerFieldsFrom(row, INFERENCE);
  const [model, provenance, tokenizerBundle] = MODEL_FIELDS.map((field) => literalValue(row[field]));
  if (!fields || !model || serviceIdOf(model) !== fields.serviceId) return undefined;
  if ((provenance !== 'weights-pinned' && provenance !== 'upstream-claimed') || tokenizerBundle === undefined) return undefined;
  return offerWith<ServiceOffer>(fields, { model, provenance, ...(tokenizerBundle ? { tokenizerBundle } : {}) });
}

/** An offer as JSON keeps it: its amounts as decimal strings. */
export type ServiceOfferWire = OfferWire<ServiceOffer>;

export function serviceOfferToWire(offer: ServiceOffer): ServiceOfferWire {
  return offerToWire(offer);
}

export function serviceOfferFromWire(wire: ServiceOfferWire): ServiceOffer {
  return offerFromWire(wire);
}
