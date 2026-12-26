#!/usr/bin/env node
// edge-kpis.mjs: what users of a DKG node notice, measured from Edge nodes on this computer, so that two versions can be compared. Node 22, no packages.
//
//   node edge-kpis.mjs --label <name> --out <folder> --a <port>,<home> [--b <port>,<home>] [--c <port>,<home>] [--parts publish,read,share,queries]
//   node edge-kpis.mjs table <label> [<label> …] --out <folder>
//
// a publishes and shares; b and c are members and readers (c is optional). Every single measurement is one line in <out>/<label>.jsonl.
//
//   setup     once: a public graph (open publishing) and a private one with b and c as members, both registered on chain (100 TRAC each). Kept in <out>/setup.json.
//   publish   a publishes --count (20) assets of 10 triples, then a new version of --versions (5) of them, each right after its first one was confirmed.
//             --every <seconds>: one new asset per that time, so that two versions of the node are compared at the same pace (0 = one right after the other).
//   read      until b and c read each of them as confirmed. Runs beside publish (alone: follows a publish that runs in another process).
//   share     a shares --shares (10) assets into the private graph, --gap (30) seconds apart, until b and c hold each one.
//   join      b, with an empty store, subscribes to the public graph, until it holds as many confirmed assets as a (or --expect-assets <n>).
//   queries   8 fixed queries on b, --rounds (20) times each, in turns.
//   cost      chain requests an hour from daemon.log: --log <file> …, or the daemon.log of a, b, c. Time: --from and --to, or --hours <n>,
//             else the time of this label's measurements.
//
// Reading only (also on mainnet): join, queries and read with --graph <id>, read --watch-only (needs --rpc <url of the same chain>, for block times; --minutes 60), cost.
// Join and queries subscribe the node to the graph, which costs nothing. --max-minutes (40; with --watch-only, --minutes + 30) ends everything that still waits.
//
// setup, publish and share write. They run only if every given node says that it is on chain 31337 (test network) or 84532 (Base Sepolia). No option changes that.
// Tokens are read from <home>/auth.token, sent to 127.0.0.1 only, and never printed or saved.
import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const TEST_CHAINS = /^(?:(?:evm|base):)?(?:31337|84532)$/;
/** The only calls besides GET that may go to a node whose chain is not a test chain: they spend nothing. */
const READ_POSTS = new Set(['/api/query', '/api/context-graph/subscribe']);
const PARTS = ['setup', 'publish', 'read', 'share', 'join', 'queries', 'cost'], WRITING = ['setup', 'publish', 'share'];
const argv = process.argv.slice(2), flag = (n) => argv.includes(`--${n}`);
const all = (n) => argv.flatMap((a, i) => (argv[i - 1] === `--${n}` ? [a] : []));
const arg = (n) => all(n)[0];
const num = (n, d) => { const v = arg(n) === undefined ? d : Number(arg(n)); if (!Number.isFinite(v) || v < 0) stop(`--${n} wants a number`); return v; };
const expand = (p) => resolve(String(p).replace(/^~(?=$|\/)/, homedir()));

