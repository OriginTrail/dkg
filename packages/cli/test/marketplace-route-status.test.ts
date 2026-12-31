// SPDX-License-Identifier: Apache-2.0
/**
 * `GET /api/marketplace/status` against MockChainAdapter: it answers while
 * buying and selling are off and for any valid token, with the running epoch,
 * the chain its config names, the parts that run, the buyer wallet, the role,
 * the identity, the Marketplace graph and whether it admits the node (by its
 * admission read, not the node's subscription, while the chain is read), and
 * the reference rate; a
 * node without a chain, a chain outage and a chain without the marketplace
 * are refused as the other routes refuse them; and `dkg marketplace status`
 * reads it.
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
import { admitsWithin } from '../src/daemon/routes/marketplace-status.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const SECOND = ethers.getAddress(`0x${'0d'.repeat(20)}`);
const AGENT = ethers.getAddress(`0x${'0c'.repeat(20)}`);
const TESTNET = { chain: { chainId: 'base:84532' }, marketplace: { contextGraphId: 'testnet-marketplace' } };

let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let identityId: bigint;

/** A graph's answer to an admission read: a decision, a read that fails, or `allowed` 20 ms after it is asked. */
type Admission = 'allowed' | 'denied' | 'unavailable' | 'fails' | 'slow';
/** What the route asked and was answered, in order. */
let asked: string[];

interface Node {
  chain?: MarketplaceChainAdapter | null;
  config?: Record<string, unknown>;
  network?: object | null;
  buyer?: Buyer;
  selling?: boolean;
  wallets?: string[];
  subscribed?: Record<string, boolean>;
  /** Each graph's admission of the node's default agent, by id; refused when not named. */
  admission?: Record<string, Admission>;
  method?: string;
  /** An agent's token asks; the node operator does otherwise. */
  byAgent?: boolean;
}

let authority: ReturnType<typeof vi.fn>;

async function status(node: Node = {}): Promise<{ status: number; body: any }> {
  const res: any = Object.assign(new EventEmitter(), { statusCode: 0, body: '' });
  res.writeHead = (code: number) => { res.statusCode = code; };
  res.setHeader = () => undefined;
  res.end = (text: string) => { res.body = text; };
  const path = '/api/marketplace/status';
  const req: any = Object.assign(new EventEmitter(), { method: node.method ?? 'GET', url: path });
  const subscribed = new Map(Object.entries(node.subscribed ?? {}).map(([id, on]) => [id, { subscribed: on }]));
  const admission = (id: string): Promise<{ outcome: string }> => {
    const answer = node.admission?.[id] ?? 'denied';
    if (answer === 'slow') {
      return new Promise((resolve) => setTimeout(() => { asked.push('admission answered'); resolve({ outcome: 'allowed' }); }, 20));
    }
    return answer === 'fails' ? Promise.reject(new Error('the read failed')) : Promise.resolve({ outcome: answer });
  };
  authority = vi.fn(admission);
  await handleMarketplaceRoutes({
    req, res, url: new URL(`http://127.0.0.1${path}`), path,
    agent: {
      marketplaceChain: () => (node.chain === undefined ? chain : node.chain),
      getSubscribedContextGraphs: () => subscribed,
      findLocalAgentForContextGraph: async () => undefined,
      listLocalAgents: () => [],
      getDefaultAgentAddress: () => AGENT,
      resolveContextGraphSubscriptionBootstrapAuthority: authority,
    },
    config: { nodeRole: 'edge', ...node.config },
    network: node.network === undefined ? TESTNET : node.network,
    marketplace: node.buyer,
    marketplaceSeller: node.selling ? {} : undefined,
    opWallets: { wallets: (node.wallets ?? [SIGNER.address, SECOND]).map((address) => ({ address })) },
    actor: { authentication: node.byAgent ? requestAuthentication({ kind: 'agent', agentAddress: AGENT }) : requestAuthentication({ kind: 'nodeOperator' }) },
  } as unknown as RequestContext);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : undefined };
}

beforeEach(async () => {
  mock = new MockChainAdapter('mock:31337', SIGNER.address);
  identityId = await mock.ensureProfile();
  chain = marketplaceChainOf(mock)!;
  asked = [];
});
afterEach(() => { vi.restoreAllMocks(); });

