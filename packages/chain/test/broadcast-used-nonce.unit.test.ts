// SPDX-License-Identifier: Apache-2.0
/**
 * "Nonce too low" after an attempt whose answer was lost: the nonce may be used by this very
 * transaction, mined in the meantime. An endpoint that holds it settles that; otherwise the outcome
 * is unknown, never a failure. The endpoints are provider objects without HTTP.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { retryBroadcastEndpointSet } from '../src/evm-adapter-rpc.js';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { _resetRpcFailoverStatsForTest } from '../src/rpc-failover-log.js';
import { TRANSACTION_LOOKUP_REPEAT_MS } from '../src/transaction-lookup.js';
import { makeClient, recorder, retryable429 } from './rpc-failover-test-helpers.js';

const URLS = ['https://primary.example', 'https://backup.example'];
const HASH = `0x${'12'.repeat(32)}`;
const lostAnswer = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
const usedNonce = () => Object.assign(
  new Error('nonce has already been used: nonce too low: next nonce 13, tx nonce 12'), { code: 'NONCE_EXPIRED' });

/** An endpoint whose sends end as `sends` says, in turn, and whose lookups give `lookups`, in turn. */
function endpoint(sends: Array<(() => Error) | undefined>, ...lookups: unknown[]) {
  let send = 0;
  let lookup = 0;
  return {
    broadcastTransaction: recorder(async (_signedTx: string) => {
      const failure = sends[Math.min(send, sends.length - 1)];
      send += 1;
      if (failure) throw failure();
      return {};
    }),
    getTransaction: recorder(async (_hash: string) => {
      const held = lookups[Math.min(lookup, lookups.length - 1)] ?? null;
      lookup += 1;
      if (held instanceof Error) throw held;
      return held;
    }),
  };
}

/** How a send ends, with the pause between two lookups on a fake clock. */
async function outcomeOf(work: () => Promise<unknown>, withinMs = 2 * TRANSACTION_LOOKUP_REPEAT_MS + 1_000): Promise<any> {
  vi.useFakeTimers();
  const outcome = work().then(() => 'sent', (error) => error);
  await vi.advanceTimersByTimeAsync(withinMs);
  return outcome;
}

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); _resetRpcFailoverStatsForTest(); });

describe('RpcFailoverClient.broadcast: a used nonce after an attempt that may have been accepted', () => {
  it.each([
    ['mined', { hash: HASH, blockNumber: 7 }],
    ['pending', { hash: HASH, blockNumber: null }],
  ])('counts the transaction as sent when an endpoint holds it %s', async (_name, held) => {
    const client = makeClient([endpoint([lostAnswer]), endpoint([usedNonce], held)], URLS);
    await expect(client.broadcast('0xsigned', HASH, 'unit write')).resolves.toBeUndefined();
  });

  it.each([
    ['no endpoint holds it', null],
    ['the lookup fails', new Error('missing response')],
  ])('reports an unknown outcome that names the transaction when %s', async (_name, held) => {
    const client = makeClient([endpoint([lostAnswer], held), endpoint([usedNonce], held)], URLS);
    const thrown = await outcomeOf(() => client.broadcast('0xsigned', HASH, 'unit write'));
    expect(thrown).toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED', txHash: HASH, mayHaveBeenAccepted: true });
    expect(thrown.message).not.toMatch(/nonce/i);
  });

  it.each([
    ['is the first answer', [endpoint([usedNonce]), endpoint([undefined])]],
    ['follows a throttled request, which sent nothing', [endpoint([retryable429]), endpoint([usedNonce])]],
  ])('stays a refusal when it %s and no endpoint holds the transaction', async (_name, endpoints) => {
    expect(await outcomeOf(() => makeClient(endpoints, URLS).broadcast('0xsigned', HASH, 'unit write')))
      .toMatchObject({ code: 'NONCE_EXPIRED' });
    for (const { getTransaction } of endpoints) expect(getTransaction.calls).toEqual([[HASH], [HASH]]);
  });

  it.each([
    ['counts the transaction as sent when an endpoint holds it only a few seconds later', { hash: HASH, blockNumber: null }, 'sent'],
    ['reports an unknown outcome when the second lookup gets no answer', new Error('missing response'),
      { code: 'RPC_ENDPOINTS_EXHAUSTED', txHash: HASH, mayHaveBeenAccepted: true }],
  ])('%s', async (_name, second, expected) => {
    const gateway = endpoint([usedNonce], null, second);
    const outcome = await outcomeOf(() => makeClient([gateway], URLS.slice(0, 1)).broadcast('0xsigned', HASH, 'unit write'));
    if (typeof expected === 'string') expect(outcome).toBe(expected);
    else expect(outcome).toMatchObject(expected);
    expect(gateway.broadcastTransaction.calls).toHaveLength(1);
    expect(gateway.getTransaction.calls).toHaveLength(2);
  });

  it('counts the transaction as sent when a refusal is the first answer and an endpoint holds it', async () => {
    // A gateway that sent it to two servers: one took it, the other one answered.
    const gateway = endpoint([usedNonce], { hash: HASH, blockNumber: 7 });
    await expect(makeClient([gateway], URLS.slice(0, 1)).broadcast('0xsigned', HASH, 'unit write')).resolves.toBeUndefined();
    expect(gateway.broadcastTransaction.calls).toHaveLength(1);
  });

  it('reports an unknown outcome when a refusal is the first answer and the lookup gets none', async () => {
    const client = makeClient([endpoint([usedNonce], new Error('missing response'))], URLS.slice(0, 1));
    const thrown = await outcomeOf(() => client.broadcast('0xsigned', HASH, 'unit write'));
    expect(thrown).toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED', txHash: HASH, mayHaveBeenAccepted: true });
    expect(thrown.message).toContain('no endpoint answered whether it has the transaction');
  });
});

