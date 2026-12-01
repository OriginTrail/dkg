// SPDX-License-Identifier: Apache-2.0
/**
 * An approved operation as a call service, in the parts that need no seller:
 * its service id and grants digest, its definition written and read back, its
 * inputs (a bounded JSON array) and output (its outputs, as text), what its
 * receipt commits to, and its signed offer, which a buyer keeps only when its
 * definition computes to the ids it names.
 */
import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { canonicalizeJson } from '@origintrail-official/dkg-core';
import { SERVICE_CLASS_QUERY, type MarketplaceDomain } from '@origintrail-official/dkg-chain';
import {
  CALL_LIMITS,
  CallOutputError,
  MARKETPLACE_NS,
  callCommitmentOf,
  callDefinitionFrom,
  callDefinitionText,
  callInputsOf,
  callOutputOf,
  callServiceIdOf,
  callServiceOfferQuads,
  callServiceOffersFromBindings,
  callTargetOf,
  catalogQueryServiceIdOf,
  definitionDigestOf,
  graphOperationServiceIdOf,
  grantsDigestOf,
  isCanonicalDefinition,
  isOperationFailure,
  OPERATION_FAILED,
  operationOutputOf,
  signCallServiceOffer,
  type CallServiceOffer,
  type GraphOperationDefinition,
} from '../src/index.js';
import { OPERATION_INPUTS, OPERATION_OUTPUT, SOLD_GRAPH, definitionOf, operationOf } from './fixtures/call-services.js';

const SELLER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const DOMAIN: MarketplaceDomain = { name: 'QueryInferenceSettlement', version: '1', chainId: 31337, verifyingContract: `0x${'cd'.repeat(20)}` };
const signer = { signTypedDataAs: async (_signer: string, domain: MarketplaceDomain, types: Record<string, Array<{ name: string; type: string }>>, value: Record<string, unknown>) => SELLER.signTypedData(domain, types, value) };
const OPERATION = operationOf();
const CHILD = { operationIri: 'urn:example:operation:average', programIri: 'urn:example:program:average:2', sourceHash: 'd4'.repeat(32), grantsDigest: `0x${'e5'.repeat(32)}` };

describe("an operation's service id", () => {
  it('is keccak256 of its graph, IRI, program, source and grants, tagged apart from saved queries and models', () => {
    const { contextGraphId, operationIri, programIri, sourceHash, grantsDigest } = OPERATION;
    const id = ethers.id(JSON.stringify(['dkg-call', 'graph-operation', contextGraphId, operationIri, programIri, sourceHash, grantsDigest]));
    expect(callServiceIdOf(OPERATION)).toBe(id);
    expect(graphOperationServiceIdOf(OPERATION)).toBe(id);
    expect(id).not.toBe(catalogQueryServiceIdOf(operationIri));
    expect(callTargetOf(OPERATION)).toBe(operationIri);
  });

  it('changes with what runs: the source, a grant, a limit, a child, or the graph', () => {
    const ids = [
      OPERATION,
      operationOf({ sourceHash: 'f6'.repeat(32) }),
      operationOf({ grants: { query: undefined } }),
      operationOf({ grants: { query: { ...OPERATION.grants.query!, definitionSha256: 'a2'.repeat(32) } } }),
      operationOf({ grants: { tools: [] } }),
      operationOf({ grants: { maxCalls: 9 } }),
      operationOf({ grants: { maxConcurrency: 1 } }),
      operationOf({ grants: { timeoutMs: 20_001 } }),
      operationOf({ grants: { children: [CHILD] } }),
      operationOf({ grants: { children: [{ ...CHILD, grantsDigest: `0x${'e6'.repeat(32)}` }] } }),
      operationOf({ operationIri: 'urn:example:operation:coldest' }),
      { ...OPERATION, contextGraphId: 'cg-other' },
    ].map(callServiceIdOf);
    expect(new Set(ids).size).toBe(ids.length);
    // Its name and description are not what runs.
    expect(callServiceIdOf({ ...OPERATION, name: 'Renamed', description: undefined })).toBe(ids[0]);
  });

  it("digests its grants as their RFC 8785 JSON, a saved query's pin and children only when there are", () => {
    const { grants } = operationOf({ grants: { query: undefined, children: [CHILD] } });
    expect(grantsDigestOf(grants)).toBe(ethers.keccak256(ethers.toUtf8Bytes(canonicalizeJson({
      tools: ['urn:example:tool:query'], maxCalls: 8, maxConcurrency: 2, timeoutMs: 20_000, children: [CHILD],
    }))));
  });
});

