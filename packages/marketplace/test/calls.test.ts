// SPDX-License-Identifier: Apache-2.0
/**
 * Call services' parts that need no seller: a definition, its IRI and service
 * id, a call's inputs and output, what a receipt commits to, the call's wire
 * shapes, and a call service's signed offer, written and read back.
 */
import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { SERVICE_CLASS_QUERY, type MarketplaceDomain } from '@origintrail-official/dkg-chain';
import {
  CALL_LIMITS,
  CALL_OFFERS,
  CallOutputError,
  MARKETPLACE_NS,
  WireError,
  callBodyFromWire,
  callCommitmentOf,
  callDefinitionFrom,
  callDefinitionText,
  callInputsOf,
  callOfferIn,
  callResponseFromWire,
  callServiceIdOf,
  callServiceOfferFromWire,
  callServiceOfferQuads,
  callServiceOfferSignerOf,
  callServiceOfferToWire,
  callServiceOffersFromBindings,
  callServiceOffersQuery,
  callTargetOf,
  catalogQueryOutputOf,
  catalogQueryServiceIdOf,
  definitionDigestOf,
  inputsDigestOf,
  isCanonicalDefinition,
  refusalFromWire,
  serviceIdOf,
  signCallServiceOffer,
  type CallServiceOffer,
} from '../src/index.js';
import { INPUTS, OUTPUT, SOLD_GRAPH, definitionOf } from './fixtures/call-services.js';

const SELLER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const DOMAIN: MarketplaceDomain = { name: 'QueryInferenceSettlement', version: '1', chainId: 31337, verifyingContract: `0x${'cd'.repeat(20)}` };
const signer = { signTypedDataAs: async (_signer: string, domain: MarketplaceDomain, types: Record<string, Array<{ name: string; type: string }>>, value: Record<string, unknown>) => SELLER.signTypedData(domain, types, value) };
const DEFINITION = definitionOf();

const unsigned = (over: Partial<CallServiceOffer> = {}): Omit<CallServiceOffer, 'signature'> => ({
  seller: 7n, serviceId: callServiceIdOf(DEFINITION), serviceClass: SERVICE_CLASS_QUERY, unit: 'call', kind: 'catalog-query', contextGraphId: SOLD_GRAPH,
  target: callTargetOf(DEFINITION), definitionDigest: definitionDigestOf(DEFINITION), definition: DEFINITION, maxRows: 100, maxResultBytes: 65_536,
  timeoutMs: 30_000, capacity: 2, peerId: 'seller-peer', pricePerUnit: 50n, priceEpoch: 10, validUntilEpoch: 22, withdrawn: false, signedAt: 1_000, ...over,
});

/** A query's row for an offer's quads, as the store answers it. */
function rowOf(offer: CallServiceOffer): Record<string, string> {
  const quads = callServiceOfferQuads(offer);
  const row: Record<string, string> = { offer: quads[0]!.subject };
  for (const q of quads) if (q.predicate.startsWith(MARKETPLACE_NS)) row[q.predicate.slice(MARKETPLACE_NS.length)] = q.object;
  return row;
}

