// paid-once-live.mjs --devnet <.devnet> --tree <tree> [--only c,d,e,a,b,open] [--expect fixed|old]   Local devnet only: a payment whose answer is lost is paid once.
//   c     A service added to a plan during an epoch: the top-up's answer is lost, the buyer is started again, the payment arrives later. One top-up, and what the node says meanwhile.
//   d     The buyer's own top-up without a key loses its answer, and the plan wants the same service. One payment.
//   e     A plan's top-up is mined and reverts (the wallet's TRAC is away for that one transaction): the service is paid at a later tick, once.
//   a     A seller's offer needs its extension: the answer is lost, the seller is started again, the extension arrives later. One extension, one payment, one in the earnings of its epoch.
//   b     The same, but the transaction never reached the chain: it goes out later by itself, once.
//   open  While an extension can't go out: a new price and a withdrawal reach the buyer's catalog. Nothing is paid.
// With --expect old: a, c and d are paid more than once, and the new price of "open" does not go out; b and e are the same.
// Everything is counted on the chain: events, and the TRAC that left the paying wallet.
//
// Nodes 2 (sells) and 5 (buys) reach the chain through a relay in this script, on 127.0.0.1. It passes everything on, except the one transaction a rule names:
// - hold: kept back and the connection broken, as when an endpoint takes a transaction and its answer is lost. The wallet's pending count goes on counting it,
//   and what the wallet sends after it waits behind it, as on a real chain. `release` sends them all to the chain, in order.
// - drop: thrown away and the connection broken, for as long as the rule is on. Nothing counts it.
// - revert: sent while the wallet's TRAC balance is 0, so that it is mined and reverts; the balance is put back at once.
// TIME WARP: the script moves the chain's clock on by 12 epochs. The two nodes' config files are put back at the end; the clock isn't. About 20 minutes, at most 37.
// Ends with RESULT PASS, FAIL (a check is wrong) or NOT TESTED (a step of the set-up failed; it prints what it last saw).
import { spawn } from 'node:child_process'; import { createServer } from 'node:http'; import { createRequire } from 'node:module';
import { existsSync, readFileSync, writeFileSync } from 'node:fs'; import { delimiter, dirname, join, resolve } from 'node:path';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : process.argv[i + 1]; };
const dir = arg('devnet') && resolve(arg('devnet')), tree = arg('tree') && resolve(arg('tree')), expect = arg('expect', 'fixed'), fixed = expect === 'fixed';
const ORDER = ['c', 'd', 'e', 'a', 'b', 'open'], only = arg('only', ORDER.join(',')).split(',');
const T0 = Date.now(), LIMIT = 32 * 60_000, run = T0.toString(36), M = '/api/marketplace', SELLER = 2, BUYER = 5;
const TICK = 5, TICKS_MS = 35_000; // both nodes' tickSeconds, and the wait that lets several ticks pass
const RECEIPT_MS = 8_000, LISTED_MS = 420_000, TRAC = 10n ** 18n, PRICE = 10n ** 12n, NEW_PRICE = 15n * 10n ** 11n;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), secs = () => `${((Date.now() - T0) / 1000).toFixed(0).padStart(4)} s`;
const secrets = new Set();
const clean = (text) => { let t = String(text); for (const k of secrets) t = t.split(k).join('<secret>'); return t.replace(/0x[0-9a-fA-F]{140,}/g, '<data>'); };
const say = (text) => console.log(`${secs()}  ${clean(text)}`);
const brief = (v, n = 260) => String((typeof v === 'string' ? v : JSON.stringify(v)) ?? '').replace(/\s+/g, ' ').slice(0, n);
let checks = 0; const wrong = [], untested = [];
/** One line per check; `why` is shown only when it is wrong. */
function check(ok, label, expected, came, why) {
  if (ending) return ok; checks++; say(`${ok ? 'ok   ' : 'WRONG'}  ${label} | expected ${expected} | came ${brief(came, 400)}`);
  if (!ok) { wrong.push(label); if (why) say(`         ${brief(why, 700)}`); }
  return ok;
}
/** A step that has to work before anything can be tested. */
class NotTested extends Error {}
const need = (ok, what, saw) => { if (!ok) throw new NotTested(`${what}; last seen: ${brief(saw, 500) || 'nothing'}`); return ok; };
/** Asks until `look` answers `{ ok }`; `saw` is what it saw, for the message. */
async function until(what, ms, look, every = 1000) {
  const last = Date.now() + ms; let saw = '';
  do { let r; try { r = await look(); } catch (e) { r = { saw: e.message }; } if (r?.ok) return r.ok; if (r?.saw !== undefined) saw = r.saw; await sleep(every); } while (Date.now() < last);
  return need(false, `${what}: not within ${ms / 1000} s`, saw);
}