describe("an operation's definition", () => {
  it('is written as RFC 8785 JSON and read back as it was, and its digest is of that JSON', () => {
    const text = callDefinitionText(OPERATION);
    expect(JSON.parse(text)).toMatchObject({ kind: 'graph-operation', grantsDigest: OPERATION.grantsDigest, grants: { maxCalls: 8 } });
    expect(callDefinitionFrom(JSON.parse(text))).toEqual(OPERATION);
    expect(definitionDigestOf(OPERATION)).toBe(ethers.keccak256(ethers.toUtf8Bytes(text)));
    const bare = operationOf({ grants: { query: undefined, children: [CHILD] } });
    const { description: _description, ...plain } = bare;
    expect(callDefinitionFrom(JSON.parse(callDefinitionText(plain)))).toEqual(plain);
  });

  const json = () => JSON.parse(callDefinitionText(OPERATION));
  it.each([
    ['operationIri', (d: any) => { d.operationIri = ''; }, /operationIri/],
    ['programIri', (d: any) => { delete d.programIri; }, /programIri/],
    ['sourceHash', (d: any) => { d.sourceHash = 'AB'.repeat(32); }, /sourceHash must be a SHA-256 digest/],
    ['grantsDigest', (d: any) => { d.grantsDigest = 'e5'.repeat(32); }, /grantsDigest must be a keccak256 digest/],
    ['grants', (d: any) => { d.grants = []; }, /grants must list/],
    ['grants.tools', (d: any) => { d.grants.tools = [1]; }, /grants\.tools\[0\]/],
    ['grants.maxCalls', (d: any) => { d.grants.maxCalls = 0; }, /grants\.maxCalls/],
    ['grants.timeoutMs', (d: any) => { d.grants.timeoutMs = 1.5; }, /grants\.timeoutMs/],
    ['grants.query', (d: any) => { d.grants.query = 'devices'; }, /grants\.query must be/],
    ['grants.query.selector', (d: any) => { d.grants.query.selector = ''; }, /grants\.query\.selector/],
    ['grants.query.outputSchemaSha256', (d: any) => { d.grants.query.outputSchemaSha256 = '00'; }, /outputSchemaSha256/],
    ['grants.children', (d: any) => { d.grants.children = [null]; }, /grants\.children\[0\] must be an operation/],
    ['a child\'s grants digest', (d: any) => { d.grants.children = [{ ...CHILD, grantsDigest: 'x' }]; }, /children\[0\]\.grantsDigest/],
    ['name', (d: any) => { d.name = 7; }, /name/],
    ['description', (d: any) => { d.description = 7; }, /description/],
  ])('refuses one with a bad %s', (_field, change, message) => {
    const raw = json();
    change(raw);
    expect(() => callDefinitionFrom(raw)).toThrow(message);
  });

  it('is one a buyer may trust when its grants have their digest, and its time limit leaves a call its margin', () => {
    const longest = CALL_LIMITS.maxTimeoutMs - CALL_LIMITS.operationTimeMarginMs;
    expect(isCanonicalDefinition(OPERATION)).toBe(true);
    expect(isCanonicalDefinition({ ...OPERATION, grants: { ...OPERATION.grants, maxCalls: 9 } })).toBe(false);
    expect(isCanonicalDefinition(operationOf({ grants: { timeoutMs: longest } }))).toBe(true);
    expect(isCanonicalDefinition(operationOf({ grants: { timeoutMs: longest + 1 } }))).toBe(false);
  });
});