describe('a definition', () => {
  it('names one saved query by its IRI, which its fields compute to, and its service id is tagged apart from a model\'s', () => {
    expect(isCanonicalDefinition(DEFINITION)).toBe(true);
    expect(callTargetOf(DEFINITION)).toBe(DEFINITION.queryIri);
    expect(DEFINITION.queryIri.startsWith(`urn:dkg:profile:${SOLD_GRAPH}:query:devices-on-a-line-`)).toBe(true);
    expect(callServiceIdOf(DEFINITION)).toBe(ethers.id(JSON.stringify(['dkg-call', 'catalog-query', DEFINITION.queryIri])));
    expect(catalogQueryServiceIdOf(DEFINITION.queryIri)).toBe(callServiceIdOf(DEFINITION));
    expect(callServiceIdOf(DEFINITION)).not.toBe(serviceIdOf(DEFINITION.queryIri));
    // Any field changed computes to another IRI: the definition no longer names its own.
    for (const changed of [{ ...DEFINITION, sparql: `${DEFINITION.sparql} ` }, { ...DEFINITION, name: 'Other' }, { ...DEFINITION, rank: 2 },
      { ...DEFINITION, parameters: [] }, { ...DEFINITION, description: undefined }]) {
      expect(isCanonicalDefinition(changed)).toBe(false);
    }
    // Only Verifiable Memory is sold, and a template the catalog does not take is no definition.
    expect(isCanonicalDefinition(definitionOf({ view: 'working-memory' }))).toBe(false);
    expect(isCanonicalDefinition({ ...DEFINITION, sparql: 'SELECT ?s WHERE { ?s ?p {{undeclared}} }' })).toBe(false);
  });

  it('is written as RFC 8785 JSON, which reads back as the same definition with the same digest', () => {
    const text = callDefinitionText(DEFINITION);
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(DEFINITION)));
    expect(Object.keys(JSON.parse(text))).toEqual(Object.keys(JSON.parse(text)).sort());
    const read = callDefinitionFrom(JSON.parse(text));
    expect(read).toEqual(DEFINITION);
    expect(definitionDigestOf(read)).toBe(definitionDigestOf(DEFINITION));
    expect(definitionDigestOf(read)).toBe(ethers.keccak256(ethers.toUtf8Bytes(text)));
    // Without the optional fields, and with a result column.
    const bare = { ...DEFINITION, description: undefined, view: undefined, resultColumn: 'device' };
    const again = callDefinitionFrom(JSON.parse(callDefinitionText(bare)));
    expect(again).toEqual({ ...bare });
    expect('description' in again || 'view' in again).toBe(false);
    expect(callDefinitionFrom({ ...JSON.parse(text), parameters: undefined }).parameters).toEqual([]);
  });

  it.each([
    [null, /known kind/],
    [{ kind: 'graph-operation' }, /known kind/],
    [{ rank: 1.5 }, /rank/],
    [{ view: 'working-memory' }, /view/],
    [{ parameters: [{ name: '1bad', type: 'string' }] }, /parameters/],
    [{ description: 3 }, /description/],
    [{ resultColumn: false }, /resultColumn/],
    [{ name: '' }, /name/],
    [{ sparql: 4 }, /sparql/],
  ])('refuses a definition read with %j', (over, message) => {
    const raw = over === null ? null : { ...JSON.parse(callDefinitionText(DEFINITION)), ...over };
    expect(() => callDefinitionFrom(raw)).toThrow(message);
  });
});

describe("a call's inputs", () => {
  it('are values for declared parameters, given as given, a null not given, and the defaults left to the query', () => {
    expect(callInputsOf(DEFINITION, { line: 'urn:example:line:A', limit: null })).toEqual({ line: 'urn:example:line:A' });
    expect(callInputsOf(DEFINITION, { line: 'urn:example:line:A', limit: 5 })).toEqual({ line: 'urn:example:line:A', limit: 5 });
    expect(callInputsOf({ ...DEFINITION, sparql: 'SELECT ?s WHERE { ?s ?p ?o }', parameters: [] }, undefined)).toEqual({});
    const flag = { ...DEFINITION, sparql: 'SELECT ?s WHERE { ?s <urn:example:on> {{on}} }', parameters: [{ name: 'on', type: 'boolean' as const }] };
    expect(callInputsOf(flag, { on: true })).toEqual({ on: true });
  });

  it.each([
    [['urn:example:line:A'], /object of values/],
    ['line', /object of values/],
    [Object.fromEntries(Array.from({ length: CALL_LIMITS.inputs + 1 }, (_, i) => [`p${i}`, 1])), /at most 32 inputs/],
    [{ line: 'urn:example:line:A', other: 1 }, /not a parameter/],
    [{ line: `urn:example:${'x'.repeat(CALL_LIMITS.inputBytes)}` }, /at most 4096 bytes/],
    [{ line: 'urn:example:line:A', limit: Number.POSITIVE_INFINITY }, /finite number/],
    [{ line: { iri: 'urn:example:line:A' } }, /text, a number/],
    [{}, /Missing required query parameter: line/],
    [{ line: 'not an iri' }, /safe absolute IRI/],
    [{ line: 'urn:example:line:A', limit: 'ten' }, /integer/],
  ])('refuses inputs %#', (raw, message) => {
    expect(() => callInputsOf(DEFINITION, raw)).toThrow(WireError);
    expect(() => callInputsOf(DEFINITION, raw)).toThrow(message);
  });
});

