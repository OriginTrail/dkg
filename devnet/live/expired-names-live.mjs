// expired-names-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect old|fixed] [--node 3] [--ttl-seconds 20] [--keeper 4]
// Local devnet only (#4510, with #4499 and #4482): can the name of an asset be used again once its share has expired?
// Node 3 (Blazegraph; --node 1: managed Oxigraph; --node 5: an Edge, see "open") is the author, in a new public graph of another node.
//   created    shared, expired, created again with other content       same asset number, version 1; shared, published, every node has the new content only
//   written    shared, expired, wm/write with other content            the same
//   discarded  shared, expired, wm/discard, then created               the same
//   pulled     shared, expired, wm/pull-from swm                       409 PULL_FROM_EMPTY_SOURCE, then created: the same
//   kept       published, an edited version shared, expired, discarded back to the published version; the next edit is version 2 of the same asset
//   open       shared, its publish waits for a block (mining paused, 504), its share expires: create and write are refused (409); mining on:
//              published by itself, with its content, one transaction. A Core signs a confirmation for its own publish and keeps that copy past the
//              limit, which holds the name by itself; only an Edge (--node 5) shows the open transaction alone. The script says which it was.
//   secret     private content only, expired: wm/pull-from swm is refused (409 KA_PROMOTE_RECOVERY_REQUIRED); shared again, it gives the content back
//   secret2    private content only, expired, created again: the name is free, the old private content is gone
// No route writes private content under a chosen name, so for the last two the script puts it into the node's store, where the node keeps drafts.
// Only the author's node gets the short limit. The other nodes keep the shares: they got them through the author's catalog, which records no time for
// them, so their own clean-up does not find them. They go with the author's next list. After each new share the author's node catches up from them and has to keep the new content; after
// each publish no node may show the old content. --keeper <node> (default 4, or 3): the member that catches up as well after the first new share.
//   next       a new share after the others have expired: reaches every node without a publish, and the other nodes drop the expired ones; the new share
//              of "created" reaches every node before its publish, too. Checks with --expect fixed; with old, where one expired share stops the author's
//              list for the graph, only "seen". With fixed the other nodes have no old shares any more when the names are shared again.
// The author's node takes expired shares off its list with the next share, by the limit it has at that moment, so "next" is shared before the limit goes back. The row of "open" stays
// until its transaction is settled; on an Edge, which has no copy of it, the list waits for that, so the new shares are looked for after "open" is published.
// The two private shares come last, in a round of their own: before 10.2.6 a share without public content stops the author's list, too.
// --expect old (10.2.5): create, write and discard of an expired name answer 409 KA_PROMOTE_RECOVERY_REQUIRED; what comes after that is not run.
// How the shares expire: PUT /api/settings/shared-memory-ttl takes parts of a day. When the limit is switched from 0 to a value, the clean-up runs at
// once (setSharedMemoryTtlMs); otherwise it runs every 15 minutes (SWM_CLEANUP_INTERVAL_MS).
// ATTENTION: the limit holds for the whole node of the author, so for about a minute, twice, it removes ALL its shares older than 20 s, those of other
// scripts too. Run it last or on a network of its own. Mining is paused for the whole network, for about a minute.
// The author's node is stopped and started twice (chain.receiptTimeoutMs = 4000 meanwhile). At the end, after an error and after Ctrl-C too: mining on,
// limits back, settings of the node back. Usually 8 to 11 minutes; the test stops itself after 18, putting things back takes at most 5 more.
import { spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? undefined : process.argv[i + 1]; };
const T0 = Date.now(), run = T0.toString(36), LIMIT = 18 * 60_000, CLEANUP_LIMIT = 5 * 60_000;
const expectMode = arg('expect') ?? 'fixed', fixed = expectMode === 'fixed', N = Number(arg('node') ?? 3), TTL = Number(arg('ttl-seconds') ?? 20) * 1000;
const RECEIPT_MS = 4_000;                    // chain.receiptTimeoutMs of the author's node; its default is ten minutes (RPC_RECEIPT_TIMEOUT_MS)
const OPEN_LIMIT = RECEIPT_MS * 3 + 45_000;  // the wait is renewed twice (MAX_STUCK_TRANSACTION_DEADLINE_RENEWALS), and the ACK round comes before it
const SWEEP_DEFAULT = 60_000;                // VM_RECONCILE_SWEEP_INTERVAL_MS: the timer that records a late publish; read from the node's log
const KEEPER = Number(arg('keeper') ?? (N === 4 ? 3 : 4)), MEMBERS = [1, 2, 3, 4, 5, 6].filter((n) => n !== N);
const DAY = 86_400_000, ALL = [1, 2, 3, 4, 5, 6], OWNER = N === 2 ? 1 : 2, REFUSED = 'KA_PROMOTE_RECOVERY_REQUIRED';

