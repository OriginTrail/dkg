// SPDX-License-Identifier: Apache-2.0

/**
 * The fields every offer has, whatever it sells (OT-RFC-27), and how they are
 * signed, written as quads, read from a query's rows and kept as JSON: one
 * codec for models' offers (offers.ts) and call services' (offers-call.ts).
 *
 * Each kind of offer composes its own fields around them, in one order: the
 * head (seller, service id, class, unit), the kind's own fields, then the tail
 * (capacity, peer id, the price schedule, the last epoch, whether it is
 * withdrawn, when it was signed, and its signature). Each kind keeps its own
 * RDF type, its own signed type, and its own checks of its own fields.
 *
 * Where an offer is signed or written, a capacity the seller states none of is
 * 0, and no next price is 0; read, they are `null` and absent. A service id is
 * written in lower case. In JSON, amounts are decimal strings.
 */
import { ethers } from 'ethers';
import type { SignedOffer } from './offer-job.js';

export const MARKETPLACE_NS = 'https://dkg.network/marketplace#';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const P = (name: string) => `${MARKETPLACE_NS}${name}`;

/** A quad as the agent's memory takes it: IRIs bare, literals quoted. */
export interface OfferQuad {
  subject: string;
  predicate: string;
  object: string;
  graph: string;
}

/** An offer's subject, named after its signature. */
export function serviceOfferSubject(signature: string): string {
  return `urn:dkg:marketplace:offer:${ethers.keccak256(signature)}`;
}

/** The fields every offer has before the kind's own, and after them. */
const HEAD = ['seller', 'serviceId', 'serviceClass', 'unit'] as const;
const TAIL = ['capacity', 'peerId', 'pricePerUnit', 'priceEpoch', 'nextPricePerUnit', 'validUntilEpoch', 'withdrawn', 'signedAt', 'signature'] as const;

/** A literal's value, as its quad writes it. */
type Written = string | number | bigint | boolean;

/** What a kind's signed type takes: the head, the kind's own fields as given, and the tail but the signature. */
export function signedOfferValues(offer: Omit<SignedOffer, 'signature'>, own: Record<string, unknown>): Record<string, unknown> {
  return {
    seller: offer.seller, serviceId: offer.serviceId, serviceClass: offer.serviceClass, unit: offer.unit, ...own,
    capacity: offer.capacity ?? 0, peerId: offer.peerId, pricePerUnit: offer.pricePerUnit, priceEpoch: offer.priceEpoch,
    nextPricePerUnit: offer.nextPricePerUnit ?? 0n, validUntilEpoch: offer.validUntilEpoch, withdrawn: offer.withdrawn, signedAt: offer.signedAt,
  };
}

const literal = (value: Written) => JSON.stringify(String(value));

/**
 * An offer's quads, under its subject: its RDF type, then the head, the kind's own fields as given, and the tail, each
 * a literal. Its class is written as the kind says it (`serviceClass`).
 */
export function offerQuadsOf(type: string, offer: SignedOffer, serviceClass: string, own: Record<string, Written>): OfferQuad[] {
  const subject = serviceOfferSubject(offer.signature);
  const quad = (predicate: string, object: string): OfferQuad => ({ subject, predicate, object, graph: '' });
  const written: Record<(typeof HEAD)[number] | (typeof TAIL)[number], Written> = {
    seller: offer.seller, serviceId: offer.serviceId.toLowerCase(), serviceClass, unit: offer.unit, capacity: offer.capacity ?? 0,
    peerId: offer.peerId, pricePerUnit: offer.pricePerUnit, priceEpoch: offer.priceEpoch, nextPricePerUnit: offer.nextPricePerUnit ?? 0n,
    validUntilEpoch: offer.validUntilEpoch, withdrawn: offer.withdrawn, signedAt: offer.signedAt, signature: offer.signature,
  };
  return [
    quad(RDF_TYPE, P(type)),
    ...HEAD.map((field) => quad(P(field), literal(written[field]))),
    ...Object.entries(own).map(([field, value]) => quad(P(field), literal(value))),
    ...TAIL.map((field) => quad(P(field), literal(written[field]))),
  ];
}

/** The query for every offer of `type`, its own fields named `own`, over the Marketplace Context Graph's Verifiable Memory. */
export function offersQueryOf(type: string, own: readonly string[]): string {
  const fields = [...HEAD, ...own, ...TAIL];
  const patterns = fields.map((f) => `?offer <${P(f)}> ?${f} .`);
  return `SELECT ?offer ${fields.map((f) => `?${f}`).join(' ')} WHERE { ?offer <${RDF_TYPE}> <${P(type)}> . ${patterns.join(' ')} }`;
}

