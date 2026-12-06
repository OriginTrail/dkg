// SPDX-License-Identifier: Apache-2.0
/**
 * `GET /api/marketplace/status` against MockChainAdapter: it answers while
 * buying and selling are off and for any valid token, with the running epoch,
 * the chain its config names, the parts that run, the buyer wallet, the role,
 * the identity, the Marketplace graph and the reference rate; a node without
 * a chain, a chain outage and a chain without the marketplace are refused as
 * the other routes refuse them; and `dkg marketplace status` reads it.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { ethers } from 'ethers';
import { ChainRpcTransportError, HubContractNotFoundError, MockChainAdapter, marketplaceChainOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { Buyer, BuyerStore, NO_FX } from '@origintrail-official/dkg-marketplace';
import { ApiClient } from '../src/api-client.js';
import { registerMarketplaceCommand } from '../src/commands/marketplace.js';
import { handleMarketplaceRoutes } from '../src/daemon/routes/marketplace.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const SECOND = ethers.getAddress(`0x${'0d'.repeat(20)}`);
const AGENT = ethers.getAddress(`0x${'0c'.repeat(20)}`);
const TESTNET = { chain: { chainId: 'base:84532' }, marketplace: { contextGraphId: 'testnet-marketplace' } };

let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let identityId: bigint;

interface Node {
  chain?: MarketplaceChainAdapter | null;
  config?: Record<string, unknown>;
  network?: object | null;
  buyer?: Buyer;
  selling?: boolean;
  wallets?: string[];
  subscribed?: Record<string, boolean>;
  method?: string;
  admin?: boolean;
}

async function status(node: Node = {}): Promise<{ status: number; body: any }> {
  const res: any = Object.assign(new EventEmitter(), { statusCode: 0, body: '' });
  res.writeHead = (code: number) => { res.statusCode = code; };
  res.setHeader = () => undefined;
  res.end = (text: string) => { res.body = text; };
  const path = '/api/marketplace/status';
  const req: any = Object.assign(new EventEmitter(), { method: node.method ?? 'GET', url: path });
  const subscribed = new Map(Object.entries(node.subscribed ?? {}).map(([id, on]) => [id, { subscribed: on }]));
  await handleMarketplaceRoutes({
    req, res, url: new URL(`http://127.0.0.1${path}`), path,
    agent: { marketplaceChain: () => (node.chain === undefined ? chain : node.chain), getSubscribedContextGraphs: () => subscribed },
    config: { nodeRole: 'edge', ...node.config },
    network: node.network === undefined ? TESTNET : node.network,
    marketplace: node.buyer,
    marketplaceSeller: node.selling ? {} : undefined,
    opWallets: { wallets: (node.wallets ?? [SIGNER.address, SECOND]).map((address) => ({ address })) },
    actor: { authentication: node.admin ? requestAuthentication({ kind: 'nodeOperator' }) : requestAuthentication({ kind: 'agent', agentAddress: AGENT }) },
  } as unknown as RequestContext);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : undefined };
}

beforeEach(async () => {
  mock = new MockChainAdapter('mock:31337', SIGNER.address);
  identityId = await mock.ensureProfile();
  chain = marketplaceChainOf(mock)!;
});
afterEach(() => { vi.restoreAllMocks(); });

describe('GET /api/marketplace/status', () => {
  it('answers while buying and selling are off, for any valid token, from the chain and the settings', async () => {
    const times = await chain.getEpochTimes();
    const answer = await status({
      config: { nodeRole: 'core', marketplace: { buyerWallet: SECOND.toLowerCase(), fx: { tracUsd: 0.5, asOf: 1_700_000_000 } } },
      subscribed: { 'testnet-marketplace': true },
    });
    expect(answer).toEqual({
      status: 200,
      body: {
        buying: false,
        selling: false,
        role: 'core',
        epoch: times.epoch,
        startsAt: times.startsAt,
        endsAt: times.endsAt,
        epochSeconds: times.endsAt - times.startsAt,
        chain: { chainId: 84532, name: 'Base Sepolia' },
        // What the settings would have the buyer pay from: the wallet they name.
        buyerWallet: SECOND,
        identityId: Number(identityId),
        graph: { id: 'testnet-marketplace', admitted: true },
        fx: { tracUsd: 0.5, source: 'config', asOf: 1_700_000_000 },
      },
    });
  });

  it('says which parts run, and the running buyer pays from its own wallet', async () => {
    const buyer = new Buyer({
      chain, store: new BuyerStore('/nonexistent'), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 },
    });
    const answer = await status({ buyer, selling: true, config: { marketplace: { enabled: true, buyerWallet: SECOND } } });
    expect(answer.body).toMatchObject({ buying: true, selling: true, role: 'edge', buyerWallet: SIGNER.address });
  });

  it("names the node's own graph, else the network's, and says it admitted the node once the node subscribes", async () => {
    expect((await status({ config: { marketplace: { contextGraphId: 'own-graph' } }, subscribed: { 'own-graph': false } })).body.graph)
      .toEqual({ id: 'own-graph', admitted: false });
    // A block that names no graph takes the network's, as the buyer and the seller do; a node without a block too.
    expect((await status({ config: { marketplace: { enabled: false } } })).body.graph).toEqual({ id: 'testnet-marketplace', admitted: false });
    expect((await status({ config: {} })).body.graph).toEqual({ id: 'testnet-marketplace', admitted: false });
    // An empty id leaves the node without one, and so does a network that names none.
    expect((await status({ config: { marketplace: { contextGraphId: '' } } })).body.graph).toBeNull();
    expect((await status({ network: { chain: { chainId: 'base:84532' } } })).body.graph).toBeNull();
  });

  it('answers no buyer wallet when the settings name none it can use, and no rate when theirs is not one', async () => {
    expect((await status({ config: {} })).body.buyerWallet).toBe(SIGNER.address);
    expect((await status({ config: { marketplace: { buyerWallet: AGENT } } })).body.buyerWallet).toBeNull();
    expect((await status({ wallets: [] })).body.buyerWallet).toBeNull();
    expect((await status({ config: { marketplace: { fx: { tracUsd: -1 } } } })).body.fx).toEqual(NO_FX);
  });

  it("asks the chain its id when the config names none, and answers no identity for a node without one", async () => {
    vi.spyOn(chain, 'getIdentityId').mockResolvedValue(0n);
    const answer = await status({ network: null, config: { chain: { type: 'evm' } } });
    expect(answer.body).toMatchObject({ chain: { chainId: 31337, name: 'Hardhat' }, identityId: null, graph: null });
  });

  it('refuses a node without a chain, a chain without the marketplace and an outage as off or retryable, and anything else as 500', async () => {
    expect(await status({ chain: null })).toEqual({
      status: 503, body: { error: 'The node has no chain with the marketplace', code: 'MarketplaceOff', retryable: true },
    });
    const contracts = vi.spyOn(chain, 'getMarketplaceContracts');
    contracts.mockRejectedValueOnce(new HubContractNotFoundError('ServiceSubscriptions', '0x0000000000000000000000000000000000000001'));
    expect(await status({ network: null })).toEqual({
      status: 503, body: { error: 'The chain has no marketplace contracts', code: 'MarketplaceOff', retryable: true },
    });
    const times = vi.spyOn(chain, 'getEpochTimes');
    times.mockRejectedValueOnce(new ChainRpcTransportError('RPC_TIMEOUT', 'timed out after 30000ms'));
    expect(await status()).toMatchObject({ status: 504, body: { code: 'TIMEOUT', retryable: true } });
    times.mockRejectedValueOnce(new Error('call failed at https://rpc.example/key'));
    const failed = await status();
    expect(failed).toMatchObject({ status: 500, body: { code: 'Error', retryable: false } });
    expect(failed.body.error).not.toContain('rpc.example');
  });

  it('is a read only: any other method meets the routes as before', async () => {
    expect((await status({ method: 'POST', admin: true })).body).toMatchObject({ code: 'MarketplaceOff' });
    const buyer = new Buyer({
      chain, store: new BuyerStore('/nonexistent'), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 },
    });
    expect(await status({ method: 'POST', admin: true, buyer })).toEqual({ status: 404, body: { error: 'Not found' } });
  });
});

describe('dkg marketplace status', () => {
  it('reads the status route', async () => {
    const calls: unknown[][] = [];
    vi.spyOn(ApiClient, 'connect').mockResolvedValue({
      marketplace: async (...args: unknown[]) => { calls.push(args); return { epoch: 7 }; },
    } as unknown as ApiClient);
    const print = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const program = new Command();
    program.exitOverride();
    registerMarketplaceCommand(program);
    await program.parseAsync(['node', 'dkg', 'marketplace', 'status']);
    expect(calls).toEqual([['GET', '/status', undefined]]);
    expect(print).toHaveBeenCalledWith(JSON.stringify({ epoch: 7 }, null, 2));
  });
});