// ── Ending: whatever happens, the two nodes have their own config again ──
let relay = null, child = null, ending = false; const nodes = {}, before = new Map();
async function cleanup() {
  const problems = [];
  if (child) { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } await sleep(500); }
  Object.assign(rule, { mode: null, match: null });
  if (nodes[BUYER]?.plan) await call(nodes[BUYER], 'PUT', `${M}/plan`, { ...nodes[BUYER].plan, renew: false }, 15_000);
  for (const [n, text] of before) {
    try {
      await devnetSh(['stop-node', String(n)], 90_000, true); writeFileSync(join(dir, `node${n}`, 'config.json'), text);
      await devnetSh(['start-node', String(n)], 150_000, true);
    } catch (e) { problems.push(`node${n} is not back as it was: ${e.message}`); }
  }
  backend?.close(); backend?.closeAllConnections?.(); relay?.close(); relay?.closeAllConnections?.();
  return problems;
}
async function end(result, why) {
  if (ending) return; ending = true;
  // The result first: the clean-up may be cut short.
  say(`RESULT ${result}  ${brief(why, 900)}`);
  const code = { PASS: 0, FAIL: 1, 'NOT TESTED': 2 }[result];
  setTimeout(() => { console.log(`${secs()}  WRONG  clean-up: over 5 minutes; look at nodes ${SELLER} and ${BUYER} by hand`); process.exit(code || 1); }, 300_000);
  const problems = await cleanup().catch((e) => [e.message]); for (const p of problems) say(`WRONG  clean-up: ${brief(p)}`);
  process.exit(problems.length ? code || 1 : code);
}
const stopped = (e) => end(e instanceof NotTested ? 'NOT TESTED' : 'FAIL', `${e instanceof NotTested ? '' : 'stopped: '}${e?.message ?? e}`);
process.on('uncaughtException', stopped); process.on('unhandledRejection', stopped);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => end(wrong.length ? 'FAIL' : 'NOT TESTED', `stopped by ${signal}; ${summary()}`));
setTimeout(() => end(wrong.length ? 'FAIL' : 'NOT TESTED', `not done after ${LIMIT / 60_000} minutes; ${summary()}`), LIMIT).unref();
const done = []; const summary = () => `cases done: ${done.join(', ') || 'none'}; ${checks - wrong.length} of ${checks} checks as expected${wrong.length ? `; wrong: ${wrong.join('; ')}` : ''}${untested.length ? `; not tested: ${untested.join('; ')}` : ''}`;

// ── The network ─────────────────────────────────────────────────────────────
const json = (file) => JSON.parse(readFileSync(file, 'utf8')), configFile = (n) => join(dir, `node${n}`, 'config.json');
const local = (url) => URL.canParse(url) && new URL(url).hostname === '127.0.0.1';
let shEnv = {}, chainUrl = '', relayUrl = '', backend = null, ethers, provider, token, hub, chronos, assets, lifecycle, wallet, subscriptions, budgetsOf, graph, sellerId, balanceSlot;
/** scripts/devnet.sh; not the blocking spawn, because the relay must answer while a node starts. */
function devnetSh(args, ms = 240_000, last = false) {
  if (ending && !last) return new Promise(() => {}); // the clean-up runs: nothing else may start a node
  return new Promise((ok, fail) => {
    const p = child = spawn('bash', [join(tree, 'scripts/devnet.sh'), ...args], { cwd: tree, env: { ...process.env, ...shEnv }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = ''; for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { out = (out + d).slice(-2000); });
    const over = (e) => { clearTimeout(timer); if (child === p) child = null; p.stdout.destroy(); p.stderr.destroy(); e ? fail(new NotTested(e)) : ok(out); };
    const timer = setTimeout(() => { try { process.kill(-p.pid, 'SIGTERM'); } catch { /* gone */ } over(`devnet.sh ${args.join(' ')} took over ${ms / 1000} s`); }, ms);
    p.on('error', (e) => over(e.message));
    // `exit`, not `close`: the node's supervisor may keep the pipes open.
    p.on('exit', (code) => over(code === 0 ? '' : `devnet.sh ${args.join(' ')} ended with ${code}`));
  });
}
async function ask(request) {
  const res = await fetch(chainUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request), signal: AbortSignal.timeout(60_000) });
  return res.json();
}
async function rpc(method, params = []) {
  const answer = await ask({ jsonrpc: '2.0', id: 1, method, params }); if (answer.error) throw new Error(`${method}: ${brief(answer.error.message)}`); return answer.result;
}
const hex = (n) => `0x${BigInt(n).toString(16)}`, same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase(), trac = (wei) => `${ethers.formatEther(wei)} TRAC`;
const block = async () => Number(await rpc('eth_blockNumber')), epochNow = async () => Number(await chronos.getCurrentEpoch());
async function warpTo(epoch) {
  const start = Number(await chronos.timestampForEpoch(epoch)), now = Number((await rpc('eth_getBlockByNumber', ['latest', false])).timestamp);
  need(start > now, `the clock goes to epoch ${epoch}`, `that epoch began at ${start}, and it is ${now}`);
  await rpc('evm_setNextBlockTimestamp', [start + 30]); await rpc('evm_mine');
  const came = await epochNow(); need(came === epoch, `the clock goes to epoch ${epoch}`, `epoch ${came}`); say(`the chain is in epoch ${epoch}`);
}

