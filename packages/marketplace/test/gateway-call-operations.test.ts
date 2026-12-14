// SPDX-License-Identifier: Apache-2.0
/**
 * The gateway's calls to approved operations against MockChainAdapter, with
 * the real seller in the same process, its backend keeping each call's answer
 * by its request digest as the Graph Computer's execution records do: an
 * operation listed with its program, what it may run and its inputs' bounds,
 * a call named by its service id (by its IRI, it is refused with the ids that
 * sell it), its inputs checked before anything is signed, its outputs checked
 * against its receipt, a program's failure paid as its fixed answer, a seller
 * that could not run a call left out for thirty seconds, and a repeat that
 * reaches the seller after a restart answered from the record. A seller that
 * names it otherwise than the offer the call was shaped from, or renames it
 * before a repeat, is answered alike: its receipt commits to what runs.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, SERVICE_CLASS_QUERY, marketplaceChainOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import {
  AccessKeys,
  Buyer,
  BuyerStore,
  CALL_LIMITS,
  CALL_RETRY_MS,
  OPERATION_FAILED,
  DEFAULT_STOP_SERVING_SECONDS,
  Gateway,
  Router,
  Seller,
  callServiceIdOf,
  callServicesView,
  decodeMessage,
  definitionDigestOf,
  encodeMessage,
  runCall,
  signCallServiceOffer,
  type AccessKey,
  type CallServiceOffer,
  type GatewayAnswer,
  type GraphOperationDefinition,
  type QuoteResponse,
  type SellerResponse,
} from '../src/index.js';
import { FakeOperationBackend, OPERATION_INPUTS, OPERATION_OUTPUT, operationOf } from './fixtures/call-services.js';

const NODE = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const OPERATION = operationOf();
const OP = callServiceIdOf(OPERATION);
const OTHER_PROGRAM = operationOf({ sourceHash: 'f6'.repeat(32) });
/** The operation under another name and description: the same service, as another seller, or a rename, says it. */
const RENAMED: GraphOperationDefinition = { ...OPERATION, name: 'Hottest device, named anew', description: 'Another description' };
const PRICE = 70n;

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let backend: FakeOperationBackend;
let seller: Seller;
let gateway: Gateway;
let caller: { key: AccessKey };
let callOffers: CallServiceOffer[];
let sends: number;
/** What the seller's answer becomes on its way back. */
let tamper: ((answer: SellerResponse) => unknown) | undefined;
/** Whether the next answer is lost on its way back, with the seller restarting before the call comes again. */
let loseNext: boolean;
/** What the seller's backend reads once it restarts, if it reads another definition then. */
let restartAs: GraphOperationDefinition | undefined;
/** The router's clock: how long it leaves a seller out. */
let now: number;

const body = (a: GatewayAnswer) => a.body as any;

/** A seller of the operation, its call setting naming no id: the one its approval names is read at load. */
async function startSeller(): Promise<Seller> {
  const started = new Seller({
    chain, dir: join(dir, 'seller'), signer: NODE.address, peerId: 'seller-peer', stopServingSeconds: DEFAULT_STOP_SERVING_SECONDS, tickSeconds: 300,
    services: [], calls: [{ pricePerUnit: PRICE, capacity: 2, timeoutMs: 30_000, maxRows: CALL_LIMITS.maxRows, maxResultBytes: 65_536, backend }],
  });
  await started.load();
  await started.tick();
  return started;
}