describe('a used nonce on the second pass over the endpoints', () => {
  async function twoPasses(held: unknown, second = usedNonce) {
    const only = endpoint([lostAnswer, second], held);
    const client = makeClient([only], URLS.slice(0, 1));
    const outcome = await outcomeOf(() => retryBroadcastEndpointSet(() => client.broadcast('0xsigned', HASH, 'unit write')));
    expect(only.broadcastTransaction.calls).toHaveLength(2);
    return outcome;
  }

  it('counts the transaction as sent when the endpoint holds it', async () => {
    expect(await twoPasses({ hash: HASH, blockNumber: 7 })).toBe('sent');
  });

  it('leaves the outcome of the first pass standing when it does not', async () => {
    expect(await twoPasses(null)).toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED', txHash: HASH, mayHaveBeenAccepted: true });
    // Nor does a second pass that sent nothing at all.
    expect(await twoPasses(null, retryable429)).toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED', mayHaveBeenAccepted: true });
  });
});

describe('a publish whose accepted send lost its answer', () => {
  it('ends with its receipt, signed and recorded once', async () => {
    const signer = new ethers.Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
    const signedTx = await signer.signTransaction({
      type: 2, chainId: 100n, nonce: 12, gasLimit: 100_000n, to: signer.address, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n,
    });
    const txHash = ethers.Transaction.from(signedTx).hash!;
    const blockHash = `0x${'cd'.repeat(32)}`;
    const only = {
      ...endpoint([lostAnswer, usedNonce], { hash: txHash, blockNumber: 7 }),
      send: async () => '0x64',
      getBlock: async (tag: number) => ({ number: tag, hash: blockHash }),
      getBlockNumber: async () => 9,
      getTransactionReceipt: async (hash: string) => ({ hash, blockNumber: 7, blockHash, index: 0, status: 1, logs: [] }),
    };
    const adapter: any = new EVMChainAdapter({
      rpcUrl: 'http://127.0.0.1:59998', privateKey: signer.privateKey, chainId: 'gnosis:100',
      hubAddress: '0x0000000000000000000000000000000000000001', receiptTimeoutMs: 5_000,
    });
    adapter.providers = [only];
    adapter.validatedRpcEndpoint = () => ({ rpcUrl: 'http://127.0.0.1:59998', providerForRequest: async () => only });
    const build = recorder(async () => ({ signedTx, txHash, nonce: 12 }));
    const onBroadcast = recorder(async (_signal: unknown) => undefined);

    const receipt = await adapter.dispatchSerializedV10Write(
      signer, 'publish', onBroadcast, build, () => { throw new Error('null receipt'); });

    expect(receipt).toMatchObject({ hash: txHash, status: 1 });
    expect(build.calls).toHaveLength(1);
    expect(onBroadcast.calls).toEqual([[{ txHash, nonce: 12 }]]);
    expect(only.broadcastTransaction.calls).toEqual([[signedTx], [signedTx]]);
  });
});
