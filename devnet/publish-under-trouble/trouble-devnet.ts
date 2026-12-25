// SPDX-License-Identifier: Apache-2.0
/**
 * Helpers of the publish-under-trouble suite: a node's API with a time limit,
 * assets and queued jobs, the chain's own record of an asset, mining switched
 * off and on, a temporary node with queue wallets of its own, and the devnet's
 * Blazegraph container paused and running again.
 */
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ethers } from 'ethers';
import {
  DEVNET_DIR, REPO_ROOT, RPC, fundTrac, lexical, queryNode, readNodeConfig, setEth, sleep, subscribeToGraph,
  type DevnetNode, type DevnetState,
} from '../_bootstrap/harness';
import * as lifecycle from '../_bootstrap/node-lifecycle';

const run = promisify(execFile);
export const PATHS: lifecycle.DevnetPaths = { repoRoot: REPO_ROOT, devnetDir: DEVNET_DIR };
/** Part of every name this run makes, so it can run again on the same devnet. */
export const RUN = Date.now().toString(36);

/** Asks until the answer is truthy; the error says what was seen last. */
export async function until<T>(
  label: string, timeoutMs: number, ask: () => Promise<T | false | null | undefined>, seen: () => string = () => '', everyMs = 500,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const answer = await ask();
    if (answer) return answer;
    if (Date.now() >= deadline) throw new Error(`${label}: not within ${Math.round(timeoutMs / 1000)} s. Last seen: ${seen() || 'nothing'}`);
    await sleep(everyMs);
  }
}

// ───────────────────────── a node's API ─────────────────────────

export interface Answer { status: number; json: any; raw: string }

/** One request, sent once: a publish must not go out twice. No answer within `timeoutMs` is status 0. */
export async function api(node: DevnetNode, method: 'GET' | 'POST', route: string, body?: unknown, timeoutMs = 60_000): Promise<Answer> {
  try {
    const res = await fetch(`http://127.0.0.1:${node.apiPort}${route}`, {
      method,
      signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${node.authToken}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const raw = await res.text();
    let json: any = {};
    try { json = JSON.parse(raw) ?? {}; } catch { /* `raw` says it */ }
    return { status: res.status, json, raw };
  } catch (error: any) {
    return { status: 0, json: {}, raw: String(error?.cause?.code ?? error?.message ?? error) };
  }
}

export const says = (answer: Answer): string => `HTTP ${answer.status} ${answer.raw.replace(/\s+/g, ' ').slice(0, 500)}`;
const isGood = (answer: Answer): boolean => answer.status >= 200 && answer.status < 300 && answer.status !== 207;
const isRetryable = (answer: Answer): boolean => answer.status === 503 && answer.json.retryable === true;

/** Sent again for as long as the node answers "503, retryable", 20 s at most. */
async function steady(node: DevnetNode, method: 'GET' | 'POST', route: string, body?: unknown, timeoutMs?: number): Promise<Answer> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const answer = await api(node, method, route, body, timeoutMs);
    if (!isRetryable(answer) || Date.now() > deadline) return answer;
    await sleep(2_000);
  }
}

// ───────────────────────── graphs and assets ─────────────────────────

export interface Graph { id: string; label: string }

/** A public graph with a plain name that everybody may publish into; `register` puts it on the chain at once. */
export async function createGraph(owner: DevnetNode, label: string, register: boolean): Promise<Graph> {
  const name = `trouble-${label}-${RUN}`;
  let answer = await api(owner, 'POST', '/api/context-graph/create', { id: name, name, accessPolicy: 0, publishPolicy: 1, ...(register ? { register: true } : {}) }, 150_000);
  if (!isGood(answer) || !answer.json.created) throw new Error(`create the graph ${name}: ${says(answer)}`);
  const id: string = answer.json.created;
  if (register && answer.json.registered !== true) {
    await until(`register the graph ${name}`, 60_000, async () => {
      answer = await api(owner, 'POST', '/api/context-graph/register', { id }, 150_000);
      return isGood(answer) || (answer.status === 409 && /already registered/i.test(answer.raw));
    }, () => says(answer), 2_000);
  }
  return { id, label };
}

