// late-publish-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect old|fixed] [--only 1,2,3,4] [--node 7] [--interval-ms 1000]
// Local devnet only (#4453, #4460, #4478, #4482): the transaction of a publish is mined late, or the node stops while it is open.
//   1  mining paused: the publish answers 504 with the hash, a repeat sends nothing; mined: published by itself, a repeat answers the first hash
//   2  the node is killed (-9) while the transaction is open; mined while it is down; started again: published by itself
//   3  edited and shared again while the transaction is open: 409 PUBLISH_INTENT_STALE, then its steps lead to version 2 of the same asset
//   4  a seller's first offer: kept while its transaction is open, and the renewal after that is an update of the same asset
// 1 to 3 use a temporary Edge (node 7), 4 uses node 2 as the seller (stopped and started twice; its settings are put back).
// Mining is paused for the WHOLE network, up to about a minute at a time: other scripts that need blocks should not run beside this one.
// Usual time 12 to 15 minutes, limit 4 minutes plus 7 per case, then up to 6 minutes to put everything back.
import { spawn, execFileSync } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? undefined : process.argv[i + 1]; };
const T0 = Date.now(), run = T0.toString(36), MARK = `late-publish-live ${run}`;
const expectMode = arg('expect') ?? 'fixed', fixed = expectMode === 'fixed';
const only = (arg('only') ?? '1,2,3,4').split(',').map(Number);
const LIMIT = (4 + 7 * only.length) * 60_000, CLEANUP_LIMIT = 6 * 60_000;

// Timing, from the code (origin in the report):
const RECEIPT_MS = 4_000;      // chain.receiptTimeoutMs of the nodes that publish here; at least MIN_RPC_RECEIPT_TIMEOUT_MS (1 s)
const RENEWALS = 2;            // MAX_STUCK_TRANSACTION_DEADLINE_RENEWALS: the wait is renewed twice, so a 504 needs about 3 x RECEIPT_MS
const SWEEP_DEFAULT = 60_000;  // VM_RECONCILE_SWEEP_INTERVAL_MS (env DKG_VM_RECONCILE_INTERVAL_MS); the running value is read from the node's log
const OPEN_LIMIT = RECEIPT_MS * (RENEWALS + 1) + 45_000; // that wait, and the ACK round before it
const SLACK = 30_000;          // store and chain reads of a timer turn
const TICK_S = 5;              // marketplace.seller.tickSeconds here; the offer job waits tick x 2^(failures-1) of chain time

// ── Output, stop and limits ─────────────────────────────────────────────────
process.stdout.on('error', () => {});
const secrets = new Set(), wrong = [], cleaning = new AsyncLocalStorage();
let over = false, checks = 0;
class Stopped extends Error {}
class CaseEnd extends Error {}
const alive = () => { if (over && !cleaning.getStore()) throw new Stopped('stopped'); };
const say = (text) => { let t = String(text); for (const k of secrets) t = t.split(k).join('<token>'); console.log(`${((Date.now() - T0) / 1000).toFixed(0).padStart(5)} s  ${t}`); };
const cut = (t, n = 260) => { const s = String(t ?? '').replace(/\s+/g, ' '); return s.length > n ? `${s.slice(0, n)}…` : s; };
/** One line per check. `why` (a part of the answer or a log line) is added when it is wrong. */
function check(what, expected, ok, got, why) {
  checks++; if (!ok) wrong.push(what);
  say(`${ok ? 'ok   ' : 'WRONG'}  ${what}: expected ${expected}; got ${got}${!ok && why ? ` | ${cut(why)}` : ''}`);
  return ok;
}
const must = (...a) => { if (!check(...a)) throw new CaseEnd('the rest of this case needs that'); };
const sleep = async (ms) => { alive(); await new Promise((r) => setTimeout(r, ms)); alive(); };
/** Asks until the answer is truthy or `ms` are over; returns the last answer. */
async function until(ms, ask, every = 1_000) { const end = Date.now() + ms; for (;;) { const v = await ask(); if (v || Date.now() > end) return v; await sleep(every); } }

