// SPDX-License-Identifier: Apache-2.0

/**
 * Call services' offers (OT-RFC-27), beside models' (offers.ts): one
 * Knowledge Asset per call service, `offer-<serviceId>`, in the Marketplace
 * Context Graph's Verifiable Memory, holding a `CallServiceOffer`.
 *
 * It says what models' offers say, its unit `call` and its class `query`, and
 * what is sold: the kind of call, its graph, the IRI it names, the digest of
 * its definition, and the limits of a call (its rows, bytes and time). The
 * asset also holds the definition itself, as RFC 8785 JSON: a saved query's
 * name, description, parameters and SPARQL, or an operation's program, by its
 * source's hash, and what it may run. A buyer keeps an offer only when that
 * definition has the signed digest, computes to what the offer names (a saved
 * query's IRI, an operation's grants digest: calls.ts), and has the service id
 * the offer names. An operational wallet of the seller signs it, as a model's
 * offer is signed, and a buyer keeps the newest such offer of each seller
 * (router.ts).
 *
 * A model's offer and its quads are as they were: a buyer that reads only
 * those finds no call service's offer, which has its own type.
 */
import { ethers } from 'ethers';
import { SERVICE_CLASS_QUERY, recoverSigner, type MarketplaceChainAdapter, type MarketplaceDomain } from '@origintrail-official/dkg-chain';
import {
  CALL_LIMITS,
  callDefinitionFrom,
  callDefinitionText,
  callServiceIdOf,
  callTargetOf,
  definitionDigestOf,
  isCanonicalDefinition,
  type CallDefinition,
  type CallKind,
} from './calls.js';
import type { OfferKind, UnsignedOffer } from './offer-job.js';
import { MARKETPLACE_NS, offersFromRows, scheduledPrice, serviceOfferSubject, type OfferQuad } from './offers.js';

const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const P = (name: string) => `${MARKETPLACE_NS}${name}`;

/** A seller's signed offer of one call service, as its Knowledge Asset holds it. */
export interface CallServiceOffer {
  seller: bigint;
  serviceId: string;
  serviceClass: number;
  unit: 'call';
  kind: CallKind;
  contextGraphId: string;
  /** The IRI the definition names: a saved query's, or an operation's. */
  target: string;
  /** keccak256 of the definition's RFC 8785 JSON. */
  definitionDigest: string;
  /** What is sold. Not signed itself: the signed digest is its. */
  definition: CallDefinition;
  /** A call's limits: its output's rows and bytes, and its backend's time. */
  maxRows: number;
  maxResultBytes: number;
  timeoutMs: number;
  capacity: number | null;
  peerId: string;
  pricePerUnit: bigint;
  priceEpoch: number;
  nextPricePerUnit?: bigint;
  validUntilEpoch: number;
  withdrawn: boolean;
  signedAt: number;
  signature: string;
}

/** One epoch of a call service's offer, as its schedule prices that epoch: what routing and the gateway read. */
export interface CallOffer {
  seller: bigint;
  serviceId: string;
  serviceClass: number;
  unit: 'call';
  kind: CallKind;
  target: string;
  definition: CallDefinition;
  maxRows: number;
  maxResultBytes: number;
  timeoutMs: number;
  pricePerUnit: bigint;
  epoch: number;
  capacity: number | null;
  peerId: string;
  signedAt: number;
  signature: string;
}

