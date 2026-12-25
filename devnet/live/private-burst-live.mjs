// private-burst-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect old|fixed] [--publisher 5|2|1] [--limited 6|3|0]
//                        [--count 40] [--minutes 5] [--rpc-limit 25] [--rpc-delay 0]
// Local devnet only (member-after-burst): how soon do the members of a private graph hold assets that were published in a quick row?
// The publisher's node (5, an Edge) makes a private graph with two members: node 6 (an Edge) and node 3 (a Core, Blazegraph). It publishes two bursts of
// 40 assets directly (create, share, vm/publish), three at a time, without waiting for the members; the second starts right after the first.
// Every 10 s each member's own API is asked which of the assets it holds as published.
//   --expect fixed   PASS when both members hold all assets within 5 minutes after the last publish (--minutes); the script ends as soon as they do
//   --expect old     only reports the numbers, and looks for up to 10 minutes after the last publish; FAIL only when the network or a publish does not work
// The three causes, counted for each member from the first burst on:
//   1 a transfer that is refused because the publisher's store changed: "exact-graph plan expired" in the publisher's log (by the member that asked),
//     "The stream has been reset" in the member's log (it does not name the graph or the reason)
//   2 nodes without the assets that were asked: "VM exact fetch ... disposition=clean-absent" in the member's log
//   3 an RPC endpoint with a request limit: one member (--limited, node 6; 0 for none) reads the chain through a small proxy in this script, on 127.0.0.1.
//     While the bursts and the wait run it answers HTTP 429 above 25 requests within a second. It counts what it refused, and which of those requests
//     came again unchanged and were answered. "Pinned" are reads at one block hash, as the check of a new list of assets makes them. In the member's log:
//     "RFC-64 catalog reconciliation failed ... cause=rpc-unavailable", a list that was thrown away for it.
//     The local chain answers within milliseconds, so the limit is met sooner than on a public endpoint; --rpc-delay MS makes every answer slower.
// The limited member is stopped and started twice (chain.rpcUrl, and rpcUrls if it has them). At the end, after an error and after Ctrl-C too, it has its
// settings back. After a kill -9 it has not: its config.json then names a proxy that is gone.
// Usually 8 to 12 minutes with --expect fixed, up to 20 with old; the test stops itself after 21, putting things back takes at most 4 more.
import { spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? undefined : process.argv[i + 1]; };
const T0 = Date.now(), run = T0.toString(36), LIMIT = 21 * 60_000, CLEANUP_LIMIT = 4 * 60_000;
const expectMode = arg('expect') ?? 'fixed', fixed = expectMode === 'fixed', P = Number(arg('publisher') ?? 5), L = Number(arg('limited') ?? 6), MEMBERS = [6, 3];
const COUNT = Number(arg('count') ?? 40), LANES = 3, WITHIN = Number(arg('minutes') ?? 5) * 60_000, RPC_LIMIT = Number(arg('rpc-limit') ?? 25), RPC_DELAY = Number(arg('rpc-delay') ?? 0);
const WATCH = 2 * WITHIN, MARKS = [1, 2, 3, 5, 10], ALL = [1, 2, 3, 4, 5, 6], ROWS = 30; // the burst on the test network had 20 to 50 statements per asset