describe("an operation's call", () => {
  it('takes a JSON array as given, none given as an empty one', () => {
    expect(callInputsOf(OPERATION, OPERATION_INPUTS)).toBe(OPERATION_INPUTS);
    expect(callInputsOf(OPERATION, undefined)).toEqual([]);
    expect(callInputsOf(OPERATION, null)).toEqual([]);
  });

  const nested = (depth: number): unknown => (depth === 0 ? 'leaf' : [nested(depth - 1)]);
  it.each([
    ['an object', { line: 'A' }, /JSON array/],
    ['text', 'A', /JSON array/],
    ['over 64 KiB', ['x'.repeat(CALL_LIMITS.operationInputBytes)], /at most 65536 bytes/],
    ['nested over 20 deep', nested(CALL_LIMITS.operationInputDepth + 1), /nested at most 20 deep/],
    ['a number JSON has not', [Number.NaN], /JSON of at most/],
  ])('refuses inputs that are %s', (_what, raw, message) => {
    expect(() => callInputsOf(OPERATION, raw)).toThrow(message);
  });

  it('gives its outputs, as text, within the limits', () => {
    const limits = { maxRows: 2, maxResultBytes: 1_000 };
    expect(operationOutputOf(OPERATION_OUTPUT, limits)).toBe(OPERATION_OUTPUT);
    expect(callOutputOf(OPERATION, OPERATION_OUTPUT, limits)).toBe(OPERATION_OUTPUT);
    expect(callOutputOf(definitionOf(), { bindings: [] }, limits)).toEqual({ bindings: [] });
    const refusedAs = (raw: unknown, at = limits) => {
      try {
        operationOutputOf(raw, at);
      } catch (err) {
        return (err as CallOutputError).code;
      }
      return 'kept';
    };
    expect(refusedAs({ bindings: [] })).toBe('Malformed');
    expect(refusedAs([{ device: 'x' }])).toBe('Malformed');
    expect(refusedAs(['a', 'b', 'c'])).toBe('ResultTooLarge');
    expect(refusedAs(['x'.repeat(1_000)])).toBe('ResultTooLarge');
    expect(refusedAs(['\ud800'])).toBe('Malformed');
  });

  it('gives the one fixed answer that its program failed on the call, and nothing else in its place', () => {
    const limits = { maxRows: 2, maxResultBytes: 1_000 };
    expect(operationOutputOf({ failed: 'the operation failed' }, limits)).toBe(OPERATION_FAILED);
    // Within the offer's bytes as any output: its RFC 8785 JSON is 33 bytes.
    expect(new TextEncoder().encode(canonicalizeJson(OPERATION_FAILED as never)).length).toBe(33);
    expect(operationOutputOf(OPERATION_FAILED, { maxRows: 2, maxResultBytes: 33 })).toBe(OPERATION_FAILED);
    expect(() => operationOutputOf(OPERATION_FAILED, { maxRows: 2, maxResultBytes: 32 })).toThrow(expect.objectContaining({ code: 'ResultTooLarge' }));
    expect(callOutputOf(OPERATION, OPERATION_FAILED, limits)).toBe(OPERATION_FAILED);
    expect(Object.isFrozen(OPERATION_FAILED)).toBe(true);
    for (const near of [{ failed: 'no such line: A' }, { failed: 'the operation failed', why: 'no such line' }, { failed: true }, {}]) {
      expect(isOperationFailure(near)).toBe(false);
      expect(() => operationOutputOf(near, limits)).toThrow(CallOutputError);
    }
    // A saved query has no such answer.
    expect(() => callOutputOf(definitionOf(), OPERATION_FAILED, limits)).toThrow(CallOutputError);
    // Committed to as any output: the same each time, and not the outputs'.
    expect(callCommitmentOf(OPERATION, OPERATION_INPUTS, { failed: 'the operation failed' })).toBe(callCommitmentOf(OPERATION, OPERATION_INPUTS, OPERATION_FAILED));
    expect(callCommitmentOf(OPERATION, OPERATION_INPUTS, OPERATION_FAILED)).not.toBe(callCommitmentOf(OPERATION, OPERATION_INPUTS, OPERATION_OUTPUT));
  });

  it('commits to what runs, by its service id, the inputs and the outputs, tagged 0xfe', () => {
    const json = canonicalizeJson(['graph-operation', OPERATION.operationIri, callServiceIdOf(OPERATION), OPERATION_INPUTS, OPERATION_OUTPUT] as never);
    const commitment = ethers.keccak256(ethers.concat([new Uint8Array([0xfe]), ethers.toUtf8Bytes(json)]));
    expect(callCommitmentOf(OPERATION, OPERATION_INPUTS, OPERATION_OUTPUT)).toBe(commitment);
    expect(callCommitmentOf(OPERATION, [], OPERATION_OUTPUT)).not.toBe(commitment);
    expect(callCommitmentOf(OPERATION, OPERATION_INPUTS, ['{}'])).not.toBe(commitment);
    // Not to its name or description: its sellers under other names, and a seller after a rename, commit alike.
    const renamed = { ...OPERATION, name: 'Hottest, renamed', description: 'Another description' };
    expect(definitionDigestOf(renamed)).not.toBe(definitionDigestOf(OPERATION));
    expect(callCommitmentOf(renamed, OPERATION_INPUTS, OPERATION_OUTPUT)).toBe(commitment);
    // What runs is another commitment.
    expect(callCommitmentOf({ ...OPERATION, sourceHash: 'f'.repeat(64) }, OPERATION_INPUTS, OPERATION_OUTPUT)).not.toBe(commitment);
  });
});

