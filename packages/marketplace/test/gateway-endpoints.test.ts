// SPDX-License-Identifier: Apache-2.0
/**
 * A budget near its soft ceiling, read through the production adapter at one address that two nodes answer at. The one
 * that gives the headers and the nonces has this node's call that landed last. The one that gives the balances does not,
 * as it is behind or on a fork: what another buyer node used must not pass for that call.
 */
import { ethers } from 'ethers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EVMChainAdapter } from '@origintrail-official/dkg-chain';
import { CHAT, SERVICE, createGatewayFixture } from './gateway-fixture.js';

const [HUB, SETTLEMENT, STORAGE] = ['11', '22', '33'].map((hex) => `0x${hex.repeat(20)}`) as [string, string, string];
const ABI = new ethers.Interface([
  'function getContractAddress(string) view returns (address)', 'function queryInferenceStorage() view returns (address)',
  'function budgetLeft(bytes32, uint8) view returns (uint256)', 'function budgetUsed(bytes32, uint8) view returns (uint96)',
  'function nonceWord(bytes32, uint72, uint64) view returns (uint256)',
]);
/** A call that may cost so much. One of `CHAT` may cost 620. Each costs 120. */
const upTo = (most: number) => ({ ...CHAT, max_tokens: (most - 420) / 10 });

/** An endpoint's error to a call, as ethers hands it on. */
function callError(code: number, message: string): Error {
  const provider = new ethers.JsonRpcProvider('http://127.0.0.1:1', 31337, { staticNetwork: true });
  try {
    return provider.getRpcError({ id: 1, jsonrpc: '2.0', method: 'eth_call', params: [{ to: SETTLEMENT, data: '0x' }, 'latest'] }, { id: 1, error: { code, message } } as never);
  } finally {
    provider.destroy();
  }
}

type Tag = string | { blockHash: string };
type Reference = 'hash' | 'number';
interface Block { number: number; hash: string; used: bigint; nonces: bigint }
const NEWEST = 100;

let fixture: Awaited<ReturnType<typeof createGatewayFixture>>;
let adapter: EVMChainAdapter;
beforeEach(async () => {
  fixture = await createGatewayFixture();
  // The soft ceiling is 950.
  await fixture.setUp(1_000n);
  // This node's call, which it saw land.
  expect((await fixture.call()).status).toBe(200);
  fixture.laterBy(31);
  await fixture.landAll();
  await fixture.gateway.tick();
  adapter = new EVMChainAdapter({ rpcUrl: 'http://127.0.0.1:1', privateKey: `0x${'01'.repeat(32)}`, hubAddress: HUB, chainId: 'evm:31337', allowNoAdminSigner: true });
});
afterEach(async () => {
  adapter.destroy();
  await fixture.close();
});

/**
 * Have the gateway read its balances there. This node's call landed at the block `landedAt`, long after another used 240.
 * What it returns says how each balance and nonce read since its last use was asked for: by a block's hash, or by its number.
 * Of several answers for one, the last counts, as a node that lacks a hash is also asked by number, only for whether it has a
 * block there.
 */
async function readFrom(other: 'behind' | 'on a fork', takes: readonly Reference[], landedAt: number): Promise<() => Record<string, Reference>> {
  let askedBy: Record<string, Reference> = {};
  const [{ request: { nonce } }] = await fixture.ledgerLines('call');
  const chainUpTo = (last: number, forksAt = Infinity) => Array.from({ length: last + 1 }, (_, number): Block => {
    const landed = number >= landedAt && number < forksAt;
    return { number, hash: ethers.id(`block ${number}${number < forksAt ? '' : ' of a fork'}`), used: landed ? 360n : 240n, nonces: landed ? 1n << BigInt(nonce) : 0n };
  });
  const [ahead, balances] = [chainUpTo(NEWEST), other === 'behind' ? chainUpTo(NEWEST - 3) : chainUpTo(NEWEST, NEWEST - 3)];
  const provider = {
    getBlock: async (tag: string | number) => (tag === 'latest' ? ahead.at(-1) : ahead[Number(tag)] ?? null),
    send: async (method: string, [what, tag]: [string | { data: string }, Tag]) => {
      if (typeof what === 'string') return ahead[Number(what)] ?? null;
      if (tag === 'latest') throw new Error('asked for at no block');
      const by = typeof tag === 'string' ? 'number' : 'hash';
      if (!takes.includes(by)) throw callError(-32602, 'invalid argument 1');
      const { name } = ABI.parseTransaction(what)!;
      const chain = name.startsWith('budget') ? balances : ahead;
      const block = typeof tag === 'string' ? chain[Number(tag)] : chain.find(({ hash }) => hash === tag.blockHash);
      if (!block) throw callError(-32000, typeof tag === 'string' ? 'header not found' : 'header for hash not found');
      if (name.startsWith('budget') || name === 'nonceWord') askedBy[name] = by;
      const answers: Record<string, unknown> = {
        getContractAddress: SETTLEMENT, queryInferenceStorage: STORAGE, budgetLeft: 1_000n - block.used, budgetUsed: block.used, nonceWord: block.nonces,
      };
      return ABI.encodeFunctionResult(name, [answers[name]]);
    },
  };
  Object.assign(adapter, { init: async () => {}, readTipProvider: (_label: string, read: (from: typeof provider) => unknown) => read(provider) });
  Object.assign(fixture.gatewayChain, { settlementSnapshot: (...of: Parameters<EVMChainAdapter['settlementSnapshot']>) => adapter.settlementSnapshot(...of) });
  return () => {
    const asked = askedBy;
    askedBy = {};
    return asked;
  };
}

describe.each(['behind', 'on a fork'] as const)('at an address whose balances come from a node %s', (other) => {
  describe.each([
    ['after the last block that both have', NEWEST - 2], ['before one that both have had for long', NEWEST - 50],
  ])('where its own call landed %s', (_when, landedAt) => {
    it.each([
      ['by hash', ['hash', 'number']], ['by number, where it takes no hash', ['number']],
    ] as const)('a budget read %s keeps back what another node used beside it', async (_how, takes) => {
      const askedBy = await readFrom(other, takes, landedAt);
      // By number only where the address takes no hash.
      const by = takes[0];
      // 240 and 120 are used, and 620 is over 950 beside that.
      expect(await fixture.call()).toMatchObject({ status: 402, body: { error: { code: 'soft_ceiling' }, serviceId: SERVICE, left: '590' } });
      expect(askedBy()).toEqual({ budgetUsed: by, budgetLeft: by, nonceWord: by });
      expect((await fixture.call(upTo(590))).status).toBe(200);
      expect(askedBy()).toEqual({ budgetUsed: by, budgetLeft: by, nonceWord: by });
    });
  });

  it('a budget that cannot be read at a block has its calls try again', async () => {
    await readFrom(other, [], NEWEST - 2);
    const sent = await fixture.ledgerLines('call');
    expect(await fixture.call()).toMatchObject({ status: 503, headers: { 'Retry-After': '5' }, body: { error: { code: 'gateway_busy' }, serviceId: SERVICE } });
    expect(await fixture.ledgerLines('call')).toEqual(sent);
  });
});
