// SPDX-License-Identifier: Apache-2.0
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Contract, Interface, ethers } from 'ethers';
import { afterEach, expect, it } from 'vitest';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { loadAbi } from '../src/evm-adapter-abi.js';

const STORAGE = `0x${'44'.repeat(20)}`;
const PUBLISHER = ethers.getAddress(`0x${'22'.repeat(20)}`);
const KA_ID = 7n;
const TX = `0x${'01'.repeat(32)}`;
const BLOCK_HASH = `0x${'34'.repeat(32)}`;
const storageAbi = new Interface(loadAbi('DKGKnowledgeAssets'));

let server: Server | undefined;
afterEach(() => { server?.close(); });

/** An endpoint which has the receipt of the update, and answers reads at its block with `error`. */
async function adapterOver(error: { code: number; message: string }): Promise<EVMChainAdapter> {
  const updated = storageAbi.getEvent('KnowledgeAssetUpdated')!;
  const { topics, data } = storageAbi.encodeEventLog(updated, updated.inputs.map(({ name, type }) =>
    name === 'id' ? KA_ID : type === 'address' ? PUBLISHER : type === 'bytes32' ? ethers.id('root') : type === 'string' ? 'operation' : 1n));
  const place = { blockNumber: '0x4d', blockHash: BLOCK_HASH, transactionHash: TX, transactionIndex: '0x2' };
  const receipt = {
    ...place, status: '0x1', from: PUBLISHER, to: STORAGE, contractAddress: null, cumulativeGasUsed: '0x1', gasUsed: '0x1',
    effectiveGasPrice: '0x1', logsBloom: `0x${'00'.repeat(256)}`, type: '0x2',
    logs: [{ ...place, address: STORAGE, topics, data, logIndex: '0x0', removed: false }],
  };
  const answer = ({ id, method }: { id: number; method: string }) => ({
    jsonrpc: '2.0', id,
    ...(method === 'eth_chainId' ? { result: '0x7a69' } : method === 'eth_getTransactionReceipt' ? { result: receipt } : { error }),
  });
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (part) => { body += part; });
    request.on('end', () => {
      const parsed = JSON.parse(body);
      response.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(answer) : answer(parsed)));
    });
  });
  await new Promise<void>((resolve) => { server!.listen(0, '127.0.0.1', resolve); });
  const adapter = new EVMChainAdapter({
    rpcUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, privateKey: `0x${'ac'.repeat(32)}`,
    hubAddress: `0x${'00'.repeat(19)}01`, chainId: 'evm:31337',
  });
  Object.assign(adapter, { initialized: true, init: async () => {} });
  const internals = adapter as unknown as { contracts: Record<string, Contract>; provider: ethers.JsonRpcProvider };
  internals.contracts.knowledgeAssetStorage = new Contract(STORAGE, storageAbi, internals.provider);
  return adapter;
}

it.each([
  ['is not there yet: worth another look', { code: -32000, message: 'header not found' }, { verified: false, receiptPending: true }],
  ['is refused for another reason: final', { code: -32000, message: 'missing trie node' }, { verified: false }],
])('an update whose receipt an endpoint shows while its block %s', async (_what, error, expected) => {
  const adapter = await adapterOver(error);
  await expect(adapter.verifyKAUpdate(TX, KA_ID, PUBLISHER)).resolves.toEqual(expected);
});