describe("a call's output and what its receipt commits to", () => {
  it('is rows of RDF terms as text and nothing else, within the rows and bytes it may have', () => {
    expect(catalogQueryOutputOf(OUTPUT, CALL_LIMITS)).toEqual(OUTPUT);
    const bytes = ethers.toUtf8Bytes(JSON.stringify(OUTPUT)).length;
    expect(catalogQueryOutputOf(OUTPUT, { maxRows: 2, maxResultBytes: bytes })).toEqual(OUTPUT);
    const refusedAs = (raw: unknown, limits = CALL_LIMITS) => {
      try {
        catalogQueryOutputOf(raw, limits);
      } catch (err) {
        return err instanceof CallOutputError ? err.code : 'other';
      }
      return 'kept';
    };
    expect(refusedAs({ rows: [] })).toBe('Malformed');
    // Anything beside the rows would be outside the limits measured.
    expect(refusedAs({ bindings: [], extra: 'x' })).toBe('Malformed');
    expect(refusedAs({ ...OUTPUT, head: { vars: ['device'] } })).toBe('Malformed');
    expect(refusedAs(null)).toBe('Malformed');
    expect(refusedAs({ bindings: [{ device: 1 }] })).toBe('Malformed');
    expect(refusedAs({ bindings: ['row'] })).toBe('Malformed');
    expect(refusedAs({ bindings: [{ device: '\ud800' }] })).toBe('Malformed');
    expect(refusedAs(OUTPUT, { maxRows: 1, maxResultBytes: CALL_LIMITS.maxResultBytes })).toBe('ResultTooLarge');
    expect(refusedAs(OUTPUT, { maxRows: 2, maxResultBytes: bytes - 1 })).toBe('ResultTooLarge');
  });

  it('commits to the definition, the inputs and the output, tagged 0xfe, in RFC 8785 JSON', () => {
    // Its keys already sorted and its numbers plain, this JSON is RFC 8785's.
    const canonical = JSON.stringify(['catalog-query', DEFINITION.queryIri, definitionDigestOf(DEFINITION), INPUTS, OUTPUT]);
    expect(callCommitmentOf(DEFINITION, INPUTS, OUTPUT)).toBe(ethers.keccak256(ethers.concat([new Uint8Array([0xfe]), ethers.toUtf8Bytes(canonical)])));
    // Each part counts: other inputs, another output, another definition.
    const commitment = callCommitmentOf(DEFINITION, INPUTS, OUTPUT);
    expect(callCommitmentOf(DEFINITION, { ...INPUTS, limit: 3 }, OUTPUT)).not.toBe(commitment);
    expect(callCommitmentOf(DEFINITION, INPUTS, { bindings: [] })).not.toBe(commitment);
    expect(callCommitmentOf(definitionOf({ name: 'Another' }), INPUTS, OUTPUT)).not.toBe(commitment);
    // Keys in any order commit alike.
    expect(callCommitmentOf(DEFINITION, { limit: 3, line: INPUTS.line! }, OUTPUT)).toBe(callCommitmentOf(DEFINITION, { line: INPUTS.line!, limit: 3 }, OUTPUT));
    expect(inputsDigestOf({ b: 1, a: 'x' })).toBe(ethers.keccak256(ethers.toUtf8Bytes('{"a":"x","b":1}')));
  });
});