/** Subscribes a node and waits until it knows the graph's number on the chain. */
export async function subscribe(node: DevnetNode, graph: Graph): Promise<void> {
  const { status, json } = await subscribeToGraph(node, graph.id);
  if ((status < 200 || status >= 300) && status !== 409) throw new Error(`node${node.num} subscribes to ${graph.id}: HTTP ${status} ${JSON.stringify(json)}`);
  let list: Answer;
  await until(`node${node.num} knows the on-chain number of ${graph.id}`, 120_000, async () => {
    list = await api(node, 'GET', '/api/context-graph/list', undefined, 20_000);
    return (list.json.contextGraphs ?? []).some((g: any) => g.id === graph.id && g.onChainId);
  }, () => (list.status === 200 ? 'the list without it' : says(list)), 1_000);
}

export interface Asset { graph: Graph; name: string; subject: string; value: string; kaId: bigint; jobId?: string }

const PREDICATE = 'http://schema.org/name';
const routeOf = (asset: { name: string }, verb: string): string => `/api/knowledge-assets/${encodeURIComponent(asset.name)}/${verb}`;

/** The asset as the node has it: `state`, and `vmCurrentAssertion` once it is published. */
export async function look(node: DevnetNode, asset: { graph: Graph; name: string }): Promise<any> {
  const answer = await steady(node, 'GET', `${routeOf(asset, 'swm')}?contextGraphId=${encodeURIComponent(asset.graph.id)}`, undefined, 20_000);
  return answer.status === 200 ? answer.json : { state: says(answer) };
}

/**
 * Writes, finalizes and shares one asset. A node that has just subscribed may
 * not hold the graph's definition yet and then refuses the write as one to an
 * unknown graph: that is asked again until `timeoutMs`, and nothing else is.
 */
export async function shareAsset(node: DevnetNode, graph: Graph, label: string, timeoutMs = 120_000): Promise<Asset> {
  const asset = { graph, name: `${graph.label}-${label}-${RUN}`, subject: `urn:trouble:${RUN}:${graph.label}:${label}`, value: `${graph.label} ${label} ${RUN}` };
  const deadline = Date.now() + timeoutMs;
  const body = { contextGraphId: graph.id, name: asset.name, quads: [{ subject: asset.subject, predicate: PREDICATE, object: `"${asset.value}"` }], alsoShareSwm: true };
  let answer = await steady(node, 'POST', '/api/knowledge-assets', body, 90_000);
  while (answer.status === 400 && answer.json.code === 'CONTEXT_GRAPH_NOT_FOUND' && Date.now() < deadline) {
    await sleep(2_000);
    answer = await steady(node, 'POST', '/api/knowledge-assets', body, 90_000);
  }
  const ual: string | undefined = answer.json.kaUal;
  while ((answer.status === 207 || isRetryable(answer)) && Date.now() < deadline) {
    await sleep(2_000);
    answer = await api(node, 'POST', routeOf(asset, 'swm/share'), { contextGraphId: graph.id }, 90_000);
  }
  if (!isGood(answer)) throw new Error(`node${node.num} shares ${asset.name}: ${says(answer)}`);
  const id = /\/(0x[0-9a-f]{40})\/(\d+)$/i.exec(ual ?? (await look(node, asset)).reservedUal ?? '');
  if (!id) throw new Error(`node${node.num} gave ${asset.name} no asset id: ${says(answer)}`);
  return { ...asset, kaId: (BigInt(id[1]!) << 96n) | BigInt(id[2]!) };
}

export async function shareAssets(node: DevnetNode, graph: Graph, labels: string[]): Promise<Asset[]> {
  const assets: Asset[] = [];
  for (const label of labels) assets.push(await shareAsset(node, graph, label));
  return assets;
}