const T0 = Date.now(), inv = T0.toString(36), secrets = new Set();
/** Everything that leaves this process: without tokens, addresses of providers, or anything that looks like a key. */
function mask(text) {
  let t = String(text ?? ''); for (const k of secrets) t = t.split(k).join('<token>');
  return t.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\\]*/gi, '<url>')
    .replace(/\/(?:ip4|ip6|dns4|dns6|dnsaddr)\/[^\s"'\\]+/g, '<address>')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '<host>')
    .replace(/\b(?:[a-z0-9_-]+\.)+(?:com|io|org|net|dev|xyz|app|co|network|pro|ai|cloud|info|me|tech|build|zone|finance|services)\b(?:[:/][^\s"'\\]*)?/gi, '<host>')
    .replace(/\b(api[-_]?key|key|token|secret|password)\b(\s*[=:]\s*)[^\s"',}\\]{6,}/gi, '$1$2<hidden>');
}
const cut = (t, n = 240) => { const s = mask(t).replace(/\s+/g, ' '); return s.length > n ? `${s.slice(0, n)}…` : s; };
const say = (text) => { let t = String(text); for (const k of secrets) t = t.split(k).join('<token>'); console.log(`${((Date.now() - T0) / 1000).toFixed(0).padStart(5)} s  ${t}`); };
function stop(why) { console.log(`RESULT FAIL  ${mask(why)}`); process.exit(1); }
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => stop(`stopped by ${s}; what was measured is in the .jsonl file`));
process.stdout.on('error', () => {});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(ms, ask, every = 2_000) { const end = Date.now() + ms; for (;;) { const v = await ask(); if (v || Date.now() > end) return v; await sleep(every); } }
const secs = (ms) => Math.round(ms / 100) / 10;

// ── Table ───────────────────────────────────────────────────────────────────
const readLines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').flatMap((l) => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } }) : []);
const median = (v) => { const s = [...v].sort((a, b) => a - b), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };
const show = (x) => (x === undefined ? '-' : Math.abs(x) >= 100 ? String(Math.round(x)) : String(Math.round(x * 10) / 10));
/** The numbers of one label: name → { middle, slowest, n, over (the slowest stopped at a limit), single (one value, no spread) }. */
function numbers(records) {
  const rows = new Map();
  const list = (name, items, value, over = () => false) => {
    if (!items.length) return;
    const values = items.map(value), top = Math.max(...values);
    rows.set(name, { middle: median(values), slowest: top, n: values.length, over: items.some((r) => over(r) && value(r) === top) });
  };
  const one = (name, value, n = 1) => rows.set(name, { middle: value, n, single: true });
  const of = (kind, f = () => true) => records.filter((r) => r.kind === kind && f(r));
  const nodesOf = (kind) => [...new Set(of(kind).map((r) => r.node))].sort();
  const late = (r) => !r.ok;
  const publishes = of('publish'), done = publishes.filter((r) => r.ok);
  for (const what of ['new', 'version']) list(`1 publish, ${what === 'new' ? 'new asset' : 'new version'}: seconds to confirmed`, done.filter((r) => r.what === what), (r) => r.seconds);
  list('1 write and share before it: seconds', done, (r) => r.prepareSeconds);
  if (publishes.length) {
    one('2 publishes confirmed on the first try, %', 100 * done.filter((r) => r.tries === 1).length / publishes.length, publishes.length);
    list('2 tries a publish needed', publishes.filter((r) => r.tries), (r) => r.tries);
    one('2 publishes not confirmed', publishes.length - done.length, publishes.length);
  }
  for (const node of nodesOf('share')) {
    const shares = of('share', (r) => r.node === node);
    list(`3 share on ${node}: seconds`, shares, (r) => r.seconds, late);
    one(`3 share on ${node}: not there in time`, shares.filter(late).length, shares.length);
  }
  list('3 the share call itself: seconds', of('share-call', (r) => r.ok), (r) => r.seconds);
  for (const node of nodesOf('read')) {
    for (const what of ['new', 'version']) list(`4 ${node} reads a ${what === 'new' ? 'new asset' : 'new version'}: seconds after confirmed`, of('read', (r) => r.node === node && r.what === what), (r) => r.seconds, late);
    const reads = of('read', (r) => r.node === node);
    one(`4 ${node}: not readable in time`, reads.filter(late).length, reads.length);
    list(`4 ${node}: seconds with neither version readable`, of('neither', (r) => r.node === node), (r) => r.seconds);
    const noBlock = of('read-no-block', (r) => r.node === node); if (noBlock.length) one(`4 ${node}: new assets without a block time`, noBlock.length, noBlock.length);
  }
  const joins = of('join', (r) => r.seconds !== undefined);
  list('5 join: seconds until complete', joins, (r) => r.seconds, late);
  list('5 join: confirmed assets in the graph', joins, (r) => r.of ?? r.assets);
  const queries = of('query');
  for (const q of [...new Set(queries.map((r) => r.q))]) list(`6 query ${q}: ms`, queries.filter((r) => r.q === q && r.ok), (r) => r.ms);
  if (queries.length) one('6 queries that failed', queries.filter(late).length, queries.length);
  const costs = new Map(of('cost').map((r) => [r.node, r]));
  for (const [node, c] of [...costs].sort()) {
    rows.set(`7 chain requests an hour, ${node} (slowest = busiest minute)`, { middle: c.perHour, slowest: c.busiest, n: c.minutes });
    for (const [method, perHour] of Object.entries(c.byMethod).sort((a, b) => b[1] - a[1]).slice(0, 8)) one(`7 ${node}: ${method} an hour`, perHour, c.minutes);
  }
  const spent = of('spent'); if (spent.length) one('test TRAC spent by a', spent.reduce((s, r) => s + r.trac, 0), spent.length);
  return rows;
}
function table(out, labels) {
  const data = labels.map((label) => {
    const records = readLines(join(out, `${label}.jsonl`)); if (!records.length) stop(`no measurements for "${label}" in ${out}`);
    return { label, records, rows: numbers(records) };
  });
  const names = [...new Set(data.flatMap((d) => [...d.rows.keys()]))].sort((x, y) => x[0].localeCompare(y[0]));
  if (!names.length) stop('no numbers yet');
  for (const d of data) console.log(`${d.label}: ${[...new Set(d.records.filter((r) => r.kind === 'run').flatMap((r) => Object.entries(r.versions).map(([n, v]) => `${n} ${v}`)))].join(', ') || 'no version known'}`);
  console.log('\nEach cell: middle value / slowest (count). ! = fewer than 5 values. > = stopped waiting there.\n');
  const two = data.length === 2;
  console.log(`| number | ${labels.join(' | ')} |${two ? ' change |' : ''}\n|---|${'---|'.repeat(data.length + (two ? 1 : 0))}`);
  const cell = (r) => (!r ? '-' : `${show(r.middle)}${r.single ? '' : ` / ${r.over ? '>' : ''}${show(r.slowest)}`} (${r.n})${r.n < 5 ? ' !' : ''}`);
  for (const name of names) {
    const cells = data.map((d) => d.rows.get(name));
    let change = '';
    if (two) {
      const [x, y] = cells;
      change = !x || !y ? ' - |' : x.middle === y.middle ? ' 0% |' : x.middle === 0 ? ' - |' : ` ${y.middle > x.middle ? '+' : ''}${Math.round(100 * (y.middle - x.middle) / Math.abs(x.middle))}% |`;
    }
    console.log(`| ${name} | ${cells.map(cell).join(' | ')} |${change}`);
  }
  for (const d of data) {
    const codes = {};
    for (const r of d.records) {
      for (const c of r.codes ?? []) codes[`publish ${c}`] = (codes[`publish ${c}`] ?? 0) + 1;
      if (r.ok === false && r.error) codes[`${r.kind}: ${r.error.slice(0, 100)}`] = (codes[`${r.kind}: ${r.error.slice(0, 100)}`] ?? 0) + 1;
    }
    const top = Object.entries(codes).sort((a, b) => b[1] - a[1]).slice(0, 10);
    console.log(`\nerrors, ${d.label}: ${top.length ? top.map(([c, n]) => `${n}x ${c}`).join('; ') : 'none'}`);
  }
}

// ── Arguments ───────────────────────────────────────────────────────────────
if (argv[0] === 'table') {
  const labels = argv.slice(1).filter((a, i, l) => !a.startsWith('--') && l[i - 1] !== '--out');
  if (!labels.length || !arg('out')) stop('usage: node edge-kpis.mjs table <label> [<label> …] --out <folder>');
  table(expand(arg('out')), labels); process.exit(0);
}
const label = arg('label'), parts = (arg('parts') ?? 'publish,read,share,queries').split(','), watchOnly = flag('watch-only'), givenGraph = arg('graph');
if (!label || !/^[A-Za-z0-9._-]+$/.test(label) || !arg('out') || parts.some((p) => !PARTS.includes(p))) stop(`usage: node edge-kpis.mjs --label <name> --out <folder> --a <port>,<home> [--b …] [--c …] [--parts ${PARTS.join(',')}]`);
const writing = parts.filter((p) => WRITING.includes(p));
if (givenGraph && (writing.length || (parts.includes('read') && !watchOnly))) stop('--graph is for reading only: join, queries, read --watch-only, cost. setup, publish and share use the graphs in setup.json');
if (watchOnly && writing.length) stop('--watch-only goes with reading parts only');
const out = expand(arg('out')), file = join(out, `${label}.jsonl`), setupFile = join(out, 'setup.json');
const COUNT = num('count', 20), VERSIONS = Math.min(num('versions', 5), COUNT), SHARES = num('shares', 10), GAP = num('gap', 30) * 1000, ROUNDS = num('rounds', 20), EVERY = num('every', 0) * 1000;
const DEADLINE = T0 + num('max-minutes', watchOnly ? num('minutes', 60) + 30 : 40) * 60_000, PUBLISH_STOP = T0 + 20 * 60_000, IN_TIME = 600_000;
const record = (kind, fields) => appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), label, inv, kind, ...fields })}\n`);

// ── Nodes ───────────────────────────────────────────────────────────────────
const nodes = {};
for (const name of ['a', 'b', 'c']) {
  const given = arg(name); if (given === undefined) continue;
  const comma = given.indexOf(','), port = Number(given.slice(0, comma)), home = expand(given.slice(comma + 1));
  if (comma < 1 || !Number.isInteger(port) || port < 1 || port > 65535) stop(`--${name} wants <port>,<home>`);
  nodes[name] = { name, port, home, mayWrite: false };
}
const needs = { setup: ['a', 'b'], publish: ['a'], read: ['b'], share: ['a', 'b'], join: ['b'], queries: ['b'], cost: [] };
for (const p of parts) for (const n of needs[p]) if (!nodes[n]) stop(`${p} needs --${n} <port>,<home>`);
const { a, b, c } = nodes, readers = [b, c].filter(Boolean), used = Object.values(nodes);
function token(n) {
  let text; try { text = readFileSync(join(n.home, 'auth.token'), 'utf8'); } catch { stop(`no node: ${n.home} has no auth.token that can be read (--${n.name})`); }
  const value = text.split('\n').find((l) => l.trim() && !l.startsWith('#'))?.trim(); if (!value) stop(`no node: the auth.token in ${n.home} is empty`);
  secrets.add(value); n.token = value;
}

async function call(n, method, route, body, ms = 60_000) {
  if (method !== 'GET' && !n.mayWrite && !READ_POSTS.has(route)) stop(`REFUSED: ${method} ${route.split('/').slice(0, 3).join('/')} writes, and node ${n.name} was not found on a test chain`);
  const began = performance.now();
  try {
    const res = await fetch(`http://127.0.0.1:${n.port}${route}`, { method, redirect: 'error', signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${n.token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw) ?? {}; } catch { /* raw says it */ }
    return { status: res.status, json, raw, ms: performance.now() - began };
  } catch (e) { return { status: 0, json: {}, raw: e.name === 'TimeoutError' ? 'no answer in time' : String(e.cause?.code ?? e.message), ms: performance.now() - began }; }
}
const good = (r) => r.status >= 200 && r.status < 300 && r.status !== 207;
const failed = (what, r) => new Error(`${what}: HTTP ${r?.status} ${cut(r?.json?.error ?? r?.raw)}`);
/** Calls again while the node answers "503, retryable". */
async function steady(n, method, route, body, ms) {
  let r; for (let i = 0; i < 8; i++) { r = await call(n, method, route, body, ms); if (!(r.status === 503 && r.json.retryable)) break; await sleep(2_000); }
  return r;
}
async function post(n, route, body, ms = 90_000) { const r = await steady(n, 'POST', route, body, ms); if (!good(r)) throw failed(route.split('/').slice(-2).join('/'), r); return r.json; }
const assetRoute = (name, verb) => `/api/knowledge-assets/${encodeURIComponent(name)}/${verb}`, graphRoute = (cg, verb) => `/api/context-graph/${encodeURIComponent(cg)}/${verb}`;