describe("a call's wire shapes", () => {
  it('reads a body, a refusal and an answer, and nothing else', () => {
    expect(callBodyFromWire({ inputs: INPUTS })).toEqual({ inputs: INPUTS });
    expect(callBodyFromWire({})).toEqual({ inputs: undefined });
    expect(() => callBodyFromWire([])).toThrow(/object with its inputs/);
    expect(refusalFromWire({ ok: false, code: 'ResultTooLarge', retry: false })).toEqual({ ok: false, code: 'ResultTooLarge', retry: false });
    expect(refusalFromWire({ ok: false, code: 'BadRequest', retry: false, message: 'm' })).toEqual({ ok: false, code: 'BadRequest', retry: false, message: 'm' });
    expect(refusalFromWire({ ok: true })).toBeUndefined();
    expect(() => refusalFromWire('no')).toThrow(/whether it is ok/);
    expect(() => refusalFromWire({ ok: false, code: 'Invented', retry: false })).toThrow(/known code/);
    expect(() => refusalFromWire({ ok: false, code: 'BadRequest', retry: false, message: 4 })).toThrow(/message must be text/);
    const answer = { ok: true, result: { kind: 'call', output: OUTPUT }, receipt: { any: 1 }, receiptSignature: '0x01', budgetIndex: 0 };
    expect(callResponseFromWire(answer)).toEqual(answer);
    expect(callResponseFromWire({ ok: false, code: 'Unavailable', retry: true })).toEqual({ ok: false, code: 'Unavailable', retry: true });
    expect(() => callResponseFromWire({ ...answer, result: { content: 'text' } })).toThrow(/call's output/);
    expect(() => callResponseFromWire({ ...answer, result: { kind: 'call' } })).toThrow(/call's output/);
    expect(() => callResponseFromWire({ ...answer, receiptSignature: 1 })).toThrow(/receiptSignature/);
    expect(() => callResponseFromWire({ ...answer, budgetIndex: -1 })).toThrow(/budgetIndex/);
  });
});

describe("a call service's offer", () => {
  it('is signed by the seller\'s wallet, written as quads, and read back as it was signed', async () => {
    const offer = await signCallServiceOffer(signer, SELLER.address, DOMAIN, unsigned({ nextPricePerUnit: 60n }));
    expect(callServiceOfferSignerOf(DOMAIN, offer)).toBe(SELLER.address);
    expect(callServiceOfferSignerOf(DOMAIN, { ...offer, maxRows: 99 })).not.toBe(SELLER.address);
    expect(callServiceOfferSignerOf(DOMAIN, { ...offer, signature: '0x1234' })).toBeNull();
    // A field that does not fit its type recovers to none.
    expect(callServiceOfferSignerOf(DOMAIN, { ...offer, maxRows: -1 })).toBeNull();
    const quads = callServiceOfferQuads(offer);
    expect(quads[0]).toMatchObject({ object: `${MARKETPLACE_NS}CallServiceOffer` });
    expect(callServiceOffersQuery()).toContain(`<${MARKETPLACE_NS}CallServiceOffer>`);
    const [read] = callServiceOffersFromBindings([rowOf(offer)]);
    expect(read).toEqual(offer);
    // A typed literal, as a store may give one back, reads the same.
    expect(callServiceOffersFromBindings([{ ...rowOf(offer), maxRows: '"100"^^<http://www.w3.org/2001/XMLSchema#integer>' }])).toEqual([offer]);
    expect(callServiceOfferFromWire(callServiceOfferToWire(offer))).toEqual(offer);
    const plain = await signCallServiceOffer(signer, SELLER.address, DOMAIN, unsigned({ capacity: null }));
    const [readPlain] = callServiceOffersFromBindings([rowOf(plain)]);
    expect(readPlain).toEqual(plain);
    expect(callServiceOfferFromWire(callServiceOfferToWire(plain))).toEqual(plain);
  });

  it('prices the epochs of its schedule while it is valid', async () => {
    const offer = await signCallServiceOffer(signer, SELLER.address, DOMAIN, unsigned({ nextPricePerUnit: 60n }));
    expect(callOfferIn(offer, 9)).toBeNull();
    expect(callOfferIn(offer, 10)).toMatchObject({ pricePerUnit: 50n, epoch: 10, unit: 'call', target: DEFINITION.queryIri, definition: DEFINITION });
    expect(callOfferIn(offer, 11)!.pricePerUnit).toBe(60n);
    expect(callOfferIn(offer, 23)).toBeNull();
    expect(callOfferIn({ ...offer, withdrawn: true }, 10)).toBeNull();
  });

  it('is dropped when a field does not read as one, or its definition is not what it signs', async () => {
    const offer = await signCallServiceOffer(signer, SELLER.address, DOMAIN, unsigned());
    const row = rowOf(offer);
    const other = definitionOf({ name: 'Another query' });
    const lit = (v: string) => JSON.stringify(v);
    const broken: Array<Record<string, string | number>> = [
      { seller: lit('0') }, { serviceId: lit('0x12') }, { serviceClass: lit('inference') }, { unit: lit('token') }, { definitionDigest: lit('0x00') },
      { definition: lit('{') }, { definition: lit(JSON.stringify({ kind: 'other' })) }, { kind: lit('graph-operation') }, { contextGraphId: lit('elsewhere') },
      { target: lit(other.queryIri) }, { definitionDigest: lit(definitionDigestOf(other)) }, { serviceId: lit(callServiceIdOf(other)) },
      { definition: lit(callDefinitionText({ ...DEFINITION, rank: 5 })), definitionDigest: lit(definitionDigestOf({ ...DEFINITION, rank: 5 })) },
      { maxRows: lit('0') }, { maxRows: lit(String(CALL_LIMITS.maxRows + 1)) }, { maxResultBytes: lit('0') }, { maxResultBytes: lit(String(CALL_LIMITS.maxResultBytes + 1)) },
      { timeoutMs: lit('0') }, { capacity: lit('-1') }, { peerId: lit('') }, { pricePerUnit: lit('0') }, { nextPricePerUnit: lit('x') },
      { priceEpoch: lit('01') }, { validUntilEpoch: lit('') }, { signedAt: lit('1.5') }, { withdrawn: lit('yes') }, { signature: lit('not hex') },
      { seller: 5 },
    ];
    for (const change of broken) expect(callServiceOffersFromBindings([{ ...row, ...change }]), JSON.stringify(change)).toEqual([]);
    const { definition: _definition, ...withoutDefinition } = row;
    expect(callServiceOffersFromBindings([withoutDefinition])).toEqual([]);
    expect(callServiceOffersFromBindings([row])).toHaveLength(1);
    // A value the store gives back bare, not as a literal, reads as itself.
    expect(callServiceOffersFromBindings([{ ...row, peerId: 'seller-peer' }])).toHaveLength(1);
  });

  it('is dropped when its row cannot be read at all, and the rows beside it are still read', async () => {
    const offer = await signCallServiceOffer(signer, SELLER.address, DOMAIN, unsigned());
    const row = rowOf(offer);
    // A name with a lone surrogate reads as JSON and as a definition, but its digest cannot be computed.
    const loneSurrogate = callDefinitionText(DEFINITION).replace(JSON.stringify(DEFINITION.name), '"\\ud800"');
    expect(() => definitionDigestOf(callDefinitionFrom(JSON.parse(loneSurrogate)))).toThrow();
    // An escape JSON does not know cannot be read as a value at all.
    for (const bad of [{ ...row, definition: JSON.stringify(loneSurrogate) }, { ...row, peerId: '"\\q"' }]) {
      expect(callServiceOffersFromBindings([bad, row, bad])).toEqual([offer]);
    }
    // A lone surrogate where nothing is hashed reads back, and recovers to no signer, rather than throwing there.
    const [lone] = callServiceOffersFromBindings([{ ...row, peerId: '"\\ud800"' }]);
    expect(lone!.peerId).toBe('\ud800');
    expect(callServiceOfferSignerOf(DOMAIN, lone!)).toBeNull();
  });

  it("is kept by the offer job's record only as it reads back, and its terms come from the settings or the offer", async () => {
    const offer = await signCallServiceOffer(signer, SELLER.address, DOMAIN, unsigned());
    const wire = callServiceOfferToWire(offer);
    expect(CALL_OFFERS.readBack(wire)).toEqual(offer);
    // A record that does not read as a buyer reads the asset is none; the signature is the router's to check.
    expect(CALL_OFFERS.readBack({ ...wire, maxRows: 0 })).toBeUndefined();
    expect(CALL_OFFERS.readBack({ ...wire, seller: 'x' })).toBeUndefined();
    expect(CALL_OFFERS.readBack('record')).toBeUndefined();
    expect(CALL_OFFERS.fromWire(wire)).toEqual(offer);
    const terms = CALL_OFFERS.terms({ serviceId: offer.serviceId, definition: DEFINITION, maxRows: 100, maxResultBytes: 65_536, timeoutMs: 30_000, capacity: 2 });
    expect(terms).toEqual(CALL_OFFERS.terms(offer));
    const { signedAt: _at, signature: _sig, ...rest } = offer;
    expect(CALL_OFFERS.sameTerms(rest, { ...rest })).toBe(true);
    expect(CALL_OFFERS.sameTerms(rest, { ...rest, timeoutMs: 1 })).toBe(false);
  });
});