/** Waits until exactly this asset's value is read in `view` on `node`. */
export async function untilRead(node: DevnetNode, asset: Asset, view: 'shared-working-memory' | 'verifiable-memory', timeoutMs: number): Promise<void> {
  let seen = '';
  await until(`node${node.num} reads ${asset.name} in ${view}`, timeoutMs, async () => {
    try {
      const rows = await queryNode(node, `SELECT ?o WHERE { <${asset.subject}> <${PREDICATE}> ?o }`, { contextGraphId: asset.graph.id, view });
      seen = `[${rows.map((row) => lexical(row.o)).join(', ')}]`;
      return rows.length === 1 && lexical(rows[0]!.o) === asset.value;
    } catch (error: any) {
      seen = String(error?.message ?? error).slice(0, 300);
      return false;
    }
  }, () => seen, 1_000);
}

export const publish = (node: DevnetNode, asset: Asset, timeoutMs = 240_000): Promise<Answer> =>
  api(node, 'POST', routeOf(asset, 'vm/publish'), { contextGraphId: asset.graph.id }, timeoutMs);

/** Waits until the node itself says that the asset is published, without asking it to publish. */
export async function untilPublished(node: DevnetNode, asset: Asset, timeoutMs: number): Promise<void> {
  let seen: any = {};
  await until(`node${node.num} records ${asset.name} as published by itself`, timeoutMs, async () => {
    seen = await look(node, asset);
    return seen.state === 'published' && seen.vmCurrentAssertion;
  }, () => `state ${seen.state}, published root ${seen.vmCurrentAssertion ?? 'none'}`, 1_000);
}

// ───────────────────────── the publish queue ─────────────────────────

export async function enqueue(node: DevnetNode, asset: Asset): Promise<Asset> {
  const answer = await steady(node, 'POST', routeOf(asset, 'vm/publish-async'), { contextGraphId: asset.graph.id });
  if (answer.status !== 202 || !answer.json.jobId) throw new Error(`queue ${asset.name}: ${says(answer)}`);
  asset.jobId = answer.json.jobId;
  return asset;
}

/** The node goes on with a failed job by itself for these reasons only. */
const GOES_ON = ['backoff', 'recovery', 'pending_chain_proof'];

export interface JobView { status: string; ended: boolean; retryCount: number; claimedAt?: number; failedAt?: number; failure?: string; text: string }

export async function jobOf(node: DevnetNode, asset: Asset): Promise<JobView> {
  const answer = await api(node, 'GET', `/api/publisher/job?id=${encodeURIComponent(asset.jobId!)}`, undefined, 20_000);
  if (answer.status !== 200 || !answer.json.job) return { status: `HTTP ${answer.status}`, ended: false, retryCount: -1, text: `${asset.name}: ${says(answer)}` };
  const { job, retryState } = answer.json;
  const ended = job.status === 'failed' && !GOES_ON.includes(retryState?.waitingReason);
  const failure = job.failure ? `${job.failure.code}: ${job.failure.message}` : undefined;
  return {
    status: job.status, ended, failure, retryCount: Number(job.retries?.retryCount ?? 0),
    claimedAt: job.timestamps?.claimedAt, failedAt: job.timestamps?.failedAt,
    text: `${asset.name}: ${job.status}${ended ? ' for good' : ''}, retries ${job.retries?.retryCount}${failure ? `, ${failure.slice(0, 200)}` : ''}`,
  };
}

/** Waits until every job is finalized; a job that has ended without that fails at once. */
export async function untilFinalized(node: DevnetNode, assets: Asset[], timeoutMs: number): Promise<JobView[]> {
  let jobs: JobView[] = [];
  const seen = (): string => jobs.map((job) => job.text).join('; ');
  await until(`${assets.length} queued publishes finish`, timeoutMs, async () => {
    jobs = await Promise.all(assets.map((asset) => jobOf(node, asset)));
    if (jobs.some((job) => job.ended)) throw new Error(`a queued publish ended without being published: ${seen()}`);
    return jobs.every((job) => job.status === 'finalized');
  }, seen);
  return jobs;
}

