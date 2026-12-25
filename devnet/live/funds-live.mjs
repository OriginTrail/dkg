// funds-live.mjs --devnet <.devnet> --tree <tree> [--only 1,2,3] [--expect fixed|old]   Local devnet only (#4436, #4452, #4481): what happens to
// publishes when the wallets that pay for them run dry, and when several first publishes meet one unregistered graph.
//   1  The queue's wallets have no TRAC (then: no gas). Queued publishes wait, are refused more than ten times, spend no retry, and all go out after a top-up.
//   2  The node's primary wallet has no gas, the queue's wallet has. Only the first publishes into a new graph wait; a job for another graph goes on.
//   3  Enough funds: a queued publish, a direct publish and the register route meet at one new graph; and publishes come while its registration waits to be mined.
// It adds one temporary Edge (the first free number of 7 to 10) and removes it again; the standing nodes keep their funds. About 12 minutes, at most 25:
// every part starts its node afresh, so `--only 1`, `--only 2` and `--only 3` can run on their own (about 6, 4 and 3 minutes).
//
// Who pays (packages/chain/src/evm-adapter-base.ts, evm-adapter-context-graph.ts, packages/cli/src/publisher-wallet-resources.ts)
// - Primary wallet: the first of `wallets` in node<N>/wallets.json. It sends every Context Graph registration, also the one a queued job needs, and pays
//   its gas and its TRAC deposit (ParametersStorage.contextGraphRegistrationDeposit; 0 on a devnet, the script prints it).
// - Queue wallets: node<N>/publisher-wallets.json, each with an adapter and a claim loop of its own; the one that claims a job pays its gas and TRAC.
//   devnet.sh puts the primary wallet there, so this script writes fresh wallets of its own into that file, else "primary empty, queue funded" can't exist.
// How the node learns of a top-up (packages/publisher/src/async-lift-wallet-funding.ts)
// - A refused wallet makes no claim for WALLET_FUNDING_COOLDOWN_BASE_MS (30 s). Then its balance is read once: grown, it claims again; if not, the wait
//   doubles, up to WALLET_FUNDING_COOLDOWN_MAX_MS (10 min), without an attempt. So a top-up is seen when the running wait ends, not at once.
// - A short primary wallet outside the queue is not read: the jobs that need it are due again when its wait ends, and try.
// - With an unchanged balance a wallet makes one attempt an hour (WALLET_FUNDING_EVIDENCE_TTL_MS). More than ten refusals of one job would take ten hours
//   with one queue wallet. Part 1 gives the queue 14: each refuses the job once, 4 to 6 s apart (retryBackoffBaseMs 5 s, jitter 0.2), so 11 take 1-2 min.
//
// The relay. Hardhat words a sender without gas its own way ("Sender doesn't have enough funds to send tx"), which ethers does not recognise, so on a plain
// devnet the node would see an unknown error. The temporary node therefore reaches the chain through a relay in this script, on 127.0.0.1. It passes
// everything on unchanged and puts only that one refusal in go-ethereum's words, which name no address. A real chain is not covered by that.
import { spawn } from 'node:child_process'; import { createServer } from 'node:http'; import { connect } from 'node:net';
import { createRequire } from 'node:module'; import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'; import { delimiter, dirname, join, resolve } from 'node:path';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : process.argv[i + 1]; };
const dir = arg('devnet') && resolve(arg('devnet')), tree = arg('tree') && resolve(arg('tree')), expect = arg('expect', 'fixed'), fixed = expect === 'fixed';
const only = arg('only', '1,2,3').split(',').map(Number);
const T0 = Date.now(), LIMIT = 25 * 60_000, run = T0.toString(36), MARK = '.funds-live';
const COOLDOWN = 30_000; // WALLET_FUNDING_COOLDOWN_BASE_MS, async-lift-wallet-funding.ts
const BALANCE_CACHE = 15_000; // PUBLISHER_FUNDING_CACHE_TTL_MS, evm-adapter-constants.ts: for so long a drained wallet still counts as funded
const REFUSALS = 11, MAX_RETRIES = 10; // DEFAULT_MAX_RETRIES of the queue; "more than ten"
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), secs = () => `${((Date.now() - T0) / 1000).toFixed(0).padStart(4)} s`;
const secrets = new Set();
const clean = (text) => { let t = String(text); for (const k of secrets) t = t.split(k).join('<secret>'); return t; };
const say = (text) => console.log(`${secs()}  ${clean(text)}`);
const brief = (v, n = 220) => String(typeof v === 'string' ? v : JSON.stringify(v)).replace(/\s+/g, ' ').slice(0, n);
let checks = 0; const wrong = [];
/** One line per check; `why` (text or function) is shown only when it is wrong. */
function check(ok, label, expected, came, why) {
  if (ending) return ok; checks++; say(`${ok ? 'ok   ' : 'WRONG'}  ${label} | expected ${expected} | came ${brief(came)}`);
  if (!ok) { wrong.push(label); const text = typeof why === 'function' ? why() : why; if (text) for (const line of [].concat(text)) say(`         ${brief(line, 400)}`); }
  return ok;
}