// ── The relay ───────────────────────────────────────────────────────────────
/** mode: null, hold, drop or revert; match: which transaction, as `readTx` reads it. */
const rule = { mode: null, match: null };
/** Every top-up and extension the two nodes sent, once per hash: { hash, raw, from, nonce, tx, fate }. */
let sent = [], held = null; const highest = new Map(), behind = new Map(); // address => the next nonce after all it sent; nonce => what waits behind the one held back
const LOST = Symbol('lost');
function readTx(raw) {
  const t = ethers.Transaction.from(raw), out = { raw, hash: t.hash, from: t.from, nonce: t.nonce, kind: 'other' };
  for (const [contract, name] of [[wallet, 'topUpFromWallet'], [lifecycle, 'extendKnowledgeAssetLifetime']]) {
    if (!same(t.to, contract.target) || !t.data.startsWith(contract.interface.getFunction(name).selector)) continue;
    const args = contract.interface.decodeFunctionData(name, t.data);
    return name === 'topUpFromWallet' ? { ...out, kind: 'top-up', services: args[1].map((b) => String(b.serviceId).toLowerCase()) } : { ...out, kind: 'extension', kaId: String(args[0]), amount: args[2] };
  }
  return out;
}
async function answer(request) {
  const { method, params = [] } = request, reply = (result) => ({ jsonrpc: '2.0', id: request.id, result });
  if (method === 'eth_sendRawTransaction') {
    const tx = readTx(params[0]), key = tx.from.toLowerCase(), known = sent.find((s) => s.hash === tx.hash);
    const note = (fate) => { if (known) known.fate = known.fate.endsWith(fate) ? known.fate : `${known.fate}, then ${fate}`; else sent.push({ ...tx, fate }); };
    highest.set(key, Math.max(highest.get(key) ?? 0, tx.nonce + 1));
    if (held && !held.released && held.hash === tx.hash) return LOST; // the same one again: its answer is lost, too
    if (rule.mode && tx.kind !== 'other' && rule.match(tx)) {
      if (rule.mode === 'drop') { note('dropped'); return LOST; }
      if (rule.mode === 'hold') { rule.mode = null; held = { ...tx, released: false }; note('held back'); return LOST; }
      if (rule.mode === 'revert') { rule.mode = null; note('sent to revert'); await sendToRevert(tx); return reply(tx.hash); }
    }
    // Hardhat takes no transaction with a gap before it, so it waits here.
    if (held && !held.released && same(tx.from, held.from) && tx.nonce > held.nonce) { behind.set(tx.nonce, params[0]); if (tx.kind !== 'other') note('taken, behind the one held back'); return reply(tx.hash); }
    if (tx.kind !== 'other') note('sent on');
  }
  if (method === 'eth_getTransactionCount' && held && !held.released && params[1] === 'pending' && same(params[0], held.from)) {
    const real = Number((await ask(request)).result); return reply(hex(Math.max(real, highest.get(held.from.toLowerCase()))));
  }
  return ask(request);
}
/** Mined while its wallet has no TRAC. Hardhat mines it and answers with the revert, so the relay answers with the hash. */
async function sendToRevert(tx) {
  const key = balanceKey(tx.from), slot = hex(key), old = await rpc('eth_getStorageAt', [token.target, key, 'latest']); // a number here, all 32 bytes there
  await rpc('hardhat_setStorageAt', [token.target, slot, `0x${'0'.repeat(64)}`]);
  try { await ask({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [tx.raw] }); for (let i = 0; i < 60 && !(await rpc('eth_getTransactionReceipt', [tx.hash])); i++) await sleep(200); }
  finally { await rpc('hardhat_setStorageAt', [token.target, slot, old]); }
}
const balanceKey = (address) => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [address, balanceSlot]));
function startRelay() {
  return new Promise((ok, fail) => {
    relay = createServer((req, res) => {
      const parts = []; req.on('data', (d) => parts.push(d)); req.on('end', async () => {
        try {
          const asked = JSON.parse(Buffer.concat(parts).toString()), many = Array.isArray(asked), answers = await Promise.all((many ? asked : [asked]).map(answer));
          if (answers.includes(LOST)) return req.socket.destroy();
          res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(many ? answers : answers[0]));
        } catch (e) { if (!res.headersSent) res.writeHead(502); res.end(String(e.message)); }
      });
    });
    relay.on('error', fail); relay.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${relay.address().port}`));
  });
}
const quiet = () => { Object.assign(rule, { mode: null, match: null }); sent = []; held = null; highest.clear(); behind.clear(); };
/** The transaction held back reaches the chain after all. */
async function release() {
  const a = await ask({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [held.raw] }); held.released = true;
  need(!a.error, 'the transaction that was held back is sent to the chain', a.error?.message);
  const receipt = await until('the transaction that was held back is mined', 60_000, async () => ({ ok: await rpc('eth_getTransactionReceipt', [held.hash]), saw: 'no receipt' }), 400);
  need(Number(receipt.status) === 1, 'the transaction that was held back succeeds', 'it reverted'); for (const [, raw] of [...behind].sort(([x], [y]) => x - y)) await ask({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [raw] });
  say(`the transaction that was held back is mined now (nonce ${held.nonce})${behind.size ? `, and ${behind.size} behind it sent` : ''}`); behind.clear();
}

// ── The nodes ───────────────────────────────────────────────────────────────
async function call(node, method, route, body, ms = 60_000) {
  try {
    const res = await fetch(`http://127.0.0.1:${node.port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${node.auth}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let parsed = {}; try { parsed = JSON.parse(raw) ?? {}; } catch { /* not JSON */ }
    return { status: res.status, json: parsed, raw };
  } catch (e) { return { status: 0, json: {}, raw: String(e.message) }; }
}
const said = (r) => `HTTP ${r.status} ${brief(r.raw, 400)}`;
const ok200 = (r, what) => { need(r.status === 200, what, said(r)); return r.json; };
const node = (n) => {
  if (nodes[n]) return nodes[n]; const config = json(configFile(n));
  const auth = readFileSync(join(dir, `node${n}`, 'auth.token'), 'utf8').split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#')); secrets.add(auth);
  return nodes[n] = { n, port: config.apiPort, role: config.nodeRole, auth };
};
const up = (n) => until(`node${n} ${n === SELLER ? 'sells' : 'buys'} after its start`, 240_000, async () => {
  const r = await call(node(n), 'GET', `${M}/status`, undefined, 15_000); return { ok: r.status === 200 && r.json[n === SELLER ? 'selling' : 'buying'] === true && r.json, saw: said(r) };
});
/** Stopped and started again; `between` runs while it is down. */
async function restart(n, between) {
  await devnetSh(['stop-node', String(n)]); await between?.(); await devnetSh(['start-node', String(n)]); const status = await up(n); say(`node${n} stopped and started again`); return status;
}
const editConfig = (n, change) => { const c = json(configFile(n)); change(c); writeFileSync(configFile(n), `${JSON.stringify(c, null, 2)}\n`); };
/** One endpoint, the relay, so that it is all the node knows of the chain. */
const throughRelay = (n) => editConfig(n, (c) => { const { rpcUrls: _others, ...chain } = c.chain; c.chain = { ...chain, rpcUrl: relayUrl, receiptTimeoutMs: RECEIPT_MS }; });
const model = (name) => `urn:devnet:paid-once:${run}:${name}`, idOf = (name) => ethers.id(model(name)).toLowerCase();
const OFFERS = { a: 0, b: 1, open: 2 }; // each case's offer, and how many epochs after the first it is published: so one at a time needs its extension