/** A query that names its graph. */
async function query(n, cg, sparql, view, ms = 60_000) {
  const r = await call(n, 'POST', '/api/query', { contextGraphId: cg, ...(view ? { view } : {}), sparql }, ms);
  const rows = r.json.result?.bindings;
  if (r.status !== 200 || !Array.isArray(rows) || r.json.denied) return { ok: false, rows: [], ms: r.ms, error: r.json.denied ? 'denied' : `HTTP ${r.status} ${r.json.code ?? ''} ${cut(r.json.error ?? r.raw, 100)}` };
  return { ok: true, rows, ms: r.ms };
}
const term = (o) => String(o?.value ?? o ?? ''), plain = (o) => term(o).replace(/^"(.*)"(\^\^.*|@[\w-]+)?$/s, '$1');
const metaGraph = (cg) => `did:dkg:context-graph:${cg}/_meta`, DKG = 'http://dkg.io/ontology/', EK = 'urn:edge-kpis:', NAME = 'http://schema.org/name', TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
/** Confirmed assets of a graph as this node has them; undefined when it cannot say. */
async function confirmed(n, cg) {
  const r = await query(n, cg, `SELECT (COUNT(DISTINCT ?ka) AS ?n) WHERE { GRAPH <${metaGraph(cg)}> { ?ka <${DKG}status> "confirmed" } }`);
  return r.ok ? Number(plain(r.rows[0]?.n ?? '0')) : undefined;
}

/** Every given node answers; returns their versions. */
async function answering() {
  const versions = {};
  for (const n of used) {
    token(n);
    const r = await call(n, 'GET', '/api/status', undefined, 20_000);
    if (r.status !== 200) stop(`no node at port ${n.port} (--${n.name}): ${r.status ? `HTTP ${r.status}` : cut(r.raw)}`);
    n.chain = String(r.json.chain?.chainId ?? ''); n.multiaddrs = r.json.multiaddrs ?? [];
    versions[n.name] = `${r.json.version ?? '?'}${r.json.commit ? ` ${String(r.json.commit).slice(0, 10)}` : ''}`;
  }
  return versions;
}
/** The gate in front of every write: all given nodes on a test chain. There is no way around it. */
function requireTestChain() {
  for (const n of used) if (!TEST_CHAINS.test(n.chain)) stop(`REFUSED: ${writing.join(', ')} would write, and node ${n.name} reports chain "${cut(n.chain, 40) || 'none'}", which is not 31337 or 84532`);
  for (const n of used) n.mayWrite = true;
}
async function identity(n) {
  if (n.address) return n;
  const r = await call(n, 'GET', '/api/agent/identity'); if (!r.json.agentAddress || !r.json.peerId) throw failed(`node ${n.name} does not say who it is`, r);
  Object.assign(n, { address: r.json.agentAddress, peerId: r.json.peerId }); return n;
}
async function subscribe(n, cg, extra = {}) {
  let r; const ok = await until(120_000, async () => { r = await call(n, 'POST', '/api/context-graph/subscribe', { contextGraphId: cg, ...extra }, 120_000); return good(r) || r.status === 409; }, 3_000);
  if (!ok) throw failed(`node ${n.name} could not subscribe`, r);
}
const listed = async (n, cg) => ((await call(n, 'GET', '/api/context-graph/list', undefined, 30_000)).json.contextGraphs ?? []).find((g) => g.id === cg);
/** Subscribed, and the graph's on-chain id is known there. */
async function ready(n, cg) {
  if (!(await listed(n, cg))?.subscribed) await subscribe(n, cg);
  if (!await until(120_000, async () => (await listed(n, cg))?.onChainId, 2_000)) say(`node ${n.name} does not show the graph's on-chain id yet; going on`);
}

