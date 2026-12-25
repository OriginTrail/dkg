// first-write-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect old|fixed]   Local devnet only.
// How long after a good subscribe answer does a node take its first write into a new public graph? Only measures: --expect changes nothing.
// Needs a running six-node devnet. Every graph has one creator and one other node that writes first, so that no other write opens it.
//   plain   a graph with a bare name; nobody else writes into it (creators node 1, 2, 5; writers node 3, 5, 6 and the added Edge, node 7)
//   wallet  the same with an id "<creator's agent address>/<name>", as the UI and the CLI make them
//   filled  a bare name, and the creator has shared an asset of its own before the other node subscribes
// Round 1 at the start, round 2 two minutes later; node 7 is added after its graph was made. The write is tried every 2 s for at most 6 minutes.
// A graph still refused then gets two more questions that do not count for the result: does a forced subscribe help, and does a write of the creator?
// PASS: every write was taken within the 6 minutes. Node 7's log is kept as <tree>/out/node7-daemon.log; its folder is removed at the end.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path'; import { spawn } from 'node:child_process'; import { connect } from 'node:net';

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? undefined : process.argv[i + 1]; };
// The stand-in test shortens the times with this; a real run leaves it out.
const scale = Number(arg('scale') ?? 1);
const T0 = Date.now(), run = T0.toString(36), MARK = `first-write-live ${run}`, MARK_FILE = '.first-write-mark', ADDED = 7;
const EVERY = 2_000 * scale, MOST = 360_000 * scale, ROUND_2 = 120_000 * scale, LIMIT = 16 * 60_000, CLEANUP_LIMIT = 4 * 60_000;

