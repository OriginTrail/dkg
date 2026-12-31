/**
 * V10 core-flows — release-gate validation against a live devnet.
 *
 * Run **before any bigger update** that touches the assertion route, staking
 * contracts, publisher chain-submit path, or operator-fee mechanism. The
 * suite covers every first-class V10 capability with one canonical scenario
 * each (vs. `v10-stress-devnet`'s scale-and-race fuzzing, vs.
 * `v10-end-to-end-devnet`'s basic happy path):
 *
 *   1. Chained sign-at-creation assertion lifecycle — POST 4 standalone
 *      routes (create → write → finalize → promote) and assert each fires
 *      `memory_graph_changed` SSE in order. Pins the route-level emit
 *      contract that the staking-ui and any external lifecycle composer
 *      depend on. (Caught a real bug during devnet validation: standalone
 *      `/finalize` was missing the emit. See FINDINGS.md.)
 *
 *   2. Publish/VM honesty (RC11 / PR2) — a publish's triples are readable as
 *      published IFF it confirmed on chain.
 *      (a) A publish from an edge daemon (no on-chain identity; attributionId=0
 *      is valid on chain, and peer cores supply the storage ACKs) confirms and
 *      is then readable with its exact text, on the edge and on a core.
 *      (b) With two cores stopped there is no quorum: the publish fails, no
 *      node answers with its text and nothing is on chain. Once the cores are
 *      back, the same publish confirms and the same queries find the text.
 *
 *   3. NFT staking withdraw — `DKGStakingConvictionNFT.withdraw(tokenId)`
 *      on an unlocked tier-0 position. Verifies: TRAC delta to staker EOA
 *      == raw stake at the time of withdraw, NFT burned (`ownerOf`
 *      reverts), position cleared (raw=0, identityId=0),
 *      `PositionWithdrawn` event amount matches. Also asserts that a locked
 *      tier-3 position reverts. Both create the position they need.
 *
 *   4. Operator-fee accrual + withdrawal — sets a 10% operator fee on
 *      identityId=1, generates 5 fresh publishes to seed the epoch pool,
 *      waits for RS scoring, warps an epoch, has a delegator claim. Asserts
 *      the accrual matches RFC-26 prediction (`gross × feeBps / 10_000`)
 *      to <1% drift, then exercises the full request → cooldown → finalize
 *      cycle and verifies TRAC actually transfers to the operator's admin
 *      EOA.
 *
 * Preconditions:
 *   ./scripts/devnet.sh clean
 *   ./scripts/devnet.sh start 6
 *
 * Run:
 *   pnpm test:devnet:v10-core-flows
 *
 * Runtime: ~6-10 minutes (section 2 stops and restarts two cores, the
 * operator-fee test does an epoch warp + RS scoring wait). Findings are appended to `FINDINGS.local.md` (gitignored)
 * as they surface.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as http from 'node:http';
import { ethers } from 'ethers';
import { devnetProvider } from '../_bootstrap/gas-margin-provider';
import { fundTrac, readNodeConfig, setEth } from '../_bootstrap/harness';
import * as lifecycle from '../_bootstrap/node-lifecycle';
import { expectPublishedValues, readPublishedValues } from '../_bootstrap/published-values';
import { devnetRpc } from '../_bootstrap/devnet-rpc';

// ───────────────────────────── constants ─────────────────────────────────
const REPO_ROOT = resolve(__dirname, '../..');
const RPC = devnetRpc();
const HUB = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const DEVNET_DIR = join(REPO_ROOT, '.devnet');
const CONTEXT_GRAPH = 'devnet-test';
const FINDINGS_PATH = join(__dirname, 'FINDINGS.local.md');

// Derive node API URLs from each node's devnet config instead of hardcoding
// the default ports, so the suite honors an API_PORT_BASE-rebased devnet
// (needed when another local service occupies the 9201.. range).
function nodeApiUrl(num: number): string {
  const configPath = join(DEVNET_DIR, `node${num}`, 'config.json');
  const apiPort = existsSync(configPath)
    ? (JSON.parse(readFileSync(configPath, 'utf8')).apiPort ?? 9200 + num)
    : 9200 + num;
  return `http://127.0.0.1:${apiPort}`;
}
const NODE1_API = nodeApiUrl(1);
const NODE5_API = nodeApiUrl(5); // edge

const HUB_ABI = [
  'function getContractAddress(string) view returns (address)',
  'function getAssetStorageAddress(string) view returns (address)',
  'function isContract(string) view returns (bool)',
];
const NFT_ABI = [
  'function createConviction(uint72 identityId, uint96 stakeAmount, uint40 lockTier) returns (uint256 tokenId)',
  'function withdraw(uint256 tokenId) returns (uint96 amount)',
  'function claim(uint256 tokenId)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'error LockStillActive()',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
  'event PositionWithdrawn(uint256 indexed tokenId, uint96 amount)',
  'event RewardsClaimed(uint256 indexed tokenId, uint96 amount)',
];
const CSS_ABI = [
  'function getPosition(uint256 tokenId) view returns (tuple(uint96 raw, uint40 lockTier, uint40 expiryTimestamp, uint72 identityId, uint96 cumulativeRewardsClaimed, uint64 multiplier18, uint32 lastClaimedEpoch, uint32 migrationEpoch))',
  'function getOperatorFeeBalance(uint72 identityId) view returns (uint96)',
  'function getOperatorFeeWithdrawalRequest(uint72 identityId) view returns (uint96 amount, uint256 indexed_, uint256 releaseTimestamp)',
];
const STAKING_ABI = [
  'function requestOperatorFeeWithdrawal(uint72 identityId, uint96 withdrawalAmount)',
  'function finalizeOperatorFeeWithdrawal(uint72 identityId)',
];
const PROFILE_WRITE_ABI = ['function updateOperatorFee(uint72 identityId, uint16 newOperatorFee)'];
const PROFILE_STORAGE_ABI = [
  'function getOperatorFee(uint72) view returns (uint16)',
  'function getOperatorFeesLength(uint72) view returns (uint256)',
  'function getOperatorFeeEffectiveDateByIndex(uint72,uint256) view returns (uint256)',
];
const PARAMS_ABI = ['function stakeWithdrawalDelay() view returns (uint256)'];
const CHRONOS_ABI = [
  'function getCurrentEpoch() view returns (uint256)',
  'function timeUntilNextEpoch() view returns (uint256)',
  'function epochLength() view returns (uint256)',
];
const RS_ABI = [
  'function getNodeEpochScore(uint256, uint72) view returns (uint256)',
  'function getAllNodesEpochScore(uint256) view returns (uint256)',
];
const ES_ABI = ['function getEpochPool(uint256, uint256) view returns (uint96)'];
const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function approve(address, uint256) returns (bool)',
];

// ───────────────────────────── fixtures ──────────────────────────────────
/** A staking position of the suite's own, held by a fresh wallet. */
interface Position {
  wallet: ethers.Wallet;
  tokenId: bigint;
}

