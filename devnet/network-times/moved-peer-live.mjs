#!/usr/bin/env node
// moved-peer-live.mjs: how soon a node works again with another one that has moved to a new address, and what a node that is gone costs it. Node 22, no packages.
//
//   sudo is needed: only for a hosted Linux machine, with a fresh local network of six nodes (scripts/devnet.sh).
//   node moved-peer-live.mjs --tree <tree> --out <file.jsonl> [--minutes 24] [--gone 6]
//   node moved-peer-live.mjs result <file.jsonl>        the numbers as JSON, for table.mjs
//
// Every node gets a public address of its own on this machine (45.90.0.<n>), and announces only that one: nodes tell each other about public addresses only. Nodes 1 to 4
// are Cores, node 5 is A, an Edge behind a router with nodes 1 and 2 as its relays (nobody can open a connection to it). Node 6 is B, an Edge with a public address and
// no relay. B owns a private graph, A is its member. The Cores forget an address three minutes after it was last announced (usually an hour).
// moved    B stops and comes back at another address. A is never dialled by it. The old address is silent (as a computer that is off) or refuses (as one that runs something else).
//            asked   A is told to connect every 5 s: until it says yes, and how long each answer takes
//            used    nobody tells A anything: until A is connected, shows what B publishes, and B shows what A shares
// relayed  the same two with B behind a router, first at the relay node 1, then at node 2
// gone     B stops for --gone minutes, its address refuses in the first half, when the Cores still know it, and is silent in the second, when they have forgotten it: how long A's own calls take, how often A looks B up, and how often it dials B's address
// Lookups are read from node 5's log (it runs with DEBUG for the routing table), dials from a counter of the firewall. Runs only on a test chain (31337).
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const argv = process.argv.slice(2), arg = (n, d) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : d);
if (argv[0] === 'result') {
  const rows = readFileSync(argv[1], 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)), of = (kind) => rows.filter((r) => r.kind === kind);
  console.log(JSON.stringify({ versions: Object.fromEntries(of('node').map((r) => [r.name, `${r.version} ${String(r.commit).slice(0, 10)}`])), rounds: of('round'), calls: of('call'), traffic: of('traffic'), notes: of('note') })); process.exit(0);
}
const T0 = Date.now(), inv = T0.toString(36), tree = resolve(arg('tree')), dir = join(tree, '.devnet'), file = resolve(arg('out')), home = (n) => join(dir, `node${n}`);
const END = T0 + Number(arg('minutes', 24)) * 60_000, GONE = Number(arg('gone', 6)) * 60_000, A = 5, B = 6, CORES = [1, 2, 3, 4], MARK = 'urn:moved-peer:asset';
const secrets = new Set(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), secs = (ms) => Math.round(ms / 100) / 10;
const clean = (t) => { let s = String(t).replace(/\b0x[0-9a-f]{40}\b/gi, '<account>'); for (const k of secrets) s = s.split(k).join('<token>'); return s; };
const record = (kind, fields) => appendFileSync(file, `${clean(JSON.stringify({ at: new Date().toISOString(), kind, ...fields }))}\n`);
const say = (t) => console.log(`${((Date.now() - T0) / 1000).toFixed(0).padStart(5)} s  ${clean(t).replace(/\s+/g, ' ').slice(0, 500)}`);
const stop = (why) => { record('note', { text: String(why).slice(0, 300) }); console.log(`RESULT FAIL  ${clean(why).slice(0, 300)}`); process.exit(1); };
const until = async (ms, ask, every = 500) => { const end = Date.now() + ms; for (;;) { const v = await ask(); if (v || Date.now() > end) return v; await sleep(every); } };