/** The value of a literal as a query returns it (`"5"`, `"5"^^<…>`). */
export function literalValue(term: unknown): string | undefined {
  if (typeof term !== 'string') return undefined;
  const match = /^"((?:[^"\\]|\\.)*)"(?:\^\^<[^>]*>|@[\w-]+)?$/s.exec(term);
  return match ? (JSON.parse(`"${match[1]}"`) as string) : term;
}

/** A decimal count that is a safe integer: 0, or no leading zero. */
export const isCount = (value: string | undefined): value is string =>
  value !== undefined && /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value));
const isWei = (value: string | undefined): value is string => value !== undefined && /^(0|[1-9]\d*)$/.test(value);

/** A kind of offer as its rows say it: its class, by number and as written, and its unit. */
export interface OfferClass<U extends string> {
  serviceClass: number;
  written: string;
  unit: U;
}

/**
 * The fields every offer has, from a query's row, each as it was written, and its class and unit the kind's;
 * `undefined` when any is not.
 */
export function offerFieldsFrom<U extends string>(row: Record<string, unknown>, kind: OfferClass<U>): (SignedOffer & { unit: U }) | undefined {
  const v = (field: (typeof HEAD)[number] | (typeof TAIL)[number]) => literalValue(row[field]);
  const [seller, serviceId, capacity, peerId, price, priceEpoch] = [v('seller'), v('serviceId'), v('capacity'), v('peerId'), v('pricePerUnit'), v('priceEpoch')];
  const [next, validUntil, withdrawn, signedAt, signature] = [v('nextPricePerUnit'), v('validUntilEpoch'), v('withdrawn'), v('signedAt'), v('signature')];
  if (!seller || !/^[1-9]\d*$/.test(seller) || !serviceId || !ethers.isHexString(serviceId, 32)) return undefined;
  if (v('serviceClass') !== kind.written || v('unit') !== kind.unit) return undefined;
  if (!isCount(capacity) || !peerId || !isWei(price) || price === '0' || !isWei(next)) return undefined;
  if (!isCount(priceEpoch) || !isCount(validUntil) || (withdrawn !== 'true' && withdrawn !== 'false') || !isCount(signedAt)) return undefined;
  if (!signature || !ethers.isHexString(signature)) return undefined;
  return {
    seller: BigInt(seller),
    serviceId: serviceId.toLowerCase(),
    serviceClass: kind.serviceClass,
    unit: kind.unit,
    capacity: capacity === '0' ? null : Number(capacity),
    peerId,
    pricePerUnit: BigInt(price),
    priceEpoch: Number(priceEpoch),
    ...(next === '0' ? {} : { nextPricePerUnit: BigInt(next) }),
    validUntilEpoch: Number(validUntil),
    withdrawn: withdrawn === 'true',
    signedAt: Number(signedAt),
    signature,
  };
}

/** An offer of a kind `O`, as read: the head of `fields`, the kind's own fields, and the tail of `fields`. */
export function offerWith<O extends SignedOffer>(fields: SignedOffer & Pick<O, 'unit'>, own: Omit<O, keyof SignedOffer>): O {
  const { seller, serviceId, serviceClass, unit, ...tail } = fields;
  return { seller, serviceId, serviceClass, unit, ...own, ...tail } as O;
}

type Amounts = { seller: bigint; pricePerUnit: bigint; nextPricePerUnit?: bigint };

/** An offer as JSON keeps it: its amounts as decimal strings. */
export type OfferWire<O extends Amounts> = Omit<O, keyof Amounts> & { seller: string; pricePerUnit: string; nextPricePerUnit?: string };

export function offerToWire<O extends Amounts>(offer: O): OfferWire<O> {
  const { nextPricePerUnit, ...rest } = offer;
  return {
    ...rest, seller: offer.seller.toString(), pricePerUnit: offer.pricePerUnit.toString(),
    ...(nextPricePerUnit === undefined ? {} : { nextPricePerUnit: nextPricePerUnit.toString() }),
  } as unknown as OfferWire<O>;
}

export function offerFromWire<O extends Amounts>(wire: OfferWire<O>): O {
  const { nextPricePerUnit, ...rest } = wire;
  return {
    ...rest, seller: BigInt(wire.seller), pricePerUnit: BigInt(wire.pricePerUnit),
    ...(nextPricePerUnit === undefined ? {} : { nextPricePerUnit: BigInt(nextPricePerUnit) }),
  } as unknown as O;
}