async function setUp() {
  need(dir && tree && ['old', 'fixed'].includes(expect) && only.length && only.every((c) => ORDER.includes(c)), 'usage: node paid-once-live.mjs --devnet <.devnet folder> --tree <tree> [--only c,d,e,a,b,open] [--expect fixed|old]', process.argv.slice(2).join(' '));
  for (const n of [1, 2, 3, 4, 5]) need(existsSync(configFile(n)), `a devnet with nodes 1 to 5 in ${dir}`, `no node${n}`);
  const has = (file, word) => existsSync(join(tree, file)) && readFileSync(join(tree, file), 'utf8').includes(word), names = ['packages/marketplace/src/offer-job.ts', 'packages/marketplace/src/top-up-keys.ts'];
  const both = [has(names[0], 'settleExtension'), has(names[1], 'ownTopUpKey')]; need(both.every((x) => x === fixed), `a tree ${fixed ? 'with both changes' : 'from before both changes'} for --expect ${expect}`, `extension sent once: ${both[0]}, top-up paid once: ${both[1]}`);
  const first = json(configFile(1)); chainUrl = first.chain?.rpcUrl ?? '';
  need(local(chainUrl), 'local devnet only: the chain is on 127.0.0.1', 'another address'); const id = Number(await rpc('eth_chainId')); need(id === 31337, 'local devnet only: chain id 31337', id);
  ({ ethers } = createRequire(join(tree, 'packages/chain/package.json'))('ethers'));
  provider = new ethers.JsonRpcProvider(chainUrl, 31337, { staticNetwork: true, cacheTimeout: -1, pollingInterval: 300 });
  const abi = (name) => json(join(tree, `packages/chain/abi/${name}.json`)); hub = new ethers.Contract(first.chain.hubAddress, abi('Hub'), provider);
  const contract = async (name, storage = false) => {
    const at = await (storage ? hub.getAssetStorageAddress(name) : hub.getContractAddress(name)).catch((e) => e.shortMessage ?? e.message); need(ethers.isAddress(at) && at !== ethers.ZeroAddress, `the Hub names ${name}`, at);
    return new ethers.Contract(at, abi(name), provider);
  };
  token = await contract('Token'); chronos = await contract('Chronos'); lifecycle = await contract('KnowledgeAssetsLifecycle'); wallet = await contract('ServiceSubscriptionsWallet');
  subscriptions = await contract('ServiceSubscriptions'); budgetsOf = await contract('ServiceSubscriptionsStorage'); assets = await contract('DKGKnowledgeAssets', true);
  shEnv = {
    DEVNET_DIR: dir, HARDHAT_PORT: new URL(chainUrl).port, API_PORT_BASE: String(first.apiPort), LIBP2P_PORT_BASE: String(first.listenPort),
    NUM_CORE_NODES: String([1, 2, 3, 4, 5, 6].filter((n) => existsSync(configFile(n)) && json(configFile(n)).nodeRole === 'core').length), PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`,
  };
  need(node(SELLER).role === 'core', `node${SELLER} is a Core`, node(SELLER).role);
  const status = ok200(await call(node(BUYER), 'GET', `${M}/status`), `node${BUYER} answers with its marketplace status`); node(BUYER).wallet = ethers.getAddress(status.buyerWallet ?? ethers.ZeroAddress);
  need(status.buyerWallet, `node${BUYER} names its buyer wallet`, status); sellerId = ok200(await call(node(SELLER), 'GET', `${M}/status`), `node${SELLER} answers with its marketplace status`).identityId; need(sellerId > 0, `node${SELLER} has an identity`, sellerId);
  // TRAC enough for every payment, the ones too many included.
  const { wallets = [] } = (await call(node(SELLER), 'GET', '/api/wallets')).json;
  for (const to of new Set([node(BUYER).wallet, ...wallets])) await (await token.connect(await provider.getSigner(0)).mint(to, 10_000n * TRAC)).wait(1, 60_000);
  const held0 = await token.balanceOf(node(BUYER).wallet);
  for (balanceSlot = 0; balanceSlot < 12; balanceSlot++) if (BigInt(await rpc('eth_getStorageAt', [token.target, balanceKey(node(BUYER).wallet), 'latest'])) === held0) break;
  if (balanceSlot === 12) { balanceSlot = undefined; say('the slot of the TRAC balances is not found: case e cannot be tested'); }
  const v = (await call(node(1), 'GET', '/api/status')).json; say(`version ${v.version ?? '-'}, commit ${v.commit ?? '-'}; seller node${SELLER} (identity ${sellerId}), buyer node${BUYER} (${node(BUYER).wallet}); expect ${expect}, cases ${only.join(', ')}`);

  graph = `devnet-paid-once-${run}`;
  const made = await call(node(1), 'POST', '/api/context-graph/create', { id: graph, name: graph, description: 'paid-once-live: the marketplace graph', accessPolicy: 0, publishPolicy: 1, register: true }, 180_000);
  need(made.status === 200 && made.json.registered, 'node1 makes and registers the marketplace graph', said(made));
  for (const n of [3, 4]) {
    await until(`node${n} subscribes to the graph`, 120_000, async () => { const r = await call(node(n), 'POST', '/api/context-graph/subscribe', { contextGraphId: graph }); return { ok: r.status === 200, saw: said(r) }; }, 3000);
    await until(`node${n} knows the graph's number on the chain`, 120_000, async () => { const g = ((await call(node(n), 'GET', '/api/context-graph/list')).json.contextGraphs ?? []).find((x) => x.id === graph); return { ok: g?.onChainId, saw: g ?? 'the graph is not listed' }; }, 2000);
  }

  relayUrl = await startRelay();
  const E = await epochNow();
  if (only.some((c) => c in OFFERS)) {
    const backendUrl = await new Promise((ok) => {
      backend = createServer((req, res) => { req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(req.method === 'GET' ? { object: 'list', data: [{ id: 'echo', object: 'model' }] }
        : { id: 'x', object: 'chat.completion', model: 'echo', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'hello' } }], usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 } })); });
      backend.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${backend.address().port}/v1`));
    });
    before.set(SELLER, readFileSync(configFile(SELLER), 'utf8'));
    editConfig(SELLER, (c) => { c.marketplace = { ...c.marketplace, contextGraphId: graph, seller: { ...c.marketplace?.seller, tickSeconds: TICK } }; });
    for (const [name, later] of Object.entries(OFFERS)) if (only.includes(name)) {
      const setup = { kind: 'model', config: { model: model(name), pricePerUnit: String(PRICE), capacity: 4, backend: { kind: 'openai', baseUrl: backendUrl, model: 'echo', timeoutMs: 20_000 } } };
      ok200(await call(node(SELLER), 'POST', `${M}/seller/offerings`, { setup, fromEpoch: E + later }), `node${SELLER} takes the offer of case ${name}`);
    }
    await restart(SELLER, () => throughRelay(SELLER));
  }
  before.set(BUYER, readFileSync(configFile(BUYER), 'utf8'));
  editConfig(BUYER, (c) => { c.marketplace = { ...c.marketplace, contextGraphId: graph, tickSeconds: TICK }; });
  ok200(await call(node(BUYER), 'PUT', `${M}/settings`, { buying: true }), `node${BUYER} turns buying on`);
  await restart(BUYER, () => throughRelay(BUYER));
  return E;
}

// ── The buyer's side ────────────────────────────────────────────────────────
const BASE = 10n * TRAC, ADD = { c: 5n * TRAC, d: 6n * TRAC, e: 7n * TRAC }; let subscription = '', inPlan = ['base'];
const budget = (name) => ({ serviceId: idOf(name), serviceClass: 'inference', value: String(name === 'base' ? BASE : ADD[name]), maxPricePerUnit: String(2n * PRICE) });
async function wants(name, epoch) {
  if (name) inPlan = [...inPlan, name]; const plan = { renew: true, renewUntilEpoch: epoch + 5, topUpLimit: 0, source: { kind: 'wallet' }, services: inPlan.map(budget) };
  ok200(await call(node(BUYER), 'PUT', `${M}/plan`, plan), `the plan names ${inPlan.join(', ')}`); node(BUYER).plan = plan;
}
/** The subscription's top-ups that name the service since a block: how many, their value, and the TRAC that left the wallet in them. */
async function topUps(name, from) {
  const events = (await wallet.queryFilter(wallet.filters.SubscriptionToppedUp(subscription), from)).filter((e) => e.args.additions.some((b) => same(b.serviceId, idOf(name))));
  const value = events.reduce((n, e) => n + e.args.value, 0n), b = (await budgetsOf.getBudgets(subscription)).find((x) => same(x.serviceId, idOf(name)));
  return { count: events.length, value, moved: await movedIn(events.map((e) => e.transactionHash)), budget: b?.value ?? 0n };
}
/** TRAC that the senders of these transactions paid in them. */
async function movedIn(hashes) {
  let sum = 0n;
  for (const hash of new Set(hashes)) {
    const r = await rpc('eth_getTransactionReceipt', [hash]);
    for (const l of r.logs) if (same(l.address, token.target)) { const t = token.interface.parseLog(l); if (t?.name === 'Transfer' && same(t.args[0], r.from)) sum += t.args[2]; }
  }
  return sum;
}
const others = (what) => sent.filter((s) => what(s) && s.hash !== held?.hash), names = (name) => (s) => s.kind === 'top-up' && s.services.includes(idOf(name)), extends_ = (kaId) => (s) => s.kind === 'extension' && s.kaId === kaId;
/** What the node says of its payments in the running epoch: the schedule's steps, and what each is refused for. */
async function schedule(epoch) {
  const r = await call(node(BUYER), 'GET', `${M}/plan/schedule`); if (r.status !== 200) return { text: said(r), unknown: false };
  const steps = (r.json.steps ?? []).filter((s) => s.fromEpoch === epoch); return { text: steps.map((s) => `${s.state}${s.refusal ? ` (${s.refusal})` : ''}`).join(', ') || 'nothing for this epoch', unknown: steps.some((s) => s.refusal === 'TopUpOutcomeUnknown') };
}
async function saysUnknown(label, epoch) {
  if (!fixed) { say(`${label} | the schedule says: ${(await schedule(epoch)).text}`); return; }
  let last; for (let i = 0; i < 20; i++) { last = await schedule(epoch); if (last.unknown) break; await sleep(2000); }
  check(last.unknown, label, 'the schedule says TopUpOutcomeUnknown', last.text);
}
/** After the held one is through: the payments for the service, on the chain. */
async function paidOnce(name, from, trac0, first, epoch) {
  await sleep(TICKS_MS); const p = await topUps(name, from), left = trac0 - await token.balanceOf(node(BUYER).wallet), text = `${p.count} top-up(s) worth ${trac(p.value)}, ${trac(p.moved)} moved, ${trac(left)} left the wallet, budget ${trac(p.budget)}`;
  say(`NUMBERS ${name}: ${text}; sent by the node: ${sent.filter(names(name)).map((s) => `nonce ${s.nonce} ${s.fate}`).join('; ')}`);
  if (fixed || first === 'once') check(p.count === 1 && [p.value, p.moved, left, p.budget].every((x) => x === ADD[name]), `${name}: paid, on the chain`, `1 top-up of ${trac(ADD[name])}`, text);
  else check(p.count > 1 && p.moved === ADD[name] * BigInt(p.count) && p.budget === p.moved, `${name}: paid, on the chain (old)`, 'more than one top-up for the same service', text);
  if (fixed) { let s; for (let i = 0; i < 10; i++) { s = await schedule(epoch); if (!s.unknown) break; await sleep(2000); } check(!s.unknown, `${name}: what the node says after that`, 'no open payment', s.text); }
}
async function fund(epoch) {
  const r = await call(node(BUYER), 'POST', `${M}/subscriptions`, { epoch: 'current', source: { kind: 'wallet' }, services: [budget('base')] }, 180_000);
  need(r.status === 200, `the buyer funds epoch ${epoch}`, said(r)); subscription = String(await subscriptions.subscriptionIdOf(node(BUYER).wallet, epoch)).toLowerCase();
  const kept = await budgetsOf.getBudgets(subscription); need(kept.length === 1 && kept[0].value === BASE, 'the subscription has its one budget', kept.map((b) => String(b.value)).join(', ')); await wants(null, epoch);
}
const heldBack = (what, ms = 120_000) => until(`${what} is sent, and its answer lost`, ms, async () => ({ ok: held, saw: sent.map((s) => `${s.kind} nonce ${s.nonce} ${s.fate}`).join('; ') || 'no top-up or extension sent' }), 300);

// ── The seller's side ───────────────────────────────────────────────────────
const offering = async (name) => ((await call(node(SELLER), 'GET', `${M}/seller`)).json.offerings ?? []).find((o) => same(o.serviceId, idOf(name)));
const listed = async (name) => {
  const o = await until(`the seller lists the offer of case ${name}`, LISTED_MS, async () => { const x = await offering(name); return { ok: x?.listing?.listed && x.listing.kaId && x, saw: x?.listing ?? 'no such offering' }; }, 3000);
  const kaId = String(o.listing.kaId), last = Number(await assets.getEndEpoch(kaId)); say(`the offer of case ${name} is asset ${kaId}, stored through epoch ${last}`); return { name, kaId, last };
};
/** The asset's extensions since a block, by the event of its new last epoch: how many, what they paid, and that last epoch. */
async function extensions(o, from) {
  const events = await assets.queryFilter(assets.filters.KnowledgeAssetEndEpochUpdated(o.kaId), from), hashes = [...new Set(events.map((e) => e.transactionHash))]; let amount = 0n;
  for (const h of hashes) { const t = await rpc('eth_getTransactionByHash', [h]); amount += lifecycle.interface.decodeFunctionData('extendKnowledgeAssetLifetime', t.input)[2]; }
  return { count: hashes.length, amount, moved: await movedIn(hashes), last: Number(await assets.getEndEpoch(o.kaId)) };
}
const earnings = async () => { const r = await call(node(SELLER), 'GET', `${M}/seller/earnings`); return { epoch: r.json.epoch, ...(r.json.costs?.offers ?? {}), raw: said(r) }; };
async function extendedOnce(o, from, epoch, always) {
  await until(`${o.name}: the chain has an extension`, 180_000, async () => ({ ok: (await extensions(o, from)).count, saw: `${sent.filter(extends_(o.kaId)).map((s) => `nonce ${s.nonce} ${s.fate}`).join('; ')}; listing ${brief((await offering(o.name))?.listing)}` })).catch((e) => { if (always) return check(false, `${o.name}: extended`, 'by itself', e.message); throw e; });
  await sleep(TICKS_MS); const x = await extensions(o, from), text = `${x.count} extension(s) for ${trac(x.amount)}, ${trac(x.moved)} moved, stored through epoch ${x.last}`;
  say(`NUMBERS ${o.name}: ${text}; sent by the node: ${sent.filter(extends_(o.kaId)).map((s) => `nonce ${s.nonce} ${s.fate}`).join('; ')}`);
  if (!fixed && !always) check(x.count > 1 && x.moved === x.amount, `${o.name}: extended, on the chain (old)`, 'more than one extension', text);
  else check(x.count === 1 && x.amount > 0n && x.moved === x.amount && x.last === o.last + 12, `${o.name}: extended, on the chain`, `1 extension, through epoch ${o.last + 12}`, text);
  let e; for (let i = 0; i < 20; i++) { e = await earnings(); if (e.extended >= x.count) break; await sleep(2000); }
  const inBooks = `epoch ${e.epoch}: ${e.extended} extension(s), ${e.trac === undefined ? '-' : trac(e.trac)}`;
  if (fixed) check(e.epoch === epoch && e.extended === 1 && BigInt(e.trac) === x.amount, `${o.name}: the earnings`, `1 extension of ${trac(x.amount)} in epoch ${epoch}`, inBooks, e.raw); else say(`${o.name}: the earnings say ${inBooks}`);
}
const problemOf = (o) => o?.listing ? `listed ${o.listing.listed}, problem ${o.listing.problem ?? 'none'}${o.listing.message ? ` (${brief(o.listing.message, 160)})` : ''}` : 'no listing';
const inCatalog = async (name) => { const r = await call(node(BUYER), 'GET', `${M}/catalog`); return { read: r.status === 200, offer: (r.json.services ?? []).find((s) => same(s.serviceId, idOf(name)))?.offers?.find((x) => x.seller === sellerId), saw: r.status === 200 ? `${(r.json.services ?? []).length} service(s)` : said(r) }; };
/** Until the buyer's catalog shows it; how long that took, or what it shows. */
async function reaches(name, ms, look) {
  const start = Date.now(); let c; do { c = await inCatalog(name); if (c.read && look(c.offer)) return { ok: true, text: `after ${Math.round((Date.now() - start) / 1000)} s` }; await sleep(3000); } while (Date.now() - start < ms);
  return { ok: false, text: `not within ${ms / 1000} s; the catalog has ${c.offer ? brief(c.offer) : `no such offer, ${c.saw}`}` };
}

// ── The cases ───────────────────────────────────────────────────────────────
const cases = {
  async c(epoch) {
    const from = await block() + 1, trac0 = await token.balanceOf(node(BUYER).wallet); Object.assign(rule, { mode: 'hold', match: names('c') });
    await wants('c', epoch); await heldBack("the plan's top-up"); await saysUnknown('c: what the node says while the answer is lost', epoch);
    await restart(BUYER); await sleep(TICKS_MS); await saysUnknown('c: what the node says after its restart', epoch);
    if (fixed) check(others(names('c')).length === 0, 'c: other payments the node sent for the service meanwhile', 'none', others(names('c')).map((s) => `nonce ${s.nonce} ${s.fate}`).join('; ') || 'none');
    if (fixed) check((await topUps('c', from)).count === 0, 'c: on the chain while the payment is on its way', 'nothing', `${(await topUps('c', from)).count} top-up(s)`);
    await release(); await paidOnce('c', from, trac0, 'more', epoch);
  },
  async d(epoch) {
    const from = await block() + 1, trac0 = await token.balanceOf(node(BUYER).wallet); Object.assign(rule, { mode: 'hold', match: names('d') });
    const r = await call(node(BUYER), 'POST', `${M}/subscriptions/${subscription}/top-up`, { services: [budget('d')] }, 120_000);
    need(held, "d: the user's top-up is sent, and its answer lost", said(r)); check(r.status !== 200, "d: the answer to the user's top-up", 'an error', said(r));
    await wants('d', epoch); await sleep(TICKS_MS); await saysUnknown('d: what the node says while the plan wants the service', epoch);
    if (fixed) check(others(names('d')).length === 0, 'd: payments the plan sent for the service meanwhile', 'none', others(names('d')).map((s) => `nonce ${s.nonce} ${s.fate}`).join('; ') || 'none');
    await release(); await paidOnce('d', from, trac0, 'more', epoch);
  },
  async e(epoch) {
    need(balanceSlot !== undefined, "e: a way to take the wallet's TRAC away for a moment", 'the slot of the balances is not found');
    const from = await block() + 1, trac0 = await token.balanceOf(node(BUYER).wallet); Object.assign(rule, { mode: 'revert', match: names('e') });
    await wants('e', epoch); const tx = await until("e: the plan's top-up is sent", 120_000, async () => ({ ok: sent.find((s) => names('e')(s) && /revert/.test(s.fate)), saw: 'no top-up sent' }), 300);
    const receipt = await until('e: that top-up is mined', 60_000, async () => ({ ok: await rpc('eth_getTransactionReceipt', [tx.hash]), saw: 'no receipt' }), 300), at = Date.now();
    need(Number(receipt.status) === 0, 'e: that top-up reverts', `status ${receipt.status}`); need(await token.balanceOf(node(BUYER).wallet) === trac0, "e: the wallet's TRAC is back", await token.balanceOf(node(BUYER).wallet).then(String));
    let came; while (!(came = (await topUps('e', from)).count) && Date.now() - at < 90_000) await sleep(500);
    check(came > 0, 'e: the service is paid after the revert', `within some ticks of ${TICK} s`, came ? `after ${((Date.now() - at) / 1000).toFixed(0)} s` : 'not within 90 s', (await schedule(epoch)).text);
    if (came) await paidOnce('e', from, trac0, 'once', epoch);
  },
  async a(epoch, o) {
    await heldBack("a: the offer's extension"); const from = o.from; await restart(SELLER); await sleep(TICKS_MS);
    say(`a: while the answer is lost: ${problemOf(await offering('a'))}`);
    if (fixed) {
      const more = others(extends_(o.kaId)); check(more.length === 0, 'a: other extensions the node sent meanwhile', 'none', more.map((s) => `nonce ${s.nonce} ${s.fate}`).join('; ') || 'none');
      check((await extensions(o, from)).count === 0 && (await earnings()).extended === 0, 'a: before it arrives', 'nothing on the chain and nothing in the earnings', `${(await extensions(o, from)).count} on the chain, ${(await earnings()).extended} in the earnings`);
    }
    await release(); await extendedOnce(o, from, epoch, false);
  },
  async b(epoch, o) {
    await until("b: the offer's extension is sent, and lost", 120_000, async () => ({ ok: sent.some(extends_(o.kaId)), saw: 'no extension sent' }), 300); await sleep(10_000);
    need((await extensions(o, o.from)).count === 0, 'b: the extension does not reach the chain', 'it did'); say(`b: while it is lost: ${problemOf(await offering('b'))}`);
    await restart(SELLER, () => { Object.assign(rule, { mode: null, match: null }); });
    await extendedOnce(o, o.from, epoch, true); const mine = sent.filter(extends_(o.kaId)); say(`b: ${mine.length === 1 ? 'it was the same signed transaction' : `the node signed ${mine.length} different ones`}`);
  },
  async open(epoch, o) {
    await until("open: the offer's extension is sent, and lost", 120_000, async () => ({ ok: sent.some(extends_(o.kaId)), saw: 'no extension sent' }), 300);
    await sleep(10_000);
    const state = await offering('open'); say(`open: while it can't go out: ${problemOf(state)}`); if (fixed) check(state?.listing?.listed && !!state.listing.problem, 'open: what the seller says', 'listed, with a problem', problemOf(state));
    ok200(await call(node(SELLER), 'PUT', `${M}/seller/offerings/${idOf('open')}/price`, { price: String(NEW_PRICE) }), 'open: the seller takes a new price');
    // It goes out at the next try, and a failing extension makes the time between two tries longer.
    const price = await reaches('open', fixed ? 360_000 : 120_000, (x) => x?.nextPricePerUnit === String(NEW_PRICE)); say(`NUMBERS open: the new price is in the buyer's catalog ${price.text}`);
    if (fixed) check(price.ok, "open: the new price in the buyer's catalog", 'while the extension is open', price.text); else check(!price.ok, "open: the new price in the buyer's catalog (old)", 'not while the extension fails', price.text);
    ok200(await call(node(SELLER), 'POST', `${M}/seller/offerings/${idOf('open')}/withdraw`), 'open: the seller takes the withdrawal');
    const gone = await reaches('open', 180_000, (x) => !x); check(gone.ok, "open: the withdrawn offer leaves the buyer's catalog", 'while the extension is open', gone.text);
    const x = await extensions(o, o.from); check(x.count === 0, 'open: extensions on the chain', 'none', `${x.count}`);
    say(`NUMBERS open: withdrawn ${gone.text}; ${sent.filter(extends_(o.kaId)).length} different extension(s) signed, none on the chain`);
  },
};
/** One case; a step before its checks that fails leaves it untested, and the next one runs. */
async function doCase(name, ...args) {
  say(`── case ${name}`);
  try { await cases[name](...args); done.push(name); }
  catch (e) { if (e instanceof NotTested) { untested.push(name); say(`RESULT case ${name} NOT TESTED  ${brief(e.message, 700)}`); } else check(false, `case ${name}`, 'to come to its end', e.message); }
  if (held && !held.released) await release().catch((e) => say(`the transaction held back in case ${name} is not sent: ${brief(e.message)}`));
  quiet();
}

