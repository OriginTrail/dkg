// open-registration-live.mjs --devnet <.devnet> --tree <tree> [--only 1,2,3,4] [--expect fixed|old]   Local devnet only: the transaction that registers a graph is lost.
//   1  Swallowed, and the endpoint goes on counting it. The node is started again, the user registers again: one registration, one deposit, with the first nonce.
//      Then every swallowed version is sent after all: each is refused, nothing changes.
//   2  Swallowed, and another transaction of the wallet uses its nonce. While that block is not final the graph stays pending; after that the user registers again:
//      one registration, one deposit, with a new nonce. The swallowed versions are refused then, too.
//   3  Held back and sent late, after the node has given up: the user registers again, the node uses that registration and sends nothing.
//   4  A private graph with two members: swallowed. Adding or removing a member is refused then, with an answer that says to register again first. The user registers
//      again: the same transaction, one registration, one deposit, all participants. After that the member can be removed, and the chain has one participant less.
// With --expect old: 1, 2 and 4 stay pending for good, 3 is the same. In 4 the refusal says only that the graph's authority is unavailable.
// It adds one temporary Edge (the first free number of 7 to 10) and removes it again. A devnet has no registration deposit, so it sets one of 100 TRAC through
// Hardhat's impersonation of the Hub's owner and puts the old value back: other scripts that register graphs should not run beside it. About 7 minutes, at most 20.
//
// The temporary node reaches the chain through a relay in this script, on 127.0.0.1. The relay passes everything on, except:
// - createContextGraph while `lose` is on: the answer is the hash, as from an endpoint that took it, and the chain never sees it;
// - the wallet's pending count while `counts` is on: at least the lost nonce + 1, as from an endpoint that still holds the transaction;
// - the block "finalized" while `finalAt` is set: that number. Hardhat calls its newest block final, so the wait for it would not show otherwise.
import { spawn } from 'node:child_process'; import { createServer } from 'node:http'; import { connect } from 'node:net'; import { createRequire } from 'node:module';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'; import { delimiter, dirname, join, resolve } from 'node:path';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : process.argv[i + 1]; };
const dir = arg('devnet') && resolve(arg('devnet')), tree = arg('tree') && resolve(arg('tree')), expect = arg('expect', 'fixed'), fixed = expect === 'fixed';
const only = arg('only', '1,2,3,4').split(',').map(Number);
const T0 = Date.now(), LIMIT = 20 * 60_000, run = T0.toString(36), MARK = '.open-registration-live';
const RECEIPT_MS = 4_000; // chain.receiptTimeoutMs of the temporary node; its wait is renewed twice, so a lost registration ends after about 12 s
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), secs = () => `${((Date.now() - T0) / 1000).toFixed(0).padStart(4)} s`;
const secrets = new Set();
const clean = (text) => { let t = String(text); for (const k of secrets) t = t.split(k).join('<secret>'); return t; };
const say = (text) => console.log(`${secs()}  ${clean(text)}`);
const brief = (v, n = 260) => String(typeof v === 'string' ? v : JSON.stringify(v)).replace(/\s+/g, ' ').slice(0, n);
let checks = 0; const wrong = [];
/** One line per check; `why` is shown only when it is wrong. */
function check(ok, label, expected, came, why) {
  if (ending) return ok; checks++; say(`${ok ? 'ok   ' : 'WRONG'}  ${label} | expected ${expected} | came ${brief(came)}`);
  if (!ok) { wrong.push(label); if (why) say(`         ${brief(why, 600)}`); }
  return ok;
}

