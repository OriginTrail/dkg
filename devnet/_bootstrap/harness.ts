/**
 * Shared devnet test harness (10.0.2 PR-coverage suites).
 *
 * Historically each `devnet/<suite>/automated.test.ts` re-implemented the same
 * ~150 lines of bootstrap (read node config, probe hardhat, resolve contracts,
 * spawn the CLI, fund a PCA). The 10.0.2 PR-coverage suites instead import this
 * one validated module so each suite carries only its PR-specific assertions.
 *
 * ISOLATION INVARIANT (read before adding a suite):
 *   The 10.0.2 sweep runs every suite + the destructive orchestrator stages
 *   (revocation, unclean-restart, soak) against ONE shared devnet, in sequence.
 *   A suite MUST therefore only ever mutate EPHEMERAL, SELF-CREATED entities:
 *     - fresh PCAs (createFreshPca) funded via hardhat_setStorageAt,
 *     - fresh throwaway wallets (ethers.Wallet.createRandom),
 *     - its own freshly-created context graphs / sub-graphs.
 *   NEVER remove a real node's operational wallet, transfer a node's identity,
 *   or pollute the shared `devnet-test` CG with state a later suite depends on.
 *
 * TIME-WARP INVARIANT:
 *   evm_increaseTime advances the SHARED chain clock irreversibly and breaks
 *   in-flight Random Sampling challenges. Any suite that time-warps must be
 *   ordered AFTER the RS/consensus suites (and is flagged in package.json).
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { ethers } from 'ethers';
import { runKaPublishLifecycle, type KaPublishOptions, type CliResult, type PublishResult } from '../../packages/cli/test/_helpers/ka-publish-lifecycle.js';
export { KaPublishCommandError, prepareKaPublish, resumeKaPublish, type KaPublishIntent, parseLastJsonBlock, type CliResult, type PublishResult } from '../../packages/cli/test/_helpers/ka-publish-lifecycle.js';
import { contractInterface, findReceiptEvent, type TrackedContractName } from './contracts.js';
import { AUTHORITY_CODE, askWithAuthorityRetry } from '../../scripts/lib/qa/authority-retry.mjs';
import { selectBindings, type SparqlBindingCell } from './select-response.js';

export const REPO_ROOT = resolve(import.meta.dirname, '../..');
export const RPC = process.env.DEVNET_RPC ?? 'http://127.0.0.1:8545';
export const DEVNET_DIR = join(REPO_ROOT, '.devnet');
export const CONTEXT_GRAPH = 'devnet-test';

export const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

/**
 * fetch that retries transient network errors (ECONNRESET / socket hang-up /
 * timeouts) a few times before giving up. Under sustained load a healthy node
 * can momentarily reset a connection; without this a single blip fails a whole
 * suite (observed: a 1/36 ECONNRESET on an RS status poll in the stability loop).
 * Only RETHROWS after all attempts — HTTP error *statuses* are returned as-is
 * (they aren't thrown by fetch), so this never masks a real 4xx/5xx.
 */
export async function fetchRetry(
  url: string,
  init?: RequestInit,
  tries = 3,
): Promise<Response> {
  let lastErr: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fetch(url, init);
    } catch (err) {
      lastErr = err;
      if (i < tries - 1) await sleep(400 * (i + 1));
    }
  }
  throw lastErr;
}

// ───────────────────────────── types ─────────────────────────────

export interface DevnetNode {
  num: number;
  apiPort: number;
  home: string;
  authToken: string;
  identityId: bigint;
  opWallets: Array<{ privateKey: string; address: string }>;
  admin: { privateKey: string; address: string };
}

export interface DevnetState {
  provider: ethers.JsonRpcProvider;
  hub: ethers.Contract;
  addrs: ContractAddresses;
  token: ethers.Contract;
  nft: ethers.Contract;
  kas: ethers.Contract;
  rss: ethers.Contract;
  nodes: Record<number, DevnetNode>;
}

// ──────────────────────── node config / identity ────────────────────────