async function main() {
  const E = await setUp(), offers = {}, wanted = (names) => names.filter((n) => only.includes(n));
  /** The offer of a case; without it that case is not tested, and the others are. */
  const offered = async (name) => {
    if (!only.includes(name)) return;
    try { const o = await listed(name); if (name === 'open') { const had = await reaches(name, LISTED_MS, (x) => !!x); need(had.ok, "the buyer's catalog has the offer of case open", had.text); } offers[name] = o; }
    catch (e) { if (!(e instanceof NotTested)) throw e; untested.push(name); say(`RESULT case ${name} NOT TESTED  ${brief(e.message, 700)}`); }
  };
  await offered('a');
  // The next epoch: the second offer, and a subscription for a whole epoch.
  await warpTo(E + 1); await offered('b');
  if (wanted(['c', 'd', 'e']).length) {
    await fund(E + 1); for (const name of wanted(['c', 'd', 'e'])) await doCase(name, E + 1);
    node(BUYER).plan = { ...node(BUYER).plan, renew: false }; const off = await call(node(BUYER), 'PUT', `${M}/plan`, node(BUYER).plan); if (off.status !== 200) say(`the plan is not stopped: ${said(off)}`);
  }
  if (only.includes('open')) { await warpTo(E + 2); await offered('open'); }
  // Each offer is extended once two epochs are left of its asset. The rule is on before the clock moves.
  for (const name of wanted(['a', 'b', 'open']).filter((n) => offers[n])) {
    const o = offers[name], due = o.last - 2; quiet(); Object.assign(rule, { mode: name === 'a' ? 'hold' : 'drop', match: extends_(o.kaId) }); o.from = await block() + 1;
    await warpTo(due); await doCase(name, due, o);
  }
  if (wrong.length) return end('FAIL', summary());
  return end(untested.length ? 'NOT TESTED' : 'PASS', `(${expect}) ${summary()}`);
}
main().catch(stopped);