/** A buyer node funding the operation; a seller of it; offers of `definitions`, as the seller signed them. */
async function setUp(definitions: GraphOperationDefinition[] = [OPERATION]): Promise<void> {
  await mock.ensureProfile();
  const buyer = new Buyer({ chain, store: new BuyerStore(join(dir, 'buyer')), config: { enabled: true, buyerWallet: NODE.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  const { epoch } = await chain.getEpochTimes();
  await buyer.fund({ epoch, source: { kind: 'wallet' }, services: [{ serviceId: OP, serviceClass: SERVICE_CLASS_QUERY, value: 10n ** 6n, maxPricePerUnit: 100n }] });
  seller = await startSeller();
  const domain = (await chain.getMarketplaceContracts()).requestDomain;
  const terms = { seller: seller.gate.identityId, capacity: 2, peerId: 'seller-peer', priceEpoch: epoch, validUntilEpoch: epoch + 12, withdrawn: false, signedAt: 1 };
  callOffers = await Promise.all(definitions.map((definition) => signCallServiceOffer(chain, NODE.address, domain, {
    ...terms, serviceId: callServiceIdOf(definition), serviceClass: SERVICE_CLASS_QUERY, unit: 'call', kind: 'graph-operation',
    contextGraphId: definition.contextGraphId, target: definition.operationIri, definitionDigest: definitionDigestOf(definition), definition,
    maxRows: CALL_LIMITS.maxRows, maxResultBytes: 65_536, timeoutMs: 30_000, pricePerUnit: PRICE,
  })));
  const router = new Router({
    chain, offers: async () => [], callOffers: async () => callOffers,
    quote: async (_peer, services) => seller.quote({ services }) as Promise<QuoteResponse>,
    clock: () => now,
  });
  const keys = new AccessKeys(join(dir, 'buyer'));
  gateway = new Gateway({
    chain, buyerWallet: NODE.address, store: buyer.store, router, keys,
    send: async (_peer, payload) => {
      sends++;
      const answer = await seller.serve(decodeMessage(payload), 'buyer-peer');
      if (loseNext) {
        // The answer is lost on its way back, and the seller restarts, its memory empty, before the call comes again.
        loseNext = false;
        if (restartAs) backend.definition = restartAs;
        seller = await startSeller();
        return new TextEncoder().encode('RESPONSE_GONE');
      }
      return encodeMessage(tamper ? tamper(answer) : answer);
    },
    modelOf: async () => undefined,
  });
  await gateway.load();
  caller = { key: (await keys.make({ label: 'test-agent', budget: 10n ** 30n, services: null, rps: 1_000, expiresAt: null }, 0)).key };
}

const run = (raw: unknown) => runCall(gateway, caller, raw);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-call-operations-'));
  mock = new MockChainAdapter('mock:31337', NODE.address);
  mock.setMockACKSigner(NODE);
  chain = marketplaceChainOf(mock)!;
  backend = new FakeOperationBackend();
  sends = 0;
  tamper = undefined;
  loseNext = false;
  restartAs = undefined;
  now = Date.now();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('an operation listed', () => {
  it('says what its program is, what it may run, and the bounds of the inputs it takes', async () => {
    await setUp();
    expect(body(await callServicesView(gateway)).data).toEqual([{
      id: OPERATION.operationIri, object: 'call_service', service_id: OP, kind: 'graph-operation', name: OPERATION.name, description: OPERATION.description,
      contextGraphId: OPERATION.contextGraphId, programIri: OPERATION.programIri, sourceHash: OPERATION.sourceHash, grants: OPERATION.grants,
      inputs: { type: 'array', maxBytes: CALL_LIMITS.operationInputBytes, maxDepth: CALL_LIMITS.operationInputDepth },
      sellers: 1, priceMin: '70', priceMinTrac: expect.any(String), priceMax: '70', priceMaxTrac: expect.any(String), funded: true,
    }]);
  });
});

describe('an operation called through the gateway', () => {
  it('is paid one unit and answers its outputs, named by its service id', async () => {
    await setUp();
    const answer = await run({ service: OP.toUpperCase().replace('0X', '0x'), inputs: OPERATION_INPUTS });
    expect(answer.status).toBe(200);
    expect(body(answer)).toMatchObject({
      object: 'call', service: OPERATION.operationIri, kind: 'graph-operation', output: OPERATION_OUTPUT,
      marketplace: { serviceId: OP, units: 1, value: '70', seller: Number(seller.gate.identityId) },
    });
    expect(backend.runs[0]!.inputs).toEqual(OPERATION_INPUTS);
    expect((await run({ service: OP })).status).toBe(200);
    expect(backend.runs[1]!.inputs).toEqual([]);
    expect(backend.executions).toBe(2);
  });

  it('refuses inputs that are not a bounded JSON array, before anything is signed or sent', async () => {
    await setUp();
    const answer = await run({ service: OP, inputs: { line: 'A' } });
    expect([answer.status, body(answer).error.code]).toEqual([400, 'bad_inputs']);
    expect(body(await run({ service: OP, inputs: ['x'.repeat(CALL_LIMITS.operationInputBytes)] })).error.message).toMatch(/at most 65536 bytes/);
    expect(sends).toBe(0);
  });

  it('refuses an operation named by its IRI before anything is signed, and names the ids that sell it', async () => {
    await setUp([OPERATION, OTHER_PROGRAM, OPERATION]);
    const answer = await run({ service: OPERATION.operationIri, inputs: OPERATION_INPUTS });
    expect([answer.status, body(answer).error.code]).toEqual([400, 'service_id_required']);
    expect(body(answer).serviceIds).toEqual([OP, callServiceIdOf(OTHER_PROGRAM)].sort());
    const unknown = await run({ service: 'urn:example:operation:none', inputs: OPERATION_INPUTS });
    expect([unknown.status, body(unknown).error.code]).toEqual([404, 'unknown_service']);
    expect(sends).toBe(0);
    expect((await run({ service: OP, inputs: OPERATION_INPUTS })).status).toBe(200);
  });

  it.each([
    ['other outputs than its receipt commits to', ['{}']],
    ['an output that is not its outputs, as text', [{ device: 'x' }]],
  ])('refuses %s', async (_what, output) => {
    await setUp();
    tamper = (a) => (a.ok ? { ...a, result: { kind: 'call', output } } : a);
    const answer = await run({ service: OP, inputs: OPERATION_INPUTS });
    expect([answer.status, body(answer).problem]).toEqual([502, 'result_mismatch']);
  });

  it('is paid one unit when its program failed on the call, and its seller stays in routing', async () => {
    await setUp();
    backend.next = OPERATION_FAILED;
    const failed = await run({ service: OP, inputs: OPERATION_INPUTS });
    expect(failed.status).toBe(200);
    expect(body(failed)).toMatchObject({ kind: 'graph-operation', output: OPERATION_FAILED, marketplace: { serviceId: OP, units: 1, value: '70' } });
    backend.next = OPERATION_OUTPUT;
    const next = await run({ service: OP, inputs: ['urn:example:line:B'] });
    expect([next.status, body(next).output]).toEqual([200, OPERATION_OUTPUT]);
  });

  it('leaves its seller out for thirty seconds, not ten minutes, when the seller could not run it', async () => {
    await setUp();
    backend.next = new Error('the sandbox is full');
    const refusal = await run({ service: OP, inputs: OPERATION_INPUTS });
    expect([refusal.status, body(refusal).sellerCode, body(refusal).retry]).toEqual([502, 'UpstreamError', true]);
    backend.next = OPERATION_OUTPUT;
    expect([(await run({ service: OP, inputs: OPERATION_INPUTS })).status]).toEqual([503]);
    now += CALL_RETRY_MS;
    expect((await run({ service: OP, inputs: OPERATION_INPUTS })).status).toBe(200);
  });

  it('is answered from its execution record when its answer is lost and the seller restarts before the repeat', async () => {
    await setUp();
    loseNext = true;
    const answer = await run({ service: OP, inputs: OPERATION_INPUTS });
    expect(answer.status).toBe(200);
    expect(body(answer).output).toEqual(OPERATION_OUTPUT);
    expect(sends).toBe(2);
    expect(backend.runs.map((r) => r.call.repeat)).toEqual([false, true]);
    expect(backend.executions).toBe(1);
  });

  it('is answered by a seller that names it otherwise than the offer the call was shaped from', async () => {
    // The only offer the gateway holds names it anew; its seller signs as it names it itself: one service, one commitment.
    await setUp([RENAMED]);
    expect(callServiceIdOf(RENAMED)).toBe(OP);
    const answer = await run({ service: OP, inputs: OPERATION_INPUTS });
    expect([answer.status, body(answer).output]).toEqual([200, OPERATION_OUTPUT]);
    expect(backend.runs[0]!.definition.name).toBe(OPERATION.name);
  });

  it('is answered from its execution record when the seller restarts renamed before the repeat', async () => {
    await setUp();
    loseNext = true;
    restartAs = RENAMED;
    const answer = await run({ service: OP, inputs: OPERATION_INPUTS });
    expect([answer.status, body(answer).output]).toEqual([200, OPERATION_OUTPUT]);
    expect(backend.runs.map((r) => [r.call.repeat, r.definition.name])).toEqual([[false, OPERATION.name], [true, RENAMED.name]]);
    expect(backend.executions).toBe(1);
  });
});