export function readNodeConfig(num: number): DevnetNode {
  const home = join(DEVNET_DIR, `node${num}`);
  if (!existsSync(home)) {
    throw new Error(
      `Devnet node${num} home missing — run ./scripts/devnet.sh start 6 first`,
    );
  }
  const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  const wallets = JSON.parse(readFileSync(join(home, 'wallets.json'), 'utf8'));
  const opWallets: Array<{ privateKey: string; address: string }> =
    wallets.wallets ?? [];
  if (opWallets.length === 0) {
    throw new Error(`Devnet node${num} has no operational wallet`);
  }
  let authToken = '';
  if (existsSync(join(home, 'auth.token'))) {
    authToken =
      readFileSync(join(home, 'auth.token'), 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .find((l) => l.length > 0 && !l.startsWith('#')) ?? '';
  }
  return {
    num,
    apiPort: config.apiPort,
    home,
    authToken,
    identityId: 0n,
    opWallets,
    admin: wallets.adminWallet,
  };
}

export async function fetchStatus(
  node: DevnetNode,
): Promise<{ identityId: bigint; nodeRole: string }> {
  const res = await fetchRetry(`http://127.0.0.1:${node.apiPort}/api/status`);
  if (!res.ok) throw new Error(`node${node.num} /api/status failed: ${res.status}`);
  const json = (await res.json()) as { identityId: string; nodeRole: string };
  return { identityId: BigInt(json.identityId), nodeRole: json.nodeRole };
}

export async function ensureIdentity(node: DevnetNode): Promise<bigint> {
  const status = await fetchStatus(node);
  if (status.identityId > 0n) return status.identityId;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (node.authToken) headers.Authorization = `Bearer ${node.authToken}`;
  await fetch(`http://127.0.0.1:${node.apiPort}/api/identity/ensure`, {
    method: 'POST',
    headers,
  });
  for (let i = 0; i < 30; i++) {
    const st = await fetchStatus(node);
    if (st.identityId > 0n) return st.identityId;
    await sleep(1000);
  }
  throw new Error(`node${node.num} did not register identity within 30s`);
}

/**
 * Resolve identities for nodes 1..count. Defaults to the 4 CORE nodes — the
 * PR-coverage suites publish from cores / use fresh PCAs and never need edge
 * identities, and edge nodes 5-6 can take 30s+ each to register (60s of dead
 * polling per suite). Pass count=6 only if a suite genuinely exercises edges.
 */
export async function ensureAllIdentities(
  state: DevnetState,
  count = 4,
): Promise<void> {
  for (let i = 1; i <= count; i++) {
    const node = state.nodes[i]!;
    try {
      node.identityId = await ensureIdentity(node);
    } catch (err) {
      if (i >= 5) {
        // edge nodes are best-effort
        // eslint-disable-next-line no-console
        console.warn(`node${i} ensureIdentity skipped: ${(err as Error).message}`);
      } else {
        throw err;
      }
    }
  }
}

// ───────────────────────────── CLI ─────────────────────────────

export function runDkgCli(
  node: Pick<DevnetNode, 'home' | 'apiPort'>,
  args: string[],
  timeoutMs = 60_000,
): Promise<CliResult> {
  return new Promise((resolveResult, rejectResult) => {
    const child = spawn(
      process.execPath,
      [join(REPO_ROOT, 'packages/cli/dist/cli.js'), ...args],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          DKG_NO_BLUE_GREEN: '1',
          DKG_HOME: node.home,
          DKG_API_PORT: String(node.apiPort),
        },
      },
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectResult(new Error(`dkg CLI timeout after ${timeoutMs}ms: ${args.slice(0, 2).join(' ')}`));
    }, timeoutMs);
    child.stdout?.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr?.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveResult({ code: code ?? -1, stdout, stderr });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectResult(err);
    });
  });
}

export async function publishViaCli(
  node: Pick<DevnetNode, 'home' | 'apiPort'>,
  contextGraphId: string,
  inputFile: string,
  opts: KaPublishOptions = {},
): Promise<PublishResult> {
  return runKaPublishLifecycle(args => runDkgCli(node, args, opts.timeoutMs), REPO_ROOT, contextGraphId, inputFile, opts);
}

// ───────────────────────────── n-quads files ─────────────────────────────