describe("an operation's offer", () => {
  const unsigned = (definition: GraphOperationDefinition = OPERATION): Omit<CallServiceOffer, 'signature'> => ({
    seller: 7n, serviceId: callServiceIdOf(definition), serviceClass: SERVICE_CLASS_QUERY, unit: 'call', kind: 'graph-operation', contextGraphId: SOLD_GRAPH,
    target: callTargetOf(definition), definitionDigest: definitionDigestOf(definition), definition, maxRows: CALL_LIMITS.maxRows, maxResultBytes: 65_536,
    timeoutMs: 30_000, capacity: 2, peerId: 'seller-peer', pricePerUnit: 70n, priceEpoch: 10, validUntilEpoch: 22, withdrawn: false, signedAt: 1_000,
  });
  const rowOf = (offer: CallServiceOffer) => {
    const row: Record<string, string> = {};
    for (const q of callServiceOfferQuads(offer)) if (q.predicate.startsWith(MARKETPLACE_NS)) row[q.predicate.slice(MARKETPLACE_NS.length)] = q.object;
    return row;
  };

  it('is read back as it was signed, its definition with it', async () => {
    const offer = await signCallServiceOffer(signer, SELLER.address, DOMAIN, unsigned());
    expect(callServiceOffersFromBindings([rowOf(offer)])).toEqual([offer]);
  });

  it('is dropped when its definition does not compute to what it signs', async () => {
    const lit = (v: string) => JSON.stringify(v);
    const tampered = { ...OPERATION, grants: { ...OPERATION.grants, maxCalls: 200 } };
    const slow = operationOf({ grants: { timeoutMs: CALL_LIMITS.maxTimeoutMs - CALL_LIMITS.operationTimeMarginMs + 1 } });
    const row = rowOf(await signCallServiceOffer(signer, SELLER.address, DOMAIN, unsigned()));
    // Grants that are not those its digest names, under the digest of that definition as written.
    expect(callServiceOffersFromBindings([{ ...row, definition: lit(callDefinitionText(tampered)), definitionDigest: lit(definitionDigestOf(tampered)) }])).toEqual([]);
    // A definition of another operation than the service id names.
    const other = operationOf({ sourceHash: 'f6'.repeat(32) });
    expect(callServiceOffersFromBindings([{ ...row, definition: lit(callDefinitionText(other)), definitionDigest: lit(definitionDigestOf(other)) }])).toEqual([]);
    // One that may take longer than a call.
    const slowRow = rowOf(await signCallServiceOffer(signer, SELLER.address, DOMAIN, unsigned(slow)));
    expect(callServiceOffersFromBindings([slowRow])).toEqual([]);
  });
});
