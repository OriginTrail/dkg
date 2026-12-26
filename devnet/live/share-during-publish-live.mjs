// share-during-publish-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect old|fixed] [--only 1,2,3,4,5,6,7] [--node 7] [--interval-ms 1000]
// Local devnet only: new content of an asset is shared while an earlier version of it waits for its block.
//   1  a first publish; the block comes while the share waits
//   2  a first publish; the block comes after the share was told to try again, and the same call is sent again
//   3  an update by name; the block comes while the share waits
//   4  a queued update (vm/publish-async); the block comes while the share waits
//   5  a direct update (/api/update) with a private part; the block comes while the share waits
//   6  nothing is paused: a publish and three updates, each written, shared and published right after the one before is confirmed
//   7  the same, but every version is published 8 s after it was shared, so all nodes have its content by then
// Each case asks every node for the shared content and its number, and for the confirmed content and its number. At the end the new version is published, as a user would: after a 500 or 503 again every 5 s, for up to 5 minutes.
// Over HTTP only /api/update and EPCIS bring a private part, so the new content is public here; the unit tests share new content with a private part.
// With --expect old: the share is answered at once, with the number of the version that is still open.
// A temporary Edge (node 7) publishes. Mining is paused for the WHOLE network, up to about 40 s at a time: no other script beside this one.
// Usual time 10 to 15 minutes, limit 5 minutes plus 8 per case, then up to 6 minutes to put everything back.
import { spawn, execFileSync } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { dirname, join, resolve } from 'node:path';

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? undefined : process.argv[i + 1]; };
const T0 = Date.now(), run = T0.toString(36), MARK = `share-during-publish-live ${run}`;
const expectMode = arg('expect') ?? 'fixed', fixed = expectMode === 'fixed';
const only = (arg('only') ?? '1,2,3,4,5,6,7').split(',').map(Number);
const LIMIT = (5 + 8 * only.length) * 60_000, CLEANUP_LIMIT = 6 * 60_000;