// ── Setup ───────────────────────────────────────────────────────────────────
const loadSetup = () => { try { return JSON.parse(readFileSync(setupFile, 'utf8')); } catch { return {}; } };
const saveSetup = (s) => writeFileSync(setupFile, `${JSON.stringify(s, null, 2)}\n`);
function setupFor(part) {
  const s = loadSetup();
  if (!s.publicRegistered || !s.privateRegistered) stop(`${part} needs the graphs: run --parts setup first (${setupFile})`);
  if (a && s.chain !== a.chain) stop(`setup.json is for chain ${s.chain}, the node is on ${a.chain}: use another --out`);
  return s;
}
const isMember = async (n, cg) => ((await call(n, 'GET', graphRoute(cg, 'participants'))).json.allowedAgents ?? []).some((x) => String(x).toLowerCase() === n.address.toLowerCase());
/** Joins the private graph as a user would, unless it is a member already, and subscribes with shared memory. */
async function member(n, cg) {
  await identity(a); await identity(n); let last;
  if (!await isMember(n, cg)) {
    const addresses = a.multiaddrs.filter((m) => m.startsWith('/ip4/127.0.0.1/tcp/'));
    for (const multiaddr of addresses.length ? addresses : a.multiaddrs) if ((await call(n, 'POST', '/api/connect', { multiaddr })).json.connected) break;
    const signed = await call(n, 'POST', graphRoute(cg, 'sign-join'), {}); if (!signed.json.delegation) throw failed(`node ${n.name} could not sign its request to join`, signed);
    if (!await until(120_000, async () => { last = await call(n, 'POST', graphRoute(cg, 'request-join'), { delegation: signed.json.delegation, curatorPeerId: a.peerId, agentName: `edge-kpis-${n.name}` }, 120_000); return good(last) && last.json.ok === true; }, 5_000)) throw failed(`node ${n.name} could not ask to join`, last);
    if (last.json.status === 'pending' && !await until(120_000, async () => { last = await call(a, 'POST', graphRoute(cg, 'approve-join'), { agentAddress: n.address }, 120_000); return good(last); }, 5_000)) throw failed(`node a could not approve node ${n.name}`, last);
    // A member from before, with an emptied store, may only learn the member list by following the graph again.
    if (last.json.status !== 'pending') await call(n, 'POST', '/api/context-graph/subscribe', { contextGraphId: cg, includeSharedMemory: true }, 120_000);
    if (!await until(180_000, () => isMember(n, cg))) say(`node ${n.name} does not find itself among the members yet; going on`);
  }
  await subscribe(n, cg, { includeSharedMemory: true });
}
/** Registers, or finds it registered: the same call again after a lost answer spends nothing twice. */
async function register(cg, accessPolicy, publishPolicy) {
  let r;
  const ok = await until(240_000, async () => {
    r = await call(a, 'POST', '/api/context-graph/register', { id: cg, accessPolicy, publishPolicy }, 180_000);
    if (!good(r) && !r.json.retryable && r.status > 0 && r.status < 500) throw failed(`register ${cg}`, r);
    return good(r) && r.json.onChainId;
  }, 5_000);
  if (!ok) throw failed(`register ${cg}`, r);
}
async function create(cg, body) {
  const r = await steady(a, 'POST', '/api/context-graph/create', { id: cg, name: cg.split('/').pop(), ...body }, 180_000);
  if (!good(r) && r.status !== 409) throw failed(`create ${cg}`, r); return r.json;
}
async function setupPart() {
  const s = loadSetup(); await identity(a);
  if (s.chain && s.chain !== a.chain) stop(`setup.json is for chain ${s.chain}, the node is on ${a.chain}: use another --out`);
  if (s.publicRegistered && s.privateRegistered) { say(`setup is done already: ${s.publicGraph} and ${s.privateGraph}`); return true; }
  s.chain = a.chain; s.publicGraph ??= `${a.address}/edge-kpis-public-${inv}`; s.privateGraph ??= `${a.address}/edge-kpis-private-${inv}`; saveSetup(s);
  if (!s.publicRegistered) {
    const made = await create(s.publicGraph, { accessPolicy: 0, publishPolicy: 1, register: true });
    if (made.registered !== true) await register(s.publicGraph, 0, 1);
    s.publicRegistered = true; saveSetup(s); say(`public graph registered: ${s.publicGraph}`);
  }
  if (!s.privateRegistered) {
    await create(s.privateGraph, { accessPolicy: 1, publishPolicy: 0, register: false, allowedAgents: [a.address] });
    for (const n of readers) { await member(n, s.privateGraph); say(`node ${n.name} is a member of the private graph`); }
    await register(s.privateGraph, 1, 0);
    s.privateRegistered = true; saveSetup(s); say(`private graph registered: ${s.privateGraph}`);
  }
  return true;
}

