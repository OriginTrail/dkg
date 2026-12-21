import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { GraphComputer } from '@origintrail-official/dkg-graph-computer';
import { Contract, JsonRpcProvider } from 'ethers';
import { searchMapping } from '../mapping.js';
import { refusal } from '../boundary.js';

export const here = fileURLToPath(new URL('.', import.meta.url));
export const home = join(here, '../.devnet');
export const marketGraph = searchMapping.graphId;
export const market = '/api/marketplace';
export const buyer = 5;
export const sellers = [1, 2, 3, 4] as const;
export const json = (filename: string) => JSON.parse(readFileSync(filename, 'utf8'));
export function save(filename: string, value: unknown) {
  const tmp = filename + '.' + process.pid;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, filename);
}

export async function until<T>(label: string, check: () => Promise<T | undefined>, ms = 180_000): Promise<T> {
  const deadline = Date.now() + ms;
  do {
    const value = await check();
    if (value !== undefined) return value;
    await delay(2_000);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + label);
}

export type Status = {
  role: 'edge' | 'core';
  identityId: number | null;
  epoch: number;
  buyerWallet: string;
  buying: boolean;
  selling: boolean;
};
export type NodeStatus = { peerId: string; connectedPeers: number; identityId: string };
export class LocalNode {
  readonly dir: string;
  readonly url: string;
  readonly configFile: string;
  readonly #token: string;
  constructor(readonly num: number) {
    if (!Number.isInteger(num) || num < 1 || num > buyer) throw new Error('Unknown devnet node');
    this.dir = join(home, 'node' + num);
    this.configFile = join(this.dir, 'config.json');
    const { apiPort, chain, nodeRole } = json(this.configFile);
    if (
      chain?.type !== 'evm' ||
      chain.chainId !== 'evm:31337' ||
      !/^http:\/\/127\.0\.0\.1:\d+$/.test(chain.rpcUrl) ||
      !Number.isSafeInteger(apiPort) ||
      nodeRole !== (num === buyer ? 'edge' : 'core')
    )
      throw new Error('Expected isolated Hardhat devnet configuration');
    this.url = 'http://127.0.0.1:' + apiPort;
    const token = readFileSync(join(this.dir, 'auth.token'), 'utf8')
      .split('\n')
      .map((x) => x.trim())
      .find((x) => x && !x.startsWith('#'));
    if (!token) throw new Error('Missing devnet credential');
    this.#token = token;
  }
  async api<T>(
    path: string,
    body?: unknown,
    token = this.#token,
    method = body === undefined ? 'GET' : 'POST',
  ): Promise<T> {
    if (!path.startsWith('/api/')) throw new Error('Invalid node API path');
    const response = await fetch(this.url + path, {
      method,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(180_000),
    });
    const raw = await response.text();
    const value = raw ? JSON.parse(raw) : null;
    if (!response.ok) {
      const rejection = path === market + '/v1/calls/run' ? refusal(response.status, value) : undefined;
      if (rejection) throw rejection;
      const message = String(value?.error?.message ?? value?.error ?? value?.code ?? 'Request failed')
        .replaceAll(token, '[redacted]')
        .slice(0, 300);
      throw new Error(`Node ${this.num} ${path} HTTP ${response.status}: ${message}`);
    }
    return value;
  }
  status() {
    return this.api<Status>(market + '/status');
  }
  async coreId() {
    const { role, identityId } = await this.status();
    if (role !== 'core' || !identityId) throw new Error('Expected a registered Core node');
    return identityId;
  }
  node() {
    return this.api<NodeStatus>('/api/status');
  }
  async agent() {
    const { agents } = await this.api<{ agents: { agentAddress: string; peerId: string }[] }>(
      '/api/agents?local=true',
    );
    if (agents.length !== 1) throw new Error('Expected one local default agent at node ' + this.num);
    const { agentAddress: address, peerId } = agents[0];
    return {
      address,
      computer: new GraphComputer({
        nodeUrl: this.url,
        peerId,
        localAgent: { address, authToken: this.#token },
        retries: 0,
      }),
    };
  }
  async restart() {
    await promisify(execFile)('bash', [join(here, 'network.sh'), 'restart-node', String(this.num)], {
      timeout: 240_000,
    });
  }
  async setMarket(settings: Record<string, unknown>) {
    const config = json(this.configFile);
    const desired = { contextGraphId: marketGraph, ...settings };
    if (JSON.stringify(config.marketplace) === JSON.stringify(desired)) return;
    config.marketplace = desired;
    save(this.configFile, config);
    await this.restart();
  }
}

export async function chain() {
  const local = new LocalNode(buyer);
  const { rpcUrl, hubAddress } = json(local.configFile).chain;
  const rpc = new JsonRpcProvider(rpcUrl, 31337, { cacheTimeout: -1 });
  try {
    const [id, client] = await Promise.all([rpc.send('eth_chainId', []), rpc.send('web3_clientVersion', [])]);
    if (
      BigInt(id) !== 31337n ||
      !String(client).startsWith('HardhatNetwork/') ||
      (await rpc.getCode(hubAddress)) === '0x'
    )
      throw new Error('Requires the local Hardhat deployment on chain 31337');
    for (const num of sellers) {
      const { chain: node } = json(new LocalNode(num).configFile);
      if (node.rpcUrl !== rpcUrl || node.hubAddress !== hubAddress)
        throw new Error('Mismatched chain for node ' + num);
    }
    const contract = (name: string, address: string) =>
      new Contract(address, json(join(here, '../../../packages/evm-module/abi', name + '.json')), rpc);
    const hub = contract('Hub', hubAddress);
    const resolve = async (name: string) => contract(name, await hub.getContractAddress(name));
    const [table, subscriptions, storage, settlement, clock, identity, qis, walletSubscriptions] =
      await Promise.all(
        [
          'ShardingTableStorage',
          'ServiceSubscriptions',
          'ServiceSubscriptionsStorage',
          'QueryInferenceSettlement',
          'Chronos',
          'IdentityStorage',
          'QueryInferenceStorage',
          'ServiceSubscriptionsWallet',
        ].map(resolve),
      );
    return {
      rpc,
      client,
      hubAddress,
      table,
      subscriptions,
      storage,
      settlement,
      clock,
      identity,
      qis,
      walletSubscriptions,
    };
  } catch (err) {
    rpc.destroy();
    throw err;
  }
}
export type Chain = Awaited<ReturnType<typeof chain>>;