// ── Ending: whatever happens, mining runs again and the temporary node is gone ──
let node = null, relay = null, child = null, paused = false, ending = false;
async function cleanup() {
  const problems = [];
  if (paused) await resume().catch((e) => problems.push(`mining is still paused: ${e.message}`));
  if (child) { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } await sleep(500); }
  if (node && ours()) {
    await devnetSh(['stop-node', String(node.n)], {}, 90_000, true).catch((e) => problems.push(e.message));
    for (let i = 0; i < 60 && await listening(node.port); i++) await sleep(500);
    if (await listening(node.port)) problems.push(`node${node.n} still listens on ${node.port}; its folder is kept`);
    else rmSync(node.home, { recursive: true, force: true });
  }
  relay?.close(); relay?.closeAllConnections?.();
  return problems;
}
async function end(pass, why) {
  if (ending) return; ending = true;
  const stop = setTimeout(() => { console.log(`${secs()}  RESULT FAIL  the clean-up took over 3 minutes; look at node${node?.n ?? '-'} and at mining by hand`); process.exit(1); }, 180_000);
  const problems = await cleanup().catch((e) => [e.message]); clearTimeout(stop);
  for (const p of problems) say(`WRONG  clean-up: ${brief(p)}`);
  say(`RESULT ${pass && !problems.length ? 'PASS' : 'FAIL'}  ${brief(why, 600)}`); process.exit(pass && !problems.length ? 0 : 1);
}
process.on('uncaughtException', (e) => end(false, `stopped: ${e?.message ?? e}`));
process.on('unhandledRejection', (e) => end(false, `stopped: ${e?.message ?? e}`));
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => end(false, `stopped by ${signal}`));
setTimeout(() => end(false, `not done after ${LIMIT / 60_000} minutes`), LIMIT).unref();

// ── The network ─────────────────────────────────────────────────────────────
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const local = (url) => new URL(url).hostname === '127.0.0.1';
const listening = (port) => new Promise((r) => { const s = connect({ host: '127.0.0.1', port }); s.setTimeout(1000); for (const [e, v] of [['connect', true], ['error', false], ['timeout', false]]) s.once(e, () => { s.destroy(); r(v); }); });
const ours = () => { try { return readFileSync(join(node.home, MARK), 'utf8').trim() === run; } catch { return false; } };
let shEnv = {}, chainUrl = '', ethers, provider, token, storage, ledger, wire, contracts, deposit;
/** scripts/devnet.sh; not the blocking spawn, because the relay must answer while the node starts. */
function devnetSh(args, env = {}, ms = 240_000, last = false) {
  if (ending && !last) return new Promise(() => {}); // the clean-up runs: nothing may start the node again
  return new Promise((done, fail) => {
    const p = child = spawn('bash', [join(tree, 'scripts/devnet.sh'), ...args], { cwd: tree, env: { ...process.env, ...shEnv, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = ''; for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { out = (out + d).slice(-2000); });
    const timer = setTimeout(() => { try { process.kill(-p.pid, 'SIGTERM'); } catch { /* gone */ } fail(new Error(`devnet.sh ${args.join(' ')} took over ${ms / 1000} s`)); }, ms);
    p.on('error', (e) => { clearTimeout(timer); fail(e); });
    // `exit`, not `close`: the node's supervisor may keep the pipes open.
    p.on('exit', (code) => { clearTimeout(timer); if (child === p) child = null; p.stdout.destroy(); p.stderr.destroy(); code === 0 ? done(out) : fail(new Error(`devnet.sh ${args.join(' ')} ended with ${code}: ${brief(out.slice(-300))}`)); });
  });
}
async function rpc(method, params = []) {
  const res = await fetch(chainUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20_000) });
  const answer = await res.json(); if (answer.error) throw new Error(`${method}: ${brief(answer.error.message)}`); return answer.result;
}
const block = async () => Number(await rpc('eth_blockNumber'));
const INTERVAL = Number(process.env.HARDHAT_BLOCK_INTERVAL_MS || 1000); // devnet.sh's own default; the chain can't be asked for it
async function pause() { if (ending) return new Promise(() => {}); paused = true; await rpc('evm_setIntervalMining', [0]); await rpc('evm_setAutomine', [false]); }
async function resume() { await rpc('evm_setAutomine', [true]); await rpc('evm_setIntervalMining', [INTERVAL]); await rpc('evm_mine'); paused = false; }