/** How often the chain refused this job for funds, from the queue's own journal, which only grows. */
export async function refusedForFunds(node: DevnetNode, asset: Asset): Promise<number> {
  const { json } = await api(node, 'GET', `/api/publisher/journal?jobId=${encodeURIComponent(asset.jobId!)}`, undefined, 20_000);
  return (json.entries ?? []).filter((entry: any) => entry.kind === 'failed' && entry.failureCode === 'insufficient_funds').length;
}

// ───────────────────────── the chain ─────────────────────────

const abiOf = (name: string): ethers.InterfaceAbi => JSON.parse(readFileSync(join(REPO_ROOT, 'packages/evm-module/abi', `${name}.json`), 'utf8'));
const same = (a: unknown, b: unknown): boolean => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();

const APPROVE = new ethers.Interface(['function approve(address,uint256)']);

export interface ChainRecord { created: number; transactions: number; failed: number }
/** What every asset must show: made once, by one transaction, and none that failed. */
export const ONCE: ChainRecord = { created: 1, transactions: 1, failed: 0 };
export const NEVER: ChainRecord = { created: 0, transactions: 0, failed: 0 };

export class Chain {
  private readonly calls = new ethers.Interface(abiOf('KnowledgeAssetsLifecycle'));
  private readonly assets: ethers.Contract;
  private readonly graphs: ethers.Contract;
  private automine = true;
  paused = false;

  private constructor(private readonly state: DevnetState, private readonly lifecycleAddress: string) {
    this.assets = new ethers.Contract(state.addrs.DKGKnowledgeAssets!, abiOf('DKGKnowledgeAssets'), state.provider);
    this.graphs = new ethers.Contract(state.addrs.ContextGraphStorage!, abiOf('ContextGraphStorage'), state.provider);
  }

  static async open(state: DevnetState): Promise<Chain> {
    const id = Number(await state.provider.send('eth_chainId', []));
    if (id !== 31337) throw new Error(`the chain at ${RPC} has the id ${id}: this suite switches mining off and runs on a local devnet only`);
    const chain = new Chain(state, await state.hub.getContractAddress('KnowledgeAssetsLifecycle'));
    chain.automine = await chain.rpc('hardhat_getAutomine');
    return chain;
  }

  rpc = (method: string, params: unknown[] = []): Promise<any> => this.state.provider.send(method, params);
  block = async (): Promise<number> => Number(await this.rpc('eth_blockNumber'));

  /** How many confirmations by Cores a publish needs. */
  async confirmationsNeeded(): Promise<number> {
    return Number(await new ethers.Contract(this.state.addrs.ParametersStorage!, abiOf('ParametersStorage'), this.state.provider).minimumRequiredSignatures());
  }

  private assetOf(tx: any): bigint | undefined {
    if (!same(tx.to, this.lifecycleAddress)) return undefined;
    const call = this.calls.parseTransaction({ data: tx.input ?? tx.data });
    if (call?.name === 'publish') return BigInt(call.args[0].reservedKaId);
    return call?.name === 'update' ? BigInt(call.args[0].id) : undefined;
  }

  /** The hashes of the asset's transactions that wait for a block. */
  async waiting(asset: Asset): Promise<string[]> {
    const pending: any[] = await this.rpc('eth_pendingTransactions');
    return pending.filter((tx) => this.assetOf(tx) === asset.kaId).map((tx) => tx.hash);
  }

