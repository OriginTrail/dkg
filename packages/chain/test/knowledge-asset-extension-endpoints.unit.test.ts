// SPDX-License-Identifier: Apache-2.0
/**
 * `getKnowledgeAssetExtensionOutcome` over real JSON-RPC endpoints of which
 * some can't answer: one that is down, or has no finalized block or no state
 * at it, neither fails the read nor hides what another one says.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { EVMChainAdapter } from '../src/evm-adapter.js';

const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const CONTRACT = ethers.getAddress('0x00000000000000000000000000000000000000a1');
const NONCE = 7;
const BLOCK = {
  number: '0x64', hash: ethers.id('block'), parentHash: ethers.ZeroHash, timestamp: '0x384', nonce: '0x0000000000000000', difficulty: '0x0', gasLimit: '0x1',
  gasUsed: '0x0', miner: CONTRACT, extraData: '0x', baseFeePerGas: '0x1', transactions: [], logsBloom: '0x', stateRoot: ethers.ZeroHash, receiptsRoot: ethers.ZeroHash,
};

const servers: Server[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

/** An endpoint whose finalized block counts `count` transactions of the wallet; `refuses` answers a method with an error. */
type Endpoint = 'down' | { count: number; refuses?: Record<string, string> };
const FREE = { count: NONCE };
const USED = { count: NONCE + 1 };

async function listen(endpoint: Endpoint): Promise<string> {
  const answer = (method: string): unknown => ({
    eth_chainId: '0x7a69', net_version: '31337', eth_getTransactionReceipt: null, eth_getBlockByNumber: BLOCK,
    eth_getTransactionCount: ethers.toQuantity(endpoint === 'down' ? 0 : endpoint.count), eth_call: ethers.toBeHex(13, 32),
  })[method];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (endpoint === 'down') {
        res.statusCode = 503;
        res.end('unavailable');
        return;
      }
      const reply = ({ id, method }: { id: number; method: string }) => {
        const message = endpoint.refuses?.[method];
        return { jsonrpc: '2.0', id, ...(message ? { error: { code: -32000, message } } : { result: answer(method) }) };
      };
      const asked = JSON.parse(body);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(Array.isArray(asked) ? asked.map(reply) : reply(asked)));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const noState: Endpoint = { ...USED, refuses: { eth_getTransactionCount: 'missing trie node: state is not available' } };
const noFinalized: Endpoint = { ...USED, refuses: { eth_getBlockByNumber: 'invalid argument 0: finalized' } };

it.each<[string, Endpoint[], unknown]>([
  ['the nonce free, another endpoint down', [FREE, 'down'], null],
  ['one down, the nonce free on another', ['down', FREE], null],
  ['one down, the nonce used on another', ['down', USED], { never: true }],
  ['no state at the finalized block', [noState], null],
  ['no finalized block', [noFinalized], null],
  ['neither on the first two, the nonce used on the third', [noState, noFinalized, USED], { never: true }],
])('%s', async (_, endpoints, expected) => {
  const urls = await Promise.all(endpoints.map(listen));
  const adapter = new EVMChainAdapter({
    rpcUrl: urls[0]!, rpcUrls: urls, privateKey: KEY, hubAddress: '0x0000000000000000000000000000000000000001', chainId: 'evm:31337',
  });
  Object.assign(adapter, {
    init: async () => undefined,
    contracts: { knowledgeAssetStorage: new ethers.Contract(CONTRACT, ['function getEndEpoch(uint256) view returns (uint40)']) },
  });
  const signedTx = await new ethers.Wallet(KEY).signTransaction({ to: CONTRACT, nonce: NONCE, chainId: 31337, gasLimit: 1n, gasPrice: 1n });
  expect(await adapter.getKnowledgeAssetExtensionOutcome({ kaId: '42', endEpoch: 13, tokenAmount: '5', signedTx, txHashes: [ethers.id('sent')] })).toEqual(expected);
});