let refusals = [];
/** One answer of the chain: only the refusal of a sender without gas is put in go-ethereum's words (core/state_transition.go, core/txpool). */
function reword(request, answer) {
  if (!['eth_sendRawTransaction', 'eth_estimateGas'].includes(request?.method) || !/doesn't have enough funds|lack ?of ?fund/i.test(answer?.error?.message ?? '')) return answer;
  const cost = BigInt(/upfront cost is:? (\d+)/i.exec(answer.error.message)?.[1] ?? 1), balance = BigInt(/balance is:? (\d+)/i.exec(answer.error.message)?.[1] ?? 0);
  refusals.push(request.method);
  return { ...answer, error: { code: -32000, message: `insufficient funds for gas * price + value: balance ${balance}, tx cost ${cost}, overshot ${cost - balance}` } };
}
function startRelay() {
  return new Promise((done, fail) => {
    relay = createServer((req, res) => {
      const parts = []; req.on('data', (d) => parts.push(d)); req.on('end', async () => {
        try {
          const body = Buffer.concat(parts).toString(), asked = JSON.parse(body);
          const up = await fetch(chainUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(60_000) });
          let text = await up.text();
          try {
            const got = JSON.parse(text);
            text = JSON.stringify(Array.isArray(got) ? got.map((a) => reword([].concat(asked).find((q) => q.id === a.id), a)) : reword(asked, got));
          } catch { /* not JSON: passed on as it is */ }
          res.writeHead(up.status, { 'content-type': 'application/json' }); res.end(text);
        } catch (e) { res.writeHead(502); res.end(String(e.message)); }
      });
    });
    relay.on('error', fail); relay.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${relay.address().port}`));
  });
}

async function setUp() {
  if (!dir || !tree || !['old', 'fixed'].includes(expect) || !only.length || only.some((n) => ![1, 2, 3].includes(n))) throw new Error('usage: node funds-live.mjs --devnet <.devnet folder> --tree <tree> [--only 1,2,3] [--expect fixed|old]');
  const standing = readdirSync(dir).map((f) => /^node(\d+)$/.exec(f)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b).map((n) => [n, json(join(dir, `node${n}`, 'config.json'))]);
  const [, first] = standing[0], like = (standing.find(([n, c]) => n <= 6 && c.nodeRole === 'edge') ?? standing[0])[1];
  chainUrl = like.chain?.rpcUrl ?? ''; if (!local(chainUrl)) throw new Error('local devnet only: the chain is not on 127.0.0.1');
  if (Number(await rpc('eth_chainId')) !== 31337) throw new Error('local devnet only: the chain id is not 31337');
  contracts = json(join(tree, 'packages/evm-module/deployments/localhost_contracts.json')).contracts;
  const at = (name) => { const a = contracts[name]?.evmAddress; if (!a) throw new Error(`no address for ${name} in localhost_contracts.json`); return a; };
  if (at('Hub').toLowerCase() !== String(like.chain.hubAddress).toLowerCase()) throw new Error('localhost_contracts.json is of another network: its Hub is not the one of the nodes');
  ({ ethers } = createRequire(join(tree, 'packages/chain/package.json'))('ethers'));
  provider = new ethers.JsonRpcProvider(chainUrl, 31337, { staticNetwork: true, cacheTimeout: -1, pollingInterval: 300 });
  const contract = (name, as = name) => new ethers.Contract(at(name), json(join(tree, `packages/chain/abi/${as}.json`)), provider);
  token = contract('Token'); storage = contract('ContextGraphStorage'); ledger = contract('DKGKnowledgeAssets');
  wire = { register: contract('ContextGraphs'), publish: contract('KnowledgeAssetsLifecycle') };
  deposit = await contract('ParametersStorage').contextGraphRegistrationDeposit().catch(() => 0n);
  let n = 7; while (n <= 10 && existsSync(join(dir, `node${n}`))) n++;
  if (n > 10) throw new Error('no free number for a temporary node: node7 to node10 all exist');
  const port = Number(first.apiPort) + n - standing[0][0];
  if (await listening(port)) throw new Error(`port ${port} of node${n} is in use`);
  shEnv = {
    DEVNET_DIR: dir, HARDHAT_PORT: new URL(chainUrl).port, API_PORT_BASE: String(first.apiPort - standing[0][0] + 1), LIBP2P_PORT_BASE: String(first.listenPort - standing[0][0] + 1),
    DEVNET_ENABLE_PUBLISHER: '1', NUM_CORE_NODES: String(standing.filter(([, c]) => c.nodeRole === 'core').length), PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`,
  };
  const rpcUrl = await startRelay();
  node = { n, port, home: join(dir, `node${n}`) };
  say(`adding node${n} (Edge); registration deposit ${ethers.formatEther(deposit)} TRAC; expect ${expect}, parts ${only.join(', ')}`);
  await devnetSh(['addnode', String(n), 'edge'], {
    DEVNET_ADDNODE_MARK_NAME: MARK, DEVNET_ADDNODE_MARK_TEXT: run,
    DEVNET_ADDNODE_CONFIG_OVERRIDES: JSON.stringify({
      chain: { ...like.chain, rpcUrl },
      // retryBackoffMaxMs at 6 s changes nothing for a job that spends no retry (its delay stays at the base). The old code doubled the delay with every
      // refusal: with 6 s its job ends within two minutes, with the default 60 s it would take over seven.
      publisher: { enabled: true, pollIntervalMs: 500, errorBackoffMs: 500, maxRetries: MAX_RETRIES, retryBackoffMaxMs: 6000 },
    }),
  });
  if (!ours()) throw new Error(`node${n} was not made by this script`);
  const config = json(join(node.home, 'config.json')); if (config.apiPort !== port || config.chain.rpcUrl !== rpcUrl) throw new Error(`node${n} did not take its port or the relay`);
  node.token = readFileSync(join(node.home, 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim(); secrets.add(node.token);
  node.wallets = json(join(node.home, 'wallets.json')).wallets.map((w) => w.address); [node.primary] = node.wallets; // a direct publish is paid by any of them
  const status = await up(); if (!String(status.chain?.chainId).endsWith(':31337')) throw new Error(`local devnet only: node${n} is on chain ${status.chain?.chainId}`);
  await call('POST', '/api/identity/ensure', {}, 90_000); // an Edge publishes without an identity too, so the answer does not matter
  say(`node${n}: version ${status.version}, commit ${status.commit ?? '-'}, primary wallet ${node.primary}`);
}

// ── The node's API ──────────────────────────────────────────────────────────
async function call(method, route, body, ms = 60_000) {
  try {
    const res = await fetch(`http://127.0.0.1:${node.port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${node.token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let parsed = {}; try { parsed = JSON.parse(raw); } catch { /* not JSON */ }
    return { status: res.status, json: parsed, raw };
  } catch (e) { return { status: 0, json: {}, raw: String(e.message) }; }
}
const failed = (what, r) => new Error(`${what}: ${r.status} ${brief(r.raw, 300)}`);
async function until(what, ms, ask, every = 400) {
  const last = Date.now() + ms; let seen;
  do { seen = await ask(); if (seen) return seen; await sleep(every); } while (Date.now() < last);
  throw new Error(`${what}: not within ${ms / 1000} s`);
}
/** The node answers, its queue runs, and it sees enough Cores for the three confirmations a publish needs. */
const up = () => until('the temporary node with its publisher', 180_000, async () => {
  const r = await call('GET', '/api/status', undefined, 15_000);
  return r.status === 200 && r.json.asyncPublisher?.available === true && r.json.connectedPeers >= 3 && r.json;
}, 1000);
/** Repeats a call while the node answers "503, retryable". */
async function steady(route, body, ms) {
  let r; for (let i = 0; i < 8; i++) { r = await call('POST', route, body, ms); if (!(r.status === 503 && r.json.retryable)) break; await sleep(2000); }
  return r;
}
const assetRoute = (name, verb) => `/api/knowledge-assets/${encodeURIComponent(name)}/${verb}`;
async function graph(label, register) {
  const id = `funds-${label}-${run}`;
  const r = await call('POST', '/api/context-graph/create', { id, name: id, accessPolicy: 0, publishPolicy: 1, ...(register ? { register: true } : {}) }, 150_000);
  if (r.status !== 200 || !r.json.created || (register && r.json.registered !== true)) throw failed(`create graph ${label}`, r);
  const cg = { id: r.json.created, label };
  // The counts below look a graph up by the hash of its name, so make sure once per part that this finds it.
  if (register && String((await registrations(cg))[0]?.args.contextGraphId) !== String(r.json.onChainId)) throw new Error(`graph ${label} has the number ${r.json.onChainId}, but the chain has no registration under the hash of its name`);
  return cg;
}
/** A shared asset that waits to be published. */
async function asset(cg, label) {
  const name = `${cg.label}-${label}-${run}`, s = `urn:funds-live:${run}:${cg.label}:${label}`;
  let r = await call('POST', '/api/knowledge-assets', { contextGraphId: cg.id, name, quads: [1, 2, 3].map((i) => ({ subject: s, predicate: `urn:funds-live:p${i}`, object: `"Value ${i}"` })), alsoShareSwm: true }, 90_000);
  for (let i = 0; i < 20 && (r.status === 207 || (r.status === 503 && r.json.retryable)); i++) { await sleep(1500); r = await call('POST', assetRoute(name, 'swm/share'), { contextGraphId: cg.id }, 90_000); }
  if (r.status < 200 || r.status >= 300 || r.status === 207) throw failed(`share ${name}`, r);
  return { cg, label, name };
}
async function queue(a) {
  const r = await steady(assetRoute(a.name, 'vm/publish-async'), { contextGraphId: a.cg.id }, 60_000);
  if (r.status !== 202 || !r.json.jobId) throw failed(`queue ${a.name}`, r);
  return Object.assign(a, { job: r.json.jobId });
}
const direct = (a) => call('POST', assetRoute(a.name, 'vm/publish'), { contextGraphId: a.cg.id }, 240_000);
const EMPTY = { status: 'unknown', retries: {}, timestamps: {} };
/** The job as the node reports it, with `ended`: failed, and the node will not try it again by itself. */
async function look(a) {
  const r = await call('GET', `/api/publisher/job?id=${encodeURIComponent(a.job)}`, undefined, 20_000);
  if (r.status !== 200 || !r.json.job) return { ...EMPTY, none: `${r.status} ${brief(r.raw)}` };
  const job = r.json.job; return { ...EMPTY, ...job, ended: job.status === 'failed' && r.json.retryState?.autoRetryEligible !== true };
}
/** How often this job was refused, from the queue's own append-only journal. */
async function refusedTimes(a) {
  const r = await call('GET', `/api/publisher/journal?jobId=${encodeURIComponent(a.job)}`, undefined, 20_000);
  return (r.json.entries ?? []).filter((e) => e.kind === 'failed' && e.failureCode === 'insufficient_funds').length;
}
const state = (j) => `${j.status}${j.ended ? ' (ended)' : ''}, retries ${j.retries.retryCount ?? '-'}/${j.retries.maxRetries ?? '-'}, last reason ${j.retries.lastRetryReason ?? '-'}${j.failure ? `, ${j.failure.code}` : ''}`;
/** What the job says about its failure, and the last lines of the node's log about it. */
function explain(a, j) {
  let lines = []; try { lines = readFileSync(join(node.home, 'daemon.log'), 'utf8').split('\n').filter((l) => l.includes(a.job ?? a.name) || (l.includes(a.cg.id) && /regist|fund|fail/i.test(l))).slice(-3); } catch { /* no log */ }
  return [`job ${a.label}: ${j?.none ?? j?.failure?.message ?? 'no failure recorded'}`, ...lines.map((l) => `log: ${l}`)];
}
/** Waits until every job is finalized or has ended; the jobs as last seen. */
async function settle(assets, ms) {
  const last = Date.now() + ms; let jobs;
  for (;;) { jobs = await Promise.all(assets.map(look)); if (jobs.every((j) => j.status === 'finalized' || j.ended) || Date.now() > last) return jobs; await sleep(700); }
}

// ── The chain, asked directly ───────────────────────────────────────────────
const TRAC = 100_000n * 10n ** 18n, GAS = 100n * 10n ** 18n, DEAD = '0x000000000000000000000000000000000000dEaD';
const setGas = (address, wei) => rpc('hardhat_setBalance', [address, `0x${wei.toString(16)}`]);
const mined = async (sent) => { const tx = await sent, r = await tx.wait(1, 60_000); if (r?.status !== 1) throw new Error(`transaction ${tx.hash} failed`); };
/** Account 0 of the local chain made the token and may mint it, as devnet.sh does for its nodes. */
const giveTrac = async (addresses) => { const from = token.connect(await provider.getSigner(0)), sent = []; for (const a of addresses) sent.push(await from.mint(a, TRAC)); await Promise.all(sent.map(mined)); };
const nameHash = (cg) => ethers.keccak256(ethers.toUtf8Bytes(cg.id)); // dkg-agent-context-graph.ts registers a graph under this hash
const registrations = async (cg) => storage.queryFilter(storage.filters.ContextGraphCreated(null, null, nameHash(cg)), 0);
/** Transactions of these wallets from a block on that call the registration or the publish, failed ones too. */
async function sentBy(addresses, from) {
  const who = new Set(addresses.map((a) => a.toLowerCase())), count = { register: 0, publish: 0, reverted: 0 }, last = await block();
  for (let b = from; b <= last; b++) for (const tx of (await rpc('eth_getBlockByNumber', [`0x${b.toString(16)}`, true])).transactions) {
    if (!who.has(tx.from.toLowerCase()) || !tx.to) continue;
    const kind = Object.keys(wire).find((k) => wire[k].target.toLowerCase() === tx.to.toLowerCase()); if (!kind) continue;
    if (wire[kind].interface.parseTransaction({ data: tx.input })?.name !== (kind === 'register' ? 'createContextGraph' : 'publish')) continue;
    count[kind]++; if (Number((await rpc('eth_getTransactionReceipt', [tx.hash]))?.status) !== 1) count.reverted++;
  }
  return count;
}
/** The one registration of a graph on the chain, and exactly these published assets in it, each made by a transaction of its own. */
async function onChain(part, cg, publishes, wallets, from, other = { publishes: 0, graphs: 0 }) {
  const made = await registrations(cg);
  check(made.length === 1, `${part}: registrations of the graph on the chain`, '1', made.length, () => made.map((e) => `registered in block ${e.blockNumber}, transaction ${e.transactionHash}`));
  if (!made.length) return;
  const cgId = made[0].args.contextGraphId, linked = await storage.queryFilter(storage.filters.KnowledgeAssetRegisteredToContextGraph(cgId), made[0].blockNumber);
  const txs = new Set(linked.map((e) => e.transactionHash)), counted = Number(await storage.getContextGraphKaCount(cgId));
  const each = await Promise.all([...txs].map(async (hash) => (await ledger.queryFilter(ledger.filters.KnowledgeAssetCreated(), ...await provider.getTransactionReceipt(hash).then((r) => [r.blockNumber, r.blockNumber]))).filter((e) => e.transactionHash === hash).length));
  const all = publishes.length;
  check(linked.length === all && txs.size === all && counted === all && each.every((n) => n === 1), `${part}: publishes of the graph on the chain`, `${all} assets in ${all} transactions`, `${linked.length} assets in ${txs.size} transactions, the graph counts ${counted}`);
  const reported = publishes.map((p) => String(p.tx ?? '-').toLowerCase());
  check(new Set(reported).size === all && reported.every((h) => txs.has(h)), `${part}: the transactions the node reports`, 'the same ones', `${reported.filter((h) => txs.has(h)).length} of ${all}`, () => reported.map((h, i) => `${publishes[i].label}: ${h}`));
  const sent = await sentBy([...node.wallets, ...wallets], from);
  const want = [all + other.publishes, 1 + other.graphs];
  check(sent.publish === want[0] && sent.register === want[1] && sent.reverted === 0, `${part}: transactions of the node's wallets, failed ones included`, `${want[0]} publishes, ${want[1]} registrations, 0 failed`, `${sent.publish} publishes, ${sent.register} registrations, ${sent.reverted} failed`);
}
const txOf = (a, j) => ({ label: a.label, tx: j.inclusion?.txHash ?? j.finalization?.txHash ?? j.broadcast?.txHash });

/** Fresh, funded queue wallets: no wait of an earlier part is left, because the waits live in the node's memory and are kept per wallet. */
async function freshWallets(count) {
  const wallets = Array.from({ length: count }, () => ethers.Wallet.createRandom()); for (const w of wallets) secrets.add(w.privateKey);
  await devnetSh(['stop-node', String(node.n)]);
  writeFileSync(join(node.home, 'publisher-wallets.json'), JSON.stringify({ wallets: wallets.map((w) => ({ address: w.address, privateKey: w.privateKey })) }, null, 2), { mode: 0o600 });
  await Promise.all([node.primary, ...wallets.map((w) => w.address)].map((a) => setGas(a, GAS))); await giveTrac(wallets.map((w) => w.address));
  await devnetSh(['start-node', String(node.n)]); await up(); refusals = [];
  say(`node${node.n} runs again with ${count} fresh queue wallet${count > 1 ? 's' : ''}, each with ${ethers.formatEther(TRAC)} TRAC and gas`);
  return wallets.map((w) => w.connect(provider));
}
/** Before anything is taken away: a queued publish goes through on this node. */
async function baseline(part, cg, label) {
  const a = await queue(await asset(cg, label)), [j] = await settle([a], 120_000);
  if (j.status !== 'finalized') throw new Error(`${part}: a queued publish with full wallets did not go through (${state(j)}; ${brief(explain(a, j)[0], 300)})`);
  return { a, j };
}

// ── Part 1: the queue's wallets are empty ───────────────────────────────────
async function queueEmpty(what, count, wanted) {
  const part = `1 no ${what}`, trac = what === 'TRAC', wallets = await freshWallets(count), addresses = wallets.map((w) => w.address), from = await block() + 1;
  const cg = await graph(`no-${what.toLowerCase()}`, true), base = await baseline(part, cg, 'before');
  if (trac) await Promise.all(wallets.map(async (w) => mined(token.connect(w).transfer(DEAD, await token.balanceOf(w.address)))));
  else await Promise.all(addresses.map((a) => setGas(a, 0n)));
  const drained = Date.now(), jobs = [await asset(cg, 'first'), await asset(cg, 'second'), ...(trac ? [await asset(cg, 'third')] : [])];
  await sleep(Math.max(0, drained + BALANCE_CACHE + 1000 - Date.now()));
  say(`${part}: ${count} queue wallets emptied`);
  // The first job alone, so that the refusals are its own; the others join once it has more than ten. For gas both at once, and two refusals each.
  const start = Date.now(), [one, ...rest] = jobs; await queue(one); if (!trac) for (const a of rest) await queue(a);
  let times = 0, j;
  for (;;) { [times, j] = [await refusedTimes(one), await look(one)]; if (times >= wanted || j.ended || j.status === 'finalized' || Date.now() - start > 300_000) break; await sleep(700); }
  const took = Math.round((Date.now() - start) / 1000);
  if (times < wanted && !j.ended && j.status !== 'finalized') say(`note   ${part}: only ${times} refusals fit into 5 minutes; the checks below hold for those`);
  if (trac) for (const a of rest) await queue(a);
  // Let the others be refused too, and the first job be taken up again after its last refusal (the reason is written then), before its state is read.
  await sleep(1000); const last = Date.now() + 25_000; let all, counts;
  do { all = await Promise.all(jobs.map(look)); counts = await Promise.all(jobs.map(refusedTimes)); if (counts.slice(1).every((n) => n >= 1) && (all[0].ended || all[0].retries.lastRetryReason)) break; await sleep(700); } while (Date.now() < last);
  j = all[0]; times = counts[0];
  if (fixed) {
    check(!all.some((x) => x.ended || x.status === 'finalized' || x.none), `${part}: ${jobs.length} jobs after ${counts.join(', ')} refusals (the first in ${took} s)`, 'all wait, none ended', all.map((x) => x.ended ? 'ended' : x.status).join(', '), () => jobs.flatMap((a, i) => all[i].ended || all[i].none ? explain(a, all[i]) : []));
    check(all.every((x) => x.retries.retryCount === 0), `${part}: retries spent`, 'none', all.map((x) => x.retries.retryCount).join(', '), () => explain(one, j));
    check(j.retries.lastRetryReason === 'insufficient_funds', `${part}: retries.lastRetryReason of the first job`, 'insufficient_funds', j.retries.lastRetryReason ?? '-', () => explain(one, j));
  } else if (trac) check(j.ended && j.retries.retryCount === MAX_RETRIES && j.failure?.code === 'insufficient_funds', `${part}: the first job after ${times} refusals in ${took} s (old)`, `ended, retries ${MAX_RETRIES}/${MAX_RETRIES}`, state(j), () => explain(one, j));
  else check(all.some((x) => x.retries.retryCount >= 1), `${part}: retries spent (old)`, 'at least one', all.map((x) => x.retries.retryCount).join(', '), () => explain(one, j));

  const linked = Number(await storage.getContextGraphKaCount((await registrations(cg))[0].args.contextGraphId));
  check(linked === 1, `${part}: assets in the graph on the chain while the wallets are empty`, '1, the one from before', linked);
  if (trac) await giveTrac(addresses); else await Promise.all(addresses.map((a) => setGas(a, GAS)));
  const topped = Date.now(); say(`${part}: topped up; the wallets refused last are asked again after ${COOLDOWN / 1000} s`);
  const done = await settle(jobs, 240_000), finalized = done.filter((x) => x.status === 'finalized').length, want = !fixed && trac ? jobs.length - 1 : jobs.length;
  check(finalized === want && (fixed || !trac || done[0].ended), `${part}: jobs finalized after the top-up${fixed ? '' : ' (old)'}`, `${want} of ${jobs.length}`, `${finalized} of ${jobs.length} after ${Math.round((Date.now() - topped) / 1000)} s`, () => jobs.flatMap((a, i) => done[i].status === 'finalized' ? [] : explain(a, done[i])));
  await onChain(part, cg, [txOf(base.a, base.j), ...jobs.map((a, i) => txOf(a, done[i])).filter((_, i) => done[i].status === 'finalized')], addresses, from);
}

// ── Part 2: the primary wallet has no gas, the queue's only wallet has ──────
async function primaryEmpty() {
  const part = '2 primary empty', [wallet] = await freshWallets(1), from = await block() + 1; // one wallet: if it is kept out, nothing else can take the other job
  const other = await graph('other', true), base = await baseline(part, other, 'before'), cg = await graph('new', false);
  const [first, second, third] = [await asset(cg, 'first'), await asset(cg, 'second'), await asset(cg, 'third')], elsewhere = await asset(other, 'meanwhile');
  await setGas(node.primary, 0n); await queue(first);
  const j = await until(`${part}: the first refusal`, 90_000, async () => { const x = await look(first); return (x.status === 'failed' || x.status === 'finalized') && x; }, 200);
  const message = String(j.failure?.message ?? ''), named = message.toLowerCase().includes(node.primary.toLowerCase());
  const primaryNamed = /primary wallet cannot pay for registering/i.test(message);
  check(j.failure?.code === 'insufficient_funds' && !j.ended && /insufficient funds/i.test(message) && primaryNamed === fixed, `${part}: the refusal of a first publish`, fixed ? 'insufficient_funds, "The node\'s primary wallet cannot pay for registering …"' : 'insufficient_funds, no word on the primary wallet (old)', `${j.failure?.code ?? j.status}, "${brief(message, 150)}"`, () => explain(first, j));
  if (fixed) say(`note   ${part}: the message ${named ? 'holds' : 'does not hold'} the address ${node.primary} (#4481 leaves it out; it stands there only when the chain's own words carry it)`);
  for (const a of [elsewhere, second, third]) await queue(a);
  const limit = COOLDOWN - 5000, claimed = (x) => (x.timestamps.claimedAt ?? Infinity) - j.timestamps.failedAt;
  if (fixed) {
    const [e] = await settle([elsewhere], 120_000);
    check(e.status === 'finalized' && claimed(e) < limit, `${part}: a job for a registered graph, on the same queue wallet`, `finalized, claimed less than ${limit / 1000} s after the refusal`, `${e.status}, claimed after ${(claimed(e) / 1000).toFixed(1)} s`, () => explain(elsewhere, e));
  } else {
    // The funded wallet sits out its 30 s; after that the old code gives it the refused job first, again and again, so the other one may wait for minutes.
    await sleep(Math.max(0, j.timestamps.failedAt + limit - Date.now())); const e = await look(elsewhere);
    check(e.status === 'accepted' && claimed(e) > limit, `${part}: a job for a registered graph, on the same queue wallet (old)`, `not taken ${limit / 1000} s after the refusal`, e.status, () => explain(elsewhere, e));
  }
  const waiting = [first, second, third];
  if (fixed) {
    // The jobs run one after another. When the wait ends during a round, the next refusal starts a wait twice as long and the others join that one.
    let jobs, shared = false; const last = Date.now() + 5 * COOLDOWN;
    do { jobs = await Promise.all(waiting.map(look)); shared = jobs.every((x) => x.status === 'failed' && x.timestamps.nextRetryAt > Date.now()) && new Set(jobs.map((x) => x.timestamps.nextRetryAt)).size === 1; if (shared || jobs.some((x) => x.ended)) break; await sleep(300); } while (Date.now() < last);
    check(shared, `${part}: the next try of the three jobs for the new graph`, 'one moment for all three', jobs.map((x) => x.timestamps.nextRetryAt ? `${((x.timestamps.nextRetryAt - T0) / 1000).toFixed(1)} s` : x.ended ? 'ended' : x.status).join(', '), () => waiting.flatMap((a, i) => explain(a, jobs[i])));
  }
  const early = (await registrations(cg)).length;
  check(early === 0 && refusals.length > 0, `${part}: registrations while the primary wallet is empty`, '0, and refusals by the chain', `${early}, ${refusals.length} refusals`);
  await setGas(node.primary, GAS); const topped = Date.now(); say(`${part}: primary wallet topped up; the jobs try again when its wait ends`);
  const done = (await settle([...waiting, elsewhere], 300_000)).slice(0, 3), finalized = done.filter((x) => x.status === 'finalized').length;
  check(finalized === 3, `${part}: jobs for the new graph finalized after the top-up`, '3 of 3', `${finalized} of 3 after ${Math.round((Date.now() - topped) / 1000)} s`, () => waiting.flatMap((a, i) => done[i].status === 'finalized' ? [] : explain(a, done[i])));
  await onChain(part, cg, waiting.map((a, i) => txOf(a, done[i])).filter((_, i) => done[i].status === 'finalized'), [wallet.address], from, { publishes: 2, graphs: 1 });
}

// ── Part 3: several first publishes, one new graph ──────────────────────────
const inFlight = (r) => /registration is (already )?in flight/i.test(r.raw);
const isRegistered = (r) => r.status === 200 && r.json.onChainId ? true : r.status === 409 && /already registered/i.test(r.raw);
/** The register route; `registerContextGraph` refuses a call while a publish registers the graph (#4481 keeps that), so then it is asked again. */
async function register(cg, again = true) {
  const answers = [], last = Date.now() + 120_000;
  for (;;) {
    const r = await call('POST', '/api/context-graph/register', { id: cg.id }, 180_000); answers.push(`${r.status} ${r.status === 200 ? (r.json.alreadyOnChain ? 'already on chain' : 'registered') : brief(r.json.error ?? r.raw, 120)}`);
    if (!again || isRegistered(r) || !(inFlight(r) || (r.status === 503 && r.json.retryable)) || Date.now() > last) return { ok: isRegistered(r), answers };
    await sleep(500);
  }
}
const directOk = (r) => r.status === 200 && r.json.status === 'confirmed';
const directSays = (r) => (directOk(r) ? '200 confirmed' : `${r.status} ${brief(r.json.error ?? r.raw, 150)}`);
async function together(wallets) {
  const part = '3 at once', from = await block() + 1, cg = await graph('at-once', false), [q, d] = [await asset(cg, 'queued'), await asset(cg, 'direct')];
  const [, answer, route] = await Promise.all([queue(q), direct(d), register(cg)]), [j] = await settle([q], 180_000);
  if (!fixed) return say(`note   ${part} (old): who comes first decides here, so nothing is checked: queued ${state(j)}; direct ${directSays(answer)}; register ${route.answers[0]}`);
  check(j.status === 'finalized', `${part}: the queued publish`, 'finalized', state(j), () => explain(q, j));
  check(directOk(answer), `${part}: the direct publish`, '200 confirmed', directSays(answer), () => explain(d));
  check(route.ok, `${part}: the register route`, 'registered, or a 409 that it is', route.answers.at(-1), () => explain({ cg, name: cg.id }));
  if (route.answers.length > 1) say(`note   ${part}: the register route first answered "${route.answers[0]}", because a publish was registering the graph; asked ${route.answers.length} times`);
  await onChain(part, cg, [txOf(q, j), { label: 'direct', tx: answer.json.txHash }], wallets, from);
}
/** Mining stops, somebody registers the graph, and while that transaction waits a direct and a queued publish arrive. */
async function whilePending(wallets, starter) {
  const part = `3 pending, started by ${starter === 'route' ? 'the register route' : 'a job'}`, from = await block() + 1, cg = await graph(`pending-${starter}`, false);
  const [q, d] = [await asset(cg, 'queued'), await asset(cg, 'direct')], s = starter === 'job' ? await asset(cg, 'starter') : null;
  const nonce = async (tag) => Number(await rpc('eth_getTransactionCount', [node.primary, tag]));
  let started, directly, holding = true, early = 'no answer', first = '';
  await pause();
  try {
    if (s) await queue(s); else (started = register(cg, false)).then((x) => { first = ` (the register route said: ${x.answers[0]})`; });
    await until(`${part}: the registration transaction`, 45_000, async () => await nonce('pending') > await nonce('latest'), 200).catch((e) => { throw new Error(e.message + first); });
    directly = direct(d); directly.then((r) => { if (holding) early = directSays(r); }); await queue(q);
    // Long enough for both to meet the registration, well below the 30 s after which the node looks after an unmined transaction (STUCK_TRANSACTION_CHECK_INTERVAL_MS).
    await until(`${part}: the queued job is taken`, 15_000, async () => (await look(q)).status !== 'accepted', 200).catch(() => say(`note   ${part}: the queued job was not taken yet when mining went on`));
    await sleep(5000);
  } finally { holding = false; await resume(); }
  const answer = await directly, route = await started, [j, sj] = await settle(s ? [q, s] : [q], 180_000);
  if (route) check(route.ok, `${part}: the register route`, 'registered', route.answers[0], () => explain({ cg, name: cg.id }));
  if (s) check(sj.status === 'finalized', `${part}: the job that started it`, 'finalized', state(sj), () => explain(s, sj));
  if (fixed) {
    check(early === 'no answer', `${part}: the direct publish while the registration is not mined`, 'no answer', early);
    check(directOk(answer), `${part}: the direct publish`, '200 confirmed', directSays(answer), () => explain(d));
    check(j.status === 'finalized', `${part}: the queued publish`, 'finalized', state(j), () => explain(q, j));
  } else {
    check([400, 500].includes(answer.status) && inFlight(answer), `${part}: the direct publish (old)`, '400 or 500, "registration is in flight"', directSays(answer));
    check(j.ended === true, `${part}: the queued publish (old)`, 'ended without another try', state(j), () => explain(q, j));
  }
  await onChain(part, cg, [...(s ? [txOf(s, sj)] : []), ...(j.status === 'finalized' ? [txOf(q, j)] : []), ...(directOk(answer) ? [{ label: 'direct', tx: answer.json.txHash }] : [])], wallets, from);
}
async function sameGraph() {
  const wallets = (await freshWallets(3)).map((w) => w.address); await baseline('3', await graph('warm', true), 'before');
  for (const [name, round] of [['at once', () => together(wallets)], ['pending, route', () => whilePending(wallets, 'route')], ['pending, job', () => whilePending(wallets, 'job')]]) await attempt(`3 ${name}`, round);
}

/** A part that stops halfway is one wrong check; the next part has a node with fresh wallets and can still tell something. */
async function attempt(label, work) { try { await work(); } catch (e) { check(false, label, 'done', `stopped: ${e.message}`); } }
try {
  await setUp();
  if (only.includes(1)) { await attempt('1 no TRAC', () => queueEmpty('TRAC', 14, REFUSALS)); await attempt('1 no gas', () => queueEmpty('gas', 6, 2)); }
  if (only.includes(2)) await attempt('2 primary empty', primaryEmpty);
  if (only.includes(3)) await attempt('3', sameGraph);
  await end(!wrong.length && checks > 0, wrong.length ? `${wrong.length} of ${checks} checks wrong: ${wrong.join('; ')}` : `${checks} checks as expected (${expect}), parts ${only.join(', ')}`);
} catch (e) { await end(false, `stopped: ${e.message}`); }