let nqCounter = 0;

/** Write n-quads `lines` (each WITHOUT trailing ` .`) into the suite's turns dir. */
export function writeNquads(suiteDir: string, name: string, lines: string[]): string {
  const dir = join(suiteDir, 'turns');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}-${++nqCounter}.nq`);
  writeFileSync(path, lines.map((l) => `${l} .`).join('\n') + '\n');
  return path;
}

/**
 * Make a minimal single-entity n-quads file (schema.org/name + description)
 * in `contextGraph`, with a unique subject. `uniq` defaults to a monotonic
 * counter (Date.now() is unavailable inside workflow scripts but fine here).
 */
export function makeNquadsFile(
  suiteDir: string,
  name: string,
  contextGraph: string,
  objectTriples?: Array<{ predicate: string; object: string }>,
): { path: string; subject: string } {
  const subject = `urn:test:${name}:${Date.now()}:${++nqCounter}`;
  const g = `did:dkg:context-graph:${contextGraph}`;
  const triples =
    objectTriples && objectTriples.length > 0
      ? objectTriples.map((t) => `<${subject}> <${t.predicate}> ${t.object} <${g}>`)
      : [
          `<${subject}> <https://schema.org/name> "${name}" <${g}>`,
          `<${subject}> <https://schema.org/description> "devnet 10.0.2 coverage" <${g}>`,
        ];
  const path = writeNquads(suiteDir, name, triples);
  return { path, subject };
}

// ───────────────────────────── chain ─────────────────────────────

const REQUIRED_HUB_CONTRACTS = [
  'DKGPublishingConvictionNFT', 'Token', 'EpochStorageV8', 'Chronos', 'RandomSamplingStorage',
  'StakingV10', 'ParametersStorage', 'IdentityStorage', 'ProfileStorage',
] as const satisfies readonly TrackedContractName[];
type RequiredContract = 'Hub' | 'DKGKnowledgeAssets' | typeof REQUIRED_HUB_CONTRACTS[number];
const OPTIONAL_CONTRACTS = ['ContextGraphs', 'ContextGraphWaiverStorage'] as const satisfies readonly TrackedContractName[];
export type ContractAddresses = Record<RequiredContract, string>
  & Partial<Record<typeof OPTIONAL_CONTRACTS[number], string>>;

async function registryAddress(hub: ethers.Contract, name: TrackedContractName, registry: 'asset' | 'hub'): Promise<string> {
  const address = registry === 'asset' ? await hub.getAssetStorageAddress(name) : await hub.getContractAddress(name);
  if (!ethers.isAddress(address) || address === ethers.ZeroAddress) throw new Error(`contract ${name} not resolved`);
  return address;
}

// Only PCA suites require this deployment. Propagate lookup errors to those callers.
export async function requiredHubContract(
  state: Pick<DevnetState, 'hub' | 'provider'>, name: 'PublishingConviction',
) {
  const address = await registryAddress(state.hub, name, 'hub');
  return bindTrackedContract(state.provider, name, address);
}

export async function loadContractAddresses(
  provider: ethers.JsonRpcProvider,
  hubAddress: string,
): Promise<{ hub: ethers.Contract; addrs: ContractAddresses }> {
  const hub = new ethers.Contract(hubAddress, contractInterface('Hub'), provider);
  const addrs: ContractAddresses = {
    Hub: hubAddress,
    DKGKnowledgeAssets: await registryAddress(hub, 'DKGKnowledgeAssets', 'asset'),
    DKGPublishingConvictionNFT: await registryAddress(hub, 'DKGPublishingConvictionNFT', 'hub'),
    Token: await registryAddress(hub, 'Token', 'hub'),
    EpochStorageV8: await registryAddress(hub, 'EpochStorageV8', 'hub'),
    Chronos: await registryAddress(hub, 'Chronos', 'hub'),
    RandomSamplingStorage: await registryAddress(hub, 'RandomSamplingStorage', 'hub'),
    StakingV10: await registryAddress(hub, 'StakingV10', 'hub'),
    ParametersStorage: await registryAddress(hub, 'ParametersStorage', 'hub'),
    IdentityStorage: await registryAddress(hub, 'IdentityStorage', 'hub'),
    ProfileStorage: await registryAddress(hub, 'ProfileStorage', 'hub'),
  };
  for (const name of OPTIONAL_CONTRACTS) {
    try { addrs[name] = await registryAddress(hub, name, 'hub'); }
    catch { /* Optional deployments may be absent from this Hub. */ }
  }
  return { hub, addrs };
}