  /** Every transaction for these assets in the blocks from `fromBlock` on, whoever sent it, and the assets it made. */
  async records(assets: Asset[], fromBlock: number): Promise<Record<string, ChainRecord>> {
    const last = await this.block();
    const found = new Map(assets.map((asset) => [asset.kaId, { ...NEVER }]));
    for (let at = fromBlock; at <= last; at += 25) {
      const numbers = Array.from({ length: Math.min(25, last - at + 1) }, (_, i) => ethers.toQuantity(at + i));
      for (const block of await Promise.all(numbers.map((number) => this.rpc('eth_getBlockByNumber', [number, true])))) {
        for (const tx of block.transactions) {
          const record = found.get(this.assetOf(tx) ?? -1n);
          if (!record) continue;
          record.transactions += 1;
          if (!await this.succeeded(tx.hash)) record.failed += 1;
        }
      }
    }
    for (const event of await this.assets.queryFilter('KnowledgeAssetCreated', fromBlock, last)) {
      const record = found.get(BigInt((event as ethers.EventLog).topics[1]!));
      if (record) record.created += 1;
    }
    return Object.fromEntries(assets.map((asset) => [asset.name, found.get(asset.kaId)!]));
  }

  async succeeded(hash: string): Promise<boolean> {
    return Number((await this.rpc('eth_getTransactionReceipt', [hash]))?.status) === 1;
  }

  /** How often the graph was registered: the chain knows it by the hash of its name. */
  async registrations(graph: Graph): Promise<number> {
    return (await this.graphs.queryFilter(this.graphs.filters.ContextGraphCreated!(null, null, ethers.id(graph.id)), 0)).length;
  }

  /** No blocks for the whole devnet until `resume`: every transaction stays open. */
  async pause(): Promise<void> {
    this.paused = true;
    await this.rpc('evm_setIntervalMining', [0]);
    await this.rpc('evm_setAutomine', [false]);
    await sleep(300);
    const before = await this.block();
    await sleep(1_500);
    if (await this.block() !== before) throw new Error('blocks are still made although mining is off');
  }

  async resume(): Promise<void> {
    await this.rpc('evm_setAutomine', [this.automine]);
    await this.rpc('evm_setIntervalMining', [Number(process.env.HARDHAT_BLOCK_INTERVAL_MS || 1000)]); // devnet.sh's default
    await this.rpc('evm_mine');
    this.paused = false;
  }

  /**
   * Sets what the publish contract may take from these wallets, without their
   * keys. A node sends an approval of its own before a publish when that is
   * too low, and without mining it would wait for that one, not for the publish.
   */
  async allow(wallets: string[]): Promise<void> {
    const data = APPROVE.encodeFunctionData('approve', [this.lifecycleAddress, ethers.MaxUint256]);
    for (const from of wallets) {
      await this.rpc('hardhat_impersonateAccount', [from]);
      try {
        const hash = await this.rpc('eth_sendTransaction', [{ from, to: this.state.addrs.Token, data }]);
        await until(`the approval of ${from}`, 20_000, () => this.succeeded(hash), () => `${hash} not mined`, 300);
      } finally { await this.rpc('hardhat_stopImpersonatingAccount', [from]); }
    }
  }

  /** With mining off: makes one block when one of these wallets waits for an approval of its own, which comes before its publish. */
  async mineApprovalOf(wallets: string[]): Promise<void> {
    const pending: any[] = await this.rpc('eth_pendingTransactions');
    const approval = APPROVE.getFunction('approve')!.selector;
    if (pending.some((tx) => same(tx.to, this.state.addrs.Token) && String(tx.input ?? tx.data).startsWith(approval) && wallets.some((wallet) => same(wallet, tx.from)))) await this.rpc('evm_mine');
  }
}

// ───────────────────────── the temporary node ─────────────────────────