interface SuiteState {
  provider: ethers.JsonRpcProvider;
  hub: ethers.Contract;
  nft: ethers.Contract;
  css: ethers.Contract;
  staking: ethers.Contract;
  profileStorage: ethers.Contract;
  profileWrite: ethers.Contract;
  params: ethers.Contract;
  chronos: ethers.Contract;
  rs: ethers.Contract;
  es: ethers.Contract;
  token: ethers.Contract;
  node1Token: string;
  node5Token: string;
  adminWallet: ethers.Wallet;
  findings: string[];
}

let state: SuiteState;

/**
 * The publishing pool of `epoch` as StakingV10 10.2.0 pays it: net of what
 * accounts scheduled in full spent from it on services from their base, as the
 * Hub's ServiceSpendingStorage records where it holds one, and 0 when that is
 * the larger.
 */
async function publishingPoolOf(s: SuiteState, epoch: bigint): Promise<bigint> {
  const pool = BigInt(await s.es.getEpochPool(1n, epoch));
  if (!(await s.hub.isContract('ServiceSpendingStorage'))) return pool;
  const spending = new ethers.Contract(
    await s.hub.getContractAddress('ServiceSpendingStorage'),
    ['function epochServiceSpend(uint256) view returns (uint96)'],
    s.provider,
  );
  const spent = BigInt(await spending.epochServiceSpend(epoch));
  return pool > spent ? pool - spent : 0n;
}

// ───────────────────────────── helpers ───────────────────────────────────
function readDevnetToken(node: number): string {
  const raw = readFileSync(join(DEVNET_DIR, `node${node}`, 'auth.token'), 'utf8');
  const line = raw.split('\n').find((l) => l && !l.startsWith('#'));
  if (!line) throw new Error(`could not parse auth token for node${node}`);
  return line.trim();
}

/** Stake `trac` on `identityId` for `lockTier` from a wallet that nothing else on this chain uses. */
async function createPosition(identityId: bigint, lockTier: bigint, trac: string): Promise<Position> {
  const amount = ethers.parseEther(trac);
  const wallet = new ethers.Wallet(ethers.Wallet.createRandom().privateKey, state.provider);
  await setEth(state, wallet.address);
  await fundTrac(state, wallet.address, amount);
  // The same wallet sends twice in a row: NonceManager counts by itself, so the second
  // transaction doesn't depend on a count that the chain may not have updated yet.
  const signer = new ethers.NonceManager(wallet);
  await (await (state.token.connect(signer) as ethers.Contract).approve(state.staking.target, amount)).wait();
  const nft = state.nft.connect(signer) as ethers.Contract;
  const receipt = await (await nft.createConviction(identityId, amount, lockTier)).wait();
  const minted = receipt.logs
    .filter((log: ethers.Log) => log.address === state.nft.target)
    .map((log: ethers.Log) => nft.interface.parseLog(log))
    .find((event: ethers.LogDescription | null) => event?.name === 'Transfer' && event.args.to === wallet.address);
  expect(minted, 'createConviction did not mint an NFT').toBeTruthy();
  return { wallet, tokenId: minted.args.tokenId };
}

function loadAdmin(): ethers.Wallet {
  const w = JSON.parse(
    readFileSync(join(DEVNET_DIR, 'node1/wallets.json'), 'utf8'),
  ) as { adminWallet: { privateKey: string } };
  return new ethers.Wallet(w.adminWallet.privateKey);
}

function recordFinding(msg: string) {
  state.findings.push(`[${new Date().toISOString()}] ${msg}`);
}

function postJson(api: string, path: string, body: unknown, token: string): Promise<{ status: number; body: any }> {
  return new Promise((resolveP, rejectP) => {
    const u = new URL(api + path);
    const data = body ? JSON.stringify(body) : '';
    const req = http.request({
      host: u.hostname,
      port: u.port,
      method: 'POST',
      path: u.pathname,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
        'Content-Length': Buffer.byteLength(data),
      },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => (buf += c));
      res.on('end', () => {
        try { resolveP({ status: res.statusCode ?? 0, body: JSON.parse(buf) }); }
        catch { resolveP({ status: res.statusCode ?? 0, body: buf }); }
      });
    });
    req.on('error', rejectP);
    req.write(data);
    req.end();
  });
}