// Suites can also bind a subset or an explicitly resolved external contract.
type ContractState = Pick<DevnetState, 'provider'> & { addrs: Record<string, string | undefined> };
type HandleAddresses = Pick<ContractAddresses, 'Token' | 'DKGPublishingConvictionNFT' | 'DKGKnowledgeAssets' | 'RandomSamplingStorage'>;
export function devnetHandles(state: Pick<DevnetState, 'provider'> & { addrs: HandleAddresses }) {
  return {
    token: contractAt(state, 'Token'),
    nft: contractAt(state, 'DKGPublishingConvictionNFT'),
    kas: contractAt(state, 'DKGKnowledgeAssets'),
    rss: contractAt(state, 'RandomSamplingStorage'),
  };
}

/** Probe hardhat + load the devnet state. Returns null if no devnet is up. */
export async function detectDevnet(nodeCount = 6): Promise<DevnetState | null> {
  if (!existsSync(DEVNET_DIR)) return null;
  try {
    const probe = await fetch(RPC, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
    });
    if (!probe.ok) return null;
  } catch {
    return null;
  }
  const contractsPath = join(
    REPO_ROOT,
    'packages/evm-module/deployments/localhost_contracts.json',
  );
  if (!existsSync(contractsPath)) return null;
  const contractsJson = JSON.parse(readFileSync(contractsPath, 'utf8'));
  const hubAddress: string = contractsJson.contracts?.Hub?.evmAddress ?? contractsJson.Hub;
  if (!hubAddress) return null;

  const provider = new ethers.JsonRpcProvider(RPC, { chainId: 31337, name: 'localhost' });
  const { hub, addrs } = await loadContractAddresses(provider, hubAddress);

  const nodes: Record<number, DevnetNode> = {};
  for (let i = 1; i <= nodeCount; i++) nodes[i] = readNodeConfig(i);

  return {
    provider,
    hub,
    addrs,
    ...devnetHandles({ provider, addrs }),
    nodes,
  };
}

/** Select the tracked ABI by Hub name unless a suite needs a composite interface. */
export function contractAt<S extends ContractState>(
  state: S, name: TrackedContractName & keyof S['addrs'],
): ethers.Contract;
export function contractAt(state: ContractState, name: string, abi: ethers.Interface | ethers.InterfaceAbi): ethers.Contract;
export function contractAt(state: ContractState, ...args:
  [TrackedContractName] | [string, ethers.Interface | ethers.InterfaceAbi]
): ethers.Contract {
  const addr = state.addrs[args[0]];
  if (!addr || addr === ethers.ZeroAddress) throw new Error(`contract ${args[0]} not resolved (not in Hub / not deployed)`);
  return args.length === 1 ? bindTrackedContract(state.provider, args[0], addr)
    : new ethers.Contract(addr, args[1], state.provider);
}

/** Facade-owned storage contracts supply their deployed address directly. */
export function bindTrackedContract(provider: ethers.JsonRpcProvider, name: TrackedContractName, address: string) {
  if (!ethers.isAddress(address) || address === ethers.ZeroAddress) throw new Error(`contract ${name} not resolved`);
  return new ethers.Contract(address, contractInterface(name), provider);
}

/** Raw nonce read (ethers' client cache races hardhat automine on rapid txs). */
export async function nextNonce(
  provider: ethers.JsonRpcProvider,
  address: string,
): Promise<number> {
  const raw = await provider.send('eth_getTransactionCount', [address, 'latest']);
  return parseInt(raw, 16);
}

export async function setEth(
  state: DevnetState,
  address: string,
  eth = '100',
): Promise<void> {
  await state.provider.send('hardhat_setBalance', [
    address,
    '0x' + ethers.parseEther(eth).toString(16),
  ]);
}