// ── Output and stop ─────────────────────────────────────────────────────────
process.stdout.on('error', () => {});
const secrets = new Set(), wrong = [], rows = []; let over = false, ending, checks = 0;
const secs = (ms) => (ms / 1000).toFixed(0);
const say = (text) => { let t = String(text); for (const k of secrets) t = t.split(k).join('<token>'); console.log(`${secs(Date.now() - T0).padStart(5)} s  ${t}`); };
const cut = (t, n = 240) => { const s = String(t ?? '').replace(/\s+/g, ' '); return s.length > n ? `${s.slice(0, n)}…` : s; };
const check = (what, ok, got) => { checks++; if (!ok) wrong.push(what); say(`${ok ? 'ok   ' : 'WRONG'}  ${what}: ${got}`); return ok; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const refuse = (why) => { say(`RESULT FAIL  ${why}`); process.exit(1); };
function finish(why) {
  ending ??= (async () => {
    over = true;
    setTimeout(() => { say(`RESULT FAIL  ${why ?? 'measured'}; putting the network back took more than ${CLEANUP_LIMIT / 60_000} minutes`); process.exit(1); }, CLEANUP_LIMIT);
    let left = ''; try { await cleanup(); } catch (e) { left = `node${ADDED} not put back: ${cut(e.message)}`; }
    table();
    const taken = rows.filter((r) => r.took !== undefined), bad = [why, wrong.length ? `${wrong.length} of ${checks} checks wrong: ${wrong.join('; ')}` : '', left].filter(Boolean);
    const summary = `${taken.length} of ${rows.length} first writes taken${taken.length ? `, the slowest after ${secs(Math.max(...taken.map((r) => r.took)))} s` : ''}`;
    say(`RESULT ${bad.length ? 'FAIL' : 'PASS'}  ${[summary, ...bad].join(' | ')}`); process.exit(bad.length ? 1 : 0);
  })();
  return ending;
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { say(`${s}: putting the network back`); void finish(`stopped by ${s}`); });
process.on('uncaughtException', (e) => void finish(`stopped: ${e?.message ?? e}`));
process.on('unhandledRejection', (e) => void finish(`stopped: ${e?.message ?? e}`));

// ── The network, read from its own files ────────────────────────────────────
if (!arg('devnet') || !arg('tree') || !['old', 'fixed'].includes(arg('expect') ?? 'fixed') || !(scale > 0)) refuse('usage: node first-write-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect old|fixed]');
const dir = resolve(arg('devnet')), tree = resolve(arg('tree')), home = (n) => join(dir, `node${n}`), logFile = (n) => join(home(n), 'daemon.log');
const nodes = {};
function learn(n) {
  const config = JSON.parse(readFileSync(join(home(n), 'config.json'), 'utf8'));
  const token = readFileSync(join(home(n), 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim();
  secrets.add(token);
  const urls = JSON.stringify([config.chain, config.store]).match(/\b(?:https?|wss?):\/\/[^"\s]+/g) ?? [];
  const ips = JSON.stringify([config.relay, config.bootstrapPeers]).match(/\/(?:ip4|ip6|dns4?|dns6|dnsaddr)\/[^/"]+/g) ?? [];
  for (const u of urls) if (new URL(u).hostname !== '127.0.0.1') throw new Error(`local devnet only: node${n} names ${new URL(u).hostname}`);
  for (const a of ips) if (a !== '/ip4/127.0.0.1') throw new Error(`local devnet only: node${n} names ${a}`);
  if (!config.chain?.rpcUrl) throw new Error(`node${n} names no chain in its config.json`);
  if (!Number.isInteger(config.apiPort)) throw new Error(`node${n} names no apiPort in its config.json`);
  nodes[n] = { token, port: config.apiPort, listenPort: config.listenPort, role: config.nodeRole, config };
}
const ALL = [1, 2, 3, 4, 5, 6];
try { ALL.forEach(learn); } catch (e) { refuse(`no six-node devnet in ${dir}: ${e.message}`); }
const rpcUrl = nodes[1].config.chain.rpcUrl;

async function call(n, method, route, body, ms = 60_000) {
  try {
    const res = await fetch(`http://127.0.0.1:${nodes[n].port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${nodes[n].token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw) ?? {}; } catch { /* not JSON: raw says it */ }
    return { status: res.status, json, raw };
  } catch (e) { return { status: 0, json: {}, raw: String(e.cause?.code ?? e.message) }; }
}
const good = (r) => r.status >= 200 && r.status < 300, answer = (r) => `HTTP ${r.status}${r.json.code ? ` ${r.json.code}` : ''}`;
async function isLocal(n) {
  const r = await call(n, 'GET', '/api/status', undefined, 15_000);
  if (r.status !== 200) throw new Error(`node${n} does not answer (${answer(r)})`);
  if (!String(r.json.chain?.chainId).endsWith(':31337')) throw new Error(`local devnet only: node${n} is on chain ${r.json.chain?.chainId}`);
  return r.json;
}

// ── The added node ──────────────────────────────────────────────────────────
let adding = false; const running = new Set();
/** devnet.sh in its own process group, so that Ctrl-C reaches this script only. */
async function devnet(args, env = {}, ms = 300_000) {
  const child = spawn('bash', [join(tree, 'scripts/devnet.sh'), ...args.map(String)], { cwd: tree, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, DEVNET_DIR: dir, HARDHAT_PORT: new URL(rpcUrl).port, API_PORT_BASE: String(nodes[1].port), LIBP2P_PORT_BASE: String(nodes[1].listenPort), ...env } });
  let out = ''; for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out = (out + d).slice(-3_000); });
  const job = { child, done: new Promise((r) => { child.on('exit', (code) => r(code ?? 1)); child.on('error', (e) => { out += e.message; r(1); }); }) }; running.add(job);
  const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } }, ms);
  const code = await job.done; clearTimeout(timer); running.delete(job);
  if (code !== 0) throw new Error(`devnet.sh ${args.join(' ')} ended with ${code}: ${cut(out.split('\n').filter((l) => !/token|bearer/i.test(l)).join(' ').slice(-400), 400)}`);
}
const portFree = (port) => new Promise((r) => { const s = connect({ host: '127.0.0.1', port }, () => { s.destroy(); r(false); }); s.on('error', () => r(true)); });
async function addNode() {
  const storePort = (nodes[1].config.store?.options?.port ?? 7901) - 1 + ADDED;
  if (existsSync(home(ADDED))) throw new Error(`node${ADDED} exists already`);
  for (const p of [nodes[1].port + ADDED - 1, nodes[1].listenPort + ADDED - 1, storePort]) if (!await portFree(p)) throw new Error(`port ${p} for node${ADDED} is taken`);
  if (over) return;
  adding = true;
  await devnet(['addnode', ADDED, 'edge'], { DEVNET_ADDNODE_MARK_NAME: MARK_FILE, DEVNET_ADDNODE_MARK_TEXT: MARK, DEVNET_ADDNODE_CONFIG_OVERRIDES: JSON.stringify({ store: { backend: 'oxigraph-server', options: { port: storePort } } }) });
  learn(ADDED); await isLocal(ADDED);
}
/** Only the folder that devnet.sh marked as this run's: it writes the mark before anything else happens there. */
async function cleanup() {
  for (const job of [...running]) { try { process.kill(-job.child.pid, 'SIGTERM'); } catch { /* gone */ } await Promise.race([job.done, sleep(10_000)]); }
  if (!adding || !existsSync(home(ADDED))) return;
  let mark = ''; try { mark = readFileSync(join(home(ADDED), MARK_FILE), 'utf8'); } catch { /* not ours */ }
  if (!mark.includes(MARK)) throw new Error('its folder does not have the mark of this run and was left alone');
  await devnet(['stop-node', ADDED], {}, 90_000);
  if (existsSync(logFile(ADDED))) {
    let log = readFileSync(logFile(ADDED), 'utf8').split('\n').filter((l) => !/[Tt]oken:|[Bb]earer /.test(l)).join('\n'); for (const k of secrets) log = log.split(k).join('<token>');
    mkdirSync(join(tree, 'out'), { recursive: true }); writeFileSync(join(tree, 'out', `node${ADDED}-daemon.log`), log);
  }
  rmSync(home(ADDED), { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); say(`node${ADDED} stopped, its log kept, its folder removed`);
}

// ── One graph: make, subscribe, write ───────────────────────────────────────
let turn = Promise.resolve(); // one registration at a time on the whole network: another one can overtake the check of a name
const inTurn = (f) => { const p = turn.then(f, f); turn = p.catch(() => {}); return p; };
const write = (n, row, name) => call(n, 'POST', '/api/knowledge-assets', { contextGraphId: row.id, name, quads: [{ subject: `urn:first-write:${name}`, predicate: 'http://schema.org/name', object: `"${name}"` }], alsoShareSwm: true });
async function make(kind, creator, writer, round) {
  const row = { kind, creator, writer, round, refused: {}, key: `${kind}-${round}-${creator}to${writer}` }, name = `first-write-${row.key}-${run}`; rows.push(row);
  await inTurn(async () => {
    let id = name;
    if (kind === 'wallet') { const who = await call(creator, 'GET', '/api/agent/identity'); if (!who.json.agentAddress) throw new Error(`node${creator} names no agent address (${answer(who)})`); id = `${who.json.agentAddress}/${name}`; }
    const r = await call(creator, 'POST', '/api/context-graph/create', { id, name, accessPolicy: 0, publishPolicy: 1, register: true }, 150_000);
    if (!good(r) || !r.json.created) throw new Error(`create ${row.key}: ${answer(r)} ${cut(r.raw)}`);
    row.id = r.json.created; row.onChainId = r.json.onChainId;
    for (let k = 1, last = r; last.json.registered !== true; k++) {
      say(`       ${row.key}: not registered at try ${k}: ${cut(last.json.registerError ?? last.json.error ?? last.raw)}`); if (k > 10) throw new Error(`register ${row.key}: ${answer(last)}`);
      await sleep(2_000); const again = await call(creator, 'POST', '/api/context-graph/register', { id: row.id }, 150_000);
      last = { ...again, json: { ...again.json, registered: good(again) } }; row.onChainId = again.json.onChainId ?? row.onChainId;
    }
  });
  if (kind === 'filled') { const r = await write(creator, row, `own-${row.key}-${run}`); if (!good(r)) throw new Error(`${row.key}, the creator's own write: ${answer(r)} ${cut(r.raw)}`); }
  return row;
}
/** Tries the write until it is taken or `ms` are over. 409 after a lost answer means the earlier try was taken. */
async function tryWrite(row, ms) {
  const end = Date.now() + ms; let lost = false;
  for (;;) {
    const at = Date.now(), r = await write(row.writer, row, `first-${row.key}-${run}`);
    if (good(r) || (r.status === 409 && lost)) return r;
    lost ||= r.status === 0; const code = answer(r); row.refused[code] = (row.refused[code] ?? 0) + 1;
    if (!row.why) { row.why = cut(r.json.error ?? r.raw); row.list = await listed(row); say(`       ${row.key}: first try refused, ${code}; the node's own list says ${row.list}`); }
    if (Date.now() >= end || over) return undefined;
    await sleep(Math.max(0, EVERY - (Date.now() - at)));
  }
}
async function listed(row) {
  const r = await call(row.writer, 'GET', '/api/context-graph/list', undefined, 20_000), g = (r.json.contextGraphs ?? []).find((x) => x.id === row.id);
  return r.status !== 200 ? answer(r) : g ? `known, on-chain id ${g.onChainId ?? 'none'}, synced ${g.synced}` : 'not known';
}
const subscribe = (row, extra = {}) => call(row.writer, 'POST', '/api/context-graph/subscribe', { contextGraphId: row.id, ...extra });
/** Which way the graph's description came, from the writer's own log. */
function way(row) {
  let lines = []; try { lines = readFileSync(logFile(row.writer), 'utf8').split('\n').filter((l) => l.includes(row.id)); } catch { return '?'; }
  const has = (re) => lines.some((l) => re.test(l));
  return [has(/metadata bootstrap .*installed the public definition attested/) && 'chain', has(/metadata bootstrap .*installed the public declaration/) && 'peer', has(/via ontology gossip/) && 'gossip'].filter(Boolean).join('+') || 'none';
}
async function measure(row) {
  const began = Date.now(); let r;
  do { r = await subscribe(row); if (good(r) || r.status === 409 || over) break; await sleep(EVERY); } while (Date.now() - began < 90_000 * scale);
  if (!good(r) && r.status !== 409) { check(`${row.key} subscribe on node${row.writer}`, false, `${answer(r)} ${cut(r.raw)}`); return; }
  const since = Date.now(), taken = await tryWrite(row, MOST); if (over) return;
  const refused = Object.entries(row.refused).map(([c, n]) => `${n} x ${c}`).join(', ') || 'never refused';
  if (taken) row.took = Date.now() - since; else row.waited = Date.now() - since;
  row.way = way(row);
  check(`${row.key} first write on node${row.writer}`, Boolean(taken), taken ? `taken ${secs(row.took)} s after the subscribe answer (HTTP ${taken.status}); ${refused}` : `not taken in ${secs(row.waited)} s; ${refused}; ${row.why}; the list says ${await listed(row)}`);
  if (taken) return;
  let t = Date.now(); const again = await subscribe(row, { forceCatchup: true });
  if (await tryWrite(row, 20_000 * scale)) row.then = `${secs(Date.now() - t)} s after a forced subscribe`;
  else {
    t = Date.now(); const own = await write(row.creator, row, `own-${row.key}-${run}`);
    row.then = !good(own) ? `forced subscribe (${answer(again)}) no help; creator's write ${answer(own)}`
      : await tryWrite(row, 60_000 * scale) ? `${secs(Date.now() - t)} s after the creator's write (a forced subscribe did not help)` : `neither a forced subscribe nor the creator's write in ${secs(Date.now() - t)} s`;
  }
  say(`       ${row.key}, afterwards: ${row.then}`);
}
function table() {
  if (!rows.length) return;
  const cells = [['round', 'graph', 'creator', 'first writer', 'taken after', 'refused', 'description by', 'afterwards'], ...rows.map((r) => [r.round, r.kind, `node${r.creator}`, `node${r.writer} ${nodes[r.writer]?.role ?? 'edge'}`,
    r.took !== undefined ? `${secs(r.took)} s` : r.waited !== undefined ? `not in ${secs(r.waited)} s` : 'not measured', Object.values(r.refused).reduce((a, b) => a + b, 0), r.way ?? '-', r.then ?? '-'])];
  const width = cells[0].map((_, i) => Math.max(...cells.map((c) => String(c[i]).length)));
  say('table'); for (const c of cells) console.log(`         ${c.map((v, i) => String(v).padEnd(width[i])).join('  ').trimEnd()}`);
}

// ── Run ─────────────────────────────────────────────────────────────────────
setTimeout(() => void finish(`not done after ${LIMIT / 60_000} minutes`), LIMIT);
const one = async (kind, creator, writer, round, before) => {
  try { const row = await make(kind, creator, writer, round); if (before) await before(); if (!over) await measure(row); } catch (e) { if (!over) check(`${kind}-${round}-${creator}to${writer}`, false, cut(e.message, 500)); }
};
const PLAN = [['plain', 1, 3], ['plain', 1, 5], ['plain', 2, 6], ['plain', 5, 3], ['plain', 5, 6], ['wallet', 2, 5], ['wallet', 1, 6], ['filled', 2, 5]];
async function main() {
  const chain = await fetch(rpcUrl, { method: 'POST', signal: AbortSignal.timeout(15_000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) }).then((r) => r.json(), (e) => ({ result: `no answer (${e.message})` }));
  if (Number(chain.result) !== 31337) refuse(`local devnet only: the chain at ${rpcUrl} says ${chain.result}`);
  for (const n of ALL) { let s; try { s = await isLocal(n); } catch (e) { refuse(e.message); } if (n === 1) say(`version ${s.version}, commit ${s.commit ?? '-'}; ${ALL.map((x) => `node${x} ${nodes[x].role}`).join(', ')}`); }
  await Promise.all([
    ...PLAN.map((p) => one(...p, 1)),
    one('plain', 2, ADDED, 1, async () => { await addNode(); say(`node${ADDED} (Edge) added after its graph was made`); }),
    sleep(ROUND_2).then(() => { if (over) return; say('round 2'); return Promise.all(PLAN.map((p) => one(...p, 2))); }),
  ]);
  await finish();
}
await main();