// ── Ending: whatever happens, the deposit is as before and the temporary node is gone ──
let node = null, relay = null, child = null, ending = false, oldDeposit;
async function cleanup() {
  const problems = [];
  if (oldDeposit !== undefined) await setDeposit(oldDeposit).catch((e) => problems.push(`the registration deposit is not put back: ${e.message}`));
  if (child) { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } await sleep(500); }
  if (node && ours()) {
    await devnetSh(['stop-node', String(node.n)], {}, 90_000, true).catch((e) => problems.push(e.message));
    for (let i = 0; i < 60 && await listening(node.port); i++) await sleep(500);
    if (existsSync(join(node.home, 'daemon.log'))) { mkdirSync(join(tree, 'out'), { recursive: true }); copyFileSync(join(node.home, 'daemon.log'), join(tree, 'out', 'node7-daemon.log')); }
    if (await listening(node.port)) problems.push(`node${node.n} still listens on ${node.port}; its folder is kept`);
    else rmSync(node.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  relay?.close(); relay?.closeAllConnections?.();
  return problems;
}
async function end(pass, why) {
  if (ending) return; ending = true;
  const stop = setTimeout(() => { console.log(`${secs()}  RESULT FAIL  the clean-up took over 3 minutes; look at node${node?.n ?? '-'} and the registration deposit by hand`); process.exit(1); }, 180_000);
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
const local = (url) => URL.canParse(url) && new URL(url).hostname === '127.0.0.1';
const listening = (port) => new Promise((r) => { const s = connect({ host: '127.0.0.1', port }); s.setTimeout(1000); for (const [e, v] of [['connect', true], ['error', false], ['timeout', false]]) s.once(e, () => { s.destroy(); r(v); }); });
const ours = () => { try { return readFileSync(join(node.home, MARK), 'utf8').trim() === run; } catch { return false; } };
let shEnv = {}, chainUrl = '', ethers, provider, token, graphs, storage, parameters, hub;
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
async function ask(request) {
  const res = await fetch(chainUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request), signal: AbortSignal.timeout(60_000) });
  return res.json();
}
async function rpc(method, params = []) {
  const answer = await ask({ jsonrpc: '2.0', id: 1, method, params }); if (answer.error) throw new Error(`${method}: ${brief(answer.error.message)}`); return answer.result;
}
const hex = (n) => `0x${BigInt(n).toString(16)}`, same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const block = async () => Number(await rpc('eth_blockNumber'));
const blocks = async (n) => { const wanted = await block() + n; await until(`${n} blocks`, 60_000, async () => await block() >= wanted); };
async function until(what, ms, look, every = 400) {
  const last = Date.now() + ms; let seen;
  do { seen = await look(); if (seen) return seen; await sleep(every); } while (Date.now() < last);
  throw new Error(`${what}: not within ${ms / 1000} s`);
}
/** Sends a transaction of an account without its key, straight to the chain. */
async function as(from, tx) {
  await rpc('hardhat_impersonateAccount', [from]);
  try {
    const hash = await rpc('eth_sendTransaction', [{ from, ...tx }]);
    const receipt = await until(`transaction ${hash}`, 60_000, () => rpc('eth_getTransactionReceipt', [hash]));
    if (Number(receipt.status) !== 1) throw new Error(`transaction ${hash} failed`);
    return { hash, nonce: Number((await rpc('eth_getTransactionByHash', [hash])).nonce) };
  } finally { await rpc('hardhat_stopImpersonatingAccount', [from]); }
}
async function setDeposit(amount) {
  const owner = await hub.owner(); if ((await rpc('eth_getCode', [owner, 'latest'])) !== '0x') throw new Error('the Hub is owned by a contract');
  await as(owner, { to: parameters.target, data: parameters.interface.encodeFunctionData('setContextGraphRegistrationDeposit', [amount]) });
}