/**
 * Fund `address` with `trac` TRAC via direct storage write.
 * Token = Ownable, ERC20, AccessControl → ERC20 _balances mapping at slot 1.
 */
export async function fundTrac(
  state: DevnetState,
  address: string,
  trac: bigint,
): Promise<void> {
  const tokenAddress = await state.token.getAddress();
  const slotKey = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [address, 1n]),
  );
  await state.provider.send('hardhat_setStorageAt', [
    tokenAddress,
    slotKey,
    ethers.zeroPadValue(ethers.toBeHex(trac), 32),
  ]);
  const got: bigint = await state.token.balanceOf(address);
  if (got !== trac) {
    throw new Error(
      `fundTrac: setStorageAt mismatch (expected ${trac}, got ${got}); ERC20 _balances slot moved`,
    );
  }
}

export interface FreshPca {
  accountId: bigint;
  admin: ethers.HDNodeWallet;
}

/**
 * Create an ISOLATED PCA owned by a brand-new throwaway wallet, funded via
 * storage writes (never depletes the deployer / a real node). Returns the
 * accountId and the owner wallet (so the suite can transfer / clearAgents /
 * registerAgents against an entity nothing else in the sweep depends on).
 */
export async function createFreshPca(
  state: DevnetState,
  opts: { committedTrac?: bigint; primaryNode?: bigint } = {},
): Promise<FreshPca> {
  const committed = opts.committedTrac ?? ethers.parseEther('500000');
  const admin = ethers.Wallet.createRandom().connect(state.provider);
  await setEth(state, admin.address, '100');
  await fundTrac(state, admin.address, committed + ethers.parseEther('100000'));

  const tokenAsAdmin = state.token.connect(admin) as ethers.Contract;
  const nftAsAdmin = state.nft.connect(admin) as ethers.Contract;
  const nftAddress = await state.nft.getAddress();

  await (
    await tokenAsAdmin.approve(nftAddress, committed, {
      nonce: await nextNonce(state.provider, admin.address),
    })
  ).wait();
  const createReceipt = await (
    await nftAsAdmin.createAccount(committed, opts.primaryNode ?? 0n, {
      nonce: await nextNonce(state.provider, admin.address),
    })
  ).wait();

  return { accountId: createdAccountId(createReceipt?.logs ?? []), admin };
}

export function createdAccountId(logs: readonly { topics: readonly string[]; data: string }[]): bigint {
  const args = findReceiptEvent(contractInterface('PublishingConviction'), 'AccountCreated', logs);
  const accountId = (args?.accountId ?? 0n) as bigint;
  if (accountId === 0n) throw new Error('createFreshPca: AccountCreated not found');
  return accountId;
}

export async function timeWarpSeconds(
  provider: ethers.JsonRpcProvider,
  seconds: number,
): Promise<void> {
  await provider.send('evm_increaseTime', [seconds]);
  await provider.send('evm_mine', []);
}

// ───────────────────────────── HTTP / query ─────────────────────────────

export async function getJson(
  node: DevnetNode,
  path: string,
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {};
  if (node.authToken) headers.Authorization = `Bearer ${node.authToken}`;
  const res = await fetchRetry(`http://127.0.0.1:${node.apiPort}${path}`, { headers });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    /* non-JSON */
  }
  return { status: res.status, json };
}

export async function postJson(
  node: DevnetNode,
  path: string,
  body: unknown,
): Promise<{ status: number; json: any }> {
  const { status, json } = await postAnswer(node, path, body);
  return { status, json };
}

/** Only a marked pre-admission 503 is safe to repeat while a new graph propagates. */
export async function subscribeToGraph(node: DevnetNode, contextGraphId: string) {
  return askWithAuthorityRetry(
    () => postAnswer(node, '/api/context-graph/subscribe', { contextGraphId }),
    { codes: [AUTHORITY_CODE] },
  );
}