// ── Output, stop and limits ─────────────────────────────────────────────────
process.stdout.on('error', () => {});
const secrets = new Set(), wrong = [], cleaning = new AsyncLocalStorage(); const notes = []; let over = false, checks = 0, ending;
class Stopped extends Error {}
const alive = () => { if (over && !cleaning.getStore()) throw new Stopped('stopped'); };
const say = (text) => { let t = String(text); for (const k of secrets) t = t.split(k).join('<token>'); console.log(`${((Date.now() - T0) / 1000).toFixed(0).padStart(5)} s  ${t}`); };
const cut = (t, n = 260) => { const s = String(t ?? '').replace(/\s+/g, ' '); return s.length > n ? `${s.slice(0, n)}…` : s; };
/** One line per check. `why` (a part of the answer or a log line) is added when it is wrong. */
function check(what, expected, ok, got, why) {
  checks++; if (!ok) wrong.push(what);
  say(`${ok ? 'ok   ' : 'WRONG'}  ${what}: expected ${expected}; got ${got}${!ok && why ? ` | ${cut(why)}` : ''}`); return ok;
}
const sleep = async (ms) => { alive(); await new Promise((r) => setTimeout(r, ms)); alive(); };
/** Asks until the answer is truthy or `ms` are over; returns the last answer. */
async function until(ms, ask, every = 1_000) { const end = Date.now() + ms; for (;;) { const v = await ask(); if (v || Date.now() > end) return v; await sleep(every); } }
function finish(why) {
  ending ??= (async () => {
    over = true;
    const hard = setTimeout(() => { console.log(`RESULT FAIL  ${why ?? ''} and putting the network back took more than ${CLEANUP_LIMIT / 60_000} minutes; node${L} needs a look`); process.exit(1); }, CLEANUP_LIMIT);
    let left; try { left = await cleaning.run(true, cleanup); } catch (e) { left = [e.message]; }
    clearTimeout(hard);
    const bad = [...(why ? [why] : []), ...(wrong.length ? [`${wrong.length} of ${checks} checks wrong: ${wrong.join('; ')}`] : []), ...left.map((l) => `not put back: ${l}`)];
    say(`RESULT ${bad.length ? `FAIL  ${bad.join(' | ')}` : `PASS  ${checks} checks as expected`} (expect ${expectMode}, publisher node${P}, ${L ? `node${L} behind the limited endpoint` : 'no limited endpoint'})${notes.length ? ` | ${notes.join('; ')}` : ''}`);
    process.exit(bad.length ? 1 : 0);
  })();
  return ending;
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { say(ending ? `${s}: already putting the network back` : `${s}: putting the network back`); void finish(`stopped by ${s}`); });
for (const s of ['uncaughtException', 'unhandledRejection']) process.on(s, (e) => { if (!(e instanceof Stopped)) void finish(`stopped: ${cut(e?.message ?? e)}`); });
const refuse = (why) => { say(`RESULT FAIL  ${why}`); process.exit(1); };