/**
 * Parse SPARQL SELECT bindings out of a daemon /api/query response, accepting the
 * known wrapper shapes and THROWING on an unrecognised 200 — so a future wrapper
 * regression can never masquerade as "zero rows". Callers must only pass a 200
 * body; a non-200 (still warming up) has no bindings to read. (otReviewAgent #1258.)
 */
function queryBindings(body: any): Array<Record<string, unknown>> {
  const b =
    body?.result?.bindings ??   // current daemon shape: { result: { bindings } }
    body?.results?.bindings ??  // SPARQL 1.1 JSON results shape
    body?.bindings;             // legacy flat shape
  if (!Array.isArray(b)) {
    throw new Error(
      `unrecognised /api/query response shape (no result.bindings / results.bindings / bindings array): ${
        typeof body === 'string' ? body.slice(0, 300) : JSON.stringify(body).slice(0, 300)
      }`,
    );
  }
  return b as Array<Record<string, unknown>>;
}

function openSseAndCollect(
  api: string,
  token: string,
  shouldKeep: (event: string, data: any) => boolean,
): { events: Array<{ event: string; data: any; receivedAt: string }>; close: () => void } {
  const events: Array<{ event: string; data: any; receivedAt: string }> = [];
  const u = new URL(api + '/api/events');
  const req = http.get({
    host: u.hostname,
    port: u.port,
    path: u.pathname,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Accept': 'text/event-stream',
    },
  }, (res) => {
    if (res.statusCode !== 200) return;
    let buf = '';
    let curEvent: string | null = null;
    res.on('data', (chunk) => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (line.startsWith('event: ')) curEvent = line.slice(7);
        else if (line.startsWith('data: ')) {
          try {
            const data = JSON.parse(line.slice(6));
            if (curEvent && shouldKeep(curEvent, data)) {
              events.push({ event: curEvent, data, receivedAt: new Date().toISOString() });
            }
          } catch { /* heartbeat or non-JSON */ }
        } else if (line === '') curEvent = null;
      }
    });
  });
  return { events, close: () => req.destroy() };
}