/** The EIP-712 type a call service's offer is signed as, in the request domain. No capacity is 0, and no next price 0. */
export const CALL_SERVICE_OFFER_TYPES = {
  CallServiceOffer: [
    { name: 'seller', type: 'uint72' },
    { name: 'serviceId', type: 'bytes32' },
    { name: 'serviceClass', type: 'uint8' },
    { name: 'unit', type: 'string' },
    { name: 'kind', type: 'string' },
    { name: 'contextGraphId', type: 'string' },
    { name: 'target', type: 'string' },
    { name: 'definitionDigest', type: 'bytes32' },
    { name: 'maxRows', type: 'uint64' },
    { name: 'maxResultBytes', type: 'uint64' },
    { name: 'timeoutMs', type: 'uint64' },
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

function signedFields(offer: Omit<CallServiceOffer, 'signature'>): Record<string, unknown> {
  return {
    seller: offer.seller, serviceId: offer.serviceId, serviceClass: offer.serviceClass, unit: offer.unit, kind: offer.kind,
    contextGraphId: offer.contextGraphId, target: offer.target, definitionDigest: offer.definitionDigest, maxRows: offer.maxRows,
    maxResultBytes: offer.maxResultBytes, timeoutMs: offer.timeoutMs, capacity: offer.capacity ?? 0, peerId: offer.peerId,
    pricePerUnit: offer.pricePerUnit, priceEpoch: offer.priceEpoch, nextPricePerUnit: offer.nextPricePerUnit ?? 0n,
    validUntilEpoch: offer.validUntilEpoch, withdrawn: offer.withdrawn, signedAt: offer.signedAt,
  };
}

/** The digest a call service's offer's signature is over. */
export function hashCallServiceOffer(domain: MarketplaceDomain, offer: Omit<CallServiceOffer, 'signature'>): string {
  return ethers.TypedDataEncoder.hash(domain, CALL_SERVICE_OFFER_TYPES, signedFields(offer));
}

/** `offer`, signed by the operational wallet `signer` through the chain adapter, which holds its key. */
export async function signCallServiceOffer(
  chain: Pick<MarketplaceChainAdapter, 'signTypedDataAs'>,
  signer: string,
  domain: MarketplaceDomain,
  offer: Omit<CallServiceOffer, 'signature'>,
): Promise<CallServiceOffer> {
  return { ...offer, signature: await chain.signTypedDataAs(signer, domain, CALL_SERVICE_OFFER_TYPES, signedFields(offer)) };
}

/** The wallet that signed `offer`; `null` when its signature recovers to none, or a field does not fit its type. */
export function callServiceOfferSignerOf(domain: MarketplaceDomain, offer: CallServiceOffer): string | null {
  try {
    return recoverSigner(hashCallServiceOffer(domain, offer), offer.signature);
  } catch {
    return null;
  }
}

/** The offer as one epoch sees it; `null` once withdrawn, after its last epoch, or before its schedule starts. */
export function callOfferIn(offer: CallServiceOffer, epoch: number): CallOffer | null {
  const pricePerUnit = offer.withdrawn || epoch > offer.validUntilEpoch ? null : scheduledPrice(offer, epoch);
  if (pricePerUnit === null) return null;
  return {
    seller: offer.seller, serviceId: offer.serviceId, serviceClass: offer.serviceClass, unit: 'call', kind: offer.kind, target: offer.target,
    definition: offer.definition, maxRows: offer.maxRows, maxResultBytes: offer.maxResultBytes, timeoutMs: offer.timeoutMs, pricePerUnit, epoch,
    capacity: offer.capacity, peerId: offer.peerId, signedAt: offer.signedAt, signature: offer.signature,
  };
}

const literal = (value: string | number | bigint | boolean) => JSON.stringify(String(value));

export function callServiceOfferQuads(offer: CallServiceOffer): OfferQuad[] {
  const subject = serviceOfferSubject(offer.signature);
  const quad = (predicate: string, object: string): OfferQuad => ({ subject, predicate, object, graph: '' });
  return [
    quad(RDF_TYPE, P('CallServiceOffer')),
    quad(P('seller'), literal(offer.seller)),
    quad(P('serviceId'), literal(offer.serviceId.toLowerCase())),
    quad(P('serviceClass'), literal('query')),
    quad(P('unit'), literal(offer.unit)),
    quad(P('kind'), literal(offer.kind)),
    quad(P('contextGraphId'), literal(offer.contextGraphId)),
    quad(P('target'), literal(offer.target)),
    quad(P('definitionDigest'), literal(offer.definitionDigest)),
    quad(P('definition'), literal(callDefinitionText(offer.definition))),
    quad(P('maxRows'), literal(offer.maxRows)),
    quad(P('maxResultBytes'), literal(offer.maxResultBytes)),
    quad(P('timeoutMs'), literal(offer.timeoutMs)),
    quad(P('capacity'), literal(offer.capacity ?? 0)),
    quad(P('peerId'), literal(offer.peerId)),
    quad(P('pricePerUnit'), literal(offer.pricePerUnit)),
    quad(P('priceEpoch'), literal(offer.priceEpoch)),
    quad(P('nextPricePerUnit'), literal(offer.nextPricePerUnit ?? 0n)),
    quad(P('validUntilEpoch'), literal(offer.validUntilEpoch)),
    quad(P('withdrawn'), literal(offer.withdrawn)),
    quad(P('signedAt'), literal(offer.signedAt)),
    quad(P('signature'), literal(offer.signature)),
  ];
}

const FIELDS = [
  'seller', 'serviceId', 'serviceClass', 'unit', 'kind', 'contextGraphId', 'target', 'definitionDigest', 'definition', 'maxRows',
  'maxResultBytes', 'timeoutMs', 'capacity', 'peerId', 'pricePerUnit', 'priceEpoch', 'nextPricePerUnit', 'validUntilEpoch', 'withdrawn',
  'signedAt', 'signature',
] as const;

/** The query for every call service's offer, over the Marketplace Context Graph's Verifiable Memory. */
export function callServiceOffersQuery(): string {
  const patterns = FIELDS.map((f) => `?offer <${P(f)}> ?${f} .`);
  return `SELECT ?offer ${FIELDS.map((f) => `?${f}`).join(' ')} WHERE { ?offer <${RDF_TYPE}> <${P('CallServiceOffer')}> . ${patterns.join(' ')} }`;
}

/** The value of a literal as a query returns it (`"5"`, `"5"^^<…>`). */
function valueOf(term: unknown): string | undefined {
  if (typeof term !== 'string') return undefined;
  const match = /^"((?:[^"\\]|\\.)*)"(?:\^\^<[^>]*>|@[\w-]+)?$/s.exec(term);
  return match ? (JSON.parse(`"${match[1]}"`) as string) : term;
}