// ── Publish ─────────────────────────────────────────────────────────────────
function triples(run, i, version) {
  const subject = `${EK}${run}:${i}`, text = (predicate, value) => ({ subject, predicate, object: `"${value}"` });
  return { subject, quads: [
    { subject, predicate: TYPE, object: `${EK}Kind-${run}` }, text(NAME, `edge-kpis ${run} asset ${i}`), text('http://schema.org/description', `measurement asset ${i} of run ${run}, version ${version}`),
    text(`${EK}version`, version), text(`${EK}number`, i), text(`${EK}run`, run), text('http://schema.org/dateCreated', new Date().toISOString()),
    text(`${EK}group`, `g${i % 4}`), text(`${EK}label`, label), text(`${EK}marker`, `${run}-${i}`)] };
}
/** One version of one asset: written and shared, then published as a user would (after a 500 or 503 again every 5 s, for up to 5 minutes). */
async function publishOne(cg, i, version, feed) {
  const name = `edge-kpis-${inv}-${i}`, what = version === 1 ? 'new' : 'version', { subject, quads } = triples(inv, i, version);
  const prepared = Date.now(), body = { contextGraphId: cg };
  try {
    if (version > 1) { await post(a, assetRoute(name, 'wm/pull-from'), { ...body, layer: 'vm', onConflict: 'replace' }); await post(a, assetRoute(name, 'wm/discard'), body); }
    await post(a, assetRoute(name, 'wm/write'), { ...body, quads }); await post(a, assetRoute(name, 'swm/share'), body);
  } catch (e) { record('publish', { what, asset: name, ok: false, tries: 0, stage: 'write or share', error: cut(e.message) }); say(`${what} ${i}: ${cut(e.message)}`); return false; }
  const prepareSeconds = secs(Date.now() - prepared), began = Date.now(), codes = [];
  let r, tries = 0, ok = false, error;
  for (;;) {
    r = await call(a, 'POST', assetRoute(name, 'vm/publish'), body, 300_000); tries++;
    ok = (r.status === 200 || r.status === 207) && r.json.status === 'confirmed';
    if (!ok || r.status === 207) codes.push(`${r.status} ${r.json.code ?? r.json.status ?? (r.status ? '' : r.raw)}`.trim());
    if (ok) break;
    error ??= cut(r.json.error ?? r.raw);
    if (!(r.status === 500 || r.status === 503) || Date.now() - began + 5_000 > 300_000 || Date.now() > DEADLINE) break;
    await sleep(5_000);
  }
  const confirmedAt = Date.now(), seconds = secs(confirmedAt - began);
  record('publish', { what, asset: name, subject, run: inv, version, ok, tries, seconds, prepareSeconds, codes, ...(error ? { error } : {}), ...(ok ? { confirmedAt } : {}) });
  say(`${what} ${i}: ${ok ? 'confirmed' : 'NOT confirmed'} after ${seconds} s, ${tries} tr${tries > 1 ? 'ies' : 'y'}${error ? ` (${cut(error, 120)})` : ''}`);
  if (ok) feed.items.push({ what, asset: name, subject, run: inv, version, confirmedAt });
  return ok;
}
async function publishPart(feed) {
  const cg = setupFor('publish').publicGraph, step = VERSIONS ? Math.floor(COUNT / VERSIONS) : 0;
  let confirmedCount = 0, versions = 0; const start = Date.now();
  try {
    for (let i = 1; i <= COUNT; i++) {
      const wait = EVERY ? start + (i - 1) * EVERY - Date.now() : 0; if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      if (Date.now() > Math.min(PUBLISH_STOP, DEADLINE)) { say(`publish: out of time after ${i - 1} of ${COUNT} assets`); record('note', { text: `publish stopped after ${i - 1} of ${COUNT}` }); break; }
      if (!await publishOne(cg, i, 1, feed)) continue;
      confirmedCount++;
      const s = loadSetup(); if (!s.anchor) saveSetup({ ...s, anchor: { run: inv, i } });
      if (step && i % step === 0 && versions < VERSIONS) { versions++; await publishOne(cg, i, 2, feed); }
    }
  } finally { feed.done = true; record('publish-end', {}); }
  return confirmedCount > 0;
}