async function devnetSh(args: string[], env: Record<string, string> = {}): Promise<void> {
  try {
    await run('bash', [join(REPO_ROOT, 'scripts/devnet.sh'), ...args], {
      cwd: REPO_ROOT, timeout: 360_000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, DEVNET_DIR, ...lifecycle.devnetPortEnv(DEVNET_DIR, RPC), ...env },
    });
  } catch (error: any) {
    const lines = `${error?.stdout ?? ''}\n${error?.stderr ?? ''}`.split('\n').filter((line) => line.trim() && !/token|bearer/i.test(line));
    throw new Error(`devnet.sh ${args.join(' ')} ended with ${error?.code ?? error?.signal}: ${lines.slice(-6).join(' | ').slice(0, 800)}`);
  }
}

const portInUse = (port: number): Promise<boolean> => new Promise((done) => {
  const socket = connect({ host: '127.0.0.1', port }, () => { socket.destroy(); done(true); });
  socket.on('error', () => done(false));
});

const MARK = '.publish-under-trouble';
/** Short, so that a publish answers "not mined yet" after about 12 s: the node renews the wait twice. */
const RECEIPT_TIMEOUT_MS = 4_000;
/** Of the temporary node's queue. The default is 10; with 3 a job that spends tries on an empty wallet ends within a minute. */
export const MAX_RETRIES = 3;

/** An Edge of our own, with its publish queue on, that reaches the chain through a relay in this process. */
export class TemporaryNode {
  node!: DevnetNode;
  /** How often the chain refused a transaction of this node because its sender had no gas. */
  refusedForGas = 0;
  private num = 0;
  private relay?: Server;

  constructor(private readonly state: DevnetState) {}

  get primary(): string { return this.node.opWallets[0]!.address; }

  async add(): Promise<void> {
    const like = JSON.parse(readFileSync(join(this.state.nodes[5]!.home, 'config.json'), 'utf8'));
    const ports = lifecycle.devnetPortEnv(DEVNET_DIR, RPC);
    const storeBase = Number(process.env.DEVNET_OXIGRAPH_BASE || 7900);
    for (const n of [7, 8, 9, 10]) {
      if (existsSync(join(DEVNET_DIR, `node${n}`))) continue;
      const taken = await Promise.all([Number(ports.API_PORT_BASE) + n - 1, Number(ports.LIBP2P_PORT_BASE) + n - 1, storeBase + n].map(portInUse));
      if (!taken.includes(true)) { this.num = n; break; }
    }
    if (!this.num) throw new Error('no free number for a temporary node: a folder or a port of each of 7 to 10 is taken');
    const rpcUrl = await this.startRelay();
    await devnetSh(['addnode', String(this.num), 'edge'], {
      DEVNET_ENABLE_PUBLISHER: '1',
      DEVNET_ADDNODE_MARK_NAME: MARK,
      DEVNET_ADDNODE_MARK_TEXT: RUN,
      DEVNET_ADDNODE_CONFIG_OVERRIDES: JSON.stringify({
        chain: { ...like.chain, rpcUrl, receiptTimeoutMs: RECEIPT_TIMEOUT_MS },
        store: { backend: 'oxigraph-server', options: { port: storeBase + this.num } },
        publisher: { enabled: true, pollIntervalMs: 500, errorBackoffMs: 500, maxRetries: MAX_RETRIES, retryBackoffMaxMs: 6_000 },
      }),
    });
    this.node = readNodeConfig(this.num);
    await this.untilUp();
  }

  /** It answers, its queue runs, and it sees the three Cores that a publish needs. */
  async untilUp(): Promise<void> {
    let answer: Answer;
    await until(`node${this.num} runs with its publish queue`, 180_000, async () => {
      answer = await api(this.node, 'GET', '/api/status', undefined, 15_000);
      return answer.status === 200 && answer.json.asyncPublisher?.available === true && answer.json.connectedPeers >= 3;
    }, () => (answer.status === 200 ? `queue ${JSON.stringify(answer.json.asyncPublisher)}, ${answer.json.connectedPeers} peers` : says(answer)), 1_000);
  }

  stop = (): Promise<void> => devnetSh(['stop-node', String(this.num)]);