const isCount = (value: string | undefined): value is string =>
  value !== undefined && /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value));
const isWei = (value: string | undefined): value is string => value !== undefined && /^(0|[1-9]\d*)$/.test(value);

/** The definition an offer's literal holds, when it is one of a known kind; `undefined` otherwise. */
function definitionOf(text: string | undefined): CallDefinition | undefined {
  if (text === undefined) return undefined;
  try {
    return callDefinitionFrom(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/**
 * The well-formed offers among a query's rows; anything else is dropped. Each definition is checked against what the
 * offer signs: its digest, the IRI it computes to, and the service id that IRI's is. Signatures are checked by the
 * router.
 */
export function callServiceOffersFromBindings(rows: ReadonlyArray<Record<string, unknown>>): CallServiceOffer[] {
  return offersFromRows(rows, callServiceOfferOf);
}

function callServiceOfferOf(row: Record<string, unknown>): CallServiceOffer | undefined {
  const v = (f: (typeof FIELDS)[number]) => valueOf(row[f]);
  const [seller, serviceId, digest, target, contextGraphId, peerId, signature] =
    [v('seller'), v('serviceId'), v('definitionDigest'), v('target'), v('contextGraphId'), v('peerId'), v('signature')];
  const [maxRows, maxResultBytes, timeoutMs, capacity] = [v('maxRows'), v('maxResultBytes'), v('timeoutMs'), v('capacity')];
  const [price, priceEpoch, next, validUntil, withdrawn, signedAt] =
    [v('pricePerUnit'), v('priceEpoch'), v('nextPricePerUnit'), v('validUntilEpoch'), v('withdrawn'), v('signedAt')];
  if (!seller || !/^[1-9]\d*$/.test(seller) || !serviceId || !ethers.isHexString(serviceId, 32)) return undefined;
  if (v('serviceClass') !== 'query' || v('unit') !== 'call' || !digest || !ethers.isHexString(digest, 32)) return undefined;
  const definition = definitionOf(v('definition'));
  if (!definition || definition.kind !== v('kind') || definition.contextGraphId !== contextGraphId || callTargetOf(definition) !== target) return undefined;
  if (definitionDigestOf(definition) !== digest.toLowerCase() || callServiceIdOf(definition) !== serviceId.toLowerCase()) return undefined;
  if (!isCanonicalDefinition(definition)) return undefined;
  if (!isCount(maxRows) || Number(maxRows) < 1 || Number(maxRows) > CALL_LIMITS.maxRows) return undefined;
  if (!isCount(maxResultBytes) || Number(maxResultBytes) < 1 || Number(maxResultBytes) > CALL_LIMITS.maxResultBytes) return undefined;
  if (!isCount(timeoutMs) || Number(timeoutMs) < 1 || !isCount(capacity) || !peerId) return undefined;
  if (!isWei(price) || price === '0' || !isWei(next) || !isCount(priceEpoch) || !isCount(validUntil) || !isCount(signedAt)) return undefined;
  if ((withdrawn !== 'true' && withdrawn !== 'false') || !signature || !ethers.isHexString(signature)) return undefined;
  return {
    seller: BigInt(seller),
    serviceId: serviceId.toLowerCase(),
    serviceClass: SERVICE_CLASS_QUERY,
    unit: 'call',
    kind: definition.kind,
    contextGraphId: definition.contextGraphId,
    target: callTargetOf(definition),
    definitionDigest: digest.toLowerCase(),
    definition,
    maxRows: Number(maxRows),
    maxResultBytes: Number(maxResultBytes),
    timeoutMs: Number(timeoutMs),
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

/** A call service's offer as JSON keeps it: its amounts as decimal strings. */
export type CallServiceOfferWire = Omit<CallServiceOffer, 'seller' | 'pricePerUnit' | 'nextPricePerUnit'> & {
  seller: string;
  pricePerUnit: string;
  nextPricePerUnit?: string;
};

export function callServiceOfferToWire(offer: CallServiceOffer): CallServiceOfferWire {
  const { nextPricePerUnit, ...rest } = offer;
  return {
    ...rest, seller: offer.seller.toString(), pricePerUnit: offer.pricePerUnit.toString(),
    ...(nextPricePerUnit === undefined ? {} : { nextPricePerUnit: nextPricePerUnit.toString() }),
  };
}

export function callServiceOfferFromWire(wire: CallServiceOfferWire): CallServiceOffer {
  const { nextPricePerUnit, ...rest } = wire;
  return {
    ...rest, seller: BigInt(wire.seller), pricePerUnit: BigInt(wire.pricePerUnit),
    ...(nextPricePerUnit === undefined ? {} : { nextPricePerUnit: BigInt(nextPricePerUnit) }),
  };
}

/** What a call service offers, from the seller's settings and its definition as pinned now. */
export interface OfferedCall {
  serviceId: string;
  definition: CallDefinition;
  maxRows: number;
  maxResultBytes: number;
  timeoutMs: number;
  capacity: number | null;
}

const CALL_TERMS = [
  'seller', 'serviceId', 'serviceClass', 'unit', 'kind', 'contextGraphId', 'target', 'definitionDigest', 'maxRows', 'maxResultBytes',
  'timeoutMs', 'capacity', 'peerId', 'pricePerUnit', 'priceEpoch', 'nextPricePerUnit', 'validUntilEpoch', 'withdrawn',
] as const;

function sameCallTerms(a: UnsignedOffer<CallServiceOffer>, b: UnsignedOffer<CallServiceOffer>): boolean {
  return CALL_TERMS.every((k) => a[k] === b[k]);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The offer a record keeps, when it reads back as a buyer reads its asset; `undefined` otherwise. */
function publishedCallOffer(wire: unknown): CallServiceOffer | undefined {
  if (!isObject(wire)) return undefined;
  try {
    const offer = callServiceOfferFromWire(wire as CallServiceOfferWire);
    const row: Record<string, string> = {};
    for (const q of callServiceOfferQuads(offer)) if (q.predicate.startsWith(MARKETPLACE_NS)) row[q.predicate.slice(MARKETPLACE_NS.length)] = q.object;
    const [read] = callServiceOffersFromBindings([row]);
    return read && sameCallTerms(read, offer) && read.signedAt === offer.signedAt && read.signature === offer.signature ? read : undefined;
  } catch {
    return undefined;
  }
}

/** Call services' offers, kept by the offer job in `seller-call-offers-by-graph.json`. */
export const CALL_OFFERS: OfferKind<OfferedCall, CallServiceOffer> = {
  file: 'seller-call-offers-by-graph.json',
  terms: (from) => ({
    serviceClass: SERVICE_CLASS_QUERY, unit: 'call', kind: from.definition.kind, contextGraphId: from.definition.contextGraphId,
    target: callTargetOf(from.definition), definitionDigest: definitionDigestOf(from.definition), definition: from.definition,
    maxRows: from.maxRows, maxResultBytes: from.maxResultBytes, timeoutMs: from.timeoutMs, capacity: from.capacity,
  }),
  sameTerms: sameCallTerms,
  sign: signCallServiceOffer,
  signerOf: callServiceOfferSignerOf,
  quads: callServiceOfferQuads,
  toWire: callServiceOfferToWire,
  fromWire: (wire) => callServiceOfferFromWire(wire as CallServiceOfferWire),
  readBack: publishedCallOffer,
};
