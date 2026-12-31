// SPDX-License-Identifier: Apache-2.0
/**
 * The marketplace suite's devnet helpers: a node's API with any method, its
 * gateway's chat calls, plain and streamed, the `marketplace` block of a
 * node's config file, node restarts, a Marketplace Context Graph of a test's
 * own, a Conviction Account that grants a buyer, the chain's marketplace
 * contracts, a contract replaced through the Hub, and the chain's clock moved
 * to an epoch's start.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { ethers } from 'ethers';
import {
  DEVNET_DIR,
  REPO_ROOT,
  createFreshPca,
  fetchRetry,
  readNodeConfig,
  setEth,
  waitFor,
  type DevnetNode,
  type DevnetState,
} from '../_bootstrap/harness';
import * as lifecycle from '../_bootstrap/node-lifecycle';

export const MARKETPLACE = '/api/marketplace';
export const TRAC = 10n ** 18n;

export interface Answer {
  status: number;
  json: any;
}

/**
 * One request to a node's API, with the node's admin token, or `token` when it
 * is given (an empty one sends none). A GET is tried again on a reset
 * connection; a request that changes anything is sent once.
 */
export async function api(
  node: DevnetNode,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  token: string = node.authToken,
): Promise<Answer> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const init: RequestInit = { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) };
  const url = `http://127.0.0.1:${node.apiPort}${path}`;
  const res = method === 'GET' ? await fetchRetry(url, init) : await fetch(url, init);
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 500) };
  }
  return { status: res.status, json };
}

/** The body of a 200 answer; any other status fails, with the answer in the message. */
export function ok(answer: Answer, label: string): any {
  expect(answer.status, `${label}: ${JSON.stringify(answer.json)?.slice(0, 2_000)}`).toBe(200);
  return answer.json;
}

export const HELLO = { role: 'user', content: 'Say hello to the devnet.' } as const;

/** A chat completion through node `node`'s marketplace gateway, with an access key's secret: `HELLO`, unless `body` says otherwise. */
export function chat(node: DevnetNode, secret: string, model: string, body: Record<string, unknown> = {}): Promise<Answer> {
  return api(node, 'POST', `${MARKETPLACE}/v1/chat/completions`, { model, messages: [HELLO], max_tokens: 16, ...body }, secret);
}

/** A streamed answer: its status and content type, its text, and the data of each server-sent event in it, in order. */
export interface Streamed {
  status: number;
  contentType: string;
  text: string;
  events: string[];
}