// ── Read ────────────────────────────────────────────────────────────────────
/** Fills the feed from the lines that a publish in another process appends. */
async function follow(feed) {
  let seen = 0;
  while (!feed.done && Date.now() < DEADLINE) {
    const lines = readLines(file);
    for (const r of lines.slice(seen)) {
      if (r.kind === 'publish' && r.ok && r.confirmedAt >= T0 - 5_000) feed.items.push(r);
      if (r.kind === 'publish-end' && Date.parse(r.at) >= T0) feed.done = true;
    }
    seen = lines.length;
    const last = feed.items.at(-1)?.confirmedAt ?? T0; if (Date.now() - last > 360_000) feed.done = true;
    if (!feed.done) await sleep(2_000);
  }
  feed.done = true;
}
async function readPart(feed) {
  const cg = setupFor('read').publicGraph;
  let taken = 0, measured = 0; const pending = new Set(), runs = new Set(), versioned = [];
  const state = new Map(); // node|subject -> { seen, gone (since when), gap (ms) }
  const per = (n, subject) => { const k = `${n}|${subject}`; if (!state.has(k)) state.set(k, { seen: false, gone: 0, gap: 0 }); return state.get(k); };
  for (;;) {
    const began = Date.now();
    for (; taken < feed.items.length; taken++) {
      const item = feed.items[taken]; runs.add(item.run); if (item.what === 'version') versioned.push(item);
      for (const n of readers) pending.add({ n, item });
    }
    // The run of the assets that are being published is known before the first one is confirmed.
    if (parts.includes('publish')) runs.add(inv);
    for (const n of readers) for (const run of runs) {
      const r = await query(n, cg, `SELECT ?s ?v WHERE { ?s <${EK}run> "${run}" . ?s <${EK}version> ?v }`, 'verifiable-memory', 30_000);
      const now = Date.now();
      if (!r.ok) { record('read-error', { node: n.name, ok: false, error: r.error }); }
      const has = new Map(); for (const row of r.rows) { const s = term(row.s); has.set(s, Math.max(has.get(s) ?? 0, Number(plain(row.v)))); }
      if (r.ok) {
        for (const s of has.keys()) { const st = per(n.name, s); st.seen = true; if (st.gone) { st.gap += now - st.gone; st.gone = 0; } }
        for (const [k, st] of state) { const [name, s] = k.split('|'); if (name === n.name && s.startsWith(`${EK}${run}:`) && st.seen && !has.has(s)) st.gone ||= now; }
      }
      for (const p of pending) {
        if (p.n !== n || p.item.run !== run) continue;
        const ok = (has.get(p.item.subject) ?? 0) >= p.item.version, waited = now - p.item.confirmedAt;
        if (!ok && waited < IN_TIME) continue;
        record('read', { node: n.name, what: p.item.what, asset: p.item.asset, ok, seconds: ok ? secs(Math.max(0, waited)) : IN_TIME / 1000 });
        if (ok) measured++;
        say(`node ${n.name} ${ok ? `reads ${p.item.what} ${p.item.asset} ${secs(Math.max(0, waited))} s after it was confirmed` : `does NOT read ${p.item.what} ${p.item.asset} after ${IN_TIME / 60_000} minutes`}`);
        pending.delete(p);
      }
    }
    if (feed.done && taken >= feed.items.length && !pending.size) break;
    if (Date.now() > DEADLINE) { say(`read: out of time, ${pending.size} still waiting`); for (const p of pending) record('note', { text: `no time left to see ${p.item.asset} on ${p.n.name}` }); break; }
    await sleep(Math.max(0, 2_000 - (Date.now() - began)));
  }
  for (const item of versioned) for (const n of readers) {
    const st = per(n.name, item.subject);
    if (st.seen) record('neither', { node: n.name, asset: item.asset, seconds: secs(st.gap + (st.gone ? Date.now() - st.gone : 0)) });
  }
  return measured > 0;
}
/** Reading only: new confirmed assets that appear on b, against the time of their block. */
async function watchPart() {
  const rpcUrl = arg('rpc'); if (!rpcUrl) stop('read --watch-only needs --rpc <url of the chain of node b>, for the time of each block');
  const cg = givenGraph ?? setupFor('read').publicGraph, minutes = num('minutes', 60);
  const rpc = async (method, params = []) => {
    try {
      const res = await fetch(rpcUrl, { method: 'POST', signal: AbortSignal.timeout(20_000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      const json = await res.json(); return json.error ? { error: cut(json.error.message, 120) } : { result: json.result };
    } catch (e) { return { error: cut(e.cause?.code ?? e.message, 120) }; }
  };
  const chain = await rpc('eth_chainId'), mine = b.chain.split(':').pop();
  if (chain.error || String(Number(chain.result)) !== mine) stop(`--rpc ${chain.error ? `does not answer (${chain.error})` : `is for chain ${Number(chain.result)}, node b is on ${mine}`}`);
  await ready(b, cg);
  const since = new Date().toISOString(), end = Math.min(Date.now() + minutes * 60_000, DEADLINE), seen = new Set(), waiting = new Map();
  const sparql = `SELECT ?ka ?tx WHERE { GRAPH <${metaGraph(cg)}> { ?ka <${DKG}status> "confirmed" . ?ka <${DKG}publishedAt> ?at . OPTIONAL { ?ka <${DKG}transactionHash> ?tx } FILTER(?at > "${since}"^^<http://www.w3.org/2001/XMLSchema#dateTime>) } }`;
  say(`watching node b for ${Math.round((end - Date.now()) / 60_000)} minutes`);
  let measured = 0;
  while (Date.now() < end) {
    const began = Date.now(), r = await query(b, cg, sparql, undefined, 30_000);
    if (!r.ok) record('read-error', { node: 'b', ok: false, error: r.error });
    for (const row of r.rows) { const ka = term(row.ka); if (!seen.has(ka)) { seen.add(ka); waiting.set(ka, { at: Date.now(), tx: plain(row.tx ?? ''), tries: 0 }); } }
    for (const [ka, w] of waiting) {
      w.tx ||= plain(r.rows.find((row) => term(row.ka) === ka)?.tx ?? '');
      const tx = w.tx && (await rpc('eth_getTransactionByHash', [w.tx])).result;
      const block = tx?.blockNumber && (await rpc('eth_getBlockByNumber', [tx.blockNumber, false])).result;
      if (block?.timestamp && Number(block.timestamp) * 1000 < Date.parse(since) - 60_000) {
        record('note', { text: `${ka} is older than the watch: it was caught up, not new` }); waiting.delete(ka);
      } else if (block?.timestamp) {
        const seconds = secs(Math.max(0, w.at - Number(block.timestamp) * 1000));
        record('read', { node: 'b', what: 'new', asset: ka, ok: true, seconds, from: 'block' }); measured++; say(`node b reads a new asset ${seconds} s after its block`); waiting.delete(ka);
      } else if (++w.tries > 5) { record('read-no-block', { node: 'b', asset: ka }); say('a new asset without a transaction to take the time from'); waiting.delete(ka); }
    }
    await sleep(Math.max(0, 2_000 - (Date.now() - began)));
  }
  say(`watch ended: ${seen.size} new assets, ${measured} with a block time`); record('watch-end', { assets: seen.size, measured });
  return true; // A quiet graph is a result too.
}

// ── Share ───────────────────────────────────────────────────────────────────
async function sharePart() {
  const cg = setupFor('share').privateGraph, waiting = new Set(); let sent = false, measured = 0;
  for (const n of readers) await member(n, cg);
  const poll = async () => {
    while (!sent || waiting.size) {
      const began = Date.now();
      for (const n of readers) {
        if (![...waiting].some((w) => w.n === n)) continue;
        const r = await query(n, cg, `SELECT ?s WHERE { ?s <${EK}share-run> "${inv}" }`, 'shared-working-memory', 30_000), now = Date.now(), has = new Set(r.rows.map((x) => term(x.s)));
        if (!r.ok) record('share-error', { node: n.name, ok: false, error: r.error });
        for (const w of waiting) {
          if (w.n !== n) continue;
          const ok = has.has(w.subject), waited = now - w.from;
          if (!ok && waited < IN_TIME && now < DEADLINE) continue;
          // A wait that the end of the whole run cut short says nothing.
          if (ok || waited >= IN_TIME) record('share', { node: n.name, i: w.i, ok, seconds: ok ? secs(waited) : IN_TIME / 1000 });
          if (ok) measured++;
          say(`share ${w.i}: ${ok ? `on node ${n.name} after ${secs(waited)} s` : `NOT on node ${n.name} after ${secs(waited)} s`}`); waiting.delete(w);
        }
      }
      await sleep(Math.max(0, 1_000 - (Date.now() - began)));
    }
  };
  const send = async () => {
    for (let i = 1; i <= SHARES && Date.now() < DEADLINE; i++) {
      const began = Date.now(), name = `edge-kpis-share-${inv}-${i}`;
      const { subject, quads } = triples(`share-${inv}`, i, 1);
      quads[quads.length - 1] = { subject, predicate: `${EK}share-run`, object: `"${inv}"` };
      try {
        await post(a, assetRoute(name, 'wm/write'), { contextGraphId: cg, quads }); await post(a, assetRoute(name, 'swm/share'), { contextGraphId: cg }, 120_000);
        const from = Date.now(); record('share-call', { i, ok: true, seconds: secs(from - began) });
        for (const n of readers) waiting.add({ n, subject, i, from });
      } catch (e) { record('share-call', { i, ok: false, seconds: secs(Date.now() - began), error: cut(e.message) }); say(`share ${i}: ${cut(e.message)}`); }
      if (i < SHARES) await sleep(Math.max(0, began + GAP - Date.now()));
    }
    sent = true;
  };
  await Promise.all([send(), poll()]);
  return measured > 0;
}

// ── Join ────────────────────────────────────────────────────────────────────
async function joinPart() {
  const s = givenGraph ? {} : setupFor('join'), cg = givenGraph ?? s.publicGraph, given = arg('expect-assets') === undefined ? undefined : num('expect-assets', 0);
  const content = async (n) => { const r = await query(n, cg, `SELECT ?s WHERE { ?s <${EK}version> ?v }`, 'verifiable-memory'); return r.ok ? new Set(r.rows.map((x) => term(x.s))).size : 0; };
  if (given !== undefined && given < 1) stop('--expect-assets wants the number of confirmed assets the graph has');
  const startedWith = (await confirmed(b, cg)) ?? 0;
  let want = given, wantContent = 0;
  if (a && given === undefined) { want = await confirmed(a, cg); if (!want) throw new Error('node a holds no confirmed asset of this graph, so there is nothing to compare with'); if (!givenGraph) wantContent = await content(a); }
  if (want !== undefined && startedWith >= want) { record('join', { ok: false, startedWith, of: want, error: 'b already held them: empty its store first' }); say(`join: node b holds ${startedWith} of ${want} already; empty its store first`); return false; }
  if (startedWith) say(`join: node b holds ${startedWith} confirmed assets before it subscribes: its store was not empty`);
  const began = Date.now(), end = Math.min(began + 1_800_000, DEADLINE);
  await subscribe(b, cg);
  let count = 0, grownAt = began, reachedAt, line = 0, catchup = '';
  for (;;) {
    const now = Date.now(), n = (await confirmed(b, cg)) ?? count;
    if (n > count) { count = n; grownAt = Date.now(); }
    if (want !== undefined && count >= want && (!wantContent || await content(b) >= wantContent)) { reachedAt = Date.now(); break; }
    if (now - line >= 10_000) {
      line = now; const r = await call(b, 'GET', `/api/sync/catchup-status?contextGraphId=${encodeURIComponent(cg)}`, undefined, 20_000); catchup = r.json.jobStatus ?? r.json.status ?? `HTTP ${r.status}`;
      record('join-progress', { seconds: secs(now - began), assets: count, ...(want === undefined ? {} : { of: want }), catchup });
      say(`join: ${secs(now - began)} s, ${count}${want === undefined ? '' : ` of ${want}`} confirmed assets, catch-up ${catchup}`);
    }
    // Without a number to reach: complete when nothing has come for two minutes and no catch-up runs.
    if (want === undefined && count > 0 && now - grownAt > 120_000 && !['queued', 'running'].includes(catchup)) { reachedAt = grownAt; break; }
    if (now > end) break;
    await sleep(2_000);
  }
  const ok = reachedAt !== undefined, seconds = secs((reachedAt ?? Date.now()) - began);
  record('join', { ok, seconds, assets: count, ...(want === undefined ? {} : { of: want }), startedWith, basis: want === undefined ? 'stopped growing' : given === undefined ? 'as many as a' : 'as many as expected' });
  say(`join: ${ok ? 'complete' : 'NOT complete'} after ${seconds} s with ${count} confirmed assets`);
  return ok;
}

// ── Queries ─────────────────────────────────────────────────────────────────
const VM = 'verifiable-memory';
/** What the queries ask for. On our own graph: the first run's assets, so that results stay the same size. Elsewhere: found once and kept. */
async function anchors(cg) {
  const s = loadSetup();
  if (!givenGraph && s.anchor) return { name: `"edge-kpis ${s.anchor.run} asset ${s.anchor.i}"`, type: `${EK}Kind-${s.anchor.run}`, word: s.anchor.run };
  const kept = join(out, `anchors-${createHash('sha256').update(cg).digest('hex').slice(0, 12)}.json`);
  if (existsSync(kept)) return JSON.parse(readFileSync(kept, 'utf8'));
  const named = await query(b, cg, `SELECT ?n WHERE { ?s <${NAME}> ?n } LIMIT 1`, VM), typed = await query(b, cg, `SELECT ?t WHERE { ?s <${TYPE}> ?t } LIMIT 1`, VM);
  const name = named.rows[0] ? term(named.rows[0].n) : undefined, type = typed.rows[0] ? term(typed.rows[0].t) : undefined;
  if (!name || !type) throw new Error(`no asset with a name and a type found on node b (${named.error ?? typed.error ?? 'empty answer'})`);
  const found = { name: name.startsWith('"') ? name : JSON.stringify(name), type, word: plain(name).split(/\s+/).find((w) => w.length > 3) ?? plain(name).slice(0, 8) };
  writeFileSync(kept, `${JSON.stringify(found, null, 2)}\n`); return found;
}
function queriesFor(cg, x) {
  const meta = `GRAPH <${metaGraph(cg)}>`, type = `<${x.type.replace(/[<>\s]/g, '')}>`;
  return [
    ['one asset by name', VM, `SELECT ?s ?p ?o WHERE { ?s <${NAME}> ${x.name} . ?s ?p ?o } LIMIT 100`],
    ['all assets of one type', VM, `SELECT ?s WHERE { ?s <${TYPE}> ${type} } LIMIT 1000`],
    ['text filter', VM, `SELECT ?s ?n WHERE { ?s <${NAME}> ?n . FILTER(CONTAINS(STR(?n), ${JSON.stringify(x.word)})) } LIMIT 100`],
    ['count', VM, `SELECT (COUNT(DISTINCT ?s) AS ?n) WHERE { ?s <${TYPE}> ${type} }`],
    ['two joined patterns', VM, `SELECT ?s ?n WHERE { ?s <${TYPE}> ${type} . ?s <${NAME}> ?n } LIMIT 100`],
    ['newest 20', undefined, `SELECT ?ka ?at WHERE { ${meta} { ?ka <${DKG}status> "confirmed" . ?ka <${DKG}publishedAt> ?at } } ORDER BY DESC(?at) LIMIT 20`],
    ['graph metadata', undefined, `SELECT ?p ?o WHERE { ${meta} { <did:dkg:context-graph:${cg}> ?p ?o } }`],
    ['nothing found', VM, `SELECT ?s WHERE { ?s <${NAME}> "edge-kpis: nothing has this name" }`],
  ];
}
async function queriesPart() {
  const cg = givenGraph ?? setupFor('queries').publicGraph;
  await ready(b, cg);
  await until(120_000, async () => (await confirmed(b, cg)) > 0);
  const queries = queriesFor(cg, await anchors(cg)); let measured = 0;
  for (let round = 1; round <= ROUNDS && Date.now() < DEADLINE; round++) for (const [q, view, sparql] of queries) {
    const r = await query(b, cg, sparql, view);
    record('query', { q, ok: r.ok, ms: Math.round(r.ms * 10) / 10, rows: r.rows.length, ...(r.error ? { error: r.error } : {}) });
    if (r.ok) measured++;
    if (round === 1) say(`query "${q}": ${r.ok ? `${r.rows.length} rows in ${Math.round(r.ms)} ms` : r.error}`);
  }
  say(`queries: ${measured} answers`);
  return measured > 0;
}

// ── Cost ────────────────────────────────────────────────────────────────────
const USAGE = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) .*\[chain-rpc\] (rpc_usage|rpc_request_governor) (.*)$/;
/** The node writes once a minute what it asked since the time before; each report that lies wholly in the time counts. */
async function reports(files, from, to) {
  const found = []; let open;
  for (const path of files) {
    for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
      if (!line.includes('[chain-rpc] rpc_')) continue;
      const m = USAGE.exec(line); if (!m) continue;
      const at = new Date(`${m[1]}T${m[2]}`).getTime(), field = (name) => new RegExp(`(?:^| )${name}=(\\S+)`).exec(m[4])?.[1], seconds = Number(field('window_s') ?? 60);
      if (at - seconds * 1000 < from - 1_000 || at > to + 1_000) continue;
      if (!open || Math.abs(at - open.at) > 5_000) found.push(open = { at, seconds, count: 0, by: {} });
      const count = Number(field('count')); if (m[3] !== 'rpc_usage' || !(count > 0)) continue;
      open.count += count; const method = field('method') ?? '?'; open.by[method] = (open.by[method] ?? 0) + count;
    }
  }
  return found.sort((x, y) => x.at - y.at);
}
async function costPart() {
  const time = (n) => { if (arg(n) === undefined) return undefined; const t = Date.parse(arg(n).replace(' ', 'T')); if (!Number.isFinite(t)) stop(`--${n} wants a time, for example "2026-12-27 10:00"`); return t; };
  let from = time('from'), to = time('to');
  if (arg('hours') !== undefined) { to ??= Date.now(); from = to - num('hours', 1) * 3_600_000; }
  if (from === undefined && to === undefined) {
    const times = readLines(file).filter((r) => ['publish', 'read', 'share', 'query', 'join'].includes(r.kind)).map((r) => Date.parse(r.at));
    if (times.length) { from = Math.min(...times) - 60_000; to = Math.max(...times); } else { to = Date.now(); from = to - 3_600_000; }
  }
  from ??= 0; to ??= Date.now();
  // The last minute of a run that has just ended is not written yet.
  const sources = all('log').length ? all('log').map((f, i) => [`log${all('log').length > 1 ? i + 1 : ''}`, [expand(f)]]) : used.map((n) => {
    let rotated = []; try { rotated = readdirSync(n.home).filter((f) => /^daemon\.log\.\d+$/.test(f)).sort((x, y) => Number(y.split('.')[2]) - Number(x.split('.')[2])); } catch { /* the check below says it */ }
    return [n.name, [...rotated, 'daemon.log'].map((f) => join(n.home, f))];
  });
  if (!sources.length) stop('cost needs --log <file>, or nodes (--a <port>,<home>)');
  let measured = 0;
  for (const [node, files] of sources) {
    const there = files.filter((f) => existsSync(f));
    if (!there.length) { say(`cost: no daemon.log for ${node}`); continue; }
    const list = await reports(there, from, to);
    if (!list.length) { say(`cost: ${node} wrote no chain request counts for that time`); continue; }
    const hours = (list.at(-1).at - list[0].at + list[0].seconds * 1000) / 3_600_000, total = {};
    for (const w of list) for (const [method, count] of Object.entries(w.by)) total[method] = (total[method] ?? 0) + count;
    const byMethod = Object.fromEntries(Object.entries(total).map(([m, v]) => [m, Math.round(v / hours)]));
    const perHour = Math.round(list.reduce((s, w) => s + w.count, 0) / hours), busiest = Math.round(Math.max(...list.map((w) => w.count * 3600 / w.seconds)));
    record('cost', { node, from: new Date(list[0].at - list[0].seconds * 1000).toISOString(), to: new Date(list.at(-1).at).toISOString(), minutes: list.length, perHour, busiest, byMethod });
    say(`cost: ${node}, ${list.length} minutes: ${perHour} chain requests an hour; ${Object.entries(byMethod).sort((x, y) => y[1] - x[1]).slice(0, 6).map(([m, v]) => `${m} ${v}`).join(', ')}`);
    measured++;
  }
  return measured > 0;
}

// ── Run ─────────────────────────────────────────────────────────────────────
/** TRAC in the wallets of a. Only the amounts are taken from the answer. */
async function trac() {
  const r = await call(a, 'GET', '/api/wallets/balances', undefined, 60_000), balances = r.json.balances;
  return Array.isArray(balances) && balances.length ? balances.reduce((s, x) => s + Number(x.trac), 0) : undefined;
}
async function main() {
  // cost alone reads log files only: no node is called and no token is read.
  const versions = parts.every((p) => p === 'cost') ? {} : await answering();
  if (writing.length) requireTestChain();
  mkdirSync(out, { recursive: true });
  record('run', { parts, versions, chain: used[0]?.chain ?? '', options: { COUNT, VERSIONS, SHARES, ROUNDS, EVERY }, watchOnly });
  say(`${label}: ${parts.join(', ')}${Object.entries(versions).map(([n, v]) => `; ${n} ${v}`).join('')}`);
  const before = writing.length ? await trac() : undefined, empty = [];
  const run = async (name, work) => {
    say(`── ${name}`);
    try { if (!await work()) empty.push(name); } catch (e) { empty.push(name); record('note', { part: name, text: cut(e.message) }); say(`${name}: ${cut(e.message, 500)}`); }
  };
  const order = [...parts.filter((p) => p !== 'cost'), ...parts.filter((p) => p === 'cost')], done = new Set();
  for (const part of order) {
    if (done.has(part)) continue;
    if ((part === 'publish' || part === 'read') && parts.includes('publish') && parts.includes('read')) {
      done.add('publish').add('read');
      const feed = { items: [], done: false }, cg = setupFor('publish').publicGraph;
      // The readers follow the graph before the first publish, so that joining is not part of the time.
      try { for (const n of readers) await ready(n, cg); } catch (e) { say(cut(e.message)); }
      await Promise.all([run('publish', () => publishPart(feed)), run('read', () => readPart(feed))]);
    } else if (part === 'read') {
      await run('read', async () => {
        if (watchOnly) return watchPart();
        const feed = { items: [], done: false }; await ready(b, setupFor('read').publicGraph);
        return (await Promise.all([readPart(feed), follow(feed)]))[0];
      });
    } else await run(part, { setup: setupPart, publish: () => publishPart({ items: [], done: false }), share: sharePart, join: joinPart, queries: queriesPart, cost: costPart }[part]);
    if (part === 'setup' && empty.includes('setup')) break;
  }
  if (before !== undefined) { const after = await trac(); if (after !== undefined) { record('spent', { trac: Math.round((before - after) * 1e4) / 1e4, parts }); say(`test TRAC spent by a: ${Math.round((before - after) * 100) / 100}`); } }
  say(empty.length ? `RESULT FAIL  no numbers from: ${empty.join(', ')} (${file})` : `RESULT PASS  ${parts.join(', ')} in ${((Date.now() - T0) / 60_000).toFixed(1)} minutes (${file})`);
  process.exit(empty.length ? 1 : 0);
}
main().catch((e) => stop(`stopped: ${cut(e.message, 500)}`));