let ending;
function finish(why) {
  ending ??= (async () => {
    over = true;
    const hard = setTimeout(() => { console.log(`RESULT FAIL  ${why ?? ''} and putting the network back took more than ${CLEANUP_LIMIT / 60_000} minutes; mining and nodes need a look`); process.exit(1); }, CLEANUP_LIMIT);
    let left; try { left = await cleaning.run(true, cleanup); } catch (e) { left = [e.message]; }
    clearTimeout(hard);
    const bad = [...(why ? [why] : []), ...(wrong.length ? [`${wrong.length} of ${checks} checks wrong: ${wrong.join('; ')}`] : []), ...left.map((l) => `not put back: ${l}`)];
    say(bad.length ? `RESULT FAIL  ${bad.join(' | ')}` : `RESULT PASS  ${checks} checks as expected (${expectMode}), case ${only.join(', ')}`);
    process.exit(bad.length ? 1 : 0);
  })();
  return ending;
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGALRM']) process.on(s, () => { say(ending ? `${s}: already putting the network back` : `${s}: putting the network back`); void finish(`stopped by ${s}`); });
process.on('uncaughtException', (e) => { if (!(e instanceof Stopped)) void finish(`stopped: ${e?.message ?? e}`); });
process.on('unhandledRejection', (e) => { if (!(e instanceof Stopped)) void finish(`stopped: ${e?.message ?? e}`); });
const refuse = (why) => { say(`RESULT FAIL  ${why}`); process.exit(1); };

// ── The network, read from its own files ────────────────────────────────────
if (!arg('devnet') || !arg('tree') || !['old', 'fixed'].includes(expectMode) || !only.length || only.some((n) => ![1, 2, 3, 4].includes(n))) {
  refuse('usage: node late-publish-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect old|fixed] [--only 1,2,3,4]');
}
const dir = resolve(arg('devnet')), tree = resolve(arg('tree')), script = join(tree, 'scripts/devnet.sh');
const home = (n) => join(dir, `node${n}`), configFile = (n) => join(home(n), 'config.json'), logFile = (n) => join(home(n), 'daemon.log');
const readConfig = (n) => JSON.parse(readFileSync(configFile(n), 'utf8'));
const { ethers } = createRequire(join(tree, 'packages/chain/package.json'))('ethers');
const abi = (name) => new ethers.Interface(JSON.parse(readFileSync(join(tree, 'packages/evm-module/abi', `${name}.json`), 'utf8')));
const nodes = {};
function learn(n) {
  const config = readConfig(n);
  const token = readFileSync(join(home(n), 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim();
  secrets.add(token);
  // Only this machine: every address of the chain, the store and the peers.
  const urls = JSON.stringify([config.chain, config.store]).match(/\b(?:https?|wss?):\/\/[^"\s]+/g) ?? [];
  const ips = JSON.stringify([config.relay, config.bootstrapPeers]).match(/\/(?:ip4|ip6|dns4?|dns6|dnsaddr)\/[^/"]+/g) ?? [];
  for (const u of urls) if (new URL(u).hostname !== '127.0.0.1') throw new Error(`local devnet only: node${n} names ${new URL(u).hostname}`);
  for (const a of ips) if (a !== '/ip4/127.0.0.1') throw new Error(`local devnet only: node${n} names ${a}`);
  if (!config.chain?.rpcUrl || !config.chain?.hubAddress) throw new Error(`node${n} names no chain in its config.json`);
  nodes[n] = { token, port: config.apiPort, listenPort: config.listenPort, role: config.nodeRole, config };
}
const standing = existsSync(dir) ? readdirSync(dir).map((f) => /^node(\d+)$/.exec(f)?.[1]).filter(Boolean).map(Number).filter((n) => n <= 6 && existsSync(configFile(n))).sort((a, b) => a - b) : [];
if (standing.length < 4 || !standing.includes(1) || !standing.includes(2)) refuse(`no running devnet with at least four nodes in ${dir}`);
try { standing.forEach(learn); } catch (e) { refuse(e.message); }
const rpcUrl = nodes[1].config.chain.rpcUrl, OWNER = 1, SELLER = 2;

// ── Calls ───────────────────────────────────────────────────────────────────
async function call(n, method, route, body, ms = 60_000) {
  alive();
  try {
    const res = await fetch(`http://127.0.0.1:${nodes[n].port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${nodes[n].token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw) ?? {}; } catch { /* not JSON: raw says it */ }
    return { status: res.status, json, raw };
  } catch (e) { return { status: 0, json: {}, raw: String(e.cause?.code ?? e.message) }; }
}
const good = (r) => r.status >= 200 && r.status < 300 && r.status !== 207;
const failed = (what, r) => new CaseEnd(`${what}: HTTP ${r.status} ${cut(r.raw)}`);
/** Calls again while the node answers "503, retryable". */
async function steady(n, method, route, body, ms) {
  let r; for (let i = 0; i < 8; i++) { r = await call(n, method, route, body, ms); if (!(r.status === 503 && r.json.retryable)) break; await sleep(2_000); }
  return r;
}
let rpcId = 0;
async function rpc(method, params = []) {
  alive();
  const res = await fetch(rpcUrl, { method: 'POST', signal: AbortSignal.timeout(15_000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
  const json = await res.json(); if (json.error) throw new Error(`${method}: ${cut(json.error.message)}`);
  return json.result;
}
const blockNumber = async () => Number(await rpc('eth_blockNumber'));
const hex = (n) => `0x${BigInt(n).toString(16)}`, bare = (h) => String(h ?? '').toLowerCase().replace(/^0x/, ''), brief = (h) => (h ? `${String(h).slice(0, 12)}…` : 'none');
const HASH = /^0x[0-9a-f]{64}$/i;

const running = new Set();
/** devnet.sh in its own process group, so that Ctrl-C reaches this script only. */
async function devnet(args, env = {}, ms = 240_000) {
  alive();
  const child = spawn('bash', [script, ...args.map(String)], { cwd: tree, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, DEVNET_DIR: dir, HARDHAT_PORT: new URL(rpcUrl).port,
    API_PORT_BASE: String(nodes[1].port), LIBP2P_PORT_BASE: String(nodes[1].listenPort), ...env } });
  let out = ''; for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out = (out + d).slice(-4_000); });
  const done = new Promise((r) => { child.on('exit', (code) => r(code ?? 1)); child.on('error', (e) => { out += e.message; r(1); }); });
  const job = { child, done }; running.add(job);
  const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } }, ms);
  const code = await done; clearTimeout(timer); running.delete(job); alive();
  if (code !== 0) throw new Error(`devnet.sh ${args.join(' ')} ended with ${code}: ${cut(out.slice(-600), 600)}`);
}

// ── Mining: paused for the whole network, and on again in every way out ─────
const mining = { automine: true, interval: 1_000, paused: false, guard: undefined };
/** The interval is not readable, so it is measured: the usual gap between blocks (HARDHAT_BLOCK_INTERVAL_MS in devnet.sh, 1000 by default). */
async function measureInterval() {
  mining.automine = await rpc('hardhat_getAutomine');
  if (arg('interval-ms')) { mining.interval = Number(arg('interval-ms')); return 'given'; }
  const at = []; let last = await blockNumber(); const end = Date.now() + 25_000;
  while (at.length < 8 && Date.now() < end) { const now = await blockNumber(); if (now !== last) { at.push(Date.now()); last = now; } await sleep(20); }
  if (at.length < 3) { if (!mining.automine) refuse('mining is off already: somebody else paused it'); mining.interval = 0; return 'no blocks by themselves'; }
  const gaps = at.slice(1).map((t, i) => t - at[i]).sort((a, b) => a - b);
  const gap = gaps[gaps.length >> 1];
  mining.interval = Math.abs(gap - 1_000) <= 250 ? 1_000 : Math.max(100, Math.round(gap / 100) * 100); return 'measured';
}
/** A small process of its own turns mining on again if this script is killed with -9. */
function startGuard() {
  const code = `const [url,auto,ms]=process.argv.slice(1);let s='';process.stdin.on('data',d=>s+=d);for(const g of ['SIGINT','SIGTERM','SIGHUP'])process.on(g,()=>{});
process.stdin.on('end',async()=>{if(s.includes('ok'))return;for(const [m,p] of [['evm_setAutomine',[auto==='true']],['evm_setIntervalMining',[Number(ms)]],['evm_mine',[]]])await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:m,params:p})}).catch(()=>{});});`;
  mining.guard = spawn(process.execPath, ['-e', code, rpcUrl, String(mining.automine), String(mining.interval)], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  mining.guard.stdin.on('error', () => {}); mining.guard.unref();
}
async function pause() {
  mining.paused = true;
  await rpc('evm_setIntervalMining', [0]); await rpc('evm_setAutomine', [false]);
  await sleep(300); const a = await blockNumber(); await sleep(Math.min(mining.interval * 2, 3_000) + 200); const b = await blockNumber();
  if (a !== b) throw new CaseEnd('blocks are still made after the pause: something else mines on this chain');
  say('mining paused');
}
async function resume() {
  await rpc('evm_setAutomine', [mining.automine]); await rpc('evm_setIntervalMining', [mining.interval]); await rpc('evm_mine');
  if (mining.paused) say(`mining on again (interval ${mining.interval} ms)`);
  mining.paused = false;
}

// ── Contracts, transactions and events ──────────────────────────────────────
const hub = abi('Hub'), lifecycle = abi('KnowledgeAssetsLifecycle'), storage = abi('DKGKnowledgeAssets'), erc20 = new ethers.Interface(['function approve(address,uint256)', 'function allowance(address,address) view returns (uint256)']);
const at = {}, wallets = {};
const read = async (to, face, name, args) => face.decodeFunctionResult(name, await rpc('eth_call', [{ to, data: face.encodeFunctionData(name, args) }, 'latest']))[0];
async function findContracts() {
  const h = nodes[1].config.chain.hubAddress;
  at.lifecycle = await read(h, hub, 'getContractAddress', ['KnowledgeAssetsLifecycle']);
  at.token = await read(h, hub, 'getContractAddress', ['Token']);
  at.storage = await read(h, hub, 'getAssetStorageAddress', ['DKGKnowledgeAssets']);
}
const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
async function learnWallets(n) {
  const r = await call(n, 'GET', '/api/wallets'); if (!r.json.wallets?.length) throw failed(`node${n} wallets`, r);
  wallets[n] = r.json.wallets;
}
/**
 * The TRAC approval of a node's wallets, set through Hardhat's impersonation: no key is read. Without it the node sends
 * `approve` before a publish, and with mining paused that would wait instead of the publish.
 */
async function approve(entries) {
  for (const [from, amount] of entries) {
    await rpc('hardhat_impersonateAccount', [from]);
    try {
      const hash = await rpc('eth_sendTransaction', [{ from, to: at.token, data: erc20.encodeFunctionData('approve', [at.lifecycle, amount]) }]);
      const receipt = await until(20_000, () => rpc('eth_getTransactionReceipt', [hash]), 300);
      if (Number(receipt?.status) !== 1) throw new Error(`the approval of ${from} was not mined`);
    } finally { await rpc('hardhat_stopImpersonatingAccount', [from]); }
  }
}
const allowances = (list) => Promise.all(list.map(async (w) => [w, await read(at.token, erc20, 'allowance', [w, at.lifecycle])]));
const kaIdOf = (ual) => { const m = /\/(0x[0-9a-f]{40})\/(\d+)$/i.exec(ual ?? ''); if (!m) throw new CaseEnd(`no asset id in "${ual}"`); return (BigInt(m[1]) << 96n) | BigInt(m[2]); };
/** A node's transaction to the lifecycle contract: which asset, and whether it is a first publish or an update. */
function decode(n, tx) {
  if (!same(tx.to, at.lifecycle) || !wallets[n].some((w) => same(w, tx.from))) return undefined;
  let d; try { d = lifecycle.parseTransaction({ data: tx.input ?? tx.data }); } catch { return undefined; }
  if (d?.name !== 'publish' && d?.name !== 'update') return undefined;
  return { hash: tx.hash, kind: d.name, kaId: BigInt(d.args[0][d.name === 'publish' ? 'reservedKaId' : 'id']) };
}
const waiting = async (n) => (await rpc('eth_pendingTransactions')).map((tx) => decode(n, tx)).filter(Boolean);
const waitingFor = async (n, kaId) => (await waiting(n)).filter((t) => t.kaId === kaId);
const list = (txs) => (txs.length ? txs.map((t) => `${t.kind} ${brief(t.hash)}`).join(', ') : 'none');
/** All waiting transactions of the node's wallets: a repeat must leave this as it is. On the seller, a Core, without its random-sampling proofs. */
const sentState = async (n) => (await rpc('eth_pendingTransactions')).filter((tx) => wallets[n].some((w) => same(w, tx.from)) && (n === temp || same(tx.to, at.lifecycle) || same(tx.to, at.token))).map((tx) => tx.hash).sort().join(',');

/** What the chain has of one asset since `from`: mint and update events, and every transaction for it. */
async function onChain(n, kaId, from) {
  const topics = [[storage.getEvent('KnowledgeAssetCreated').topicHash, storage.getEvent('KnowledgeAssetUpdated').topicHash], ethers.zeroPadValue(ethers.toBeHex(kaId), 32)];
  const to = await blockNumber(), events = (await rpc('eth_getLogs', [{ address: at.storage, fromBlock: hex(from), toBlock: hex(to), topics }])).map((l) => storage.parseLog(l));
  const txs = []; const heights = Array.from({ length: to - from + 1 }, (_, i) => from + i);
  while (heights.length) for (const b of await Promise.all(heights.splice(0, 25).map((h) => rpc('eth_getBlockByNumber', [hex(h), true])))) for (const tx of b.transactions) { const t = decode(n, tx); if (t?.kaId === kaId) txs.push(t); }
  for (const t of txs) t.ok = Number((await rpc('eth_getTransactionReceipt', [t.hash])).status) === 1;
  const created = events.filter((e) => e.name === 'KnowledgeAssetCreated'), updated = events.filter((e) => e.name === 'KnowledgeAssetUpdated');
  return { mints: created.length, updates: updated.length, sent: txs.length, reverted: txs.filter((t) => !t.ok).length, root: bare(events.at(-1)?.args.merkleRoot), first: bare(created[0]?.args.merkleRoot) };
}
const counts = (c) => `${c.mints} mint, ${c.updates} update, ${c.sent} transactions, ${c.reverted} reverted`;
async function checkCounts(what, n, kaId, from, updates, root) {
  const c = await onChain(n, kaId, from);
  if (!fixed) return say(`seen   ${what} on the chain: ${counts(c)}`);
  check(`${what}, on the chain`, `1 mint, ${updates} update, ${1 + updates} transactions, 0 reverted${root ? ', the newest root' : ''}`,
    c.mints === 1 && c.updates === updates && c.sent === 1 + updates && c.reverted === 0 && (!root || c.root === bare(root)), counts(c), root && c.root !== bare(root) ? `root ${brief(c.root)}, wanted ${brief(bare(root))}` : '');
}
/** Was the transaction mined, and did it succeed? */
const minedOk = async (hash) => Number((await until(30_000, () => rpc('eth_getTransactionReceipt', [hash]), 300))?.status) === 1;

// ── Assets on a node ────────────────────────────────────────────────────────
const NAME = 'http://schema.org/name', route = (name, verb) => `/api/knowledge-assets/${encodeURIComponent(name)}/${verb}`;
let cg;
/** Creates or writes the asset anew with one value, finalizes and shares it. */
async function stage(n, asset, value) {
  const create = () => steady(n, 'POST', '/api/knowledge-assets', { contextGraphId: cg, name: asset.name, quads: [{ subject: asset.subject, predicate: NAME, object: `"${value}"` }], alsoShareSwm: true }, 90_000);
  // A node knows the on-chain id of a graph it subscribed to before it holds the graph's own description, and takes no write until then.
  const began = Date.now(); let r = await create(), early = 0;
  while (r.status === 400 && r.json.code === 'CONTEXT_GRAPH_NOT_FOUND' && Date.now() - began < 120_000) { early++; await sleep(2_000); r = await create(); }
  if (early) say(`node${n}: writes refused with CONTEXT_GRAPH_NOT_FOUND for ${((Date.now() - began) / 1000).toFixed(0)} s after it subscribed (${early} times)`);
  const { merkleRoot, kaUal } = r.json;
  for (let i = 0; i < 15 && (r.status === 207 || (r.status === 503 && r.json.retryable)); i++) { await sleep(2_000); r = await call(n, 'POST', route(asset.name, 'swm/share'), { contextGraphId: cg }, 90_000); }
  if (!good(r) || !merkleRoot) throw failed(`share ${asset.name}`, r);
  if (kaUal) asset.kaId = kaIdOf(kaUal);
  return bare(merkleRoot);
}
async function newAsset(n, label) {
  const asset = { name: `late-${label}-${run}`, subject: `urn:late-publish:${run}:${label}` };
  asset.root = await stage(n, asset, `First ${label}`);
  if (!asset.kaId) asset.kaId = kaIdOf((await look(n, asset.name)).reservedUal);
  return asset;
}
const post = async (n, asset, verb, body = {}) => { const r = await steady(n, 'POST', route(asset.name, verb), { contextGraphId: cg, ...body }, 90_000); if (!good(r)) throw failed(`${verb} ${asset.name}`, r); return r.json; };
const look = async (n, name) => { const r = await steady(n, 'GET', `${route(name, 'swm')}?contextGraphId=${encodeURIComponent(cg)}`, undefined, 20_000); return r.status === 200 ? r.json : { state: `HTTP ${r.status}`, raw: r.raw }; };
const publish = (n, asset) => call(n, 'POST', route(asset.name, 'vm/publish'), { contextGraphId: cg }, OPEN_LIMIT + 30_000);
const answer = (r) => `HTTP ${r.status}${r.json.code ? ` ${r.json.code}` : ''}${r.json.status ? ` ${r.json.status}` : ''}${r.json.txHash ? ` txHash ${brief(r.json.txHash)}` : ''}`;
const inLog = (n, re, from = 0) => { try { const t = readFileSync(logFile(n)); return t.subarray(from <= t.length ? from : 0).toString('utf8').split('\n').filter((l) => re.test(l)); } catch { return []; } };
const whyNot = (n) => inLog(n, /Unconfirmed publish|Publish transaction 0x|is not kept|VM reconcile sweep failed/).slice(-1)[0];

/** With mining paused: the first publish ends in 504 with the hash of the one transaction that waits for a block. */
async function publishOpen(n, asset) {
  let r; for (let i = 0; i < 3; i++) { r = await publish(n, asset); if (r.status === 504 || (await waitingFor(n, asset.kaId)).length) break; await sleep(3_000); }
  const open = await waitingFor(n, asset.kaId); asset.hash = r.json.txHash;
  must(`${asset.name}, mining paused`, '504 TIMEOUT with the hash in "txHash", which is the one waiting transaction', r.status === 504 && r.json.code === 'TIMEOUT' && HASH.test(r.json.txHash) && open.length === 1 && same(open[0].hash, r.json.txHash), `${answer(r)}, waiting: ${list(open)}`, r.raw);
}
async function repeatOpen(n, asset, what = 'repeated while it is open') {
  const before = await sentState(n), r = await publish(n, asset), after = await sentState(n);
  if (!fixed) return say(`seen   ${asset.name}, ${what}: ${answer(r)}, waiting now: ${list(await waitingFor(n, asset.kaId))}`);
  check(`${asset.name}, ${what}`, '504 with the same hash, "No second transaction was sent", nothing sent', r.status === 504 && r.json.code === 'TIMEOUT' && same(r.json.txHash, asset.hash) && /No second transaction was sent/.test(r.json.error ?? '') && before === after,
    `${answer(r)}, ${before === after ? 'nothing sent' : `waiting now: ${list(await waitingFor(n, asset.kaId))}`}`, r.raw);
}
const isPublished = (s, asset) => s.state === 'published' && bare(s.vmCurrentAssertion) === asset.root;
const shown = (s) => `state ${s.state}, published root ${s.vmCurrentAssertion ? brief(s.vmCurrentAssertion) : 'none'}`;
/** The timer's turn: startup delay and sweep as the node logged them when it started. */
function timer(n) {
  const m = /reconciliation armed \(startupDelay (\d+)ms, sweep (\d+)ms/.exec(inLog(n, /reconciliation armed \(startupDelay/).at(-1) ?? '');
  return m ? { delay: Number(m[1]), sweep: Number(m[2]) } : { delay: SWEEP_DEFAULT, sweep: SWEEP_DEFAULT };
}
async function publishedByItself(n, asset, since, limit, when) {
  const s = await until(Math.max(0, since + limit - Date.now()), async () => { const x = await look(n, asset.name); return isPublished(x, asset) ? x : undefined; });
  const last = s ?? await look(n, asset.name), took = `${((Date.now() - since) / 1000).toFixed(0)} s`;
  if (fixed) return check(`${asset.name}, no further call`, `published with its root within ${(limit / 1000).toFixed(0)} s ${when}`, !!s, `${shown(last)} after ${took}`, whyNot(n));
  return check(`${asset.name}, no further call`, `(old) still not published ${(limit / 1000).toFixed(0)} s ${when}`, !s, `${shown(last)} after ${took}`);
}
/** After the node recorded it: nothing is left to publish, so nothing may be sent. Both answers below are the code's. */
async function repeatDone(n, asset) {
  const from = await blockNumber(), r = await publish(n, asset), c = await onChain(n, asset.kaId, from), open = await waitingFor(n, asset.kaId);
  if (!fixed) return say(`seen   ${asset.name}, published again: ${answer(r)}, ${c.sent} sent | ${cut(r.json.error)}`);
  check(`${asset.name}, published again once it is recorded`, '409 PUBLISH_NOT_FULL_SHARE (or confirmed with the first hash), nothing sent',
    ((r.status === 409 && r.json.code === 'PUBLISH_NOT_FULL_SHARE') || (r.status === 200 && r.json.status === 'confirmed' && same(r.json.txHash, asset.hash))) && c.sent + open.length === 0, `${answer(r)}, ${c.sent + open.length} sent`, r.raw);
}

// ── The temporary node ──────────────────────────────────────────────────────
let temp, tempTried = false;
const portFree = (port) => new Promise((r) => { const s = connect({ host: '127.0.0.1', port }, () => { s.destroy(); r(false); }); s.on('error', () => r(true)); });
/** devnet.sh writes the mark right after it made the folder, before anything else happens there. */
const ours = (n) => { try { return readFileSync(join(home(n), '.late-publish-mark'), 'utf8').includes(MARK); } catch { return false; } };
async function subscribe(n) {
  const r = await until(90_000, async () => { const x = await call(n, 'POST', '/api/context-graph/subscribe', { contextGraphId: cg }); return good(x) || x.status === 409 ? x : undefined; }, 3_000);
  if (!r) throw new Error(`node${n} could not subscribe to the graph`);
  if (!await until(120_000, async () => ((await call(n, 'GET', '/api/context-graph/list', undefined, 20_000)).json.contextGraphs ?? []).some((g) => g.id === cg && g.onChainId), 2_000)) throw new Error(`node${n} never saw the graph's on-chain id`);
}
async function addTemp() {
  const wanted = arg('node') ? [Number(arg('node'))] : [7, 8, 9, 10], oxBase = (nodes[1].config.store?.options?.port ?? 7901) - 1;
  for (const n of wanted) {
    if (existsSync(home(n))) continue;
    const ports = [nodes[1].port + n - 1, nodes[1].listenPort + n - 1, oxBase + n];
    if ((await Promise.all(ports.map(portFree))).includes(false)) continue;
    temp = n; break;
  }
  if (!temp) throw new Error(`no free temporary node among ${wanted.join(', ')} (folder or port is taken)`);
  // The managed Oxigraph server is what a new node uses; without a store here the node would keep its data in one file dump.
  const overrides = { chain: { ...nodes[1].config.chain, receiptTimeoutMs: RECEIPT_MS }, store: { backend: 'oxigraph-server', options: { port: oxBase + temp } } };
  tempTried = true;
  await devnet(['addnode', temp, 'edge'], { DEVNET_ADDNODE_CONFIG_OVERRIDES: JSON.stringify(overrides), DEVNET_ADDNODE_MARK_NAME: '.late-publish-mark', DEVNET_ADDNODE_MARK_TEXT: MARK });
  learn(temp);
  if ((await call(temp, 'GET', '/api/status')).status !== 200) throw new Error(`node${temp} does not answer (see ${home(temp)}/console.log)`);
  await learnWallets(temp); await subscribe(temp);
  await approve(wallets[temp].map((w) => [w, ethers.MaxUint256]));
  // One ordinary publish first: with mining on everything has to work.
  const asset = await newAsset(temp, 'warm'); let r;
  for (let i = 0; i < 6; i++) { r = await publish(temp, asset); if (r.status === 200) break; await sleep(5_000); }
  if (r.status !== 200 || r.json.status !== 'confirmed') throw new Error(`an ordinary publish on node${temp} does not work: ${answer(r)} ${cut(r.json.error ?? r.raw)}`);
  const t = timer(temp);
  say(`node${temp} (Edge, receiptTimeoutMs ${RECEIPT_MS}) publishes; its timer: first turn after ${(t.delay / 1000).toFixed(0)} s, then every ${(t.sweep / 1000).toFixed(0)} s`);
}

// ── 1: mined late ───────────────────────────────────────────────────────────
async function case1() {
  const n = temp, from = await blockNumber(), [a, b] = [await newAsset(n, 'a'), await newAsset(n, 'b')];
  await pause();
  await Promise.all([publishOpen(n, a), publishOpen(n, b)]);
  await repeatOpen(n, a); await repeatOpen(n, b);
  await resume(); const since = Date.now();
  const mined = await Promise.all([a, b].map((x) => minedOk(x.hash)));
  must('case 1, the two waiting transactions', 'both mined and successful', mined.every(Boolean), [a, b].map((x, i) => `${brief(x.hash)} ${mined[i] ? 'successful' : 'not'}`).join(', '));
  // The answer with the first hash exists only until the timer's own turn; a turn in between means trying with another asset.
  for (let asset = a, i = 0; ; i++) {
    const r = await publish(n, asset);
    if (!fixed) { say(`seen   ${asset.name}, repeated once mined: ${answer(r)} | ${cut(r.json.error)}`); break; }
    if (r.status === 409 && r.json.code === 'PUBLISH_NOT_FULL_SHARE' && isPublished(await look(n, asset.name), asset) && i < 3) {
      say(`${asset.name}: the timer had recorded it already, so the repeat has nothing left to publish; once more with a new asset`);
      asset = await newAsset(n, `a${i + 2}`); await pause(); await publishOpen(n, asset); await resume(); await minedOk(asset.hash); continue;
    }
    check(`${asset.name}, repeated once mined`, '200 confirmed with the first hash', r.status === 200 && r.json.status === 'confirmed' && same(r.json.txHash, asset.hash), answer(r), r.raw);
    const s = await until(10_000, async () => { const x = await look(n, asset.name); return isPublished(x, asset) ? x : undefined; });
    check(`${asset.name} on the node`, 'published with its root', !!s, shown(s ?? await look(n, asset.name)));
    await checkCounts(asset.name, n, asset.kaId, from, 0, asset.root); break;
  }
  await publishedByItself(n, b, since, 2 * timer(n).sweep + SLACK, 'after mining went on (two turns of the timer)');
  await repeatDone(n, b); await checkCounts(b.name, n, b.kaId, from, 0, b.root);
}

// ── 2: the node stops while the transaction is open ─────────────────────────
const pidsOf = (n) => ['devnet.pid', 'daemon.pid'].map((f) => { try { return Number(readFileSync(join(home(n), f), 'utf8').trim()); } catch { return 0; } }).filter((p) => p > 1);
const isUp = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** kill -9 of the temporary node's own two processes, the supervisor first so that it starts no new worker. */
async function kill9(n) {
  if (!ours(n)) throw new Error(`node${n} is not this script's node`);
  const pids = [...new Set(pidsOf(n))].filter(isUp);
  for (const p of pids) if (!/node/.test(execFileSync('ps', ['-o', 'command=', '-p', String(p)], { encoding: 'utf8' }))) throw new Error(`process ${p} is not a node`);
  for (const p of pids) try { process.kill(p, 'SIGKILL'); } catch { /* gone */ }
  if (!pids.length || !await until(15_000, async () => !pids.some(isUp) && (await call(n, 'GET', '/api/status', undefined, 2_000)).status === 0, 300)) throw new Error(`node${n} still answers after kill -9`);
  say(`node${n} killed with -9 (${pids.length} processes)`);
}
async function case2() {
  const n = temp, from = await blockNumber(), [c, d] = [await newAsset(n, 'c'), await newAsset(n, 'd')];
  await pause();
  await publishOpen(n, c);
  const cutOff = publish(n, d).catch(() => undefined); // still waiting in its request when the node is killed
  must(`${d.name}, sent`, 'its transaction waits for a block', (await until(OPEN_LIMIT, async () => (await waitingFor(n, d.kaId)).length, 200)) === 1, list(await waitingFor(n, d.kaId)));
  await kill9(n); await cutOff;
  // A speed-up may have replaced the first hash; the one that waits now is the one that is mined.
  for (const x of [c, d]) x.hash = (await waitingFor(n, x.kaId))[0]?.hash;
  await resume();
  must('case 2, mined while the node is down', 'both transactions successful, the node does not answer', (await Promise.all([c, d].map((x) => x.hash && minedOk(x.hash)))).every(Boolean) && (await call(n, 'GET', '/api/status', undefined, 2_000)).status === 0, `${brief(c.hash)} and ${brief(d.hash)}`);
  await devnet(['start-node', n]); const since = Date.now();
  if (!await until(60_000, async () => (await call(n, 'GET', '/api/status', undefined, 5_000)).status === 200)) throw new Error(`node${n} did not start again`);
  const t = timer(n); say(`node${n} started again; first turn of its timer after ${(t.delay / 1000).toFixed(0)} s`);
  await Promise.all([c, d].map((x) => publishedByItself(n, x, since, t.delay + 2 * t.sweep + SLACK, 'after the start (startup delay and two turns)')));
  await repeatDone(n, d);
  await checkCounts(c.name, n, c.kaId, from, 0, c.root); await checkCounts(d.name, n, d.kaId, from, 0, d.root);
}

// ── 3: edited and shared again while the transaction is open ────────────────
const values = async (n, asset) => ((await steady(n, 'POST', '/api/query', { contextGraphId: cg, sparql: `SELECT ?o WHERE { <${asset.subject}> <${NAME}> ?o }` }, 20_000)).json.result?.bindings ?? []).map((b) => String(b.o).replace(/^"(.*)"(\^\^<[^>]*>|@[\w-]+)?$/s, '$1'));
async function restage(n, asset, layer, value) { await post(n, asset, 'wm/pull-from', { layer, onConflict: 'replace' }); await post(n, asset, 'wm/discard'); return stage(n, asset, value); }
async function case3() {
  const n = temp, from = await blockNumber(), e = await newAsset(n, 'e'), kaId = e.kaId, EDIT = 'Edited e';
  await pause(); await publishOpen(n, e);
  await post(n, e, 'wm/pull-from', { layer: 'swm', onConflict: 'replace' }); await post(n, e, 'wm/discard');
  const early = await call(n, 'POST', '/api/knowledge-assets', { contextGraphId: cg, name: e.name, quads: [{ subject: e.subject, predicate: NAME, object: `"${EDIT}"` }], alsoShareSwm: true }, 90_000);
  // Since 10.2.7 new content waits for the open transaction: this call is told to try again, and nothing is written.
  if (early.status === 503 && early.json.code === 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS') {
    check(`${e.name}, new content while its transaction is open`, '503 KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS, "Nothing was changed"', early.json.retryable === true && /Nothing was changed/.test(early.json.error ?? ''), answer(early), early.raw);
    await resume(); must(`${e.name}, the first transaction`, 'mined and successful', await minedOk(e.hash), brief(e.hash));
    return publishEdited(n, e, kaId, from, EDIT, await stage(n, e, EDIT));
  }
  let edited = await stage(n, e, EDIT); say(`${e.name} edited and shared again while its transaction is open`);
  if (fixed) await repeatOpen(n, e, 'the edited content published while the first is open');
  await resume(); must(`${e.name}, the first transaction`, 'mined and successful', await minedOk(e.hash), brief(e.hash));
  let r = await publish(n, e);
  if (!fixed) {
    const c = await onChain(n, kaId, from);
    check(`${e.name}, the edited content published once mined`, '(old) not published: neither version 2 nor PUBLISH_INTENT_STALE', r.status !== 200 && r.json.code !== 'PUBLISH_INTENT_STALE' && c.updates === 0, `${answer(r)}, ${counts(c)}`, r.raw);
    return;
  }
  check(`${e.name}, the edited content published once mined`, '409 PUBLISH_INTENT_STALE that names wm/pull-from', r.status === 409 && r.json.code === 'PUBLISH_INTENT_STALE' && /wm\/pull-from/.test(r.json.error ?? ''), answer(r), r.raw);
  const recorded = async () => { const s = await look(n, e.name); return bare(s.vmCurrentAssertion) === e.root ? s : undefined; };
  if (await until(timer(n).sweep + SLACK / 2, recorded)) {
    say('the node still had the first content and recorded it; now its steps: pull-from swm, finalize, share, publish');
    await post(n, e, 'wm/pull-from', { layer: 'swm', onConflict: 'replace' });
    const seal = await post(n, e, 'wm/finalize'); await post(n, e, 'swm/share');
    check(`${e.name}, finalized again`, 'version 2', String(seal.assertionVersion) === '2', `version ${seal.assertionVersion}`); edited = bare(seal.merkleRoot);
  } else {
    say(`the node no longer has the first content (${cut(r.json.error, 120)}); now its steps: write the original again, publish, then the edits`);
    await restage(n, e, 'swm', 'First e'); r = await publish(n, e);
    check(`${e.name}, the original content written again and published`, '200 confirmed with the first hash', r.status === 200 && r.json.status === 'confirmed' && same(r.json.txHash, e.hash), answer(r), r.raw);
    edited = await restage(n, e, 'vm', EDIT);
  }
  return publishEdited(n, e, kaId, from, EDIT, edited);
}
/** The end of case 3: the edited content goes out as a new version of the same asset. */
async function publishEdited(n, e, kaId, from, EDIT, edited) {
  const r = await publish(n, e);
  check(`${e.name}, the edits published`, '200 confirmed as the same asset with a new hash', r.status === 200 && r.json.status === 'confirmed' && String(r.json.kaId) === String(kaId) && HASH.test(r.json.txHash) && !same(r.json.txHash, e.hash), `${answer(r)}${String(r.json.kaId) === String(kaId) ? '' : `, asset ${r.json.kaId}`}`, r.raw);
  const got = await until(20_000, async () => { const v = await values(n, e); return v.length === 1 && v[0] === EDIT ? v : undefined; }) ?? await values(n, e);
  check(`${e.name}, read on the node`, `"${EDIT}" only`, got.length === 1 && got[0] === EDIT, `[${got.join(', ')}]`);
  await checkCounts(e.name, n, kaId, from, 1, edited);
}

// ── 4: a seller's first offer ───────────────────────────────────────────────
let seller;
const market = (method, r, body) => steady(SELLER, method, `/api/marketplace${r}`, body, 30_000);
async function startSeller() {
  const n = SELLER, model = `urn:late-publish:${run}:model`, id = ethers.id(model).toLowerCase(), folder = join(home(n), 'marketplace');
  if (nodes[n].role !== 'core') throw new Error('node 2 is no Core, so it cannot sell');
  await learnWallets(n);
  const backend = createServer((_q, s) => { s.writeHead(200, { 'content-type': 'application/json' }); s.end(JSON.stringify({ object: 'list', data: [{ id: 'late' }] })); });
  await new Promise((r) => backend.listen(0, '127.0.0.1', r)); backend.unref();
  const s = { backend, config: readFileSync(configFile(n), 'utf8'), had: existsSync(folder), folder, backup: mkdtempSync(join(tmpdir(), 'late-publish-')), allowances: [] };
  if (s.had) cpSync(folder, join(s.backup, 'marketplace'), { recursive: true });
  seller = s; say(`node${n} becomes a seller; its settings are put back at the end`);
  await devnet(['stop-node', n]);
  // As it was stopped, not before: nothing the node wrote until then is lost when the folder is put back.
  if (existsSync(folder)) { rmSync(join(s.backup, 'marketplace'), { recursive: true, force: true }); cpSync(folder, join(s.backup, 'marketplace'), { recursive: true }); s.had = true; }
  s.allowances = await allowances(wallets[n]);
  await approve(wallets[n].map((w) => [w, ethers.MaxUint256]));
  const config = JSON.parse(s.config); config.chain.receiptTimeoutMs = RECEIPT_MS;
  config.marketplace = { contextGraphId: cg, seller: { enabled: true, tickSeconds: TICK_S, services: [{ model, pricePerUnit: '1000000000000', capacity: 4, backend: { kind: 'openai', baseUrl: `http://127.0.0.1:${backend.address().port}/v1`, model: 'late' } }] } };
  writeFileSync(configFile(n), `${JSON.stringify(config, null, 2)}\n`);
  // Withdrawn from the start: a service that was never offered publishes nothing then, until "resume" below, with mining paused.
  mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, 'seller-offering-states.json'), `${JSON.stringify({ [id]: { withdrawn: true } })}\n`);
  const logFrom = existsSync(logFile(n)) ? statSync(logFile(n)).size : 0;
  await devnet(['start-node', n]);
  const status = await until(120_000, async () => { const r = await call(n, 'GET', '/api/marketplace/status', undefined, 20_000); return r.json.selling === true ? r : undefined; }, 2_000);
  if (!status) throw new Error(`node${n} does not sell: ${cut(inLog(n, /\[marketplace\]/, logFrom).slice(-2).join(' '))}`);
  if (!await until(120_000, () => inLog(n, /\[marketplace\] .* admits this node: subscribed/, logFrom).some((l) => l.includes(cg)))) throw new Error(`the graph did not admit the seller: ${cut(inLog(n, /\[marketplace\]/, logFrom).slice(-2).join(' '))}`);
  return { id, name: `offer-${id}` };
}
const listing = async (id) => { const r = await market('GET', '/seller/offerings'); return r.json.services?.find((s) => same(s.serviceId, id))?.listing ?? { message: `HTTP ${r.status} ${cut(r.raw, 120)}` }; };
/** The last run's failure. An action sets `retryAt` to 0, so an older failure is not taken for the answer to it. */
const failure = async (id) => { const x = await listing(id); return x.message && x.retryAt > 0 ? x : undefined; };
const action = async (id, name) => { const r = await market('POST', `/seller/offerings/${id}/${name}`, {}); if (!good(r)) throw failed(`${name} the offering`, r); };
async function case4() {
  const n = SELLER, from = await blockNumber(), { id, name } = await startSeller();
  await pause();
  // The offer job runs at once. Chain time stands still, so a failed run is not tried again by itself: only "publish" asks for one.
  let open = [], l = {}; await action(id, 'resume');
  for (let i = 0; i < 5 && !open.length; i++) {
    open = await until(OPEN_LIMIT, async () => { const t = await waiting(n); if (t.length) return t; const f = await failure(id); if (f) l = f; return f ? [] : undefined; }) ?? [];
    if (!open.length) { say(`the first offer was not sent (${l.problem}: ${cut(l.message, 160)}); asked again`); await sleep(3_000); await action(id, 'publish'); }
  }
  must('the first offer, mining paused', 'one publish transaction waits', open.length === 1 && open[0].kind === 'publish', list(open), l.message);
  const kaId = open[0].kaId;
  l = await until(OPEN_LIMIT, () => failure(id)) ?? {};
  must('the first offer, its publish has ended', 'not listed, its transaction still open', l.listed === false && !!l.message && (await waitingFor(n, kaId)).length === 1, `listed ${l.listed}, "${cut(l.message, 110)}"`);
  const [tx] = await waitingFor(n, kaId), before = await look(n, name);
  if (fixed) {
    // A new price for the next epoch, so that the renewal wants other content than the open transaction has.
    const p = await market('PUT', `/seller/offerings/${id}/price`, { price: '2000000000000' }); if (!good(p)) throw failed('set the next price', p);
    const sent = await sentState(n); await action(id, 'publish');
    l = await until(OPEN_LIMIT, async () => { const x = await listing(id); return /keeps its content for now/.test(x.message ?? '') ? x : undefined; }) ?? await listing(id);
    const after = await look(n, name), now = await sentState(n);
    check('the offer job again while the transaction is open', 'the offer "keeps its content for now", the same shared root, nothing sent', /keeps its content for now/.test(l.message ?? '') && !!before.currentAssertion && before.currentAssertion === after.currentAssertion && sent === now,
      `root ${before.currentAssertion === after.currentAssertion ? 'the same' : 'changed'}, ${sent === now ? 'nothing sent' : `waiting now: ${list(await waiting(n))}`}`, l.message);
  }
  await resume(); const since = Date.now();
  must('the first offer, its transaction', 'mined and successful', await minedOk(tx.hash), brief(tx.hash));
  if (!fixed) {
    await market('PUT', `/seller/offerings/${id}/price`, { price: '2000000000000' }); await sleep(60_000);
    l = await listing(id); const c = await onChain(n, kaId, from);
    check('the renewal once mined', '(old) still not listed after 60 s, no update', l.listed === false && c.updates === 0, `listed ${l.listed}, ${counts(c)}, "${cut(l.message, 160)}"`);
    return;
  }
  l = await until(150_000, async () => { const x = await listing(id); return x.listed ? x : undefined; }, 2_000) ?? await listing(id);
  const took = ((Date.now() - since) / 1000).toFixed(0);
  check('the renewal once mined, by the offer job itself', 'listed with the asset of the first transaction within 150 s', l.listed === true && String(l.kaId) === String(kaId), `listed ${l.listed}, ${String(l.kaId) === String(kaId) ? 'the same asset' : `asset ${l.kaId}`}, after ${took} s`, l.message);
  await sleep(TICK_S * 2_500); // two more runs of the job: they must send nothing
  const s = await look(n, name); await checkCounts('the offer', n, kaId, from, 1, s.vmCurrentAssertion);
  check('the offer on the node', 'the published root is a newer one than the first', !!s.vmCurrentAssertion && bare(s.vmCurrentAssertion) !== bare(before.currentAssertion), `first ${brief(before.currentAssertion)}, now ${brief(s.vmCurrentAssertion)}`);
}

// ── Putting everything back ─────────────────────────────────────────────────
async function cleanup() {
  const left = [], step = async (what, f) => { try { await f(); } catch (e) { left.push(`${what} (${cut(e.message)})`); say(`NOT PUT BACK  ${what}: ${cut(e.message)}`); } };
  for (const job of [...running]) { try { process.kill(-job.child.pid, 'SIGTERM'); } catch { /* gone */ } await Promise.race([job.done, new Promise((r) => setTimeout(r, 10_000))]); }
  if (mining.guard) await step('mining', async () => { await resume(); mining.guard.stdin.end('ok'); });
  if (tempTried && temp && existsSync(home(temp))) await step(`node${temp}`, async () => {
    if (!ours(temp)) throw new Error('the folder is not marked as this script\'s, so it was left alone');
    await devnet(['stop-node', temp], {}, 90_000);
    if (existsSync(logFile(temp))) { mkdirSync(join(tree, 'out'), { recursive: true }); cpSync(logFile(temp), join(tree, 'out', `node${temp}-daemon.log`)); }
    rmSync(home(temp), { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); say(`node${temp} stopped, its log kept, its folder removed`);
  });
  if (seller) await step(`node${SELLER} (copy of its settings: ${seller.backup})`, async () => {
    await devnet(['stop-node', SELLER], {}, 90_000);
    writeFileSync(configFile(SELLER), seller.config);
    rmSync(seller.folder, { recursive: true, force: true }); if (seller.had) cpSync(join(seller.backup, 'marketplace'), seller.folder, { recursive: true });
    await approve(seller.allowances);
    await devnet(['start-node', SELLER], {}, 200_000);
    if (!await until(60_000, async () => (await call(SELLER, 'GET', '/api/status', undefined, 5_000)).status === 200)) throw new Error('it does not answer after its start');
    rmSync(seller.backup, { recursive: true, force: true }); seller.backend.close(); say(`node${SELLER} has its settings back and runs`);
  });
  return left;
}

// ── Run ─────────────────────────────────────────────────────────────────────
setTimeout(() => void finish(`not done after ${LIMIT / 60_000} minutes`), LIMIT);
async function main() {
  if (Number(await rpc('eth_chainId')) !== 31337) refuse(`local devnet only: ${rpcUrl} is another chain`);
  for (const n of standing) {
    const r = await call(n, 'GET', '/api/status', undefined, 15_000);
    if (r.status !== 200) refuse(`node${n} does not answer (${answer(r)})`);
    if (!String(r.json.chain?.chainId).endsWith(':31337')) refuse(`local devnet only: node${n} is on chain ${r.json.chain?.chainId}`);
    if (n === 1) say(`version ${r.json.version}, commit ${r.json.commit ?? '-'}; expect ${expectMode}; case ${only.join(', ')}; at most ${LIMIT / 60_000} minutes`);
  }
  await findContracts(); const how = await measureInterval(); startGuard();
  say(`block interval ${mining.interval} ms (${how}), automine ${mining.automine ? 'on' : 'off'}`);
  const made = await steady(OWNER, 'POST', '/api/context-graph/create', { id: `late-publish-${run}`, name: `late-publish-${run}`, accessPolicy: 0, publishPolicy: 1, register: true }, 150_000);
  cg = made.json.created ?? made.json.contextGraphId ?? made.json.id;
  if (!good(made) || !cg || made.json.registered === false) throw failed('create the graph', made);
  await Promise.all(standing.filter((n) => n !== OWNER).map(subscribe)); say(`graph ${cg} (public, open publishing), all nodes subscribe`);
  if (only.some((c) => c < 4)) await addTemp();
  for (const c of only) {
    say(`── case ${c}`);
    try { await { 1: case1, 2: case2, 3: case3, 4: case4 }[c](); } catch (e) {
      if (e instanceof Stopped) throw e;
      if (!(e instanceof CaseEnd) || !wrong.length || !/needs that/.test(e.message)) check(`case ${c}`, 'to come to its end', false, cut(e.message));
      if (c === 2 && temp && !over) await devnet(['start-node', temp]).catch(() => {}); // a node left down would spoil case 3
    }
    if (mining.paused) await resume();
  }
}
main().then(() => finish(), (e) => { if (!(e instanceof Stopped)) return finish(cut(e.message, 500)); });