  async start(): Promise<void> {
    await devnetSh(['start-node', String(this.num)]);
    await this.untilUp();
  }

  /** Whether it gives no answer at all. */
  isDown = async (): Promise<boolean> => (await api(this.node, 'GET', '/api/status', undefined, 15_000)).status === 0;

  /** For a test that follows one which failed while the node was stopped. True when it had to be started. */
  async startIfDown(): Promise<boolean> {
    const down = await this.isDown();
    if (down) await this.start();
    return down;
  }

  /** kill -9 of the worker and of the supervisor that would start it again. */
  async kill(): Promise<void> {
    const pids = lifecycle.sigkillNodeProcesses(PATHS, this.num);
    if (!pids.length) throw new Error(`node${this.num} had no process to kill`);
    if (!await lifecycle.waitForPidsGone(`node${this.num} killed`, pids, 15_000)) throw new Error(`node${this.num} still runs after kill -9 (${pids.join(', ')})`);
    lifecycle.clearDeadNodePidFiles(PATHS, this.num);
    const answer = await api(this.node, 'GET', '/api/status', undefined, 2_000);
    if (answer.status !== 0) throw new Error(`node${this.num} still answers after kill -9: ${says(answer)}`);
  }

  /**
   * Gives the queue fresh, funded wallets, none of them the primary one that
   * registers graphs. The node starts anew with them: how long it leaves a
   * wallet alone after a refusal is kept in its memory.
   */
  async useQueueWallets(count: number): Promise<string[]> {
    const wallets = Array.from({ length: count }, () => ethers.Wallet.createRandom());
    await this.stop();
    writeFileSync(join(this.node.home, 'publisher-wallets.json'), JSON.stringify({ wallets: wallets.map(({ address, privateKey }) => ({ address, privateKey })) }, null, 2), { mode: 0o600 });
    const addresses = wallets.map((wallet) => wallet.address);
    for (const address of [this.primary, ...addresses]) await setEth(this.state, address);
    for (const address of addresses) await fundTrac(this.state, address, ethers.parseEther('100000'));
    await this.start();
    return addresses;
  }

  /** Stops it and removes its folder; its log stays in .devnet/publish-under-trouble/. */
  async remove(): Promise<void> {
    const home = join(DEVNET_DIR, `node${this.num}`);
    const mark = join(home, MARK);
    if (this.num && existsSync(mark) && readFileSync(mark, 'utf8').trim() === RUN) {
      await this.stop();
      const kept = join(DEVNET_DIR, 'publish-under-trouble');
      mkdirSync(kept, { recursive: true });
      if (existsSync(join(home, 'daemon.log'))) copyFileSync(join(home, 'daemon.log'), join(kept, `node${this.num}-${RUN}.log`));
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    }
    this.relay?.closeAllConnections();
    this.relay?.close();
  }