// ── The network, read from its own files: 127.0.0.1 only ────────────────────
if (!arg('devnet') || !arg('tree') || !['old', 'fixed'].includes(expectMode) || ![1, 2, 5].includes(P) || ![0, ...MEMBERS].includes(L) || !(COUNT >= 1 && COUNT <= 60) || !(WITHIN > 0 && WITHIN <= 300_000) || !(RPC_LIMIT >= 1) || !(RPC_DELAY >= 0)) {
  refuse('usage: node private-burst-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect old|fixed] [--publisher 5|2|1] [--limited 6|3|0] [--count 1..60] [--minutes up to 5]');
}
const dir = resolve(arg('devnet')), tree = resolve(arg('tree')), home = (n) => join(dir, `node${n}`), configFile = (n) => join(home(n), 'config.json'), logFile = (n) => join(home(n), 'daemon.log');
const readConfig = (n) => JSON.parse(readFileSync(configFile(n), 'utf8'));
const nodes = {};
function learn(n) {
  const config = readConfig(n), token = readFileSync(join(home(n), 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim();
  secrets.add(token);
  for (const u of JSON.stringify([config.chain, config.store]).match(/\b(?:https?|wss?):\/\/[^"\s]+/g) ?? []) if (new URL(u).hostname !== '127.0.0.1') throw new Error(`local devnet only: node${n} names ${new URL(u).hostname}`);
  if (!config.chain?.rpcUrl || !config.chain?.hubAddress || !Number.isInteger(config.apiPort)) throw new Error(`node${n} names no chain or no API port in its config.json`);
  // The member's own agent asks and joins; the devnet keeps its token beside the node's.
  const agent = existsSync(join(home(n), 'agent-keystore.json')) ? Object.values(JSON.parse(readFileSync(join(home(n), 'agent-keystore.json'), 'utf8'))).find((e) => typeof e?.authToken === 'string')?.authToken : undefined;
  if (agent) secrets.add(agent);
  nodes[n] = { token, agent, port: config.apiPort, listenPort: config.listenPort, config };
}
try { ALL.forEach(learn); } catch (e) { refuse(cut(e.message)); }
const rpcUrl = nodes[1].config.chain.rpcUrl;

// ── Calls ───────────────────────────────────────────────────────────────────
async function call(n, method, route, body, ms = 60_000, token = nodes[n].token) {
  alive();
  try {
    const res = await fetch(`http://127.0.0.1:${nodes[n].port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw) ?? {}; } catch { /* not JSON: raw says it */ }
    return { status: res.status, json, raw };
  } catch (e) { return { status: 0, json: {}, raw: String(e.cause?.code ?? e.message) }; }
}
const good = (r) => r.status >= 200 && r.status < 300 && r.status !== 207;
const failed = (what, r) => new Error(`${what}: HTTP ${r.status} ${cut(r.raw)}`);
let rpcId = 0;
async function rpc(method, params = []) {
  alive();
  const res = await fetch(rpcUrl, { method: 'POST', signal: AbortSignal.timeout(15_000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
  const json = await res.json(); if (json.error) throw new Error(`${method}: ${cut(json.error.message)}`); return json.result;
}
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

const enc = encodeURIComponent, median = (l) => [...l].sort((a, b) => a - b)[l.length >> 1], secs = (ms) => `${(ms / 1000).toFixed(0)} s`;

// ── The limited endpoint: passes everything on, refuses above the limit ─────
const proxy = { server: undefined, port: 0, limiting: false, asked: 0, refused: 0, passed: [], kinds: { pinned: { refused: 0, requests: 0, wentOn: 0 }, other: { refused: 0, requests: 0, wentOn: 0 } }, waiting: new Map() };
/** The same request again has another id, so it is known by its method and parameters. A read at a block hash names it (EIP-1898). */
function keyOf(body) {
  try { const list = [JSON.parse(body)].flat(); return { key: JSON.stringify(list.map((x) => [x.method, x.params])), kind: list.some((x) => (x.params ?? []).some((p) => p && typeof p === 'object' && !Array.isArray(p) && p.blockHash && p.requireCanonical !== undefined)) ? 'pinned' : 'other', weight: list.length }; }
  catch { return { key: body, kind: 'other', weight: 1 }; }
}
function startProxy() {
  proxy.server = http.createServer((req, res) => {
    const parts = []; req.on('data', (d) => parts.push(d)); req.on('error', () => {});
    req.on('end', async () => {
      const body = Buffer.concat(parts).toString('utf8'), { key, kind, weight } = keyOf(body), now = Date.now(), count = proxy.kinds[kind];
      while (proxy.passed.length && proxy.passed[0] <= now - 1_000) proxy.passed.shift();
      if (proxy.limiting) {
        proxy.asked++;
        if (proxy.passed.length + weight > RPC_LIMIT && proxy.passed.length) {
          proxy.refused++; count.refused++; if (!proxy.waiting.has(key)) { count.requests++; proxy.waiting.set(key, kind); }
          res.writeHead(429, { 'content-type': 'application/json' }); return res.end('{"jsonrpc":"2.0","id":null,"error":{"code":429,"message":"Too Many Requests"}}');
        }
        if (proxy.waiting.delete(key)) count.wentOn++;
      }
      for (let i = 0; i < weight; i++) proxy.passed.push(now);
      try {
        if (RPC_DELAY) await new Promise((r) => setTimeout(r, RPC_DELAY));
        const up = await fetch(rpcUrl, { method: req.method, signal: AbortSignal.timeout(60_000), headers: { 'content-type': 'application/json' }, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body });
        const text = await up.text(); res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' }); res.end(text);
      } catch { res.writeHead(502, { 'content-type': 'application/json' }); res.end('{"error":"the chain does not answer"}'); }
    });
  });
  return new Promise((done, fail) => { proxy.server.on('error', fail); proxy.server.listen(0, '127.0.0.1', () => { proxy.port = proxy.server.address().port; done(); }); });
}
let changedConfig = false;
async function restartWith(change) {
  await devnet(['stop-node', L]); const c = readConfig(L); change(c); writeFileSync(configFile(L), `${JSON.stringify(c, null, 2)}\n`); await devnet(['start-node', L]);
  if (!await until(90_000, async () => (await call(L, 'GET', '/api/status', undefined, 5_000)).status === 200)) throw new Error(`node${L} does not answer after its start; see node${L}/daemon.log`);
}

// ── The private graph and its members ───────────────────────────────────────
const who = {}; let cg;
const asMember = (n, method, route, body, ms) => call(n, method, route, body, ms, nodes[n].agent);
async function graph() {
  for (const n of [P, ...MEMBERS]) { const r = await call(n, 'GET', '/api/agent/identity'); if (!r.json.agentAddress || !r.json.peerId) throw failed(`node${n} does not say who it is`, r); who[n] = r.json; if (n !== P && !nodes[n].agent) throw new Error(`node${n} has no agent of its own in agent-keystore.json`); }
  const id = `${who[P].agentAddress}/private-burst-${run}`; let r;
  for (let i = 0; i < 5; i++) { r = await call(P, 'POST', '/api/context-graph/create', { id, name: `private burst ${run}`, accessPolicy: 1, publishPolicy: 0, register: true, allowedAgents: [P, ...MEMBERS].map((n) => who[n].agentAddress) }, 180_000); if (!(r.status === 503 && r.json.retryable)) break; await sleep(3_000); }
  cg = r.json.created ?? r.json.contextGraphId; if (!good(r) || cg !== id || r.json.registered === false) throw failed('create the graph', r);
  const address = readFileSync(join(home(P), 'multiaddr'), 'utf8').trim(); if (!address.startsWith('/ip4/127.0.0.1/')) throw new Error(`local devnet only: node${P} is not at 127.0.0.1`);
  await Promise.all(MEMBERS.map(async (n) => {
    const route = `/api/context-graph/${enc(cg)}`; let last;
    await until(60_000, async () => (await call(n, 'POST', '/api/connect', { multiaddr: address })).json.connected === true, 2_000);
    const signed = await asMember(n, 'POST', `${route}/sign-join`, {}); if (!signed.json.delegation) throw failed(`node${n} could not sign its request to join`, signed);
    if (!await until(120_000, async () => { last = await asMember(n, 'POST', `${route}/request-join`, { delegation: signed.json.delegation, curatorPeerId: who[P].peerId, agentName: `node${n}` }, 120_000); return ['approved', 'already-member'].includes(last.json.status); }, 5_000)) throw failed(`node${n} did not become a member`, last);
    if (!await until(120_000, async () => { last = await asMember(n, 'GET', `${route}/participants`); return (last.json.allowedAgents ?? []).some((a) => String(a).toLowerCase() === who[n].agentAddress.toLowerCase()); }, 2_000)) throw failed(`node${n} does not find itself among the members`, last);
    if (!await until(90_000, async () => { last = await asMember(n, 'POST', '/api/subscribe', { contextGraphId: cg, includeSharedMemory: true }, 120_000); return good(last) || last.status === 409; }, 3_000)) throw failed(`node${n} could not subscribe`, last);
  }));
  say(`private graph ${cg}: curator and publisher node${P}, members node${MEMBERS.join(' and node')}`);
}

// ── Publishing, and what the members hold ───────────────────────────────────
const MARK = 'urn:private-burst:asset', published = new Map(); // name → when its publish was confirmed
const quadsOf = (name) => { const s = `urn:private-burst:${run}:${name}`; return [{ subject: s, predicate: MARK, object: `"${name}"` }, ...Array.from({ length: ROWS - 1 }, (_, i) => ({ subject: s, predicate: `urn:private-burst:p${i}`, object: `"value ${i} of ${name} ${run}"` }))]; };
async function publishOne(name) {
  let r = await call(P, 'POST', '/api/knowledge-assets', { contextGraphId: cg, name, quads: quadsOf(name), alsoShareSwm: true }, 120_000), made = r.status === 201 || r.status === 207;
  for (let i = 0; i < 30 && !good(r) && (r.status === 207 || (r.status === 503 && r.json.retryable)); i++) {
    await sleep(1_000); r = made ? await call(P, 'POST', `/api/knowledge-assets/${enc(name)}/swm/share`, { contextGraphId: cg }, 120_000) : await call(P, 'POST', '/api/knowledge-assets', { contextGraphId: cg, name, quads: quadsOf(name), alsoShareSwm: true }, 120_000);
    made ||= r.status === 201 || r.status === 207;
  }
  if (!good(r)) return `${name}, share: ${answer(r)} ${cut(r.raw, 120)}`;
  for (let i = 0; i < 6; i++) {
    r = await call(P, 'POST', `/api/knowledge-assets/${enc(name)}/vm/publish`, { contextGraphId: cg }, 180_000);
    if (r.status === 200 && r.json.status === 'confirmed') { published.set(name, Date.now()); return undefined; } await sleep(3_000);
  }
  return `${name}, publish: ${answer(r)} ${cut(r.raw, 120)}`;
}
async function burst(number) {
  const names = Array.from({ length: COUNT }, (_, i) => `b${number}-${String(i + 1).padStart(2, '0')}`), todo = [...names], bad = [], from = Date.now();
  await Promise.all(Array.from({ length: LANES }, async () => { for (let n; (n = todo.shift());) { const e = await publishOne(n); if (e) bad.push(e); } }));
  const last = Math.max(from, ...names.map((n) => published.get(n) ?? 0));
  check(`burst ${number}`, `${COUNT} assets published`, !bad.length, `${COUNT - bad.length} in ${secs(last - from)}`, bad.join(' | ')); return { names: names.filter((x) => published.has(x)), from, last }; // the members can only get what was published
}
const held = {}, trouble = {}; // node → Map(name → first seen as published)
async function ask(n) {
  // The graph names of published assets contain "/_verifiable_memory/"; the shared copies are in other graphs.
  const r = await asMember(n, 'POST', '/api/query', { contextGraphId: cg, includeContextGraphPartitions: true, sparql: `SELECT DISTINCT ?o WHERE { GRAPH ?g { ?s <${MARK}> ?o } FILTER(CONTAINS(STR(?g), "/_verifiable_memory/")) }` }, 60_000);
  if (r.status !== 200 || !Array.isArray(r.json.result?.bindings)) { trouble[n] = `${answer(r)} ${cut(r.raw, 120)}`; return false; }
  const now = Date.now(), names = new Set(r.json.result.bindings.map((b) => String(b.o?.value ?? b.o).replace(/^"(.*?)"(\^\^.*|@.*)?$/s, '$1'))); trouble[n] = undefined;
  for (const x of names) if (!held[n].has(x)) held[n].set(x, now);
  for (const x of held[n].keys()) if (!names.has(x)) { say(`node${n} no longer holds ${x}`); held[n].delete(x); } return true;
}
const samples = []; // { t, [node]: number held }
const ofBursts = (n) => [...held[n].keys()].filter((x) => /^b\d-/.test(x)).length;
const complete = (n, names) => names.every((x) => held[n].has(x));
async function look() { await Promise.all(MEMBERS.map(ask)); samples.push({ t: Date.now(), ...Object.fromEntries(MEMBERS.map((n) => [n, ofBursts(n)])) }); }

// ── The report ──────────────────────────────────────────────────────────────
const store = (n) => nodes[n].config.store?.backend ?? '?', title = (n) => `node${n} (${nodes[n].config.nodeRole}, ${store(n)}${n === L ? ', limited endpoint' : ''})`;
function report(bursts, from) {
  const names = bursts.flatMap((b) => b.names), last = Math.max(...bursts.map((b) => b.last));
  const allAt = (n, list) => (complete(n, list) ? Math.max(...list.map((x) => held[n].get(x))) : undefined);
  const at = (n, t) => samples.filter((s) => s.t <= t).at(-1)?.[n] ?? 0;
  for (const n of MEMBERS) {
    const done = allAt(n, names), ended = samples.at(-1).t + 1_000, delays = names.filter((x) => published.has(x) && held[n].has(x)).map((x) => Math.max(0, held[n].get(x) - published.get(x)));
    say(`HELD   ${title(n)}, of ${names.length}: ${at(n, last)} at the last publish; ${MARKS.map((m) => `${m} min: ${last + m * 60_000 <= ended ? at(n, last + m * 60_000) : done ? `${names.length} (all earlier)` : '-'}`).join(', ')}; all after ${done ? secs(Math.max(0, done - last)) : `never (${ofBursts(n)} when the script stopped looking)`}`);
    say(`       ${bursts.map((b, i) => { const d = allAt(n, b.names); return `burst ${i + 1} all ${d ? `${secs(Math.max(0, d - b.last))} after its last publish` : 'never'}`; }).join(', ')}; from publish to member: median ${delays.length ? secs(median(delays)) : '-'}, longest ${delays.length ? secs(Math.max(...delays)) : '-'} (looked every 10 s)`);
  }
  for (const n of MEMBERS) {
    const mine = inLog(n, /./, from[n]), short = who[n].peerId.slice(-8), fetches = mine.filter((l) => l.includes(`VM exact fetch for "${cg}" from`));
    const refused = inLog(P, /handler error on \S+\/sync from .*exact-graph plan expired/, from[P]).filter((l) => l.includes(`from ${short}`)).length;
    const kinds = {}, without = new Set(); for (const l of fetches) { const d = /disposition=([\w-]+)/.exec(l)?.[1] ?? 'failed'; kinds[d] = (kinds[d] ?? 0) + 1; if (d === 'clean-absent') without.add(/ from (\S+?):/.exec(l)?.[1]); }
    say(`CAUSES node${n}: 1 transfers refused by the publisher after a store change ${refused}, "stream has been reset" in its own log ${mine.filter((l) => l.includes('The stream has been reset')).length}; 2 of ${fetches.length} fetches, ${kinds['clean-absent'] ?? 0} went to a node without the assets (${without.size} nodes), others ${JSON.stringify({ ...kinds, 'clean-absent': undefined })}; 3 lists thrown away because the chain was not read ${mine.filter((l) => l.includes('RFC-64 catalog reconciliation failed') && l.includes('cause=rpc-unavailable')).length}`);
  }
  if (L) {
    const { pinned, other } = proxy.kinds, text = (k) => `${k.requests} requests refused (${k.refused} times), ${k.wentOn} of them asked again and answered`;
    say(`CHAIN  node${L}: ${proxy.asked} requests, ${proxy.refused} refused with 429 (above ${RPC_LIMIT} within a second); pinned: ${text(pinned)}; others: ${text(other)}`);
    if (!pinned.refused) notes.push(`no pinned read was refused, so the third cause did not occur in this run`);
  }
  return Object.fromEntries(MEMBERS.map((n) => [n, { done: allAt(n, names), last }]));
}

async function cleanup() {
  const left = [];
  for (const job of [...running]) { try { process.kill(-job.child.pid, 'SIGTERM'); } catch { /* gone */ } await Promise.race([job.done, new Promise((r) => setTimeout(r, 10_000))]); }
  proxy.limiting = false;
  if (changedConfig) try {
    const o = nodes[L].config.chain;
    await restartWith((c) => { c.chain.rpcUrl = o.rpcUrl; if (o.rpcUrls === undefined) delete c.chain.rpcUrls; else c.chain.rpcUrls = o.rpcUrls; }); say(`node${L} has its settings back and runs`);
  } catch (e) { left.push(`settings of node${L} (${cut(e.message)})`); say(`NOT PUT BACK  settings of node${L}: ${cut(e.message)}`); }
  proxy.server?.close(); proxy.server?.closeAllConnections(); return left;
}

setTimeout(() => void finish(`not done after ${LIMIT / 60_000} minutes`), LIMIT);
async function main() {
  if (Number(await rpc('eth_chainId')) !== 31337) refuse(`local devnet only: ${rpcUrl} is another chain`);
  if (!existsSync(join(tree, 'scripts/devnet.sh'))) refuse(`no scripts/devnet.sh in ${tree}`);
  for (const n of ALL) {
    const r = await call(n, 'GET', '/api/status', undefined, 15_000); if (r.status !== 200) refuse(`node${n} does not answer (${answer(r)})`);
    if (!String(r.json.chain?.chainId).endsWith(':31337')) refuse(`local devnet only: node${n} is on chain ${r.json.chain?.chainId}`);
    if (n === P) say(`version ${r.json.version}, commit ${r.json.commit ?? '-'}; expect ${expectMode}; publisher ${title(P)}, members ${MEMBERS.map(title).join(' and ')}`);
  }
  if (L) {
    await startProxy(); changedConfig = true;
    await restartWith((c) => { const own = `http://127.0.0.1:${proxy.port}`; c.chain.rpcUrl = own; if (Array.isArray(c.chain.rpcUrls)) c.chain.rpcUrls = c.chain.rpcUrls.map(() => own); });
    say(`node${L} reads the chain through the proxy (no limit yet)`);
  }
  await graph(); for (const n of MEMBERS) held[n] = new Map();
  const wrongFirst = await publishOne('first'); if (wrongFirst) throw new Error(`an ordinary publish does not work: ${wrongFirst}`);
  const t = Date.now(); await until(180_000, async () => { await Promise.all(MEMBERS.map(ask)); return MEMBERS.every((n) => held[n].has('first')); }, 1_000);
  const late = MEMBERS.filter((n) => !held[n].has('first')), saw = `${MEMBERS.map((n) => `node${n} ${held[n].has('first') ? secs(held[n].get('first') - t) : `never${trouble[n] ? ` (${trouble[n]})` : ''}`}`).join(', ')}`;
  if (fixed) { if (!check('a single asset before the bursts', 'on both members within 180 s', !late.length, saw)) throw new Error('the members get nothing, so the bursts would show nothing'); } else say(`seen   a single asset before the bursts: ${saw}`);

  const from = Object.fromEntries(ALL.map((n) => [n, logSize(n)])); proxy.limiting = true; const bursts = []; let publishing = true;
  const watching = (async () => {
    for (let end = Infinity; ;) {
      const started = Date.now(); await look(); const now = samples.at(-1);
      say(`held   ${MEMBERS.map((n) => `node${n} ${now[n]}${trouble[n] ? ` (no answer: ${trouble[n]})` : ''}`).join(', ')} of ${[...published.keys()].filter((x) => x !== 'first').length} published${L ? `; endpoint refused ${proxy.refused}` : ''}`);
      if (!publishing) { end = Math.max(...bursts.map((b) => b.last)) + WATCH; if (MEMBERS.every((n) => complete(n, bursts.flatMap((b) => b.names))) || Date.now() >= end) return; }
      await sleep(Math.max(500, Math.min(10_000, end - Date.now()) - (Date.now() - started)));
    }
  })(); watching.catch(() => {});
  bursts.push(await burst(1)); await Promise.all(MEMBERS.map(ask));
  const missing = MEMBERS.map((n) => COUNT - bursts[0].names.filter((x) => held[n].has(x)).length);
  say(`the second burst starts; of the first, ${MEMBERS.map((n, i) => `node${n} still lacks ${missing[i]}`).join(', ')}`); if (!missing.some(Boolean)) notes.push('both members had caught up with the first burst before the second one began');
  bursts.push(await burst(2)); publishing = false; await watching; proxy.limiting = false;
  const result = report(bursts, from);
  if (fixed) for (const n of MEMBERS) { const { done, last } = result[n]; check(`${title(n)}`, `all ${bursts.flatMap((b) => b.names).length} assets as published within ${WITHIN / 60_000} min after the last publish`, done !== undefined && done - last <= WITHIN, done ? `all after ${secs(Math.max(0, done - last))}` : `${ofBursts(n)} after ${secs(samples.at(-1).t - last)}`, trouble[n] ?? inLog(n, /VM exact (fetch|recovery)|catalog reconciliation failed/, from[n]).at(-1)); }
}
main().then(() => finish(), (e) => { if (!(e instanceof Stopped)) return finish(cut(e.message, 500)); });