/** One POST, with the `Retry-After` of its answer. */
async function postAnswer(
  node: DevnetNode,
  path: string,
  body: unknown,
): Promise<{ status: number; json: any; retryAfter: string | null }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (node.authToken) headers.Authorization = `Bearer ${node.authToken}`;
  const res = await fetchRetry(`http://127.0.0.1:${node.apiPort}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    /* non-JSON */
  }
  return { status: res.status, json, retryAfter: res.headers.get('retry-after') };
}

/** HTTP DELETE to a node API path (auth header + tolerant JSON parse), mirroring
 *  postJson. Extracted from pr1370's inline postDelete so DELETE-based teardown is
 *  a harness primitive; callers keep any path/param encoding domain-specific. */
export async function httpDelete(
  node: DevnetNode,
  path: string,
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {};
  if (node.authToken) headers.Authorization = `Bearer ${node.authToken}`;
  const res = await fetchRetry(`http://127.0.0.1:${node.apiPort}${path}`, {
    method: 'DELETE',
    headers,
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    /* non-JSON */
  }
  return { status: res.status, json };
}

// The binding cell type and its normalizers live in ./select-response.ts (the one owner of
// how a SELECT answer is read); they are re-exported here so suites keep importing them from
// the harness.
export { lexical, normTerm, unwrapIri, valueOf } from './select-response.js';
export type { SparqlBindingCell } from './select-response.js';

export interface QueryOpts {
  contextGraphId?: string;
  view?: string;
  subGraphName?: string;
  /**
   * Working Memory assertion to read (`view: 'working-memory'`), e.g.
   * `'chat-turns'` in `agent-context`. Omitted from the request when unset, so a
   * query without it reads exactly what it always did.
   */
  assertionName?: string;
}

/**
 * The `POST /api/query` request body for `sparql` and `opts`: each option that
 * is set is sent, each that is not is left out, in a fixed key order. Exported
 * so the request shape every devnet suite relies on is pinned by a test
 * (`harness-query.test.ts`) without a devnet.
 */
export function buildQueryBody(sparql: string, opts: QueryOpts = {}): Record<string, unknown> {
  const body: Record<string, unknown> = { sparql };
  if (opts.contextGraphId) body.contextGraphId = opts.contextGraphId;
  if (opts.view) body.view = opts.view;
  if (opts.subGraphName) body.subGraphName = opts.subGraphName;
  if (opts.assertionName) body.assertionName = opts.assertionName;
  return body;
}

/**
 * Run a SPARQL SELECT against a node (POST /api/query). The daemon body field
 * is `sparql` (NOT `query`). Returns the bindings array; each binding is a
 * `{ var: <n-triples-term-string> }` map (e.g. `{ name: '"Foo"' }`). THROWS on
 * an unrecognised 200 shape so a wrapper regression can't masquerade as 0 rows
 * (mirrors v10-core-flows `queryBindings`, otReviewAgent #1258).
 *
 * The node's retryable authority 503 is sent again the way a client that follows
 * the route's contract does (`scripts/lib/qa/authority-retry.mjs`), and fails the
 * call only once the retries run out.
 */
export async function queryNode(
  node: DevnetNode,
  sparql: string,
  opts: QueryOpts = {},
): Promise<Array<Record<string, SparqlBindingCell>>> {
  const { status, json } = await askWithAuthorityRetry(
    () => postAnswer(node, '/api/query', buildQueryBody(sparql, opts)),
    {
      onRetry: ({ retry, delayMs }) => console.warn(
        `[harness] node${node.num}: read authority unavailable, query retry ${retry} in ${delayMs} ms`,
      ),
    },
  );
  if (status !== 200) {
    throw new Error(`query on node${node.num} failed (${status}): ${JSON.stringify(json)}`);
  }
  // The envelopes and the rows are read by the shared module (see select-response.ts), in its
  // lenient reading: rows exactly as the daemon sent them, rejected only when no envelope
  // holds an array.
  return selectBindings(json, {
    strict: false,
    reject: () => {
      throw new Error(
        `unrecognised /api/query response shape on node${node.num}: ${JSON.stringify(json).slice(0, 300)}`,
      );
    },
  });
}

export async function waitFor<T>(
  label: string,
  timeoutMs: number,
  intervalMs: number,
  probe: () => Promise<T | null>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await probe();
    if (v) return v;
    await sleep(intervalMs);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for: ${label}`);
}