const OPEN_LIMIT = 120_000;    // from the request to the signed transaction: the ACK round
const ANSWER = 30_000;         // what clients give a call; the share itself waits up to 20 s (openPublishWait.timeoutMs)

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
if (!arg('devnet') || !arg('tree') || !['old', 'fixed'].includes(expectMode) || !only.length || only.some((n) => ![1, 2, 3, 4, 5, 6, 7].includes(n))) {
  refuse('usage: node share-during-publish-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect old|fixed] [--only 1,2,3,4,5,6,7]');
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
const rpcUrl = nodes[1].config.chain.rpcUrl, OWNER = 1;

// ── Calls ───────────────────────────────────────────────────────────────────
async function call(n, method, route, body, ms = 60_000) {
  alive();
  try {
    const res = await fetch(`http://127.0.0.1:${nodes[n].port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${nodes[n].token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw) ?? {}; } catch { /* not JSON: raw says it */ }
    return { status: res.status, json, raw, retryAfter: res.headers.get('retry-after') };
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

// ── Assets on a node ────────────────────────────────────────────────────────
const NAME = 'http://schema.org/name', PRIVATE = `urn:share-during-publish:private`, DKG = 'http://dkg.io/ontology/', route = (name, verb) => `/api/knowledge-assets/${encodeURIComponent(name)}/${verb}`;
const plain = (o) => String(o?.value ?? o).replace(/^"(.*?)"(\^\^.*|@.*)?$/s, '$1');
let cg;
const newAsset = (label) => ({ name: `during-${label}-${run}`, subject: `urn:share-during-publish:${run}:${label}` });
const answer = (r) => `HTTP ${r.status}${r.json.code ? ` ${r.json.code}` : ''}${r.json.status ? ` ${r.json.status}` : ''}${r.json.txHash ? ` txHash ${brief(r.json.txHash)}` : ''}`;
const post = async (n, asset, verb, body = {}) => { const r = await steady(n, 'POST', route(asset.name, verb), { contextGraphId: cg, ...body }, 90_000); if (!good(r)) throw failed(`${verb} ${asset.name}`, r); return r.json; };
const look = async (n, name) => { const r = await steady(n, 'GET', `${route(name, 'swm')}?contextGraphId=${encodeURIComponent(cg)}`, undefined, 20_000); return r.status === 200 ? r.json : { state: `HTTP ${r.status}`, raw: r.raw }; };
const publish = (n, asset) => call(n, 'POST', route(asset.name, 'vm/publish'), { contextGraphId: cg }, OPEN_LIMIT + 150_000);
/** Publishes as a user would: after a 500 or 503 the same call again every 5 s, for up to 5 minutes. */
async function publishUntil(n, asset) {
  const began = Date.now(); let r, first, calls = 0;
  for (;;) {
    r = await publish(n, asset); calls++;
    const confirmed = r.status === 200 && r.json.status === 'confirmed';
    if (!confirmed) first ??= `${answer(r)} ${cut(r.json.error ?? r.raw, 200)}`;
    const seconds = (Date.now() - began) / 1000;
    if (confirmed || (r.status !== 500 && r.status !== 503) || seconds > 300) return { r, confirmed, seconds, got: `${answer(r)} after ${seconds.toFixed(0)} s, ${calls} call${calls > 1 ? 's' : ''}${first && confirmed ? `; the first answer was ${first}` : ''}` };
    await sleep(5_000);
  }
}
const SOON = 60;               // seconds in which the next version is confirmed, all calls together
const quads = (asset, value) => [{ subject: asset.subject, predicate: NAME, object: `"${value}"` }];
/** Writes the content of a draft: of a new asset, or of the shared or published version, which it replaces. */
async function write(n, asset, value, from) {
  if (from !== 'new') { await post(n, asset, 'wm/pull-from', { layer: from, onConflict: 'replace' }); await post(n, asset, 'wm/discard'); }
  // A node knows the on-chain id of a graph it subscribed to before it holds the graph's own description, and takes no write until then.
  const r = await until(120_000, async () => { const x = await call(n, 'POST', route(asset.name, 'wm/write'), { contextGraphId: cg, quads: quads(asset, value) }, 60_000); return good(x) || !(x.json.code === 'CONTEXT_GRAPH_NOT_FOUND' || x.json.retryable) ? x : undefined; }, 2_000);
  if (!r || !good(r)) throw failed(`write ${asset.name}`, r ?? { status: 0, raw: 'no answer' });
}
/** Writes and shares, without another publish beside it. */
async function share(n, asset, value, from) {
  await write(n, asset, value, from); await post(n, asset, 'swm/share');
  const s = await look(n, asset.name); asset.ual = s.reservedUal; asset.kaId = kaIdOf(asset.ual); asset.head = `${asset.ual}#dkg-swm-head`; return bare(s.swmCurrentAssertion);
}
const ask = async (n, sparql, view) => { const r = await call(n, 'POST', '/api/query', { contextGraphId: cg, ...(view ? { view } : {}), sparql }, 20_000); return r.status === 200 ? r.json.result?.bindings ?? [] : [{ o: `HTTP ${r.status} ${cut(r.raw, 80)}` }]; };
/** What a node holds of the asset: the shared content with its number, and the confirmed content with its number. */
async function held(n, asset) {
  const meta = `did:dkg:context-graph:${cg}`, one = async (graph, subject) => [...new Set((await ask(n, `SELECT ?o WHERE { GRAPH <${meta}/${graph}> { <${subject}> <${DKG}assertionVersion> ?o } }`)).map((b) => plain(b.o)))].join('+') || 'none';
  const content = async (view) => [...new Set((await ask(n, `SELECT ?o WHERE { <${asset.subject}> <${NAME}> ?o }`, view)).map((b) => plain(b.o)))].sort().join('+') || 'none';
  const [shared, sharedNumber, confirmed, confirmedNumber] = await Promise.all([content('shared-working-memory'), one('_shared_memory_meta', asset.head), content('verifiable-memory'), one('_meta', asset.ual)]);
  return { shared, sharedNumber, confirmed, confirmedNumber };
}
const holds = (h) => `shared "${h.shared}" as ${h.sharedNumber}, confirmed "${h.confirmed}" as ${h.confirmedNumber}`;
/** Asks every node until `right` is true everywhere; says what each one that is not there holds. */
async function everywhere(what, expected, asset, right, ms = 240_000) {
  const all = [temp, ...standing], since = Date.now(); let has;
  await until(ms, async () => { has = await Promise.all(all.map((n) => held(n, asset))); return has.every((h, i) => right(h, all[i])); }, 3_000);
  const off = all.map((n, i) => (right(has[i], n) ? '' : `node${n} ${holds(has[i])}`)).filter(Boolean);
  const got = off.length ? off.join(' | ') : `all ${all.length} nodes after ${((Date.now() - since) / 1000).toFixed(0)} s, for example ${holds(has[0])}`;
  return fixed ? check(what, expected, !off.length, got) : say(`seen   ${what}: ${got}`);
}

// ── The temporary node ──────────────────────────────────────────────────────
let temp, tempTried = false;
const portFree = (port) => new Promise((r) => { const s = connect({ host: '127.0.0.1', port }, () => { s.destroy(); r(false); }); s.on('error', () => r(true)); });
/** devnet.sh writes the mark right after it made the folder, before anything else happens there. */
const ours = (n) => { try { return readFileSync(join(home(n), '.share-during-publish-mark'), 'utf8').includes(MARK); } catch { return false; } };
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
  const overrides = { store: { backend: 'oxigraph-server', options: { port: oxBase + temp } } };
  tempTried = true;
  await devnet(['addnode', temp, 'edge'], { DEVNET_ENABLE_PUBLISHER: '1', DEVNET_ADDNODE_CONFIG_OVERRIDES: JSON.stringify(overrides), DEVNET_ADDNODE_MARK_NAME: '.share-during-publish-mark', DEVNET_ADDNODE_MARK_TEXT: MARK });
  learn(temp);
  if ((await call(temp, 'GET', '/api/status')).status !== 200) throw new Error(`node${temp} does not answer (see ${home(temp)}/console.log)`);
  await learnWallets(temp); await subscribe(temp);
  await approve(wallets[temp].map((w) => [w, ethers.MaxUint256]));
  // One ordinary publish first: with mining on everything has to work.
  const asset = newAsset('warm'); let r; await share(temp, asset, 'Warm', 'new');
  for (let i = 0; i < 6; i++) { r = await publish(temp, asset); if (r.status === 200) break; await sleep(5_000); }
  if (r.status !== 200 || r.json.status !== 'confirmed') throw new Error(`an ordinary publish on node${temp} does not work: ${answer(r)} ${cut(r.json.error ?? r.raw)}`);
  say(`node${temp} (Edge) publishes`);
}

// ── The cases ───────────────────────────────────────────────────────────────
/** The owner's signature under a direct update. The devnet's wallets are made up for this run; no key is printed. */
async function sealUpdate(asset, publicQuads, privateQuads) {
  const w = JSON.parse(readFileSync(join(home(temp), 'wallets.json'), 'utf8')), list = [...(w.wallets ?? []), ...(w.adminWallet ? [w.adminWallet] : [])];
  for (const x of list) if (x.privateKey) secrets.add(x.privateKey);
  const owner = await read(at.storage, new ethers.Interface(['function ownerOf(uint256) view returns (address)']), 'ownerOf', [asset.kaId]), key = list.find((x) => same(x.address, owner))?.privateKey;
  if (!key) throw new CaseEnd('the owner of the asset is not one of the temporary node\'s wallets');
  let out; try {
    out = execFileSync(process.execPath, [join(tree, 'scripts/devnet-update-seal.mjs'), '--key', key, '--ka-id', String(asset.kaId), '--quads-json', JSON.stringify(publicQuads), '--private-quads-json', JSON.stringify(privateQuads)],
      { cwd: tree, encoding: 'utf8', timeout: 60_000, env: { ...process.env, DEVNET_DIR: dir, HARDHAT_PORT: new URL(rpcUrl).port, RPC_URL: rpcUrl } });
  } catch (e) { throw new CaseEnd(`no signature for the update: ${cut(String(e.stderr || e.stdout || 'the script failed'))}`); }
  const seal = JSON.parse(out.trim().split('\n').at(-1)); if (!seal.ok) throw new CaseEnd(`no signature for the update: ${cut(seal.error)}`);
  return seal.precomputedUpdateAttestation;
}
/** Starts to publish and comes back with the result to wait for: "confirmed", or what was answered instead. */
async function begin(lane, asset) {
  if (lane === 'queue') {
    const r = await steady(temp, 'POST', route(asset.name, 'vm/publish-async'), { contextGraphId: cg }, 60_000);
    if (r.status !== 202 || !r.json.jobId) throw failed(`queue ${asset.name}`, r);
    return async () => { let j; await until(180_000, async () => { j = (await call(temp, 'GET', `/api/publisher/job?id=${encodeURIComponent(r.json.jobId)}`, undefined, 20_000)).json.job; return j?.status === 'finalized' || (j?.status === 'failed' && !j.timestamps?.nextRetryAt); }); return j?.status === 'finalized' ? 'confirmed' : `job ${j?.status} ${j?.failure?.code ?? ''} ${cut(j?.failure?.message, 160)}`; };
  }
  let done;
  if (lane === 'direct') {
    const full = (list) => list.map((q) => ({ ...q, graph: '' })), open = full(quads(asset, 'Sent')), hidden = full([{ subject: asset.subject, predicate: PRIVATE, object: '"Hidden with Sent"' }]);
    const precomputedUpdateAttestation = await sealUpdate(asset, open, hidden);
    done = call(temp, 'POST', '/api/update', { kaId: String(asset.kaId), contextGraphId: cg, quads: open, privateQuads: hidden, precomputedUpdateAttestation }, OPEN_LIMIT + 150_000);
  } else done = publish(temp, asset);
  return async () => { const r = await done; return r.status === 200 && r.json.status === 'confirmed' ? 'confirmed' : `${answer(r)} ${cut(r.json.error, 160)}`; };
}
async function shareDuring(key, lane, late) {
  const n = temp, from = await blockNumber(), asset = newAsset(key); let sent = 'First', version = 1;
  await share(n, asset, 'First', 'new');
  if (lane !== 'first') {
    const r = await publish(n, asset); if (r.status !== 200 || r.json.status !== 'confirmed') throw failed(`publish ${asset.name}`, r);
    sent = 'Sent'; version = 2; if (lane !== 'direct') await share(n, asset, sent, 'vm');
  }
  await pause(); const result = await begin(lane, asset);
  must(`${key}, sent`, 'its transaction waits for a block', !!await until(OPEN_LIMIT, async () => (await waitingFor(n, asset.kaId)).length === 1, 300), list(await waitingFor(n, asset.kaId)));
  await write(n, asset, 'New', lane === 'direct' ? 'vm' : 'swm'); say(`${key}: version ${version} ("${sent}") waits for its block; new content is written, and shared now`);
  const send = () => call(n, 'POST', route(asset.name, 'swm/share'), { contextGraphId: cg }, 90_000), took = (t) => `${((Date.now() - t) / 1000).toFixed(1)} s`;
  const began = Date.now(); let over, ended; const first = send().then((r) => { over = r; ended = took(began); return r; });
  if (!fixed) {
    // The release before does not wait: the share gets the number that is on its way to the chain.
    const r = await until(ANSWER, () => over, 200), own = await held(n, asset);
    check(`${key}, the share while the transaction is open`, `(old) accepted at once with number ${version}, which is on its way to the chain`, !!r && good(r) && own.sharedNumber === String(version), `${r ? `${answer(r)} after ${ended}` : 'no answer'}, ${holds(own)}`, r?.raw);
    await resume(); await first; say(`seen   ${key}, the publish of version ${version}: ${await result()}`);
    await everywhere(`${key}, once version ${version} is mined`, '', asset, (h) => h.shared === 'New' && h.sharedNumber === String(version + 1), 30_000);
    const p = await publishUntil(n, asset), c = await onChain(n, asset.kaId, from); say(`seen   ${key}, the new content published: ${p.got}${p.confirmed ? '' : ` ${cut(p.r.json.error, 200)}`}; on the chain ${counts(c)}`);
    return;
  }
  if (late) {
    const r = await until(ANSWER, () => over, 200);
    check(`${key}, the share while no block comes`, `503 KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS within ${ANSWER / 1000} s, retryable, Retry-After 5, "Nothing was changed"`, !!r && r.status === 503 && r.json.code === 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS' && r.json.retryable === true && r.retryAfter === '5' && /Nothing was changed/.test(r.json.error ?? ''), `${r ? `${answer(r)}, Retry-After ${r.retryAfter}, after ${ended}` : 'no answer'}`, r?.raw);
    const s = await look(n, asset.name); check(`${key}, the draft after that`, 'still an open draft', s.memoryLayer === 'WM' && s.state === 'created', `state ${s.state}, layer ${s.memoryLayer}`, s.raw);
  } else {
    await sleep(6_000); check(`${key}, the share while no block comes`, 'no answer for 6 s: it waits', !over, over ? `${answer(over)} after ${ended}` : 'it waits', over?.raw);
  }
  await resume(); const mined = Date.now(); let r = await first;
  if (late) for (let i = 0; i < 8; i++) { r = await send(); if (!(r.status === 503 && r.json.retryable)) break; await sleep(5_000); }
  check(`${key}, the share once the block came`, `accepted within ${late ? 60 : ANSWER / 1000} s${late ? ', by the same call' : ''}`, good(r) && Date.now() - mined < (late ? 60_000 : ANSWER), `${answer(r)}, ${took(mined)} after the block`, r.raw);
  const got = await result(); check(`${key}, the publish of version ${version}`, 'confirmed', got === 'confirmed', got);
  // Other nodes get the content with its author's signed list, whose number stands in the list and not beside the shared copy.
  await everywhere(`${key}, the new content on every node`, `shared "New", and on its own node as ${version + 1} beside confirmed "${sent}" as ${version}`, asset,
    (h, node) => h.shared === 'New' && (node !== n || (h.sharedNumber === String(version + 1) && h.confirmed === sent && h.confirmedNumber === String(version))));
  if (lane === 'direct') say(`seen   ${key}, the private part of version ${version} on its node: ${(await ask(n, `SELECT ?o WHERE { GRAPH ?g { <${asset.subject}> <${PRIVATE}> ?o } }`)).map((b) => plain(b.o)).join(', ') || 'not shown by a query'}`);
  const p = await publishUntil(n, asset); check(`${key}, the new version published`, `200 confirmed within ${SOON} s`, p.confirmed && p.seconds <= SOON, p.got, p.confirmed ? '' : p.r.raw);
  await everywhere(`${key}, the new version on every node`, `confirmed "New" as ${version + 1}`, asset, (h) => h.confirmed === 'New' && h.confirmedNumber === String(version + 1), 420_000);
  const c = await onChain(n, asset.kaId, from), s = await look(n, asset.name);
  check(`${key}, on the chain`, `1 mint, ${version} update, ${version + 1} transactions, 0 reverted, the newest root`, c.mints === 1 && c.updates === version && c.sent === version + 1 && c.reverted === 0 && c.root === bare(s.vmCurrentAssertion), `${counts(c)}, root ${brief(c.root)}, on the node ${brief(s.vmCurrentAssertion)}`);
}
/** Nothing is paused: every version is written and shared right after the one before is confirmed, and published `waitMs` later. */
async function oneAfterTheOther(key, waitMs = 0) {
  const n = temp, from = await blockNumber(), asset = newAsset(key), last = 4, seconds = [];
  for (let version = 1; version <= last; version++) {
    const began = Date.now(); await share(n, asset, `Step ${version}`, version === 1 ? 'new' : 'vm');
    const shared = (Date.now() - began) / 1000; await sleep(waitMs); const p = await publishUntil(n, asset); seconds.push(p.seconds.toFixed(0));
    const what = `${key}, version ${version}`, got = `written and shared in ${shared.toFixed(0)} s, then${waitMs ? ` ${waitMs / 1000} s later` : ''} ${p.got}`;
    if (fixed) check(what, `200 confirmed within ${SOON} s`, p.confirmed && p.seconds <= SOON, got, p.confirmed ? '' : p.r.raw); else say(`seen   ${what}: ${got}`);
    if (!p.confirmed) throw new CaseEnd(`version ${version} was not confirmed, so there is no next one`);
  }
  say(`seen   ${key}, seconds until each version was confirmed: ${seconds.join(', ')}`);
  await everywhere(`${key}, the last version on every node`, `confirmed "Step ${last}" as ${last}`, asset, (h) => h.confirmed === `Step ${last}` && h.confirmedNumber === String(last));
  const c = await onChain(n, asset.kaId, from), got = counts(c);
  if (fixed) check(`${key}, on the chain`, `1 mint, ${last - 1} update, ${last} transactions, 0 reverted`, c.mints === 1 && c.updates === last - 1 && c.sent === last && c.reverted === 0, got); else say(`seen   ${key}, on the chain: ${got}`);
}
const CASES = { 1: ['first', 'first', false], 2: ['first-late', 'first', true], 3: ['update', 'update', false], 4: ['queue', 'queue', false], 5: ['direct', 'direct', false], 6: ['steps'], 7: ['steps-apart', 8_000] };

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
  const made = await steady(OWNER, 'POST', '/api/context-graph/create', { id: `share-during-publish-${run}`, name: `share-during-publish-${run}`, accessPolicy: 0, publishPolicy: 1, register: true }, 150_000);
  cg = made.json.created ?? made.json.contextGraphId ?? made.json.id;
  if (!good(made) || !cg || made.json.registered === false) throw failed('create the graph', made);
  await Promise.all(standing.filter((n) => n !== OWNER).map(subscribe)); say(`graph ${cg} (public, open publishing), all nodes subscribe`);
  await addTemp();
  for (const c of only) {
    say(`── case ${c}`);
    try { await (c >= 6 ? oneAfterTheOther : shareDuring)(...CASES[c]); } catch (e) {
      if (e instanceof Stopped) throw e;
      if (!(e instanceof CaseEnd) || !wrong.length || !/needs that/.test(e.message)) check(`case ${c}`, 'to come to its end', false, cut(e.message));
    }
    if (mining.paused) await resume();
  }
}
main().then(() => finish(), (e) => { if (!(e instanceof Stopped)) return finish(cut(e.message, 500)); });