// ── The relay ───────────────────────────────────────────────────────────────
const rule = { lose: false, counts: false, finalAt: undefined };
let lost = [], passed = [];
const isCreate = (tx) => same(tx.to, graphs.target) && tx.data.startsWith(graphs.interface.getFunction('createContextGraph').selector);
async function answer(request) {
  const { method, params = [] } = request, reply = (result) => ({ jsonrpc: '2.0', id: request.id, result });
  if (method === 'eth_sendRawTransaction') {
    const tx = ethers.Transaction.from(params[0]);
    if (isCreate(tx)) {
      if (rule.lose) { lost.push({ raw: params[0], hash: tx.hash, nonce: tx.nonce }); return reply(tx.hash); }
      passed.push({ hash: tx.hash, nonce: tx.nonce });
    }
  }
  if (method === 'eth_getTransactionCount' && rule.counts && lost.length && params[1] === 'pending' && same(params[0], node.primary)) {
    const real = Number((await ask(request)).result); return reply(hex(Math.max(real, lost.at(-1).nonce + 1)));
  }
  if (method === 'eth_getBlockByNumber' && params[0] === 'finalized' && rule.finalAt !== undefined) return ask({ ...request, params: [hex(rule.finalAt), ...params.slice(1)] });
  return ask(request);
}
function startRelay() {
  return new Promise((done, fail) => {
    relay = createServer((req, res) => {
      const parts = []; req.on('data', (d) => parts.push(d)); req.on('end', async () => {
        try {
          const asked = JSON.parse(Buffer.concat(parts).toString());
          const text = JSON.stringify(Array.isArray(asked) ? await Promise.all(asked.map(answer)) : await answer(asked));
          res.writeHead(200, { 'content-type': 'application/json' }); res.end(text);
        } catch (e) { res.writeHead(502); res.end(String(e.message)); }
      });
    });
    relay.on('error', fail); relay.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${relay.address().port}`));
  });
}

// ── The node ────────────────────────────────────────────────────────────────
async function call(method, route, body, ms = 60_000) {
  try {
    const res = await fetch(`http://127.0.0.1:${node.port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${node.token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let parsed = {}; try { parsed = JSON.parse(raw); } catch { /* not JSON */ }
    return { status: res.status, json: parsed, raw };
  } catch (e) { return { status: 0, json: {}, raw: String(e.message) }; }
}
const up = () => until('the temporary node', 180_000, async () => {
  const r = await call('GET', '/api/status', undefined, 15_000); return r.status === 200 && r.json.connectedPeers >= 1 && r.json;
}, 1000);
async function setUp() {
  if (!dir || !tree || !['old', 'fixed'].includes(expect) || !only.length || only.some((n) => ![1, 2, 3, 4].includes(n))) throw new Error('usage: node open-registration-live.mjs --devnet <.devnet folder> --tree <tree> [--only 1,2,3,4] [--expect fixed|old]');
  const standing = readdirSync(dir).map((f) => /^node(\d+)$/.exec(f)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b).map((n) => [n, json(join(dir, `node${n}`, 'config.json'))]);
  if (!standing.length) throw new Error(`no devnet in ${dir}`);
  const [, first] = standing[0], like = (standing.find(([n, c]) => n <= 6 && c.nodeRole === 'edge') ?? standing[0])[1];
  chainUrl = like.chain?.rpcUrl ?? ''; if (!local(chainUrl)) throw new Error('local devnet only: the chain is not on 127.0.0.1');
  if (Number(await rpc('eth_chainId')) !== 31337) throw new Error('local devnet only: the chain id is not 31337');
  const { contracts } = json(join(tree, 'packages/evm-module/deployments/localhost_contracts.json'));
  const at = (name) => { const a = contracts[name]?.evmAddress; if (!a) throw new Error(`no address for ${name} in localhost_contracts.json`); return a; };
  if (!same(at('Hub'), like.chain.hubAddress)) throw new Error('localhost_contracts.json is of another network: its Hub is not the one of the nodes');
  ({ ethers } = createRequire(join(tree, 'packages/chain/package.json'))('ethers'));
  provider = new ethers.JsonRpcProvider(chainUrl, 31337, { staticNetwork: true, cacheTimeout: -1, pollingInterval: 300 });
  const contract = (name) => new ethers.Contract(at(name), json(join(tree, `packages/chain/abi/${name}.json`)), provider);
  [token, graphs, storage, parameters, hub] = ['Token', 'ContextGraphs', 'ContextGraphStorage', 'ParametersStorage', 'Hub'].map(contract);
  let n = 7; while (n <= 10 && existsSync(join(dir, `node${n}`))) n++;
  if (n > 10) throw new Error('no free number for a temporary node: node7 to node10 all exist');
  const port = Number(first.apiPort) + n - standing[0][0]; if (await listening(port)) throw new Error(`port ${port} of node${n} is in use`);
  shEnv = {
    DEVNET_DIR: dir, HARDHAT_PORT: new URL(chainUrl).port, API_PORT_BASE: String(first.apiPort - standing[0][0] + 1), LIBP2P_PORT_BASE: String(first.listenPort - standing[0][0] + 1),
    NUM_CORE_NODES: String(standing.filter(([, c]) => c.nodeRole === 'core').length), PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`,
  };
  const rpcUrl = await startRelay(); node = { n, port, home: join(dir, `node${n}`) };
  say(`adding node${n} (Edge, receiptTimeoutMs ${RECEIPT_MS}); expect ${expect}, cases ${only.join(', ')}`);
  // One endpoint, so that the relay is all the node knows of the chain.
  const { rpcUrls: _others, ...chain } = like.chain;
  await devnetSh(['addnode', String(n), 'edge'], { DEVNET_ADDNODE_MARK_NAME: MARK, DEVNET_ADDNODE_MARK_TEXT: run, DEVNET_ADDNODE_CONFIG_OVERRIDES: JSON.stringify({ chain: { ...chain, rpcUrl, receiptTimeoutMs: RECEIPT_MS } }) });
  if (!ours()) throw new Error(`node${n} was not made by this script`);
  const config = json(join(node.home, 'config.json')); if (config.apiPort !== port || config.chain.rpcUrl !== rpcUrl) throw new Error(`node${n} did not take its port or the relay`);
  node.token = readFileSync(join(node.home, 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim(); secrets.add(node.token);
  const status = await up(); if (!String(status.chain?.chainId).endsWith(':31337')) throw new Error(`local devnet only: node${n} is on chain ${status.chain?.chainId}`);
  const { wallets } = (await call('GET', '/api/wallets')).json; if (!wallets?.length) throw new Error(`node${n} names no wallets`);
  [node.primary] = wallets; // it sends every registration
  await rpc('hardhat_setBalance', [node.primary, hex(100n * 10n ** 18n)]);
  const mint = await token.connect(await provider.getSigner(0)).mint(node.primary, 100_000n * 10n ** 18n); await mint.wait(1, 60_000);
  const before = await parameters.contextGraphRegistrationDeposit(); oldDeposit = before; if (before === 0n) await setDeposit(100n * 10n ** 18n);
  node.deposit = await parameters.contextGraphRegistrationDeposit();
  say(`node${n}: version ${status.version}, commit ${status.commit ?? '-'}, wallet ${node.primary}; deposit ${ethers.formatEther(node.deposit)} TRAC (was ${ethers.formatEther(before)})`);
}

// ── What the cases share ────────────────────────────────────────────────────
const nameHash = (id) => ethers.keccak256(ethers.toUtf8Bytes(id)); // the registration commits this
const registrations = (id) => storage.queryFilter(storage.filters.ContextGraphCreated(null, null, nameHash(id)), 0);
const register = (id) => call('POST', '/api/context-graph/register', { id }, 180_000);
const said = (r) => `HTTP ${r.status}${r.json.onChainId ? ` onChainId ${r.json.onChainId}` : ''} ${brief(r.json.error ?? '', 700)}`;
/** A graph whose registration was sent into nothing, and the wallet's TRAC before that. */
async function loseOne(label, settings = { accessPolicy: 0, publishPolicy: 1 }) {
  const id = `open-registration-${label}-${run}`; Object.assign(rule, { lose: false, counts: false, finalAt: undefined }); lost = []; passed = [];
  const made = await call('POST', '/api/context-graph/create', { id, name: id, ...settings }, 90_000);
  if (made.status !== 200 || !made.json.created) throw new Error(`create graph ${label}: ${made.status} ${brief(made.raw)}`);
  const g = { id: made.json.created, label, trac: await token.balanceOf(node.primary) };
  rule.lose = true; const first = await register(g.id); rule.lose = false;
  check(first.status !== 200 && lost.length > 0 && (await registrations(g.id)).length === 0, `${label}: the first registration`, 'no success, its transaction lost, nothing on the chain', `${said(first)}; ${lost.length} version(s) lost with nonce ${[...new Set(lost.map((t) => t.nonce))].join(', ')}`);
  if (!lost.length) throw new Error(`${label}: the node sent no registration`);
  g.nonce = lost[0].nonce; g.lost = [...lost]; return g;
}
/** The chain has this many registrations of the graph, and the wallet paid one deposit for each. */
async function onChain(g, what, wanted) {
  const made = await registrations(g.id), paid = g.trac - await token.balanceOf(node.primary);
  const deposits = (await Promise.all(made.map((e) => graphs.queryFilter(graphs.filters.ContextGraphRegistrationDeposited(e.args.contextGraphId), 0)))).flat().length;
  check(made.length === wanted && deposits === wanted && paid === node.deposit * BigInt(wanted), `${g.label}: ${what}, on the chain`, `${wanted} registration(s), ${wanted} deposit(s)`, `${made.length} registration(s), ${deposits} deposit(s), ${ethers.formatEther(paid)} TRAC paid`, made.map((e) => e.transactionHash).join(', '));
  return made[0] && Number((await rpc('eth_getTransactionByHash', [made[0].transactionHash])).nonce);
}
async function registered(g, what) {
  const r = await register(g.id); return check(r.status === 200 && !!r.json.onChainId, `${g.label}: ${what}`, 'HTTP 200 with a number', said(r));
}
async function staysPending(g, what, reason) {
  const r = await register(g.id), form = fixed ? r.status === 503 && r.json.code === 'CONTEXT_GRAPH_REGISTRATION_PENDING' && r.json.retryable === true : r.status === 500 && r.json.code === undefined;
  check(form && /pending registration outcome/.test(r.json.error ?? '') && (!reason || reason.test(r.json.error)), `${g.label}: ${what}`, `refused as pending, HTTP ${fixed ? '503 with code and retryable' : '500 without a code'}`, `${said(r)} code ${r.json.code} retryable ${r.json.retryable}`);
}
/** Every lost version arrives after all. */
async function late(g) {
  const taken = []; for (const t of g.lost) { const a = await ask({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [t.raw] }); if (!a.error && a.result) taken.push(t.hash); }
  await blocks(3); check(taken.length === 0, `${g.label}: ${g.lost.length} lost version(s) sent after all`, 'each refused by the chain', `${taken.length} taken`, taken.join(', '));
  await onChain(g, 'after that', 1);
}
const restart = async () => { await devnetSh(['stop-node', String(node.n)]); await devnetSh(['start-node', String(node.n)]); await up(); say(`node${node.n} stopped and started again`); };

const cases = {
  async 1() {
    const g = await loseOne('swallowed'); rule.counts = true; await restart();
    if (!fixed) { await staysPending(g, 'registered again (old)'); await onChain(g, 'registered again (old)', 0); return; }
    await registered(g, 'registered again'); const nonce = await onChain(g, 'registered again', 1);
    check(nonce === g.nonce && passed.every((t) => t.nonce === g.nonce), `${g.label}: the nonce, while the endpoint counts the first transaction`, `${g.nonce} only`, `${nonce}; sent ${passed.map((t) => t.nonce).join(', ')}`);
    rule.counts = false; await late(g);
  },
  async 2() {
    const g = await loseOne('nonce-used'), before = await block();
    const other = await as(node.primary, { to: node.primary, value: '0x0' }); check(other.nonce === g.nonce, `${g.label}: another transaction of the wallet`, `takes nonce ${g.nonce}`, other.nonce);
    if (!fixed) { await staysPending(g, 'registered again (old)'); await onChain(g, 'registered again (old)', 0); return; }
    rule.finalAt = before; await staysPending(g, 'registered again before that block is final', /final/);
    await onChain(g, 'before that block is final', 0); check(passed.every((t) => t.nonce === g.nonce), `${g.label}: sent before that block is final`, `nothing with another nonce than ${g.nonce}`, passed.map((t) => t.nonce).join(', ') || 'nothing');
    rule.finalAt = undefined; await registered(g, 'registered again after the final block');
    const nonce = await onChain(g, 'registered again after the final block', 1); check(nonce > g.nonce, `${g.label}: the nonce`, `higher than ${g.nonce}`, nonce); await late(g);
  },
  async 3() {
    const g = await loseOne('late'), sent = await ask({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [g.lost.at(-1).raw] });
    if (sent.error) throw new Error(`the late transaction was refused: ${brief(sent.error.message)}`);
    await until('the late transaction', 60_000, async () => (await registrations(g.id)).length === 1); await onChain(g, 'the late transaction', 1);
    await registered(g, 'registered again'); await onChain(g, 'registered again', 1); check(passed.length === 0, `${g.label}: sent by the node after that`, 'nothing', `${passed.length} transaction(s)`);
  },
  async 4() {
    const [stays, leaves] = [ethers.Wallet.createRandom().address, ethers.Wallet.createRandom().address]; // only the addresses are used
    const g = await loseOne('member-removed', { accessPolicy: 1, publishPolicy: 0, allowedAgents: [stays, leaves] });
    const has = (list, agent) => list.some((a) => same(a, agent)), roster = (list) => `${list.length} participant(s), ${has(list, stays) ? 'with' : 'without'} the one that stays, ${has(list, leaves) ? 'with' : 'without'} the removed one`;
    const first = [...graphs.interface.decodeFunctionData('createContextGraph', ethers.Transaction.from(g.lost[0].raw).data)[0]];
    check(has(first, stays) && has(first, leaves), `${g.label}: the lost transaction`, 'both members', roster(first));
    const change = (action, agentAddress) => call('POST', `/api/context-graph/${encodeURIComponent(g.id)}/${action}`, { agentAddress }, 90_000), PENDING = 'CONTEXT_GRAPH_REGISTRATION_PENDING';
    for (const [action, agent] of [['remove-participant', leaves], ['add-participant', ethers.Wallet.createRandom().address]]) {
      const r = await change(action, agent), { error, ...rest } = r.json;
      if (fixed) check(r.status === 409 && brief(rest) === brief({ code: PENDING }) && /Register the graph again first/.test(error), `${g.label}: ${action} while the registration is open`, `HTTP 409, code ${PENDING}, no other field`, `${r.status} ${brief(r.raw, 400)}`);
      else check(r.status === 400 && !Object.keys(rest).length && /authority is unavailable/.test(error), `${g.label}: ${action} while the registration is open (old)`, 'HTTP 400, authority is unavailable', `${r.status} ${brief(r.raw, 400)}`);
    }
    if (!fixed) { await staysPending(g, 'registered again (old)'); await onChain(g, 'registered again (old)', 0); return; }
    await registered(g, 'registered again'); const nonce = await onChain(g, 'registered again', 1);
    check(nonce === g.nonce && passed.length > 0 && passed.every((t) => t.nonce === g.nonce), `${g.label}: the nonce`, `${g.nonce} only`, `${nonce}; sent ${passed.map((t) => t.nonce).join(', ')}`);
    const [made] = await registrations(g.id), participants = async () => (made ? [...await storage.getParticipantAgents(made.args.contextGraphId)] : []), all = await participants();
    check(all.length === first.length && first.every((agent) => has(all, agent)), `${g.label}: the participants on the chain`, `all ${first.length}`, roster(all));
    const removed = await change('remove-participant', leaves); check(removed.status === 200, `${g.label}: the member is removed now`, 'HTTP 200', `${removed.status} ${brief(removed.raw)}`);
    const now = await participants(); check(now.length === all.length - 1 && has(now, stays) && !has(now, leaves), `${g.label}: the participants on the chain after that`, 'one less, without the removed one', roster(now)); await late(g);
  },
};

async function main() {
  await setUp();
  for (const n of only) {
    say(`── case ${n}`);
    try { await cases[n](); } catch (e) { check(false, `case ${n}`, 'to come to its end', e.message); }
  }
  await end(wrong.length === 0, wrong.length ? `${wrong.length} of ${checks} checks wrong: ${wrong.join('; ')}` : `${checks} checks as expected (${expect}), cases ${only.join(', ')}`);
}
main().catch((e) => end(false, e.message));