async function fullPublish(api: string, token: string, name: string): Promise<{ kaId: string; status: string; merkleRoot: string }> {
  const cgId = CONTEXT_GRAPH;
  const subject = `urn:test:core-flows:${name}`;
  const quads = [
    { subject, predicate: 'http://schema.org/name', object: `"${name}"`, graph: '' },
    { subject, predicate: 'http://schema.org/value', object: '"epoch-pool fuel"', graph: '' },
  ];
  let r = await postJson(api, '/api/knowledge-assets', { contextGraphId: cgId, name }, token);
  // KA create returns 201 (resource created) vs the legacy route's 200.
  expect(r.status, `create failed: ${JSON.stringify(r.body)}`).toBe(201);
  r = await postJson(api, `/api/knowledge-assets/${name}/wm/write`, { contextGraphId: cgId, quads }, token);
  expect(r.status, `write failed: ${JSON.stringify(r.body)}`).toBe(200);
  r = await postJson(api, `/api/knowledge-assets/${name}/wm/finalize`, { contextGraphId: cgId }, token);
  expect(r.status, `finalize failed: ${JSON.stringify(r.body)}`).toBe(200);
  r = await postJson(api, `/api/knowledge-assets/${name}/swm/share`, { contextGraphId: cgId }, token);
  expect(r.status, `promote failed: ${JSON.stringify(r.body)}`).toBe(200);
  r = await postJson(api, `/api/knowledge-assets/${name}/vm/publish`, { contextGraphId: cgId }, token);
  expect(r.status, `publish failed: ${JSON.stringify(r.body)}`).toBe(200);
  // Greedy publish-outcome gate: HTTP 200 is NOT proof the publish landed.
  // Pin the status to `confirmed` and require a positive on-chain
  // kaId, so a tentative/failed status or a missing/zero id ("0"/undefined)
  // fails right here instead of silently fuelling the downstream epoch-pool /
  // operator-fee assertions with a publish that never actually happened.
  const pub = r.body as { kaId?: string; status?: string };
  expect(pub.status, `publish: ${JSON.stringify(r.body)}`).toBe('confirmed');
  expect(
    BigInt(pub.kaId ?? '0'),
    `publish kaId="${pub.kaId}": ${JSON.stringify(r.body)}`,
  ).toBeGreaterThan(0n);
  return r.body;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ───────────────────────────── beforeAll ─────────────────────────────────
beforeAll(async () => {
  const provider = devnetProvider(RPC);
  const hub = new ethers.Contract(HUB, HUB_ABI, provider);

  const [nftAddr, cssAddr, stakingAddr, profileWriteAddr, profileStorageAddr, paramsAddr, chronosAddr, rsAddr, esAddr, tokenAddr] =
    await Promise.all([
      hub.getContractAddress('DKGStakingConvictionNFT'),
      hub.getContractAddress('ConvictionStakingStorage'),
      hub.getContractAddress('StakingV10'),
      hub.getContractAddress('Profile'),
      hub.getContractAddress('ProfileStorage'),
      hub.getContractAddress('ParametersStorage'),
      hub.getContractAddress('Chronos'),
      hub.getContractAddress('RandomSamplingStorage'),
      hub.getContractAddress('EpochStorageV8'),
      hub.getContractAddress('Token'),
    ]);

  state = {
    provider,
    hub,
    nft: new ethers.Contract(nftAddr, NFT_ABI, provider),
    css: new ethers.Contract(cssAddr, CSS_ABI, provider),
    staking: new ethers.Contract(stakingAddr, STAKING_ABI, provider),
    profileStorage: new ethers.Contract(profileStorageAddr, PROFILE_STORAGE_ABI, provider),
    profileWrite: new ethers.Contract(profileWriteAddr, PROFILE_WRITE_ABI, provider),
    params: new ethers.Contract(paramsAddr, PARAMS_ABI, provider),
    chronos: new ethers.Contract(chronosAddr, CHRONOS_ABI, provider),
    rs: new ethers.Contract(rsAddr, RS_ABI, provider),
    es: new ethers.Contract(esAddr, ES_ABI, provider),
    token: new ethers.Contract(tokenAddr, ERC20_ABI, provider),
    node1Token: readDevnetToken(1),
    node5Token: readDevnetToken(5),
    adminWallet: loadAdmin().connect(provider),
    findings: [],
  };

  // Sanity: devnet must be reachable
  const epoch = await state.chronos.getCurrentEpoch();
  expect(Number(epoch)).toBeGreaterThan(0);
});

afterAll(() => {
  if (state?.findings?.length) {
    writeFileSync(
      FINDINGS_PATH,
      `# v10-core-flows local findings (${new Date().toISOString()})\n\n` +
        state.findings.map((f) => `- ${f}`).join('\n') + '\n',
    );
  }
});

// ────────────────────── 1. Chained sign-at-creation ──────────────────────
describe('1. chained sign-at-creation assertion lifecycle', () => {
  it('all 4 standalone routes (create/write/finalize/promote) emit memory_graph_changed in order', async () => {
    const assertionName = `core-flows-lifecycle-${Date.now().toString(36)}`;
    // Only the four standalone-route lifecycle operations are under test.
    // A core also emits `verifiable_memory_finalized` whenever it promotes a
    // peer-published KA to VM — including via the periodic chain-reconcile
    // sweep, which can fire mid-test for unrelated KAs in this same
    // CG. Those are correct background events but pollute a CG-only filter, so
    // scope capture to the lifecycle ops this test actually asserts.
    const LIFECYCLE_OPS = new Set([
      'assertion_created', 'assertion_written', 'assertion_finalized', 'assertion_promoted',
    ]);
    const sse = openSseAndCollect(
      NODE1_API,
      state.node1Token,
      (event, data) =>
        event === 'memory_graph_changed' &&
        data?.contextGraphId === CONTEXT_GRAPH &&
        LIFECYCLE_OPS.has(data?.operation),
    );
    await sleep(500); // SSE warm-up

    let r = await postJson(NODE1_API, '/api/knowledge-assets', { contextGraphId: CONTEXT_GRAPH, name: assertionName }, state.node1Token);
    // KA create returns 201 (resource created) vs the legacy route's 200.
    expect(r.status, `create: ${JSON.stringify(r.body)}`).toBe(201);
    // The create response identifies the assertion by `name`; `assertionUri` is
    // the canonical WM storage URI (`…/_working_memory/<author>/<number>`),
    // which is author/number-keyed by design and does NOT embed the human name.
    expect(r.body.name).toBe(assertionName);
    expect(r.body.assertionUri, `assertionUri: ${r.body.assertionUri}`).toMatch(/\/_working_memory\//);

    const quads = [
      { subject: 'urn:test:lifecycle:s1', predicate: 'http://schema.org/name', object: '"Sign-at-creation lifecycle test"', graph: '' },
      { subject: 'urn:test:lifecycle:s2', predicate: 'http://schema.org/sameAs', object: 'urn:test:lifecycle:s1', graph: '' },
    ];
    r = await postJson(NODE1_API, `/api/knowledge-assets/${assertionName}/wm/write`, { contextGraphId: CONTEXT_GRAPH, quads }, state.node1Token);
    expect(r.status, `write: ${JSON.stringify(r.body)}`).toBe(200);
    expect(r.body.written).toBe(2);

    r = await postJson(NODE1_API, `/api/knowledge-assets/${assertionName}/wm/finalize`, { contextGraphId: CONTEXT_GRAPH }, state.node1Token);
    expect(r.status, `finalize: ${JSON.stringify(r.body)}`).toBe(200);
    // wm/finalize returns the full seal payload (PR #971): merkleRoot, eip712Digest, schemeVersion, etc.
    expect(r.body.merkleRoot).toMatch(/^0x[0-9a-f]{64}$/);
    expect(r.body.eip712Digest).toMatch(/^0x[0-9a-f]{64}$/);
    expect(r.body.schemeVersion).toBe(1);

    r = await postJson(NODE1_API, `/api/knowledge-assets/${assertionName}/swm/share`, { contextGraphId: CONTEXT_GRAPH }, state.node1Token);
    expect(r.status, `promote: ${JSON.stringify(r.body)}`).toBe(200);
    // swm/share returns { swmShared, promotedCount }.
    expect(r.body.promotedCount).toBe(2);

    await sleep(1500); // let trailing events arrive
    sse.close();

    const ops = sse.events.map((e) => e.data.operation);
    expect(ops, `expected 4 lifecycle events; got: ${ops.join(', ')}`)
      .toEqual(['assertion_created', 'assertion_written', 'assertion_finalized', 'assertion_promoted']);
    // The /finalize emit was missing pre-fix; this assertion is the regression pin.
    expect(ops).toContain('assertion_finalized');
  }, 60_000);
});

// ──────────────── 2. Publish/VM honesty (RC11 / PR2) ────────────────
describe('2. a publish is readable as published iff it confirmed on-chain (RC11 / PR2)', () => {
  const PATHS: lifecycle.DevnetPaths = { repoRoot: REPO_ROOT, devnetDir: DEVNET_DIR };
  const nodes = (...nums: number[]) => nums.map((num) => readNodeConfig(num));

  /** Create, seal and share an asset from the edge. Its text is unique, so a query can only find this one. */
  async function shareFromEdge(name: string, text: string) {
    const subject = `urn:test:edge:rc11:${name}`;
    const predicate = 'http://schema.org/name';
    const quads = [
      { subject, predicate, object: JSON.stringify(text), graph: '' },
      { subject, predicate: 'http://schema.org/author', object: '"edge-node-5"', graph: '' },
    ];
    const r = await postJson(NODE5_API, '/api/knowledge-assets',
      { contextGraphId: CONTEXT_GRAPH, name, quads, alsoShareSwm: true }, state.node5Token);
    expect(r.status, `edge create and share: ${JSON.stringify(r.body)}`).toBe(201);
    return { contextGraphId: CONTEXT_GRAPH, subject, predicate };
  }

  const publishFromEdge = (name: string) =>
    postJson(NODE5_API, `/api/knowledge-assets/${name}/vm/publish`, { contextGraphId: CONTEXT_GRAPH }, state.node5Token);

  it('a confirmed edge publish carries a positive on-chain kaId and is readable with its exact text', async () => {
    const name = `core-flows-edge-${Date.now().toString(36)}`;
    const text = `Edge publish ${name}`;
    const statement = await shareFromEdge(name, text);

    const r = await publishFromEdge(name);
    expect(r.status, `edge publish: ${JSON.stringify(r.body)}`).toBe(200);
    expect(r.body.status, `edge publish: ${JSON.stringify(r.body)}`).toBe('confirmed');
    expect(BigInt(r.body.kaId ?? '0'), `edge publish: ${JSON.stringify(r.body)}`).toBeGreaterThan(0n);
    await expectPublishedValues(nodes(5, 1), statement, [text]);
  }, 600_000);

  it('a publish without a quorum leaves nothing readable, and the same publish works once the cores are back', async () => {
    const name = `core-flows-no-quorum-${Date.now().toString(36)}`;
    const text = `Publish without a quorum ${name}`;
    const statement = await shareFromEdge(name, text);
    const isQuorumError = (body: unknown) => /storage_ack|quorum/i.test(JSON.stringify(body));

    // Three cores have to sign. With nodes 3 and 4 stopped only two can.
    const stopped = nodes(3, 4);
    let blockWhileDown = 0;
    const notBack: string[] = [];
    try {
      for (const node of stopped) {
        await lifecycle.stopNodeProcesses(PATHS, node.num);
        expect(await lifecycle.nodeReachable(node.apiPort, { timeoutMs: 5_000 }), `node${node.num} still answers`).toBe(false);
      }
      const failed = await publishFromEdge(name);
      expect(failed.status, `publish without a quorum: ${JSON.stringify(failed.body)}`).toBeGreaterThanOrEqual(500);
      expect(isQuorumError(failed.body), `should name the missing quorum: ${JSON.stringify(failed.body)}`).toBe(true);

      // Look for 10 s, so that a copy that arrives late is seen too. That these queries find the
      // text where it exists is shown below, on the same nodes.
      for (const until = Date.now() + 10_000; Date.now() < until; await sleep(1_000)) {
        for (const node of nodes(1, 2, 5)) {
          for (const { reading, values } of await readPublishedValues(node, statement)) {
            expect(values, `node${node.num}, ${reading}: a publish that failed is readable as published`).toEqual([]);
          }
        }
      }
      blockWhileDown = await state.provider.getBlockNumber();
    } finally {
      // Every later test and suite needs all the cores: start both, also when the first one fails.
      for (const node of stopped) {
        await lifecycle.restartNodeAndWait(PATHS, {
          num: node.num, apiPort: node.apiPort, rpcUrl: RPC, label: `node${node.num} back online`,
          timeoutMs: 120_000, pollIntervalMs: 2_000, probe: { authToken: node.authToken },
        }).catch((err: Error) => notBack.push(`node${node.num}: ${err.message}`));
      }
    }
    expect(notBack, 'cores that did not come back').toEqual([]);

    // An edge does not dial a restarted core again by itself for minutes; connect them as an operator would.
    for (const node of stopped) {
      const multiaddr = readFileSync(join(DEVNET_DIR, `node${node.num}`, 'multiaddr'), 'utf8').trim();
      const connected = await postJson(NODE5_API, '/api/connect', { multiaddr }, state.node5Token);
      expect(connected.status, `node5 connects to node${node.num}: ${JSON.stringify(connected.body)}`).toBe(200);
    }
    // The nodes may still be exchanging what they support, so a missing quorum is tried again for a while.
    let again = await publishFromEdge(name);
    for (const until = Date.now() + 180_000; again.status !== 200 && isQuorumError(again.body) && Date.now() < until;) {
      await sleep(5_000);
      again = await publishFromEdge(name);
    }
    expect(again.status, `the same publish with all cores back: ${JSON.stringify(again.body)}`).toBe(200);
    expect(again.body.status, JSON.stringify(again.body)).toBe('confirmed');
    await expectPublishedValues(nodes(1, 2, 5), statement, [text]);

    // And the first attempt had put nothing on chain.
    const assets = new ethers.Contract(
      await state.hub.getAssetStorageAddress('DKGKnowledgeAssets'),
      ['function ownerOf(uint256) view returns (address)'],
      state.provider,
    );
    expect(await assets.ownerOf(BigInt(again.body.kaId))).toMatch(/^0x/);
    await expect(assets.ownerOf(BigInt(again.body.kaId), { blockTag: blockWhileDown })).rejects.toThrow(/revert/);
  }, 1_080_000);
});

// ───────────────────────── 3. NFT staking withdraw ───────────────────────
describe('3. NFT staking withdraw', () => {
  it('tier-0 (no-lock) position withdraws cleanly: TRAC moves, NFT burns, position clears', async () => {
    const { wallet, tokenId: tokenIdRaw } = await createPosition(1n, 0n, '10000');
    const nft = state.nft.connect(wallet) as ethers.Contract;
    const expectedAmount = BigInt((await state.css.getPosition(tokenIdRaw)).raw);
    expect(expectedAmount, 'raw stake of the new position').toBe(ethers.parseEther('10000'));
    const tracBefore = await state.token.balanceOf(wallet.address);

    const tx = await nft.withdraw(tokenIdRaw);
    const receipt = await tx.wait();
    expect(receipt.status, `withdraw tx reverted`).toBe(1);

    const iface = new ethers.Interface(NFT_ABI);
    let eventAmount = 0n;
    for (const log of receipt.logs) {
      try {
        const parsed = iface.parseLog(log);
        if (parsed?.name === 'PositionWithdrawn') eventAmount = parsed.args.amount;
      } catch { /* not our event */ }
    }
    expect(eventAmount).toBe(expectedAmount);

    const tracAfter = await state.token.balanceOf(wallet.address);
    expect(tracAfter - tracBefore, 'TRAC delta must match raw stake').toBe(expectedAmount);

    // NFT burned
    await expect(nft.ownerOf(tokenIdRaw)).rejects.toThrow();
    // Position cleared
    const positionAfter = await state.css.getPosition(tokenIdRaw);
    expect(positionAfter.raw).toBe(0n);
    expect(positionAfter.identityId).toBe(0n);
  }, 60_000);

  it('still-locked tier-3 position reverts withdraw (lock window enforced)', async () => {
    const { wallet, tokenId } = await createPosition(1n, 3n, '1000');
    const nft = state.nft.connect(wallet) as ethers.Contract;
    const position = await state.css.getPosition(tokenId);
    const block = await state.provider.getBlock('latest');
    expect(position.raw).toBe(ethers.parseEther('1000'));
    expect(position.expiryTimestamp, 'a new tier-3 position must be locked').toBeGreaterThan(BigInt(block!.timestamp));

    await expect(nft.withdraw.staticCall(tokenId), 'tier-3 lock must block withdraw')
      .rejects.toMatchObject({ revert: { name: 'LockStillActive' } });
  }, 30_000);
});

// ──────────── 4. Operator-fee accrual + withdrawal end-to-end ───────────
describe('4. operator-fee accrual + withdrawal', () => {
  it('updateFee → publish → score → warp → claim accrues 10% per RFC-26 → request/cooldown/finalize delivers TRAC', async () => {
    const identityId = 1n;

    // The delegator that claims below: it has to be staked before the epoch that is scored.
    const delegator = await createPosition(identityId, 0n, '5000');

    // (a) Set fee to 1000 bps (10%). The new fee is staged as PENDING and
    // becomes "latest" at the next epoch boundary (or the one after, if
    // we're past the half-epoch median — see Profile.updateOperatorFee).
    //
    // Idempotent: re-runs on the same devnet skip the update when the fee
    // is already 1000 bps. `Profile.updateOperatorFee` reverts on a fresh
    // call when the previous epoch's operator-fee accrual hasn't been
    // claimed (the contract enforces "settle before re-fee"); a partially-
    // failed prior run could leave us in that state, and re-calling
    // `updateOperatorFee` then would mask the real test instead of
    // recovering. The current value of `getOperatorFee` is the only state
    // the rest of the test cares about.
    const profileWrite = state.profileWrite.connect(state.adminWallet) as ethers.Contract;
    const existingFee: bigint = await state.profileStorage.getOperatorFee(identityId);
    if (existingFee !== 1000n) {
      const tx = await profileWrite.updateOperatorFee(identityId, 1000);
      await tx.wait();
    }

    const feeCount: bigint = await state.profileStorage.getOperatorFeesLength(identityId);
    const feeEffectiveDate: bigint = await state.profileStorage.getOperatorFeeEffectiveDateByIndex(
      identityId,
      feeCount - 1n,
    );

    // The 10% fee must be live BEFORE the epoch we score and later claim.
    // Profile stages the fee at timestampForEpoch(startEpoch+1); _claim resolves
    // epoch N's fee at timestampForEpoch(N+1)-1, so scoring+claiming the same
    // epoch the fee was set in still applies 0%. Warp past the effective
    // boundary first, then score the post-fee epoch.
    const blockBeforeFeeWarp = await state.provider.getBlock('latest');
    const nowBeforeFee = BigInt(blockBeforeFeeWarp!.timestamp);
    const feeWarpSeconds = Number((feeEffectiveDate > nowBeforeFee ? feeEffectiveDate - nowBeforeFee : 0n) + 2n);
    if (feeWarpSeconds > 0) {
      await state.provider.send('evm_increaseTime', [feeWarpSeconds]);
    }
    await state.provider.send('hardhat_mine', ['0x5', '0x0']);
    const scoreEpoch = await state.chronos.getCurrentEpoch();

    // Generate 5 fresh publishes from node1 (core) so scoreEpoch's pool is
    // non-trivial AND the sampler has eligible KCs to challenge.
    for (let i = 0; i < 5; i++) {
      const name = `core-flows-fee-pub-${Date.now().toString(36)}-${i}`;
      await fullPublish(NODE1_API, state.node1Token, name);
      await sleep(1500);
    }

    let scoreNow = await state.rs.getNodeEpochScore(scoreEpoch, identityId);
    // A proof period is 100 blocks of 1 s: a node that has used the current one scores in the next.
    for (let waited = 0; waited < 160 && scoreNow === 0n; waited += 5) {
      await sleep(5_000);
      scoreNow = await state.rs.getNodeEpochScore(scoreEpoch, identityId);
    }
    expect(scoreNow, `node1 must have non-zero RS score in epoch ${scoreEpoch}`).toBeGreaterThan(0n);

    // Warp across at least one full epoch boundary so claim() can settle
    // scoreEpoch rewards under the now-active 10% operator fee.
    const blockBeforeWarp = await state.provider.getBlock('latest');
    const nowTimestamp = BigInt(blockBeforeWarp!.timestamp);
    const epochLen = await state.chronos.epochLength();
    const targetTimestamp = nowTimestamp + epochLen + 120n;
    const warpSeconds = Number(targetTimestamp - nowTimestamp);
    if (warpSeconds > 0) {
      await state.provider.send('evm_increaseTime', [warpSeconds]);
    }
    await state.provider.send('hardhat_mine', ['0x5', '0x0']);
    const newEpoch = await state.chronos.getCurrentEpoch();
    expect(newEpoch).toBeGreaterThan(scoreEpoch);

    // The prediction, from the epoch's final scores: while the epoch runs, the other nodes hand in
    // their proofs seconds after node1, and each of them makes node1's share smaller.
    const finalScore = await state.rs.getNodeEpochScore(scoreEpoch, identityId);
    const allScore = await state.rs.getAllNodesEpochScore(scoreEpoch);
    const epochPool = await publishingPoolOf(state, scoreEpoch);
    const grossNode1 = (epochPool * finalScore) / allScore;
    const expectedFee = (grossNode1 * 1000n) / 10000n; // 10% of gross

    const feeBpsLatest = await state.profileStorage.getOperatorFee(identityId);
    // ABI returns uint16 → ethers v6 surfaces it as `bigint`. Compare with the
    // bigint literal so a future ABI bump back to `number` would surface here
    // as a controlled test update rather than a silent mismatch.
    expect(feeBpsLatest).toBe(1000n);

    // (e) Have a delegator on node1 claim → triggers operator-fee accrual.
    const nft = state.nft.connect(delegator.wallet) as ethers.Contract;
    const balBefore: bigint = BigInt(await state.css.getOperatorFeeBalance(identityId));

    const claimTx = await nft.claim(delegator.tokenId);
    const claimReceipt = await claimTx.wait();
    expect(claimReceipt.status).toBe(1);

    const balAfter = BigInt(await state.css.getOperatorFeeBalance(identityId));
    const accrued: bigint = balAfter - BigInt(balBefore);
    expect(accrued, 'operator-fee must accrue on first claim').toBeGreaterThan(0n);

    // RFC-26 conformance: accrual within 1% of `gross × bps / 10_000`.
    const driftAbs: bigint = expectedFee > accrued ? expectedFee - accrued : accrued - expectedFee;
    const driftBps = expectedFee > 0n ? Number((driftAbs * 10000n) / expectedFee) : 0;
    expect(driftBps, `accrual ${ethers.formatUnits(accrued, 18)} TRAC drifts ${driftBps} bps from RFC prediction ${ethers.formatUnits(expectedFee, 18)} TRAC`)
      .toBeLessThan(100);
    if (driftBps > 0) recordFinding(`operator-fee accrual drift: ${driftBps} bps from RFC-26 prediction`);

    // (f) Withdrawal cycle: request → assert cooldown → warp → finalize.
    const adminTracBefore = await state.token.balanceOf(state.adminWallet.address);
    const stakingWrite = state.staking.connect(state.adminWallet) as ethers.Contract;
    const reqTx = await stakingWrite.requestOperatorFeeWithdrawal(identityId, balAfter);
    await reqTx.wait();

    const queued = await state.css.getOperatorFeeWithdrawalRequest(identityId);
    expect(queued.amount).toBe(balAfter);
    expect(await state.css.getOperatorFeeBalance(identityId)).toBe(0n);

    // Early finalize must revert (cooldown enforcement).
    await expect(stakingWrite.finalizeOperatorFeeWithdrawal.staticCall(identityId))
      .rejects.toThrow();

    const delay = await state.params.stakeWithdrawalDelay();
    await state.provider.send('evm_increaseTime', [Number(delay) + 5]);
    await state.provider.send('evm_mine', []);

    // Use a fresh nonce — interval mining + the admin wallet being shared
    // with other devnet processes can desync ethers' nonce cache.
    const nonce = await state.provider.getTransactionCount(state.adminWallet.address);
    const finTx = await stakingWrite.finalizeOperatorFeeWithdrawal(identityId, { nonce });
    const finReceipt = await finTx.wait();
    expect(finReceipt.status).toBe(1);

    const adminTracAfter = await state.token.balanceOf(state.adminWallet.address);
    expect(adminTracAfter - adminTracBefore, 'TRAC must transfer to operator EOA on finalize')
      .toBe(balAfter);
    const queuedAfter = await state.css.getOperatorFeeWithdrawalRequest(identityId);
    expect(queuedAfter.amount).toBe(0n);
  }, 600_000);
});

// ───────── 5. Addressed-read provenance (dkg_get_entity_sources, PR #1253) ─────────
//
// The `dkg_get_entity_sources` MCP tool answers "what is known about entity X,
// and which Knowledge Asset asserted each fact?" — it reads
// `SELECT ?p ?o ?g WHERE { GRAPH ?g { <X> ?p ?o } }` scoped to verifiable-memory
// and parses the per-KA source graph `…/_verifiable_memory/{author}/{number}`
// into the on-chain UAL identity a consumer cites/verifies against. The tool's
// parsing/rendering is unit-tested with synthetic graphs; what ONLY a live
// devnet can prove is that a REAL publish actually materialises that exact
// per-KA source graph — i.e. the provenance handle the tool hands back resolves
// to the publish's true on-chain (author, number).
//
// This pins that engine-layer contract end-to-end: publish an entity from a
// core, read it back via the addressed-read shape, and assert the source graph
// encodes the SAME (author, number) packed into the returned on-chain kaId
// (reservedKaId = (uint160(author) << 96) | uint96(number) — the derivation the
// publisher itself uses to build the VM graph URI, see dkg-publisher.ts:1553).
describe('5. addressed-read provenance resolves to the per-KA verifiable-memory source', () => {
  it("a published entity's facts carry a _verifiable_memory/{author}/{number} source matching its on-chain kaId", async () => {
    const name = `core-flows-prov-${Date.now().toString(36)}`;
    const subject = `urn:test:core-flows:${name}`; // fullPublish writes quads about this subject
    const pub = await fullPublish(NODE1_API, state.node1Token, name);

    // Reproduce the publisher's kaId → VM-graph derivation (dkg-publisher.ts:1553).
    const kaId = BigInt(pub.kaId);
    const author = '0x' + (kaId >> 96n).toString(16).padStart(40, '0');
    const number = (kaId & ((1n << 96n) - 1n)).toString();

    // Break the circularity (otReviewAgent #1258): pub.kaId comes from the daemon's
    // own publish response, and the VM graph is materialised from that same value —
    // so a publisher bug that returned AND materialised the same WRONG id would slip
    // past a check that only compares the graph to pub.kaId. Anchor to chain truth:
    // the KA-storage NFT's ownerOf(kaId) REVERTS for a non-existent token and
    // otherwise returns the address packed into the id (OT-RFC-43:
    // kaId = (uint160(author) << 96) | uint96(number)). So a forged id either
    // reverts here or fails owner == author — independently of what the daemon said.
    const dkgKaAddr: string = await state.hub.getAssetStorageAddress('DKGKnowledgeAssets');
    const dkgKa = new ethers.Contract(
      dkgKaAddr,
      ['function ownerOf(uint256) view returns (address)'],
      state.provider,
    );
    const onChainOwner: string = await dkgKa.ownerOf(kaId); // reverts if kaId is not a real minted KA
    expect(
      onChainOwner.toLowerCase(),
      `kaId ${pub.kaId}: on-chain owner ${onChainOwner} != author packed into the id (${author}) — daemon reported an id that does not match chain truth`,
    ).toBe(author.toLowerCase());

    const expectedSource = `did:dkg:context-graph:${CONTEXT_GRAPH}/_verifiable_memory/${author}/${number}`;

    // Addressed read: project the source graph per fact — the exact shape the
    // tool issues. Parse via the shared queryBindings helper (throws on an
    // unrecognised 200 shape). Poll briefly so post-confirmation VM
    // materialisation has time to land.
    const val = (x: unknown): string =>
      typeof x === 'string' ? x : ((x as { value?: string })?.value ?? '');
    let bindings: Array<Record<string, unknown>> = [];
    for (let attempt = 0; attempt < 15; attempt++) {
      const r = await postJson(
        NODE1_API,
        '/api/query',
        {
          sparql: `SELECT ?p ?o ?g WHERE { GRAPH ?g { <${subject}> ?p ?o } }`,
          contextGraphId: CONTEXT_GRAPH,
          view: 'verifiable-memory',
        },
        state.node1Token,
      );
      bindings = r.status === 200 ? queryBindings(r.body) : [];
      if (bindings.length > 0) break;
      await sleep(1000);
    }
    expect(bindings.length, `no verifiable-memory rows for ${subject} after polling`).toBeGreaterThan(0);

    const sources = [...new Set(bindings.map((b) => val(b.g)))];

    // (1) The correct per-KA source IS present — the handle a consumer cites
    // resolves to THIS publish's on-chain (author, number).
    expect(
      sources.map((s) => s.toLowerCase()),
      `expected per-KA source ${expectedSource}; got [${sources.join(', ')}]`,
    ).toContain(expectedSource.toLowerCase());

    // (2) No per-KA-shaped source carries a DIFFERENT (author, number) — i.e.
    // attribution is never fabricated/mismatched against the on-chain identity.
    // (Root / per-collection graphs that don't match the per-KA shape are the
    // tool's "disclosed, non-citable" rows and are intentionally skipped here.)
    for (const s of sources) {
      const m = s.match(/\/_verifiable_memory\/([^/]+)\/([^/]+)$/);
      if (!m) continue;
      expect(m[1].toLowerCase(), `source ${s}: author != on-chain ${author}`).toBe(author.toLowerCase());
      expect(m[2], `source ${s}: kaNumber != on-chain ${number}`).toBe(number);
    }
  }, 120_000);
});