// ── The machine: addresses and the firewall ─────────────────────────────────
if (process.platform !== 'linux') stop('only on a hosted Linux machine: it adds addresses and firewall rules');
const root = (...a) => execFileSync('sudo', ['-n', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const ip = (n) => `45.90.0.${n}`, addAddress = (n) => { try { root('ip', 'addr', 'add', `${ip(n)}/32`, 'dev', 'lo'); } catch (e) { if (!/exists|assigned/i.test(String(e.stderr))) throw e; } };
const rules = new Map(); // name -> what new connections to it get
function firewall() {
  root('iptables', '-F', 'MOVED');
  for (const { match, silent } of rules.values()) root('iptables', '-A', 'MOVED', '-p', 'tcp', ...match, ...(silent ? ['-j', 'DROP'] : ['-j', 'REJECT', '--reject-with', 'tcp-reset']));
}
/** New connections that the firewall turned away so far, for the rules whose match names this address. */
const turnedAway = (address) => root('iptables', '-nvxL', 'MOVED').split('\n').filter((l) => l.trim().split(/\s+/).includes(address)).reduce((sum, l) => sum + Number(l.trim().split(/\s+/)[0]), 0);

// ── The nodes ───────────────────────────────────────────────────────────────
const nodes = {};
for (const n of [...CORES, A, B]) {
  if (!existsSync(join(home(n), 'config.json'))) stop(`no node${n} in ${dir}`);
  const config = JSON.parse(readFileSync(join(home(n), 'config.json'), 'utf8')), token = readFileSync(join(home(n), 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim();
  secrets.add(token); nodes[n] = { n, port: config.apiPort, listen: config.listenPort, token, chain: config.chain?.rpcUrl };
}
async function call(n, method, route, body, ms = 60_000) {
  try {
    const res = await fetch(`http://127.0.0.1:${nodes[n].port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${nodes[n].token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw) ?? {}; } catch { /* raw says it */ }
    return { status: res.status, ok: res.ok && res.status !== 207, json, raw };
  } catch (e) { return { status: 0, ok: false, json: {}, raw: String(e.cause?.code ?? e.message) }; }
}
async function must(n, method, route, body, ms = 180_000) {
  let r; const end = Date.now() + 180_000;
  for (;;) {
    r = await call(n, method, route, body, ms); if (r.ok || (r.status === 207 && route.endsWith('/share'))) return r.json; // 207: saved, and not everybody has it yet
    if (![0, 429, 503].includes(r.status) || Date.now() > end) throw new Error(`node${n} ${method} ${route.split('/').slice(-2).join('/')}: HTTP ${r.status} ${r.raw.slice(0, 200)}`);
    await sleep(1_000);
  }
}
const answers = async (n) => (await call(n, 'GET', '/api/status', undefined, 5_000)).status === 200;
async function devnet(args, env = {}) {
  const child = spawn('bash', [join(tree, 'scripts/devnet.sh'), ...args.map(String)], { cwd: tree, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, ...env } });
  let out = ''; for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out = (out + d).slice(-2_000); });
  const code = await new Promise((r) => { child.on('exit', (c) => r(c ?? 1)); child.on('error', () => r(1)); });
  if (code !== 0) throw new Error(`devnet.sh ${args.join(' ')} ended with ${code}: ${out.split('\n').filter((l) => !/token|bearer/i.test(l)).join(' ').slice(-300)}`);
}
const settings = {}; // node -> what differs from the network's own config; devnet.sh applies it on every start
function set(n, more) { settings[n] = { ...settings[n], ...more }; writeFileSync(join(home(n), 'addnode-overrides.json'), JSON.stringify(settings[n])); }
const DEBUG = { DEBUG: 'libp2p:kad-dht:peer-routing,libp2p:kad-dht:network' };
async function halt(n) { await devnet(['stop-node', n]); if (!await until(60_000, async () => !await answers(n))) throw new Error(`node${n} did not stop`); }
/** Resolves when the node's API answers. */
async function start(n) {
  const ready = devnet(['start-node', n], n === A ? DEBUG : {}); let broke; ready.catch((e) => { broke = e; });
  if (!await until(240_000, () => answers(n), 250)) throw broke ?? new Error(`node${n} did not come back`);
  const at = Date.now(); nodes[n].ready = ready; return at;
}
const publicAddress = (n) => `/ip4/${ip(nodes[n].at ?? n)}/tcp/${nodes[n].listen}/p2p/${nodes[n].peerId}`;
const isConnected = async () => { const r = await call(A, 'GET', `/api/peer-info?peerId=${nodes[B].peerId}`, undefined, 15_000); return r.json.connected ? (r.json.transports ?? []).join('+') || 'yes' : ''; };

// ── Node 5's log ────────────────────────────────────────────────────────────
const logFile = join(home(A), 'daemon.log'), logEnd = () => (existsSync(logFile) ? statSync(logFile).size : 0);
function lookups(from) {
  const end = logEnd(), buffer = Buffer.alloc(Math.max(0, end - from)), fd = openSync(logFile, 'r'); try { readSync(fd, buffer, 0, buffer.length, from); } finally { closeSync(fd); }
  const id = nodes[B].peerId, out = { lookups: 0, kept: 0, asked: 0, refreshes: 0 };
  for (const l of buffer.toString('utf8').split('\n')) {
    if (l.includes('kad-dht:peer-routing')) { if (l.includes(`findPeer ${id}`)) out.lookups++; else if (l.includes('findPeerLocal found') && l.includes(id) && l.includes('in peer store')) out.kept++; }
    else if (l.includes('kad-dht:network') && /sending FIND_NODE to/.test(l)) out.asked++;
  }
  out.refreshes = out.lookups - out.kept; return out; // looked up without the kept answer, or with none to keep
}

// ── What the two do with each other ─────────────────────────────────────────
const graph = (cg, verb) => `/api/context-graph/${encodeURIComponent(cg)}/${verb}`, asset = (name, verb) => `/api/knowledge-assets/${encodeURIComponent(name)}/${verb}`;
const quads = (name) => Array.from({ length: 10 }, (_, k) => ({ subject: `urn:moved-peer:${inv}:${name}`, predicate: k ? `urn:moved-peer:p${k}` : MARK, object: `"${k ? `value ${k} of ` : ''}${name}"` }));
async function put(n, cg, name, publish) {
  await must(n, 'POST', asset(name, 'wm/write'), { contextGraphId: cg, quads: quads(name) }); await must(n, 'POST', asset(name, 'swm/share'), { contextGraphId: cg });
  if (!publish) return Date.now();
  if (!await until(240_000, async () => (await call(n, 'POST', asset(name, 'vm/publish'), { contextGraphId: cg }, 240_000)).json.status === 'confirmed', 3_000)) throw new Error(`node${n} could not publish ${name}`);
  return Date.now();
}
async function shows(n, cg, view, name) {
  const r = await call(n, 'POST', '/api/query', { contextGraphId: cg, view, sparql: `SELECT ?s WHERE { ?s <${MARK}> "${name}" }` }, 20_000);
  return r.status === 200 && (r.json.result?.bindings ?? []).length > 0;
}
/** One call of A, timed. */
async function timed(phase, what, method, route, body, ms = 120_000) {
  const from = Date.now(), r = await call(A, method, route, body, ms);
  record('call', { phase, what, seconds: secs(Date.now() - from), status: r.status, answer: r.ok ? undefined : String(r.json.code ?? r.json.error ?? r.raw).slice(0, 160) }); return r;
}
const connect = (phase) => timed(phase, 'connect', 'POST', '/api/connect', { peerId: nodes[B].peerId }, 60_000);

const PORTS = [10007, 10008, 10009]; let moves = 0;
/** B stops and comes back at an address nobody has seen it at. Returns when its API answers. */
async function move(silent, more = {}, route = {}) {
  const old = ip(nodes[B].at), at = 100 + ++moves, listen = PORTS[moves % PORTS.length];
  await halt(B); addAddress(at);
  // Every address that B had stays closed: a port comes round again, and B listens on all addresses.
  for (const [name, rule] of rules) if (name.startsWith('old')) rule.silent = false;
  rules.set(`old ${old}`, { match: ['-d', old], silent });
  if (route.relayed) rules.set('router', { match: ['--dport', String(listen)], silent }); else rules.delete('router');
  firewall(); nodes[B].at = at; nodes[B].listen = listen;
  set(B, { listenPort: listen, announceAddresses: route.relayed ? [] : [`/ip4/${ip(at)}/tcp/${listen}`], ...more });
  return start(B);
}
/** Until A and B are connected again and both have what the other shared: the next round starts from there. */
async function settle() {
  await nodes[B].ready.catch(() => undefined);
  if (!await isConnected()) for (const multiaddr of [publicAddress(B), `/ip4/${ip(2)}/tcp/${nodes[2].listen}/p2p/${nodes[2].peerId}/p2p-circuit/p2p/${nodes[B].peerId}`, `/ip4/${ip(1)}/tcp/${nodes[1].listen}/p2p/${nodes[1].peerId}/p2p-circuit/p2p/${nodes[B].peerId}`]) if ((await call(A, 'POST', '/api/connect', { multiaddr })).ok) break;
  if (!await until(30_000, isConnected)) record('note', { text: 'the two were not connected before the next round' });
  await sleep(10_000);
}
const time = (phase, minutes) => { if (Date.now() < END - minutes * 60_000) return true; record('note', { text: `no time left for: ${phase}` }); say(`no time left for: ${phase}`); return false; };

async function askedRound(phase, moved) {
  const log = logEnd(), at = await moved(), from = Date.now(); let connected, tries = 0, slowest = 0;
  if (!await until(60_000, async () => ((await call(B, 'GET', '/api/connections')).json.total ?? 0) >= 2)) record('note', { text: `${phase}: B found fewer than two nodes` });
  await sleep(5_000); const asked = Date.now();
  await until(90_000, async () => { const began = Date.now(), r = await connect(phase); tries++; slowest = Math.max(slowest, Date.now() - began); if (r.ok) connected = Date.now(); return r.ok; }, 5_000);
  const row = { phase, way: 'asked', connectedSeconds: connected ? secs(connected - asked) : null, tries, slowestAnswerSeconds: secs(slowest), over: await isConnected(), afterStartSeconds: secs(from - at), ...lookups(log) };
  record('round', row); say(`${phase}, A is told to connect: ${connected ? `${row.connectedSeconds} s, ${tries} tries` : 'NOT WITHIN 90 S'} (slowest answer ${row.slowestAnswerSeconds} s, ${row.refreshes} new lookups), over: ${row.over || '-'}`);
}
async function usedRound(phase, moved, cg) {
  const log = logEnd(), at = await moved(), tag = `${moves}-${phase.replace(/\W+/g, '-')}`, got = {}, CAP = 120_000, saved = {};
  const work = [put(B, cg, `v${tag}`, true).then((t) => { saved.published = t; }), put(A, cg, `s${tag}`, false).then((t) => { saved.shared = t; })].map((p) => p.catch((e) => record('note', { text: `${phase}: ${String(e.message).slice(0, 200)}` })));
  await until(CAP, async () => {
    if (!got.connected && await isConnected()) got.connected = Date.now();
    if (saved.published && !got.published && await shows(A, cg, 'verifiable-memory', `v${tag}`)) got.published = Date.now();
    if (saved.shared && !got.shared && await shows(B, cg, 'shared-working-memory', `s${tag}`)) got.shared = Date.now();
    return got.connected && got.published && got.shared;
  });
  await Promise.all(work); const since = (t, from) => (t && from ? secs(Math.max(0, t - from)) : null);
  const row = { phase, way: 'used', connectedSeconds: since(got.connected, at), publishedSeconds: since(got.published, saved.published), sharedSeconds: since(got.shared, saved.shared), over: await isConnected(), ...lookups(log) };
  record('round', row); say(`${phase}, nobody tells A: connected ${row.connectedSeconds ?? 'NOT WITHIN 120 S'} s after B's start, A shows B's asset ${row.publishedSeconds ?? 'NOT IN TIME'} s after its confirmation, B shows A's share after ${row.sharedSeconds ?? 'NOT IN TIME'} s (${row.refreshes} new lookups)`);
}

async function main() {
  const status = await call(A, 'GET', '/api/status'); if (!/31337$/.test(String(status.json.chain?.chainId ?? ''))) stop('not on a test chain');
  for (const n of [...CORES, A, B]) { const who = await must(n, 'GET', '/api/agent/identity'); Object.assign(nodes[n], { address: who.agentAddress, peerId: who.peerId }); }
  try { root('iptables', '-N', 'MOVED'); root('iptables', '-I', 'INPUT', '-p', 'tcp', '--syn', '-j', 'MOVED'); for (const n of [...CORES, A]) addAddress(n); addAddress(100); } catch (e) { stop(`no addresses or firewall rules on this machine: ${String(e.stderr || e.message).slice(0, 200)}`); }
  nodes[B].at = 100;
  // The Cores first, so that the two Edges find them at their new addresses.
  const relay = (n) => `/ip4/${ip(n)}/tcp/${nodes[n].listen}/p2p/${nodes[n].peerId}`;
  for (const n of CORES) set(n, { relay: 'none', announceAddresses: [`/ip4/${ip(n)}/tcp/${nodes[n].listen}`], network: { peerStoreMaxAddressAgeMs: 180_000 } });
  set(A, { relay: relay(1), preferredRelays: [relay(2)] }); set(B, { relay: 'none', announceAddresses: [`/ip4/${ip(100)}/tcp/${nodes[B].listen}`] });
  rules.set('A', { match: ['--dport', String(nodes[A].listen)], silent: false }); firewall();
  await halt(A); await halt(B); for (const n of CORES) { await halt(n); await start(n); await nodes[n].ready; }
  await start(A); await nodes[A].ready; await start(B); await nodes[B].ready;
  for (const n of [A, B]) { const s = (await call(n, 'GET', '/api/status')).json; record('node', { name: `node${n}`, version: s.version, commit: s.commit }); }
  await until(60_000, async () => ((await call(A, 'GET', '/api/connections')).json.total ?? 0) >= 4);
  setInterval(() => { fetch(nodes[A].chain, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"evm_mine","params":[]}' }).catch(() => undefined); }, 5_000).unref(); // a real chain goes on by itself

  const cg = `${nodes[B].address}/moved-${inv}`, own = `${nodes[A].address}/own-${inv}`;
  await must(B, 'POST', '/api/context-graph/create', { id: cg, name: 'moved', description: 'a node that moves', accessPolicy: 1, publishPolicy: 0, allowedAgents: [nodes[B].address], participantAgents: [], register: true }, 600_000);
  await must(A, 'POST', '/api/context-graph/create', { id: own, name: 'own', description: 'a graph of its own', accessPolicy: 0, publishPolicy: 1, register: true }, 600_000);
  await must(B, 'PUT', graph(cg, 'join-policy'), { mode: 'open', maxMembers: 8, maxApprovalsPerHour: 20, acknowledgeOpenEnrollment: true });
  await must(A, 'POST', '/api/connect', { multiaddr: publicAddress(B) });
  const { delegation } = await must(A, 'POST', graph(cg, 'sign-join'), {});
  await must(A, 'POST', graph(cg, 'request-join'), { delegation, curatorPeerId: nodes[B].peerId, agentName: 'member' }, 300_000);
  await must(A, 'POST', '/api/context-graph/subscribe', { contextGraphId: cg, includeSharedMemory: true });
  await put(B, cg, 'v0', true); await put(A, cg, 's0', false);
  if (!await until(180_000, async () => await shows(A, cg, 'verifiable-memory', 'v0') && await shows(B, cg, 'shared-working-memory', 's0'), 1_000)) throw new Error('A and B do not exchange anything before the first move');
  say(`ready: A over ${await isConnected()}, version ${status.json.version}`); await sleep(5_000);

  let done = 0; const all = [];
  const round = async (name, minutes, run) => { all.push(name); if (!time(name, minutes)) return; try { await run(); done++; } catch (e) { record('note', { text: `${name}: ${String(e.message).slice(0, 300)}` }); say(`${name}: ${e.message}`); } };
  const LATER = GONE / 60_000 + 1; // kept for the last part
  for (const silent of [true, false]) {
    const phase = `moved, old address ${silent ? 'silent' : 'refuses'}`;
    await round(`${phase}, asked`, LATER + 2, async () => { await askedRound(phase, () => move(silent)); await settle(); });
    await round(`${phase}, used`, LATER + 2, async () => { await usedRound(phase, () => move(silent), cg); await settle(); });
  }
  const behind = (n) => ({ relay: relay(n), preferredRelays: [] });
  await round('relayed, asked', LATER + 3, async () => { await move(true, behind(1), { relayed: true }); await settle(); await askedRound('relayed, from relay 1 to 2', () => move(true, behind(2), { relayed: true })); await settle(); });
  await round('relayed, used', LATER + 2, async () => { await usedRound('relayed, from relay 2 to 1', () => move(true, behind(1), { relayed: true }), cg); await settle(); });

  await round('gone', 3, async () => {
    // Back at a public address first: that is the one A and the Cores keep.
    await move(true, { relay: 'none', preferredRelays: [] }); await settle(); await halt(B);
    const began = Date.now(), ends = Math.min(began + GONE, END - 30_000), half = began + (ends - began) / 2; let i = 0;
    for (const [silent, end] of [[false, half], [true, ends]]) {
      rules.set(`old ${ip(nodes[B].at)}`, { match: ['-d', ip(nodes[B].at)], silent }); firewall();
      const phase = `gone, ${silent ? 'silent' : 'refuses'}`, log = logEnd(), from = Date.now();
      while (Date.now() < end) {
        const next = Date.now() + 20_000, name = `g${++i}`;
        for (const [g, what] of [[cg, 'share into the graph of the node that is gone'], [own, 'share into its own graph']]) { await call(A, 'POST', asset(name, 'wm/write'), { contextGraphId: g, quads: quads(name) }); await timed(phase, what, 'POST', asset(name, 'swm/share'), { contextGraphId: g }); }
        await timed(phase, 'publish into its own graph', 'POST', asset(name, 'vm/publish'), { contextGraphId: own }, 240_000);
        await timed(phase, 'catch-up of the graph', 'POST', '/api/shared-memory/catchup', { contextGraphId: cg, includeDurable: true });
        await connect(phase); await sleep(Math.max(0, next - Date.now()));
      }
      // Without an answer the system repeats an attempt after 1, 3 and 7 s: only in the refusing half is a packet a dial.
      const row = { phase, minutes: Math.round((Date.now() - from) / 6_000) / 10, packets: turnedAway(ip(nodes[B].at)), ...lookups(log) };
      record('traffic', row); say(`${phase}, ${row.minutes} min: ${row.lookups} lookups of B, ${row.refreshes} of them new, ${row.asked} questions to other nodes, ${row.packets} packets to its address`);
    }
  });
  console.log(done === all.length ? `RESULT PASS  ${done} parts in ${((Date.now() - T0) / 60_000).toFixed(1)} minutes` : `RESULT FAIL  ${done} of ${all.length} parts in ${((Date.now() - T0) / 60_000).toFixed(1)} minutes`);
  process.exit(done === all.length ? 0 : 1);
}
main().catch((e) => stop(e.message));