// ── Output, stop and limits ─────────────────────────────────────────────────
process.stdout.on('error', () => {});
const secrets = new Set(), wrong = [], notChecked = [], cleaning = new AsyncLocalStorage(); let over = false, checks = 0, ending;
class Stopped extends Error {}
class CaseEnd extends Error {}
const alive = () => { if (over && !cleaning.getStore()) throw new Stopped('stopped'); };
const say = (text) => { let t = String(text); for (const k of secrets) t = t.split(k).join('<token>'); console.log(`${((Date.now() - T0) / 1000).toFixed(0).padStart(5)} s  ${t}`); };
const cut = (t, n = 260) => { const s = String(t ?? '').replace(/\s+/g, ' '); return s.length > n ? `${s.slice(0, n)}…` : s; };
/** One line per check. `why` (a part of the answer or a log line) is added when it is wrong. */
function check(what, expected, ok, got, why) {
  checks++; if (!ok) wrong.push(what);
  say(`${ok ? 'ok   ' : 'WRONG'}  ${what}: expected ${expected}; got ${got}${!ok && why ? ` | ${cut(why)}` : ''}`); return ok;
}
const must = (...a) => { if (!check(...a)) throw new CaseEnd('the rest needs that'); };
const sleep = async (ms) => { alive(); await new Promise((r) => setTimeout(r, ms)); alive(); };
/** Asks until the answer is truthy or `ms` are over; returns the last answer. */
async function until(ms, ask, every = 1_000) { const end = Date.now() + ms; for (;;) { const v = await ask(); if (v || Date.now() > end) return v; await sleep(every); } }
function finish(why) {
  ending ??= (async () => {
    over = true;
    const hard = setTimeout(() => { console.log(`RESULT FAIL  ${why ?? ''} and putting the network back took more than ${CLEANUP_LIMIT / 60_000} minutes; mining, node${N} and the time limits need a look`); process.exit(1); }, CLEANUP_LIMIT);
    let left; try { left = await cleaning.run(true, cleanup); } catch (e) { left = [e.message]; }
    clearTimeout(hard);
    const bad = [...(why ? [why] : []), ...(wrong.length ? [`${wrong.length} of ${checks} checks wrong: ${wrong.join('; ')}`] : []), ...left.map((l) => `not put back: ${l}`)];
    const gaps = notChecked.length ? ` | NOT CHECKED: ${notChecked.join('; ')}` : '';
    say(`RESULT ${bad.length ? `FAIL  ${bad.join(' | ')}` : `PASS  ${checks} checks as expected`} (expect ${expectMode}, node${N}, ${nodes[N]?.config.store?.backend ?? '?'})${gaps}`);
    process.exit(bad.length ? 1 : 0);
  })();
  return ending;
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { say(ending ? `${s}: already putting the network back` : `${s}: putting the network back`); void finish(`stopped by ${s}`); });
for (const s of ['uncaughtException', 'unhandledRejection']) process.on(s, (e) => { if (!(e instanceof Stopped)) void finish(`stopped: ${cut(e?.message ?? e)}`); });
const refuse = (why) => { say(`RESULT FAIL  ${why}`); process.exit(1); };