describe('GET /api/marketplace/status', () => {
  it('answers while buying and selling are off, from the chain and the settings', async () => {
    const times = await chain.getEpochTimes();
    const answer = await status({
      config: { nodeRole: 'core', marketplace: { buyerWallet: SECOND.toLowerCase(), fx: { tracUsd: 0.5, asOf: 1_700_000_000 } } },
      admission: { 'testnet-marketplace': 'allowed' },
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

  it("answers an agent's token the same without the buyer wallet's address", async () => {
    const config = { nodeRole: 'core', marketplace: { buyerWallet: SECOND } };
    const forOperator = await status({ config });
    expect(forOperator.body.buyerWallet).toBe(SECOND);
    expect(await status({ config, byAgent: true })).toEqual({ status: 200, body: { ...forOperator.body, buyerWallet: null, addressesRedacted: true } });
  });

  it('says which parts run, and the running buyer pays from its own wallet', async () => {
    const buyer = new Buyer({
      chain, store: new BuyerStore('/nonexistent'), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 },
    });
    const answer = await status({ buyer, selling: true, config: { marketplace: { enabled: true, buyerWallet: SECOND } } });
    expect(answer.body).toMatchObject({ buying: true, selling: true, role: 'edge', buyerWallet: SIGNER.address });
  });

  it("names the node's own graph, else the network's", async () => {
    expect((await status({ config: { marketplace: { contextGraphId: 'own-graph' } }, admission: { 'own-graph': 'allowed' } })).body.graph)
      .toEqual({ id: 'own-graph', admitted: true });
    // A block that names no graph takes the network's, as the buyer and the seller do; a node without a block too.
    expect((await status({ config: { marketplace: { enabled: false } } })).body.graph).toEqual({ id: 'testnet-marketplace', admitted: false });
    expect((await status({ config: {} })).body.graph).toEqual({ id: 'testnet-marketplace', admitted: false });
    // An empty id leaves the node without one, and so does a network that names none.
    expect((await status({ config: { marketplace: { contextGraphId: '' } } })).body.graph).toBeNull();
    expect((await status({ network: { chain: { chainId: 'base:84532' } } })).body.graph).toBeNull();
  });

  it('says the graph admits the node as its admission read says, not by the subscription: subscribed and refused is not admitted', async () => {
    const graph = async (answer: Admission, subscribed: boolean) => (await status({
      config: { marketplace: { contextGraphId: 'own-graph' } }, subscribed: { 'own-graph': subscribed }, admission: { 'own-graph': answer },
    })).body.graph;
    expect(await graph('denied', true)).toEqual({ id: 'own-graph', admitted: false });
    // Read as the node's agent, without taking a subscription for an admission.
    expect(authority).toHaveBeenCalledWith('own-graph', { callerAgentAddress: AGENT, allowSubscriptionFallback: false });
    expect(await graph('unavailable', true)).toEqual({ id: 'own-graph', admitted: false });
    expect(await graph('fails', true)).toEqual({ id: 'own-graph', admitted: false });
    expect(await graph('allowed', false)).toEqual({ id: 'own-graph', admitted: true });
  });

  it('reads the chain while the admission read waits', async () => {
    const epochTimes = chain.getEpochTimes.bind(chain);
    vi.spyOn(chain, 'getEpochTimes').mockImplementation(async () => { asked.push('epoch'); return epochTimes(); });
    const answer = await status({ config: { marketplace: { contextGraphId: 'own-graph' } }, admission: { 'own-graph': 'slow' } });
    expect(answer.status).toBe(200);
    expect(answer.body.graph).toEqual({ id: 'own-graph', admitted: true });
    expect(asked).toEqual(['epoch', 'admission answered']);
  });

  it('takes an admission read that fails, or is not answered in time, for none', async () => {
    const allowed = Promise.resolve({ callerAgentAddress: AGENT, authority: { outcome: 'allowed' } }) as unknown as Parameters<typeof admitsWithin>[0];
    await expect(admitsWithin(allowed, 1_000)).resolves.toBe(true);
    await expect(admitsWithin(Promise.resolve('denied' as const), 1_000)).resolves.toBe(false);
    await expect(admitsWithin(Promise.reject(new Error('the read failed')), 1_000)).resolves.toBe(false);
    await expect(admitsWithin(new Promise<never>(() => undefined), 20)).resolves.toBe(false);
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

  it('refuses a node without a chain, a chain without the marketplace (named in the settings or not) and an outage as off or retryable, and anything else as 500', async () => {
    expect(await status({ chain: null })).toEqual({
      status: 503, body: { error: 'The node has no chain with the marketplace', code: 'MarketplaceOff', retryable: true },
    });
    const contracts = vi.spyOn(chain, 'getMarketplaceContracts');
    contracts.mockRejectedValueOnce(new HubContractNotFoundError('ServiceSubscriptions', '0x0000000000000000000000000000000000000001'));
    expect(await status({ network: null })).toEqual({
      status: 503, body: { error: 'The chain has no marketplace contracts', code: 'MarketplaceOff', retryable: true },
    });
    // The settings name the chain, and the epoch and the identity read: the contracts are looked up all the same.
    contracts.mockRejectedValueOnce(new HubContractNotFoundError('ServiceSubscriptions', '0x0000000000000000000000000000000000000001'));
    expect(await status()).toEqual({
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
    expect((await status({ method: 'POST' })).body).toMatchObject({ code: 'MarketplaceOff' });
    const buyer = new Buyer({
      chain, store: new BuyerStore('/nonexistent'), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 },
    });
    expect(await status({ method: 'POST', buyer })).toEqual({ status: 404, body: { error: 'Not found' } });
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