/** `chat`, with `stream: true`, read whole. */
export async function streamedChat(node: DevnetNode, secret: string, model: string, body: Record<string, unknown> = {}): Promise<Streamed> {
  const res = await fetch(`http://127.0.0.1:${node.apiPort}${MARKETPLACE}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [HELLO], max_tokens: 16, ...body, stream: true }),
  });
  const text = await res.text();
  const events = text.split('\n\n')
    .map((frame) => frame.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice('data: '.length)).join('\n'))
    .filter((data) => data !== '');
  return { status: res.status, contentType: res.headers.get('content-type') ?? '', text, events };
}

// ───────────────────────── config files ─────────────────────────

const configPath = (num: number): string => join(DEVNET_DIR, `node${num}`, 'config.json');

/** Node `num`'s config file as it is now, to put back with `restoreConfig`. */
export const configText = (num: number): string => readFileSync(configPath(num), 'utf8');

export function restoreConfig(num: number, text: string): void {
  writeFileSync(configPath(num), text);
}

/** The `marketplace` block of node `num`'s config file. */
export function marketplaceBlock(num: number): Record<string, any> | undefined {
  return JSON.parse(configText(num)).marketplace;
}

/** Change the `marketplace` block of node `num`'s config file, as an operator edits it: the node reads it when it starts. */
export function editMarketplaceBlock(num: number, edit: (block: Record<string, any>) => Record<string, any>): void {
  const config = JSON.parse(configText(num));
  config.marketplace = edit(structuredClone(config.marketplace ?? {}));
  writeFileSync(configPath(num), `${JSON.stringify(config, null, 2)}\n`);
}

/** A JSON file under node `num`'s marketplace folder, or `null` when there is none. */
export function marketplaceFile(num: number, name: string): any {
  const file = join(DEVNET_DIR, `node${num}`, 'marketplace', name);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

/** A seller that ticks every 5 seconds and lands whatever the devnet's gas price is. */
export const QUICK_SELLER = {
  tickSeconds: 5,
  landing: { baseFeeCeilingGwei: 1_000, lastStretchBaseFeeCeilingGwei: 1_000, completedMarginSeconds: 0 },
};

// ───────────────────────── restarts ─────────────────────────

const PATHS: lifecycle.DevnetPaths = { repoRoot: REPO_ROOT, devnetDir: DEVNET_DIR };

/** Restart node `num` with `devnet.sh restart-node`, which keeps its config file, and wait for its API. */
export async function restartNode(num: number, timeoutMs = 180_000): Promise<void> {
  await lifecycle.restartNodeAndWait(PATHS, {
    num,
    apiPort: readNodeConfig(num).apiPort,
    rpcUrl: lifecycle.rpcUrlFromNode1Config(DEVNET_DIR),
    label: `node${num} reachable after its restart`,
    timeoutMs,
    pollIntervalMs: 1_000,
    probe: { timeoutMs: 3_000 },
  });
}

/**
 * Put back the config files `saved` holds, and restart the nodes whose file changed. Every node gets its turn; then it
 * fails if one could not be put back or did not come up again, so that no suite ends green with a node down.
 */
export async function putConfigsBack(saved: ReadonlyMap<number, string>): Promise<void> {
  const failed: string[] = [];
  for (const [num, text] of saved) {
    try {
      if (configText(num) === text) continue;
      restoreConfig(num, text);
      await restartNode(num);
    } catch (err) {
      failed.push(`node${num}: ${(err as Error).message}`);
    }
  }
  if (failed.length > 0) throw new Error(`cleanup: could not put back ${failed.join('; ')}`);
}

/** The marketplace status once buying and selling are as `want` says. */
export function waitForMarketplace(
  node: DevnetNode,
  want: { buying?: boolean; selling?: boolean },
  timeoutMs = 120_000,
): Promise<any> {
  return waitFor(`node${node.num} marketplace ${JSON.stringify(want)}`, timeoutMs, 2_000, async () => {
    const status = await api(node, 'GET', `${MARKETPLACE}/status`).catch(() => null);
    if (status?.status !== 200) return null;
    if (want.buying !== undefined && status.json.buying !== want.buying) return null;
    if (want.selling !== undefined && status.json.selling !== want.selling) return null;
    return status.json;
  });
}

// ───────────────────────── graph and account ─────────────────────────

/**
 * A Marketplace Context Graph of the test's own, registered by `owner`. The Core Nodes `holders` hold it too, to sign
 * for the seller's offers. The seller and the buyers subscribe themselves, as their marketplace starts, once the graph
 * admits them.
 */
export async function createMarketplaceGraph(owner: DevnetNode, id: string, holders: readonly DevnetNode[]): Promise<void> {
  const created = ok(await api(owner, 'POST', '/api/context-graph/create', {
    id,
    name: `Devnet marketplace ${id}`,
    description: 'devnet marketplace-flows suite: the Marketplace Context Graph',
    accessPolicy: 0,
    publishPolicy: 1,
    register: true,
  }), `create ${id}`);
  expect(created.registered, `register ${id}: ${JSON.stringify(created)}`).toBe(true);
  for (const node of holders) {
    // Asked again while the node cannot read the new graph's authority on chain yet (a retryable 503).
    const subscribed = await waitFor(`node${node.num} subscribes to ${id}`, 120_000, 3_000, async () => {
      const answer = await api(node, 'POST', '/api/context-graph/subscribe', { contextGraphId: id });
      return answer.status === 503 && answer.json?.retryable === true ? null : answer;
    });
    ok(subscribed, `node${node.num} subscribes to ${id}`);
    await waitFor(`node${node.num} holds ${id} with its on-chain id`, 120_000, 2_000, async () => {
      const listed = await api(node, 'GET', '/api/context-graph/list');
      const graph = (listed.json?.contextGraphs ?? []).find((g: any) => g.id === id);
      return graph?.onChainId ? graph : null;
    });
  }
}

/**
 * A Conviction Account of a fresh wallet that grants `node`'s buyer wallet until 30 days after `untilEpoch` ends: the
 * node prepares what the owner sends, and the owner's wallet sends it. Its 50,000 TRAC get a discount.
 */
export async function accountThatGrants(state: DevnetState, node: DevnetNode, chronos: ethers.Contract, untilEpoch: number): Promise<bigint> {
  const { accountId, admin: owner } = await createFreshPca(state, { committedTrac: 50_000n * TRAC });
  const accountsOfOwner = async () => ok(await api(node, 'GET', `${MARKETPLACE}/accounts/of/${owner.address}`), 'accounts of the owner').accounts;
  expect(await accountsOfOwner()).toEqual([expect.objectContaining({ accountId: String(accountId), serviceSpending: false, grant: null })]);

  const prepared = ok(await api(node, 'POST', `${MARKETPLACE}/accounts/${accountId}/wallet-grant`, {
    owner: owner.address, maxCostPerEpoch: String(100n * TRAC), expiresAt: Number(await chronos.timestampForEpoch(untilEpoch + 1)) + 30 * 86_400,
  }), 'prepare the grant');
  expect(prepared.transactions.map((t: any) => t.purpose)).toEqual(['service-spending', 'add-buyer']);
  for (const tx of prepared.transactions) await sendPrepared(owner, state.provider, tx);
  expect((await accountsOfOwner())[0]).toMatchObject({ serviceSpending: true, grant: { live: true } });
  return accountId;
}

// ───────────────────────── chain ─────────────────────────

export function abiOf(name: string): ethers.InterfaceAbi {
  return JSON.parse(readFileSync(join(REPO_ROOT, 'packages/evm-module/abi', `${name}.json`), 'utf8'));
}

export interface MarketplaceContracts {
  ss: ethers.Contract;
  sss: ethers.Contract;
  qis: ethers.Contract;
  qs: ethers.Contract;
  chronos: ethers.Contract;
}

/** The marketplace's contracts, as the Hub names them. */
export async function marketplaceContracts(state: DevnetState): Promise<MarketplaceContracts> {
  const at = async (name: string): Promise<ethers.Contract> => {
    const address: string = await state.hub.getContractAddress(name);
    if (!address || address === ethers.ZeroAddress) throw new Error(`the Hub has no ${name}: the devnet has no marketplace contracts`);
    return new ethers.Contract(address, abiOf(name), state.provider);
  };
  return {
    ss: await at('ServiceSubscriptions'),
    sss: await at('ServiceSubscriptionsStorage'),
    qis: await at('QueryInferenceStorage'),
    qs: await at('QueryInferenceSettlement'),
    chronos: await at('Chronos'),
  };
}

/**
 * Move the chain's clock to `marginSeconds` into `epoch` and mine a block
 * there. The devnet's epochs are 30 days long: the suite cannot wait for one
 * to end.
 */
export async function warpToEpoch(state: DevnetState, chronos: ethers.Contract, epoch: number, marginSeconds = 30): Promise<void> {
  const start = Number(await chronos.timestampForEpoch(epoch));
  const latest = (await state.provider.getBlock('latest'))!.timestamp;
  await state.provider.send('evm_setNextBlockTimestamp', [Math.max(start + marginSeconds, latest + 1)]);
  await state.provider.send('evm_mine', []);
  expect(Number(await chronos.getCurrentEpoch()), `the chain's epoch after the warp to ${epoch}`).toBe(epoch);
}

/** The devnet's own build of contract `name`, from `packages/evm-module/artifacts-devnet`: what `devnet.sh` deployed. */
export function devnetArtifact(name: string): { abi: ethers.InterfaceAbi; bytecode: string } {
  const file = join(REPO_ROOT, 'packages/evm-module/artifacts-devnet/contracts', `${name}.sol`, `${name}.json`);
  if (!existsSync(file)) throw new Error(`no devnet build of ${name} (${file}): ./scripts/devnet.sh start compiles it`);
  const { abi, bytecode } = JSON.parse(readFileSync(file, 'utf8'));
  return { abi, bytecode };
}

/**
 * Replace `name` in the Hub with a new deployment of the devnet's build of it, as a deploy run replaces a contract on
 * a live network: a deployer of its own deploys it, then the Hub owner registers it and calls its `initialize()` in
 * one `Hub.setAndReinitializeContracts`, which sets no parameters and forwards no calls. Answers the new address and
 * the block of the Hub transaction.
 */
export async function replaceInHub(state: DevnetState, name: string): Promise<{ address: string; blockNumber: number }> {
  const hubAddress = await state.hub.getAddress();
  const hub = new ethers.Contract(hubAddress, abiOf('Hub'), state.provider);
  const { abi, bytecode } = devnetArtifact(name);
  const deployer = ethers.Wallet.createRandom().connect(state.provider);
  await setEth(state, deployer.address, '10');
  const deployed = await new ethers.ContractFactory(abi, bytecode, deployer).deploy(hubAddress);
  await deployed.waitForDeployment();
  const address = ethers.getAddress(await deployed.getAddress());
  // The devnet's Hub owner is one of the node's unlocked development accounts.
  const owner = await state.provider.getSigner(await hub.owner());
  const sent = await (hub.connect(owner) as ethers.Contract).setAndReinitializeContracts([{ name, addr: address }], [], [address], []);
  const receipt = await sent.wait();
  expect(receipt?.status, `Hub.setAndReinitializeContracts for ${name}`).toBe(1);
  expect(ethers.getAddress(await hub.getContractAddress(name)), `the Hub's ${name}`).toBe(address);
  return { address, blockNumber: receipt!.blockNumber };
}

/**
 * The custom error a transaction would revert with if it were sent now, decoded with the errors of the ABIs of
 * `contracts`; `null` when it would not revert.
 */
export async function revertOf(
  provider: ethers.JsonRpcProvider,
  tx: { from: string; to: string; data: string },
  contracts: readonly string[],
): Promise<{ name: string; args: unknown[] } | null> {
  const errors = new Map<string, ethers.ErrorFragment>();
  for (const contract of contracts) {
    for (const item of abiOf(contract) as Array<{ type?: string }>) {
      if (item.type !== 'error') continue;
      const fragment = ethers.ErrorFragment.from(item);
      errors.set(fragment.format('sighash'), fragment);
    }
  }
  const decoder = new ethers.Interface([...errors.values()]);
  try {
    await provider.call(tx);
    return null;
  } catch (err) {
    const data = (err as { data?: string }).data;
    const parsed = data ? decoder.parseError(data) : null;
    return parsed ? { name: parsed.name, args: [...parsed.args] } : { name: `undecoded revert ${String(data)}`, args: [] };
  }
}

/** The ReceiptsLanded events since `fromBlock`, for `subscriptionIds`. */
export async function receiptsLanded(
  qs: ethers.Contract,
  fromBlock: number,
  subscriptionIds: readonly string[],
): Promise<Array<{ subscriptionId: string; budgetIndex: number; seller: bigint; itemCount: bigint; value: bigint; counted: bigint }>> {
  const wanted = new Set(subscriptionIds.map((id) => id.toLowerCase()));
  const logs = await qs.queryFilter(qs.filters.ReceiptsLanded(), fromBlock, 'latest');
  return logs
    .map((log) => (log as ethers.EventLog).args)
    .filter((args) => wanted.has(String(args.subscriptionId).toLowerCase()))
    .map((args) => ({
      subscriptionId: String(args.subscriptionId).toLowerCase(),
      budgetIndex: Number(args.budgetIndex),
      seller: BigInt(args.seller),
      itemCount: BigInt(args.itemCount),
      value: BigInt(args.value),
      counted: BigInt(args.counted),
    }));
}

/** A transaction a node prepared for a wallet, sent from that wallet as prepared. */
export async function sendPrepared(
  wallet: ethers.Wallet,
  provider: ethers.JsonRpcProvider,
  tx: { to: string; data: string; value: string },
): Promise<void> {
  const nonce = parseInt(await provider.send('eth_getTransactionCount', [wallet.address, 'latest']), 16);
  const receipt = await (await wallet.sendTransaction({ to: tx.to, data: tx.data, value: BigInt(tx.value), nonce })).wait();
  expect(receipt?.status, `prepared transaction to ${tx.to}`).toBe(1);
}