// ── The network, read from its own files: 127.0.0.1 only ────────────────────
if (!arg('devnet') || !arg('tree') || !['old', 'fixed'].includes(expectMode) || !ALL.includes(N) || !(TTL >= 5_000 && TTL <= 120_000) || !MEMBERS.includes(KEEPER)) {
  refuse('usage: node expired-names-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect old|fixed] [--node 1..6] [--ttl-seconds 5..120] [--keeper 1..6, not the author]');
}
const dir = resolve(arg('devnet')), tree = resolve(arg('tree')), home = (n) => join(dir, `node${n}`), configFile = (n) => join(home(n), 'config.json'), logFile = (n) => join(home(n), 'daemon.log');
const readConfig = (n) => JSON.parse(readFileSync(configFile(n), 'utf8'));
let ethers, hub, lifecycleAbi, storageAbi, erc20; const nodes = {};
function learn(n) {
  const config = readConfig(n), token = readFileSync(join(home(n), 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim();
  secrets.add(token);
  for (const u of JSON.stringify([config.chain, config.store]).match(/\b(?:https?|wss?):\/\/[^"\s]+/g) ?? []) if (new URL(u).hostname !== '127.0.0.1') throw new Error(`local devnet only: node${n} names ${new URL(u).hostname}`);
  if (!config.chain?.rpcUrl || !config.chain?.hubAddress || !Number.isInteger(config.apiPort)) throw new Error(`node${n} names no chain or no API port in its config.json`);
  nodes[n] = { token, port: config.apiPort, listenPort: config.listenPort, config };
}
try { ALL.forEach(learn); } catch (e) { refuse(cut(e.message)); }
const rpcUrl = nodes[1].config.chain.rpcUrl;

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
async function steady(n, method, route, body, ms) { let r; for (let i = 0; i < 8; i++) { r = await call(n, method, route, body, ms); if (!(r.status === 503 && r.json.retryable)) break; await sleep(2_000); } return r; }
let rpcId = 0;
async function rpc(method, params = []) {
  alive();
  const res = await fetch(rpcUrl, { method: 'POST', signal: AbortSignal.timeout(15_000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
  const json = await res.json(); if (json.error) throw new Error(`${method}: ${cut(json.error.message)}`); return json.result;
}
const blockNumber = async () => Number(await rpc('eth_blockNumber')), hex = (n) => `0x${BigInt(n).toString(16)}`;
const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase(), brief = (h) => (h ? `${String(h).slice(0, 12)}…` : 'none');
const answer = (r) => `HTTP ${r.status}${r.json.code ? ` ${r.json.code}` : ''}${r.json.recoveryReason ? ` (${r.json.recoveryReason})` : ''}${r.json.status ? ` ${r.json.status}` : ''}`;
const logSize = (n) => { try { return statSync(logFile(n)).size; } catch { return 0; } };
const inLog = (n, re, from = 0) => { try { const t = readFileSync(logFile(n)); return t.subarray(from <= t.length ? from : 0).toString('utf8').split('\n').filter((l) => re.test(l)); } catch { return []; } };

const running = new Set();
/** devnet.sh in its own process group, so that Ctrl-C reaches this script only. */
async function devnet(args, ms = 260_000) {
  alive();
  const child = spawn('bash', [join(tree, 'scripts/devnet.sh'), ...args.map(String)], { cwd: tree, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, DEVNET_DIR: dir, HARDHAT_PORT: new URL(rpcUrl).port,
    API_PORT_BASE: String(nodes[1].port), LIBP2P_PORT_BASE: String(nodes[1].listenPort) } });
  let out = ''; for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out = (out + d).slice(-4_000); });
  const done = new Promise((r) => { child.on('exit', (code) => r(code ?? 1)); child.on('error', (e) => { out += e.message; r(1); }); }), job = { child, done }; running.add(job);
  const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } }, ms);
  const code = await done; clearTimeout(timer); running.delete(job); alive();
  if (code !== 0) throw new Error(`devnet.sh ${args.join(' ')} ended with ${code}: ${cut(out.slice(-500), 500)}`);
}

// ── Mining: paused for the whole network, and on again in every way out ─────
const mining = { automine: true, interval: 1_000, paused: false, guard: undefined };
/** The interval is not readable, so it is measured (HARDHAT_BLOCK_INTERVAL_MS in devnet.sh, 1000 by default). */
async function measureInterval() {
  mining.automine = await rpc('hardhat_getAutomine');
  const at = []; let last = await blockNumber(); const end = Date.now() + 25_000;
  while (at.length < 8 && Date.now() < end) { const now = await blockNumber(); if (now !== last) { at.push(Date.now()); last = now; } await sleep(20); }
  if (at.length < 3) { if (!mining.automine) refuse('mining is off already: somebody else paused it'); mining.interval = 0; return; }
  const gaps = at.slice(1).map((t, i) => t - at[i]).sort((a, b) => a - b), gap = gaps[gaps.length >> 1];
  mining.interval = Math.abs(gap - 1_000) <= 250 ? 1_000 : Math.max(100, Math.round(gap / 100) * 100);
}
/** A small process of its own turns mining on again if this script is killed with -9. */
function startGuard() {
  const code = `const [url,auto,ms]=process.argv.slice(1);let s='';process.stdin.on('data',d=>s+=d);for(const g of ['SIGINT','SIGTERM','SIGHUP'])process.on(g,()=>{});
process.stdin.on('end',async()=>{if(s.includes('ok'))return;for(const [m,p] of [['evm_setAutomine',[auto==='true']],['evm_setIntervalMining',[Number(ms)]],['evm_mine',[]]])await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:m,params:p})}).catch(()=>{});});`;
  mining.guard = spawn(process.execPath, ['-e', code, rpcUrl, String(mining.automine), String(mining.interval)], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  mining.guard.stdin.on('error', () => {}); mining.guard.unref();
}
async function pause() {
  mining.paused = true; await rpc('evm_setIntervalMining', [0]); await rpc('evm_setAutomine', [false]);
  await sleep(300); const a = await blockNumber(); await sleep(Math.min(mining.interval * 2, 3_000) + 200);
  if (a !== await blockNumber()) throw new CaseEnd('blocks are still made after the pause: something else mines on this chain'); say('mining paused');
}
async function resume() {
  await rpc('evm_setAutomine', [mining.automine]); await rpc('evm_setIntervalMining', [mining.interval]); await rpc('evm_mine');
  if (mining.paused) say(`mining on again (interval ${mining.interval} ms)`); mining.paused = false;
}

// ── Contracts and transactions ──────────────────────────────────────────────
const at = {}; let wallets = [], allowancesBefore;
const read = async (to, face, name, args) => face.decodeFunctionResult(name, await rpc('eth_call', [{ to, data: face.encodeFunctionData(name, args) }, 'latest']))[0];
async function findContracts() {
  const h = nodes[1].config.chain.hubAddress;
  at.lifecycle = await read(h, hub, 'getContractAddress', ['KnowledgeAssetsLifecycle']); at.token = await read(h, hub, 'getContractAddress', ['Token']);
  at.storage = await read(h, hub, 'getAssetStorageAddress', ['DKGKnowledgeAssets']);
}
/** The TRAC approval of the author's wallets, set by impersonation (no key is read): with mining paused the node's own `approve` would wait for a block. */
async function approve(entries) {
  for (const [from, amount] of entries) {
    await rpc('hardhat_impersonateAccount', [from]);
    try {
      const hash = await rpc('eth_sendTransaction', [{ from, to: at.token, data: erc20.encodeFunctionData('approve', [at.lifecycle, amount]) }]);
      if (Number((await until(20_000, () => rpc('eth_getTransactionReceipt', [hash]), 300))?.status) !== 1) throw new Error(`the approval of ${from} was not mined`);
    } finally { await rpc('hardhat_stopImpersonatingAccount', [from]); }
  }
}
const kaIdOf = (ual) => { const m = /\/(0x[0-9a-f]{40})\/(\d+)$/i.exec(ual ?? ''); if (!m) throw new CaseEnd(`no asset number in "${ual}"`); return (BigInt(m[1]) << 96n) | BigInt(m[2]); };
const numberOf = (ual) => /\/(\d+)$/.exec(ual ?? '')?.[1] ?? 'none';
async function waitingFor(kaId) {
  return (await rpc('eth_pendingTransactions')).filter((tx) => {
    if (!same(tx.to, at.lifecycle) || !wallets.some((w) => same(w, tx.from))) return false;
    try { const d = lifecycleAbi.parseTransaction({ data: tx.input ?? tx.data }); return ['publish', 'update'].includes(d?.name) && BigInt(d.args[0][d.name === 'publish' ? 'reservedKaId' : 'id']) === kaId; } catch { return false; }
  }).map((tx) => tx.hash);
}
/** Mint and update events of one asset since a block. */
async function events(kaId, from) {
  const topics = [[storageAbi.getEvent('KnowledgeAssetCreated').topicHash, storageAbi.getEvent('KnowledgeAssetUpdated').topicHash], ethers.zeroPadValue(ethers.toBeHex(kaId), 32)];
  const names = (await rpc('eth_getLogs', [{ address: at.storage, fromBlock: hex(from), toBlock: 'latest', topics }])).map((l) => storageAbi.parseLog(l)?.name);
  return { mints: names.filter((n) => n === 'KnowledgeAssetCreated').length, updates: names.filter((n) => n === 'KnowledgeAssetUpdated').length };
}

// ── The author's store, over SPARQL HTTP ────────────────────────────────────
const store = {};
function findStore() {
  const s = nodes[N].config.store ?? {}, o = s.options ?? {};
  if (s.backend === 'blazegraph') store.query = store.update = o.url;
  else if (s.backend === 'oxigraph-server' && Number.isInteger(o.port)) [store.query, store.update] = ['query', 'update'].map((x) => `http://127.0.0.1:${o.port}/${x}`);
  else if (s.backend === 'sparql-http') [store.query, store.update] = [o.queryEndpoint, o.updateEndpoint];
  if (!store.query || !store.update) refuse(`node${N} has the store ${s.backend}; the script knows blazegraph, oxigraph-server and sparql-http`);
}
async function sparqlPost(url, type, body) {
  alive(); const res = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(30_000), headers: { accept: 'application/sparql-results+json', 'content-type': `application/sparql-${type}; charset=utf-8` }, body });
  const raw = await res.text(); if (!res.ok) throw new Error(`store: ${res.status} ${cut(raw, 200)}`); return raw;
}
const objectsIn = async (graph) => JSON.parse(await sparqlPost(store.query, 'query', `SELECT ?o WHERE { GRAPH <${graph}> { ?s ?p ?o } }`)).results.bindings.map((b) => b.o.value);

// ── Assets ──────────────────────────────────────────────────────────────────
const NAME = 'http://schema.org/name', enc = encodeURIComponent, route = (a, verb) => `/api/knowledge-assets/${enc(a.name)}/${verb}`; let cg;
const asset = (key) => ({ key, name: `expired-${key}-${run}`, subject: `urn:expired-names:${run}:${key}`, first: `first ${key} ${run}`, second: `second ${key} ${run}` });
const [created, written, discarded, pulled, kept, open, next, secret, secret2] = ['created', 'written', 'discarded', 'pulled', 'kept', 'open', 'next', 'secret', 'secret2'].map(asset);
const publicOnes = [created, written, discarded, pulled, kept, open], again = [created, written, discarded, pulled, kept];
const quads = (a, value) => [{ subject: a.subject, predicate: NAME, object: `"${value}"` }];
const look = async (a) => { const r = await steady(N, 'GET', `/api/knowledge-assets/${enc(a.name)}?contextGraphId=${enc(cg)}`, undefined, 20_000); return r.status === 200 ? r.json : { state: `HTTP ${r.status} ${cut(r.raw, 100)}` }; };
const create = (a, value) => steady(N, 'POST', '/api/knowledge-assets', { contextGraphId: cg, name: a.name, quads: quads(a, value) }, 90_000);
const post = (a, verb, body = {}, ms = 90_000) => steady(N, 'POST', route(a, verb), { contextGraphId: cg, ...body }, ms);
/** Shares a finalized draft; "created, but not shared yet" (207) and 503 are tried again as the answer says. */
async function share(a) { let r; for (let i = 0; i < 15; i++) { r = await post(a, 'swm/share'); if (r.status !== 207 && r.status !== 503) break; await sleep(2_000); } return r; }
async function stage(a, value) {
  // A node knows the on-chain id of a graph it subscribed to before it holds the graph's own description, and takes no write until then.
  let r = await until(120_000, async () => { const x = await create(a, value); return x.status === 400 && x.json.code === 'CONTEXT_GRAPH_NOT_FOUND' ? undefined : x; }, 2_000);
  if (!r) throw new CaseEnd(`node${N} never took a write into the graph`); if (!good(r)) throw failed(`create ${a.name}`, r);
  a.ual = r.json.kaUal ?? (await look(a)).reservedUal; if (!a.ual) throw new CaseEnd(`${a.name} has no asset number`);
  r = await share(a); if (!good(r)) throw failed(`share ${a.name}`, r); a.sharedAt = Date.now();
}
const publish = (a) => call(N, 'POST', route(a, 'vm/publish'), { contextGraphId: cg }, OPEN_LIMIT + 60_000);
/** The asset's values on a node, in one view. */
async function values(n, a, view) {
  const r = await steady(n, 'POST', '/api/query', { contextGraphId: cg, view, sparql: `SELECT DISTINCT ?o WHERE { <${a.subject}> <${NAME}> ?o }` }, 20_000);
  return r.status === 200 && Array.isArray(r.json.result?.bindings) ? r.json.result.bindings.map((b) => String(b.o).replace(/^"(.*)"(\^\^<[^>]*>|@[\w-]+)?$/s, '$1')).sort() : [`HTTP ${r.status} ${cut(r.json.error ?? r.raw, 80)}`];
}
/** Waits until every node shows exactly `value` for the asset; returns the nodes that don't, with what they show. */
async function everywhere(a, view, value, ms) {
  const last = {}; await until(ms, async () => { await Promise.all(ALL.map(async (n) => { if (last[n] !== true) { const v = await values(n, a, view); last[n] = v.length === 1 && v[0] === value ? true : v; } })); return ALL.every((n) => last[n] === true); }, 2_000);
  return ALL.filter((n) => last[n] !== true).map((n) => `node${n}: [${last[n].join(', ')}]`);
}

// ── Private content only ────────────────────────────────────────────────────
// Graph names: private-store.ts, knowledgeAssetPrivateDraftGraphUri and knowledgeAssetPrivateGraphUri.
const draftGraph = (a) => `did:dkg:context-graph:${cg}/_private/_working_memory/${enc(a.author)}:${enc(a.name)}`;
const sealedGraph = (a) => `did:dkg:context-graph:${cg}/_private/${a.author}/${numberOf(a.ual)}/assertions/1`;
async function stagePrivate(a) {
  let r = await steady(N, 'POST', '/api/knowledge-assets', { contextGraphId: cg, name: a.name }, 60_000); if (!good(r)) throw failed(`create ${a.name}`, r);
  a.author = String((await look(a)).agentAddress ?? '').toLowerCase(); if (!/^0x[0-9a-f]{40}$/.test(a.author)) throw new CaseEnd(`${a.name} names no author`);
  await sparqlPost(store.update, 'update', `INSERT DATA { GRAPH <${draftGraph(a)}> { <${a.subject}> <${NAME}> "${a.first}" } }`);
  // A managed store may list a graph that was written beside it up to 30 s late (DEFAULT_GRAPH_SET_REVALIDATE_MS).
  await until(40_000, async () => { r = await post(a, 'wm/finalize'); return good(r); }, 4_000); if (!good(r)) throw failed(`finalize ${a.name}`, r);
  a.ual = r.json.kaUal ?? (await look(a)).reservedUal;
  r = await share(a); if (!good(r)) throw failed(`share ${a.name}`, r); a.sharedAt = Date.now();
  if (!(await objectsIn(sealedGraph(a))).includes(a.first)) throw new CaseEnd(`the store does not hold the private content of ${a.name} where the script looks for it`);
  a.staged = true;
}

// ── The time limit, on the author's node ────────────────────────────────────
const before = {}; // node → ttlDays as the node said it, in full precision
const setTtl = async (n, ms) => { const r = await steady(n, 'PUT', '/api/settings/shared-memory-ttl', { ttlDays: ms / DAY }, 20_000); if (r.status !== 200 || r.json.ttlMs !== ms) throw new Error(`node${n} did not take the time limit: ${answer(r)} ${cut(r.raw, 120)}`); };
async function restoreTtl() { for (const n of ALL) if (before[n] !== undefined && before[n].changed) { await setTtl(n, before[n].ms); before[n].changed = false; } }
async function expireAll(what, shared) {
  const youngest = Math.max(...shared.map((a) => a.sharedAt)); await sleep(Math.max(0, youngest + TTL + 3_000 - Date.now()));
  // `open` may keep a copy (see above), and private content does not show in a query.
  const from = logSize(N), looked = shared.filter((a) => a !== open && !a.staged); let left = [], tries = 0;
  const still = async (n) => { const l = []; for (const a of looked) if ((await values(n, a, 'shared-working-memory')).some((v) => v !== (a === kept ? a.first : undefined))) l.push(a.key); return l; };
  const evicted = () => inLog(N, /SWM cleanup for .*evicted \d+ expired/, from).filter((l) => l.includes(cg)).map((l) => Number(/evicted (\d+)/.exec(l)[1])).reduce((x, y) => x + y, 0);
  const ok = await until(120_000, async () => {
    if (tries++ % 5 === 0) for (const step of [0, TTL]) { before[N].changed = true; await setTtl(N, step); }
    await sleep(2_000); left = await still(N); return !left.length && evicted() > 0;
  }, 2_000);
  must(what, `node${N} removed them and does not show them in shared memory any more`, ok, `${evicted()} removed${left.length ? `, still ${left.join('+')}` : ''}`, inLog(N, /SWM cleanup/, from).at(-1));
  if (!looked.length) return;
  const held = await Promise.all(MEMBERS.map(async (n) => [n, await still(n)])), all = held.filter(([, l]) => l.filter((k) => k !== 'kept').length === looked.length - 1).length; // of `kept` a member may show the published version
  say(`seen   the other nodes still show: ${held.map(([n, l]) => `node${n} ${l.join('+') || 'none'}`).join(', ')}`);
  if (!all) { notChecked.push('names whose old share other nodes keep (no other node has all of them)'); say('NOT CHECKED  what follows with members that keep the old shares: none does'); }
}

// ── The test ────────────────────────────────────────────────────────────────
let changedConfig = false;
async function restartWith(change) { await devnet(['stop-node', N]); const c = readConfig(N); change(c); writeFileSync(configFile(N), `${JSON.stringify(c, null, 2)}\n`); await devnet(['start-node', N]); if (!await until(90_000, async () => (await call(N, 'GET', '/api/status', undefined, 5_000)).status === 200)) throw new Error(`node${N} does not answer after its start; see node${N}/daemon.log`); }
async function graph() {
  const id = `expired-names-${run}`, made = await steady(OWNER, 'POST', '/api/context-graph/create', { id, name: id, accessPolicy: 0, publishPolicy: 1, register: true }, 150_000);
  cg = made.json.created ?? made.json.contextGraphId ?? made.json.id; if (!good(made) || !cg || made.json.registered === false) throw failed('create the graph', made);
  await Promise.all(ALL.filter((n) => n !== OWNER).map(async (n) => {
    if (!await until(90_000, async () => { const r = await call(n, 'POST', '/api/context-graph/subscribe', { contextGraphId: cg }); return good(r) || r.status === 409; }, 3_000)) throw new Error(`node${n} could not subscribe to the graph`);
    if (!await until(120_000, async () => ((await call(n, 'GET', '/api/context-graph/list', undefined, 20_000)).json.contextGraphs ?? []).some((g) => g.id === cg && g.onChainId), 2_000)) throw new Error(`node${n} never saw the graph's on-chain id`);
  }));
  say(`graph ${cg} (public, open publishing), every node subscribes`);
}
/** The first version of `kept` is published: an ordinary publish, which also shows that the network works. */
async function stageKept() {
  await stage(kept, kept.first); let r; for (let i = 0; i < 6; i++) { r = await publish(kept); if (r.status === 200) break; await sleep(5_000); }
  if (r.status !== 200 || r.json.status !== 'confirmed') throw failed('an ordinary publish does not work', r);
  r = await post(kept, 'wm/pull-from', { layer: 'vm', onConflict: 'replace' }); if (!good(r)) throw failed('pull-from vm', r);
  r = await post(kept, 'wm/discard'); if (!good(r)) throw failed('discard the copy', r); const ual = kept.ual;
  await stage(kept, `edited and expired ${run}`); if (!same(kept.ual, ual)) throw new CaseEnd('the edited version has another asset number');
}
async function openPublish() {
  const from = await blockNumber(); await pause(); let r;
  for (let i = 0; i < 3; i++) { r = await publish(open); if (r.status === 504 || (await waitingFor(kaIdOf(open.ual))).length) break; await sleep(3_000); }
  const txs = await waitingFor(kaIdOf(open.ual)); open.from = from;
  must('open: published while mining is paused', '504 TIMEOUT with the hash of the one waiting transaction', r.status === 504 && r.json.code === 'TIMEOUT' && txs.length === 1 && same(txs[0], r.json.txHash), `${answer(r)}, ${txs.length} waiting`, r.raw);
}
const isRefused = (r) => r.status === 409 && r.json.code === REFUSED;
async function openRefused() {
  const swm = `did:dkg:context-graph:${cg}/_shared_memory/${/\/(0x[0-9a-f]{40})\//i.exec(open.ual)[1].toLowerCase()}/${numberOf(open.ual)}`;
  const own = (await objectsIn(swm)).length > 0;
  say(`open: node${N} ${own ? 'still holds a shared copy (as a Core it signed a confirmation for it), so the refusals below do not show the open transaction alone' : 'holds no shared copy any more, so only the open transaction keeps the name'}`);
  // With a copy left, the asset still counts as shared and finalized: KA_ASSERTION_ALREADY_FINALIZED is a right answer, too.
  const right = (r) => isRefused(r) || (own && r.status === 409 && r.json.code === 'KA_ASSERTION_ALREADY_FINALIZED');
  let r = await create(open, open.second); check('open: created again while its transaction waits', `409 ${REFUSED}`, right(r), answer(r), r.raw);
  r = await post(open, 'wm/write', { quads: quads(open, open.second) }); check('open: written while its transaction waits', `409 ${REFUSED}`, right(r), answer(r), r.raw);
  const h = await look(open); check('open: its record', 'still shared, the same asset number', h.state === 'promoted' && same(h.reservedUal, open.ual), `${h.state}, number ${numberOf(h.reservedUal)}`);
}
/** A draft under the freed name: the same asset number, and the version it has to have. */
const checkDraft = (a, r, version, what) => check(`${a.key}: ${what}`, `accepted, asset number ${numberOf(a.ual)}, version ${version}`, good(r) && same(r.json.kaUal, a.ual) && String(r.json.assertionVersion) === version, `${answer(r)}${good(r) ? `, number ${numberOf(r.json.kaUal)}, version ${r.json.assertionVersion}` : ''}`, r.raw);
async function useAgain() {
  let r = await create(created, created.second);
  if (!fixed) {
    check('created: created again', `(old) 409 ${REFUSED}`, isRefused(r), answer(r), r.raw);
    r = await post(written, 'wm/write', { quads: quads(written, written.second) }); check('written: wm/write', `(old) 409 ${REFUSED}`, isRefused(r), answer(r), r.raw);
    for (const a of [discarded, kept]) { r = await post(a, 'wm/discard'); check(`${a.key}: wm/discard`, `(old) 409 ${REFUSED}`, isRefused(r), answer(r), r.raw); }
    r = await post(pulled, 'wm/pull-from', { layer: 'swm', onConflict: 'replace' }); say(`seen   pulled: wm/pull-from swm: ${answer(r)}`); return;
  }
  checkDraft(created, r, '1', 'created again');
  r = await post(written, 'wm/write', { quads: quads(written, written.second) }); check('written: wm/write', '200, one statement written', r.status === 200 && r.json.written === 1, `${answer(r)}, written ${r.json.written}`, r.raw);
  checkDraft(written, await post(written, 'wm/finalize'), '1', 'finalized after the write');
  r = await post(discarded, 'wm/discard'); let h = await look(discarded); check('discarded: wm/discard', '200, the record says discarded', r.status === 200 && r.json.discarded === true && h.state === 'discarded', `${answer(r)}, ${h.state}`, r.raw);
  checkDraft(discarded, await create(discarded, discarded.second), '1', 'created after the discard');
  r = await post(pulled, 'wm/pull-from', { layer: 'swm', onConflict: 'replace' }); check('pulled: wm/pull-from swm', '409 PULL_FROM_EMPTY_SOURCE', r.status === 409 && r.json.code === 'PULL_FROM_EMPTY_SOURCE', answer(r), r.raw);
  checkDraft(pulled, await create(pulled, pulled.second), '1', 'created after that');
  r = await post(kept, 'wm/discard'); h = await look(kept); const v = await values(N, kept, 'verifiable-memory');
  check('kept: wm/discard', '200, back to the published version with its content', r.status === 200 && h.state === 'published' && v.length === 1 && v[0] === kept.first, `${answer(r)}, ${h.state}, [${v.join(', ')}]`, r.raw);
  checkDraft(kept, await create(kept, kept.second), '2', 'the next edit');
}
async function privateWhileExpired() {
  if (secret.staged) { const r = await post(secret, 'wm/pull-from', { layer: 'swm', onConflict: 'replace' }), rows = await objectsIn(sealedGraph(secret)); if (!fixed) say(`seen   secret: wm/pull-from swm: ${answer(r)}, ${rows.length} private rows`); else check('secret: wm/pull-from swm', `409 ${REFUSED}, the private content still in the store`, isRefused(r) && rows.includes(secret.first), `${answer(r)}, ${rows.length} private rows`, r.raw); }
  if (!secret2.staged) return;
  const r = await create(secret2, secret2.second); if (!fixed) return check('secret2: created again', `(old) 409 ${REFUSED}`, isRefused(r), answer(r), r.raw);
  checkDraft(secret2, r, '1', 'created again'); const rows = [...await objectsIn(sealedGraph(secret2)), ...await objectsIn(draftGraph(secret2))];
  check('secret2: its old private content', 'gone', !rows.includes(secret2.first), rows.length ? `${rows.length} rows` : 'gone');
}
async function privateSharedAgain() {
  let r = await share(secret); check('secret: shared again', 'accepted', good(r), answer(r), r.raw); if (!good(r)) return;
  r = await post(secret, 'wm/pull-from', { layer: 'swm', onConflict: 'replace' }); const rows = good(r) ? await objectsIn(draftGraph(secret)) : [];
  check('secret: wm/pull-from swm after that', '200, the private content is in the draft again', r.status === 200 && rows.length === 1 && rows[0] === secret.first, `${answer(r)}, ${rows.length} private rows in the draft`, r.raw);
}
async function catchUp(n) {
  let r = await steady(n, 'POST', '/api/context-graph/subscribe', { contextGraphId: cg, includeSharedMemory: true, forceCatchup: true }); const id = r.json.catchup?.jobId;
  if (!good(r) || !id) throw failed(`node${n} catches up`, r);
  await until(90_000, async () => { r = await call(n, 'GET', `/api/sync/catchup-status?jobId=${enc(id)}`); return r.status === 200 && !['queued', 'running'].includes(r.json.status); }, 1_000);
}
/** The other nodes may still have the old share, under the same version number. */
async function meetMembers(a) {
  await catchUp(N); let v = await values(N, a, 'shared-working-memory');
  if (!check(`${a.key}: on the author's node after a catch-up from the nodes that keep the old share`, `"${a.second}" only`, v.length === 1 && v[0] === a.second, `[${v.join(', ')}]`)) return false;
  if (a !== created) return true;
  await catchUp(KEEPER); v = await values(KEEPER, a, 'shared-working-memory');
  arrives(`${a.key}: on node${KEEPER}, before the publish, after its own catch-up`, v.length === 1 && v[0] === a.second, `"${a.second}" only`, `[${v.join(', ')}]`);
  return true;
}
const arrives = (what, ok, expected, got) => {
  const why = inLog(N, /catalog_repair_failed/).at(-1);
  if (fixed) check(what, expected, ok, got, why); else say(`seen   ${what}: ${got}${ok ? '' : `, not ${expected}${why ? `; the author's catalog: ${cut(why.slice(why.indexOf('{')), 200)}` : ''}`}`);
};
/** A share after the others expired, while the short limit still holds. */
async function shareNext() {
  const from = logSize(N), taken = () => inLog(N, /removed \d+ row\(s\) of finalized assets or expired shares/, from).filter((l) => l.includes(cg)); await stage(next, next.first);
  if (fixed) say(`next: shared; expired shares taken off the author's list: ${await until(60_000, async () => taken().map((l) => /removed (\d+)/.exec(l)[1]).join('+'), 1_000) || 'none within 60 s'}`);
}
async function nextArrives() {
  const off = await everywhere(next, 'shared-working-memory', next.first, fixed ? 120_000 : 30_000);
  arrives('next: shared after the others expired, on every node without a publish', !off.length, `"${next.first}" only`, off.join(', ') || 'all 6 nodes');
  const old = [created, written, discarded, pulled]; let holding = [];
  await until(fixed ? 60_000 : 1_000, async () => { holding = (await Promise.all(MEMBERS.map(async (n) => { const l = []; for (const a of old) if ((await values(n, a, 'shared-working-memory')).length) l.push(a.key); return l.length ? `node${n} ${l.join('+')}` : ''; }))).filter(Boolean); return !holding.length; }, 2_000);
  arrives('next: the expired shares', !holding.length, 'on no other node any more', holding.join(', ') || 'gone everywhere');
}
async function shareAndPublish(a) {
  const from = await blockNumber(), version = a === kept ? '2' : '1'; let r = await share(a); if (!check(`${a.key}: shared again`, 'accepted', good(r), answer(r), r.raw)) return;
  if (!await meetMembers(a)) return;
  if (a === created) { const off = await everywhere(a, 'shared-working-memory', a.second, 60_000); arrives('created: the new share on every node, before the publish', !off.length, `"${a.second}" only`, off.join(', ') || 'all 6 nodes'); }
  for (let i = 0; i < 4; i++) { r = await publish(a); if (!(r.status === 503 && r.json.retryable)) break; await sleep(3_000); }
  if (!check(`${a.key}: published`, `200 confirmed, asset number ${numberOf(a.ual)}`, r.status === 200 && r.json.status === 'confirmed' && same(r.json.ual, a.ual), `${answer(r)}, number ${numberOf(r.json.ual)}`, r.raw)) return;
  const e = await events(kaIdOf(a.ual), from); check(`${a.key}: on the chain`, version === '2' ? 'one update, no mint' : 'one mint, no update', e.mints === (version === '2' ? 0 : 1) && e.updates === (version === '2' ? 1 : 0), `${e.mints} mint, ${e.updates} update`);
  const off = await everywhere(a, 'verifiable-memory', a.second, 150_000); check(`${a.key}: on every node`, `"${a.second}" only, as published`, !off.length, off.join(', ') || 'all 6 nodes');
  let old = []; await until(60_000, async () => { old = (await Promise.all(ALL.map(async (n) => [n, await values(n, a, 'shared-working-memory')]))).filter(([, v]) => v.some((x) => x !== a.second)); return !old.length; }, 2_000);
  check(`${a.key}: the old share after the publish`, 'on no node any more', !old.length, old.map(([n, v]) => `node${n}: [${v.join(', ')}]`).join(', ') || 'gone everywhere');
}
async function openPublished(since) {
  const m = /reconciliation armed \(startupDelay \d+ms, sweep (\d+)ms/.exec(inLog(N, /reconciliation armed \(startupDelay/).at(-1) ?? ''), sweep = m ? Number(m[1]) : SWEEP_DEFAULT;
  // A turn of the timer records it. A node that no longer has the content fetches it from its peers first, which takes turns of its own.
  const limit = 3 * sweep + 60_000, h = await until(Math.max(0, since + limit - Date.now()), async () => { const x = await look(open); return x.state === 'published' ? x : undefined; }, 2_000) ?? await look(open);
  const took = `${((Date.now() - since) / 1000).toFixed(0)} s`, e = await events(kaIdOf(open.ual), open.from), off = await everywhere(open, 'verifiable-memory', open.first, 60_000);
  const last = inLog(N, /is confirmed, but the asset is not recorded|Unconfirmed publish|Publish transaction 0x|VM reconcile sweep failed/).at(-1);
  if (!fixed) return say(`seen   open, ${took} after mining went on: ${h.state}; ${e.mints} mint; ${off.length ? `not as published on ${off.join(', ')}` : 'published on every node'}`);
  check('open: once mining goes on', `published by itself within ${limit / 1000} s, the same asset number`, h.state === 'published' && same(h.reservedUal, open.ual), `${h.state} (looked until ${took})`, last);
  check('open: its content', `"${open.first}" only, on every node`, !off.length, off.join(', ') || 'all 6 nodes', last);
  check('open: on the chain', 'one mint, no update', e.mints === 1 && e.updates === 0, `${e.mints} mint, ${e.updates} update`);
}

async function cleanup() {
  const left = [], step = async (what, f) => { try { await f(); } catch (e) { left.push(`${what} (${cut(e.message)})`); say(`NOT PUT BACK  ${what}: ${cut(e.message)}`); } };
  for (const job of [...running]) { try { process.kill(-job.child.pid, 'SIGTERM'); } catch { /* gone */ } await Promise.race([job.done, new Promise((r) => setTimeout(r, 10_000))]); }
  if (mining.guard) await step('mining', async () => { await resume(); mining.guard.stdin.end('ok'); });
  if (allowancesBefore) await step('TRAC approvals', () => approve(allowancesBefore));
  for (const n of ALL) if (before[n]?.changed && !(n === N && changedConfig)) await step(`time limit of node${n}`, async () => { await setTtl(n, before[n].ms); before[n].changed = false; });
  if (changedConfig) await step(`settings of node${N}`, async () => {
    const o = nodes[N].config;
    await restartWith((c) => {
      if (o.chain.receiptTimeoutMs === undefined) delete c.chain.receiptTimeoutMs; else c.chain.receiptTimeoutMs = o.chain.receiptTimeoutMs;
      for (const k of ['sharedMemoryTtlMs', 'workspaceTtlMs']) if (o[k] === undefined) delete c[k]; else c[k] = o[k];
    });
    const r = await call(N, 'GET', '/api/settings/shared-memory-ttl'); if (before[N] && r.json.ttlMs !== before[N].ms) throw new Error(`its time limit is ${r.json.ttlMs} ms, not ${before[N].ms}`);
    say(`node${N} has its settings back and runs`);
  });
  return left;
}

setTimeout(() => void finish(`not done after ${LIMIT / 60_000} minutes`), LIMIT);
async function main() {
  if (Number(await rpc('eth_chainId')) !== 31337) refuse(`local devnet only: ${rpcUrl} is another chain`);
  ({ ethers } = createRequire(join(tree, 'packages/chain/package.json'))('ethers'));
  const abi = (name) => new ethers.Interface(JSON.parse(readFileSync(join(tree, 'packages/evm-module/abi', `${name}.json`), 'utf8')));
  hub = abi('Hub'); lifecycleAbi = abi('KnowledgeAssetsLifecycle'); storageAbi = abi('DKGKnowledgeAssets'); erc20 = new ethers.Interface(['function approve(address,uint256)', 'function allowance(address,address) view returns (uint256)']);
  if (!existsSync(join(tree, 'scripts/devnet.sh'))) refuse(`no scripts/devnet.sh in ${tree}`); findStore();
  for (const n of ALL) {
    const r = await call(n, 'GET', '/api/status', undefined, 15_000); if (r.status !== 200) refuse(`node${n} does not answer (${answer(r)})`);
    if (!String(r.json.chain?.chainId).endsWith(':31337')) refuse(`local devnet only: node${n} is on chain ${r.json.chain?.chainId}`);
    const t = await call(n, 'GET', '/api/settings/shared-memory-ttl'); if (!Number.isInteger(t.json.ttlMs)) refuse(`node${n} does not say its time limit for shares: ${answer(t)}`); before[n] = { ms: t.json.ttlMs, changed: false };
    if (n === N) say(`version ${r.json.version}, commit ${r.json.commit ?? '-'}; expect ${expectMode}; author node${N} (${nodes[N].config.nodeRole}, ${nodes[N].config.store.backend}); shares expire after ${TTL / 1000} s, before ${before[n].ms / DAY} days`);
  }
  await findContracts(); await measureInterval(); startGuard();
  changedConfig = true; await restartWith((c) => { c.chain.receiptTimeoutMs = RECEIPT_MS; }); say(`node${N} runs with receiptTimeoutMs ${RECEIPT_MS}`);
  const w = await call(N, 'GET', '/api/wallets'); wallets = w.json.wallets ?? []; if (!wallets.length) throw failed('wallets', w);
  await graph();
  const old = await Promise.all(wallets.map(async (x) => [x, await read(at.token, erc20, 'allowance', [x, at.lifecycle])])); allowancesBefore = old; await approve(wallets.map((x) => [x, ethers.MaxUint256]));
  await stageKept(); for (const a of [created, written, discarded, pulled, open]) await stage(a, a.first);
  const missing = (await Promise.all([created, written, discarded, pulled, open].map(async (a) => (await everywhere(a, 'shared-working-memory', a.first, 60_000)).map((x) => `${a.key} ${x}`)))).flat();
  check('the first shares', 'on every node', !missing.length, missing.join(', ') || `${publicOnes.length} shares on 6 nodes`);
  await openPublish(); await expireAll('the shares expire', publicOnes); await openRefused();
  await resume(); const since = Date.now(); await useAgain(); await shareNext(); await restoreTtl(); say(`node${N} has its time limit from before (it now also stands in its config.json)`);
  await openPublished(since); await nextArrives();
  if (fixed) for (const a of again) await shareAndPublish(a);
  for (const a of [secret, secret2]) try { await stagePrivate(a); } catch (e) { if (!(e instanceof CaseEnd)) throw e; notChecked.push(`${a.key}, private content only (${cut(e.message, 160)})`); say(`NOT CHECKED  ${a.key}: ${cut(e.message)}`); }
  const hidden = [secret, secret2].filter((a) => a.staged); if (!hidden.length) return;
  await expireAll('the private shares expire', hidden); await privateWhileExpired(); await restoreTtl();
  if (fixed && secret.staged) await privateSharedAgain();
}
main().then(() => finish(), (e) => { if (!(e instanceof Stopped)) return finish(cut(e.message, 500)); });