  /**
   * Hardhat has words of its own for a sender without gas, which no client
   * knows. The relay passes everything on as it is and puts that one refusal
   * in the words of go-ethereum, which real networks use.
   */
  private startRelay(): Promise<string> {
    const reword = (answer: any): any => {
      const text = String(answer?.error?.message ?? '');
      if (!/doesn't have enough funds|lack ?of ?fund/i.test(text)) return answer;
      this.refusedForGas += 1;
      const cost = BigInt(/upfront cost is:? (\d+)/i.exec(text)?.[1] ?? 1);
      const balance = BigInt(/balance is:? (\d+)/i.exec(text)?.[1] ?? 0);
      return { ...answer, error: { code: -32000, message: `insufficient funds for gas * price + value: balance ${balance}, tx cost ${cost}, overshot ${cost - balance}` } };
    };
    const relay = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (part) => parts.push(part));
      req.on('end', async () => {
        try {
          const upstream = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.concat(parts).toString(), signal: AbortSignal.timeout(60_000) });
          const answer: any = await upstream.json();
          res.writeHead(upstream.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(Array.isArray(answer) ? answer.map(reword) : reword(answer)));
        } catch (error) {
          res.writeHead(502);
          res.end(String(error));
        }
      });
    });
    this.relay = relay;
    return new Promise((done, fail) => {
      relay.once('error', fail);
      relay.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${(relay.address() as { port: number }).port}`));
    });
  }
}

// ───────────────────────── Blazegraph ─────────────────────────

const CONTAINER = `${process.env.DEVNET_DOCKER_NAME_PREFIX || 'devnet'}-blazegraph`; // devnet.sh's name; nodes 3 and 4 share it
const docker = async (...args: string[]): Promise<string> => (await run('docker', args, { timeout: 20_000 })).stdout.trim();

export class Blazegraph {
  paused = false;

  private constructor(private readonly url: string) {}

  /** The Blazegraph of node 3, or the reason why it can't be paused here. */
  static async find(node3: DevnetNode): Promise<Blazegraph | string> {
    const store = JSON.parse(readFileSync(join(node3.home, 'config.json'), 'utf8')).store;
    if (store?.backend !== 'blazegraph') return `node 3 runs on ${store?.backend ?? 'the default store'}, not on Blazegraph: the devnet found no Docker when it started`;
    try {
      if (await docker('inspect', '-f', '{{.State.Running}}', CONTAINER) !== 'true') return `the container ${CONTAINER} does not run`;
    } catch (error: any) {
      return `Docker does not show the container ${CONTAINER}: ${String(error?.stderr || error?.message).trim().slice(0, 200)}`;
    }
    const blazegraph = new Blazegraph(store.options.url);
    if (!await blazegraph.answers()) throw new Error('node 3\'s Blazegraph does not answer although its container runs');
    return blazegraph;
  }

  private answers = async (): Promise<boolean> => fetch(`${this.url}?query=${encodeURIComponent('ASK {}')}`, { signal: AbortSignal.timeout(3_000) }).then((res) => res.ok, () => false);

  async pause(): Promise<void> {
    try {
      await docker('pause', CONTAINER);
      this.paused = true;
    } catch (error) {
      // The call can fail after Docker did it, for example at our time limit.
      this.paused = await docker('inspect', '-f', '{{.State.Paused}}', CONTAINER).then((answer) => answer === 'true', () => false);
      throw error;
    }
  }

  /** The trouble is real: node 3's own store address gives no answer. */
  async mustBeSilent(): Promise<void> {
    if (await this.answers()) throw new Error(`node 3's Blazegraph still answers although ${CONTAINER} is paused`);
  }

  async resume(): Promise<void> {
    await docker('unpause', CONTAINER);
    this.paused = false;
  }
}

/** Asks these nodes for their status every 1.5 s until `stop`, which returns how often and every ask without a good answer within 5 s. */
export function watchStatus(nodes: DevnetNode[]): { stop: () => Promise<{ asked: number; missed: string[] }> } {
  let on = true;
  let asked = 0;
  const missed: string[] = [];
  const watching = Promise.all(nodes.map(async (node) => {
    while (on) {
      const answer = await api(node, 'GET', '/api/status', undefined, 5_000);
      asked += 1;
      if (answer.status !== 200) missed.push(`node${node.num}: ${says(answer)}`);
      await sleep(1_500);
    }
  }));
  return { stop: async () => { on = false; await watching; return { asked, missed }; } };
}

const logOf = (node: DevnetNode): string => join(node.home, 'daemon.log');
export const logSize = (node: DevnetNode): number => (existsSync(logOf(node)) ? statSync(logOf(node)).size : 0);
/** The lines of a node's log since `from` (a size it had before; a log that began anew is read whole). */
export function logSince(node: DevnetNode, from: number, pattern: RegExp): string[] {
  const log = readFileSync(logOf(node));
  return log.subarray(from <= log.length ? from : 0).toString('utf8').split('\n').filter((line) => pattern.test(line));
}
